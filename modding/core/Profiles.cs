// Profiles: named sets of mods to switch between, in the manager's store (ModStore.cs).
//
//   <root>/profile                 the name of the profile in use ("default" when absent)
//   <root>/profiles/<name>.json    { "mods": [ids switched on], "ownSaves": true|false }
//   <root>/profiles/<name>/user/   the game's files for a profile with its own saves
//   <root>/profiles/<name>/backups/  and the backups of those saves
//   <root>/removed/                what a removed profile's own saves are moved to
//
// The profile in use has no list of its own to drift from the disk: its mods are the
// ones in mods/, as ever. A profile's file is its set as it was when it was left, and
// switching to it moves directories between mods/ and off/ until mods/ is that set. A
// mod installed since is off in it; one removed since is named by Switch and skipped.
//
// A profile with its own saves starts the game in its own user directory (XDG_DATA_HOME,
// as modding/profile.sh does) with Steam Cloud saves switched off (MODHOST_PROFILE,
// modding/api/Profile.cs), so nothing it does reaches the real saves. That directory
// starts as a copy of the real saves and settings as they were when the profile was
// made, without the game's login. A start without mods is always the real game with the
// real saves, whatever the profile: without the host nothing switches the cloud off.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Umitoo;

public sealed record ProfileInfo(string Name, IReadOnlyList<string> Mods, bool OwnSaves, bool Current);

public sealed partial class ModStore
{
    public const string DefaultProfile = "default";

    private string ProfilesDirectory => Path.Combine(Root, "profiles");
    private string ProfileFile(string name) => Path.Combine(ProfilesDirectory, name + ".json");
    private string CurrentFile => Path.Combine(Root, "profile");

    /// <summary>Lower case letters, digits, spaces, - and _, 24 at most; null when it can't be a name.</summary>
    public static string? ProfileName(string typed)
    {
        string name = Regex.Replace(typed.Trim().ToLowerInvariant(), " +", " ");
        return Regex.IsMatch(name, "^[a-z0-9][a-z0-9 _-]{0,23}$") ? name : null;
    }

    /// <summary>The profile in use.</summary>
    public string Profile
    {
        get
        {
            try
            {
                if (File.Exists(CurrentFile) && ProfileName(File.ReadAllText(CurrentFile)) is { } name && (name == DefaultProfile || File.Exists(ProfileFile(name)))) return name;
            }
            catch (IOException) { }
            return DefaultProfile;
        }
    }

    private (List<string> Mods, bool OwnSaves) ReadProfile(string name)
    {
        var mods = new List<string>();
        bool own = false;
        try
        {
            using JsonDocument doc = JsonDocument.Parse(File.ReadAllText(ProfileFile(name)));
            if (doc.RootElement.TryGetProperty("mods", out JsonElement list) && list.ValueKind == JsonValueKind.Array)
                mods.AddRange(list.EnumerateArray().Where(e => e.ValueKind == JsonValueKind.String).Select(e => e.GetString()!).Where(Manifest.IsId));
            own = doc.RootElement.TryGetProperty("ownSaves", out JsonElement saves) && saves.ValueKind == JsonValueKind.True;
        }
        catch (Exception e) when (e is IOException or JsonException or UnauthorizedAccessException) { }
        return (mods, own);
    }

    private void WriteProfile(string name, IEnumerable<string> mods, bool ownSaves)
    {
        Directory.CreateDirectory(ProfilesDirectory);
        File.WriteAllText(ProfileFile(name), JsonSerializer.Serialize(new { mods = mods.OrderBy(m => m, StringComparer.Ordinal).ToArray(), ownSaves },
            new JsonSerializerOptions { WriteIndented = true }) + "\n");
    }

    private List<string> EnabledIds() => Installed().Mods.Where(m => m.Enabled).Select(m => m.Id).ToList();

    /// <summary>Every profile, the default first, each with its mods (the one in use: what is on now).</summary>
    public IReadOnlyList<ProfileInfo> Profiles()
    {
        string current = Profile;
        var names = new SortedSet<string>(StringComparer.Ordinal);
        if (Directory.Exists(ProfilesDirectory))
            foreach (string file in Directory.GetFiles(ProfilesDirectory, "*.json"))
                if (ProfileName(Path.GetFileNameWithoutExtension(file)) is { } name && name == Path.GetFileNameWithoutExtension(file)) names.Add(name);
        names.Remove(DefaultProfile);
        var all = new List<ProfileInfo>();
        foreach (string name in new[] { DefaultProfile }.Concat(names))
        {
            (List<string> mods, bool own) = ReadProfile(name);
            all.Add(new ProfileInfo(name, name == current ? EnabledIds() : mods, name != DefaultProfile && own, name == current));
        }
        return all;
    }

    /// <summary>Whether the profile in use has its own saves.</summary>
    public bool OwnSaves => Profile is var name && name != DefaultProfile && ReadProfile(name).OwnSaves;

    private string OwnHome(string name) => Path.Combine(ProfilesDirectory, name, "user");

    /// <summary>What XDG_DATA_HOME is for a start with mods in the profile in use, or null: the system's.</summary>
    public string? DataHome => OwnSaves ? OwnHome(Profile) : null;

    /// <summary>The game's user directory when it is started without mods: the real one.</summary>
    public string RealUserDirectory { get; }

    /// <summary>The game's user directory when it is started with mods in the profile in use.</summary>
    public string UserDirectory => DataHome is { } home
        ? Path.Combine(home, GameInstall.UserDirectoryName.Replace('/', Path.DirectorySeparatorChar))
        : RealUserDirectory;

    /// <summary>Where the real saves' backups are.</summary>
    public string RealBackupsDirectory => Path.Combine(Root, "backups");

    /// <summary>Where the backups of the saves the profile in use plays on are.</summary>
    public string BackupsDirectory => OwnSaves ? Path.Combine(ProfilesDirectory, Profile, "backups") : RealBackupsDirectory;

    /// <summary>
    /// A new profile with the mods that are on now. It is not switched to. With ownSaves
    /// it gets a copy of the real saves and settings as they are (never the login token).
    /// </summary>
    public void CreateProfile(string typed, bool ownSaves)
    {
        string name = ProfileName(typed) ?? throw new StoreException("a profile's name is up to 24 letters, digits, spaces, - or _");
        if (name == DefaultProfile || File.Exists(ProfileFile(name))) throw new StoreException($"there is already a profile called {name}");
        try
        {
            if (ownSaves)
            {
                string to = Path.Combine(OwnHome(name), GameInstall.UserDirectoryName.Replace('/', Path.DirectorySeparatorChar));
                if (Directory.Exists(Path.Combine(ProfilesDirectory, name))) throw new StoreException($"{Path.Combine(ProfilesDirectory, name)} is in the way");
                Directory.CreateDirectory(to);
                // as modding/profile.sh: never data/ (the login token), nor caches or logs
                foreach (string part in new[] { "steam", "device_settings" })
                    if (Directory.Exists(Path.Combine(RealUserDirectory, part))) CopyDirectory(Path.Combine(RealUserDirectory, part), Path.Combine(to, part));
            }
            WriteProfile(name, EnabledIds(), ownSaves);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            throw new StoreException(e.Message);
        }
    }

    private static void CopyDirectory(string from, string to)
    {
        Directory.CreateDirectory(to);
        foreach (string file in Directory.GetFiles(from)) File.Copy(file, Path.Combine(to, Path.GetFileName(file)));
        foreach (string dir in Directory.GetDirectories(from)) CopyDirectory(dir, Path.Combine(to, Path.GetFileName(dir)));
    }

    /// <summary>
    /// Switches to a profile: the one in use is written down as it is, then mods/ is made
    /// the other's set. Returns the ids it names that are not installed.
    /// </summary>
    public IReadOnlyList<string> SwitchProfile(string name)
    {
        string current = Profile;
        if (name == current) return Array.Empty<string>();
        if (ProfileName(name) != name || (name != DefaultProfile && !File.Exists(ProfileFile(name)))) throw new StoreException($"no profile called {name}");
        try
        {
            WriteProfile(current, EnabledIds(), current != DefaultProfile && ReadProfile(current).OwnSaves);
            // the default profile before any other was ever left: as things are
            HashSet<string> wanted = (name == DefaultProfile && !File.Exists(ProfileFile(name)) ? EnabledIds() : ReadProfile(name).Mods).ToHashSet();
            StoreListing installed = Installed();
            foreach (InstalledMod mod in installed.Mods)
                if (mod.Enabled != wanted.Contains(mod.Id)) SetEnabled(mod.Id, !mod.Enabled);
            File.WriteAllText(CurrentFile, name + "\n");
            return wanted.Where(id => installed.Find(id) == null).OrderBy(id => id, StringComparer.Ordinal).ToList();
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            throw new StoreException(e.Message);
        }
    }

    /// <summary>
    /// Removes a profile that isn't in use. No mod is touched. Saves of its own are not
    /// deleted: its directory moves to removed/ in the store, and that path is returned.
    /// </summary>
    public string? RemoveProfile(string name, DateTime? now = null)
    {
        if (name == DefaultProfile) throw new StoreException("the default profile stays");
        if (name == Profile) throw new StoreException("that profile is in use: switch to another first");
        if (ProfileName(name) != name || !File.Exists(ProfileFile(name))) throw new StoreException($"no profile called {name}");
        try
        {
            File.Delete(ProfileFile(name));
            string own = Path.Combine(ProfilesDirectory, name);
            if (!Directory.Exists(own)) return null;
            string kept = Path.Combine(Root, "removed", $"{name}-{now ?? DateTime.Now:yyyyMMdd-HHmmss}");
            Directory.CreateDirectory(Path.GetDirectoryName(kept)!);
            Directory.Move(own, kept);
            return kept;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            throw new StoreException(e.Message);
        }
    }

    /// <summary>
    /// Gives a profile with its own saves the revocation list the manager keeps, when
    /// that one is newer than its own: the host reads the list from the user directory
    /// it is started in.
    /// </summary>
    public void ShareRevocations()
    {
        if (!OwnSaves) return;
        try
        {
            if (!File.Exists(_revocationsFile)) return;
            string own = GameInstall.RevocationsFile(UserDirectory);
            Directory.CreateDirectory(Path.GetDirectoryName(own)!);
            Revocations.Newer(File.ReadAllText(_revocationsFile), Revocations.Load(own, _trusted, out _), _trusted, own);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or RevocationsException) { }
    }
}
