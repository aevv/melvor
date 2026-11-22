// Versions and version ranges, for a mod's own version, the host's, and game builds.
//
// A version is 1 to 3 dot-separated numbers with an optional -prerelease ("1.2.0",
// "1.2", "26724394"): a Steam buildid is a version with one part, so the same range
// code serves `game`, `host` and `dependencies` in mod.json.
//
// A range is comparators separated by spaces, all of which must hold:
//   1.2.0  =1.2.0   exactly that         >=1.2  >1.2  <=2  <2
//   ^1.2            >=1.2.0 and below the next left-most non-zero part (2.0.0; ^0.3 is <0.4.0)
//   ~1.2            >=1.2.0 <1.3.0
//   *               anything
// A prerelease sorts below its release and is only compared by text.
using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.RegularExpressions;

namespace Umitoo;

public readonly record struct SemVer(long Major, long Minor, long Patch, string Pre = "") : IComparable<SemVer>
{
    private static readonly Regex s_any = new(@"^(\d{1,12})(?:\.(\d{1,9}))?(?:\.(\d{1,9}))?(?:-([0-9A-Za-z.-]{1,32}))?$");
    private static readonly Regex s_strict = new(@"^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[0-9A-Za-z.-]{1,32})?$");

    public static bool TryParse(string? text, out SemVer version)
    {
        version = default;
        Match m = s_any.Match(text ?? "");
        if (!m.Success) return false;
        version = new SemVer(long.Parse(m.Groups[1].Value),
            m.Groups[2].Success ? long.Parse(m.Groups[2].Value) : 0,
            m.Groups[3].Success ? long.Parse(m.Groups[3].Value) : 0,
            m.Groups[4].Value);
        return true;
    }

    /// <summary>Three parts, as a published mod's version must be.</summary>
    public static bool IsStrict(string? text) => s_strict.IsMatch(text ?? "");

    public static SemVer Parse(string text) =>
        TryParse(text, out SemVer v) ? v : throw new FormatException($"'{text}' is not a version");

    public int CompareTo(SemVer other)
    {
        int c = Major.CompareTo(other.Major);
        if (c == 0) c = Minor.CompareTo(other.Minor);
        if (c == 0) c = Patch.CompareTo(other.Patch);
        if (c != 0) return c;
        if (Pre == other.Pre) return 0;
        if (Pre == "") return 1;
        if (other.Pre == "") return -1;
        return string.CompareOrdinal(Pre, other.Pre);
    }

    public override string ToString() => $"{Major}.{Minor}.{Patch}" + (Pre == "" ? "" : "-" + Pre);
}

public sealed class VersionRange
{
    private readonly List<(string Op, SemVer Version)> _parts = new();

    public string Text { get; }

    private VersionRange(string text) => Text = text;

    public static bool TryParse(string? text, out VersionRange range)
    {
        range = new VersionRange((text ?? "").Trim());
        string[] words = range.Text.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        if (words.Length == 0) return false;
        foreach (string word in words)
        {
            if (word == "*") continue;
            string op = new[] { ">=", "<=", ">", "<", "=", "^", "~" }.FirstOrDefault(word.StartsWith) ?? "=";
            string rest = word.StartsWith(op) ? word[op.Length..] : word;
            if (!SemVer.TryParse(rest, out SemVer v)) return false;
            switch (op)
            {
                case "^":
                    range._parts.Add((">=", v));
                    range._parts.Add(("<", v.Major > 0 ? new SemVer(v.Major + 1, 0, 0)
                        : v.Minor > 0 ? new SemVer(0, v.Minor + 1, 0) : new SemVer(0, 0, v.Patch + 1)));
                    break;
                case "~":
                    range._parts.Add((">=", v));
                    range._parts.Add(("<", new SemVer(v.Major, v.Minor + 1, 0)));
                    break;
                default:
                    range._parts.Add((op, v));
                    break;
            }
        }
        return true;
    }

    public bool Holds(SemVer version) => _parts.All(p =>
    {
        int c = version.CompareTo(p.Version);
        return p.Op switch { ">=" => c >= 0, "<=" => c <= 0, ">" => c > 0, "<" => c < 0, _ => c == 0 };
    });

    public override string ToString() => Text;
}
