// One load context per mod, so a mod's own libraries are its own: two mods can ship
// different versions of the same library, and no mod can put a dll in the way of
// another's. Looked for in this order:
//   1. the mods it depends on (their assembly and their libraries);
//   2. the game's context: the game, GodotSharp, .NET itself, and what sits beside the
//      host (Harmony, Umitoo.Api, Umitoo.Core). These are shared by every mod, and a
//      copy in a mod's directory is never used;
//   3. the mod's own directory.
using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Runtime.Loader;

namespace Umitoo;

internal sealed class ModLoadContext : AssemblyLoadContext
{
    private readonly string _directory;
    private readonly AssemblyLoadContext _game;
    private readonly List<ModLoadContext> _dependencies;

    public ModLoadContext(string id, string directory, AssemblyLoadContext game, List<ModLoadContext> dependencies) : base("mod:" + id)
    {
        _directory = directory;
        _game = game;
        _dependencies = dependencies;
    }

    protected override Assembly? Load(AssemblyName name)
    {
        string file = name.Name + ".dll";
        foreach (ModLoadContext dependency in _dependencies)
        {
            if (File.Exists(Path.Combine(dependency._directory, file))) return dependency.LoadFromAssemblyName(name);
        }
        try
        {
            return _game.LoadFromAssemblyName(name);
        }
        catch (Exception e) when (e is FileNotFoundException or FileLoadException)
        {
            // not something shared
        }
        string own = Path.Combine(_directory, file);
        return File.Exists(own) ? LoadFromAssemblyPath(own) : null;
    }

    protected override IntPtr LoadUnmanagedDll(string name)
    {
        foreach (string file in new[] { name, "lib" + name + ".so", name + ".so", name + ".dll", "lib" + name + ".dylib" })
        {
            string path = Path.Combine(_directory, file);
            if (File.Exists(path)) return LoadUnmanagedDllFromPath(path);
        }
        return IntPtr.Zero;
    }
}
