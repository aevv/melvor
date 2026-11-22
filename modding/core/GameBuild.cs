// The installed game's Steam buildid, which a mod's `game` range is checked against.
// Steam keeps it in steamapps/appmanifest_<appid>.acf, two directories above the game's
// own (steamapps/common/<game>), on every system.
//
// Whether a buildid is the right thing to match on (is the game's dll the same on
// Windows and Linux for one buildid?) is still open. This is the one place that would change.
using System.IO;
using System.Text.RegularExpressions;

namespace Umitoo;

public static class GameBuild
{
    public const string AppId = "3218350";

    /// <summary>From the manifest of the Steam library holding gameDirectory; null when not found.</summary>
    public static SemVer? Find(string gameDirectory)
    {
        try
        {
            string path = Path.GetFullPath(Path.Combine(gameDirectory, "..", "..", $"appmanifest_{AppId}.acf"));
            if (!File.Exists(path)) return null;
            Match m = Regex.Match(File.ReadAllText(path), "\"buildid\"\\s+\"(\\d+)\"");
            return m.Success && SemVer.TryParse(m.Groups[1].Value, out SemVer build) ? build : null;
        }
        catch (IOException)
        {
            return null;
        }
    }
}
