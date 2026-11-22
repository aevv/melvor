// The start after a save backup was put back (modding/core/SaveBackup.cs, Restore).
//
// At every start the game makes its local saves match Steam Cloud: a local file whose
// time differs from the cloud's is overwritten with the cloud's, and a local file the
// cloud doesn't have is deleted (GamesByMalcs.Melvor2.Saves/LocalSaveSource.
// PerformCloudSync, LocalCloudSaveStore.SyncLocalFileWithCloudAsync). So a backup copied
// back into saves/ would be gone again before the title screen.
//
// A restore leaves a marker in the user directory (GameInstall.RestoredMarker). When it
// is there, that one sync is replaced with the game's own "replace the cloud's saves
// with the local ones" (LocalSaveSource.ReplaceCloudWithLocalAsync, what it does itself
// when cloud sync is off or the cloud is empty), and the marker is removed once that has
// finished. With no cloud store (a profile with its own saves) there is nothing to send.
//
// If the game's methods can't be found (a game update), the game is not allowed to
// start: going on would lose the restored saves. The marker stays, the backups are all
// still in the manager.
using System;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.Loader;
using System.Threading.Tasks;
using HarmonyLib;

namespace Umitoo;

internal static class RestoredSaves
{
    private static string s_marker = "";
    private static MethodInfo? s_replace;
    private static PropertyInfo? s_store;

    public static void Apply(string userDirectory)
    {
        s_marker = GameInstall.RestoredMarker(userDirectory);
        if (!File.Exists(s_marker)) return;

        Type? source = AssemblyLoadContext.GetLoadContext(typeof(RestoredSaves).Assembly)!.Assemblies
            .Select(a => a.GetType("GamesByMalcs.Melvor2.Saves.LocalSaveSource")).FirstOrDefault(t => t != null);
        MethodInfo? sync = source == null ? null : AccessTools.Method(source, "PerformCloudSync");
        s_replace = source == null ? null : AccessTools.Method(source, "ReplaceCloudWithLocalAsync");
        s_store = source == null ? null : AccessTools.Property(source, "SaveStore");
        if (sync == null || s_replace == null || s_store == null || sync.ReturnType != typeof(Task) || s_replace.GetParameters().Length != 1)
        {
            Console.Error.WriteLine("MODHOST: restored saves: the game's cloud sync was not found (a game update?); refusing to run, because the game would put Steam Cloud's saves over the backup that was put back");
            System.Environment.Exit(3);
            return;
        }
        new Harmony("modhost.restored").Patch(sync, prefix: new HarmonyMethod(typeof(RestoredSaves), nameof(Instead)));
        Host.Log("restored saves: a backup was put back; this start sends the local saves to Steam Cloud instead of taking its copy");
    }

    private static bool Instead(object __instance, ref Task __result)
    {
        if (!File.Exists(s_marker)) return true;
        object? store = s_store!.GetValue(__instance);
        if (store == null || !s_replace!.GetParameters()[0].ParameterType.IsInstanceOfType(store))
        {
            Host.Log("restored saves: no Steam Cloud saves here, nothing to send");
            Done();
            return true;
        }
        __result = Send(__instance, store);
        return false;
    }

    private static async Task Send(object source, object store)
    {
        try
        {
            await (Task)s_replace!.Invoke(source, new[] { store })!;
            Done();
            Host.Log("restored saves: sent to Steam Cloud");
        }
        catch (Exception e)
        {
            // the marker stays, so the next start tries again
            Host.Error($"restored saves: sending them to Steam Cloud failed: {(e as TargetInvocationException)?.InnerException ?? e}");
        }
    }

    private static void Done()
    {
        try { File.Delete(s_marker); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
    }
}
