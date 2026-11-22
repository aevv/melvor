// Fixture mods in the Mod class shape: one that uses the API at every phase, one whose
// constructor throws.
using System;
using Umitoo;

namespace Fixture;

public sealed class ApiMod : Mod
{
    private readonly Setting<double> _level;

    public ApiMod()
    {
        _level = Settings.Slider("level", "Level", 1, 5, initial: 3);
        Log.Info($"made as {Info.Id} {Info.Version}, level {_level.Value}");
    }

    public override void Load() => Log.Info("data in " + DataDirectory.Replace('\\', '/'));

    public override void Init() => OnNodeAdded(_ => throw new InvalidOperationException("fixture: handler thrown on purpose"));

    public override void Ready() => Log.Info($"ready with {Mods.Count} mods");
}

public sealed class ApiThrows : Mod
{
    public ApiThrows() => throw new InvalidOperationException("fixture: constructor thrown on purpose");
}
