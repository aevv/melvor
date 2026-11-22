// Says on the main menu that the game is running modded, and with what: a small panel
// in the bottom left corner listing the host's version, each loaded mod (with a word
// when it is not a reviewed release), how many didn't load, developer mode, and safe mode. So a screenshot or a bug report shows it wasn't the plain game.
//
// The menu is found by its class name as nodes enter the tree, with no reference to the
// game's types and no patch, so a game update can at worst make the panel not appear.
using System.Collections.Generic;
using System.Linq;
using Godot;

namespace Umitoo;

internal static class ModdedMark
{
    private const string MenuClass = "MainMenuView";
    private const string PanelName = "ModHostMark";
    private const int MaxLines = 8;
    private static bool s_watching;

    public static void Watch(SceneTree tree)
    {
        if (s_watching) return;
        s_watching = true;
        tree.NodeAdded += node =>
        {
            if (node.GetType().Name == MenuClass) Callable.From(() => Add(node)).CallDeferred();
        };
        // the menu may already be there when mods start late
        Scan(tree.Root);
    }

    private static void Scan(Node node)
    {
        if (node.GetType().Name == MenuClass) Add(node);
        foreach (Node child in node.GetChildren()) Scan(child);
    }

    private static void Add(Node menu)
    {
        if (!GodotObject.IsInstanceValid(menu) || menu.HasNode(PanelName)) return;

        var panel = new PanelContainer { Name = PanelName, MouseFilter = Control.MouseFilterEnum.Ignore };
        panel.AddThemeStyleboxOverride("panel", new StyleBoxFlat
        {
            BgColor = new Color(0.06f, 0.06f, 0.09f, 0.8f),
            ContentMarginLeft = 10, ContentMarginRight = 10, ContentMarginTop = 6, ContentMarginBottom = 6,
            CornerRadiusTopLeft = 4, CornerRadiusTopRight = 4, CornerRadiusBottomLeft = 4, CornerRadiusBottomRight = 4,
        });
        panel.AnchorLeft = panel.AnchorRight = 0;
        panel.AnchorTop = panel.AnchorBottom = 1;
        panel.OffsetLeft = panel.OffsetRight = 12;
        panel.OffsetTop = panel.OffsetBottom = -12;
        panel.GrowHorizontal = Control.GrowDirection.End;
        panel.GrowVertical = Control.GrowDirection.Begin;

        var lines = new VBoxContainer { MouseFilter = Control.MouseFilterEnum.Ignore };
        lines.AddThemeConstantOverride("separation", 0);
        panel.AddChild(lines);

        List<LoadedMod> mods = Host.Loaded.ToList();
        var warning = new Color(1f, 0.45f, 0.45f);
        Line(lines, $"modded · host {Host.Version}", new Color(1f, 0.78f, 0.35f));
        if (Host.DeveloperMode) Line(lines, "developer mode: unverified mods load", warning);
        if (Host.SafeMode)
        {
            Line(lines, "safe mode: no mods loaded", warning);
            if (Host.SafeReason != null) Line(lines, Host.SafeReason, new Color(0.85f, 0.85f, 0.88f));
            Line(lines, "open umitoo to switch a mod off or try again", new Color(0.6f, 0.6f, 0.65f));
        }
        foreach (LoadedMod mod in mods.Take(MaxLines))
        {
            string state = mod.Release.State switch
            {
                ReleaseState.Reviewed => "",
                ReleaseState.Unreviewed => " · unreviewed",
                ReleaseState.Revoked => " · revoked",
                _ => " · unverified",
            };
            Line(lines, $"{mod.Info.Name} {mod.Info.Version}{state}", new Color(0.85f, 0.85f, 0.88f));
        }
        if (mods.Count > MaxLines) Line(lines, $"and {mods.Count - MaxLines} more", new Color(0.6f, 0.6f, 0.65f));
        int refused = Host.Refused.Count;
        if (refused > 0) Line(lines, $"{refused} not loaded (see the log)", warning);

        menu.AddChild(panel);
    }

    private static void Line(Node parent, string text, Color color)
    {
        var label = new Label { Text = text, MouseFilter = Control.MouseFilterEnum.Ignore };
        label.AddThemeColorOverride("font_color", color);
        label.AddThemeFontSizeOverride("font_size", 12);
        parent.AddChild(label);
    }
}
