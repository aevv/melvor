// The mods a player has installed: the manager's own directory, and the only code that
// changes it. Nothing is ever written into
// the game's install directory.
//
//   <root>/mods/<id>/     the mods that are switched on: what the host is pointed at
//                         (MODHOST_MODS), so "on" is simply "in this directory"
//   <root>/off/<id>/      the ones switched off, whole, ready to move back
//   <root>/backups/       copies of the game's saves (SaveBackup.cs)
//   <root>/profile, profiles/, removed/    named sets of mods (Profiles.cs)
//   <root>/host/          newer hosts fetched from the registry (Hosts.cs)
//   <root>/logs/          the game's output from the last start
//   <root>/tmp/           an install in progress; emptied at the next one
//
// <root> is UMITOO_DATA, else "umitoo" in the system's place for a program's own files
// (~/.local/share on Linux, %LocalAppData% on Windows, ~/Library/Application Support on
// macOS). A mod's own settings and data are not here: they are in the game's user
// directory (GameInstall.ModDataDirectory), where the host keeps them.
//
// One version of a mod at a time, in a directory named by its id. A mod only gets in
// through Install, which unpacks an archive (Package.Extract) and takes it only when it
// is a release signed by the registry with every file as signed (Release.Check) and not
// revoked. That is the same check the host makes at every start, on the same files, so
// what is listed here is judged again each time it is read: a mod changed on disk, or
// revoked since, says so.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;

namespace Umitoo;

public sealed class StoreException(string message) : Exception(message);

/// <summary>An installed mod as it is on disk now.</summary>
public sealed record InstalledMod(Manifest Manifest, ReleaseCheck Release, bool Enabled)
{
    public string Id => Manifest.Id;
    /// <summary>Why the host won't load it whatever else is installed, or null.</summary>
    public string? Refusal => Release.Refusal(developerMode: false);
}

/// <summary>Mods is every directory that could be read; Broken is the rest, each with why.</summary>
public sealed record StoreListing(IReadOnlyList<InstalledMod> Mods, IReadOnlyList<(string Name, string Problem)> Broken)
{
    public InstalledMod? Find(string id) => Mods.FirstOrDefault(m => m.Id == id);
}

public sealed partial class ModStore
{
    private readonly IReadOnlyList<PublicKey> _trusted;
    private readonly string _revocationsFile;

    public string Root { get; }
    public string ModsDirectory => Path.Combine(Root, "mods");
    public string OffDirectory => Path.Combine(Root, "off");
    public string LogFile => Path.Combine(Root, "logs", "game.log");
    private string Temporary => Path.Combine(Root, "tmp");

    /// <summary>
    /// userDirectory: the game's (where the host keeps the revocation list, so both read
    /// the same one). trusted: the keys a release is believed from; the registry's unless
    /// a check says otherwise.
    /// </summary>
    public ModStore(string? root = null, string? userDirectory = null, IReadOnlyList<PublicKey>? trusted = null)
    {
        Root = Path.GetFullPath(root ?? DefaultRoot());
        _trusted = trusted ?? TrustedKeys.Registry;
        RealUserDirectory = Path.GetFullPath(userDirectory ?? GameInstall.UserDirectory());
        _revocationsFile = GameInstall.RevocationsFile(RealUserDirectory);
    }

    public static string DefaultRoot()
    {
        if (Environment.GetEnvironmentVariable("UMITOO_DATA") is { Length: > 0 } given) return given;
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData, Environment.SpecialFolderOption.Create), "umitoo");
    }

    /// <summary>The revocation list kept on this machine (None when there isn't one to believe).</summary>
    public Revocations Revoked() => Revocations.Load(_revocationsFile, _trusted, out _);

    /// <summary>
    /// Takes a list just fetched from the registry: kept when it is newer. Returns true
    /// when it was. Throws RevocationsException when it can't be believed.
    /// </summary>
    public bool KeepRevocations(string fetched)
    {
        Revocations current = Revoked();
        return !ReferenceEquals(Revocations.Newer(fetched, current, _trusted, _revocationsFile), current);
    }

    /// <summary>What is installed, switched on or off, by id.</summary>
    public StoreListing Installed()
    {
        Revocations revoked = Revoked();
        var mods = new List<InstalledMod>();
        var broken = new List<(string, string)>();
        foreach ((string parent, bool enabled) in new[] { (ModsDirectory, true), (OffDirectory, false) })
        {
            if (!Directory.Exists(parent)) continue;
            foreach (string dir in Directory.GetDirectories(parent).OrderBy(d => d, StringComparer.Ordinal))
            {
                try
                {
                    Manifest manifest = Manifest.ReadDirectory(dir);
                    mods.Add(new InstalledMod(manifest, Release.Check(manifest, _trusted, revoked), enabled));
                }
                catch (Exception e) when (e is ManifestException or IOException or UnauthorizedAccessException)
                {
                    broken.Add((Path.GetFileName(dir), e is ManifestException ? $"{Manifest.FileName}: {e.Message}" : e.Message));
                }
            }
        }
        return new StoreListing(mods.OrderBy(m => m.Id, StringComparer.Ordinal).ToList(), broken);
    }

    /// <summary>
    /// What the host will do with the mods that are switched on: the order, and which it
    /// will refuse and why (LoadPlan.cs), on top of the ones that fail the release check.
    /// </summary>
    public LoadPlan Plan(SemVer? gameBuild, SemVer? hostVersion = null) =>
        LoadPlan.Make(Installed().Mods.Where(m => m.Enabled && m.Refusal == null).Select(m => m.Manifest), gameBuild, hostVersion: hostVersion);

    /// <summary>
    /// Installs a release from its archive, in place of whatever version of that mod is
    /// there (which stays switched off if it was). expectId and expectVersion: what the
    /// registry said the archive is; one that turns out to be something else is refused.
    /// Throws StoreException or PackageException, with the store as it was.
    /// </summary>
    public InstalledMod Install(byte[] archive, string? expectId = null, string? expectVersion = null)
    {
        if (archive.Length > Package.MaxArchive) throw new PackageException($"more than {Package.MaxArchive >> 20} MB");
        try
        {
            if (Directory.Exists(Temporary)) Directory.Delete(Temporary, recursive: true);
            string unpacked = Path.Combine(Temporary, "new");
            using (var stream = new MemoryStream(archive)) Package.Extract(stream, unpacked);

            Manifest manifest;
            try
            {
                manifest = Manifest.ReadDirectory(unpacked);
            }
            catch (ManifestException e)
            {
                throw new StoreException($"{Manifest.FileName}: {e.Message}");
            }
            if (manifest.Kind != ModKind.Schema1) throw new StoreException($"not a mod: no {Manifest.FileName} with \"schema\": 1");
            if (manifest.Id == HostId) throw new StoreException("that is the mod host, not a mod: the manager fetches it by itself");
            ReleaseCheck check = Release.Check(manifest, _trusted, Revoked());
            if (check.Refusal(developerMode: false) is { } refusal) throw new StoreException(refusal);
            if ((expectId != null && manifest.Id != expectId) || (expectVersion != null && manifest.VersionText != expectVersion))
                throw new StoreException($"the download is {manifest.Id} {manifest.VersionText}, not {expectId} {expectVersion}");

            bool wasOff = Directory.Exists(Path.Combine(OffDirectory, manifest.Id));
            string target = Path.Combine(wasOff ? OffDirectory : ModsDirectory, manifest.Id);
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            string old = Path.Combine(Temporary, "old");
            if (Directory.Exists(target)) Directory.Move(target, old);
            try
            {
                Directory.Move(unpacked, target);
            }
            catch (IOException)
            {
                if (Directory.Exists(old) && !Directory.Exists(target)) Directory.Move(old, target);
                throw;
            }
            // a copy left in the other directory by hand would be a second mod with this id
            string other = Path.Combine(wasOff ? ModsDirectory : OffDirectory, manifest.Id);
            if (Directory.Exists(other)) Directory.Delete(other, recursive: true);
            Directory.Delete(Temporary, recursive: true);
            return new InstalledMod(Manifest.ReadDirectory(target), check, !wasOff);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            throw new StoreException(e.Message);
        }
    }

    private string? DirectoryOf(string id, out bool enabled)
    {
        enabled = false;
        if (!Manifest.IsId(id)) return null;
        foreach ((string parent, bool on) in new[] { (ModsDirectory, true), (OffDirectory, false) })
        {
            string dir = Path.Combine(parent, id);
            if (Directory.Exists(dir)) { enabled = on; return dir; }
        }
        return null;
    }

    /// <summary>Switches a mod on or off: nothing is deleted, its directory moves.</summary>
    public void SetEnabled(string id, bool enabled)
    {
        string dir = DirectoryOf(id, out bool isEnabled) ?? throw new StoreException($"{id} is not installed");
        if (isEnabled == enabled) return;
        try
        {
            string parent = enabled ? ModsDirectory : OffDirectory;
            Directory.CreateDirectory(parent);
            Directory.Move(dir, Path.Combine(parent, id));
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            throw new StoreException(e.Message);
        }
    }

    /// <summary>Removes a mod's files. Its settings and data in the game's user directory are left.</summary>
    public void Remove(string id)
    {
        try
        {
            while (DirectoryOf(id, out _) is { } dir) Directory.Delete(dir, recursive: true);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            throw new StoreException(e.Message);
        }
    }
}
