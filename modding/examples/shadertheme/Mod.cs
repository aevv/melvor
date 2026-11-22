// The published mod is https://github.com/aevv/melvor-shadertheme (the registry's release is built
// from there); this is the copy kept beside the host as an example.
//
// Example mod: the theme done in the engine's own canvas shader, not node by node.
// shaders/CanvasShaderRD.fragment.glsl replaces the shader every 2D thing is drawn
// with (it is the engine's, plus theme.glsl); this half only hands it a palette, in
// the engine's global shader uniform buffer. So it costs nothing per node, misses
// nothing (colours set from code, rich text tags, later scenes), and a new palette
// shows on the next frame: the palette file is watched.
//
// Needs an engine that replaces built-in shaders: the mod host engine (run.sh). On the
// stock engine the globals are set and nothing reads them.
//
//   MODTHEME_PALETTE=<colors.toml>   default: the Omarchy theme, else colors.toml here
//   MODTHEME_TEXTURES=0|1|2          plain textures (icons, art, painted panels):
//                                    0 leave (default), 1 only their grey and brown
//                                    pixels, 2 all of them
//   MODTHEME_STRENGTH=0..1           default 1
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using Godot;

namespace ShaderTheme;

public static class Mod
{
    // theme.glsl has the same numbers: the marker, and 20 slots starting at 0
    private static readonly Vector4 s_marker = new(1961.0f, 0.3125f, -77.5f, 4.0f);
    private const int Slots = 20;

    private static string s_path = "";
    private static string s_text = "";

    public static void ModInit()
    {
        string modDir = Path.GetDirectoryName(typeof(Mod).Assembly.Location)!;
        string home = System.Environment.GetFolderPath(System.Environment.SpecialFolder.UserProfile);
        s_path = new[]
        {
            System.Environment.GetEnvironmentVariable("MODTHEME_PALETTE") ?? "",
            Path.Combine(home, ".local/state/omarchy/current/theme/colors.toml"),
            Path.Combine(modDir, "colors.toml"),
        }.First(File.Exists);

        // Added in order on an empty buffer, so slot n is data[n] in the shader. The
        // marker goes in last: until then the shader leaves everything alone.
        Vector4[] values = Build();
        for (int i = 0; i < Slots; i++)
        {
            bool marker = i == 0 || i == Slots - 1;
            RenderingServer.GlobalShaderParameterAdd(Name(i), RenderingServer.GlobalShaderParameterType.Vec4, marker ? Vector4.Zero : values[i]);
        }
        RenderingServer.GlobalShaderParameterSet(Name(0), s_marker);
        RenderingServer.GlobalShaderParameterSet(Name(Slots - 1), s_marker);
        Console.WriteLine($"SHADERTHEME: palette {s_path}");

        Callable.From(Watch).CallDeferred();
    }

    // Deferred: on the mod host engine ModInit runs before there is a main loop.
    private static void Watch()
    {
        var timer = new Timer { WaitTime = 1.0, Autostart = true, Name = "ModShaderTheme", ProcessMode = Node.ProcessModeEnum.Always };
        timer.Timeout += Reload;
        ((SceneTree)Engine.GetMainLoop()).Root.AddChild(timer);
    }

    private static StringName Name(int slot) => $"modhost_theme_{slot:00}";

    // The file is usually reached through a link that a theme switch repoints, so it
    // is the text that is compared, once a second (it is under a kilobyte).
    private static void Reload()
    {
        try
        {
            if (File.ReadAllText(s_path) == s_text) return;
            Vector4[] values = Build();
            for (int i = 1; i < Slots - 1; i++) RenderingServer.GlobalShaderParameterSet(Name(i), values[i]);
            Console.WriteLine("SHADERTHEME: palette reloaded");
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            // mid-switch: try again on the next tick
        }
    }

    private static Vector4[] Build()
    {
        s_text = File.ReadAllText(s_path);
        var colors = new Dictionary<string, Color>();
        foreach (string line in s_text.Split('\n'))
        {
            string[] parts = line.Split('=', 2);
            if (parts.Length != 2) continue;
            string value = parts[1].Trim().Trim('"');
            if (value.StartsWith('#') && value.Length == 7) colors[parts[0].Trim()] = new Color(value);
        }
        Vector4 Get(string name, string fallback, float key)
        {
            Color c = colors.TryGetValue(name, out Color found) ? found : new Color(fallback);
            return new Vector4(c.R, c.G, c.B, key);
        }
        float Setting(string name, float fallback) =>
            float.TryParse(System.Environment.GetEnvironmentVariable(name), NumberStyles.Float, CultureInfo.InvariantCulture, out float v) ? v : fallback;

        string accent = colors.ContainsKey("accent") ? "accent" : "green";
        return new[]
        {
            s_marker,
            new Vector4(Math.Clamp(Setting("MODTHEME_STRENGTH", 1f), 0f, 1f), Setting("MODTHEME_TEXTURES", 0f), 0f, 0f),
            // the ramp: the game's lightness -> the palette colour that stands in for it
            // (0.07 is the game's panel black, 0.29 its raised brown, 0.87 its cream text)
            Get("darker_background", "#000000", 0.00f),
            Get("dark_background", "#080808", 0.04f),
            Get("background", "#101010", 0.09f),
            Get("lighter_background", "#303030", 0.30f),
            Get("muted", "#606060", 0.50f),
            Get("dark_foreground", "#a0a0a0", 0.68f),
            Get("foreground", "#e0e0e0", 0.87f),
            Get("bright_foreground", "#ffffff", 1.00f),
            // the families: the game's hue at the centre of each -> the palette colour
            Get("red", "#e06060", 0f),
            Get("orange", "#e09050", 25f),
            Get("yellow", "#e0d060", 48f),
            Get(accent, "#80c040", 120f),
            Get("cyan", "#40c0d0", 165f),
            Get("blue", "#3090e0", 190f),
            Get("blue", "#3090e0", 225f),
            Get("magenta", "#b090e0", 285f),
            Get("red", "#e06060", 360f),
            s_marker,
        };
    }
}
