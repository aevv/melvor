// The managed half of the native example: proves the engine knows the class the
// GDExtension registered (native.gdextension, loaded by the mod host before ModInit).
using Godot;

namespace Native;

public static class Mod
{
    public static void ModInit()
    {
        if (!ClassDB.ClassExists("ModNative"))
        {
            GD.PrintErr("MODNATIVE: the class is not registered: the extension did not load");
            return;
        }
        GodotObject native = ClassDB.Instantiate("ModNative").AsGodotObject();
        string said = native.Call("hello", "C#").AsString();
        GD.Print("MODNATIVE: C# got back: " + said);
        native.Free();
    }
}
