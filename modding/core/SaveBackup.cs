// Copies of the game's saves, and putting one back.
// A backup is every <user directory>/<platform>/<account>/saves directory,
// under <backups>/<name>/ with the same path. Only saves: never the game's login token
// or anything else in the user directory.
//
// <name> is the date and time (-2, -3… for more in one second), then why it was made:
// 20261122-153000.start
//   start     before a start with mods          plain    before a start without mods
//   running   while the game was running        closed   when the game closed
//   manual    asked for in the manager          restore  what was there before a backup was put back
// (a name with no reason is from before there were any: before a start with mods).
//
// When they are made (Launcher.cs): before every start, every Every while a game the
// manager started is running, and when it closes. One that would be the same, byte for
// byte, as the newest there is isn't made, so an idle game doesn't fill the list.
//
// What is kept: the newest Keep whatever their age, and beyond those the last one of
// each day for Days days. Saves are small (a few hundred KB a set).
//
// Putting one back (Restore) first makes a backup of what is there, so it can be undone,
// then makes each saves directory in the backup the same as the backup. The game must
// not be running. The game's own Steam Cloud sync takes the cloud's copy over a local
// file whose time differs and deletes a local file the cloud doesn't have
// (GamesByMalcs.Melvor2.Saves/LocalCloudSaveStore.SyncLocalFileWithCloudAsync), so a
// restore also leaves a marker (GameInstall.RestoredMarker) that the host reads at the
// next start with mods: it then sends the local saves to the cloud instead
// (modding/api/RestoredSaves.cs). A start without the host would undo the restore, so
// Launcher refuses a plain start while the marker is there.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;

namespace Umitoo;

/// <summary>One backup on disk.</summary>
public sealed record BackupInfo(string Directory, DateTime When, string Kind, int Files, long Bytes)
{
    public string Name => Path.GetFileName(Directory);

    public string Why => Kind switch
    {
        SaveBackup.Start => "before a start with mods",
        SaveBackup.Plain => "before a start without mods",
        SaveBackup.Running => "while the game was running",
        SaveBackup.Closed => "when the game closed",
        SaveBackup.Manual => "made by hand",
        SaveBackup.Restored => "what was there before a backup was put back",
        _ => Kind,
    };
}

public static class SaveBackup
{
    public const string Start = "start", Plain = "plain", Running = "running", Closed = "closed", Manual = "manual", Restored = "restore";
    public const int Keep = 40;
    public const int Days = 60;
    public static readonly TimeSpan Every = TimeSpan.FromMinutes(10);
    private const string Stamp = "yyyyMMdd-HHmmss";

    /// <summary>Every saves directory with a file in it, under a user directory or a backup.</summary>
    public static IReadOnlyList<string> SaveDirectories(string directory)
    {
        var saves = new List<string>();
        if (!Directory.Exists(directory)) return saves;
        foreach (string platform in Directory.GetDirectories(directory).OrderBy(d => d, StringComparer.Ordinal))
            foreach (string account in Directory.GetDirectories(platform).OrderBy(d => d, StringComparer.Ordinal))
            {
                string dir = Path.Combine(account, "saves");
                if (Directory.Exists(dir) && Directory.EnumerateFiles(dir).Any()) saves.Add(dir);
            }
        return saves;
    }

    // every save file, by its path under the directory
    private static SortedDictionary<string, string> Files(string directory)
    {
        var files = new SortedDictionary<string, string>(StringComparer.Ordinal);
        foreach (string dir in SaveDirectories(directory))
            foreach (string file in Directory.GetFiles(dir))
                files[Path.GetRelativePath(directory, file)] = file;
        return files;
    }

    private static bool Same(SortedDictionary<string, string> a, SortedDictionary<string, string> b)
    {
        if (a.Count != b.Count || !a.Keys.SequenceEqual(b.Keys)) return false;
        foreach ((string name, string file) in a)
        {
            if (new FileInfo(file).Length != new FileInfo(b[name]).Length) return false;
            if (!File.ReadAllBytes(file).AsSpan().SequenceEqual(File.ReadAllBytes(b[name]))) return false;
        }
        return true;
    }

    /// <summary>
    /// The directory written, or null when there are no saves yet or they are the same
    /// as the newest backup's.
    /// </summary>
    public static string? Make(string userDirectory, string backupsDirectory, string kind = Start, DateTime? now = null)
    {
        SortedDictionary<string, string> files = Files(userDirectory);
        if (files.Count == 0) return null;
        if (All(backupsDirectory).FirstOrDefault() is { } newest && Same(files, Files(newest.Directory))) return null;

        DateTime at = now ?? DateTime.Now;
        // a second one in the same second is -2, whatever either is for, so names stay in order
        string stamp = at.ToString(Stamp, CultureInfo.InvariantCulture);
        int taken = Directory.Exists(backupsDirectory) ? Directory.GetDirectories(backupsDirectory, stamp + "*").Length : 0;
        string target = Path.Combine(backupsDirectory, $"{stamp}{(taken == 0 ? "" : "-" + (taken + 1))}.{kind}");
        while (Directory.Exists(target)) target = Path.Combine(backupsDirectory, $"{stamp}-{++taken + 1}.{kind}");
        foreach ((string name, string file) in files)
        {
            string to = Path.Combine(target, name);
            Directory.CreateDirectory(Path.GetDirectoryName(to)!);
            File.Copy(file, to);
        }
        Prune(backupsDirectory, at);
        return target;
    }

    /// <summary>Whether no save has been written in the last few seconds (the game may be part way through one).</summary>
    public static bool Settled(string userDirectory, DateTime? now = null) =>
        Files(userDirectory).Values.All(f => (now ?? DateTime.Now) - File.GetLastWriteTime(f) > TimeSpan.FromSeconds(3));

    /// <summary>Deletes what the rule in this file's header doesn't keep.</summary>
    public static void Prune(string backupsDirectory, DateTime? now = null)
    {
        DateTime today = (now ?? DateTime.Now).Date;
        var days = new HashSet<DateTime>();
        foreach (BackupInfo backup in All(backupsDirectory).Skip(Keep))
        {
            // newest first, so the first of a day met here is that day's last
            bool keep = (today - backup.When.Date).TotalDays <= Days && days.Add(backup.When.Date);
            if (!keep) Directory.Delete(backup.Directory, recursive: true);
        }
    }

    private static BackupInfo? Read(string directory)
    {
        string name = Path.GetFileName(directory);
        if (name.Length < Stamp.Length || !DateTime.TryParseExact(name[..Stamp.Length], Stamp, CultureInfo.InvariantCulture, DateTimeStyles.None, out DateTime when)) return null;
        int dot = name.LastIndexOf('.');
        var files = Files(directory).Values.Select(f => new FileInfo(f)).ToList();
        return new BackupInfo(directory, when, dot < 0 ? Start : name[(dot + 1)..], files.Count, files.Sum(f => f.Length));
    }

    /// <summary>The backups there are, newest first.</summary>
    public static IReadOnlyList<BackupInfo> All(string backupsDirectory) => !Directory.Exists(backupsDirectory)
        ? Array.Empty<BackupInfo>()
        : Directory.GetDirectories(backupsDirectory).Select(Read).OfType<BackupInfo>()
            .OrderByDescending(b => b.When).ThenByDescending(b => Sequence(b.Name)).ToList();

    // the n of <stamp>-n.<kind>; 1 when there is none
    private static int Sequence(string name)
    {
        string rest = name[Stamp.Length..];
        int dot = rest.IndexOf('.');
        if (dot >= 0) rest = rest[..dot];
        return rest.StartsWith('-') && int.TryParse(rest[1..], out int n) ? n : 1;
    }

    /// <summary>
    /// Puts a backup back (see this file's header). Returns how many files it wrote.
    /// Throws StoreException when the backup isn't one of this directory's or the game
    /// is running (gameRunning: Launcher.GameRunning, handed in so a check can say no).
    /// </summary>
    public static int Restore(string backup, string userDirectory, string backupsDirectory, bool gameRunning, DateTime? now = null)
    {
        if (gameRunning) throw new StoreException("the game is running: close it before putting a backup back");
        BackupInfo? info = All(backupsDirectory).FirstOrDefault(b => Path.GetFullPath(b.Directory) == Path.GetFullPath(backup));
        if (info == null || info.Files == 0) throw new StoreException("that backup is not there any more");
        try
        {
            Make(userDirectory, backupsDirectory, Restored, now);
            int written = 0;
            foreach (string from in SaveDirectories(backup))
            {
                string to = Path.Combine(userDirectory, Path.GetRelativePath(backup, from));
                Directory.CreateDirectory(to);
                var wanted = Directory.GetFiles(from).Select(Path.GetFileName).ToHashSet();
                foreach (string there in Directory.GetFiles(to))
                    if (!wanted.Contains(Path.GetFileName(there))) File.Delete(there);
                foreach (string file in Directory.GetFiles(from))
                {
                    File.Copy(file, Path.Combine(to, Path.GetFileName(file)), overwrite: true);
                    written++;
                }
            }
            string marker = GameInstall.RestoredMarker(userDirectory);
            Directory.CreateDirectory(Path.GetDirectoryName(marker)!);
            File.WriteAllText(marker, info.Name + "\n");
            return written;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            throw new StoreException(e.Message);
        }
    }
}
