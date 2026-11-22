// The mod host's managed half. The loader (modding/loader/Entry.cs) loads this into the
// game's own load context, so unlike the loader it can use Godot and Harmony directly.
//
// A mod is a directory under MODHOST_MODS. What is in it is said by its mod.json
// (modding/core/Manifest.cs has the fields and the three kinds of directory); which
// mods load and in what order is decided by modding/core/LoadPlan.cs. In short:
//
//   schema 1   `assembly` is loaded, `packs` and `extensions` are mounted before
//              ModInit. The mod's code is a public class deriving from Umitoo.Mod
//              (Mod.cs: the API, and what each phase may do); the host makes one
//              instance of the type named by `entry`, or else of each such class, and
//              calls the phases it overrides, each once, in this order:
//                Load()    ModLoad:  the game's code is loaded and nothing of it has
//                                    run. No Godot calls here (the engine can't make
//                                    C# objects yet): for patches that must be in first.
//                Init()    ModInit:  the engine is fully up and no autoload or scene
//                                    exists yet. The whole Godot API works. Packs are
//                                    mounted.
//                Ready()   ModReady: the scene tree is up, the game's main scene in it.
//              The shape before Mod existed still loads: a public static class
//              called "Mod" with public static ModLoad / ModInit / ModReady methods.
//              It gets none of the API, and is not what the docs teach.
//   legacy     the other loader's mod.json: its assembly is loaded and every
//              [HarmonyPatch] class in it applied, one at a time, at the ModLoad
//              moment. Its IMod.OnLoad is not run.
//   loose      no mod.json: every *.dll, *.pck and *.gdextension in the directory.
//
// A mod that fails (a bad manifest, a missing dependency, an exception in a phase) is
// reported and left out; it never stops the game or another mod.
//
// Before anything of a mod is loaded its directory is checked against its release.json
// (modding/core/Release.cs): signed by a key this host trusts, every file as signed,
// nothing extra. A mod that fails, or has no release.json (work in progress, and every
// legacy and loose mod), is not loaded, unless developer mode is on. Developer mode is
// said in the log, on the main menu's panel and on the Mods page.
//
// A release the registry has taken down since it was installed is not loaded either. The
// registry's signed revocation list (modding/core/Revocations.cs) is kept in the user
// directory (umitoo/revocations.json) and checked at every start; a newer one is fetched
// in the background while the game starts, for the next start, and a mod it revokes that
// is already running is named in the log. The fetch is one plain GET that says nothing of
// the player or their mods. It is not made in developer mode, with no release installed,
// or with MODHOST_REVOCATIONS=0.
//
// MODHOST_DEV=1                  developer mode (anything but empty or 0). The launch
//                                scripts in this repo and `umitoo run` switch it on
// MODHOST_GAME_BUILD=<buildid>   the game's build, when it can't be read from Steam
// MODHOST_IGNORE_GAME=1          load mods made for another build of the game anyway
// MODHOST_REVOCATIONS=0          don't fetch the revocation list (the one kept is still used)
// MODHOST_SAFE=1                 safe mode: no mod is loaded. The manager sets it for the
//                                start after one that didn't finish (core/StartRecord.cs)
//
// As a player's host (not developer mode, not safe mode) it writes how far the start
// got into <user directory>/umitoo/start.log, so the manager can name the mod that was
// loading when the game went down (core/StartRecord.cs).
// UMITOO_REGISTRY=<address>      the registry to fetch it from, when not the usual one
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Reflection;
using System.Runtime.Loader;
using System.Threading.Tasks;
using Godot;
using HarmonyLib;

namespace Umitoo;

public static class Host
{
    private static readonly List<LoadedMod> s_mods = new();
    private static readonly List<(string Name, string Reason)> s_refused = new();
    private static bool s_engineUp;

    public static string Version => LoadPlan.HostVersion.ToString();

    /// <summary>Mods that are not a verified release load too. Marked on screen.</summary>
    public static bool DeveloperMode { get; } = System.Environment.GetEnvironmentVariable("MODHOST_DEV") is { Length: > 0 } dev && dev != "0";

    /// <summary>No mod is loaded this start: the last one did not finish.</summary>
    public static bool SafeMode { get; } = System.Environment.GetEnvironmentVariable("MODHOST_SAFE") is { Length: > 0 } safe && safe != "0";

    /// <summary>What the start that didn't finish was doing, for the mark on screen; null when not known.</summary>
    internal static string? SafeReason { get; private set; }

    private static bool s_recording;

    private static void Step(string line)
    {
        if (s_recording) StartRecord.Step(UserDirectory, line);
    }

    /// <summary>The mods that loaded, in load order.</summary>
    public static IReadOnlyList<ModInfo> Mods => Loaded.Select(m => m.Info).ToList();

    internal static IEnumerable<LoadedMod> Loaded => s_mods.Where(m => !m.Failed);

    /// <summary>
    /// The game's user directory (user://). Worked out from the system until the engine
    /// is up, then the engine's own answer.
    /// </summary>
    public static string UserDirectory { get; private set; } = GameInstall.UserDirectory();

    /// <summary>The mods that didn't load, each with the reason.</summary>
    public static IReadOnlyList<(string Name, string Reason)> Refused => s_refused.ToList();

    /// <summary>The directory a mod was loaded from, for a type in that mod.</summary>
    public static string DirectoryOf(Type modType) => Path.GetDirectoryName(modType.Assembly.Location)!;

    public static void Log(string message) => Console.WriteLine("MODHOST: " + message);

    internal static void Error(string message) => Console.Error.WriteLine("MODHOST: " + message);

    private static void Refuse(string name, string reason)
    {
        s_refused.Add((name, reason));
        Error($"{name}: not loaded: {reason}");
    }

    // Called by the loader straight after the game's assembly is initialised.
    public static void Load(string modsDir)
    {
        Profile.Apply();
        RestoredSaves.Apply(UserDirectory);
        if (SafeMode)
        {
            SafeReason = StartRecord.Failed(UserDirectory)?.Says;
            Log($"modded: host {Version}, safe mode: no mods loaded" + (SafeReason == null ? "" : $" ({SafeReason})"));
            return;
        }
        s_recording = !DeveloperMode;
        if (s_recording) StartRecord.Begin(UserDirectory, Version);

        var manifests = new List<Manifest>();
        foreach (string dir in Directory.GetDirectories(modsDir).OrderBy(d => d, StringComparer.Ordinal))
        {
            try
            {
                manifests.Add(Manifest.ReadDirectory(dir));
            }
            catch (ManifestException e)
            {
                Refuse(Path.GetFileName(dir), $"{Manifest.FileName}: {e.Message}");
            }
        }

        // the release check comes before the plan, so a mod that fails it counts as
        // not there for whatever depends on it
        // the registry's keys only: nothing in the environment adds one
        IReadOnlyList<PublicKey> keys = TrustedKeys.Registry;
        string listPath = GameInstall.RevocationsFile(UserDirectory);
        Revocations revoked = Revocations.Load(listPath, keys, out string? listProblem);
        if (listProblem != null) Log($"warning: {Revocations.FileName}: {listProblem}: not used");
        var releases = new Dictionary<Manifest, ReleaseCheck>();
        bool anyRelease = false;
        foreach (Manifest manifest in manifests.ToList())
        {
            ReleaseCheck check = Release.Check(manifest, keys, revoked);
            anyRelease |= check.State != ReleaseState.None;
            string? refusal = check.Refusal(DeveloperMode);
            if (refusal != null)
            {
                manifests.Remove(manifest);
                Refuse(manifest.Id, refusal);
                continue;
            }
            if (check.State == ReleaseState.Bad) Log($"warning: {manifest.Id}: {Release.FileName}: {check.Problem}: loaded anyway (developer mode)");
            if (check.State == ReleaseState.Revoked) Log($"warning: {manifest.Id}: revoked by the registry: {check.Problem}: loaded anyway (developer mode)");
            if (check.Note != null) Log($"warning: {manifest.Id}: {check.Note}: it counts as unreviewed");
            releases[manifest] = check;
        }

        SemVer? build = FindGameBuild();
        bool ignoreGame = !string.IsNullOrEmpty(System.Environment.GetEnvironmentVariable("MODHOST_IGNORE_GAME"));
        LoadPlan plan = LoadPlan.Make(manifests, build, ignoreGame);
        foreach (string warning in plan.Warnings) Log("warning: " + warning);
        foreach ((Manifest mod, string reason) in plan.Refused) Refuse(mod.Id, reason);

        AssemblyLoadContext game = AssemblyLoadContext.GetLoadContext(typeof(Host).Assembly)!;
        var contexts = new Dictionary<string, ModLoadContext>(StringComparer.OrdinalIgnoreCase);
        foreach (Manifest manifest in plan.Order)
        {
            // a dependency that failed to load takes the mods that need it with it
            string? missing = manifest.Dependencies.Keys.FirstOrDefault(id => !contexts.ContainsKey(id));
            if (missing != null)
            {
                Refuse(manifest.Id, $"needs {missing}, which failed to load");
                continue;
            }
            var context = new ModLoadContext(manifest.Id, manifest.Directory, game, manifest.Dependencies.Keys.Select(id => contexts[id]).ToList());
            var mod = new LoadedMod(manifest, context, releases[manifest]);
            Step($"load {manifest.Id}");
            try
            {
                LoadCode(mod);
            }
            catch (Exception e)
            {
                Step($"loaded {manifest.Id}");
                Refuse(manifest.Id, "failed to load: " + ((e as TargetInvocationException)?.InnerException ?? e));
                continue;
            }
            Step($"loaded {manifest.Id}");
            contexts[manifest.Id] = context;
            s_mods.Add(mod);
        }

        Log($"modded: host {Version}, game build {(build == null ? "unknown" : build.Value.Major.ToString())}, " +
            $"{s_mods.Count} mod{(s_mods.Count == 1 ? "" : "s")} loaded" + (s_refused.Count > 0 ? $", {s_refused.Count} not loaded" : "")
            + (DeveloperMode ? ", developer mode (mods that are not a verified release load too)" : ""));
        if (anyRelease) Log(revoked.Issued > 0
            ? $"revocation list as of {revoked.IssuedAt:yyyy-MM-dd HH:mm} UTC: {revoked.Entries.Count} entr{(revoked.Entries.Count == 1 ? "y" : "ies")}"
            : "no revocation list yet");
        foreach (LoadedMod mod in s_mods)
        {
            Manifest m = mod.Manifest;
            Log($"  {m.Id} {m.DisplayVersion} ({mod.Release.Label})" + (m.Kind == ModKind.Schema1 ? "" : m.Kind == ModKind.Legacy ? " (legacy mod.json)" : " (no mod.json)"));
            if (m.Data.Count > 0) Log($"  {m.Id}: data files are not used yet");
        }
        if (anyRelease && !DeveloperMode) RefreshRevocations(revoked, keys, listPath);
        Run("ModLoad");
    }

    // Fetches the registry's revocation list in the background and keeps it when it is
    // newer than the one this start used. What it changes takes effect at the next
    // start; a running mod it names is only pointed out.
    private static void RefreshRevocations(Revocations current, IReadOnlyList<PublicKey> keys, string path)
    {
        if (System.Environment.GetEnvironmentVariable("MODHOST_REVOCATIONS") == "0") return;
        string registry = System.Environment.GetEnvironmentVariable("UMITOO_REGISTRY") is { Length: > 0 } given ? given : Revocations.DefaultRegistry;
        if (!Uri.TryCreate(registry, UriKind.Absolute, out Uri? uri) || !(uri.Scheme == "https" || (uri.Scheme == "http" && uri.IsLoopback)))
        {
            Log($"warning: UMITOO_REGISTRY '{registry}' is not an https address: the revocation list was not fetched");
            return;
        }
        List<LoadedMod> running = s_mods.ToList();
        _ = Task.Run(async () =>
        {
            try
            {
                using var http = new System.Net.Http.HttpClient { Timeout = TimeSpan.FromSeconds(15) };
                http.DefaultRequestHeaders.UserAgent.ParseAdd("umitoo-host/" + Version);
                string text = await http.GetStringAsync(uri.GetLeftPart(UriPartial.Authority) + Revocations.Route);
                Revocations newer = Revocations.Newer(text, current, keys, path);
                if (ReferenceEquals(newer, current)) return;
                Log($"revocation list updated: {newer.Entries.Count} entr{(newer.Entries.Count == 1 ? "y" : "ies")}, as of {newer.IssuedAt:yyyy-MM-dd HH:mm} UTC");
                foreach (LoadedMod mod in running)
                {
                    if (!mod.Release.Verified || mod.Release.Note != null) continue;
                    Revocation? entry = newer.Find(mod.Manifest.Id, mod.Manifest.VersionText ?? "", mod.Release.State == ReleaseState.Reviewed);
                    if (entry == null) continue;
                    Log(entry.ReviewOnly
                        ? $"warning: {mod.Manifest.Id}: {entry.Reason}: it counts as unreviewed from the next start"
                        : $"warning: {mod.Manifest.Id}: revoked by the registry: {entry.Reason}: it is running now and will not load at the next start");
                }
            }
            catch (Exception e) when (e is HttpRequestException or TaskCanceledException or RevocationsException or IOException or UnauthorizedAccessException)
            {
                Log($"the revocation list was not updated: {e.Message}");
            }
        });
    }

    private static void LoadCode(LoadedMod mod)
    {
        Manifest m = mod.Manifest;
        switch (m.Kind)
        {
            case ModKind.Schema1:
                if (m.Assembly == null) break;
                Assembly assembly = mod.Context.LoadFromAssemblyPath(Path.GetFullPath(Path.Combine(m.Directory, m.Assembly)));
                if (m.Entry != null) AddEntry(mod, assembly.GetType(m.Entry, throwOnError: true)!);
                else AddEntries(mod, assembly);
                break;

            case ModKind.Loose:
                foreach (string dll in Directory.GetFiles(m.Directory, "*.dll").OrderBy(f => f, StringComparer.Ordinal))
                {
                    try
                    {
                        Assembly loose = mod.Context.LoadFromAssemblyPath(Path.GetFullPath(dll));
                        AddEntries(mod, loose);
                    }
                    catch (Exception e)
                    {
                        Error($"{m.Id}: {Path.GetFileName(dll)} failed to load: {e}");
                    }
                }
                break;

            case ModKind.Legacy:
                LoadLegacy(mod);
                break;
        }
    }

    private static void AddEntries(LoadedMod mod, Assembly assembly)
    {
        foreach (Type type in assembly.GetExportedTypes())
        {
            if ((typeof(Mod).IsAssignableFrom(type) && !type.IsAbstract) || (type.Name == "Mod" && type.IsAbstract && type.IsSealed))
                AddEntry(mod, type);
        }
    }

    private static void AddEntry(LoadedMod mod, Type type)
    {
        if (!typeof(Mod).IsAssignableFrom(type))
        {
            mod.StaticEntries.Add(type);
            return;
        }
        // the instance picks up its mod in Mod's constructor, so the API works from
        // the first line of the mod's own constructor
        Mod.Creating = mod;
        try
        {
            mod.Instances.Add((Mod)Activator.CreateInstance(type)!);
        }
        finally
        {
            Mod.Creating = null;
        }
    }

    // The other loader's way: every [HarmonyPatch] class, each on its own so one broken
    // by a game update doesn't take the rest with it. Harmony id = the mod's id.
    private static void LoadLegacy(LoadedMod mod)
    {
        Manifest m = mod.Manifest;
        Assembly assembly = mod.Context.LoadFromAssemblyPath(Path.GetFullPath(Path.Combine(m.Directory, m.Assembly!)));
        Type[] types;
        try
        {
            types = assembly.GetTypes();
        }
        catch (ReflectionTypeLoadException e)
        {
            // types built on the other loader's own API (IMod, ModContext) can't load here
            types = e.Types.OfType<Type>().ToArray();
        }
        if (assembly.GetReferencedAssemblies().Any(a => a.Name == "MelvorModLoader"))
            Log($"{m.Id}: uses the other loader's API, which this host doesn't have yet: its patches are applied, its OnLoad is not run");

        var harmony = new Harmony(m.Id);
        int applied = 0, failed = 0;
        foreach (Type type in types)
        {
            try
            {
                if (harmony.CreateClassProcessor(type).Patch()?.Count > 0) applied++;
            }
            catch (Exception e)
            {
                failed++;
                Error($"{m.Id}: patch {type.FullName} failed (game update?): {e.GetBaseException().Message}");
            }
        }
        Log($"{m.Id}: {applied} patch class{(applied == 1 ? "" : "es")} applied" + (failed > 0 ? $", {failed} failed" : ""));
    }

    private static SemVer? FindGameBuild()
    {
        string? given = System.Environment.GetEnvironmentVariable("MODHOST_GAME_BUILD");
        if (SemVer.TryParse(given, out SemVer build)) return build;

        string? exe = System.Environment.ProcessPath;
        if (exe == null) return null;
        string dir = Path.GetDirectoryName(exe)!;
        SemVer? found = GameBuild.Find(dir);
        if (found != null) return found;
        // our own engine build sits elsewhere, with its pack a link to the game's binary
        try
        {
            string pack = Path.ChangeExtension(exe, ".pck");
            string? target = File.Exists(pack) ? new FileInfo(pack).ResolveLinkTarget(returnFinalTarget: true)?.FullName : null;
            return target == null ? null : GameBuild.Find(Path.GetDirectoryName(target)!);
        }
        catch (IOException)
        {
            return null;
        }
    }

    // Called once the engine can make C# objects: on the stock engine from inside the
    // creation of the first script instance (the first autoload), before it exists.
    public static void EngineUp()
    {
        if (s_engineUp) return;
        s_engineUp = true;

        string user = OS.GetUserDataDir();
        if (!string.IsNullOrEmpty(user) && Path.GetFullPath(user) != Path.GetFullPath(UserDirectory))
        {
            Log($"warning: the game's user directory is {user}, not {UserDirectory} as worked out; using the game's");
            UserDirectory = user;
        }
        SettingsPage.Start();

        foreach (LoadedMod mod in s_mods.Where(m => !m.Failed))
        {
            Manifest m = mod.Manifest;
            IEnumerable<string> Files(IReadOnlyList<string> listed, string pattern) => m.Kind == ModKind.Loose
                ? Directory.GetFiles(m.Directory, pattern).OrderBy(f => f, StringComparer.Ordinal)
                : listed.Select(f => Path.Combine(m.Directory, f));

            foreach (string extension in Files(m.Extensions, "*.gdextension"))
            {
                GDExtensionManager.LoadStatus status = GDExtensionManager.LoadExtension(extension);
                Log($"{m.Id}: extension {Path.GetFileName(extension)} {(status == GDExtensionManager.LoadStatus.Ok ? "loaded" : "FAILED to load: " + status)}");
            }
            foreach (string pack in Files(m.Packs, "*.pck"))
            {
                bool ok = ProjectSettings.LoadResourcePack(pack, replaceFiles: true);
                Log($"{m.Id}: pack {Path.GetFileName(pack)} {(ok ? "mounted" : "FAILED to mount")}");
            }
        }
        if (Engine.GetMainLoop() is SceneTree tree) Watch(tree);
        Run("ModInit");
        Callable.From(WaitForScene).CallDeferred();
    }

    // Fallback when the early hook could not be placed: the same, at the first idle
    // moment, by which time the game's first scene is already loaded.
    public static void EngineUpDeferred()
    {
        Log("early hook not placed: mods start after the first scene instead of before it");
        Callable.From(EngineUp).CallDeferred();
    }

    private static void WaitForScene()
    {
        if (Engine.GetMainLoop() is not SceneTree tree)
        {
            Callable.From(WaitForScene).CallDeferred();
            return;
        }
        Watch(tree);
        if (tree.CurrentScene == null)
        {
            tree.Connect(SceneTree.SignalName.ProcessFrame, Callable.From(WaitForScene), (uint)GodotObject.ConnectFlags.OneShot);
            return;
        }
        Run("ModReady");
        Step("ready");
    }

    private static void Watch(SceneTree tree)
    {
        if (tree.Root == null) return;
        ModdedMark.Watch(tree);
        Hooks.Watch(tree);
    }

    // phase is ModLoad, ModInit or ModReady: the static methods' names, and Mod's
    // Load, Init and Ready
    private static void Run(string phase)
    {
        foreach (LoadedMod mod in s_mods)
        {
            if (mod.Failed) continue;
            var calls = new List<(MethodInfo Method, object? On)>();
            foreach (Mod instance in mod.Instances)
            {
                MethodInfo method = instance.GetType().GetMethod(phase[3..], BindingFlags.Public | BindingFlags.Instance, Type.EmptyTypes)!;
                // only what the mod overrides
                if (method.DeclaringType != typeof(Mod)) calls.Add((method, instance));
            }
            foreach (Type entry in mod.StaticEntries)
            {
                MethodInfo? method = entry.GetMethod(phase, BindingFlags.Public | BindingFlags.Static, Type.EmptyTypes);
                if (method != null) calls.Add((method, null));
            }
            if (calls.Count > 0) Step($"run {phase} {mod.Manifest.Id}");
            foreach ((MethodInfo method, object? on) in calls)
            {
                try
                {
                    method.Invoke(on, null);
                    Log($"{mod.Manifest.Id}: {phase} done");
                }
                catch (Exception e)
                {
                    // a mod that broke in one phase gets no later ones
                    mod.Failed = true;
                    Refuse(mod.Manifest.Id, $"{phase} failed: {(e as TargetInvocationException)?.InnerException ?? e}");
                    break;
                }
            }
            if (calls.Count > 0) Step($"ran {phase} {mod.Manifest.Id}");
        }
    }
}
