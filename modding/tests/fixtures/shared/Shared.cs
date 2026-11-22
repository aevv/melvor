// A library two fixture mods each ship their own version of (built twice, -p:Version=).
public static class Shared
{
    public static string Which => typeof(Shared).Assembly.GetName().Version!.ToString(3);
}
