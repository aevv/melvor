// How far the last start with mods got: a few lines the host writes as it goes
// (modding/api/Host.cs), so that after a crash on start the manager can name the mod
// that was loading (safe mode).
//
// <user directory>/umitoo/start.log, written afresh at each start:
//   start <host version>
//   load <id>          the mod's code is about to be loaded …
//   loaded <id>        … and was
//   run <phase> <id>   one of the mod's ModLoad, ModInit or ModReady is about to run …
//   ran <phase> <id>   … and returned (or threw, which the host catches: not a crash)
//   ready              every mod has had its ModReady: the game is up
//   closed             added by the manager when the game then ended with exit code 0,
//                      or when the player dismissed it: not a crash
//
// A record with neither "ready" nor "closed" is a start that did not finish. The mod
// named is the one whose "load" or "run" has no line after it; none, when the game went
// down between mods.
//
// The host writes it only as a player's host (not in developer mode, where a start is
// stopped half way all the time), and not in safe mode (MODHOST_SAFE: no mods are
// loaded), so the record of the start that failed stays until a start with mods works,
// or the player dismisses it. So `umitoo-manager --play` keeps starting in safe mode
// until something is changed in the manager.
using System;
using System.IO;

namespace Umitoo;

public sealed record StartRecord(bool Ready, bool Closed, string? Mod, string? Phase)
{
    /// <summary>The version of the host that wrote the record, from its first line.</summary>
    public string? Host { get; init; }

    public const string FileName = "start.log";

    public static string PathIn(string userDirectory) => Path.Combine(userDirectory, "umitoo", FileName);

    public bool Unfinished => !Ready && !Closed;

    /// <summary>What happened, for a player: only meant for an unfinished start.</summary>
    public string Says => "the game closed before it finished starting last time" + (Mod == null ? ""
        : Phase == null ? $", while loading {Mod}" : $", while {Mod} was starting ({Phase})");

    // --- the host's side: nothing here may stop the game starting

    public static void Begin(string userDirectory, string hostVersion)
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(PathIn(userDirectory))!);
            File.WriteAllText(PathIn(userDirectory), $"start {hostVersion}\n");
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }

    public static void Step(string userDirectory, string line)
    {
        try
        {
            if (File.Exists(PathIn(userDirectory))) File.AppendAllText(PathIn(userDirectory), line + "\n");
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }

    // --- the manager's side

    /// <summary>The last start's record, or null when there is none to read.</summary>
    public static StartRecord? Read(string userDirectory)
    {
        string[] lines;
        try
        {
            if (!File.Exists(PathIn(userDirectory))) return null;
            lines = File.ReadAllLines(PathIn(userDirectory));
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            return null;
        }
        bool ready = false, closed = false;
        string? mod = null, phase = null, host = null;
        foreach (string line in lines)
        {
            string[] words = line.Split(' ', StringSplitOptions.RemoveEmptyEntries);
            switch (words.Length > 0 ? words[0] : "")
            {
                case "start" when words.Length == 2: host = words[1]; break;
                case "load" when words.Length == 2: (mod, phase) = (words[1], null); break;
                case "run" when words.Length == 3: (mod, phase) = (words[2], words[1]); break;
                case "loaded" or "ran": (mod, phase) = (null, null); break;
                case "ready": ready = true; break;
                case "closed": closed = true; break;
            }
        }
        return new StartRecord(ready, closed, mod, phase) { Host = host };
    }

    /// <summary>The last start when it did not finish, else null.</summary>
    public static StartRecord? Failed(string userDirectory) => Read(userDirectory) is { Unfinished: true } record ? record : null;

    /// <summary>Marks an unfinished start as not a crash.</summary>
    public static void Close(string userDirectory)
    {
        if (Failed(userDirectory) != null) Step(userDirectory, "closed");
    }
}
