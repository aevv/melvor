// A mod's release.json: what says a mod directory is exactly what was published.
// The author writes
// mod.json; the registry writes this file beside it when a release is published
// (until there is a registry, `umitoo sign` stands in for it). One reader and one
// verifier, here, for the host, the CLI and later the manager.
//
//   {
//     "schema": 1,
//     "id": "aevv.speed",              the mod.json's id and version: a release.json
//     "version": "1.2.0",              copied into another mod is refused
//     "review": "reviewed",            or "unreviewed" (docs: "Unreviewed releases")
//     "manifest": "<sha-256>",         of mod.json, in hex
//     "files": { "mod.json": "<sha-256>", "Speed.dll": "<sha-256>" },
//     "key": "<key id>",               which key signed it (Signing.cs)
//     "signature": "<base64>"          ECDSA P-256 with SHA-256, over SignedText()
//   }
//
// `files` is every file in the mod's directory, sub-directories included, except
// release.json itself: paths relative to it, "/" separated. A file that is changed,
// missing, or there without being listed fails the check (an extra dll would be found
// by the mod's load context like any other).
//
// What is signed is not the JSON but a text made from its fields (SignedText), so how
// the file is spaced or ordered doesn't matter and a registry written in another
// language signs the same bytes. UTF-8, "\n" line ends, the last line included:
//
//     umitoo release 1
//     id aevv.speed
//     version 1.2.0
//     review reviewed
//     manifest <sha-256>
//     file <sha-256> Speed.dll        one line per file, by path in ordinal (byte) order
//     file <sha-256> mod.json
//
// A release that passes can still have been revoked since it was installed: Check takes
// the registry's revocation list (Revocations.cs), which names releases by id and
// version, so nothing in this file is needed for it.
//
// Not here yet: an author's own signature beside the registry's.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Umitoo;

public sealed class ReleaseException(string message) : Exception(message);

public enum ReleaseState
{
    /// <summary>No release.json: work in progress, or a legacy or loose mod.</summary>
    None,
    /// <summary>Signed by a trusted key, every file as published, reviewed.</summary>
    Reviewed,
    /// <summary>The same, for a release nobody has reviewed.</summary>
    Unreviewed,
    /// <summary>There is a release.json and the directory doesn't pass it.</summary>
    Bad,
    /// <summary>A release as published, which the registry has since taken down.</summary>
    Revoked,
}

/// <summary>
/// What Release.Check found. Problem is set when State is Bad, and is the registry's
/// reason when it is Revoked. Note is set on a release that says "reviewed" and counts as
/// Unreviewed because the registry took its review back.
/// </summary>
public sealed record ReleaseCheck(ReleaseState State, string? Problem = null, string? KeyId = null, string? Note = null)
{
    public bool Verified => State is ReleaseState.Reviewed or ReleaseState.Unreviewed;

    /// <summary>Why a mod with this result may not load, or null when it may.</summary>
    public string? Refusal(bool developerMode) => developerMode ? null : State switch
    {
        ReleaseState.None => $"no {Release.FileName}: only a published release loads (work in progress needs developer mode)",
        ReleaseState.Bad => $"{Release.FileName}: {Problem}",
        ReleaseState.Revoked => $"revoked by the registry: {Problem}",
        _ => null,
    };

    /// <summary>A few words for the log and the game's screens.</summary>
    public string Label => State switch
    {
        ReleaseState.Reviewed => "reviewed release",
        ReleaseState.Unreviewed => "unreviewed release",
        ReleaseState.Bad => "release check failed",
        ReleaseState.Revoked => "revoked release",
        _ => "not a release",
    };
}

public sealed class Release
{
    public const string FileName = "release.json";
    public const int CurrentSchema = 1;
    private const int MaxListed = 5;

    private static readonly Regex s_hash = new("^[0-9a-f]{64}$");

    public string Id { get; private init; } = "";
    public string Version { get; private init; } = "";
    public bool Reviewed { get; private init; }
    public string ManifestHash { get; private init; } = "";
    /// <summary>Path to SHA-256 in hex, in ordinal order of the paths.</summary>
    public IReadOnlyDictionary<string, string> Files { get; private init; } = new SortedDictionary<string, string>(StringComparer.Ordinal);
    public string? KeyId { get; private set; }
    public byte[]? Signature { get; private set; }

    public static string Hash(byte[] bytes) => Convert.ToHexStringLower(SHA256.HashData(bytes));

    private static string HashFile(string path)
    {
        using FileStream stream = File.OpenRead(path);
        return Convert.ToHexStringLower(SHA256.HashData(stream));
    }

    /// <summary>A path a release may list: relative, "/" separated, nothing that leaves the directory or breaks a line.</summary>
    public static bool IsPath(string path) =>
        path != "" && !path.Contains('\\') && !Path.IsPathRooted(path) && !path.Any(char.IsControl)
        && path.Split('/').All(part => part is not ("" or "." or ".."));

    /// <summary>Every file under a mod directory except release.json, as release paths, in ordinal order.</summary>
    public static List<string> FilesIn(string directory) =>
        Directory.EnumerateFiles(directory, "*", SearchOption.AllDirectories)
            .Select(f => Path.GetRelativePath(directory, f).Replace(Path.DirectorySeparatorChar, '/'))
            .Where(p => p != FileName)
            .OrderBy(p => p, StringComparer.Ordinal).ToList();

    /// <summary>The unsigned release of a mod directory as it is now. Throws ReleaseException.</summary>
    public static Release Make(Manifest manifest, bool reviewed)
    {
        if (manifest.Kind != ModKind.Schema1) throw new ReleaseException("a release needs a mod.json with \"schema\": 1");
        var files = new SortedDictionary<string, string>(StringComparer.Ordinal);
        foreach (string path in FilesIn(manifest.Directory))
        {
            if (!IsPath(path)) throw new ReleaseException($"a file's name can't be in a release: {path}");
            files[path] = HashFile(Path.Combine(manifest.Directory, path));
        }
        return new Release { Id = manifest.Id, Version = manifest.VersionText!, Reviewed = reviewed, ManifestHash = files[Manifest.FileName], Files = files };
    }

    public void Sign(SigningKey key)
    {
        Signature = key.Sign(Encoding.UTF8.GetBytes(SignedText()));
        KeyId = key.Public.Id;
    }

    /// <summary>The text a signature is over. The header of this file describes it.</summary>
    public string SignedText()
    {
        var text = new StringBuilder();
        text.Append("umitoo release ").Append(CurrentSchema).Append('\n');
        text.Append("id ").Append(Id).Append('\n');
        text.Append("version ").Append(Version).Append('\n');
        text.Append("review ").Append(Reviewed ? "reviewed" : "unreviewed").Append('\n');
        text.Append("manifest ").Append(ManifestHash).Append('\n');
        foreach ((string path, string hash) in Files) text.Append("file ").Append(hash).Append(' ').Append(path).Append('\n');
        return text.ToString();
    }

    public string ToJson()
    {
        using var stream = new MemoryStream();
        using (var json = new Utf8JsonWriter(stream, new JsonWriterOptions { Indented = true, Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }))
        {
            json.WriteStartObject();
            json.WriteNumber("schema", CurrentSchema);
            json.WriteString("id", Id);
            json.WriteString("version", Version);
            json.WriteString("review", Reviewed ? "reviewed" : "unreviewed");
            json.WriteString("manifest", ManifestHash);
            json.WriteStartObject("files");
            foreach ((string path, string hash) in Files) json.WriteString(path, hash);
            json.WriteEndObject();
            if (KeyId != null) json.WriteString("key", KeyId);
            if (Signature != null) json.WriteString("signature", Convert.ToBase64String(Signature));
            json.WriteEndObject();
        }
        return Encoding.UTF8.GetString(stream.ToArray()) + "\n";
    }

    /// <summary>Strict JSON, every field checked. Throws ReleaseException.</summary>
    public static Release Parse(string json)
    {
        JsonElement root;
        try
        {
            using JsonDocument doc = JsonDocument.Parse(json);
            root = doc.RootElement.Clone();
        }
        catch (JsonException e)
        {
            throw new ReleaseException("not JSON: " + e.Message);
        }
        if (root.ValueKind != JsonValueKind.Object) throw new ReleaseException("not a JSON object");

        string Text(string key) => root.TryGetProperty(key, out JsonElement v) && v.ValueKind == JsonValueKind.String
            ? v.GetString()!
            : throw new ReleaseException($"{key} is missing or not text");

        if (!root.TryGetProperty("schema", out JsonElement schemaField) || schemaField.ValueKind != JsonValueKind.Number
            || !schemaField.TryGetInt32(out int schema) || schema < 1)
            throw new ReleaseException("schema must be a whole number, 1 or more");
        if (schema > CurrentSchema) throw new ReleaseException($"schema {schema} is newer than this host understands ({CurrentSchema}): update the host");

        string review = Text("review");
        if (review is not ("reviewed" or "unreviewed")) throw new ReleaseException($"review '{review}' must be reviewed or unreviewed");
        string manifestHash = Text("manifest");
        if (!s_hash.IsMatch(manifestHash)) throw new ReleaseException("manifest must be a SHA-256 in lower-case hex");

        if (!root.TryGetProperty("files", out JsonElement filesField) || filesField.ValueKind != JsonValueKind.Object)
            throw new ReleaseException("files must be an object of path: hash");
        var files = new SortedDictionary<string, string>(StringComparer.Ordinal);
        foreach (JsonProperty file in filesField.EnumerateObject())
        {
            if (!IsPath(file.Name) || file.Name == FileName) throw new ReleaseException($"files: '{file.Name}' must be a path inside the mod's directory");
            if (file.Value.ValueKind != JsonValueKind.String || !s_hash.IsMatch(file.Value.GetString()!))
                throw new ReleaseException($"files: {file.Name} must have a SHA-256 in lower-case hex");
            if (!files.TryAdd(file.Name, file.Value.GetString()!)) throw new ReleaseException($"files: {file.Name} is listed twice");
        }

        byte[] signature;
        try
        {
            signature = Convert.FromBase64String(Text("signature"));
        }
        catch (FormatException)
        {
            throw new ReleaseException("signature must be base64");
        }
        return new Release
        {
            Id = Text("id"), Version = Text("version"), Reviewed = review == "reviewed", ManifestHash = manifestHash, Files = files,
            KeyId = Text("key"), Signature = signature,
        };
    }

    /// <summary>
    /// Whether a mod's directory is a release signed by one of the trusted keys, with
    /// every file as it was signed. Never throws: anything wrong is a Bad result.
    /// revoked: the registry's revocation list, already verified. A release on it that
    /// otherwise passes is Revoked, or Unreviewed when only its review was taken back.
    /// </summary>
    public static ReleaseCheck Check(Manifest manifest, IEnumerable<PublicKey> trusted, Revocations? revoked = null)
    {
        string path = Path.Combine(manifest.Directory, FileName);
        if (!File.Exists(path)) return new ReleaseCheck(ReleaseState.None);
        try
        {
            Release release = Parse(File.ReadAllText(path));
            ReleaseCheck Bad(string problem) => new(ReleaseState.Bad, problem, release.KeyId);

            if (manifest.Kind != ModKind.Schema1) return Bad("a release needs a mod.json with \"schema\": 1");
            if (release.Id != manifest.Id || release.Version != manifest.VersionText)
                return Bad($"is for {release.Id} {release.Version}, and this is {manifest.Id} {manifest.VersionText}");

            // the signature first: nothing else in the file is believed before it holds
            PublicKey? key = trusted.FirstOrDefault(k => k.Id == release.KeyId);
            if (key == null) return Bad($"signed with a key this host doesn't trust ({release.KeyId})");
            if (!key.Verify(Encoding.UTF8.GetBytes(release.SignedText()), release.Signature!))
                return Bad("the signature doesn't match: the file was changed after signing");

            var changed = new List<string>();
            var missing = new List<string>();
            foreach ((string file, string hash) in release.Files)
            {
                string full = Path.Combine(manifest.Directory, file);
                if (!File.Exists(full)) missing.Add(file);
                else if (HashFile(full) != hash) changed.Add(file);
            }
            List<string> extra = FilesIn(manifest.Directory).Where(f => !release.Files.ContainsKey(f)).ToList();
            var problems = new List<string>();
            void List(string what, List<string> files)
            {
                if (files.Count == 0) return;
                problems.Add($"{what}: {string.Join(", ", files.Take(MaxListed))}" + (files.Count > MaxListed ? $" and {files.Count - MaxListed} more" : ""));
            }
            List("changed", changed);
            List("missing", missing);
            List("not in the release", extra);
            if (!release.Files.TryGetValue(Manifest.FileName, out string? manifestHash)) problems.Add($"{Manifest.FileName} is not listed");
            else if (manifestHash != release.ManifestHash) problems.Add($"manifest is not {Manifest.FileName}'s hash");
            if (problems.Count > 0) return Bad(string.Join("; ", problems));

            Revocation? entry = revoked?.Find(release.Id, release.Version, release.Reviewed);
            if (entry is { ReviewOnly: false }) return new ReleaseCheck(ReleaseState.Revoked, entry.Reason, release.KeyId);
            if (entry != null) return new ReleaseCheck(ReleaseState.Unreviewed, null, release.KeyId, entry.Reason);
            return new ReleaseCheck(release.Reviewed ? ReleaseState.Reviewed : ReleaseState.Unreviewed, null, release.KeyId);
        }
        catch (Exception e) when (e is ReleaseException or IOException or UnauthorizedAccessException)
        {
            return new ReleaseCheck(ReleaseState.Bad, e.Message);
        }
    }
}
