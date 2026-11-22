// Which mods load, in what order, and why the others don't. Pure: manifests in, a plan
// out, so the host, the manager and the tests all get the same answer.
//
// Rules, in this order:
//   1. an id used by two directories refuses both (ids compare without case);
//   2. `host` must hold for this host's version;
//   3. `game` must hold for the game's build, unless the build is unknown (a warning)
//      or the check is switched off (ignoreGame);
//   4. a mod whose `conflicts` names a mod that is loading is refused;
//   5. every dependency must be loading, at a version in its range; this repeats until
//      nothing changes, so a mod depending on a refused mod is refused too;
//   6. order: dependencies and `loadAfter` first, then by id. Mods in a cycle are refused.
using System;
using System.Collections.Generic;
using System.Linq;

namespace Umitoo;

public sealed class LoadPlan
{
    /// <summary>This host's version, which a mod's `host` range is checked against.</summary>
    public static readonly SemVer HostVersion = new(0, 5, 0);

    public List<Manifest> Order { get; } = new();
    public List<(Manifest Mod, string Reason)> Refused { get; } = new();
    public List<string> Warnings { get; } = new();

    public static LoadPlan Make(IEnumerable<Manifest> manifests, SemVer? gameBuild, bool ignoreGame = false, SemVer? hostVersion = null)
    {
        SemVer host = hostVersion ?? HostVersion;
        var plan = new LoadPlan();
        var mods = new Dictionary<string, Manifest>(StringComparer.OrdinalIgnoreCase);

        foreach (var group in manifests.GroupBy(m => m.Id, StringComparer.OrdinalIgnoreCase))
        {
            if (group.Count() > 1)
            {
                foreach (Manifest m in group)
                    plan.Refused.Add((m, $"id used by {group.Count()} directories: " + string.Join(", ", group.Select(g => System.IO.Path.GetFileName(g.Directory)))));
                continue;
            }
            Manifest mod = group.Single();
            if (mod.Host != null && !mod.Host.Holds(host))
            {
                plan.Refused.Add((mod, $"needs host {mod.Host}, this is {host}"));
                continue;
            }
            if (mod.Game != null)
            {
                if (gameBuild == null) plan.Warnings.Add($"{mod.Id}: made for game build {mod.Game}, and this game's build is unknown");
                else if (!mod.Game.Holds(gameBuild.Value))
                {
                    if (ignoreGame) plan.Warnings.Add($"{mod.Id}: made for game build {mod.Game}, this is {gameBuild.Value.Major}: loaded anyway");
                    else
                    {
                        plan.Refused.Add((mod, $"made for game build {mod.Game}, this is {gameBuild.Value.Major}"));
                        continue;
                    }
                }
            }
            mods[mod.Id] = mod;
        }

        void Refuse(Manifest mod, string reason)
        {
            mods.Remove(mod.Id);
            plan.Refused.Add((mod, reason));
        }

        foreach (Manifest mod in mods.Values.OrderBy(m => m.Id, StringComparer.Ordinal).ToList())
        {
            string? other = mod.Conflicts.FirstOrDefault(mods.ContainsKey);
            if (other != null && mods.ContainsKey(mod.Id)) Refuse(mod, $"conflicts with {other}");
        }

        for (bool changed = true; changed;)
        {
            changed = false;
            foreach (Manifest mod in mods.Values.ToList())
            {
                foreach ((string id, VersionRange range) in mod.Dependencies)
                {
                    string? reason = !mods.TryGetValue(id, out Manifest? dep) ? $"needs {id}, which is not loading"
                        : dep.Version == null ? $"needs {id} {range}, and its version can't be read"
                        : !range.Holds(dep.Version.Value) ? $"needs {id} {range}, found {dep.Version}"
                        : null;
                    if (reason == null) continue;
                    Refuse(mod, reason);
                    changed = true;
                    break;
                }
            }
        }

        // Kahn's algorithm, always taking the smallest id that is ready
        var waiting = mods.Values.ToDictionary(m => m.Id,
            m => m.Dependencies.Keys.Concat(m.LoadAfter).Where(mods.ContainsKey)
                .Select(id => mods[id].Id).Where(id => id != m.Id).ToHashSet(StringComparer.Ordinal), StringComparer.Ordinal);
        while (waiting.Count > 0)
        {
            string? next = waiting.Where(w => w.Value.Count == 0).Select(w => w.Key).OrderBy(id => id, StringComparer.Ordinal).FirstOrDefault();
            if (next == null)
            {
                foreach (string id in waiting.Keys.OrderBy(id => id, StringComparer.Ordinal))
                    plan.Refused.Add((mods[id], "load order is a circle: " + string.Join(", ", waiting.Keys.OrderBy(k => k, StringComparer.Ordinal))));
                break;
            }
            plan.Order.Add(mods[next]);
            waiting.Remove(next);
            foreach (HashSet<string> rest in waiting.Values) rest.Remove(next);
        }
        return plan;
    }
}
