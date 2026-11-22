// "Tell me when a node enters the tree" for mods and for the host's own screens: one
// connection to the tree however many ask, each handler run on its own so one that
// throws is reported under its mod's id and the rest still run. A handler that keeps
// throwing is dropped.
using System;
using System.Collections.Generic;
using Godot;

namespace Umitoo;

internal static class Hooks
{
    private const int MaxErrors = 3;

    private sealed class Handler(LoadedMod? mod, Action<Node> action, string what)
    {
        public Action<Node> Action { get; } = action;
        private int _errors;
        public bool Dead => _errors >= MaxErrors || mod is { Failed: true };

        public void Run(Node node)
        {
            if (Dead || !GodotObject.IsInstanceValid(node)) return;
            try
            {
                Action(node);
            }
            catch (Exception e)
            {
                _errors++;
                string message = $"{what} handler failed{(Dead ? " again and is switched off" : "")}: {e}";
                if (mod != null) mod.Log.Error(message);
                else Host.Error(message);
            }
        }
    }

    private static readonly List<Handler> s_nodes = new();
    private static readonly Dictionary<string, List<Handler>> s_scenes = new();
    private static SceneTree? s_tree;

    public static void NodeAdded(LoadedMod? mod, Action<Node> action) => s_nodes.Add(new Handler(mod, action, "OnNodeAdded"));

    public static void Scene(LoadedMod? mod, string scenePath, Action<Node> action)
    {
        var handler = new Handler(mod, action, $"OnScene({scenePath})");
        if (!s_scenes.TryGetValue(scenePath, out List<Handler>? list)) s_scenes[scenePath] = list = new List<Handler>();
        list.Add(handler);
        // instances that are already in the tree
        if (s_tree?.Root != null) Scan(s_tree.Root, scenePath, handler);
    }

    private static void Scan(Node node, string scenePath, Handler handler)
    {
        if (node.SceneFilePath == scenePath) handler.Run(node);
        foreach (Node child in node.GetChildren()) Scan(child, scenePath, handler);
    }

    /// <summary>Called by the host as soon as the tree exists; safe to call again.</summary>
    public static void Watch(SceneTree tree)
    {
        if (s_tree != null || tree.Root == null) return;
        s_tree = tree;
        tree.NodeAdded += Added;
        foreach ((string scenePath, List<Handler> handlers) in s_scenes)
            foreach (Handler handler in handlers.ToArray())
                Scan(tree.Root, scenePath, handler);
    }

    private static void Added(Node node)
    {
        for (int i = 0; i < s_nodes.Count; i++) s_nodes[i].Run(node);
        if (s_scenes.Count == 0) return;
        string scene = node.SceneFilePath;
        if (scene == "" || !s_scenes.TryGetValue(scene, out List<Handler>? handlers)) return;
        // deferred: a scene's root enters the tree before its children
        Handler[] now = handlers.ToArray();
        Callable.From(() =>
        {
            foreach (Handler handler in now) handler.Run(node);
        }).CallDeferred();
    }
}
