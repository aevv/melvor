// Taking Umitoo off a machine, leaving nothing behind. What it ever wrote is in three
// places, and nothing else (never the game's install directory):
//   the store (ModStore.cs: mods, fetched hosts, logs, profiles, copies of the saves)
//   umitoo/ in the game's user directory (each mod's settings and data, the revocation
//     list, the record of the last start)
//   the directory the package was unpacked into (ManagerUpdate.InstallHome)
//
// The copies of the saves are the one thing a player may want after: the backups, a
// profile's own saves, and the saves kept from a removed profile. They stay unless
// asked for too (saves: true). The game's own saves are never touched either way.
//
// Only what is named here is deleted: each part by its name, then a directory of ours
// when that leaves it empty. So a store pointed somewhere odd (UMITOO_DATA) loses our
// parts and nothing that happened to lie beside them.
//
// Not done while the game runs, nor while a restored backup waits for Steam Cloud
// (api/RestoredSaves.cs): without the host the game would take the cloud's copy back.
// What can't be undone from here is said (Notes): Steam's launch option.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;

namespace Umitoo;

/// <summary>
/// Remove: files and directories, in order. Tidy: directories to remove after, when
/// empty. Keep: the copies of the saves that are left. Blocker: why not now, or null.
/// </summary>
public sealed record UninstallPlan(IReadOnlyList<string> Remove, IReadOnlyList<string> Tidy, IReadOnlyList<string> Keep, string? Blocker, IReadOnlyList<string> Notes);

public sealed partial class ModStore
{
    private static readonly string[] s_storeParts = { "mods", "off", "host", "logs", "tmp", "profile" };
    private static readonly string[] s_installParts = { "manager", "loader", "preload", "umitoo-manager", "LICENSE", "NOTICE.md", ".update" };

    /// <summary>
    /// What an uninstall would delete. home: the packaged install to delete as well, or
    /// null (a build in the repository is not ours to delete). Nothing is changed here.
    /// </summary>
    public UninstallPlan Uninstall(string? home, bool saves, bool gameRunning)
    {
        var remove = new List<string>();
        var tidy = new List<string>();
        var keep = new List<string>();
        void Add(string path) { if (File.Exists(path) || Directory.Exists(path)) remove.Add(path); }

        foreach (string part in s_storeParts) Add(Path.Combine(Root, part));
        string profiles = ProfilesDirectory, backups = RealBackupsDirectory, removed = Path.Combine(Root, "removed");
        if (saves)
        {
            Add(profiles); Add(backups); Add(removed);
        }
        else
        {
            if (Directory.Exists(profiles))
            {
                foreach (string file in Directory.GetFiles(profiles).OrderBy(f => f, StringComparer.Ordinal)) remove.Add(file);
                keep.AddRange(Directory.GetDirectories(profiles).OrderBy(d => d, StringComparer.Ordinal));
                tidy.Add(profiles);
            }
            foreach (string kept in new[] { backups, removed })
                if (Directory.Exists(kept) && Directory.EnumerateFileSystemEntries(kept).Any()) keep.Add(kept);
                else Add(kept);
        }
        tidy.Add(Root);

        Add(Path.Combine(RealUserDirectory, "umitoo"));

        if (home != null)
        {
            foreach (string part in s_installParts) Add(Path.Combine(home, part));
            tidy.Add(home);
        }

        string? blocker = gameRunning ? "the game is running: close it first"
            : File.Exists(GameInstall.RestoredMarker(RealUserDirectory)) ? "a backup was put back and Steam Cloud doesn't have it yet: start with mods once first, or the game would undo it"
            : null;
        var notes = new List<string> { "if Steam's launch options start the game through umitoo, clear them: the game's properties in Steam, launch options" };
        if (home == null) notes.Add("the manager's own files are where you put them: this is not a packaged install, so they are left");
        return new UninstallPlan(remove, tidy, keep, blocker, notes);
    }
}

public static class Uninstaller
{
    /// <summary>
    /// Does what a plan says. Returns what could not be deleted, each with why (empty
    /// when it all went). Throws StoreException when the plan has a blocker.
    /// </summary>
    public static IReadOnlyList<string> Run(UninstallPlan plan)
    {
        if (plan.Blocker != null) throw new StoreException(plan.Blocker);
        var left = new List<string>();
        foreach (string path in plan.Remove)
        {
            try
            {
                if (Directory.Exists(path)) Directory.Delete(path, recursive: true);
                else if (File.Exists(path)) File.Delete(path);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                left.Add($"{path}: {e.Message}");
            }
        }
        foreach (string directory in plan.Tidy)
        {
            try
            {
                if (Directory.Exists(directory) && !Directory.EnumerateFileSystemEntries(directory).Any()) Directory.Delete(directory);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        }
        return left;
    }
}
