// The mod manager: what a player runs.
//
//   umitoo-manager                         the window: what is installed, the registry's
//                                          list, install / update / on and off / remove,
//                                          and starting the game with or without mods
//   umitoo-manager --play [-- <engine args>]
//                                          no window: back the saves up, start the game with
//                                          the mods that are on, and stay until it closes
//                                          (backing the saves up as it runs). After a start
//                                          that didn't finish it starts in safe mode, with
//                                          no mod loaded, until that is dealt with in the
//                                          window. It can't ask, so what the window asks
//                                          about (an unreviewed mod, a cheat) is only said
//   umitoo-manager --play --plain [-- …]   the same without mods
//   umitoo-manager --install <file.zip>    no window: install a release from its archive, as
//                                          downloaded from the registry's site. The same
//                                          checks as an install from the window
//   umitoo-manager --uninstall [--saves] [--yes]
//                                          no window: says what taking umitoo off this
//                                          machine would delete (core/Uninstall.cs), and
//                                          with --yes deletes it. The copies of the saves
//                                          are kept unless --saves is given
//
// Everything it does is in the core library (modding/core: ModStore, RegistryClient,
// Launcher, Package.Extract), which modding/tests checks; this program is the window
// over it (Model.cs is what the window shows, MainWindow.axaml how).
//
// It keeps its own directory (UMITOO_DATA, see core/ModStore.cs), talks to the registry
// (UMITOO_REGISTRY) without an account, and starts the game with the host that lies
// beside it (UMITOO_HOME, see core/Launcher.cs) or a newer one it fetched from the
// registry (core/Hosts.cs; never waited for: --play starts with what is there and
// fetches for next time while the game runs). A packaged manager can also replace
// itself with a newer one, from the window's "about" tab (core/ManagerUpdate.cs). modding/build.sh builds it into
// build/modhost/manager; modding/manager.sh runs that.
using System;
using System.Diagnostics;
using System.Linq;
using Avalonia;

namespace Umitoo.Manager;

internal static class Program
{
    [STAThread]
    public static int Main(string[] args)
    {
        if (args.Contains("--play")) return Play(args);
        if (args.Length > 0 && args[0] == "--install") return Install(args[1..]);
        if (args.Length > 0 && args[0] == "--uninstall") return Uninstall(args[1..]);
        ScaleForXWayland();
        return BuildAvaloniaApp().StartWithClassicDesktopLifetime(args);
    }

    // On Linux the window is an X11 one. Under a Wayland compositor that leaves X11
    // programs to scale themselves (Hyprland's xwayland:force_zero_scaling), nothing
    // tells Avalonia the screen's scale unless Xft.dpi or one of Qt's variables is set,
    // and the window comes out at half size or less on a dense screen. Such setups set
    // GDK_SCALE for GTK programs; it is taken as the scale when nothing Avalonia reads
    // itself is there.
    private static void ScaleForXWayland()
    {
        if (!OperatingSystem.IsLinux()) return;
        foreach (string name in new[] { "AVALONIA_GLOBAL_SCALE_FACTOR", "AVALONIA_SCREEN_SCALE_FACTORS", "QT_SCALE_FACTOR", "QT_SCREEN_SCALE_FACTORS" })
            if (!string.IsNullOrEmpty(Environment.GetEnvironmentVariable(name))) return;
        if (double.TryParse(Environment.GetEnvironmentVariable("GDK_SCALE"), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out double scale) && scale > 1 && scale <= 8)
            Environment.SetEnvironmentVariable("AVALONIA_GLOBAL_SCALE_FACTOR", scale.ToString(System.Globalization.CultureInfo.InvariantCulture));
    }

    public static AppBuilder BuildAvaloniaApp() => AppBuilder.Configure<App>().UsePlatformDetect().LogToTrace();

    private static int Install(string[] files)
    {
        if (files.Length == 0)
        {
            Console.Error.WriteLine("umitoo-manager --install <file.zip>…");
            return 2;
        }
        try
        {
            var store = new ModStore();
            foreach (string file in files)
            {
                InstalledMod mod = store.Install(System.IO.File.ReadAllBytes(file));
                Console.WriteLine($"installed {mod.Id} {mod.Manifest.DisplayVersion} ({mod.Release.Label}) in {mod.Manifest.Directory}");
            }
            return 0;
        }
        catch (Exception e) when (e is StoreException or PackageException or System.IO.IOException or UnauthorizedAccessException)
        {
            Console.Error.WriteLine("umitoo-manager: " + e.Message);
            return 1;
        }
    }

    private static int Uninstall(string[] args)
    {
        if (args.Any(a => a is not ("--saves" or "--yes")))
        {
            Console.Error.WriteLine("umitoo-manager --uninstall [--saves] [--yes]");
            return 2;
        }
        try
        {
            UninstallPlan plan = new ModStore().Uninstall(ManagerUpdate.InstallHome(), args.Contains("--saves"), Launcher.GameRunning());
            Console.WriteLine(plan.Remove.Count == 0 ? "nothing of umitoo's to delete" : "deletes:");
            foreach (string path in plan.Remove) Console.WriteLine("  " + path);
            if (plan.Keep.Count > 0) Console.WriteLine("keeps, as they hold copies of your saves (--saves deletes them too):");
            foreach (string path in plan.Keep) Console.WriteLine("  " + path);
            foreach (string note in plan.Notes) Console.WriteLine(note);
            if (plan.Blocker != null)
            {
                Console.Error.WriteLine("umitoo-manager: " + plan.Blocker);
                return 1;
            }
            if (!args.Contains("--yes"))
            {
                Console.WriteLine("nothing was deleted: run it again with --yes");
                return 0;
            }
            System.Collections.Generic.IReadOnlyList<string> left = Uninstaller.Run(plan);
            foreach (string path in left) Console.Error.WriteLine("umitoo-manager: not deleted: " + path);
            return left.Count == 0 ? 0 : 1;
        }
        catch (Exception e) when (e is StoreException or System.IO.IOException or UnauthorizedAccessException)
        {
            Console.Error.WriteLine("umitoo-manager: " + e.Message);
            return 1;
        }
    }

    private static async System.Threading.Tasks.Task<string?> FetchHost(ModStore store, HostFiles bundled)
    {
        try
        {
            using var registry = new RegistryClient();
            return await HostUpdate.TryFetchAsync(registry, store, bundled).ConfigureAwait(false);
        }
        catch (RegistryException e)
        {
            return "the host was not updated: " + e.Message;
        }
    }

    private static int Play(string[] args)
    {
        int split = Array.IndexOf(args, "--");
        string[] own = split < 0 ? args : args[..split], engine = split < 0 ? Array.Empty<string>() : args[(split + 1)..];
        bool plain = own.Contains("--plain");
        if (own.Any(a => a is not ("--play" or "--plain")))
        {
            Console.Error.WriteLine("umitoo-manager --play [--plain] [-- <engine args>]");
            return 2;
        }
        try
        {
            var store = new ModStore();
            HostFiles bundled = HostFiles.Find();
            bool safe = false;
            if (!plain)
            {
                // a fetched host whose first start nobody saw the end of
                if (!Launcher.GameRunning() && store.SettleHost() is { } gaveUp) Console.Error.WriteLine("umitoo-manager: " + gaveUp);
                if (StartRecord.Failed(store.UserDirectory) is { } failed)
                {
                    safe = true;
                    Console.Error.WriteLine($"umitoo-manager: {failed.Says}: starting in safe mode, with no mods loaded. open umitoo to switch a mod off or try again");
                }
                else
                {
                    foreach (InstalledMod mod in store.Installed().Mods.Where(m => m.Enabled && m.Refusal == null))
                    {
                        if (mod.Release.State != ReleaseState.Reviewed || mod.Release.Note != null) Console.Error.WriteLine($"umitoo-manager: {mod.Id} has not been reviewed");
                        if (mod.Manifest.Tags.Contains("cheat")) Console.Error.WriteLine($"umitoo-manager: {mod.Id} is a cheat");
                    }
                }
            }
            HostFiles host = store.Host(bundled);
            if (!plain && host.Fetched != null) Console.Error.WriteLine($"umitoo-manager: host {host.Version}, fetched from the registry");
            using Process game = Launcher.Start(GameInstall.Find(), host, store, modded: !plain, safe: safe, engineArgs: engine);
            // a newer host, for the next start: the game is already on its way
            System.Threading.Tasks.Task<string?> fetching = plain ? System.Threading.Tasks.Task.FromResult<string?>(null) : FetchHost(store, bundled);
            if (Launcher.Watch(game, store, modded: !plain).GetAwaiter().GetResult() is { } said) Console.Error.WriteLine("umitoo-manager: " + said);
            if (fetching.Wait(TimeSpan.FromSeconds(5)) && fetching.Result is { } fetched) Console.Error.WriteLine("umitoo-manager: " + fetched);
            return game.ExitCode;
        }
        catch (LaunchException e)
        {
            Console.Error.WriteLine("umitoo-manager: " + e.Message);
            return 1;
        }
    }
}
