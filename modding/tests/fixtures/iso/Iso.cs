// One assembly used by several fixture mods: each says which copy of Shared it got.
using System;
using System.Runtime.Loader;

namespace Fixture;

public static class Mod
{
    public static void ModLoad() =>
        Console.WriteLine($"FIXTURE: {AssemblyLoadContext.GetLoadContext(typeof(Mod).Assembly)!.Name} sees Shared {Shared.Which}");
}

public static class Throws
{
    public static void ModLoad() => throw new InvalidOperationException("fixture: thrown on purpose");
    public static void ModInit() => Console.WriteLine("FIXTURE: a failed mod got a later phase");
}
