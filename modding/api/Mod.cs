// What a mod's code is written against. A schema 1 mod has one public class deriving
// from Mod (or names it in mod.json's `entry`); the host makes one instance and calls
// the phases it overrides, each once:
//
//     public sealed class MyMod : Umitoo.Mod
//     {
//         public override void Load()   // the game's code is loaded, none of it has run.
//                                       // No Godot calls yet: for patches that must be in first.
//         public override void Init()   // the engine is up, no scene exists. Packs are mounted.
//         public override void Ready()  // the scene tree is up with the game's main scene in it.
//     }
//
// Everything a mod is given hangs off the instance (Log, Settings, DataDirectory,
// Harmony, OnScene...), and all of it works from the constructor on. A phase or a
// handler that throws is reported under the mod's id and never stops the game or
// another mod; a mod that throws in a phase gets no later phase.
//
// This file is the API authors depend on: add to it, don't change what is there
// (LoadPlan.HostVersion is the version a mod's `host` range is checked against).
using System;
using System.Collections.Generic;
using System.IO;
using Godot;

namespace Umitoo;

/// <summary>A mod that loaded, as other mods and the host's own screens see it.</summary>
public sealed record ModInfo(string Id, string Name, string Version, string Directory, ModKind Kind, IReadOnlyList<string> Tags);

/// <summary>A mod's lines in the game's output, each starting with its id.</summary>
public sealed class ModLog
{
    private readonly string _id;

    internal ModLog(string id) => _id = id;

    public void Info(string message) => Console.WriteLine($"[{_id}] {message}");
    public void Warn(string message) => Console.WriteLine($"[{_id}] warning: {message}");
    public void Error(string message) => Console.Error.WriteLine($"[{_id}] error: {message}");
}

public abstract class Mod
{
    [ThreadStatic] internal static LoadedMod? Creating;
    private readonly LoadedMod _mod;

    protected Mod() => _mod = Creating ?? throw new InvalidOperationException("a Mod is made by the mod host, not with new");

    public ModInfo Info => _mod.Info;
    public ModLog Log => _mod.Log;

    /// <summary>The directory the mod was loaded from. Read-only once mods are installed by the manager.</summary>
    public string ModDirectory => _mod.Manifest.Directory;

    /// <summary>
    /// A directory of the mod's own for anything it keeps between runs, inside the
    /// game's user directory (so a test profile has its own). Made when first asked for.
    /// </summary>
    public string DataDirectory
    {
        get
        {
            string dir = _mod.DataDirectory;
            Directory.CreateDirectory(dir);
            return dir;
        }
    }

    /// <summary>The mod's settings, shown on the "Mods" page of the game's settings and kept in DataDirectory.</summary>
    public ModSettings Settings => _mod.Settings;

    /// <summary>A Harmony instance with the mod's id, for patching the game.</summary>
    public HarmonyLib.Harmony Harmony => _mod.Harmony;

    /// <summary>Every mod that loaded, in load order.</summary>
    public IReadOnlyList<ModInfo> Mods => Host.Mods;

    public virtual void Load() { }
    public virtual void Init() { }
    public virtual void Ready() { }

    /// <summary>
    /// Calls handler for every node as it enters the scene tree, from now on. Its
    /// children may not be in yet. May be asked for before the tree exists.
    /// </summary>
    protected void OnNodeAdded(Action<Node> handler) => Hooks.NodeAdded(_mod, handler);

    /// <summary>
    /// Calls handler for every instance of a scene (e.g. "res://Settings/game_settings_view.tscn")
    /// once it is in the tree with its children, including instances already there.
    /// </summary>
    protected void OnScene(string scenePath, Action<Node> handler) => Hooks.Scene(_mod, scenePath, handler);
}

// The host's side of one mod.
internal sealed class LoadedMod(Manifest manifest, ModLoadContext context, ReleaseCheck release)
{
    private ModSettings? _settings;
    private HarmonyLib.Harmony? _harmony;

    public Manifest Manifest { get; } = manifest;
    public ModLoadContext Context { get; } = context;
    /// <summary>What the release check found. Not Reviewed only for an unreviewed release, or in developer mode.</summary>
    public ReleaseCheck Release { get; } = release;
    public ModLog Log { get; } = new(manifest.Id);
    public ModInfo Info { get; } = new(manifest.Id, manifest.DisplayName, manifest.DisplayVersion, manifest.Directory, manifest.Kind, manifest.Tags);
    /// <summary>Static classes with ModLoad / ModInit / ModReady: the shape before Mod existed.</summary>
    public List<Type> StaticEntries { get; } = new();
    public List<Mod> Instances { get; } = new();
    public bool Failed { get; set; }

    public string DataDirectory => GameInstall.ModDataDirectory(Host.UserDirectory, Manifest.Id);
    public bool HasSettings => _settings is { All.Count: > 0 };

    public ModSettings Settings
    {
        get
        {
            if (_settings == null)
            {
                _settings = new ModSettings(Path.Combine(DataDirectory, "settings.json"), Log.Error);
                _settings.Declared += _ => SettingsPage.Changed();
            }
            return _settings;
        }
    }

    public HarmonyLib.Harmony Harmony => _harmony ??= new HarmonyLib.Harmony(Manifest.Id);
}
