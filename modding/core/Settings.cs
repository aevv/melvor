// A mod's settings: what it declares, the values, and the file they are kept in. No
// Godot here: the host draws them on its "Mods" page in the game's settings
// (modding/api/SettingsPage.cs), and the manager will read the same file.
//
// A mod declares each setting once, at any phase, and keeps what it gets back:
//
//     Setting<double> speed = Settings.Slider("speed", "Game Speed", 1, 8, 1, initial: 1);
//     speed.Changed += v => ...;      // from the settings page or from code
//     double now = speed.Value;
//
// Values are kept in <the mod's data directory>/settings.json as { "key": value }, and
// written on every change. A value in the file that no longer fits (wrong type, out
// of range, not one of the choices) is dropped for the declared starting value. Keys
// in the file that the mod doesn't declare are left alone.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Umitoo;

public enum SettingKind { Toggle, Slider, Choice }

/// <summary>One declared setting, as the settings page sees it.</summary>
public abstract class Setting
{
    internal Setting(ModSettings owner, string key, string label, string description, SettingKind kind)
    {
        Owner = owner;
        Key = key;
        Label = label;
        Description = description;
        Kind = kind;
    }

    internal ModSettings Owner { get; }
    public string Key { get; }
    public string Label { get; }
    public string Description { get; }
    public SettingKind Kind { get; }

    // sliders
    public double Min { get; internal init; }
    public double Max { get; internal init; }
    public double Step { get; internal init; }
    /// <summary>How a slider's value is shown, e.g. v => v + "x".</summary>
    public Func<double, string>? Format { get; internal init; }
    // choices
    public IReadOnlyList<string> Options { get; internal init; } = Array.Empty<string>();

    /// <summary>The value as bool, double or string.</summary>
    public abstract object BoxedValue { get; set; }
    /// <summary>Raised after any change, whoever made it.</summary>
    public event Action? AnyChange;

    protected void RaiseAnyChange() => AnyChange?.Invoke();
}

public sealed class Setting<T> : Setting where T : notnull
{
    private T _value;

    internal Setting(ModSettings owner, string key, string label, string description, SettingKind kind, T value)
        : base(owner, key, label, description, kind) => _value = value;

    /// <summary>Raised with the new value after it changes.</summary>
    public event Action<T>? Changed;

    public T Value
    {
        get => _value;
        set
        {
            T fitted = (T)Owner.Fit(this, value);
            if (EqualityComparer<T>.Default.Equals(fitted, _value)) return;
            _value = fitted;
            Owner.Save();
            Owner.Raise(this, () => Changed?.Invoke(fitted));
            Owner.Raise(this, RaiseAnyChange);
        }
    }

    public override object BoxedValue
    {
        get => _value;
        set => Value = (T)Convert.ChangeType(value, typeof(T));
    }
}

public sealed class ModSettings
{
    private readonly string _file;
    private readonly Action<string> _error;
    private readonly List<Setting> _all = new();
    private JsonObject? _stored;

    /// <param name="file">Where the values are kept; its directory is made on the first change.</param>
    /// <param name="error">Told about a file that can't be read or written, and a handler that throws.</param>
    public ModSettings(string file, Action<string>? error = null)
    {
        _file = file;
        _error = error ?? (_ => { });
    }

    /// <summary>Every declared setting, in the order declared.</summary>
    public IReadOnlyList<Setting> All => _all;

    /// <summary>Raised when a setting is declared, so an open settings page can add it.</summary>
    public event Action<Setting>? Declared;

    public Setting<bool> Toggle(string key, string label, string description = "", bool initial = false)
    {
        var setting = new Setting<bool>(this, key, label, description, SettingKind.Toggle,
            Stored(key) is JsonValue v && v.TryGetValue(out bool b) ? b : initial);
        return Add(setting);
    }

    public Setting<double> Slider(string key, string label, double min, double max, double step = 1, double initial = 0,
        string description = "", Func<double, string>? format = null)
    {
        if (!(max > min)) throw new ArgumentException($"setting {key}: max must be above min");
        if (!(step > 0)) throw new ArgumentException($"setting {key}: step must be above 0");
        double start = Snap(initial, min, max, step);
        if (Stored(key) is JsonValue v && v.TryGetValue(out double d) && d >= min && d <= max) start = Snap(d, min, max, step);
        var setting = new Setting<double>(this, key, label, description, SettingKind.Slider, start)
        {
            Min = min, Max = max, Step = step, Format = format,
        };
        return Add(setting);
    }

    public Setting<string> Choice(string key, string label, IReadOnlyList<string> options, string? initial = null, string description = "")
    {
        if (options.Count == 0) throw new ArgumentException($"setting {key}: no options");
        string start = initial != null && options.Contains(initial) ? initial : options[0];
        if (Stored(key) is JsonValue v && v.TryGetValue(out string? s) && s != null && options.Contains(s)) start = s;
        var setting = new Setting<string>(this, key, label, description, SettingKind.Choice, start) { Options = options.ToList() };
        return Add(setting);
    }

    private Setting<T> Add<T>(Setting<T> setting) where T : notnull
    {
        if (setting.Key == "" || _all.Any(s => s.Key == setting.Key))
            throw new ArgumentException($"setting key '{setting.Key}' is empty or already declared");
        _all.Add(setting);
        try { Declared?.Invoke(setting); }
        catch (Exception e) { _error($"settings page failed on {setting.Key}: {e.Message}"); }
        return setting;
    }

    internal object Fit(Setting setting, object value) => setting.Kind switch
    {
        SettingKind.Slider => Snap((double)value, setting.Min, setting.Max, setting.Step),
        SettingKind.Choice => setting.Options.Contains((string)value)
            ? value
            : throw new ArgumentException($"setting {setting.Key}: '{value}' is not one of its options"),
        _ => value,
    };

    private static double Snap(double value, double min, double max, double step)
    {
        if (double.IsNaN(value)) return min;
        double snapped = min + Math.Round((Math.Clamp(value, min, max) - min) / step) * step;
        // 0.1 steps would otherwise read 0.30000000000000004
        return Math.Round(Math.Min(snapped, max), 10);
    }

    internal void Raise(Setting setting, Action handlers)
    {
        try { handlers(); }
        catch (Exception e) { _error($"setting {setting.Key}: a change handler failed: {e}"); }
    }

    private JsonNode? Stored(string key)
    {
        if (_stored == null)
        {
            _stored = new JsonObject();
            try
            {
                if (File.Exists(_file) && JsonNode.Parse(File.ReadAllText(_file)) is JsonObject read) _stored = read;
            }
            catch (Exception e) when (e is JsonException or IOException or UnauthorizedAccessException)
            {
                _error($"{_file} can't be read, starting from the defaults: {e.Message}");
            }
        }
        return _stored[key];
    }

    internal void Save()
    {
        Stored(""); // make sure the file has been read, so undeclared keys survive
        foreach (Setting s in _all)
        {
            _stored![s.Key] = s.BoxedValue switch
            {
                bool b => JsonValue.Create(b),
                double d => JsonValue.Create(d),
                _ => JsonValue.Create((string)s.BoxedValue),
            };
        }
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(_file)!);
            string temp = _file + ".tmp";
            File.WriteAllText(temp, _stored!.ToJsonString(new JsonSerializerOptions { WriteIndented = true }) + "\n");
            File.Move(temp, _file, overwrite: true);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            _error($"{_file} can't be written: {e.Message}");
        }
    }
}
