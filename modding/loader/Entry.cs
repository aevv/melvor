// The mod loader's bootstrap. The host starts it once the game's own assembly is
// initialised: the stock engine host (preload/modhost_preload.c) through InitStock, the
// mod host engine (engine-patches/) through Init.
//
// It refers to no game or Godot types itself, because it is loaded in a load context of
// its own. It finds the context the game runs in and loads Umitoo.Api.dll (beside this
// file) into that one, where mods are loaded too, so they all see the same GodotSharp,
// game and Harmony types. Everything else is in modding/api/Host.cs.
//
// MODHOST_MODS=<dir>: each sub-directory is a mod.
using System;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.Loader;

namespace ModHost;

public static class Entry
{
    private static Type? s_host;
    private static Assembly? s_godot;

    // Mod host engine: called at the end of the engine's .NET start-up, when the whole
    // Godot API already works.
    [UnmanagedCallersOnly]
    public static void Init()
    {
        if (Load()) Call("EngineUp");
    }

    // Stock engine: called straight after the game's InitializeFromGameProject, which is
    // too early for most of the Godot API. Returns the address of GodotSharp's
    // "create the C# object for a script instance" callback, which the native side then
    // looks for in the callback table the engine was handed and wraps, to call EngineUp
    // just before the first script instance (the first autoload) is made. 0: not found.
    [UnmanagedCallersOnly]
    public static IntPtr InitStock()
    {
        if (!Load()) return IntPtr.Zero;
        try
        {
            MethodInfo? callback = s_godot!.GetType("Godot.Bridge.ScriptManagerBridge")?.GetMethod(
                "CreateManagedForGodotObjectScriptInstance", BindingFlags.Static | BindingFlags.NonPublic | BindingFlags.Public);
            return callback?.MethodHandle.GetFunctionPointer() ?? IntPtr.Zero;
        }
        catch (Exception e)
        {
            Console.Error.WriteLine("MODHOST: no script instance callback: " + e.Message);
            return IntPtr.Zero;
        }
    }

    [UnmanagedCallersOnly]
    public static void EngineUp() => Call("EngineUp");

    [UnmanagedCallersOnly]
    public static void EngineUpDeferred() => Call("EngineUpDeferred");

    private static bool Load()
    {
        try
        {
            string? modsDir = Environment.GetEnvironmentVariable("MODHOST_MODS");
            if (string.IsNullOrEmpty(modsDir) || !Directory.Exists(modsDir))
            {
                Console.WriteLine("MODHOST: no mods directory (MODHOST_MODS)");
                return false;
            }

            s_godot = AssemblyLoadContext.All.SelectMany(c => c.Assemblies).First(a => a.GetName().Name == "GodotSharp");
            AssemblyLoadContext gameContext = AssemblyLoadContext.GetLoadContext(s_godot)!;
            string hostDir = Path.GetDirectoryName(typeof(Entry).Assembly.Location)!;

            // Shared libraries (Harmony, the core library) are beside the host. A mod's own
            // libraries are found by its own load context (api/ModLoadContext.cs), never here.
            gameContext.Resolving += (context, name) =>
            {
                string candidate = Path.Combine(hostDir, name.Name + ".dll");
                return File.Exists(candidate) ? context.LoadFromAssemblyPath(Path.GetFullPath(candidate)) : null;
            };

            Assembly api = gameContext.LoadFromAssemblyPath(Path.Combine(hostDir, "Umitoo.Api.dll"));
            s_host = api.GetType("Umitoo.Host", throwOnError: true);
            s_host!.GetMethod("Load")!.Invoke(null, new object[] { Path.GetFullPath(modsDir) });
            return true;
        }
        catch (Exception e)
        {
            Console.Error.WriteLine("MODHOST: loader failed: " + e);
            s_host = null;
            return false;
        }
    }

    private static void Call(string method)
    {
        try { s_host?.GetMethod(method)!.Invoke(null, null); }
        catch (Exception e) { Console.Error.WriteLine($"MODHOST: {method} failed: {e}"); }
    }
}
