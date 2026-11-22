// Where the game is on this machine: the install (through Steam's library list), the
// directory holding its .NET assemblies, and the game's user directory. The CLI uses
// it so a mod project needs no path written into it; the manager will too.
//
// Only Linux has been run. The Windows and macOS paths are the documented ones for
// Steam and for Godot's user directory and have not been tried.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;

namespace Umitoo;

public sealed record GameInstall(string Directory, string DataDirectory, SemVer? Build)
{
    /// <summary>Godot's "custom user directory" name for the game.</summary>
    public const string UserDirectoryName = "Games By Malcs/Melvor Idle 2";
    private const string GameAssembly = "GamesByMalcs.Melvor2.dll";

    /// <summary>
    /// MELVOR_DIR when set, else the Steam library that has the game. Null when it
    /// isn't installed, or isn't where Steam's own files say.
    /// </summary>
    public static GameInstall? Find(string? given = null)
    {
        given ??= Environment.GetEnvironmentVariable("MELVOR_DIR");
        if (!string.IsNullOrEmpty(given)) return At(given);
        foreach (string library in SteamRoots().SelectMany(Libraries).Distinct())
        {
            string manifest = Path.Combine(library, "steamapps", $"appmanifest_{GameBuild.AppId}.acf");
            if (!File.Exists(manifest)) continue;
            Match m = Regex.Match(File.ReadAllText(manifest), "\"installdir\"\\s+\"([^\"]+)\"");
            if (!m.Success) continue;
            GameInstall? found = At(Path.Combine(library, "steamapps", "common", m.Groups[1].Value));
            if (found != null) return found;
        }
        return null;
    }

    /// <summary>The install in a directory; null when the game's assembly isn't in it.</summary>
    public static GameInstall? At(string directory)
    {
        if (!System.IO.Directory.Exists(directory)) return null;
        // data_GamesByMalcs.Melvor2_<system>_<cpu> beside the game's binary
        string? data = System.IO.Directory.GetDirectories(directory, "data_*")
            .OrderBy(d => d, StringComparer.Ordinal)
            .FirstOrDefault(d => File.Exists(Path.Combine(d, GameAssembly)));
        return data == null ? null : new GameInstall(Path.GetFullPath(directory), Path.GetFullPath(data), GameBuild.Find(directory));
    }

    /// <summary>Steam's library directories, from a Steam root's libraryfolders.vdf.</summary>
    public static IEnumerable<string> Libraries(string steamRoot)
    {
        yield return steamRoot;
        string list = Path.Combine(steamRoot, "steamapps", "libraryfolders.vdf");
        if (!File.Exists(list)) yield break;
        foreach (Match m in Regex.Matches(File.ReadAllText(list), "\"path\"\\s+\"((?:[^\"\\\\]|\\\\.)*)\""))
            yield return m.Groups[1].Value.Replace("\\\\", "\\");
    }

    private static IEnumerable<string> SteamRoots()
    {
        string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var roots = new List<string>();
        if (OperatingSystem.IsWindows())
        {
            foreach (string? programs in new[] { Environment.GetEnvironmentVariable("ProgramFiles(x86)"), Environment.GetEnvironmentVariable("ProgramFiles") })
                if (!string.IsNullOrEmpty(programs)) roots.Add(Path.Combine(programs, "Steam"));
        }
        else if (OperatingSystem.IsMacOS())
        {
            roots.Add(Path.Combine(home, "Library", "Application Support", "Steam"));
        }
        else
        {
            roots.Add(Path.Combine(Environment.GetEnvironmentVariable("XDG_DATA_HOME") is { Length: > 0 } x ? x : Path.Combine(home, ".local", "share"), "Steam"));
            roots.Add(Path.Combine(home, ".steam", "steam"));
            roots.Add(Path.Combine(home, ".var", "app", "com.valvesoftware.Steam", ".local", "share", "Steam"));
        }
        return roots.Where(System.IO.Directory.Exists)
            .Select(r => new DirectoryInfo(r).ResolveLinkTarget(returnFinalTarget: true)?.FullName ?? Path.GetFullPath(r))
            .Distinct();
    }

    /// <summary>
    /// The game's user directory (Godot's user://), worked out without the engine so
    /// it can be asked for before the engine is up, and by the manager.
    /// </summary>
    public static string UserDirectory()
    {
        string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        string parent;
        if (OperatingSystem.IsWindows()) parent = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
        else if (OperatingSystem.IsMacOS()) parent = Path.Combine(home, "Library", "Application Support");
        else parent = Environment.GetEnvironmentVariable("XDG_DATA_HOME") is { Length: > 0 } x ? x : Path.Combine(home, ".local", "share");
        return Path.Combine(parent, UserDirectoryName.Replace('/', Path.DirectorySeparatorChar));
    }

    /// <summary>Where the newest revocation list the host has seen is kept (Revocations.cs).</summary>
    public static string RevocationsFile(string userDirectory) =>
        Path.Combine(userDirectory, "umitoo", Revocations.FileName);

    /// <summary>Left by a restored backup for the host's next start (SaveBackup.cs).</summary>
    public static string RestoredMarker(string userDirectory) =>
        Path.Combine(userDirectory, "umitoo", "restored");

    /// <summary>Where a mod keeps its own files: umitoo/mods/&lt;id&gt; in the user directory.</summary>
    public static string ModDataDirectory(string userDirectory, string modId) =>
        Path.Combine(userDirectory, "umitoo", "mods", modId);
}
