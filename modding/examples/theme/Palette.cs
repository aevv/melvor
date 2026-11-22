// Turns any colour of the game's interface into one from a palette, and is the only
// place that decides what goes where. The palette file is an Omarchy theme's colors.toml.
//
// The game's interface is warm: near-black brown panels, cream text, parchment, with
// teal, green, red and gold for meaning. So:
//   - a grey or warm, unsaturated colour is chrome: it keeps its lightness and takes the
//     palette's own dark-to-light ramp (darker_background … bright_foreground);
//   - a saturated colour keeps its meaning: its hue moves to the palette's colour of the
//     same family (red, orange, yellow, green, cyan, blue, magenta) and it keeps its
//     own lightness, so shading inside a painted texture survives;
//   - pure white is left alone (it means "no tint"), and so is black unless it is a
//     solid fill: see-through black is a shadow, solid black is a panel.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using Godot;

namespace Theme;

public sealed class Palette
{
    private readonly (float Lightness, Color Color)[] _ramp;
    private readonly (float Hue, Color Color)[] _families;

    public Color Background { get; }
    public Color Accent { get; }

    public Palette(string path)
    {
        var colors = new Dictionary<string, Color>();
        foreach (string line in File.ReadAllLines(path))
        {
            string[] parts = line.Split('=', 2);
            if (parts.Length != 2) continue;
            string value = parts[1].Trim().Trim('"');
            if (value.StartsWith('#') && value.Length == 7) colors[parts[0].Trim()] = new Color(value);
        }
        Color Get(string name, string fallback) => colors.TryGetValue(name, out Color c) ? c : new Color(fallback);

        Background = Get("background", "#101010");
        Accent = Get("accent", "#80c040");
        // Lightness of the game's own colour -> the palette colour that stands in for it.
        // 0.07 is the game's panel black, 0.29 its raised brown, 0.87 its cream text.
        _ramp = new[]
        {
            (0.00f, Get("darker_background", "#000000")),
            (0.04f, Get("dark_background", "#080808")),
            (0.09f, Background),
            (0.30f, Get("lighter_background", "#303030")),
            (0.50f, Get("muted", "#606060")),
            (0.68f, Get("dark_foreground", "#a0a0a0")),
            (0.87f, Get("foreground", "#e0e0e0")),
            (1.00f, Get("bright_foreground", "#ffffff")),
        };
        // The game's hue (degrees) at the centre of each family -> the palette colour.
        _families = new[]
        {
            (0f, Get("red", "#e06060")),
            (25f, Get("orange", "#e09050")),
            (48f, Get("yellow", "#e0d060")),
            (120f, Accent),
            (165f, Get("cyan", "#40c0d0")),
            (190f, Get("blue", "#3090e0")),
            (225f, Get("blue", "#3090e0")),
            (285f, Get("magenta", "#b090e0")),
            (360f, Get("red", "#e06060")),
        };
    }

    public Color Map(Color c)
    {
        (float r, float g, float b) = Map(c.R, c.G, c.B, c.A >= 0.99f);
        return new Color(r, g, b, c.A);
    }

    public (float, float, float) Map(float r, float g, float b, bool solid)
    {
        float max = MathF.Max(r, MathF.Max(g, b)), min = MathF.Min(r, MathF.Min(g, b));
        if (max >= 0.999f && min >= 0.999f) return (r, g, b);
        if (max <= 0.001f) return solid ? Ramp(0f) : (r, g, b);

        float delta = max - min;
        float saturation = max <= 0f ? 0f : delta / max;
        float hue = 0f;
        if (delta > 0.0001f)
        {
            if (max == r) hue = 60f * (((g - b) / delta) % 6f);
            else if (max == g) hue = 60f * ((b - r) / delta + 2f);
            else hue = 60f * ((r - g) / delta + 4f);
            if (hue < 0f) hue += 360f;
        }
        float lightness = 0.2126f * r + 0.7152f * g + 0.0722f * b;

        // Chrome: greys, and the warm browns, creams and parchment the game is built of.
        bool warm = hue >= 12f && hue <= 62f;
        float chromeLimit = warm ? 0.52f : 0.16f;
        if (saturation <= chromeLimit) return Ramp(lightness);

        Color family = Family(hue);
        // Keep the game's lightness, take the palette's hue and most of its saturation.
        float familyMax = MathF.Max(family.R, MathF.Max(family.G, family.B));
        float scale = familyMax <= 0f ? 0f : max / familyMax;
        float keep = 0.25f; // how much of the original's saturation level stays
        float familySat = 1f - MathF.Min(family.R, MathF.Min(family.G, family.B)) / MathF.Max(familyMax, 0.0001f);
        float targetSat = familySat * (1f - keep) + saturation * keep;
        float fix = familySat <= 0.0001f ? 0f : targetSat / familySat;
        float fr = familyMax - (familyMax - family.R) * fix, fg = familyMax - (familyMax - family.G) * fix, fb = familyMax - (familyMax - family.B) * fix;
        (float cr, float cg, float cb) = (fr * scale, fg * scale, fb * scale);

        // Just over the chrome limit, blend with the ramp so painted textures don't band.
        float blend = Math.Clamp((saturation - chromeLimit) / 0.12f, 0f, 1f);
        if (blend >= 1f) return (cr, cg, cb);
        (float nr, float ng, float nb) = Ramp(lightness);
        return (nr + (cr - nr) * blend, ng + (cg - ng) * blend, nb + (cb - nb) * blend);
    }

    private (float, float, float) Ramp(float lightness)
    {
        for (int i = 1; i < _ramp.Length; i++)
        {
            if (lightness > _ramp[i].Lightness) continue;
            float t = (lightness - _ramp[i - 1].Lightness) / (_ramp[i].Lightness - _ramp[i - 1].Lightness);
            Color a = _ramp[i - 1].Color, b = _ramp[i].Color;
            return (a.R + (b.R - a.R) * t, a.G + (b.G - a.G) * t, a.B + (b.B - a.B) * t);
        }
        Color last = _ramp[^1].Color;
        return (last.R, last.G, last.B);
    }

    private Color Family(float hue)
    {
        for (int i = 1; i < _families.Length; i++)
        {
            if (hue > _families[i].Hue) continue;
            float t = (hue - _families[i - 1].Hue) / (_families[i].Hue - _families[i - 1].Hue);
            return _families[i - 1].Color.Lerp(_families[i].Color, t);
        }
        return _families[^1].Color;
    }
}
