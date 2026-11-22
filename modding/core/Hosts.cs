// The host a player's game is started with: the one that lies beside the manager, or a
// newer one fetched from the registry. A fix to the host (or a new line in
// engine-table.txt when the game moves to another engine version) reaches players this
// way, without a new manager.
//
// A host release is a release like a mod's (Release.cs), under the id "umitoo.host",
// which only the registry's keeper can publish (site/src/mods/registry.js). Its archive:
//   mod.json                  schema 1: the id, the host's version, and as `host` the
//                             range of managers it works with
//   loader/                   ModHost.Loader, Umitoo.Api, Umitoo.Core, Harmony
//   preload/linux-x64/        libmodhost.so and engine-table.txt
//   release.json              the registry's signature over every file above
// modding/package.sh host builds it.
//
//   <root>/host/<version>/    a fetched host, as unpacked (Package.Extract)
//   <root>/host/state         what is known of each: "good <version>", "bad <version>"
//   <root>/host/trial         a first start with a fetched host that hasn't been judged
//
// Which one starts the game (Host): the newest fetched host that is newer than the one
// beside the manager, is a reviewed release signed by the registry with every file as
// signed, is not revoked, takes this manager, and is not marked bad. Otherwise the one
// beside the manager, which is trusted as the manager itself is: they came in one
// archive. The check is made again at every start, on the files that will be loaded.
//
// A fetched host is never the reason the game can't be started. Until it has got the
// game up once ("good"), each start with it is a trial: HostStarting writes down that
// one is under way, and SettleHost reads how it went from the host's own record
// (StartRecord.cs). A start that ended before the game was up, with no mod named, marks
// that version bad, and the next start is with the host before it. A player can take the
// mark off again (ForgiveHost, from the manager's window): the next start with it is a
// trial once more.
//
// A host release may also say where the manager of its version is (manager.json, read
// by ManagerUpdate.cs): that is how a manager finds out there is a newer one of itself.
//
// Nothing here talks to the registry: HostUpdate (below) does, and never before a start.
// UMITOO_HOST_UPDATES=0 switches both off: the host beside the manager, always.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;

namespace Umitoo;

public sealed partial class ModStore
{
    public const string HostId = "umitoo.host";
    /// <summary>How many fetched hosts are kept: the one in use, and what to go back to.</summary>
    private const int HostsKept = 3;

    public static bool HostUpdates => Environment.GetEnvironmentVariable("UMITOO_HOST_UPDATES") is not ("0" or "off");

    private string HostsDirectory => Path.Combine(Root, "host");
    private string HostStateFile => Path.Combine(HostsDirectory, "state");
    private string HostTrialFile => Path.Combine(HostsDirectory, "trial");

    // --- what is known of a version

    private HashSet<string> HostsMarked(string mark)
    {
        var versions = new HashSet<string>(StringComparer.Ordinal);
        try
        {
            if (!File.Exists(HostStateFile)) return versions;
            foreach (string line in File.ReadAllLines(HostStateFile))
            {
                string[] words = line.Split(' ', StringSplitOptions.RemoveEmptyEntries);
                if (words.Length == 2 && words[0] == mark) versions.Add(words[1]);
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        return versions;
    }

    private void MarkHost(string mark, SemVer version)
    {
        try
        {
            Directory.CreateDirectory(HostsDirectory);
            File.AppendAllText(HostStateFile, $"{mark} {version}\n");
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }

    /// <summary>Whether a fetched host of this version was given up on after a start that failed.</summary>
    public bool HostIsBad(SemVer version) => HostsMarked("bad").Contains(version.ToString());

    /// <summary>
    /// The fetched hosts given up on that a start would otherwise use (newer than the one
    /// beside the manager), newest first.
    /// </summary>
    public IReadOnlyList<SemVer> BadHosts(HostFiles bundled) => HostsMarked("bad")
        .Where(SemVer.IsStrict).Select(SemVer.Parse).Where(v => v.CompareTo(bundled.Version) > 0)
        .OrderByDescending(v => v).ToList();

    /// <summary>
    /// Takes the mark off a host that was given up on, so it is tried again: used at the
    /// next start if it is still kept, fetched again otherwise, and on trial as it was the
    /// first time. Throws StoreException when the state can't be written.
    /// </summary>
    public void ForgiveHost(SemVer version)
    {
        try
        {
            if (!File.Exists(HostStateFile)) return;
            string[] kept = File.ReadAllLines(HostStateFile).Where(line => line.Trim() != $"bad {version}").ToArray();
            File.WriteAllLines(HostStateFile, kept);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            throw new StoreException(e.Message);
        }
    }

    // --- which host

    private IEnumerable<(SemVer Version, string Directory)> FetchedHosts()
    {
        if (!Directory.Exists(HostsDirectory)) return Array.Empty<(SemVer, string)>();
        return Directory.GetDirectories(HostsDirectory)
            .Select(d => (Ok: SemVer.IsStrict(Path.GetFileName(d)), Directory: d))
            .Where(d => d.Ok).Select(d => (SemVer.Parse(Path.GetFileName(d.Directory)), d.Directory))
            .OrderByDescending(d => d.Item1).ToList();
    }

    /// <summary>
    /// Why a directory is not a host this manager may start the game with, or null when it
    /// is one. manager: this manager's version (the version of the host beside it).
    /// </summary>
    private string? HostProblem(string directory, SemVer version, SemVer manager, Revocations revoked)
    {
        Manifest manifest;
        try
        {
            manifest = Manifest.ReadDirectory(directory);
        }
        catch (Exception e) when (e is ManifestException or IOException or UnauthorizedAccessException)
        {
            return $"{Manifest.FileName}: {e.Message}";
        }
        if (manifest.Kind != ModKind.Schema1 || manifest.Id != HostId) return "not a host release";
        if (manifest.Version is not { } says || says.CompareTo(version) != 0 || manifest.VersionText != version.ToString()) return $"is host {manifest.DisplayVersion}, not {version}";
        ReleaseCheck check = Release.Check(manifest, _trusted, revoked);
        if (check.Refusal(developerMode: false) is { } refusal) return refusal;
        // a mod may be unreviewed, with a warning; the host is never
        if (check.State != ReleaseState.Reviewed || check.Note != null) return "not a reviewed release";
        if (manifest.Host != null && !manifest.Host.Holds(manager)) return $"needs manager {manifest.Host}, this is {manager}";
        return new HostFiles(directory, version).Problem;
    }

    /// <summary>
    /// The host to start the game with: the newest fetched one that passes (the header of
    /// this file has the rules), else `bundled`, the one beside the manager. Never throws.
    /// </summary>
    public HostFiles Host(HostFiles bundled)
    {
        if (!HostUpdates) return bundled;
        try
        {
            Revocations revoked = Revoked();
            HashSet<string> bad = HostsMarked("bad");
            foreach ((SemVer version, string directory) in FetchedHosts())
            {
                if (version.CompareTo(bundled.Version) <= 0) break;
                if (bad.Contains(version.ToString())) continue;
                if (HostProblem(directory, version, bundled.Version, revoked) == null) return new HostFiles(directory, version);
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        return bundled;
    }

    /// <summary>
    /// Takes a host release's archive, as downloaded from the registry, and keeps it for
    /// the next start. Throws StoreException or PackageException when it is not a reviewed
    /// host release of that version, with what is kept as it was.
    /// </summary>
    public HostFiles KeepHost(byte[] archive, string expectVersion, HostFiles bundled)
    {
        if (archive.Length > Package.MaxArchive) throw new PackageException($"more than {Package.MaxArchive >> 20} MB");
        if (!SemVer.IsStrict(expectVersion)) throw new StoreException($"'{expectVersion}' is not a host's version");
        SemVer version = SemVer.Parse(expectVersion);
        // its own directory each time: the window and a --play may both be fetching
        string unpacked = Path.Combine(HostsDirectory, "new-" + Guid.NewGuid().ToString("N"));
        try
        {
            Directory.CreateDirectory(HostsDirectory);
            foreach (string stale in Directory.GetDirectories(HostsDirectory, "new-*").Where(d => Directory.GetCreationTimeUtc(d) < DateTime.UtcNow.AddHours(-1)))
                Directory.Delete(stale, recursive: true);
            using (var stream = new MemoryStream(archive)) Package.Extract(stream, unpacked);
            if (HostProblem(unpacked, version, bundled.Version, Revoked()) is { } problem) throw new StoreException($"host {version}: {problem}");

            string target = Path.Combine(HostsDirectory, version.ToString());
            // one already there is one that didn't pass, or it would not have been fetched again
            if (Directory.Exists(target)) Directory.Delete(target, recursive: true);
            Directory.Move(unpacked, target);
            foreach ((_, string old) in FetchedHosts().Skip(HostsKept)) Directory.Delete(old, recursive: true);
            return new HostFiles(target, version);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            throw new StoreException(e.Message);
        }
        finally
        {
            try { if (Directory.Exists(unpacked)) Directory.Delete(unpacked, recursive: true); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        }
    }

    /// <summary>
    /// The manager a fetched host says there is, when it is newer than this one and that
    /// host has got the game up on this machine: a host that failed here, or that nobody
    /// has started yet, is not what a manager should come with. Null when there is none
    /// for this system. Never throws.
    /// </summary>
    public ManagerPackage? ManagerOffer(HostFiles bundled, string? runtimeId)
    {
        if (!HostUpdates || runtimeId == null) return null;
        try
        {
            Revocations revoked = Revoked();
            HashSet<string> good = HostsMarked("good"), bad = HostsMarked("bad");
            foreach ((SemVer version, string directory) in FetchedHosts())
            {
                if (version.CompareTo(bundled.Version) <= 0) break;
                if (bad.Contains(version.ToString()) || !good.Contains(version.ToString())) continue;
                if (HostProblem(directory, version, bundled.Version, revoked) != null) continue;
                if (ManagerUpdate.Read(directory, version, runtimeId) is { } package) return package;
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        return null;
    }

    // --- a first start with a fetched host

    /// <summary>
    /// Before a start with mods: writes down that a fetched host which has not got the
    /// game up yet is being tried. Nothing here stops a start.
    /// </summary>
    public void HostStarting(HostFiles host, bool safe)
    {
        try
        {
            if (host.Fetched is { } version && !HostsMarked("good").Contains(version.ToString()))
            {
                Directory.CreateDirectory(HostsDirectory);
                File.WriteAllText(HostTrialFile, $"{version}\n{(safe ? "safe" : "mods")}\n{StartRecord.PathIn(UserDirectory)}\n");
            }
            else if (File.Exists(HostTrialFile)) File.Delete(HostTrialFile);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }

    /// <summary>
    /// After a start with a fetched host on trial, once the game has closed: marks it good
    /// when the game got up, bad when it ended before that with no mod to blame (and that
    /// start is then not counted as a crash, so the next one is not in safe mode). exitCode:
    /// the game's, when this program saw it close. Returns what to tell the player when a
    /// host was given up on, else null. Never throws. Not to be called while the game runs.
    /// </summary>
    public string? SettleHost(int? exitCode = null)
    {
        try
        {
            if (!File.Exists(HostTrialFile)) return null;
            string[] trial = File.ReadAllLines(HostTrialFile);
            DateTime started = File.GetLastWriteTimeUtc(HostTrialFile);
            File.Delete(HostTrialFile);
            if (trial.Length < 3 || !SemVer.IsStrict(trial[0])) return null;
            SemVer version = SemVer.Parse(trial[0]);
            bool safe = trial[1] == "safe";
            string recordFile = trial[2], user = Path.GetDirectoryName(Path.GetDirectoryName(recordFile))!;

            // the record is this start's only when the host wrote it after the trial began
            StartRecord? record = File.Exists(recordFile) && File.GetLastWriteTimeUtc(recordFile) >= started ? StartRecord.Read(user) : null;
            if (record != null && record.Host != version.ToString()) record = null;
            bool failed;
            if (record != null)
            {
                if (record.Ready) { MarkHost("good", version); return null; }
                // closed by the player, or a mod was starting: that is not the host's doing
                failed = !record.Closed && record.Mod == null;
            }
            // in safe mode the host writes no record, so nothing is known. Otherwise the
            // game went down before the host's first line
            else failed = !safe && exitCode != 0;
            if (!failed) return null;

            MarkHost("bad", version);
            if (record != null) StartRecord.Close(user);
            return $"host {version} didn't get the game started, so it is not used again";
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }
}

/// <summary>Fetching a newer host from the registry, for the next start.</summary>
public static class HostUpdate
{
    /// <summary>
    /// Asks the registry for its newest host and keeps it when it is newer than the one
    /// that would start the game now. Returns the version fetched, or null when there was
    /// nothing to fetch. Throws RegistryException, StoreException or PackageException.
    /// </summary>
    public static async Task<SemVer?> FetchAsync(RegistryClient registry, ModStore store, HostFiles bundled, CancellationToken cancel = default)
    {
        if (!ModStore.HostUpdates) return null;
        RegistryMod? newest = await registry.HostAsync(cancel);
        if (newest == null) return null;
        SemVer version = newest.SemVer;
        if (version.CompareTo(store.Host(bundled).Version) <= 0 || store.HostIsBad(version)) return null;
        // not worth the download when it says itself that it won't take this manager
        if (newest.Host != null && VersionRange.TryParse(newest.Host, out VersionRange managers) && !managers.Holds(bundled.Version)) return null;
        byte[] archive = await registry.DownloadAsync(newest, cancel);
        return await Task.Run(() => store.KeepHost(archive, newest.Version, bundled).Version, cancel);
    }

    /// <summary>The same, for where nothing may go wrong: what happened as a line, or null when nothing did.</summary>
    public static async Task<string?> TryFetchAsync(RegistryClient registry, ModStore store, HostFiles bundled, CancellationToken cancel = default)
    {
        try
        {
            return await FetchAsync(registry, store, bundled, cancel) is { } fetched ? $"host {fetched} is ready for the next start" : null;
        }
        catch (Exception e) when (e is RegistryException or StoreException or PackageException or OperationCanceledException)
        {
            return "the host was not updated: " + e.Message;
        }
    }
}
