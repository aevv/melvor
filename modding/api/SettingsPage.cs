// The "Mods" page in the game's own settings: a button under Game, Language, Display…
// and a page listing every loaded mod with the settings it declared (Mod.Settings),
// then the mods that didn't load and why.
//
// Nothing of the game is patched or replaced. The page is built from the game's own
// pieces as the settings panel enters the tree (GameMenus/PauseOverlay/
// settings_panel.tscn in the pack; its code is GameMenus.PauseOverlay/SettingsPanel.cs):
// the "Game" button is copied for the button, the Game page (without its script) for
// the page, and its one row for every row, so it all looks like the game and follows
// any theme mod. The panel's code only knows its own eight pages, so showing and
// hiding ours hangs off our button's Toggled signal: the buttons share a button group,
// so pressing any other one, or the panel reopening on Game, switches ours off.
//
// If a game update moves any of those pieces the page is left out, with one line in
// the log, and mods keep the values they had.
using System;
using System.Collections.Generic;
using System.Linq;
using Godot;

namespace Umitoo;

internal static class SettingsPage
{
    private const string PanelScene = "res://GameMenus/PauseOverlay/settings_panel.tscn";
    private const string Content = "MarginContainer/PanelContainer/MarginContainer/ContentContainer";
    private const string Buttons = Content + "/LeftContainer/GeneralSettingsCategoryContainer";
    private const string Views = Content + "/MarginContainer/SettingsContainer";
    private const string Rows = "MarginContainer/PanelContainer/MarginContainer/ScrollContainer/MarginContainer/VBoxContainer";
    private const string Title = "MarginContainer/Control3/PanelContainer2/MarginContainer/Title";
    private const string RowText = "MarginContainer/VBoxContainer";
    private const string ButtonName = "UmitooModsButton";
    private const string ViewName = "UmitooModsView";

    // each open panel: where its rows go and the game's row they are copied from
    private static readonly List<(Node Rows, Node Template)> s_pages = new();
    private static bool s_refillQueued;
    private static bool s_warned;

    public static void Start() => Hooks.Scene(null, PanelScene, Build);

    /// <summary>A mod declared a setting: pages that are already built get it too.</summary>
    public static void Changed()
    {
        if (s_refillQueued || s_pages.Count == 0) return;
        s_refillQueued = true;
        Callable.From(() =>
        {
            s_refillQueued = false;
            s_pages.RemoveAll(p => !GodotObject.IsInstanceValid(p.Rows) || !GodotObject.IsInstanceValid(p.Template));
            foreach ((Node rows, Node template) in s_pages) Fill(rows, template);
        }).CallDeferred();
    }

    private static void Build(Node panel)
    {
        Node? buttons = panel.GetNodeOrNull(Buttons);
        Node? views = panel.GetNodeOrNull(Views);
        var gameButton = buttons?.GetNodeOrNull<Button>("GameSettingsButton");
        var gameView = views?.GetNodeOrNull<Control>("GameSettingsView");
        Node? template = gameView?.GetNodeOrNull(Rows)?.GetChildren().FirstOrDefault(c => c.GetNodeOrNull(RowText + "/DisplayName") is Label);
        if (buttons == null || views == null || gameButton == null || gameView == null || template == null)
        {
            if (!s_warned) Host.Error("the game's settings screen has changed: no Mods page (mods keep their settings)");
            s_warned = true;
            return;
        }
        if (buttons.HasNode(ButtonName)) return;

        // the page: the Game page's nodes without its script, emptied
        var view = (Control)gameView.Duplicate((int)Node.DuplicateFlags.Groups);
        view.Name = ViewName;
        view.Visible = false;
        if (view.GetNodeOrNull(Title) is Label title) title.Text = "Mods";
        Node rows = view.GetNode(Rows);
        foreach (Node child in rows.GetChildren())
        {
            rows.RemoveChild(child);
            child.QueueFree();
        }
        views.AddChild(view);

        var button = (Button)gameButton.Duplicate();
        button.Name = ButtonName;
        button.Text = "Mods";
        button.ButtonPressed = false;
        button.Toggled += on =>
        {
            if (!GodotObject.IsInstanceValid(view)) return;
            if (on)
            {
                foreach (Node other in views.GetChildren())
                    if (other is CanvasItem item) item.Visible = false;
            }
            view.Visible = on;
        };
        buttons.AddChild(button);

        s_pages.RemoveAll(p => !GodotObject.IsInstanceValid(p.Rows) || !GodotObject.IsInstanceValid(p.Template));
        s_pages.Add((rows, template));
        Fill(rows, template);
    }

    private static void Fill(Node rows, Node template)
    {
        foreach (Node child in rows.GetChildren())
        {
            rows.RemoveChild(child);
            child.QueueFree();
        }
        var nameStyle = template.GetNode<Label>(RowText + "/DisplayName");
        var textStyle = template.GetNode<Label>(RowText + "/Description");

        if (Host.DeveloperMode)
        {
            rows.AddChild(Text(nameStyle, "Developer mode"));
            rows.AddChild(Text(textStyle, "Mods that are not a verified release load too. Each one is marked below."));
            rows.AddChild(new HSeparator());
        }
        bool first = true;
        foreach (LoadedMod mod in Host.Loaded)
        {
            if (!first) rows.AddChild(new HSeparator());
            first = false;
            Manifest m = mod.Manifest;
            rows.AddChild(Text(nameStyle, $"{m.DisplayName}  {m.DisplayVersion}"));
            string about = string.Join(" · ", new[] { m.Description, m.Author == null ? null : "by " + m.Author, m.Tags.Count > 0 ? string.Join(", ", m.Tags) : null,
                    mod.Release.State == ReleaseState.Reviewed ? null : mod.Release.Label }
                .Where(s => !string.IsNullOrWhiteSpace(s)));
            if (about != "") rows.AddChild(Text(textStyle, about));
            if (!mod.HasSettings) continue;
            foreach (Setting setting in mod.Settings.All)
            {
                try
                {
                    rows.AddChild(Row(template, setting));
                }
                catch (Exception e)
                {
                    mod.Log.Error($"setting {setting.Key} can't be shown: {e.Message}");
                }
            }
        }
        if (first) rows.AddChild(Text(textStyle, "No mods are loaded."));

        IReadOnlyList<(string Name, string Reason)> refused = Host.Refused;
        if (refused.Count == 0) return;
        rows.AddChild(new HSeparator());
        rows.AddChild(Text(nameStyle, "Not loaded"));
        foreach ((string name, string reason) in refused)
        {
            // an exception's first line is enough here; the log has the rest
            rows.AddChild(Text(textStyle, $"{name}: {reason.Split('\n')[0]}"));
        }
    }

    private static Label Text(Label style, string text)
    {
        var label = (Label)style.Duplicate();
        label.Text = text;
        label.SizeFlagsHorizontal = Control.SizeFlags.ExpandFill;
        return label;
    }

    // One setting, as a copy of the game's own settings row: a toggle keeps the row's
    // tick box, the others swap it for their own control under the text.
    private static Node Row(Node template, Setting setting)
    {
        Node row = template.Duplicate();
        row.Name = "Setting_" + setting.Key;
        Node text = row.GetNode(RowText);
        text.GetNode<Label>("DisplayName").Text = setting.Label;
        var description = text.GetNode<Label>("Description");
        description.Text = setting.Description;
        description.Visible = setting.Description != "";
        foreach (Node extra in text.GetChildren().Where(c => c.Name != "DisplayName" && c.Name != "Description").ToArray())
        {
            text.RemoveChild(extra);
            extra.QueueFree();
        }
        BaseButton[] ticks = row.GetChildren().OfType<BaseButton>().ToArray();

        // the control follows the setting when a mod changes it from code; a handler
        // on a row that has gone takes itself off
        void Follow(Action show)
        {
            Action? handler = null;
            handler = () =>
            {
                if (GodotObject.IsInstanceValid(row)) show();
                else setting.AnyChange -= handler;
            };
            setting.AnyChange += handler;
        }

        switch (setting.Kind)
        {
            case SettingKind.Toggle:
            {
                BaseButton tick = ticks.FirstOrDefault() ?? throw new InvalidOperationException("the game's settings row has no tick box");
                tick.ButtonPressed = (bool)setting.BoxedValue;
                tick.Toggled += on => setting.BoxedValue = on;
                Follow(() => tick.SetPressedNoSignal((bool)setting.BoxedValue));
                break;
            }
            case SettingKind.Slider:
            {
                foreach (BaseButton tick in ticks) Remove(row, tick);
                var line = new HBoxContainer();
                line.AddThemeConstantOverride("separation", 16);
                int steps = (int)Math.Round((setting.Max - setting.Min) / setting.Step) + 1;
                var slider = new HSlider
                {
                    MinValue = setting.Min,
                    MaxValue = setting.Max,
                    Step = setting.Step,
                    TickCount = steps <= 21 ? steps : 0,
                    TicksOnBorders = true,
                    Value = (double)setting.BoxedValue,
                    CustomMinimumSize = new Vector2(320, 32),
                    SizeFlagsVertical = Control.SizeFlags.ShrinkCenter,
                };
                var value = (Label)text.GetNode<Label>("DisplayName").Duplicate();
                value.Name = "Value";
                string Shown() => setting.Format?.Invoke((double)setting.BoxedValue) ?? ((double)setting.BoxedValue).ToString("0.###");
                value.Text = Shown();
                slider.ValueChanged += v => setting.BoxedValue = v;
                Follow(() =>
                {
                    slider.SetValueNoSignal((double)setting.BoxedValue);
                    value.Text = Shown();
                });
                line.AddChild(slider);
                line.AddChild(value);
                text.AddChild(line);
                break;
            }
            case SettingKind.Choice:
            {
                foreach (BaseButton tick in ticks) Remove(row, tick);
                var options = new OptionButton { SizeFlagsHorizontal = Control.SizeFlags.ShrinkBegin, CustomMinimumSize = new Vector2(220, 0) };
                foreach (string option in setting.Options) options.AddItem(option);
                int Index() => Math.Max(0, setting.Options.ToList().IndexOf((string)setting.BoxedValue));
                options.Selected = Index();
                options.ItemSelected += i => setting.BoxedValue = setting.Options[(int)i];
                Follow(() => options.Selected = Index());
                text.AddChild(options);
                break;
            }
        }
        return row;
    }

    private static void Remove(Node parent, Node child)
    {
        parent.RemoveChild(child);
        child.QueueFree();
    }
}
