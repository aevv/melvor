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
//
// Everything it does is in the core library (modding/core: ModStore, RegistryClient,
// Launcher, Package.Extract), which modding/tests checks; this program is the window
// over it (Model.cs is what the window shows, MainWindow.axaml how).
//
// It keeps its own directory (UMITOO_DATA, see core/ModStore.cs), talks to the registry
// (UMITOO_REGISTRY) without an account, and uses the host that lies beside it
// (UMITOO_HOME, see core/Launcher.cs). modding/build.sh builds it into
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
            bool safe = false;
            if (!plain)
            {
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
            using Process game = Launcher.Start(GameInstall.Find(), HostFiles.Find(), store, modded: !plain, safe: safe, engineArgs: engine);
            Launcher.Watch(game, store, modded: !plain).GetAwaiter().GetResult();
            return game.ExitCode;
        }
        catch (LaunchException e)
        {
            Console.Error.WriteLine("umitoo-manager: " + e.Message);
            return 1;
        }
    }
}
