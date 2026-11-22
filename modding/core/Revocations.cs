// The registry's revocation list: what switches off a release that is already installed.
// Taking a release's link
// down only stops new downloads; this list is what reaches the copies people have. The
// registry writes and signs it (site/src/mods/revocations.js, GET /api/revocations); the
// host fetches it at start and the manager will with its update checks. One reader and
// one verifier, here, for all of them.
//
//   {
//     "schema": 1,
//     "issued": 1763700000,            unix seconds: a reader keeps the newest list it has seen
//     "revoked": [
//       { "what": "release", "id": "a.b", "version": "1.0.0", "reason": "…" },
//       { "what": "review",  "id": "a.c", "version": "2.1.0", "reason": "…" }
//     ],
//     "key": "<key id>",               which key signed it (Signing.cs): the registry's,
//     "signature": "<base64>"          the same keys a release is signed with
//   }
//
// what: "release"  every copy of that version is switched off, and the reason shown.
//       "review"   a copy whose release.json says "reviewed" counts as unreviewed: it
//                  was approved once and isn't now. It still loads, marked unreviewed.
// Nothing in release.json is needed for either: an entry names a mod's id and version.
//
// What is signed is a text made from the fields, as for a release (Release.cs), with a
// first line of its own so neither can pass for the other. UTF-8, "\n" line ends:
//
//     umitoo revocations 1
//     issued 1763700000
//     revoked release a.b 1.0.0 <reason, to the end of the line>
//     revoked review a.c 2.1.0 <reason>
//
// A reader keeps the list in a file and only ever replaces it with a newer one (Newer),
// so an old list served again can't bring a revoked release back. With no list, or with
// the registry out of reach, the last one kept is used: a host that has never been
// online knows of no revocations.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;

namespace Umitoo;

public sealed class RevocationsException(string message) : Exception(message);

/// <summary>One entry. ReviewOnly: it only takes the "reviewed" away (what: "review").</summary>
public sealed record Revocation(bool ReviewOnly, string Id, string Version, string Reason);

public sealed class Revocations
{
    public const string FileName = "revocations.json";
    public const int CurrentSchema = 1;
    /// <summary>The registry, unless UMITOO_REGISTRY names another.</summary>
    public const string DefaultRegistry = "https://mods.melvor.aevv.net";
    /// <summary>Where the registry serves the list, after its address.</summary>
    public const string Route = "/api/revocations";

    /// <summary>No list: nothing is revoked.</summary>
    public static Revocations None { get; } = new();

    public long Issued { get; private init; }
    public IReadOnlyList<Revocation> Entries { get; private init; } = Array.Empty<Revocation>();
    public string? KeyId { get; private set; }
    public byte[]? Signature { get; private set; }

    public DateTimeOffset IssuedAt => DateTimeOffset.FromUnixTimeSeconds(Issued);

    private static bool OneLine(string text) => text != "" && !text.Any(char.IsControl);

    /// <summary>An unsigned list. Throws RevocationsException on an entry that can't be signed.</summary>
    public static Revocations Make(long issued, IEnumerable<Revocation> entries)
    {
        List<Revocation> list = entries.ToList();
        if (issued < 1) throw new RevocationsException("issued must be a whole number of seconds");
        foreach (Revocation e in list)
        {
            if (!Manifest.IsId(e.Id) || !SemVer.IsStrict(e.Version)) throw new RevocationsException($"'{e.Id} {e.Version}' is not a mod's id and version");
            if (!OneLine(e.Reason)) throw new RevocationsException("a reason must be one line of text");
        }
        return new Revocations { Issued = issued, Entries = list };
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
        text.Append("umitoo revocations ").Append(CurrentSchema).Append('\n');
        text.Append("issued ").Append(Issued).Append('\n');
        foreach (Revocation e in Entries)
            text.Append("revoked ").Append(e.ReviewOnly ? "review" : "release").Append(' ').Append(e.Id).Append(' ').Append(e.Version).Append(' ').Append(e.Reason).Append('\n');
        return text.ToString();
    }

    public string ToJson()
    {
        using var stream = new MemoryStream();
        using (var json = new Utf8JsonWriter(stream, new JsonWriterOptions { Indented = true, Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }))
        {
            json.WriteStartObject();
            json.WriteNumber("schema", CurrentSchema);
            json.WriteNumber("issued", Issued);
            json.WriteStartArray("revoked");
            foreach (Revocation e in Entries)
            {
                json.WriteStartObject();
                json.WriteString("what", e.ReviewOnly ? "review" : "release");
                json.WriteString("id", e.Id);
                json.WriteString("version", e.Version);
                json.WriteString("reason", e.Reason);
                json.WriteEndObject();
            }
            json.WriteEndArray();
            if (KeyId != null) json.WriteString("key", KeyId);
            if (Signature != null) json.WriteString("signature", Convert.ToBase64String(Signature));
            json.WriteEndObject();
        }
        return Encoding.UTF8.GetString(stream.ToArray()) + "\n";
    }

    /// <summary>Strict JSON, every field checked, signed or not believed. Throws RevocationsException.</summary>
    public static Revocations Parse(string json)
    {
        JsonElement root;
        try
        {
            using JsonDocument doc = JsonDocument.Parse(json);
            root = doc.RootElement.Clone();
        }
        catch (JsonException e)
        {
            throw new RevocationsException("not JSON: " + e.Message);
        }
        if (root.ValueKind != JsonValueKind.Object) throw new RevocationsException("not a JSON object");

        static string Text(JsonElement of, string key) => of.TryGetProperty(key, out JsonElement v) && v.ValueKind == JsonValueKind.String
            ? v.GetString()!
            : throw new RevocationsException($"{key} is missing or not text");

        if (!root.TryGetProperty("schema", out JsonElement schemaField) || schemaField.ValueKind != JsonValueKind.Number
            || !schemaField.TryGetInt32(out int schema) || schema < 1)
            throw new RevocationsException("schema must be a whole number, 1 or more");
        if (schema > CurrentSchema) throw new RevocationsException($"schema {schema} is newer than this host understands ({CurrentSchema}): update the host");
        if (!root.TryGetProperty("issued", out JsonElement issuedField) || issuedField.ValueKind != JsonValueKind.Number || !issuedField.TryGetInt64(out long issued))
            throw new RevocationsException("issued must be a whole number of seconds");
        if (!root.TryGetProperty("revoked", out JsonElement revoked) || revoked.ValueKind != JsonValueKind.Array)
            throw new RevocationsException("revoked must be a list");

        var entries = new List<Revocation>();
        foreach (JsonElement e in revoked.EnumerateArray())
        {
            if (e.ValueKind != JsonValueKind.Object) throw new RevocationsException("an entry of revoked must be an object");
            string what = Text(e, "what");
            if (what is not ("release" or "review")) throw new RevocationsException($"'{what}' must be release or review");
            entries.Add(new Revocation(what == "review", Text(e, "id"), Text(e, "version"), Text(e, "reason")));
        }

        byte[] signature;
        try
        {
            signature = Convert.FromBase64String(Text(root, "signature"));
        }
        catch (FormatException)
        {
            throw new RevocationsException("signature must be base64");
        }
        Revocations list = Make(issued, entries);
        list.KeyId = Text(root, "key");
        list.Signature = signature;
        return list;
    }

    /// <summary>Why the list is not one of the trusted keys', or null when it is.</summary>
    public string? Problem(IEnumerable<PublicKey> trusted)
    {
        PublicKey? key = trusted.FirstOrDefault(k => k.Id == KeyId);
        if (key == null) return $"signed with a key this host doesn't trust ({KeyId})";
        return Signature != null && key.Verify(Encoding.UTF8.GetBytes(SignedText()), Signature) ? null : "the signature doesn't match: the file was changed after signing";
    }

    /// <summary>
    /// The entry that applies to a copy of a release, or null. reviewed: what the copy's
    /// release.json says. A whole-release entry comes before a review one.
    /// </summary>
    public Revocation? Find(string id, string version, bool reviewed)
    {
        Revocation? Of(bool reviewOnly) => Entries.FirstOrDefault(e => e.ReviewOnly == reviewOnly && e.Id == id && e.Version == version);
        return Of(false) ?? (reviewed ? Of(true) : null);
    }

    /// <summary>A list read from text and verified. Throws RevocationsException when it isn't one to believe.</summary>
    public static Revocations Verified(string json, IEnumerable<PublicKey> trusted)
    {
        Revocations list = Parse(json);
        return list.Problem(trusted) is { } problem ? throw new RevocationsException(problem) : list;
    }

    /// <summary>
    /// The list kept in a file, verified. None when there is no file, with `problem` set
    /// when there is one and it can't be believed. Never throws.
    /// </summary>
    public static Revocations Load(string path, IEnumerable<PublicKey> trusted, out string? problem)
    {
        problem = null;
        try
        {
            return File.Exists(path) ? Verified(File.ReadAllText(path), trusted) : None;
        }
        catch (Exception e) when (e is RevocationsException or IOException or UnauthorizedAccessException)
        {
            problem = e.Message;
            return None;
        }
    }

    /// <summary>
    /// A list just fetched: verified, and kept in the file when it is newer than
    /// `current`. Returns the one to use from now on. Throws RevocationsException when
    /// what was fetched can't be believed; an older or equal list is ignored quietly.
    /// </summary>
    public static Revocations Newer(string fetched, Revocations current, IEnumerable<PublicKey> trusted, string path)
    {
        Revocations list = Verified(fetched, trusted);
        if (list.Issued <= current.Issued) return current;
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        string temporary = path + ".new";
        File.WriteAllText(temporary, list.ToJson());
        File.Move(temporary, path, overwrite: true);
        return list;
    }
}
