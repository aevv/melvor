// The published mod is https://github.com/aevv/melvor-theme (the registry's release is built
// from there); this is the copy kept beside the host as an example.
//
// Example mod: reskins the whole game from a palette and a picture, with no game files
// in the mod. By default it follows the Omarchy desktop theme (its colors.toml and
// current wallpaper); without Omarchy it uses the colors.toml beside the mod, and any
// background.jpg/png there.
//
// Nothing is replaced on disk or in a pack. The game's interface is ~440 flat style
// boxes, ~370 textured ones and ~300 label settings spread over 550 theme and scene
// files, so instead of listing them the mod recolours whatever turns up:
//   - at ModInit (before any scene exists) the project theme, in place;
//   - from then on every node as it enters the tree: its theme, its theme overrides,
//     label settings, colour rects, and the interface textures it draws (res://Assets/UI
//     only: item, skill and monster art is left alone).
// Each resource is recoloured once, the first time it is seen. Palette.cs decides which
// colour becomes which.
//
// Known gaps: colours the game sets from code after a node is in the tree, [color]
// tags inside rich text, shader parameters. The theme is read once at start-up.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using Godot;

namespace Theme;

public static class Mod
{
    private static Palette s_palette = null!;
    private static string? s_backgroundPath;
    private static readonly HashSet<ulong> s_done = new();
    private static readonly Dictionary<ulong, Texture2D?> s_textures = new();

    private static readonly StringName[] s_styleNames = new[]
    {
        "panel", "normal", "hover", "pressed", "disabled", "focus", "hover_pressed", "fill", "background", "read_only",
        "tab_selected", "tab_unselected", "tab_hovered", "tab_disabled", "tabbar_background", "scroll", "scroll_focus",
        "grabber", "grabber_highlight", "grabber_pressed", "slider", "grabber_area", "grabber_area_highlight", "separator",
        "title_panel", "title_hover_panel", "title_collapsed_panel", "title_collapsed_hover_panel", "selected", "hovered", "cursor",
    }.Select(n => (StringName)n).ToArray();

    private static readonly StringName[] s_colorNames = new[]
    {
        "font_color", "font_hover_color", "font_pressed_color", "font_disabled_color", "font_focus_color", "font_hover_pressed_color",
        "font_outline_color", "font_shadow_color", "font_selected_color", "font_unselected_color", "font_placeholder_color",
        "font_uneditable_color", "default_color", "caret_color", "selection_color", "icon_normal_color", "icon_hover_color",
        "icon_pressed_color", "icon_disabled_color", "table_border", "collapsed_font_color", "hover_font_color",
    }.Select(n => (StringName)n).ToArray();

    public static void ModInit()
    {
        string modDir = Path.GetDirectoryName(typeof(Mod).Assembly.Location)!;
        string omarchy = Path.Combine(System.Environment.GetFolderPath(System.Environment.SpecialFolder.UserProfile), ".local/state/omarchy/current");
        string colors = new[] { Path.Combine(omarchy, "theme/colors.toml"), Path.Combine(modDir, "colors.toml") }.First(File.Exists);
        s_backgroundPath = new[] { Path.Combine(omarchy, "background"), Path.Combine(modDir, "background.jpg"), Path.Combine(modDir, "background.png") }.FirstOrDefault(File.Exists);
        s_palette = new Palette(colors);
        Console.WriteLine($"THEME: palette {colors}, background {s_backgroundPath ?? "(the game's own)"}");

        RenderingServer.SetDefaultClearColor(s_palette.Background);
        if (ThemeDB.GetProjectTheme() is { } projectTheme) Recolor(projectTheme);

        var tree = (SceneTree)Engine.GetMainLoop();
        tree.NodeAdded += OnNodeAdded;
    }

    public static void ModReady()
    {
        if (s_backgroundPath == null) return;
        var tree = (SceneTree)Engine.GetMainLoop();
        // The game's own backdrop is Main/Background (a DynamicBackground); ours goes
        // straight after it, so it covers that and sits under the interface.
        if (tree.CurrentScene?.GetNodeOrNull("Background") is not { } gameBackground) return;
        // By content, not by name: Omarchy's "current/background" link has no extension.
        byte[] bytes = File.ReadAllBytes(s_backgroundPath);
        var image = new Image();
        Error loaded = bytes.Length < 12 ? Error.FileCorrupt
            : bytes[0] == 0xFF && bytes[1] == 0xD8 ? image.LoadJpgFromBuffer(bytes)
            : bytes[0] == 0x89 && bytes[1] == 0x50 ? image.LoadPngFromBuffer(bytes)
            : bytes[8] == 0x57 && bytes[9] == 0x45 ? image.LoadWebpFromBuffer(bytes)
            : Error.FileUnrecognized;
        if (loaded != Error.Ok || image.IsEmpty())
        {
            Console.Error.WriteLine($"THEME: background {s_backgroundPath}: {loaded} (jpg, png and webp are read)");
            return;
        }
        var picture = new TextureRect
        {
            Name = "ThemeBackground",
            Texture = ImageTexture.CreateFromImage(image),
            ExpandMode = TextureRect.ExpandModeEnum.IgnoreSize,
            StretchMode = TextureRect.StretchModeEnum.KeepAspectCovered,
            MouseFilter = Control.MouseFilterEnum.Ignore,
            Modulate = new Color(0.72f, 0.72f, 0.72f),
        };
        gameBackground.AddSibling(picture);
        picture.SetAnchorsAndOffsetsPreset(Control.LayoutPreset.FullRect);
    }

    private static void OnNodeAdded(Node node)
    {
        try
        {
            if (node.Name == "ThemeBackground" || !s_done.Add(node.GetInstanceId())) return;
            switch (node)
            {
                case Control control: RecolorControl(control); break;
                case Sprite2D sprite: if (Recolored(sprite.Texture) is { } t) sprite.Texture = t; break;
            }
        }
        catch (Exception e)
        {
            Console.Error.WriteLine($"THEME: {node.Name}: {e.Message}");
        }
    }

    private static void RecolorControl(Control control)
    {
        if (control.Theme is { } theme) Recolor(theme);
        foreach (StringName name in s_styleNames)
            if (control.HasThemeStyleboxOverride(name)) Recolor(control.GetThemeStylebox(name));
        foreach (StringName name in s_colorNames)
            if (control.HasThemeColorOverride(name)) control.AddThemeColorOverride(name, s_palette.Map(control.GetThemeColor(name)));

        switch (control)
        {
            case Label label:
                if (label.LabelSettings is { } settings && s_done.Add(settings.GetInstanceId()))
                {
                    settings.FontColor = s_palette.Map(settings.FontColor);
                    settings.OutlineColor = s_palette.Map(settings.OutlineColor);
                    settings.ShadowColor = s_palette.Map(settings.ShadowColor);
                }
                break;
            case ColorRect rect:
                rect.Color = s_palette.Map(rect.Color);
                break;
            case TextureRect rect:
                if (Recolored(rect.Texture) is { } texture) rect.Texture = texture;
                break;
            case NinePatchRect patch:
                if (Recolored(patch.Texture) is { } patchTexture) patch.Texture = patchTexture;
                break;
            case TextureButton button:
                if (Recolored(button.TextureNormal) is { } normal) button.TextureNormal = normal;
                if (Recolored(button.TextureHover) is { } hover) button.TextureHover = hover;
                if (Recolored(button.TexturePressed) is { } pressed) button.TexturePressed = pressed;
                if (Recolored(button.TextureDisabled) is { } disabled) button.TextureDisabled = disabled;
                break;
            case TextureProgressBar bar:
                if (Recolored(bar.TextureUnder) is { } under) bar.TextureUnder = under;
                if (Recolored(bar.TextureProgress) is { } progress) bar.TextureProgress = progress;
                if (Recolored(bar.TextureOver) is { } over) bar.TextureOver = over;
                bar.TintUnder = s_palette.Map(bar.TintUnder);
                bar.TintProgress = s_palette.Map(bar.TintProgress);
                bar.TintOver = s_palette.Map(bar.TintOver);
                break;
        }
    }

    private static void Recolor(Godot.Theme theme)
    {
        if (!s_done.Add(theme.GetInstanceId())) return;
        foreach (string type in theme.GetColorTypeList())
            foreach (string name in theme.GetColorList(type))
                theme.SetColor(name, type, s_palette.Map(theme.GetColor(name, type)));
        foreach (string type in theme.GetStyleboxTypeList())
            foreach (string name in theme.GetStyleboxList(type))
                Recolor(theme.GetStylebox(name, type));
    }

    private static void Recolor(StyleBox? box)
    {
        if (box == null || !s_done.Add(box.GetInstanceId())) return;
        switch (box)
        {
            case StyleBoxFlat flat:
                flat.BgColor = s_palette.Map(flat.BgColor);
                flat.BorderColor = s_palette.Map(flat.BorderColor);
                flat.ShadowColor = s_palette.Map(flat.ShadowColor);
                break;
            case StyleBoxTexture textured:
                if (Recolored(textured.Texture) is { } texture) textured.Texture = texture;
                textured.ModulateColor = s_palette.Map(textured.ModulateColor);
                break;
            case StyleBoxLine line:
                line.Color = s_palette.Map(line.Color);
                break;
        }
    }

    // A recoloured copy of an interface texture, or null to leave the texture as it is.
    private static Texture2D? Recolored(Texture2D? texture)
    {
        if (texture == null) return null;
        ulong id = texture.GetInstanceId();
        if (s_textures.TryGetValue(id, out Texture2D? known)) return known;
        Texture2D? result = null;
        try
        {
            if (texture is GradientTexture1D or GradientTexture2D)
            {
                Gradient? gradient = texture is GradientTexture1D one ? one.Gradient : ((GradientTexture2D)texture).Gradient;
                if (gradient != null && s_done.Add(gradient.GetInstanceId()))
                    gradient.Colors = gradient.Colors.Select(s_palette.Map).ToArray();
            }
            else if (texture.ResourcePath.StartsWith("res://Assets/UI/") && texture.GetImage() is { } image)
            {
                if (image.IsCompressed()) image.Decompress();
                image.Convert(Image.Format.Rgba8);
                image.ClearMipmaps();
                byte[] data = image.GetData();
                // Painted textures repeat colours a lot: remember the last answer.
                uint lastIn = 0xffffffff;
                byte lr = 0, lg = 0, lb = 0;
                for (int i = 0; i + 3 < data.Length; i += 4)
                {
                    if (data[i + 3] == 0) continue;
                    bool solid = data[i + 3] == 255;
                    uint key = (uint)((solid ? 1 << 24 : 0) | data[i] << 16 | data[i + 1] << 8 | data[i + 2]);
                    if (key != lastIn)
                    {
                        (float r, float g, float b) = s_palette.Map(data[i] / 255f, data[i + 1] / 255f, data[i + 2] / 255f, solid);
                        lastIn = key;
                        lr = (byte)(r * 255f + 0.5f); lg = (byte)(g * 255f + 0.5f); lb = (byte)(b * 255f + 0.5f);
                    }
                    data[i] = lr; data[i + 1] = lg; data[i + 2] = lb;
                }
                Image recolored = Image.CreateFromData(image.GetWidth(), image.GetHeight(), false, Image.Format.Rgba8, data);
                result = ImageTexture.CreateFromImage(recolored);
            }
        }
        catch (Exception e)
        {
            Console.Error.WriteLine($"THEME: texture {texture.ResourcePath}: {e.Message}");
        }
        s_textures[id] = result;
        if (result != null) s_textures[result.GetInstanceId()] = null; // never recolour our own output
        return result;
    }
}
