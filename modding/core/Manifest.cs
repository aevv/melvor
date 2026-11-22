// A mod's mod.json. modding/docs/making-a-mod.md describes it for an author;
// this file is the reader and the rules. No Godot or game types: the host, and later
// the manager and the CLI, all read a manifest through here.
//
// Three kinds of mod directory:
//   schema 1   a mod.json with "schema": 1. Everything below is checked.
//   legacy     a mod.json without "schema": the other loader's format (nachtmarv's
//              melvor2-modloader: id and assembly required, four free-text fields).
//   loose      no mod.json: every dll in the directory, as the host did before
//              manifests. For work in progress; Loose() makes its manifest up.
//
// Schema 1 fields (only schema, id and version are required):
//   schema        1
//   id            owner.name: a-z, 0-9 and "-" on each side of one dot, 64 at most
//   version       three numbers, optional -prerelease
//   name, author, description, license, source     text
//   game          range of Steam buildids the mod is known to work on (Versions.cs)
//   host          range of host versions
//   dependencies  { "<id>": "<range>" }: loaded first, and must be present
//   conflicts     [ids]: this mod is refused when one of them is loaded
//   loadAfter     [ids]: loaded first when present
//   assembly      the mod's .NET assembly
//   entry         full name of the type holding ModLoad / ModInit / ModReady; without
//                 it, the public types called "Mod"
//   packs         [.pck files] mounted before ModInit
//   extensions    [.gdextension files] (native code) loaded before ModInit
//   data          [files] for data mods; read, not yet used
//   tags          [text], e.g. "cheat"
// Every file is a path inside the mod's directory: relative, "/" separated, no "..".
// Unknown fields are ignored, as the other loader ignores ours.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Umitoo;

public sealed class ManifestException(string message) : Exception(message);

public enum ModKind { Schema1, Legacy, Loose }

public sealed class Manifest
{
    public const string FileName = "mod.json";
    public const int CurrentSchema = 1;

    private static readonly Regex s_id = new(@"^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$");

    /// <summary>Whether text is a schema 1 mod id: owner.name in a-z, 0-9 and '-'.</summary>
    public static bool IsId(string id) => id.Length <= 64 && s_id.IsMatch(id);

    public ModKind Kind { get; private init; }
    public string Directory { get; private init; } = "";
    public string Id { get; private init; } = "";
    public string? Name { get; private init; }
    /// <summary>As written. Free text in a legacy mod, possibly missing.</summary>
    public string? VersionText { get; private init; }
    /// <summary>Null when a legacy mod's version isn't a version.</summary>
    public SemVer? Version { get; private init; }
    public string? Author { get; private init; }
    public string? Description { get; private init; }
    public string? License { get; private init; }
    public string? Source { get; private init; }
    public VersionRange? Game { get; private init; }
    public VersionRange? Host { get; private init; }
    public IReadOnlyDictionary<string, VersionRange> Dependencies { get; private init; } = new Dictionary<string, VersionRange>();
    public IReadOnlyList<string> Conflicts { get; private init; } = Array.Empty<string>();
    public IReadOnlyList<string> LoadAfter { get; private init; } = Array.Empty<string>();
    public string? Assembly { get; private init; }
    public string? Entry { get; private init; }
    public IReadOnlyList<string> Packs { get; private init; } = Array.Empty<string>();
    public IReadOnlyList<string> Extensions { get; private init; } = Array.Empty<string>();
    public IReadOnlyList<string> Data { get; private init; } = Array.Empty<string>();
    public IReadOnlyList<string> Tags { get; private init; } = Array.Empty<string>();

    public string DisplayName => string.IsNullOrWhiteSpace(Name) ? Id : Name!;
    public string DisplayVersion => Version?.ToString() ?? VersionText ?? "?";

    /// <summary>The manifest of a mod directory, whichever kind it is.</summary>
    public static Manifest ReadDirectory(string directory)
    {
        string path = Path.Combine(directory, FileName);
        return File.Exists(path) ? Parse(File.ReadAllText(path), directory) : Loose(directory);
    }

    /// <summary>A directory with no mod.json: its id is "local." and the folder's name.</summary>
    public static Manifest Loose(string directory)
    {
        string folder = Path.GetFileName(Path.TrimEndingDirectorySeparator(directory));
        string name = Regex.Replace(folder.ToLowerInvariant(), "[^a-z0-9-]", "-").Trim('-');
        return new Manifest { Kind = ModKind.Loose, Directory = directory, Id = "local." + (name == "" ? "mod" : name), Name = folder };
    }

    /// <summary>Throws ManifestException naming everything that is wrong.</summary>
    public static Manifest Parse(string json, string directory)
    {
        JsonElement root;
        try
        {
            // lenient on purpose: the other loader's files may have comments and
            // trailing commas. Publishing checks strict JSON, not the loader.
            using JsonDocument doc = JsonDocument.Parse(json, new JsonDocumentOptions
            {
                CommentHandling = JsonCommentHandling.Skip,
                AllowTrailingCommas = true,
            });
            root = doc.RootElement.Clone();
        }
        catch (JsonException e)
        {
            throw new ManifestException("not JSON: " + e.Message);
        }
        if (root.ValueKind != JsonValueKind.Object) throw new ManifestException("not a JSON object");

        // field names in any case, as the other loader reads them
        var fields = new Dictionary<string, JsonElement>(StringComparer.OrdinalIgnoreCase);
        foreach (JsonProperty p in root.EnumerateObject()) fields[p.Name] = p.Value;
        var problems = new List<string>();

        string? Text(string key)
        {
            if (!fields.TryGetValue(key, out JsonElement v) || v.ValueKind == JsonValueKind.Null) return null;
            if (v.ValueKind == JsonValueKind.String) return v.GetString();
            problems.Add($"{key} must be text");
            return null;
        }
        List<string> Texts(string key)
        {
            var list = new List<string>();
            if (!fields.TryGetValue(key, out JsonElement v) || v.ValueKind == JsonValueKind.Null) return list;
            if (v.ValueKind != JsonValueKind.Array || v.EnumerateArray().Any(e => e.ValueKind != JsonValueKind.String))
            {
                problems.Add($"{key} must be a list of text");
                return list;
            }
            list.AddRange(v.EnumerateArray().Select(e => e.GetString()!));
            return list;
        }
        VersionRange? Range(string key, string? text)
        {
            if (text == null) return null;
            if (VersionRange.TryParse(text, out VersionRange range)) return range;
            problems.Add($"{key}: '{text}' is not a version range");
            return null;
        }
        string? FilePath(string key, string? path)
        {
            if (path == null) return null;
            if (path == "" || path.Contains('\\') || Path.IsPathRooted(path) || path.Split('/').Any(part => part is "" or "." or ".."))
            {
                problems.Add($"{key}: '{path}' must be a path inside the mod's directory");
                return null;
            }
            if (!File.Exists(Path.Combine(directory, path))) problems.Add($"{key}: {path} is missing");
            return path;
        }
        List<string> FilePaths(string key) => Texts(key).Select(p => FilePath(key, p)).OfType<string>().ToList();

        if (!fields.TryGetValue("schema", out JsonElement schemaField))
        {
            // the other loader's format
            string? legacyId = Text("id");
            string? legacyAssembly = Text("assembly");
            if (string.IsNullOrWhiteSpace(legacyId)) problems.Add("id is required");
            if (string.IsNullOrWhiteSpace(legacyAssembly)) problems.Add("assembly is required");
            // theirs takes any relative path; ours has to stay inside the directory
            legacyAssembly = FilePath("assembly", legacyAssembly?.Replace('\\', '/'));
            string? legacyVersion = Text("version");
            var legacy = new Manifest
            {
                Kind = ModKind.Legacy, Directory = directory, Id = legacyId ?? "", Name = Text("name"),
                VersionText = legacyVersion, Version = SemVer.TryParse(legacyVersion, out SemVer lv) ? lv : null,
                Author = Text("author"), Description = Text("description"), Assembly = legacyAssembly,
            };
            Throw(problems);
            return legacy;
        }

        if (schemaField.ValueKind != JsonValueKind.Number || !schemaField.TryGetInt32(out int schema) || schema < 1)
            throw new ManifestException("schema must be a whole number, 1 or more");
        if (schema > CurrentSchema)
            throw new ManifestException($"schema {schema} is newer than this host understands ({CurrentSchema}): update the host");

        string? id = Text("id");
        if (id == null) problems.Add("id is required");
        else if (!IsId(id)) problems.Add($"id '{id}' must be owner.name in a-z, 0-9 and '-'");

        string? version = Text("version");
        if (version == null) problems.Add("version is required");
        else if (!SemVer.IsStrict(version)) problems.Add($"version '{version}' must be three numbers, like 1.0.0");

        var dependencies = new Dictionary<string, VersionRange>();
        if (fields.TryGetValue("dependencies", out JsonElement deps) && deps.ValueKind != JsonValueKind.Null)
        {
            if (deps.ValueKind != JsonValueKind.Object) problems.Add("dependencies must be an object of id: range");
            else
            {
                foreach (JsonProperty p in deps.EnumerateObject())
                {
                    VersionRange? range = p.Value.ValueKind == JsonValueKind.String
                        ? Range("dependencies." + p.Name, p.Value.GetString())
                        : null;
                    if (p.Value.ValueKind != JsonValueKind.String) problems.Add($"dependencies.{p.Name} must be a version range");
                    if (range != null) dependencies[p.Name] = range;
                }
            }
        }

        string? entry = Text("entry");
        string? assembly = FilePath("assembly", Text("assembly"));
        if (entry != null && assembly == null) problems.Add("entry needs an assembly");

        var manifest = new Manifest
        {
            Kind = ModKind.Schema1, Directory = directory, Id = id ?? "", Name = Text("name"),
            VersionText = version, Version = SemVer.TryParse(version, out SemVer v) ? v : null,
            Author = Text("author"), Description = Text("description"), License = Text("license"), Source = Text("source"),
            Game = Range("game", Text("game")), Host = Range("host", Text("host")),
            Dependencies = dependencies, Conflicts = Texts("conflicts"), LoadAfter = Texts("loadAfter"),
            Assembly = assembly, Entry = entry,
            Packs = FilePaths("packs"), Extensions = FilePaths("extensions"), Data = FilePaths("data"), Tags = Texts("tags"),
        };
        if (id != null && manifest.Dependencies.ContainsKey(id)) problems.Add("a mod can't depend on itself");
        Throw(problems);
        return manifest;
    }

    private static void Throw(List<string> problems)
    {
        if (problems.Count > 0) throw new ManifestException(string.Join("; ", problems));
    }
}
