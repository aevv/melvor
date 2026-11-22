// Starting the game, with the mods that are switched on or as Steam would start it.
// This is modding/run-stock.sh for a player:
// the same variables, but never developer mode, so the host loads verified releases
// only (modding/api/Host.cs).
//
// The host is used where it lies:
//   <home>/loader/ModHost.Loader.dll   and the rest of the host beside it
//   <home>/preload/libmodhost.so       what gets the loader into the game (Linux), with
//                                      engine-table.txt beside it; a host release has
//                                      them in preload/linux-x64/
// The one beside the manager (HostFiles.Find): <home> is UMITOO_HOME, or the directory
// above the running program, the layout modding/build.sh makes under build/modhost and
// the same one the CLI looks for. A newer one fetched from the registry is in the
// manager's own directory; ModStore.Host picks between them (Hosts.cs), and Start is
// given the one it picked.
//
// Linux only so far: the way in is LD_PRELOAD (modding/preload). The game is
// started directly, not through Steam's Play button, so Steam has to be running, and
// the game refuses a second copy of itself.
//
// The saves are copied before every start, while the game runs and when it closes
// (SaveBackup.cs; Watch here is the part that waits). A profile with its own saves is
// started in its own user directory with Steam Cloud off (Profiles.cs). safe: the host
// is there and loads no mod (MODHOST_SAFE), for the start after one that didn't finish
// (StartRecord.cs).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading.Tasks;

namespace Umitoo;

public sealed class LaunchException(string message) : Exception(message);

/// <summary>
/// Where a host's files are. Problem says what is missing, or is null. Fetched: the
/// version of a host release fetched from the registry; null for the one beside the
/// manager, which was built with it and so has the version this program was built with.
/// </summary>
public sealed record HostFiles(string Home, SemVer? Fetched = null)
{
    public SemVer Version => Fetched ?? LoadPlan.HostVersion;
    public string Loader => Path.Combine(Home, "loader", "ModHost.Loader.dll");
    public string Preload => Path.Combine(Home, "preload", "linux-x64", "libmodhost.so") is var released && File.Exists(released)
        ? released
        : Path.Combine(Home, "preload", "libmodhost.so");

    public static HostFiles Find() => new(Environment.GetEnvironmentVariable("UMITOO_HOME") is { Length: > 0 } given
        ? Path.GetFullPath(given)
        : Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..")));

    public string? Problem =>
        !File.Exists(Loader) || !File.Exists(Path.Combine(Home, "loader", "Umitoo.Api.dll")) ? $"the mod host is not in {Home} (no loader)"
        : !File.Exists(Preload) ? $"the mod host is not whole in {Home} (no preload library)"
        : null;
}

public static class Launcher
{
    private const string LinuxBinary = "MelvorIdle2.x86_64";

    /// <summary>Why a modded start can't be made on this system at all, or null.</summary>
    public static string? Unsupported => OperatingSystem.IsLinux() ? null : "starting the game with mods only works on Linux so far";

    public static bool SteamRunning() => Named("steam").Any();

    /// <summary>Whether a copy of the game is running (the system cuts a process's name short, so by its start).</summary>
    public static bool GameRunning() => Process.GetProcesses().Any(p =>
    {
        try { return p.ProcessName.StartsWith("MelvorIdle2", StringComparison.Ordinal); }
        catch (InvalidOperationException) { return false; }
        finally { p.Dispose(); }
    });

    private static IEnumerable<Process> Named(string name) => Process.GetProcessesByName(name);

    /// <summary>What stops a start right now, or null: checked again by Start.</summary>
    public static string? Blocker(GameInstall? game, HostFiles? host)
    {
        if (game == null) return "the game was not found through Steam";
        if (host != null && Unsupported is { } unsupported) return unsupported;
        if (host?.Problem is { } problem) return problem;
        if (!File.Exists(Path.Combine(game.Directory, LinuxBinary))) return $"the game's program is not in {game.Directory}";
        if (GameRunning()) return "the game is already running";
        if (!SteamRunning()) return "Steam is not running";
        return null;
    }

    /// <summary>
    /// How to start the game. host and store null: as it is without mods. logFile: where
    /// the game's output goes (null: to this program's own). Nothing is started here.
    /// </summary>
    public static ProcessStartInfo StartInfo(GameInstall game, HostFiles? host, ModStore? store, IEnumerable<string>? engineArgs = null, string? logFile = null, bool safe = false)
    {
        var info = new ProcessStartInfo { WorkingDirectory = game.Directory, UseShellExecute = false };
        // through a shell, so the game is "./MelvorIdle2…" in its own directory, as every
        // other way of starting it has it. With a log file, that file is the game's own
        // output and not a pipe to this program: the game outlives the manager, and must
        // not be writing into a closed pipe when it does
        info.FileName = "/bin/sh";
        info.ArgumentList.Add("-c");
        if (logFile == null) info.ArgumentList.Add("exec \"$@\"");
        else
        {
            Directory.CreateDirectory(Path.GetDirectoryName(logFile)!);
            info.ArgumentList.Add("log=\"$1\"; shift; exec \"$@\" > \"$log\" 2>&1");
        }
        info.ArgumentList.Add("sh");
        if (logFile != null) info.ArgumentList.Add(logFile);
        info.ArgumentList.Add("./" + LinuxBinary);
        foreach (string arg in engineArgs ?? Array.Empty<string>()) info.ArgumentList.Add(arg);

        // what Steam sets when it starts the game itself
        info.Environment["SteamAppId"] = GameBuild.AppId;
        info.Environment["SteamGameId"] = GameBuild.AppId;
        // nothing of a developer's shell reaches a player's start: the profile switch is
        // the one thing a caller may hand on (modding/api/Profile.cs)
        foreach (string name in info.Environment.Keys.Where(k => k.StartsWith("MODHOST_", StringComparison.Ordinal) && k != "MODHOST_PROFILE" && k != "MODHOST_REVOCATIONS").ToList())
            info.Environment.Remove(name);
        if (host == null || store == null) return info;

        Directory.CreateDirectory(store.ModsDirectory);
        info.Environment["MODHOST_LOADER"] = host.Loader;
        info.Environment["MODHOST_MODS"] = store.ModsDirectory;
        // every mod's shaders/ directory, in mod order
        info.Environment["MODHOST_SHADER_PATH"] = string.Join(':', Directory.GetDirectories(store.ModsDirectory)
            .Select(d => Path.Combine(d, "shaders")).Where(Directory.Exists).OrderBy(d => d, StringComparer.Ordinal));
        info.Environment["LD_PRELOAD"] = info.Environment.TryGetValue("LD_PRELOAD", out string? already) && !string.IsNullOrEmpty(already)
            ? host.Preload + ":" + already
            : host.Preload;
        if (safe) info.Environment["MODHOST_SAFE"] = "1";
        if (store.DataHome is { } home)
        {
            info.Environment["XDG_DATA_HOME"] = home;
            info.Environment["MODHOST_PROFILE"] = "1";
        }
        return info;
    }

    /// <summary>
    /// Starts the game, after a copy of the saves it will play on: with the store's mods
    /// (modded), or as Steam would start it. Throws LaunchException with the reason when
    /// it can't. The process is the caller's to wait for or leave; hand it to Watch for
    /// the backups made while it runs.
    /// </summary>
    public static Process Start(GameInstall? game, HostFiles host, ModStore store, bool modded = true, bool safe = false, IEnumerable<string>? engineArgs = null, string? logFile = null)
    {
        if (Blocker(game, modded ? host : null) is { } blocker) throw new LaunchException(blocker);
        try
        {
            if (modded)
            {
                SaveBackup.Make(store.UserDirectory, store.BackupsDirectory, SaveBackup.Start);
                store.ShareRevocations();
                store.HostStarting(host, safe);
            }
            else
            {
                // without the host the game takes Steam Cloud's copy over the restored one
                if (File.Exists(GameInstall.RestoredMarker(store.RealUserDirectory)))
                    throw new LaunchException("a backup was put back and Steam Cloud doesn't have it yet: start with mods once first (switch them off if you like), or the game would undo it");
                SaveBackup.Make(store.RealUserDirectory, store.RealBackupsDirectory, SaveBackup.Plain);
            }
            return Process.Start(StartInfo(game!, modded ? host : null, modded ? store : null, engineArgs, logFile, safe)) ?? throw new LaunchException("the game did not start");
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
        {
            throw new LaunchException(e.Message);
        }
    }

    /// <summary>
    /// Stays with a game Start made until it closes: a copy of the saves every `every`
    /// (SaveBackup.Every), one more when it closes, and a start that ended with exit code
    /// 0 before it was ready is marked as closed, not crashed (StartRecord.cs), and a
    /// fetched host's first start is judged (ModStore.SettleHost). The
    /// directories are the ones the game was started on, whatever profile is switched to
    /// meanwhile. Nothing here throws. Returns what to tell the player when a fetched host
    /// was given up on, else null.
    /// </summary>
    public static async Task<string?> Watch(Process game, ModStore store, bool modded, TimeSpan? every = null)
    {
        string user = modded ? store.UserDirectory : store.RealUserDirectory;
        string backups = modded ? store.BackupsDirectory : store.RealBackupsDirectory;
        void Copy(string kind)
        {
            try { SaveBackup.Make(user, backups, kind); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        }
        while (true)
        {
            Task exited = game.WaitForExitAsync();
            if (await Task.WhenAny(exited, Task.Delay(every ?? SaveBackup.Every)) == exited) break;
            // not while a save is being written
            for (int i = 0; i < 5 && !game.HasExited && !SaveBackup.Settled(user); i++) await Task.Delay(TimeSpan.FromSeconds(2));
            if (!game.HasExited) Copy(SaveBackup.Running);
        }
        Copy(SaveBackup.Closed);
        if (modded && game.ExitCode == 0) StartRecord.Close(user);
        // a fetched host's first start is judged now (Hosts.cs): the next one doesn't wait for it
        return modded ? store.SettleHost(game.ExitCode) : null;
    }
}
