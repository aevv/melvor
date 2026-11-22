// A mod in the other loader's shape: no entry point, a [HarmonyPatch] class the loader
// applies by itself, and one whose target is gone (as after a game update).
using HarmonyLib;

namespace Fixture;

public static class Target
{
    public static int Value() => 1;
}

[HarmonyPatch(typeof(Target), nameof(Target.Value))]
public static class Works
{
    public static void Postfix(ref int __result) => __result = 2;
}

[HarmonyPatch(typeof(Target), "Gone")]
public static class Broken
{
    public static void Postfix() { }
}
