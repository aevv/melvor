// Example mod: a "Game Speed" slider (1x to 8x) on the Mods page of the game's settings.
//
// While playing: the game runs one tick per physics frame (GameDriver._PhysicsProcess
// calls Game.PropagateTick), so more physics frames a second means more game ticks a
// second: Engine.PhysicsTicksPerSecond is multiplied by the speed. Engine.TimeScale on
// its own does not do that (it only scales the delta each frame is told), but it is set
// as well so animations and timers keep pace with the ticks. The game's own
// Constants.TickInterval was read at startup and stays at the normal rate, which is
// what keeps a tick worth the same amount of game time.
//
// While away: the game works out how long it was closed, asleep or unfocused in real
// milliseconds and hands that to a ProgressCounter (Main.GameState.RunOfflineProgress,
// OnSleepWake and ExitSleepMode call SetMaxCap, SetMax and AddMax), then runs ticks
// until the counter is used up (RunOfflineTicks). Harmony prefixes multiply the three
// amounts by the speed, so an hour away at 8x is eight hours of ticks. The cap (24
// hours, more with the game's own bonuses) is multiplied too, so it stays a cap on real
// time away. The summary the game shows afterwards counts the game time that was run.
// ProgressCounter is used for nothing else.
//
// The speed is a setting, so it is remembered: the game starts at the speed it was
// left at, and the time away is counted at that speed.
using System;
using GamesByMalcs.Melvor2.OfflineProgress;
using Godot;
using HarmonyLib;
using Umitoo;

namespace Speed;

public sealed class SpeedMod : Mod
{
    private static Setting<double> s_speed = null!;
    private int _baseTicksPerSecond;

    public SpeedMod()
    {
        s_speed = Settings.Slider("speed", "Game Speed", min: 1, max: 8, step: 1, initial: 1,
            description: "Runs the whole game faster, time away included.", format: v => v + "x");
    }

    public override void Load() => Harmony.PatchAll(typeof(SpeedMod).Assembly);

    public override void Ready()
    {
        // At 8x the engine needs up to 8 physics frames per drawn frame at 60 fps, more when
        // frames are slow. The default cap is 8, which would quietly hold the speed back.
        Engine.MaxPhysicsStepsPerFrame = 64;
        _baseTicksPerSecond = Engine.PhysicsTicksPerSecond;

        s_speed.Changed += SetSpeed;
        SetSpeed(s_speed.Value);
    }

    private void SetSpeed(double speed)
    {
        Engine.PhysicsTicksPerSecond = (int)Math.Round(_baseTicksPerSecond * speed);
        Engine.TimeScale = speed;
        Log.Info($"speed {speed}x");
    }

    [HarmonyPatch(typeof(ProgressCounter), nameof(ProgressCounter.SetMaxCap))]
    private static class SetMaxCapPatch
    {
        private static void Prefix(ref double cap) => cap *= s_speed.Value;
    }

    [HarmonyPatch(typeof(ProgressCounter), nameof(ProgressCounter.SetMax))]
    private static class SetMaxPatch
    {
        private static void Prefix(ref double amount) => amount *= s_speed.Value;
    }

    [HarmonyPatch(typeof(ProgressCounter), nameof(ProgressCounter.AddMax))]
    private static class AddMaxPatch
    {
        private static void Prefix(ref double amount) => amount *= s_speed.Value;
    }
}
