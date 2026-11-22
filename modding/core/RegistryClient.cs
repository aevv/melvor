// The registry as a player's side sees it: the public list, a release behind a direct
// link, a download and the revocation list. site/src/mods/list.js, registry.js and
// revocations.js are the other end; the manager is the first user. Nothing here signs
// in: players need no account (publishing is modding/cli/Registry.cs).
//
//   GET /api/mods              { mods: [mod, …] }: every listed mod, its newest approved version
//   GET /api/releases/<code>   one release by its direct link, reviewed or not
//   GET <download>             the archive, its signed release.json inside
//   GET /api/revocations       the signed list (Revocations.cs)
//   GET /api/host              the newest reviewed host release (Hosts.cs), a mod's shape
//
// What the registry answers is not believed further than it has to be: an id and a
// version must be ones a manifest could have, a download must be on the registry's own
// address, and a download is capped (Package.MaxArchive). Whether a mod is what it says
// is settled later, by the signature in its release.json (Release.cs), not here.
//
// Which registry: the address given, else UMITOO_REGISTRY, else the usual one. https
// only, except for this machine itself.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace Umitoo;

public sealed class RegistryException(string message) : Exception(message);

/// <summary>
/// A mod's release as the registry describes it. Reviewed is false only for a release
/// reached by its direct link that nobody has approved.
/// </summary>
public sealed record RegistryMod(
    string Id, string Name, string Description, string Author, IReadOnlyList<string> Tags,
    string Version, string? Game, string? Host, IReadOnlyDictionary<string, string> Dependencies,
    long Size, long Published, long Downloads, string License, string Source, string Page, string Download, bool Reviewed)
{
    public SemVer SemVer => Umitoo.SemVer.Parse(Version);
    public bool IsCheat => Tags.Contains("cheat");
}

public sealed class RegistryClient : IDisposable
{
    private static readonly Regex s_code = new("^[a-z1-9]{10}$");
    private static readonly Regex s_link = new("^/r/([a-z1-9]{10})/?$");

    private readonly HttpClient _http;

    /// <summary>The registry's address, without a path: "https://mods.melvor.aevv.net".</summary>
    public string Url { get; }

    public RegistryClient(string? address = null, HttpMessageHandler? handler = null)
    {
        address ??= Environment.GetEnvironmentVariable("UMITOO_REGISTRY") is { Length: > 0 } set ? set : Revocations.DefaultRegistry;
        if (!Uri.TryCreate(address, UriKind.Absolute, out Uri? uri) || !(uri.Scheme == "https" || (uri.Scheme == "http" && uri.IsLoopback)))
            throw new RegistryException($"the registry's address '{address}' must be https");
        Url = uri.GetLeftPart(UriPartial.Authority);
        _http = handler == null ? new HttpClient() : new HttpClient(handler);
        _http.Timeout = TimeSpan.FromSeconds(30);
        _http.MaxResponseContentBufferSize = Package.MaxArchive;
        _http.DefaultRequestHeaders.UserAgent.ParseAdd("umitoo-manager/" + LoadPlan.HostVersion);
    }

    public void Dispose() => _http.Dispose();

    /// <summary>Every listed mod, as the registry orders them (newest release first).</summary>
    public async Task<IReadOnlyList<RegistryMod>> ListAsync(CancellationToken cancel = default)
    {
        using JsonDocument doc = Json(await GetAsync("/api/mods", cancel));
        if (doc.RootElement.ValueKind != JsonValueKind.Object || !doc.RootElement.TryGetProperty("mods", out JsonElement mods) || mods.ValueKind != JsonValueKind.Array)
            throw new RegistryException("the registry's list is not one");
        var list = new List<RegistryMod>();
        // one entry the registry got wrong doesn't hide the rest
        foreach (JsonElement mod in mods.EnumerateArray())
        {
            try { list.Add(Read(mod, reviewed: true)); }
            catch (RegistryException) { }
        }
        return list;
    }

    /// <summary>The 10-character code of a direct link ("https://…/r/&lt;code&gt;") or of the code alone; null when it is neither.</summary>
    public string? CodeOf(string linkOrCode)
    {
        string text = linkOrCode.Trim();
        if (s_code.IsMatch(text)) return text;
        if (!Uri.TryCreate(text, UriKind.Absolute, out Uri? uri) || uri.GetLeftPart(UriPartial.Authority) != Url) return null;
        Match m = s_link.Match(uri.AbsolutePath);
        return m.Success ? m.Groups[1].Value : null;
    }

    /// <summary>The release behind a direct link; null when there is none (or it was taken down).</summary>
    public async Task<RegistryMod?> ReleaseAsync(string code, CancellationToken cancel = default)
    {
        if (!s_code.IsMatch(code)) return null;
        string? text = await GetAsync("/api/releases/" + code, cancel, missingIsNull: true);
        if (text == null) return null;
        using JsonDocument doc = Json(text);
        JsonElement root = doc.RootElement;
        bool reviewed = root.ValueKind == JsonValueKind.Object && root.TryGetProperty("reviewed", out JsonElement r) && r.ValueKind == JsonValueKind.True;
        return Read(root, reviewed);
    }

    /// <summary>The newest reviewed host release; null when the registry has none.</summary>
    public async Task<RegistryMod?> HostAsync(CancellationToken cancel = default)
    {
        string? text = await GetAsync("/api/host", cancel, missingIsNull: true);
        if (text == null) return null;
        using JsonDocument doc = Json(text);
        RegistryMod host = Read(doc.RootElement, reviewed: true);
        return host.Id == ModStore.HostId ? host : throw new RegistryException("the registry's host is not one");
    }

    /// <summary>A release's archive.</summary>
    public async Task<byte[]> DownloadAsync(RegistryMod mod, CancellationToken cancel = default)
    {
        try
        {
            using HttpResponseMessage response = await _http.GetAsync(mod.Download, cancel);
            if (response.StatusCode == HttpStatusCode.NotFound) throw new RegistryException($"{mod.Id} {mod.Version} is not on the registry any more");
            if (!response.IsSuccessStatusCode) throw new RegistryException($"the registry answered {(int)response.StatusCode} for the download");
            return await response.Content.ReadAsByteArrayAsync(cancel);
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException or IOException)
        {
            throw new RegistryException(Unreachable(e));
        }
    }

    /// <summary>The revocation list's text, for Revocations.Newer.</summary>
    public async Task<string> RevocationsAsync(CancellationToken cancel = default) => (await GetAsync(Revocations.Route, cancel))!;

    private string Unreachable(Exception e) =>
        e is TaskCanceledException ? $"{new Uri(Url).Host} took too long to answer" : $"{new Uri(Url).Host} can't be reached: {e.Message}";

    private async Task<string?> GetAsync(string path, CancellationToken cancel, bool missingIsNull = false)
    {
        try
        {
            using HttpResponseMessage response = await _http.GetAsync(Url + path, cancel);
            if (missingIsNull && response.StatusCode == HttpStatusCode.NotFound) return null;
            if (!response.IsSuccessStatusCode) throw new RegistryException($"the registry answered {(int)response.StatusCode} for {path}");
            return await response.Content.ReadAsStringAsync(cancel);
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException or IOException)
        {
            throw new RegistryException(Unreachable(e));
        }
    }

    private static JsonDocument Json(string? text)
    {
        try
        {
            return JsonDocument.Parse(text ?? "");
        }
        catch (JsonException)
        {
            throw new RegistryException("the registry's answer is not JSON");
        }
    }

    private RegistryMod Read(JsonElement mod, bool reviewed)
    {
        if (mod.ValueKind != JsonValueKind.Object) throw new RegistryException("not a mod");
        string Text(string key, bool needed = false)
        {
            if (mod.TryGetProperty(key, out JsonElement v) && v.ValueKind == JsonValueKind.String) return v.GetString()!;
            return needed ? throw new RegistryException($"a mod without {key}") : "";
        }
        long Number(string key) => mod.TryGetProperty(key, out JsonElement v) && v.ValueKind == JsonValueKind.Number && v.TryGetInt64(out long n) ? n : 0;
        string? Range(string key) => Text(key) is { Length: > 0 } text ? text : null;

        string id = Text("id", needed: true), version = Text("version", needed: true), download = Text("download", needed: true);
        if (!Manifest.IsId(id) || !Umitoo.SemVer.IsStrict(version)) throw new RegistryException($"'{id} {version}' is not a mod's id and version");
        // never somewhere else, whatever the list says
        if (!download.StartsWith(Url + "/", StringComparison.Ordinal)) throw new RegistryException($"{id}: its download is not on the registry");

        var tags = new List<string>();
        if (mod.TryGetProperty("tags", out JsonElement tagList) && tagList.ValueKind == JsonValueKind.Array)
            tags.AddRange(tagList.EnumerateArray().Where(t => t.ValueKind == JsonValueKind.String).Select(t => t.GetString()!));
        var dependencies = new SortedDictionary<string, string>(StringComparer.Ordinal);
        if (mod.TryGetProperty("dependencies", out JsonElement deps) && deps.ValueKind == JsonValueKind.Object)
        {
            foreach (JsonProperty d in deps.EnumerateObject())
                if (d.Value.ValueKind == JsonValueKind.String) dependencies[d.Name] = d.Value.GetString()!;
        }
        string page = Text("page");
        return new RegistryMod(id, Text("name") is { Length: > 0 } name ? name : id, Text("description"), Text("author"), tags,
            version, Range("game"), Range("host"), dependencies, Number("size"), Number("published"), Number("downloads"),
            Text("license"), Text("source"), page.StartsWith(Url + "/", StringComparison.Ordinal) ? page : "", download, reviewed);
    }
}
