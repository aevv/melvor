// What the manager's window shows and does, with no window in it: the two lists as rows
// of plain text and flags, one status line, and a method per button. Every change to
// what is installed goes through the core's ModStore, after which both lists are made
// again from what is on disk, so a row is never edited in place and can't drift from it.
//
// A row says what the host will do with a mod before the game is started: the release
// check (Release.Check: reviewed, unreviewed, revoked, changed on disk) and the load plan
// (LoadPlan: a missing dependency, a mod made for another build) are the host's own code.
//
// Three things wait for a second press, each shown as a row with a yes and a cancel: a
// release behind a direct link (Pending), a start with a mod nobody reviewed or a cheat
// (PendingStart), and putting a save backup back (PendingRestore). A start that didn't
// finish last time is shown until it is dealt with or dismissed (Crash).
using System;
using System.Collections.Generic;
using System.Collections.ObjectModel;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Threading.Tasks;

namespace Umitoo.Manager;

public abstract class Notifier : INotifyPropertyChanged
{
    public event PropertyChangedEventHandler? PropertyChanged;

    protected void Set<T>(ref T field, T value, [CallerMemberName] string? name = null, params string[] also)
    {
        if (EqualityComparer<T>.Default.Equals(field, value)) return;
        field = value;
        Changed(name!);
        foreach (string other in also) Changed(other);
    }

    protected void Changed(string name) => PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(name));
}

/// <summary>One installed mod. Problem: why the host won't load it, or what it will say of it.</summary>
public sealed record InstalledRow(
    string Id, string Name, string Version, string Description, bool Enabled, string Review, bool ReviewIsBad, bool IsCheat,
    string? Problem, bool ProblemStops, RegistryMod? Update)
{
    public bool HasProblem => Problem != null;
    public bool HasNote => Problem != null && !ProblemStops;
    public bool HasStop => Problem != null && ProblemStops;
    public bool HasDescription => Description != "";
    public bool HasUpdate => Update != null;
    public string UpdateText => Update == null ? "" : $"update to {Update.Version}";
    public bool ReviewIsFine => !ReviewIsBad;
}

/// <summary>One mod on the registry's list, or the release behind a direct link.</summary>
public sealed record BrowseRow(RegistryMod Mod, string? InstalledVersion, string? Note)
{
    public string Name => Mod.Name;
    public string Line => $"{Mod.Version} · by {Mod.Author}" + (Mod.Downloads > 0 ? $" · {Mod.Downloads} download{(Mod.Downloads == 1 ? "" : "s")}" : "");
    public string Description => Mod.Description;
    public bool HasDescription => Mod.Description != "";
    public bool IsCheat => Mod.IsCheat;
    public bool Unreviewed => !Mod.Reviewed;
    public bool HasNote => Note != null;
    public bool IsCurrent => InstalledVersion == Mod.Version;
    public bool CanInstall => !IsCurrent;
    public string Action => InstalledVersion == null ? "install" : IsCurrent ? "installed" : $"install {Mod.Version}";
}

/// <summary>One copy of the saves.</summary>
public sealed record BackupRow(BackupInfo Backup)
{
    public string When => Backup.When.ToString("d MMM yyyy, HH:mm", System.Globalization.CultureInfo.InvariantCulture).ToLowerInvariant();
    public string Why => Backup.Why;
    public string Detail => $"{Backup.Files} file{(Backup.Files == 1 ? "" : "s")} · {Math.Max(1, Backup.Bytes / 1024)} KB";
}

/// <summary>One profile: a named set of mods.</summary>
public sealed record ProfileRow(ProfileInfo Profile, string Mods)
{
    public string Name => Profile.Name;
    public bool Current => Profile.Current;
    public bool OwnSaves => Profile.OwnSaves;
    public bool CanSwitch => !Profile.Current;
    public bool CanRemove => !Profile.Current && Profile.Name != ModStore.DefaultProfile;
}

public sealed class ManagerModel : Notifier
{
    private readonly ModStore _store;
    private readonly RegistryClient _registry;
    private readonly GameInstall? _game;
    // the host beside the manager, and the one a start would use now (ModStore.Host)
    private readonly HostFiles _bundled;
    private HostFiles _host;
    private IReadOnlyList<RegistryMod> _listed = Array.Empty<RegistryMod>();
    private bool _listLoaded;

    private readonly Func<bool> _gameRunning;

    /// <summary>gameRunning: Launcher.GameRunning unless a check stands in for it.</summary>
    public ManagerModel(ModStore store, RegistryClient registry, GameInstall? game, HostFiles host, Func<bool>? gameRunning = null)
    {
        (_store, _registry, _game, _bundled, _host) = (store, registry, game, host, host);
        _gameRunning = gameRunning ?? Launcher.GameRunning;
        // a fetched host whose first start nobody saw the end of
        string? gaveUp = _gameRunning() ? null : _store.SettleHost();
        Reload();
        if (gaveUp != null) Say(gaveUp, error: true);
    }

    public ObservableCollection<InstalledRow> Installed { get; } = new();
    public ObservableCollection<BrowseRow> Browse { get; } = new();

    public ObservableCollection<BackupRow> Backups { get; } = new();
    public ObservableCollection<ProfileRow> Profiles { get; } = new();

    public string GameLine => (_game == null
        ? "game not found (is it installed through Steam?)"
        : $"game build {_game.Build?.Major.ToString() ?? "unknown"} · host {_host.Version}")
        + (Profiles.Count > 1 ? $" · profile {_store.Profile}" : "");
    public string RegistryHost => new Uri(_registry.Url).Host;

    private string _status = "";
    public string Status { get => _status; private set => Set(ref _status, value); }
    private bool _statusIsError;
    public bool StatusIsError { get => _statusIsError; private set => Set(ref _statusIsError, value, nameof(StatusIsError), nameof(StatusIsFine)); }
    public bool StatusIsFine => !_statusIsError;

    private bool _busy;
    public bool Busy { get => _busy; private set => Set(ref _busy, value, nameof(Busy), nameof(Idle)); }
    public bool Idle => !_busy;

    private string _search = "";
    public string Search { get => _search; set { Set(ref _search, value); FillBrowse(); } }

    private string _link = "";
    public string Link { get => _link; set => Set(ref _link, value); }

    private BrowseRow? _pending;
    /// <summary>A release looked up by its link, waiting for a yes.</summary>
    public BrowseRow? Pending { get => _pending; private set => Set(ref _pending, value, nameof(Pending), nameof(HasPending)); }
    public bool HasPending => _pending != null;

    private string? _pendingStart;
    /// <summary>What a player should know before the game is started with these mods, waiting for a yes.</summary>
    public string? PendingStart { get => _pendingStart; private set => Set(ref _pendingStart, value, nameof(PendingStart), nameof(HasPendingStart)); }
    public bool HasPendingStart => _pendingStart != null;

    private BackupRow? _pendingRestore;
    /// <summary>A backup picked to be put back, waiting for a yes.</summary>
    public BackupRow? PendingRestore { get => _pendingRestore; private set => Set(ref _pendingRestore, value, nameof(PendingRestore), nameof(HasPendingRestore), nameof(RestoreText)); }
    public bool HasPendingRestore => _pendingRestore != null;
    public string RestoreText => _pendingRestore == null ? "" :
        $"put the saves of {_pendingRestore.When} back? the saves as they are now are backed up first, so this can be undone. " +
        (_store.OwnSaves ? "" : "steam cloud gets them at the next start with mods, so start that way once before playing without");

    private StartRecord? _crash;
    /// <summary>The last start with mods, when it did not finish.</summary>
    public string? Crash => _crash == null ? null
        : _crash.Mod is { } id ? _crash.Says.Replace(id, Installed.FirstOrDefault(r => r.Id == id)?.Name ?? id)
        : _crash.Says + ". one of the mods that are on may be why";
    public bool HasCrash => _crash != null;
    public string CrashAction => _crash?.Mod is { } id ? $"switch {Installed.FirstOrDefault(r => r.Id == id)?.Name ?? id} off" : "switch every mod off";

    private string _newProfile = "";
    public string NewProfile { get => _newProfile; set => Set(ref _newProfile, value); }
    private bool _newProfileOwnSaves;
    public bool NewProfileOwnSaves { get => _newProfileOwnSaves; set => Set(ref _newProfileOwnSaves, value); }

    public string BackupsTitle => $"backups ({Backups.Count})";
    public bool NoBackups => Backups.Count == 0;
    public string BackupsLine => _store.OwnSaves
        ? $"the saves of the profile {_store.Profile}, which has its own. copied before every start, every {SaveBackup.Every.TotalMinutes:0} minutes while the game runs, and when it closes"
        : $"your saves, copied before every start, every {SaveBackup.Every.TotalMinutes:0} minutes while the game runs, and when it closes";
    public string InstalledTitle => $"installed ({Installed.Count})";
    public bool NothingInstalled => Installed.Count == 0;
    public bool AnyUpdate => Installed.Any(r => r.HasUpdate);
    public string BrowseEmpty => !_listLoaded ? "" : _listed.Count == 0 ? "no mods on the registry yet" : Browse.Count == 0 ? "nothing matches" : "";
    public bool HasBrowseEmpty => BrowseEmpty != "";
    // the mods the host will load: on, and nothing known against them
    private int Loading => Installed.Count(r => r.Enabled && !r.HasStop);
    public string PlayText => Loading is var on && on > 0 ? $"play with {on} mod{(on == 1 ? "" : "s")}" : "play with mods";

    private void Say(string text, bool error = false)
    {
        StatusIsError = error;
        Status = text;
    }

    // --- the lists, from what is on disk and what the registry last said

    private static (string Text, bool Bad) ReviewOf(ReleaseCheck check) => check.State switch
    {
        ReleaseState.Reviewed => ("reviewed", false),
        ReleaseState.Unreviewed => ("unreviewed", true),
        ReleaseState.Revoked => ("revoked", true),
        ReleaseState.Bad => ("changed on disk", true),
        _ => ("not a release", true),
    };

    private void Reload()
    {
        StoreListing listing = _store.Installed();
        _host = _store.Host(_bundled);
        LoadPlan plan = LoadPlan.Make(listing.Mods.Where(m => m.Enabled && m.Refusal == null).Select(m => m.Manifest), _game?.Build, hostVersion: _host.Version);
        Dictionary<string, string> refused = plan.Refused.GroupBy(p => p.Mod.Id).ToDictionary(g => g.Key, g => g.First().Reason);

        Installed.Clear();
        foreach (InstalledMod mod in listing.Mods.OrderBy(m => m.Manifest.DisplayName, StringComparer.OrdinalIgnoreCase))
        {
            (string review, bool bad) = ReviewOf(mod.Release);
            string? stop = mod.Refusal ?? (mod.Enabled && refused.TryGetValue(mod.Id, out string? reason) ? reason : null);
            string? note = stop == null && mod.Release.Note != null ? $"the registry took its review back: {mod.Release.Note}" : null;
            RegistryMod? newer = _listed.FirstOrDefault(l => l.Id == mod.Id && mod.Manifest.Version is { } have && l.SemVer.CompareTo(have) > 0);
            Installed.Add(new InstalledRow(mod.Id, mod.Manifest.DisplayName, mod.Manifest.DisplayVersion, mod.Manifest.Description ?? "", mod.Enabled,
                review, bad, mod.Manifest.Tags.Contains("cheat"), stop == null ? note : "won't load: " + stop, stop != null, newer));
        }
        foreach ((string name, string problem) in listing.Broken)
            Installed.Add(new InstalledRow(name, name, "", "", false, "not a mod", true, false, problem, true, null));
        FillBrowse();

        Backups.Clear();
        foreach (BackupInfo backup in SaveBackup.All(_store.BackupsDirectory)) Backups.Add(new BackupRow(backup));
        if (_pendingRestore != null && Backups.All(b => b.Backup.Directory != _pendingRestore.Backup.Directory)) PendingRestore = null;
        Profiles.Clear();
        foreach (ProfileInfo profile in _store.Profiles())
            Profiles.Add(new ProfileRow(profile, profile.Mods.Count == 0 ? "no mods on" : string.Join(", ", profile.Mods.Select(id => listing.Find(id)?.Manifest.DisplayName ?? id + " (not installed)"))));
        _crash = StartRecord.Failed(_store.UserDirectory);
        foreach (string name in new[] { nameof(InstalledTitle), nameof(NothingInstalled), nameof(AnyUpdate), nameof(PlayText), nameof(BackupsTitle), nameof(NoBackups), nameof(BackupsLine),
            nameof(GameLine), nameof(Crash), nameof(HasCrash), nameof(CrashAction), nameof(RestoreText) }) Changed(name);
    }

    private string? NoteOf(RegistryMod mod)
    {
        if (mod.Game != null && _game?.Build is { } build && VersionRange.TryParse(mod.Game, out VersionRange game) && !game.Holds(build))
            return $"made for game build {mod.Game}, yours is {build.Major}: it won't load";
        if (mod.Host != null && VersionRange.TryParse(mod.Host, out VersionRange host) && !host.Holds(_host.Version))
            return $"needs host {mod.Host}, this is {_host.Version}: it won't load";
        return null;
    }

    private BrowseRow RowOf(RegistryMod mod) =>
        new(mod, Installed.FirstOrDefault(r => r.Id == mod.Id && r.Version != "")?.Version, NoteOf(mod));

    private void FillBrowse()
    {
        string[] words = _search.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        bool Matches(RegistryMod m) => words.All(w => m.Name.Contains(w, StringComparison.OrdinalIgnoreCase) || m.Id.Contains(w, StringComparison.OrdinalIgnoreCase)
            || m.Description.Contains(w, StringComparison.OrdinalIgnoreCase) || m.Author.Contains(w, StringComparison.OrdinalIgnoreCase) || m.Tags.Any(t => t.Equals(w, StringComparison.OrdinalIgnoreCase)));
        Browse.Clear();
        foreach (RegistryMod mod in _listed.Where(Matches)) Browse.Add(RowOf(mod));
        if (_pending != null) Pending = RowOf(_pending.Mod);
        Changed(nameof(BrowseEmpty));
        Changed(nameof(HasBrowseEmpty));
    }

    // --- one thing at a time: every button goes through here

    private async Task Do(string doing, Func<Task<string>> work)
    {
        if (Busy) return;
        Busy = true;
        Say(doing);
        try
        {
            Say(await work());
        }
        catch (Exception e) when (e is RegistryException or StoreException or PackageException or LaunchException or RevocationsException)
        {
            Say(e.Message, error: true);
        }
        finally
        {
            Busy = false;
            Reload();
        }
    }

    /// <summary>The registry's list, its revocation list and a newer host if it has one. Run at start and by the refresh button.</summary>
    public Task RefreshAsync() => Do($"asking {RegistryHost}", async () =>
    {
        _listed = await _registry.ListAsync();
        _listLoaded = true;
        string revoked = "";
        try
        {
            string list = await _registry.RevocationsAsync();
            if (await Task.Run(() => _store.KeepRevocations(list))) revoked = " · the revocation list was updated";
        }
        catch (Exception e) when (e is RegistryException or RevocationsException)
        {
            revoked = " · the revocation list was not updated: " + e.Message;
        }
        // for the next start: a game that is running keeps the host it was started with
        if (await HostUpdate.TryFetchAsync(_registry, _store, _bundled) is { } host) revoked += " · " + host;
        Reload();
        int updates = Installed.Count(r => r.HasUpdate);
        return $"{_listed.Count} mod{(_listed.Count == 1 ? "" : "s")} on the registry" + (updates > 0 ? $" · {updates} update{(updates == 1 ? "" : "s")}" : "") + revoked;
    });

    // The mod, then whatever it needs that isn't installed and is on the list.
    private async Task<string> InstallWithDependencies(RegistryMod mod)
    {
        var done = new List<string>();
        var missing = new List<string>();
        var queue = new Queue<RegistryMod>(new[] { mod });
        var seen = new HashSet<string> { mod.Id };
        while (queue.Count > 0)
        {
            RegistryMod next = queue.Dequeue();
            Say($"downloading {next.Name} {next.Version}");
            byte[] archive = await _registry.DownloadAsync(next);
            InstalledMod installed = await Task.Run(() => _store.Install(archive, next.Id, next.Version));
            done.Add($"{installed.Manifest.DisplayName} {installed.Manifest.DisplayVersion}");
            StoreListing have = _store.Installed();
            foreach (string id in installed.Manifest.Dependencies.Keys.Where(id => have.Find(id) == null && seen.Add(id)))
            {
                if (_listed.FirstOrDefault(l => l.Id == id) is { } dependency) queue.Enqueue(dependency);
                else missing.Add(id);
            }
        }
        return "installed " + string.Join(", ", done) + (missing.Count > 0 ? $" · it needs {string.Join(", ", missing)}, which the registry doesn't list" : "");
    }

    public Task InstallAsync(RegistryMod mod) => Do($"downloading {mod.Name} {mod.Version}", () => InstallWithDependencies(mod));

    public Task UpdateAllAsync() => Do("updating", async () =>
    {
        List<RegistryMod> updates = Installed.Where(r => r.Update != null).Select(r => r.Update!).ToList();
        if (updates.Count == 0) return "everything is up to date";
        foreach (RegistryMod update in updates) await InstallWithDependencies(update);
        return $"updated {string.Join(", ", updates.Select(u => $"{u.Name} to {u.Version}"))}";
    });

    public Task SetEnabledAsync(InstalledRow row, bool enabled) => Do("", async () =>
    {
        await Task.Run(() => _store.SetEnabled(row.Id, enabled));
        return $"{row.Name} is {(enabled ? "on" : "off")}";
    });

    public Task RemoveAsync(InstalledRow row) => Do($"removing {row.Name}", async () =>
    {
        await Task.Run(() =>
        {
            if (Manifest.IsId(row.Id)) _store.Remove(row.Id);
            // a directory that never was a mod: named by its folder
            foreach (string parent in new[] { _store.ModsDirectory, _store.OffDirectory })
                if (row.Id == Path.GetFileName(row.Id) && Directory.Exists(Path.Combine(parent, row.Id))) Directory.Delete(Path.Combine(parent, row.Id), recursive: true);
        });
        return $"removed {row.Name}";
    });

    /// <summary>Looks a direct link up. The release waits in Pending for ConfirmPendingAsync.</summary>
    public Task LookUpAsync() => Do("looking the link up", async () =>
    {
        Pending = null;
        string code = _registry.CodeOf(Link) ?? throw new RegistryException($"not a link to a release on {RegistryHost} (it looks like https://{RegistryHost}/r/…)");
        RegistryMod mod = await _registry.ReleaseAsync(code) ?? throw new RegistryException("no release behind that link: it may have been taken down");
        Pending = RowOf(mod);
        return mod.Reviewed ? $"{mod.Name} {mod.Version}" : $"{mod.Name} {mod.Version} has not been reviewed";
    });

    public Task ConfirmPendingAsync()
    {
        if (Pending is not { } pending) return Task.CompletedTask;
        return Do($"downloading {pending.Name}", async () =>
        {
            string said = await InstallWithDependencies(pending.Mod);
            Pending = null;
            Link = "";
            return said;
        });
    }

    public void CancelPending() => Pending = null;

    // --- profiles

    public Task CreateProfileAsync() => Do("", async () =>
    {
        string name = ModStore.ProfileName(NewProfile) ?? throw new StoreException("a profile's name is up to 24 letters, digits, spaces, - or _");
        bool own = NewProfileOwnSaves;
        await Task.Run(() => _store.CreateProfile(name, own));
        NewProfile = "";
        NewProfileOwnSaves = false;
        return $"made the profile {name} with the mods that are on now" + (own ? ", and a copy of your saves for it to play on" : "");
    });

    public Task SwitchProfileAsync(ProfileRow row) => Do("", async () =>
    {
        if (_gameRunning()) throw new StoreException("the game is running: close it before switching profile");
        PendingStart = null;
        PendingRestore = null;
        IReadOnlyList<string> missing = await Task.Run(() => _store.SwitchProfile(row.Name));
        return $"switched to {row.Name}" + (row.OwnSaves ? " · it plays on its own saves" : "") + (missing.Count > 0 ? $" · not installed any more: {string.Join(", ", missing)}" : "");
    });

    public Task RemoveProfileAsync(ProfileRow row) => Do("", async () =>
    {
        string? kept = await Task.Run(() => _store.RemoveProfile(row.Name));
        return $"removed the profile {row.Name}" + (kept == null ? "" : $" · its saves are kept in {kept}");
    });

    // --- backups

    public Task BackUpNowAsync() => Do("", async () =>
    {
        string? made = await Task.Run(() => SaveBackup.Make(_store.UserDirectory, _store.BackupsDirectory, SaveBackup.Manual));
        return made != null ? "saves backed up"
            : SaveBackup.SaveDirectories(_store.UserDirectory).Count == 0 ? "no saves to back up yet" : "nothing has changed since the newest backup";
    });

    public void AskRestore(BackupRow row)
    {
        PendingRestore = row;
        Say("");
    }

    public void CancelRestore() => PendingRestore = null;

    public Task ConfirmRestoreAsync()
    {
        if (PendingRestore is not { } row) return Task.CompletedTask;
        return Do("putting the saves back", async () =>
        {
            int files = await Task.Run(() => SaveBackup.Restore(row.Backup.Directory, _store.UserDirectory, _store.BackupsDirectory, _gameRunning()));
            PendingRestore = null;
            return $"the saves of {row.When} are back ({files} file{(files == 1 ? "" : "s")})" + (_store.OwnSaves ? "" : " · start with mods next, so steam cloud gets them");
        });
    }

    // --- a start that didn't finish

    public Task SwitchCrashedOffAsync() => Do("", async () =>
    {
        if (_crash is not { } crash) return "";
        List<string> ids = crash.Mod is { } one ? new List<string> { one } : Installed.Where(r => r.Enabled && Manifest.IsId(r.Id)).Select(r => r.Id).ToList();
        await Task.Run(() =>
        {
            foreach (string id in ids)
                if (_store.Installed().Find(id) != null) _store.SetEnabled(id, false);
            StartRecord.Close(_store.UserDirectory);
        });
        return ids.Count == 1 ? $"{Installed.FirstOrDefault(r => r.Id == ids[0])?.Name ?? ids[0]} is off" : "every mod is off";
    });

    public void DismissCrash()
    {
        StartRecord.Close(_store.UserDirectory);
        Reload();
    }

    // --- starting the game

    // What a player is told each time before a start with a mod nobody checked, or a cheat.
    private string? StartWarning()
    {
        List<InstalledRow> loading = Installed.Where(r => r.Enabled && !r.HasStop).ToList();
        string Names(IEnumerable<InstalledRow> rows) => string.Join(", ", rows.Select(r => r.Name));
        var parts = new List<string>();
        if (loading.Where(r => r.ReviewIsBad).ToList() is { Count: > 0 } unreviewed)
            parts.Add($"nobody has checked {Names(unreviewed)}: a mod is code that runs on your computer");
        if (loading.Where(r => r.IsCheat).ToList() is { Count: > 0 } cheats)
            parts.Add($"{Names(cheats)} {(cheats.Count == 1 ? "is a cheat" : "are cheats")}: what {(cheats.Count == 1 ? "it changes" : "they change")} stays in your save");
        return parts.Count == 0 ? null : string.Join(". ", parts);
    }

    public void CancelStart() => PendingStart = null;

    /// <summary>
    /// Starts the game, with the mods that are on or without the host at all. With a mod
    /// that is unreviewed or a cheat the first press only asks (PendingStart); confirmed
    /// is the second.
    /// </summary>
    public Task PlayAsync(bool modded, bool confirmed = false)
    {
        if (modded && !confirmed && !Busy && StartWarning() is { } warning)
        {
            PendingStart = warning;
            Say("");
            return Task.CompletedTask;
        }
        PendingStart = null;
        return Do("starting the game", async () =>
        {
            int on = Loading;
            int before = SaveBackup.All(modded ? _store.BackupsDirectory : _store.RealBackupsDirectory).Count;
            Process game = await Task.Run(() => Launcher.Start(_game, _host, _store, modded, logFile: _store.LogFile));
            bool backedUp = SaveBackup.All(modded ? _store.BackupsDirectory : _store.RealBackupsDirectory).Count > before;
            _ = Stay(game, modded);
            return (modded ? $"the game is starting with {on} mod{(on == 1 ? "" : "s")}" : "the game is starting without mods") + (backedUp ? " · saves backed up" : "");
        });
    }

    // With the game until it closes: the backups (Launcher.Watch), the host's own summary
    // of the start, and both lists again at the end (new backups, a start that failed).
    private async Task Stay(Process game, bool modded)
    {
        Task<string?> watch = Launcher.Watch(game, _store, modded);
        if (modded) await WatchStart(game);
        string? gaveUp = await watch;
        game.Dispose();
        if (Busy) return;
        Reload();
        if (gaveUp != null) Say(gaveUp, error: true);
    }

    // The host's own summary line, once the game has written it: how many mods it loaded
    // and how many it refused, which is the answer to "did that work".
    private async Task WatchStart(Process game)
    {
        const string mark = "MODHOST: modded: ";
        for (int i = 0; i < 120; i++)
        {
            await Task.Delay(500);
            string? line = null;
            try
            {
                using var log = new FileStream(_store.LogFile, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
                using var reader = new StreamReader(log);
                while (reader.ReadLine() is { } read)
                    if (read.StartsWith(mark, StringComparison.Ordinal)) { line = read[mark.Length..]; break; }
            }
            catch (IOException) { }
            if (line != null)
            {
                if (!Busy) Say("the game says: " + line, error: line.Contains("not loaded"));
                break;
            }
            if (game.HasExited)
            {
                if (!Busy) Say($"the game closed before the mods were loaded (see {_store.LogFile})", error: true);
                break;
            }
        }
    }
}
