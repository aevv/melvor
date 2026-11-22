// Checks the manager's window without showing one: the real window and model
// (../MainWindow.axaml, ../Model.cs) over a made-up store and a registry that isn't
// there, drawn off screen. Each step presses what a player would (through the model's
// methods, which is all the buttons call), checks what the rows then say, and writes a
// picture of the window to look at.
//
//   mise exec -- dotnet run --project modding/manager/shots [-- <directory for the pictures>]
//
// No game, no network, no window. The default directory is build/modhost/manager-shots.
//
//   … -- --live <store directory> [<directory for the pictures>]
//
// The other way round: nothing made up. The real registry (UMITOO_REGISTRY, or the usual
// one) and the keys built into the host, with the store in the directory given: lists
// what the registry has, installs every listed mod and checks each is a verified release
// on disk. Needs the network. modding/tests/manager-check.sh then starts the game on it.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;
#pragma warning disable CS0618 // Bitmap.Save(Stream): the plain PNG it writes is what is wanted
using Avalonia;
using Avalonia.Controls;
using Avalonia.Headless;
using Avalonia.Threading;
using Avalonia.VisualTree;
using Umitoo;
using Umitoo.Manager;

bool live = args.Length > 0 && args[0] == "--live";
if (live && args.Length < 2) { Console.Error.WriteLine("--live <store directory> [<directory for the pictures>]"); return 2; }
string root = Path.Combine(Path.GetTempPath(), "umitoo-shots-" + Guid.NewGuid().ToString("N"));
string shots = Path.GetFullPath(live ? (args.Length > 2 ? args[2] : Path.Combine("build", "modhost", "manager-shots")) : args.Length > 0 ? args[0] : Path.Combine("build", "modhost", "manager-shots"));
Directory.CreateDirectory(shots);
int failed = 0, passed = 0;
void Check(bool ok, string what)
{
    if (ok) { passed++; return; }
    failed++;
    Console.WriteLine("FAIL: " + what);
}
MainWindow Open(ManagerModel of)
{
    AppBuilder.Configure<App>().UseSkia().UseHeadless(new AvaloniaHeadlessPlatformOptions { UseHeadlessDrawing = false }).SetupWithoutStarting();
    var opened = new MainWindow { DataContext = of };
    opened.Show();
    return opened;
}
void Wait(Task task)
{
    while (!task.IsCompleted) { Dispatcher.UIThread.RunJobs(); Thread.Sleep(5); }
    task.GetAwaiter().GetResult();
    Dispatcher.UIThread.RunJobs();
}
void Shot(MainWindow of, string name, int tab)
{
    of.FindDescendantOfType<TabControl>()!.SelectedIndex = tab;
    Dispatcher.UIThread.RunJobs();
    AvaloniaHeadlessPlatform.ForceRenderTimerTick();
    Dispatcher.UIThread.RunJobs();
    using FileStream png = File.Create(Path.Combine(shots, name + ".png"));
    of.CaptureRenderedFrame()!.Save(png);
}

if (live)
{
    // the user directory is beside the store, so the real one's revocation list is not touched
    var realStore = new ModStore(args[1], Path.Combine(Path.GetFullPath(args[1]), "user"));
    using var realRegistry = new RegistryClient();
    var real = new ManagerModel(realStore, realRegistry, GameInstall.Find(), HostFiles.Find());
    MainWindow realWindow = Open(real);
    Wait(real.RefreshAsync());
    Check(!real.StatusIsError && real.Browse.Count > 0, $"{real.RegistryHost}: the list: {real.Status}");
    foreach (RegistryMod mod in real.Browse.Select(b => b.Mod).ToList())
    {
        Wait(real.InstallAsync(mod));
        InstalledMod? on = realStore.Installed().Find(mod.Id);
        Check(!real.StatusIsError && on is { Release.State: ReleaseState.Reviewed, Enabled: true } && on.Manifest.VersionText == mod.Version, $"{mod.Id} {mod.Version}: {real.Status}");
        Console.WriteLine($"{mod.Id} {mod.Version}: {real.Status}");
    }
    Shot(realWindow, "live-installed", 0);
    Shot(realWindow, "live-browse", 1);
    realWindow.Close();
    Console.WriteLine(failed == 0 ? $"ok: {passed} checks against {real.RegistryHost}, store in {realStore.Root}, pictures in {shots}" : $"{failed} FAILED, {passed} passed");
    return failed == 0 ? 0 : 1;
}

SigningKey key = SigningKey.Generate();
int n = 0;
byte[] Archive(string id, string version, string name, string description, bool reviewed = true, string more = "")
{
    string dir = Path.Combine(root, "src" + n++);
    Directory.CreateDirectory(dir);
    File.WriteAllText(Path.Combine(dir, "Mod.dll"), $"code of {id} {version}");
    File.WriteAllText(Path.Combine(dir, "mod.json"), $$"""{ "schema": 1, "id": "{{id}}", "name": "{{name}}", "version": "{{version}}", "description": "{{description}}", "assembly": "Mod.dll"{{more}} }""");
    Release made = Release.Make(Manifest.ReadDirectory(dir), reviewed);
    made.Sign(key);
    File.WriteAllText(Path.Combine(dir, Release.FileName), made.ToJson());
    string file = Path.Combine(root, "a" + n++ + ".zip");
    Package.Write(dir, file);
    return File.ReadAllBytes(file);
}

const string Registry = "https://mods.example";
var routes = new Dictionary<string, Func<(int, byte[])>>();
var listed = new List<string>();
string Json(string id, string version, string name, string description, string code, string more = "") =>
    $$"""{ "id": "{{id}}", "name": "{{name}}", "description": "{{description}}", "author": "aevv", "tags": [], "version": "{{version}}", "game": null, "host": null, "dependencies": {}, "size": 2048, "published": 1763700000, "downloads": 12, "license": "MIT", "source": "https://github.com/aevv/x", "page": "{{Registry}}/m/{{id}}", "download": "{{Registry}}/r/{{code}}/download"{{more}} }""";
void Serve(string code, byte[] archive) => routes[$"/r/{code}/download"] = () => (200, archive);
routes["/api/mods"] = () => (200, System.Text.Encoding.UTF8.GetBytes($$"""{ "mods": [ {{string.Join(", ", listed)}} ] }"""));

try
{
    string user = Path.Combine(root, "user");
    var store = new ModStore(Path.Combine(root, "store"), user, new[] { key.Public });
    // what is there before the window opens
    store.Install(Archive("aevv.crt", "0.1.0", "CRT", "scanlines and a curved screen, as a shader"));
    store.Install(Archive("aevv.xpboost", "1.0.0", "XP Boost", "a slider for how much xp everything gives", more: """, "tags": ["cheat"]"""));
    store.Install(Archive("someone.minimap", "0.3.0", "Minimap", "a small map in the corner", reviewed: false));
    store.Install(Archive("someone.needs", "1.0.0", "Combat Log", "a scrolling log of every hit", more: """, "dependencies": { "someone.textlib": "^2.0" }"""));
    store.Install(Archive("old.thing", "2.0.0", "Old Thing", "left switched off"));
    store.SetEnabled("old.thing", false);
    store.Install(Archive("bad.actor", "1.0.0", "Free Gems", "more gems"));

    // what the registry has
    listed.Add(Json("aevv.crt", "0.2.0", "CRT", "scanlines and a curved screen, as a shader", "crt2222222"));
    Serve("crt2222222", Archive("aevv.crt", "0.2.0", "CRT", "scanlines and a curved screen, as a shader"));
    listed.Add(Json("aevv.xpboost", "1.0.0", "XP Boost", "a slider for how much xp everything gives", "xpb1111111").Replace("\"tags\": []", "\"tags\": [\"cheat\"]"));
    listed.Add(Json("aevv.speed", "1.2.0", "Game Speed", "run the game at up to 10x", "spd1111111").Replace("\"tags\": []", "\"tags\": [\"cheat\"]"));
    Serve("spd1111111", Archive("aevv.speed", "1.2.0", "Game Speed", "run the game at up to 10x", more: """, "tags": ["cheat"], "dependencies": { "aevv.settings": "^1.0" }"""));
    listed.Add(Json("aevv.settings", "1.0.3", "Settings Library", "shared settings widgets for other mods", "set1111111"));
    Serve("set1111111", Archive("aevv.settings", "1.0.3", "Settings Library", "shared settings widgets for other mods"));
    listed.Add(Json("future.mod", "3.0.0", "Tomorrow", "made for a build of the game that isn't out", "fut1111111").Replace("\"game\": null", "\"game\": \">=99999999\""));
    routes["/api/releases/link111111"] = () => (200, System.Text.Encoding.UTF8.GetBytes(Json("friend.tweak", "0.0.1", "Friend's Tweak", "something a friend made last night", "link111111", """, "reviewed": false""")));
    Serve("link111111", Archive("friend.tweak", "0.0.1", "Friend's Tweak", "something a friend made last night", reviewed: false));
    Revocations revoked = Revocations.Make(1763700000, new[] { new Revocation(false, "bad.actor", "1.0.0", "found to send your login somewhere else") });
    revoked.Sign(key);
    routes[Revocations.Route] = () => (200, System.Text.Encoding.UTF8.GetBytes(revoked.ToJson()));

    string gameDir = Path.Combine(root, "game");
    Directory.CreateDirectory(gameDir);
    // what the model reaches outside itself with: nothing here starts a program or opens anything
    string installHome = Path.Combine(root, "install");
    Directory.CreateDirectory(installHome);
    var opened = new List<string>();
    var started = new List<System.Diagnostics.ProcessStartInfo>();
    string sdks = "";
    var seams = new ManagerSeams(InstallHome: installHome, RuntimeId: "linux-x64", Downloads: new Routes(routes), Start: started.Add, Open: opened.Add, ModsHome: Path.Combine(root, "my-mods"),
        Run: (program, arguments) =>
        {
            if (arguments[0] == "--list-sdks") return Task.FromResult((0, sdks));
            // what a build leaves: the mod, in the directory after -o
            string output = arguments[Array.IndexOf(arguments, "-o") + 1];
            Directory.CreateDirectory(output);
            File.WriteAllText(Path.Combine(output, "MyMod.dll"), "built");
            File.Copy(Path.Combine(Path.GetDirectoryName(arguments[1])!, "mod.json"), Path.Combine(output, "mod.json"), overwrite: true);
            return Task.FromResult((0, ""));
        });
    var bundled = new HostFiles(Path.Combine(root, "home"));
    var model = new ManagerModel(store, new RegistryClient(Registry, new Routes(routes)), new GameInstall(gameDir, gameDir, SemVer.Parse("26724394")), bundled, () => false, seams);
    bool quit = false;
    model.Quit += () => quit = true;
    byte[] HostZip(string version, string? manager = null)
    {
        string dir = Path.Combine(root, "host-src" + n++);
        Directory.CreateDirectory(Path.Combine(dir, "loader"));
        Directory.CreateDirectory(Path.Combine(dir, "preload", "linux-x64"));
        foreach (string file in new[] { "loader/ModHost.Loader.dll", "loader/Umitoo.Api.dll", "preload/linux-x64/libmodhost.so" }) File.WriteAllText(Path.Combine(dir, file), "host");
        if (manager != null) File.WriteAllText(Path.Combine(dir, ManagerUpdate.FileName), manager);
        File.WriteAllText(Path.Combine(dir, "mod.json"), $$"""{ "schema": 1, "id": "{{ModStore.HostId}}", "version": "{{version}}" }""");
        Release hostRelease = Release.Make(Manifest.ReadDirectory(dir), reviewed: true);
        hostRelease.Sign(key);
        File.WriteAllText(Path.Combine(dir, Release.FileName), hostRelease.ToJson());
        string zip = Path.Combine(root, "host" + n++ + ".zip");
        Package.Write(dir, zip);
        return File.ReadAllBytes(zip);
    }

    MainWindow window = Open(model);
    InstalledRow Row(string id) => model.Installed.First(r => r.Id == id);

    Check(model.Installed.Count == 6 && model.Browse.Count == 0 && model.InstalledTitle == "installed (6)", "before the registry answers: what is on disk");
    // a host newer than the one beside the manager (core/Hosts.cs)
    routes["/api/host"] = () => (200, System.Text.Encoding.UTF8.GetBytes(Json(ModStore.HostId, "9.9.0", "Umitoo host", "", "host111111")));
    Serve("host111111", HostZip("9.9.0"));
    Check(model.GameLine.EndsWith($"host {LoadPlan.HostVersion}"), "before a host is fetched, the one beside the manager: " + model.GameLine);
    Wait(model.RefreshAsync());
    Check(model.Browse.Count == 5 && model.Status.StartsWith("5 mods on the registry · 1 update · the revocation list was updated"), "refresh: " + model.Status);
    Check(model.Status.EndsWith("host 9.9.0 is ready for the next start") && model.GameLine.EndsWith("host 9.9.0") && model.Browse.All(b => b.Mod.Id != ModStore.HostId), "refresh: a newer host is fetched, and is the one a start would use: " + model.Status);
    // the rest is about the host beside the manager again
    routes.Remove("/api/host");
    Directory.Delete(Path.Combine(store.Root, "host"), recursive: true);
    Wait(model.RefreshAsync());
    Check(model.GameLine.EndsWith($"host {LoadPlan.HostVersion}"), "a fetched host that is gone is not missed: " + model.GameLine);
    Check(Row("aevv.crt") is { HasUpdate: true, UpdateText: "update to 0.2.0", Review: "reviewed", Enabled: true, HasProblem: false }, "an update is offered");
    Check(Row("someone.minimap") is { Review: "unreviewed", ReviewIsBad: true, HasProblem: false } && Row("aevv.xpboost").IsCheat, "unreviewed and cheat are marked");
    Check(Row("bad.actor") is { Review: "revoked", HasStop: true } bad && bad.Problem == "won't load: revoked by the registry: found to send your login somewhere else", "a revoked mod says why: " + Row("bad.actor").Problem);
    Check(Row("someone.needs") is { HasStop: true } needs && needs.Problem!.Contains("someone.textlib"), "a missing dependency is said before the game is: " + Row("someone.needs").Problem);
    Check(Row("old.thing") is { Enabled: false, HasProblem: false } && model.PlayText == "play with 3 mods", "a mod that is off: " + model.PlayText);
    Check(model.Browse.First(b => b.Mod.Id == "future.mod").Note!.Contains("made for game build >=99999999, yours is 26724394") && model.Browse.First(b => b.Mod.Id == "aevv.xpboost") is { Action: "installed", CanInstall: false }
        && model.Browse.First(b => b.Mod.Id == "aevv.crt") is { Action: "install 0.2.0", CanInstall: true }, "browse: what is installed, what is newer, what won't load here");
    Shot(window, "1-installed", 0);
    Shot(window, "2-browse", 1);

    Wait(model.InstallAsync(model.Browse.First(b => b.Mod.Id == "aevv.speed").Mod));
    Check(model.Status == "installed Game Speed 1.2.0, Settings Library 1.0.3" && Row("aevv.speed").Enabled && Row("aevv.settings").Enabled && !Row("aevv.speed").HasProblem, "install brings what the mod needs: " + model.Status);
    Wait(model.UpdateAllAsync());
    Check(Row("aevv.crt") is { Version: "0.2.0", HasUpdate: false } && !model.AnyUpdate && model.Status == "updated CRT to 0.2.0", "update all: " + model.Status);
    Wait(model.SetEnabledAsync(Row("aevv.settings"), false));
    Check(!Row("aevv.settings").Enabled && Row("aevv.speed").Problem?.Contains("aevv.settings") == true, "switching a library off says what then won't load: " + Row("aevv.speed").Problem);
    Wait(model.SetEnabledAsync(Row("aevv.settings"), true));
    Wait(model.RemoveAsync(Row("bad.actor")));
    Check(model.Installed.All(r => r.Id != "bad.actor") && model.Status == "removed Free Gems", "remove: " + model.Status);

    model.Search = "speed";
    Check(model.Browse.Count == 1 && model.Browse[0].Mod.Id == "aevv.speed", "search narrows the list");
    model.Search = "nothing-like-this";
    Check(model.Browse.Count == 0 && model.BrowseEmpty == "nothing matches", "search with no match says so");
    model.Search = "";

    model.Link = "https://elsewhere.example/r/link111111";
    Wait(model.LookUpAsync());
    Check(model.StatusIsError && model.Status.Contains("not a link to a release on mods.example") && !model.HasPending, "a link to somewhere else is refused: " + model.Status);
    model.Link = "https://mods.example/r/gone111111";
    Wait(model.LookUpAsync());
    Check(model.StatusIsError && model.Status.Contains("no release behind that link"), "a link with nothing behind it: " + model.Status);
    model.Link = "https://mods.example/r/link111111";
    Wait(model.LookUpAsync());
    Check(model.Pending is { Unreviewed: true, Name: "Friend's Tweak", Action: "install" } && model.Installed.All(r => r.Id != "friend.tweak"), "a direct link waits for a yes, and says it is unreviewed");
    Shot(window, "3-link", 1);
    Wait(model.ConfirmPendingAsync());
    Check(!model.HasPending && Row("friend.tweak") is { Review: "unreviewed", Enabled: true } && model.Link == "", "and installs as unreviewed: " + model.Status);

    // a download that isn't what the registry said, and a registry that is gone
    Serve("spd1111111", Archive("aevv.other", "1.2.0", "Other", ""));
    Wait(model.RemoveAsync(Row("aevv.speed")));
    Wait(model.InstallAsync(model.Browse.First(b => b.Mod.Id == "aevv.speed").Mod));
    Check(model.StatusIsError && model.Status == "the download is aevv.other 1.2.0, not aevv.speed 1.2.0" && model.Installed.All(r => r.Id != "aevv.speed" && r.Id != "aevv.other"), "a download that is another mod is refused: " + model.Status);
    Wait(model.PlayAsync(modded: true));
    Check(model.HasPendingStart && !model.StatusIsError && model.PendingStart!.Contains("nobody has checked Friend's Tweak, Minimap") && model.PendingStart.Contains("XP Boost is a cheat"),
        "a start with an unreviewed mod and a cheat asks first: " + model.PendingStart);
    Shot(window, "4-start-asks", 0);
    model.CancelStart();
    Check(!model.HasPendingStart, "and can be called off");
    Wait(model.PlayAsync(modded: true));
    Wait(model.PlayAsync(modded: true, confirmed: true));
    Check(!model.HasPendingStart && model.StatusIsError && model.Status.Contains("the mod host is not in"), "play without a host says so: " + model.Status);

    // backups of the saves, and putting one back
    string saves = Path.Combine(user, "steam", "765", "saves");
    Directory.CreateDirectory(saves);
    File.WriteAllText(Path.Combine(saves, "save_a.sav"), "level 10");
    Check(model.NoBackups && model.BackupsTitle == "backups (0)", "no backups before one is made");
    Wait(model.BackUpNowAsync());
    Check(model.Backups.Count == 1 && model.Status == "saves backed up" && model.Backups[0] is { Why: "made by hand", Detail: "1 file · 1 KB" }, "back up now: " + model.Status);
    Wait(model.BackUpNowAsync());
    Check(model.Backups.Count == 1 && model.Status == "nothing has changed since the newest backup", "unchanged saves are not copied twice: " + model.Status);
    File.WriteAllText(Path.Combine(saves, "save_a.sav"), "level 11, then a mod ate it");
    File.WriteAllText(Path.Combine(saves, "save_b.sav"), "another");
    Wait(model.BackUpNowAsync());
    Check(model.Backups.Count == 2 && model.BackupsTitle == "backups (2)" && model.Backups[0].Detail.StartsWith("2 files"), "a second backup, newest first");
    model.AskRestore(model.Backups[1]);
    Check(model.HasPendingRestore && model.RestoreText.Contains("can be undone") && model.RestoreText.Contains("steam cloud") && File.ReadAllText(Path.Combine(saves, "save_a.sav")).StartsWith("level 11"), "putting a backup back waits for a yes");
    Shot(window, "5-backups", 2);
    Wait(model.ConfirmRestoreAsync());
    Check(!model.HasPendingRestore && !model.StatusIsError && File.ReadAllText(Path.Combine(saves, "save_a.sav")) == "level 10" && !File.Exists(Path.Combine(saves, "save_b.sav"))
        && File.Exists(GameInstall.RestoredMarker(user)) && model.Status.Contains("are back (1 file)") && model.Status.EndsWith("start with mods next, so steam cloud gets them"), "and then the saves are the backup's: " + model.Status);
    Wait(model.PlayAsync(modded: false));
    Check(model.StatusIsError, "no start without mods while the restored saves wait for the cloud: " + model.Status);

    // profiles
    Check(model.Profiles.Count == 1 && model.Profiles[0] is { Name: "default", Current: true, CanSwitch: false, CanRemove: false } && !model.GameLine.Contains("profile"), "one profile to begin with");
    model.NewProfile = "no/pe";
    Wait(model.CreateProfileAsync());
    Check(model.StatusIsError && model.Profiles.Count == 1, "a name that can't be one: " + model.Status);
    model.NewProfile = "Cheats On";
    Wait(model.CreateProfileAsync());
    Check(model.Profiles.Count == 2 && model.Profiles[1] is { Name: "cheats on", Current: false, OwnSaves: false, CanRemove: true } made && made.Mods.Contains("XP Boost") && model.NewProfile == "", "a new profile holds what is on now: " + model.Status);
    model.NewProfile = "test run";
    model.NewProfileOwnSaves = true;
    Wait(model.CreateProfileAsync());
    Check(model.Profiles.Count == 3 && model.Profiles[2] is { Name: "test run", OwnSaves: true } && !model.NewProfileOwnSaves && model.Status.Contains("a copy of your saves"), "and one with its own saves: " + model.Status);
    Wait(model.SetEnabledAsync(Row("aevv.xpboost"), false));
    Wait(model.SetEnabledAsync(Row("someone.minimap"), false));
    Wait(model.SwitchProfileAsync(model.Profiles[1]));
    Check(Row("aevv.xpboost").Enabled && Row("someone.minimap").Enabled && model.Profiles[1].Current && model.GameLine.EndsWith("profile cheats on") && model.Status == "switched to cheats on"
        && !model.Profiles[0].Mods.Contains("XP Boost"), "switching profile switches the mods: " + model.Status);
    Shot(window, "6-profiles", 3);
    Wait(model.SwitchProfileAsync(model.Profiles[2]));
    Check(model.Profiles[2].Current && model.NoBackups && model.BackupsLine.Contains("which has its own") && model.Status.Contains("its own saves")
        && File.ReadAllText(Path.Combine(store.UserDirectory, "steam", "765", "saves", "save_a.sav")) == "level 10" && store.UserDirectory != user, "a profile with its own saves has its own backups: " + model.Status);
    Wait(model.RemoveProfileAsync(model.Profiles[2]));
    Check(model.StatusIsError && model.Profiles.Count == 3, "the profile in use can't be removed: " + model.Status);
    Wait(model.SwitchProfileAsync(model.Profiles[0]));
    Check(!Row("aevv.xpboost").Enabled && model.Backups.Count == 2 && model.Profiles[0].Current, "back to the default: its mods, the real saves' backups");
    Wait(model.RemoveProfileAsync(model.Profiles[2]));
    Check(!model.StatusIsError && model.Profiles.Count == 2 && model.Status.Contains("its saves are kept in"), "a removed profile's saves are kept: " + model.Status);

    // make a mod: the project `umitoo new` writes, and a build of it
    model.NewModId = "Not An Id";
    Wait(model.MakeModAsync());
    Check(model.StatusIsError && model.Status.Contains("not a mod id") && model.NothingMade, "make a mod: an id that isn't one: " + model.Status);
    model.NewModId = "aevv.my-mod";
    Check(model.NewModFolderHint == Path.Combine(root, "my-mods", "my-mod"), "make a mod: where it would go is shown: " + model.NewModFolderHint);
    Wait(model.MakeModAsync());
    Check(!model.StatusIsError && model.Made.Count == 1 && model.Made[0] is { Id: "aevv.my-mod", Name: "My Mod" } mine && mine.Directory == Path.Combine(root, "my-mods", "my-mod")
        && File.Exists(Path.Combine(mine.Directory, "MyMod.csproj")) && File.Exists(Path.Combine(mine.Directory, Template.LocalProps)) && model.NewModId == "", "make a mod: the project is written: " + model.Status);
    model.NewModId = "aevv.my-mod";
    Wait(model.MakeModAsync());
    Check(model.StatusIsError && model.Status.Contains("not empty") && model.Made.Count == 1, "make a mod: never over one that is there: " + model.Status);
    model.NewModId = "";
    Wait(model.BuildModAsync(model.Made[0]));
    Check(model.StatusIsError && model.Status.Contains(".NET 10 SDK"), "make a mod: a build without the SDK says what to get: " + model.Status);
    sdks = "8.0.404 [/usr/share/dotnet/sdk]\n10.0.100 [/usr/share/dotnet/sdk]\n";
    Wait(model.BuildModAsync(model.Made[0]));
    Check(!model.StatusIsError && model.Status.StartsWith("built aevv.my-mod 0.1.0 in " + Path.Combine(model.Made[0].Directory, "bin", "mod")), "make a mod: built: " + model.Status);
    model.OpenMade(model.Made[0]);
    Check(opened.SequenceEqual(new[] { model.Made[0].Directory }), "make a mod: its folder is opened");
    Shot(window, "9-make-a-mod", 4);

    // about: a host that was given up on, and a newer manager
    Check(model.AboutLine == $"umitoo {LoadPlan.HostVersion} · starts the game with host {LoadPlan.HostVersion}, the one it came with" && !model.HasManagerUpdate && model.BadHosts.Count == 0, "about: " + model.AboutLine);
    SemVer next = SemVer.Parse("9.9.1");
    string managerJson = $$"""{ "version": "9.9.1", "packages": { "linux-x64": { "url": "{{ManagerUpdate.UrlOf(next, "linux-x64")}}", "sha256": "{{new string('a', 64)}}", "size": 1000 } } }""";
    store.KeepHost(HostZip("9.9.1", managerJson), "9.9.1", bundled);
    store.HostStarting(store.Host(bundled), safe: false);
    StartRecord.Begin(user, "9.9.1"); StartRecord.Step(user, "ready");
    store.SettleHost(0);
    store.KeepHost(HostZip("9.9.2"), "9.9.2", bundled);
    store.HostStarting(store.Host(bundled), safe: false);
    string? gaveUp = store.SettleHost(1);
    Wait(model.RefreshAsync());
    Check(gaveUp != null && model.BadHosts.Count == 1 && model.BadHosts[0].Text == "host 9.9.2 didn't get the game started here, so it is not used" && model.AboutLine.EndsWith("host 9.9.1, fetched from the registry"),
        "about: a host that was given up on is shown: " + model.AboutLine);
    Check(model.HasManagerUpdate && model.CanUpdateSelf && model.ManagerUpdateText == "umitoo 9.9.1 is out", "about: a newer manager, once its host has got the game up: " + model.ManagerUpdateText);
    Shot(window, "10-about", 5);
    Wait(model.UpdateManagerAsync());
    Check(model.StatusIsError && model.Status == "the download answered 404" && started.Count == 0 && !quit && !Directory.Exists(Path.Combine(installHome, ".update", "new")), "about: an update that can't be fetched changes nothing: " + model.Status);
    Wait(model.RetryHostAsync(model.BadHosts[0]));
    Check(model.BadHosts.Count == 0 && model.Status == "host 9.9.2 is tried again at the next start with mods" && model.GameLine.Contains("host 9.9.2"), "about: and can be tried again: " + model.Status);
    model.OpenSource();
    Check(opened.Last() == "https://github.com/aevv/melvor", "about: the source is a link");
    Directory.Delete(Path.Combine(store.Root, "host"), recursive: true);
    Wait(model.RefreshAsync());
    Check(!model.HasManagerUpdate && model.BadHosts.Count == 0, "about: (the hosts are gone again)");

    // the last start didn't finish
    StartRecord.Begin(user, "0.5.0");
    StartRecord.Step(user, "load aevv.settings"); StartRecord.Step(user, "loaded aevv.settings"); StartRecord.Step(user, "run ModInit aevv.crt");
    Wait(model.RefreshAsync());
    Check(model.HasCrash && model.Crash == "the game closed before it finished starting last time, while CRT was starting (ModInit)" && model.CrashAction == "switch CRT off", "a start that didn't finish names the mod: " + model.Crash);
    Shot(window, "7-crash", 0);
    Wait(model.SwitchCrashedOffAsync());
    Check(!model.HasCrash && !Row("aevv.crt").Enabled && model.Status == "CRT is off", "and switches it off: " + model.Status);
    StartRecord.Begin(user, "0.5.0");
    Wait(model.RefreshAsync());
    Check(model.HasCrash && model.CrashAction == "switch every mod off" && model.Crash!.EndsWith("one of the mods that are on may be why"), "with no mod to name: " + model.Crash);
    model.DismissCrash();
    Check(!model.HasCrash && Row("aevv.settings").Enabled, "dismissed, nothing is changed");
    Shot(window, "8-after", 0);
    routes.Clear();
    Wait(model.RefreshAsync());
    Check(model.StatusIsError && model.Status.Contains("answered 404") && model.Installed.Count > 0 && model.Browse.Count == 5, "a registry that is gone leaves both lists as they were: " + model.Status);

    // the uninstall, last: it takes the store with it
    foreach (string part in new[] { "manager/umitoo-manager", "loader/x.dll", "umitoo-manager" })
    {
        Directory.CreateDirectory(Path.GetDirectoryName(Path.Combine(installHome, part))!);
        File.WriteAllText(Path.Combine(installHome, part), "x");
    }
    File.Delete(GameInstall.RestoredMarker(user));
    model.AskUninstall();
    Check(model.HasPendingUninstall && model.UninstallText.Contains(Path.Combine(store.Root, "mods")) && model.UninstallText.Contains(Path.Combine(installHome, "manager"))
        && model.UninstallText.Contains("kept, as they hold copies of your saves") && model.UninstallText.Contains(Path.Combine(store.Root, "backups")) && Directory.Exists(store.ModsDirectory),
        "uninstall: says what it would delete and what it keeps, and waits: " + model.UninstallText);
    Shot(window, "11-uninstall", 5);
    model.CancelUninstall();
    Check(!model.HasPendingUninstall && Directory.Exists(store.ModsDirectory), "uninstall: and can be called off");
    model.UninstallSaves = true;
    model.AskUninstall();
    Check(!model.UninstallText.Contains("kept, as they hold"), "uninstall: with the box ticked nothing is kept");
    Wait(model.ConfirmUninstallAsync());
    Check(quit && !model.StatusIsError && !Directory.Exists(store.Root) && !Directory.Exists(installHome) && !Directory.Exists(Path.Combine(user, "umitoo")) && File.Exists(Path.Combine(saves, "save_a.sav")),
        "uninstall: umitoo is gone, the game's saves are not, and the window closes: " + model.Status);
    window.Close();
}
finally
{
    if (Directory.Exists(root)) Directory.Delete(root, recursive: true);
}
Console.WriteLine(failed == 0 ? $"ok: {passed} checks, pictures in {shots}" : $"{failed} FAILED, {passed} passed");
return failed == 0 ? 0 : 1;

/// <summary>A registry that isn't there: answers by path.</summary>
sealed class Routes(Dictionary<string, Func<(int Status, byte[] Body)>> routes) : HttpMessageHandler
{
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel)
    {
        (int status, byte[] body) = routes.TryGetValue(request.RequestUri!.AbsolutePath, out var answer) ? answer() : (404, Array.Empty<byte>());
        return Task.FromResult(new HttpResponseMessage((HttpStatusCode)status) { Content = new ByteArrayContent(body) });
    }
}
