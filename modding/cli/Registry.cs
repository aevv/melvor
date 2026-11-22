// The registry, as the command line sees it (site/src/mods/registry.js and auth.js are
// the other end): signing in with GitHub's device flow, which the registry passes
// through, and sending a package for `umitoo publish`.
//
// Which registry: UMITOO_REGISTRY, or https://mods.melvor.aevv.net.
// The session is kept in <config>/umitoo/credentials.json, readable by this user only
// (<config> is ~/.config on Linux, %AppData% on Windows), one entry per registry. It is
// the registry's own token, good for 90 days: no GitHub token is ever on this machine.
using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading;

namespace Umitoo.Cli;

internal sealed class Registry
{
    public const string Default = Revocations.DefaultRegistry;

    private readonly HttpClient _http = new() { Timeout = TimeSpan.FromMinutes(2) };

    public string Url { get; }

    public Registry()
    {
        string given = Environment.GetEnvironmentVariable("UMITOO_REGISTRY") is { Length: > 0 } set ? set : Default;
        if (!Uri.TryCreate(given, UriKind.Absolute, out Uri? uri) || uri.Scheme is not ("https" or "http"))
            throw new Problem($"UMITOO_REGISTRY '{given}' is not a web address");
        // a session token must not cross the network in the clear, except to this machine
        if (uri.Scheme == "http" && !uri.IsLoopback) throw new Problem($"UMITOO_REGISTRY '{given}' must be https");
        Url = uri.GetLeftPart(UriPartial.Authority);
        _http.DefaultRequestHeaders.UserAgent.ParseAdd("umitoo/" + LoadPlan.HostVersion);
    }

    // --- the saved session

    private static string CredentialsPath => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData, Environment.SpecialFolderOption.Create), "umitoo", "credentials.json");

    private static JsonObject ReadCredentials()
    {
        try
        {
            return File.Exists(CredentialsPath) && JsonNode.Parse(File.ReadAllText(CredentialsPath)) is JsonObject o ? o : new JsonObject();
        }
        catch (JsonException)
        {
            return new JsonObject();
        }
    }

    private static void WriteCredentials(JsonObject all)
    {
        string path = CredentialsPath;
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        // made empty and private first, so the token is never in a file others can read
        if (!File.Exists(path)) File.WriteAllText(path, "");
        if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite);
        File.WriteAllText(path, all.ToJsonString(new JsonSerializerOptions { WriteIndented = true }) + "\n");
    }

    public (string Token, string Login)? Session()
    {
        if (ReadCredentials()[Url] is not JsonObject entry) return null;
        return entry["token"]?.GetValue<string>() is { Length: > 0 } token ? (token, entry["login"]?.GetValue<string>() ?? "?") : null;
    }

    private void Save(string? token, string? login)
    {
        JsonObject all = ReadCredentials();
        if (token == null) all.Remove(Url);
        else all[Url] = new JsonObject { ["token"] = token, ["login"] = login };
        WriteCredentials(all);
    }

    // --- requests

    private (HttpStatusCode Status, JsonObject Body) Send(HttpMethod method, string path, HttpContent? content = null, string? token = null)
    {
        using var request = new HttpRequestMessage(method, Url + path) { Content = content };
        if (token != null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        try
        {
            using HttpResponseMessage response = _http.Send(request);
            using var reader = new StreamReader(response.Content.ReadAsStream());
            string text = reader.ReadToEnd();
            JsonObject body;
            try
            {
                body = JsonNode.Parse(text) as JsonObject ?? new JsonObject();
            }
            catch (JsonException)
            {
                body = new JsonObject { ["error"] = $"the registry answered {(int)response.StatusCode} with something that isn't JSON" };
            }
            return (response.StatusCode, body);
        }
        catch (Exception e) when (e is HttpRequestException or OperationCanceledException or IOException)
        {
            throw new Problem($"couldn't reach {Url}: {e.Message}");
        }
    }

    private static string Error(JsonObject body) => body["error"]?.GetValue<string>() ?? "the registry refused";

    private static FormUrlEncodedContent Form(params (string Key, string Value)[] fields)
    {
        var list = new List<KeyValuePair<string, string>>();
        foreach ((string key, string value) in fields) list.Add(new(key, value));
        return new FormUrlEncodedContent(list);
    }

    /// <summary>Signs in through GitHub's device flow; returns the GitHub login.</summary>
    public string Login()
    {
        (HttpStatusCode status, JsonObject start) = Send(HttpMethod.Post, "/api/login/start");
        if (status != HttpStatusCode.OK) throw new Problem(Error(start));
        string device = start["device_code"]!.GetValue<string>();
        int interval = Math.Clamp(start["interval"]?.GetValue<int>() ?? 5, 1, 60);
        DateTime until = DateTime.UtcNow.AddSeconds(Math.Clamp(start["expires_in"]?.GetValue<int>() ?? 900, 30, 1800));

        Console.WriteLine($"open  {start["verification_uri"]!.GetValue<string>()}");
        Console.WriteLine($"enter {start["user_code"]!.GetValue<string>()}");
        Console.WriteLine("waiting for GitHub…");
        while (DateTime.UtcNow < until)
        {
            Thread.Sleep(TimeSpan.FromSeconds(interval));
            (status, JsonObject body) = Send(HttpMethod.Post, "/api/login/finish", Form(("device_code", device)));
            if (status == HttpStatusCode.Accepted)
            {
                if (body["interval"]?.GetValue<int>() is int slower) interval = Math.Clamp(slower, interval, 60);
                continue;
            }
            if (status != HttpStatusCode.OK) throw new Problem(Error(body));
            string login = body["login"]!.GetValue<string>();
            Save(body["token"]!.GetValue<string>(), login);
            return login;
        }
        throw new Problem("that code ran out - run umitoo login again");
    }

    public void Logout()
    {
        if (Session() is not { } session) return;
        try
        {
            Send(HttpMethod.Post, "/api/logout", token: session.Token);
        }
        catch (Problem)
        {
            // the registry can't be reached: forget the session here all the same
        }
        Save(null, null);
    }

    /// <summary>The signed-in login as the registry sees it, or null when the session is gone.</summary>
    public string? WhoAmI()
    {
        if (Session() is not { } session) return null;
        (HttpStatusCode status, JsonObject body) = Send(HttpMethod.Get, "/api/whoami", token: session.Token);
        return status == HttpStatusCode.OK ? body["login"]?.GetValue<string>() : null;
    }

    /// <summary>Sends a package. Returns the registry's answer, or throws Problem with every reason it gave.</summary>
    public (bool New, string State, string Link) Publish(string archivePath, string commit)
    {
        if (Session() is not { } session) throw new Problem("not signed in: run umitoo login");
        var content = new ByteArrayContent(File.ReadAllBytes(archivePath));
        content.Headers.ContentType = new MediaTypeHeaderValue("application/zip");
        (HttpStatusCode status, JsonObject body) = Send(HttpMethod.Post, "/api/releases?commit=" + Uri.EscapeDataString(commit), content, session.Token);
        if (status == HttpStatusCode.Unauthorized) throw new Problem("the session ran out: run umitoo login");
        if (status is not (HttpStatusCode.OK or HttpStatusCode.Created))
        {
            string message = Error(body);
            if (body["problems"] is JsonArray problems)
                foreach (JsonNode? p in problems) message += "\n  - " + p?.GetValue<string>();
            throw new Problem(message);
        }
        return (status == HttpStatusCode.Created, body["state"]?.GetValue<string>() ?? "queued", body["url"]?.GetValue<string>() ?? "");
    }
}
