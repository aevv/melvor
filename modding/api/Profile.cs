// MODHOST_PROFILE=1: modded play that can't reach the real saves.
//
// The launcher points the game's user directory somewhere else (XDG_DATA_HOME, which
// Godot follows on Linux); that alone is not enough, because the game also syncs its
// save directory with Steam Cloud in both directions at start-up
// (GamesByMalcs.Melvor2.Saves/LocalSaveSource.PerformCloudSync). So the platform's
// cloud store is taken away: SaveManager only wraps the local store with the cloud one
// when IPlatform.CloudSaveStore is not null (GamesByMalcs.Melvor2.Saves/SaveManager.cs).
// The game's own cloud (Melvor Cloud) needs a login token kept in the user directory,
// so a fresh profile is logged out of it.
using System;
using System.Linq;
using System.Reflection;
using System.Runtime.Loader;
using HarmonyLib;

namespace Umitoo;

internal static class Profile
{
    public static void Apply()
    {
        if (string.IsNullOrEmpty(System.Environment.GetEnvironmentVariable("MODHOST_PROFILE"))) return;

        Type? platform = AssemblyLoadContext.GetLoadContext(typeof(Profile).Assembly)!.Assemblies
            .Select(a => a.GetType("GamesByMalcs.Melvor2.Platforms.Steam.SteamPlatform")).FirstOrDefault(t => t != null);
        MethodInfo? getter = platform?.GetProperty("CloudSaveStore")?.GetGetMethod();
        if (getter == null)
        {
            // Without this the profile would still sync with the real cloud saves.
            Console.Error.WriteLine("MODHOST: profile: SteamPlatform.CloudSaveStore not found; refusing to run with cloud saves on");
            System.Environment.Exit(3);
            return;
        }
        new Harmony("modhost.profile").Patch(getter, postfix: new HarmonyMethod(typeof(Profile), nameof(NoCloudStore)));
        Host.Log("profile: separate user directory, Steam Cloud saves off");
    }

    private static void NoCloudStore(ref object? __result) => __result = null;
}
