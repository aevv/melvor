// The published mod is https://github.com/aevv/melvor-xpboost (the registry's release is built
// from there); this is the copy kept beside the host as an example.
//
// Example mod: an "XP Multiplier" slider (1x to 10x) on the Mods page of the game's
// settings. The worked example of a mod that patches the game's own code.
//
// All skill experience goes through ExperienceComponent.AddRawXp
// (GamesByMalcs.Melvor2.Components.Experience): AddStatsXp calls it, and so does
// everything that grants a flat amount. A Harmony prefix multiplies the amount on the
// way in. The patch goes in at Load, before any game code has run, so nothing has
// been compiled with the original yet.
//
// A game update that renames or removes the method makes Load throw; the host then
// reports the mod as not loaded, with the reason, and the game runs without it.
using GamesByMalcs.Melvor2.Components.Experience;
using HarmonyLib;
using Umitoo;

namespace XpBoost;

public sealed class XpBoostMod : Mod
{
    private static Setting<double> s_multiplier = null!;

    public XpBoostMod()
    {
        s_multiplier = Settings.Slider("multiplier", "XP Multiplier", min: 1, max: 10, step: 1, initial: 1,
            description: "Multiplies all skill experience gained.", format: v => v + "x");
        s_multiplier.Changed += v => Log.Info($"multiplier {v}x");
    }

    public override void Load() => Harmony.PatchAll(typeof(XpBoostMod).Assembly);

    [HarmonyPatch(typeof(ExperienceComponent), nameof(ExperienceComponent.AddRawXp))]
    private static class AddRawXpPatch
    {
        private static void Prefix(ref double amount) => amount *= s_multiplier.Value;
    }
}
