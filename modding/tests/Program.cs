// Checks the core library: versions and ranges, mod.json reading, the load plan, the
// game's install, settings, signing keys, release.json, the archive and unpacking
// one, the manager's store, the saves backup, the launch, the registry's client,
// a host fetched from the registry, the manager replacing itself, the uninstall and
// the new mod's project.
// No game files needed:  mise exec -- dotnet run --project modding/tests
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using Umitoo;

int failed = 0, passed = 0;
void Check(bool ok, string what)
{
    if (ok) { passed++; return; }
    failed++;
    Console.WriteLine("FAIL: " + what);
}

// --- versions and ranges
bool In(string range, string version) => VersionRange.TryParse(range, out VersionRange r) && r.Holds(SemVer.Parse(version));
Check(SemVer.Parse("1.2").CompareTo(SemVer.Parse("1.2.0")) == 0, "1.2 is 1.2.0");
Check(SemVer.Parse("1.0.0-beta").CompareTo(SemVer.Parse("1.0.0")) < 0, "a prerelease is below its release");
Check(SemVer.Parse("26724394").CompareTo(SemVer.Parse("26316041")) > 0, "buildids compare as numbers");
Check(!SemVer.TryParse("1.x", out _) && !SemVer.TryParse("", out _) && !SemVer.TryParse("v1", out _), "bad versions are refused");
Check(SemVer.IsStrict("1.0.0") && !SemVer.IsStrict("1.0") && SemVer.IsStrict("1.0.0-rc.1"), "strict versions have three parts");
Check(In("26724394", "26724394") && !In("26724394", "26724395"), "a bare version is exact");
Check(In(">=26316041 <=26724394", "26724394") && !In(">=26316041 <26724394", "26724394"), "comparators all have to hold");
Check(In("^1.2", "1.9.9") && !In("^1.2", "2.0.0") && !In("^1.2", "1.1.9"), "^1.2");
Check(In("^0.3", "0.3.7") && !In("^0.3", "0.4.0"), "^0.3 stops at 0.4");
Check(In("~1.2", "1.2.9") && !In("~1.2", "1.3.0"), "~1.2");
Check(In("*", "0.0.1") && In(">=0.1", "0.1.0"), "* and >=");
Check(!VersionRange.TryParse("", out _) && !VersionRange.TryParse(">=abc", out _), "bad ranges are refused");

// --- manifests
string root = Path.Combine(Path.GetTempPath(), "umitoo-tests-" + Guid.NewGuid().ToString("N"));
string Dir(string name, params string[] files)
{
    string dir = Path.Combine(root, name);
    Directory.CreateDirectory(dir);
    foreach (string f in files)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(Path.Combine(dir, f))!);
        File.WriteAllText(Path.Combine(dir, f), "");
    }
    return dir;
}
string? Problem(string json, string dir)
{
    try { Manifest.Parse(json, dir); return null; }
    catch (ManifestException e) { return e.Message; }
}
try
{
    string full = Dir("full", "Speed.dll", "speed.pck", "x.gdextension", "data/items.json");
    Manifest m = Manifest.Parse("""
        {
          "schema": 1, "id": "aevv.speed", "name": "Game Speed", "version": "1.2.0", "author": "aevv",
          "description": "d", "license": "MIT", "source": "https://example.org/x",
          "game": ">=26724394", "host": ">=0.1",
          "dependencies": { "aevv.settings": "^1.0" }, "conflicts": ["a.b"], "loadAfter": ["c.d"],
          "assembly": "Speed.dll", "entry": "Speed.Mod", "packs": ["speed.pck"],
          "extensions": ["x.gdextension"], "data": ["data/items.json"], "tags": ["cheat"],
          "somethingNew": { "ignored": true }
        }
        """, full);
    Check(m.Kind == ModKind.Schema1 && m.Id == "aevv.speed" && m.Version == new SemVer(1, 2, 0), "schema 1: id and version");
    Check(m.Game!.Holds(SemVer.Parse("26724394")) && m.Dependencies["aevv.settings"].Holds(SemVer.Parse("1.4.0")), "schema 1: ranges");
    Check(m.Assembly == "Speed.dll" && m.Entry == "Speed.Mod" && m.Packs.Single() == "speed.pck"
        && m.Extensions.Single() == "x.gdextension" && m.Data.Single() == "data/items.json" && m.Tags.Single() == "cheat", "schema 1: files and tags");
    Check(m.Conflicts.Single() == "a.b" && m.LoadAfter.Single() == "c.d" && m.DisplayName == "Game Speed", "schema 1: lists and name");

    Manifest small = Manifest.Parse("""{ "schema": 1, "id": "a.b", "version": "0.1.0" }""", Dir("small"));
    Check(small.Assembly == null && small.Game == null && small.DisplayName == "a.b", "schema 1: only three fields are required");

    string e1 = Problem("""{ "schema": 1 }""", full) ?? "";
    Check(e1.Contains("id is required") && e1.Contains("version is required"), "every problem is listed: " + e1);
    Check(Problem("""{ "schema": 2, "id": "a.b", "version": "1.0.0" }""", full)?.Contains("newer") == true, "a newer schema is refused");
    Check(Problem("""{ "schema": "1", "id": "a.b", "version": "1.0.0" }""", full) != null, "schema must be a number");
    foreach (string bad in new[] { "Speed", "a.B", "a.b.c", ".b", "a.", "a b.c", "a/b.c", new string('a', 64) + ".b" })
        Check(Problem($$"""{ "schema": 1, "id": "{{bad}}", "version": "1.0.0" }""", full) != null, "bad id refused: " + bad);
    Check(Problem("""{ "schema": 1, "id": "a.b", "version": "1.0" }""", full) != null, "version must have three parts");
    foreach (string bad in new[] { "../x.dll", "/etc/x.dll", "a/../../x.dll", "a\\\\x.dll", "", "./Speed.dll" })
        Check(Problem($$"""{ "schema": 1, "id": "a.b", "version": "1.0.0", "assembly": "{{bad}}" }""", full)?.Contains("inside the mod") == true, "path refused: " + bad);
    Check(Problem("""{ "schema": 1, "id": "a.b", "version": "1.0.0", "assembly": "Gone.dll" }""", full)?.Contains("missing") == true, "a missing file is refused");
    Check(Problem("""{ "schema": 1, "id": "a.b", "version": "1.0.0", "entry": "X.Mod" }""", full)?.Contains("entry needs") == true, "entry without assembly");
    Check(Problem("""{ "schema": 1, "id": "a.b", "version": "1.0.0", "game": "soon" }""", full) != null, "bad game range");
    Check(Problem("""{ "schema": 1, "id": "a.b", "version": "1.0.0", "dependencies": { "a.b": "*" } }""", full) != null, "depending on itself");
    Check(Problem("""{ "schema": 1, "id": "a.b", "version": "1.0.0", "packs": "x.pck" }""", full) != null, "packs must be a list");
    Check(Problem("not json", full)?.StartsWith("not JSON") == true && Problem("[]", full) != null, "not JSON, not an object");

    // the other loader's format, with what its reader allows
    string legacyDir = Dir("legacy", "MultitaskingMod.dll");
    Manifest legacy = Manifest.Parse("""
        {
          // a comment
          "Id": "Multitasking", "name": "Multitasking", "version": "1.0", "author": "you",
          "description": "Train all skills at once.", "assembly": "MultitaskingMod.dll",
        }
        """, legacyDir);
    Check(legacy.Kind == ModKind.Legacy && legacy.Id == "Multitasking" && legacy.Assembly == "MultitaskingMod.dll", "legacy: read");
    Check(legacy.Version == new SemVer(1, 0, 0) && legacy.DisplayVersion == "1.0.0", "legacy: a version that parses is kept");
    Check(Manifest.Parse("""{ "id": "X", "assembly": "MultitaskingMod.dll", "version": "final" }""", legacyDir).Version == null, "legacy: free text version");
    Check(Problem("""{ "id": "X" }""", legacyDir)?.Contains("assembly is required") == true, "legacy: assembly required");
    Check(Problem("""{ "id": "X", "assembly": "..\\x.dll" }""", legacyDir) != null, "legacy: path must stay inside");

    Manifest loose = Manifest.ReadDirectory(Dir("My Mod_2", "A.dll"));
    Check(loose.Kind == ModKind.Loose && loose.Id == "local.my-mod-2", "loose: id from the folder: " + loose.Id);
    File.WriteAllText(Path.Combine(full, "mod.json"), """{ "schema": 1, "id": "a.b", "version": "1.0.0" }""");
    Check(Manifest.ReadDirectory(full).Kind == ModKind.Schema1, "ReadDirectory finds mod.json");

    // --- load plan
    int n = 0;
    Manifest Mod(string id, string version = "1.0.0", string extra = "") =>
        Manifest.Parse($$"""{ "schema": 1, "id": "{{id}}", "version": "{{version}}" {{extra}} }""", Dir("plan" + n++));
    string Ids(LoadPlan p) => string.Join(" ", p.Order.Select(x => x.Id));
    string Why(LoadPlan p, string id) => p.Refused.FirstOrDefault(r => r.Mod.Id == id).Reason ?? "";
    SemVer build = SemVer.Parse("26724394");

    LoadPlan plan = LoadPlan.Make(new[] { Mod("z.z"), Mod("a.a"), Mod("m.m") }, build);
    Check(Ids(plan) == "a.a m.m z.z", "no links: by id: " + Ids(plan));

    plan = LoadPlan.Make(new[]
    {
        Mod("a.a", extra: """, "dependencies": { "z.lib": "^1.0" } """), Mod("z.lib", "1.3.0"),
        Mod("b.b", extra: """, "loadAfter": ["c.c", "not.there"] """), Mod("c.c"),
    }, build);
    Check(Ids(plan) == "c.c b.b z.lib a.a", "dependencies and loadAfter come first: " + Ids(plan));

    plan = LoadPlan.Make(new[]
    {
        Mod("a.a", extra: """, "dependencies": { "b.b": "*" } """),
        Mod("b.b", extra: """, "dependencies": { "c.c": "^2.0" } """), Mod("c.c", "1.0.0"), Mod("d.d"),
    }, build);
    Check(Ids(plan) == "c.c d.d" && Why(plan, "b.b").Contains("found 1.0.0") && Why(plan, "a.a").Contains("not loading"),
        "a refused dependency refuses what needs it: " + Ids(plan));

    plan = LoadPlan.Make(new[] { Mod("a.a", extra: """, "game": "26316041" """), Mod("b.b", extra: """, "game": ">=26316041" """) }, build);
    Check(Ids(plan) == "b.b" && Why(plan, "a.a").Contains("26724394"), "game build: refused when out of range");
    plan = LoadPlan.Make(new[] { Mod("a.a", extra: """, "game": "26316041" """) }, build, ignoreGame: true);
    Check(Ids(plan) == "a.a" && plan.Warnings.Count == 1, "game build: the switch loads it with a warning");
    plan = LoadPlan.Make(new[] { Mod("a.a", extra: """, "game": "26316041" """) }, null);
    Check(Ids(plan) == "a.a" && plan.Warnings.Count == 1, "game build: unknown build loads with a warning");

    plan = LoadPlan.Make(new[] { Mod("a.a", extra: """, "host": ">=9.0" """), Mod("b.b", extra: """, "host": ">=0.1" """) }, build);
    Check(Ids(plan) == "b.b" && Why(plan, "a.a").Contains("host"), "host version");

    plan = LoadPlan.Make(new[] { Mod("a.a", extra: """, "conflicts": ["b.b"] """), Mod("b.b") }, build);
    Check(Ids(plan) == "b.b" && Why(plan, "a.a").Contains("conflicts with b.b"), "the mod naming a conflict is the one refused");

    plan = LoadPlan.Make(new[] { Mod("a.a"), Mod("a.a"), Mod("b.b") }, build);
    Check(Ids(plan) == "b.b" && plan.Refused.Count == 2, "an id used twice refuses both");

    plan = LoadPlan.Make(new[]
    {
        Mod("a.a", extra: """, "loadAfter": ["b.b"] """), Mod("b.b", extra: """, "loadAfter": ["a.a"] """), Mod("c.c"),
    }, build);
    Check(Ids(plan) == "c.c" && Why(plan, "a.a").Contains("circle"), "a circle is refused, the rest loads");

    plan = LoadPlan.Make(new[] { legacy, loose, Mod("a.a") }, build);
    Check(Ids(plan) == "Multitasking a.a local.my-mod-2", "legacy and loose mods take part: " + Ids(plan));

    // --- the game's build
    string library = Path.Combine(root, "steamapps");
    string game = Path.Combine(library, "common", "Melvor Idle 2");
    Directory.CreateDirectory(game);
    Check(GameBuild.Find(game) == null, "no Steam manifest: unknown build");
    File.WriteAllText(Path.Combine(library, "appmanifest_3218350.acf"), "\"AppState\"\n{\n\t\"appid\"\t\t\"3218350\"\n\t\"buildid\"\t\t\"26724394\"\n}\n");
    Check(GameBuild.Find(game) == build, "buildid read from the Steam manifest");

    // --- finding the game
    string steam = Path.Combine(root, "steam");
    string second = Path.Combine(root, "second library");
    Directory.CreateDirectory(Path.Combine(steam, "steamapps"));
    File.WriteAllText(Path.Combine(steam, "steamapps", "libraryfolders.vdf"),
        "\"libraryfolders\"\n{\n\t\"0\"\n\t{\n\t\t\"path\"\t\t\"" + steam + "\"\n\t}\n\t\"1\"\n\t{\n\t\t\"path\"\t\t\"" + second.Replace("\\", "\\\\") + "\"\n\t}\n}\n");
    Check(GameInstall.Libraries(steam).Distinct().SequenceEqual(new[] { steam, second }), "Steam libraries are read from libraryfolders.vdf");
    string installed = Path.Combine(second, "steamapps", "common", "Melvor Idle 2");
    Check(GameInstall.At(installed) == null, "no directory: no install");
    Directory.CreateDirectory(Path.Combine(installed, "data_other"));
    Check(GameInstall.At(installed) == null, "a directory without the game's assembly is not an install");
    string dataDir = Path.Combine(installed, "data_GamesByMalcs.Melvor2_linuxbsd_x86_64");
    Directory.CreateDirectory(dataDir);
    File.WriteAllText(Path.Combine(dataDir, "GamesByMalcs.Melvor2.dll"), "");
    File.WriteAllText(Path.Combine(second, "steamapps", "appmanifest_3218350.acf"), "\"AppState\"\n{\n\t\"buildid\"\t\t\"26724394\"\n\t\"installdir\"\t\t\"Melvor Idle 2\"\n}\n");
    GameInstall? install = GameInstall.At(installed);
    Check(install != null && install.DataDirectory == dataDir && install.Build == build, "an install has its data directory and build");
    Check(GameInstall.Find(installed)?.Directory == installed, "a given directory is used as it is");
    Check(GameInstall.ModDataDirectory("/u", "a.b") == Path.Combine("/u", "umitoo", "mods", "a.b"), "a mod's data directory");

    // --- settings
    string file = Path.Combine(root, "data", "a.b", "settings.json");
    var errors = new List<string>();
    var settings = new ModSettings(file, errors.Add);
    Setting<bool> toggle = settings.Toggle("on", "On", initial: true);
    Setting<double> slider = settings.Slider("speed", "Speed", 1, 8, 1, initial: 1);
    Setting<string> choice = settings.Choice("mode", "Mode", new[] { "a", "b" });
    Check(toggle.Value && slider.Value == 1 && choice.Value == "a" && !File.Exists(file), "settings start at what was declared, and nothing is written");
    var seen = new List<double>();
    slider.Changed += seen.Add;
    slider.Value = 4.4;
    slider.Value = 4;
    slider.Value = 99;
    Check(seen.SequenceEqual(new[] { 4.0, 8.0 }), "a slider snaps and clamps, and tells once per real change: " + string.Join(",", seen));
    Check(settings.Slider("fine", "Fine", 0, 1, 0.1, initial: 0.3).Value == 0.3, "0.1 steps stay clean");
    bool threw = false;
    try { choice.Value = "c"; } catch (ArgumentException) { threw = true; }
    Check(threw && choice.Value == "a", "a choice outside the options is refused");
    try { settings.Toggle("on", "Again"); threw = false; } catch (ArgumentException) { threw = true; }
    Check(threw, "a key can't be declared twice");
    toggle.Changed += _ => throw new InvalidOperationException("handler");
    toggle.Value = false;
    Check(!toggle.Value && errors.Count == 1 && errors[0].Contains("handler"), "a handler that throws is reported and the value still changes");
    choice.Value = "b";
    File.WriteAllText(file, File.ReadAllText(file).Replace("{", "{ \"kept\": 7,"));

    var again = new ModSettings(file);
    Check(!again.Toggle("on", "On", initial: true).Value && again.Slider("speed", "Speed", 1, 8).Value == 8
        && again.Choice("mode", "Mode", new[] { "a", "b" }).Value == "b", "values come back from the file");
    Check(again.Slider("speed2", "Speed", 1, 2, initial: 2).Value == 2, "a setting not in the file starts at its own value");
    again.All[0].BoxedValue = true;
    Check(File.ReadAllText(file).Contains("\"kept\": 7"), "keys the mod doesn't declare are kept");

    var narrower = new ModSettings(file);
    Check(narrower.Slider("speed", "Speed", 1, 4, initial: 2).Value == 2 && narrower.Choice("mode", "Mode", new[] { "x", "y" }).Value == "x"
        && narrower.Toggle("speed2", "now a toggle").Value == false, "a stored value that no longer fits is dropped");
    File.WriteAllText(file, "not json");
    errors.Clear();
    var broken = new ModSettings(file, errors.Add);
    Check(broken.Toggle("on", "On", initial: true).Value && errors.Count == 1, "a broken file is reported and the defaults used");

    // --- signing: RFC 6979, A.2.5: the P-256 key and its SHA-256 signature of "sample"
    var rfcPublic = new PublicKey(Convert.FromHexString("04" +
        "60FED4BA255A9D31C961EB74C6356D68C049B8923B61FA6CE669622E60F29FB6" + "7903FE1008B8BC99A41AE9E95628BC64F2F1B20C2D7E9F5177A3C294D4462299"));
    byte[] rfcSignature = Convert.FromHexString(
        "EFD48B2AACB6A8FD1140DD9CD45E81D69D2C877B56AAF991C34D0EA84EAF3716" + "F7CB1C942D657C41D436C7A1B6E29F65F3E900DBB9AFF4064DC4AB2F843ACDA8");
    Check(rfcPublic.Verify("sample"u8.ToArray(), rfcSignature) && !rfcPublic.Verify("simple"u8.ToArray(), rfcSignature), "ECDSA P-256: the RFC's signature, as r then s");
    var rfc = new SigningKey(Convert.FromHexString("C9AFA9D845BA75166B5C215767B1D6934E50C3DB36E89B127B8A622B120F6721"), rfcPublic);
    Check(rfcPublic.Verify("sample"u8.ToArray(), rfc.Sign("sample"u8.ToArray())), "ECDSA P-256: the RFC's private key signs for its public key");
    SigningKey key = SigningKey.Generate(), otherKey = SigningKey.Generate();
    byte[] message = "hello"u8.ToArray();
    byte[] signed = key.Sign(message);
    Check(key.Public.Verify(message, signed) && !key.Public.Verify("hellp"u8.ToArray(), signed) && !otherKey.Public.Verify(message, signed)
        && !key.Public.Verify(message, signed[..63]), "a signature holds for its message and key only");
    Check(key.Public.Id.Length == 16 && key.Public.Id != otherKey.Public.Id && PublicKey.Parse(key.Public.Text).Id == key.Public.Id, "a key's id comes from its bytes");
    Check(SigningKey.Parse(key.ToJson()).Public.Text == key.Public.Text, "a key file reads back");
    bool KeyRefused(string json) { try { SigningKey.Parse(json); return false; } catch (KeyException) { return true; } }
    Check(KeyRefused("{}") && KeyRefused("nope") && KeyRefused(key.ToJson().Replace(key.Public.Text, otherKey.Public.Text))
        && KeyRefused("""{ "umitooKey": 1, "private": "AAAA" }""") && KeyRefused(key.ToJson().Replace("\"private\": \"", "\"private\": \"A")), "a bad key file is refused");
    bool PublicRefused(string text) { try { PublicKey.Parse(text); return false; } catch (KeyException) { return true; } }
    Check(PublicRefused("AAAA") && PublicRefused("not base64!") && PublicRefused(Convert.ToBase64String(new byte[] { 4 }.Concat(new byte[64]).ToArray())),
        "a public key of the wrong size, or not on the curve, is refused");
    string keyFile = Path.Combine(root, "test.key");
    key.Save(keyFile);
    try { key.Save(keyFile); threw = false; } catch (IOException) { threw = true; }
    Check(threw && SigningKey.Parse(File.ReadAllText(keyFile)).Public.Id == key.Public.Id, "a key file is never written over");
    if (!OperatingSystem.IsWindows()) Check(File.GetUnixFileMode(keyFile) == (UnixFileMode.UserRead | UnixFileMode.UserWrite), "a key file is its owner's only");

    // --- releases
    int r = 0;
    Manifest Built(string id = "a.b")
    {
        string dir = Path.Combine(root, "release" + r++);
        Directory.CreateDirectory(Path.Combine(dir, "data"));
        File.WriteAllText(Path.Combine(dir, "A.dll"), "code");
        File.WriteAllText(Path.Combine(dir, "data", "items.json"), "{}");
        File.WriteAllText(Path.Combine(dir, "mod.json"), $$"""{ "schema": 1, "id": "{{id}}", "version": "1.0.0", "assembly": "A.dll" }""");
        return Manifest.ReadDirectory(dir);
    }
    Manifest Signed(bool reviewed = true, SigningKey? with = null, string id = "a.b")
    {
        Manifest built = Built(id);
        Release made = Release.Make(built, reviewed);
        made.Sign(with ?? key);
        File.WriteAllText(Path.Combine(built.Directory, Release.FileName), made.ToJson());
        return built;
    }
    PublicKey[] trusted = { otherKey.Public, key.Public };
    ReleaseCheck Checked(Manifest mod) => Release.Check(mod, trusted);
    string In2(Manifest mod, string file) => Path.Combine(mod.Directory, file);
    void Rewrite(Manifest mod, Func<string, string> change) => File.WriteAllText(In2(mod, Release.FileName), change(File.ReadAllText(In2(mod, Release.FileName))));

    Manifest ok = Signed();
    Release read = Release.Parse(File.ReadAllText(In2(ok, Release.FileName)));
    Check(string.Join(" ", read.Files.Keys) == "A.dll data/items.json mod.json" && read.Id == "a.b" && read.Version == "1.0.0" && read.Reviewed
        && read.KeyId == key.Public.Id, "a release lists every file but itself, sub-directories included");
    string codeHash = Release.Hash("code"u8.ToArray()), emptyHash = Release.Hash("{}"u8.ToArray());
    Check(codeHash == "5694d08a2e53ffcae0c3103e5ad6f6076abd960eb1f8a56577040bc1028f702b", "hashes are SHA-256 in lower-case hex: " + codeHash);
    Check(read.SignedText() == $"umitoo release 1\nid a.b\nversion 1.0.0\nreview reviewed\nmanifest {read.ManifestHash}\n" +
        $"file {codeHash} A.dll\nfile {emptyHash} data/items.json\nfile {read.ManifestHash} mod.json\n", "the signed text is as documented:\n" + read.SignedText());
    ReleaseCheck good = Checked(ok);
    Check(good.State == ReleaseState.Reviewed && good.Verified && good.KeyId == key.Public.Id && good.Refusal(false) == null, "a signed directory passes: " + good.Problem);
    Check(Checked(Signed(reviewed: false)).State == ReleaseState.Unreviewed, "an unreviewed release passes as unreviewed");

    // the same fields in another order and spacing: the signature is not over the JSON
    Rewrite(ok, json =>
    {
        using var doc = System.Text.Json.JsonDocument.Parse(json);
        return "{" + string.Join(",", doc.RootElement.EnumerateObject().Reverse().Select(p => $"\"{p.Name}\":{p.Value.GetRawText()}")) + "}";
    });
    Check(Checked(ok).State == ReleaseState.Reviewed, "the JSON's order and spacing don't matter: " + Checked(ok).Problem);

    ReleaseCheck none = Checked(Built());
    Check(none.State == ReleaseState.None && none.Refusal(false)!.Contains("developer mode") && none.Refusal(true) == null, "no release.json: developer mode only");

    Manifest broke = Signed();
    File.WriteAllText(In2(broke, "A.dll"), "other code");
    ReleaseCheck changed = Checked(broke);
    Check(changed.State == ReleaseState.Bad && changed.Problem == "changed: A.dll" && changed.Refusal(false) == "release.json: changed: A.dll"
        && changed.Refusal(true) == null, "a changed file: " + changed.Problem);
    broke = Signed();
    File.Delete(In2(broke, "data/items.json"));
    Check(Checked(broke).Problem == "missing: data/items.json", "a missing file: " + Checked(broke).Problem);
    broke = Signed();
    File.WriteAllText(In2(broke, "data/Extra.dll"), "");
    File.WriteAllText(In2(broke, ".hidden"), "");
    Check(Checked(broke).Problem == "not in the release: .hidden, data/Extra.dll", "extra files, hidden ones too: " + Checked(broke).Problem);
    broke = Signed();
    File.WriteAllText(In2(broke, "A.dll"), "x");
    File.Delete(In2(broke, "data/items.json"));
    File.WriteAllText(In2(broke, "B.dll"), "");
    Check(Checked(broke).Problem == "changed: A.dll; missing: data/items.json; not in the release: B.dll", "every kind of problem is named: " + Checked(broke).Problem);

    broke = Signed(reviewed: false);
    Rewrite(broke, json => json.Replace("\"unreviewed\"", "\"reviewed\""));
    Check(Checked(broke).Problem?.Contains("signature doesn't match") == true, "unreviewed can't be edited to reviewed");
    broke = Signed();
    File.WriteAllText(In2(broke, "A.dll"), "other code");
    Rewrite(broke, json => json.Replace(codeHash, Release.Hash("other code"u8.ToArray())));
    Check(Checked(broke).Problem?.Contains("signature doesn't match") == true, "a hash can't be edited to fit a changed file");
    broke = Signed();
    Rewrite(broke, json => System.Text.RegularExpressions.Regex.Replace(json, "\"signature\": \"[^\"]+\"", $"\"signature\": \"{Convert.ToBase64String(new byte[64])}\""));
    Check(Checked(broke).Problem?.Contains("signature doesn't match") == true, "a made-up signature: " + Checked(broke).Problem);
    Check(Release.Check(Signed(), new[] { otherKey.Public }).Problem?.Contains("doesn't trust") == true, "a key the host doesn't know is refused");
    SigningKey forger = SigningKey.Generate();
    broke = Signed(with: forger);
    Check(Checked(broke).Problem?.Contains("doesn't trust") == true && Release.Check(broke, Array.Empty<PublicKey>()).State == ReleaseState.Bad, "signed with another key");
    Rewrite(broke, json => json.Replace(forger.Public.Id, key.Public.Id));
    Check(Checked(broke).Problem?.Contains("signature doesn't match") == true, "naming a trusted key doesn't make its signature");

    // a release.json from one mod, or one version, put into another
    Manifest first = Signed(id: "a.first"), secondMod = Signed(id: "a.second");
    File.Copy(In2(first, Release.FileName), In2(secondMod, Release.FileName), overwrite: true);
    Check(Checked(secondMod).Problem?.Contains("is for a.first 1.0.0") == true, "a release for another mod: " + Checked(secondMod).Problem);
    broke = Signed();
    File.WriteAllText(In2(broke, "mod.json"), File.ReadAllText(In2(broke, "mod.json")).Replace("1.0.0", "1.0.1"));
    Check(Checked(Manifest.ReadDirectory(broke.Directory)).Problem?.Contains("is for a.b 1.0.0, and this is a.b 1.0.1") == true, "a release for another version");
    broke = Signed();
    File.WriteAllText(In2(broke, "mod.json"), File.ReadAllText(In2(broke, "mod.json")) + " ");
    Check(Checked(broke).Problem == "changed: mod.json", "mod.json is a file like the others");

    string? ReleaseProblem(string json) { try { Release.Parse(json); return null; } catch (ReleaseException e) { return e.Message; } }
    string valid = File.ReadAllText(In2(Signed(), Release.FileName));
    Check(ReleaseProblem(valid) == null, "a written release reads back");
    Check(ReleaseProblem("nope")?.StartsWith("not JSON") == true && ReleaseProblem("[]") != null && ReleaseProblem("{}") != null, "not JSON, not an object, empty");
    Check(ReleaseProblem(valid.Replace("\"schema\": 1", "\"schema\": 2"))?.Contains("newer") == true, "a newer release schema is refused");
    Check(ReleaseProblem(valid.Replace("\"reviewed\"", "\"approved\"")) != null, "review must be one of the two words");
    Check(ReleaseProblem(valid.Replace(codeHash, codeHash.ToUpperInvariant())) != null && ReleaseProblem(valid.Replace(codeHash, "abc")) != null, "a hash must be 64 lower-case hex digits");
    foreach (string path in new[] { "../A.dll", "/A.dll", "a\\\\A.dll", "./A.dll", "a//A.dll", "release.json", "a\\nb" })
        Check(ReleaseProblem(valid.Replace("\"A.dll\"", $"\"{path}\""))?.Contains("inside the mod") == true, "release path refused: " + path);
    Check(ReleaseProblem(valid.Replace("\"signature\"", "\"sig\"")) != null && ReleaseProblem(valid.Replace("\"key\"", "\"k\"")) != null, "key and signature are required");
    Manifest unsigned = Built();
    File.WriteAllText(In2(unsigned, Release.FileName), Release.Make(unsigned, true).ToJson());
    Check(Checked(unsigned).State == ReleaseState.Bad, "a release.json with no signature fails");
    File.WriteAllText(In2(unsigned, Release.FileName), "{");
    Check(Checked(unsigned).Problem?.StartsWith("not JSON") == true && Checked(unsigned).Refusal(false)!.StartsWith("release.json: not JSON"), "a broken release.json fails, and never throws");

    Manifest legacyRelease = Manifest.Parse("""{ "id": "X", "assembly": "MultitaskingMod.dll" }""", legacyDir);
    File.Copy(In2(ok, Release.FileName), Path.Combine(legacyDir, Release.FileName));
    Check(Checked(legacyRelease).Problem?.Contains("schema") == true, "a legacy mod can't carry a release");
    File.Delete(Path.Combine(legacyDir, Release.FileName));
    try { Release.Make(legacyRelease, true); threw = false; } catch (ReleaseException) { threw = true; }
    Check(threw && Checked(legacyRelease).State == ReleaseState.None && Checked(loose).State == ReleaseState.None, "legacy and loose mods have no release");
    Check(TrustedKeys.Registry.Count == 1 && TrustedKeys.Registry[0].Id == "43744abbd978f994", "the registry's pre-launch key is the one key built in");
    string registryKeyFile = Path.Combine(AppContext.BaseDirectory.Split("/modding/")[0], "modding", "keys", "registry.key");
    if (File.Exists(registryKeyFile))
        Check(SigningKey.Parse(File.ReadAllText(registryKeyFile)).Public.Text == TrustedKeys.Registry[0].Text, "modding/keys/registry.key is the built-in key's private half");
    else
        Console.WriteLine("skipped: no modding/keys/registry.key on this machine, so the key file isn't checked against the host's");

    // --- the revocation list
    Revocations list = Revocations.Make(1763700000, new[]
    {
        new Revocation(false, "a.gone", "1.0.0", "steals the login token"),
        new Revocation(true, "a.demoted", "1.0.0", "the registry withdrew its review"),
    });
    Check(list.SignedText() == "umitoo revocations 1\nissued 1763700000\nrevoked release a.gone 1.0.0 steals the login token\n" +
        "revoked review a.demoted 1.0.0 the registry withdrew its review\n", "the revocation list's signed text is as documented:\n" + list.SignedText());
    list.Sign(key);
    Revocations listRead = Revocations.Parse(list.ToJson());
    Check(listRead.Problem(trusted) == null && listRead.Issued == 1763700000 && listRead.Entries.Count == 2 && listRead.ToJson() == list.ToJson(), "a signed list reads back and verifies: " + listRead.Problem(trusted));
    Check(listRead.Problem(new[] { otherKey.Public })?.Contains("doesn't trust") == true, "a list signed with a key the host doesn't know is refused");
    string? ListProblem(string json) { try { Revocations.Verified(json, trusted); return null; } catch (RevocationsException e) { return e.Message; } }
    string listJson = list.ToJson();
    Check(ListProblem(listJson) == null, "a written list passes");
    Check(ListProblem(listJson.Replace("a.gone", "a.other"))?.Contains("signature doesn't match") == true
        && ListProblem(listJson.Replace("1763700000", "1763700001"))?.Contains("signature doesn't match") == true
        && ListProblem(listJson.Replace("\"what\": \"review\"", "\"what\": \"release\""))?.Contains("signature doesn't match") == true, "an edited list is refused");
    Check(ListProblem("nope")?.StartsWith("not JSON") == true && ListProblem("[]") != null && ListProblem("{}") != null
        && ListProblem(listJson.Replace("\"schema\": 1", "\"schema\": 2"))?.Contains("newer") == true
        && ListProblem(listJson.Replace("\"release\"", "\"everything\"")) != null && ListProblem(listJson.Replace("a.gone", "Not An Id")) != null
        && ListProblem(listJson.Replace("steals the login token", "a\\nrevoked release x.y 1.0.0 b")) != null
        && ListProblem(listJson.Replace("\"signature\"", "\"sig\"")) != null, "what isn't a list is refused, a reason with a line end included");
    // a release's signature is not a list's, and the other way round
    Release asRelease = Release.Parse(File.ReadAllText(In2(ok, Release.FileName)));
    Check(!key.Public.Verify(System.Text.Encoding.UTF8.GetBytes(list.SignedText()), asRelease.Signature!), "a release's signature doesn't pass for a list's");

    Check(list.Find("a.gone", "1.0.0", true)?.ReviewOnly == false && list.Find("a.gone", "1.0.0", false)?.ReviewOnly == false
        && list.Find("a.demoted", "1.0.0", true)?.ReviewOnly == true && list.Find("a.demoted", "1.0.0", false) == null
        && list.Find("a.gone", "1.0.1", true) == null && Revocations.None.Find("a.gone", "1.0.0", true) == null, "an entry is for one version, and a review entry only for a copy that says reviewed");
    ReleaseCheck gone = Release.Check(Signed(id: "a.gone"), trusted, list);
    Check(gone.State == ReleaseState.Revoked && !gone.Verified && gone.Refusal(false) == "revoked by the registry: steals the login token" && gone.Refusal(true) == null
        && gone.Label == "revoked release", "a revoked release doesn't load, and says why: " + gone.Refusal(false));
    ReleaseCheck demoted = Release.Check(Signed(id: "a.demoted"), trusted, list);
    Check(demoted.State == ReleaseState.Unreviewed && demoted.Verified && demoted.Note == "the registry withdrew its review" && demoted.Refusal(false) == null, "a release whose review was taken back loads as unreviewed");
    Check(Release.Check(Signed(reviewed: false, id: "a.demoted"), trusted, list) is { State: ReleaseState.Unreviewed, Note: null }, "an unreviewed copy of it is as it was");
    Check(Release.Check(Signed(), trusted, list).State == ReleaseState.Reviewed && Release.Check(Signed(id: "a.gone"), trusted).State == ReleaseState.Reviewed, "other releases, and no list, change nothing");
    broke = Signed(id: "a.gone");
    File.WriteAllText(In2(broke, "A.dll"), "other code");
    Check(Release.Check(broke, trusted, list).State == ReleaseState.Bad, "a release that fails its own check is bad before it is revoked");

    // the kept file: only ever replaced by a newer list
    string kept = Path.Combine(root, "kept", "umitoo", Revocations.FileName);
    Check(ReferenceEquals(Revocations.Load(kept, trusted, out string? loadProblem), Revocations.None) && loadProblem == null, "no file is no list, and no problem");
    Revocations now = Revocations.Newer(listJson, Revocations.None, trusted, kept);
    Check(now.Issued == 1763700000 && Revocations.Load(kept, trusted, out loadProblem).Entries.Count == 2 && loadProblem == null, "a fetched list is kept and read back");
    Revocations older = Revocations.Make(1763600000, Array.Empty<Revocation>());
    older.Sign(key);
    Check(ReferenceEquals(Revocations.Newer(older.ToJson(), now, trusted, kept), now) && ReferenceEquals(Revocations.Newer(listJson, now, trusted, kept), now)
        && Revocations.Load(kept, trusted, out _).Entries.Count == 2, "an older list served again doesn't replace it");
    Revocations later = Revocations.Make(1763800000, Array.Empty<Revocation>());
    later.Sign(key);
    Check(Revocations.Newer(later.ToJson(), now, trusted, kept).Entries.Count == 0 && Revocations.Load(kept, trusted, out _).Issued == 1763800000, "a newer one does, entries taken off included");
    Revocations forged = Revocations.Make(1763900000, Array.Empty<Revocation>());
    forged.Sign(SigningKey.Generate());
    try { Revocations.Newer(forged.ToJson(), now, trusted, kept); threw = false; } catch (RevocationsException) { threw = true; }
    Check(threw && Revocations.Load(kept, trusted, out _).Issued == 1763800000, "a list signed by someone else is refused and nothing is written");
    File.WriteAllText(kept, listJson.Replace("a.gone", "a.other"));
    Check(ReferenceEquals(Revocations.Load(kept, trusted, out loadProblem), Revocations.None) && loadProblem?.Contains("signature doesn't match") == true, "a kept file that was edited is not used, and never throws");
    try { Revocations.Make(1, new[] { new Revocation(false, "a.b", "1.0", "x") }); threw = false; } catch (RevocationsException) { threw = true; }
    Check(threw, "a list can't be made with a version that isn't one");

    // --- the archive
    Manifest packed = Signed();
    string zip1 = Path.Combine(root, "one.zip"), zip2 = Path.Combine(root, "two.zip");
    string[] inZip = Package.Write(packed.Directory, zip1);
    File.SetLastWriteTimeUtc(In2(packed, "A.dll"), new DateTime(2020, 5, 5, 0, 0, 0, DateTimeKind.Utc));
    Package.Write(packed.Directory, zip2);
    Check(string.Join(" ", inZip) == "A.dll data/items.json mod.json release.json" && Package.FileName(packed) == "a.b-1.0.0.zip", "an archive holds the directory, release.json included");
    Check(File.ReadAllBytes(zip1).SequenceEqual(File.ReadAllBytes(zip2)), "the same files give the same archive, whatever their dates");
    string unpacked = Path.Combine(root, "unpacked");
    System.IO.Compression.ZipFile.ExtractToDirectory(zip1, unpacked);
    Check(Checked(Manifest.ReadDirectory(unpacked)).State == ReleaseState.Reviewed, "an unpacked archive passes the check");

    // --- unpacking an archive from outside
    byte[] Zip(params (string Path, byte[] Bytes)[] entries)
    {
        using var stream = new MemoryStream();
        using (var zip = new System.IO.Compression.ZipArchive(stream, System.IO.Compression.ZipArchiveMode.Create))
        {
            foreach ((string path, byte[] bytes) in entries)
            {
                using Stream to = zip.CreateEntry(path).Open();
                to.Write(bytes);
            }
        }
        return stream.ToArray();
    }
    int x = 0;
    string? ExtractProblem(byte[] archive, out string into)
    {
        into = Path.Combine(root, "extract" + x++);
        try { using var stream = new MemoryStream(archive); Package.Extract(stream, into); return null; }
        catch (PackageException e) { return e.Message; }
    }
    byte[] a = "a"u8.ToArray();
    Check(ExtractProblem(File.ReadAllBytes(zip1), out string extracted) == null && Checked(Manifest.ReadDirectory(extracted)).State == ReleaseState.Reviewed, "Extract: an archive Package wrote comes out as the release it was");
    Check(ExtractProblem(Zip(("dir/", Array.Empty<byte>()), ("dir/a.txt", a)), out extracted) == null && File.Exists(Path.Combine(extracted, "dir", "a.txt")), "Extract: a directory entry is passed over");
    foreach (string bad in new[] { "../a", "/a", "a/../../b", "a\\b", "./a", "a//b" })
        Check(ExtractProblem(Zip(("ok.txt", a), (bad, a)), out extracted)?.Contains("can't be in a package") == true && !Directory.Exists(extracted), "Extract: path refused, nothing left behind: " + bad);
    Check(ExtractProblem(Zip(("a.txt", a), ("A.TXT", a)), out _)?.Contains("two entries") == true, "Extract: one path twice, in any letter case");
    Check(ExtractProblem(Zip(("a", a), ("a/b", a)), out _)?.Contains("two entries") == true && ExtractProblem(Zip(("a/b", a), ("a", a)), out _)?.Contains("two entries") == true, "Extract: a file where a directory is needed");
    Check(ExtractProblem(Zip(Enumerable.Range(0, Package.MaxFiles + 1).Select(i => ($"f{i}", a)).ToArray()), out _)?.Contains("files") == true, "Extract: too many files");
    Check(ExtractProblem(Zip(("big", new byte[Package.MaxUnpacked + 1])), out extracted)?.Contains("MB unpacked") == true && !Directory.Exists(extracted), "Extract: too big unpacked");
    Check(ExtractProblem("not a zip"u8.ToArray(), out _)?.StartsWith("not a package") == true && ExtractProblem(Zip(), out _)?.Contains("no files") == true, "Extract: not an archive, and an empty one");
    Directory.CreateDirectory(Path.Combine(root, "full-already"));
    File.WriteAllText(Path.Combine(root, "full-already", "x"), "");
    try { using var stream = new MemoryStream(Zip(("a", a))); Package.Extract(stream, Path.Combine(root, "full-already")); threw = false; } catch (PackageException) { threw = true; }
    Check(threw && File.Exists(Path.Combine(root, "full-already", "x")), "Extract: never into a directory with something in it");

    // --- the manager's store
    byte[] Archive(string id, string version, bool reviewed = true, SigningKey? with = null, string more = "", Action<string>? after = null, string? shaders = null)
    {
        string dir = Path.Combine(root, "store-src" + r++);
        Directory.CreateDirectory(dir);
        File.WriteAllText(Path.Combine(dir, "A.dll"), "code " + version);
        if (shaders != null) { Directory.CreateDirectory(Path.Combine(dir, "shaders")); File.WriteAllText(Path.Combine(dir, "shaders", shaders), ""); }
        File.WriteAllText(Path.Combine(dir, "mod.json"), $$"""{ "schema": 1, "id": "{{id}}", "version": "{{version}}", "assembly": "A.dll"{{more}} }""");
        Release made = Release.Make(Manifest.ReadDirectory(dir), reviewed);
        made.Sign(with ?? key);
        File.WriteAllText(Path.Combine(dir, Release.FileName), made.ToJson());
        after?.Invoke(dir);
        string file = Path.Combine(root, "store" + r++ + ".zip");
        Package.Write(dir, file);
        return File.ReadAllBytes(file);
    }
    string userDir = Path.Combine(root, "user");
    var store = new ModStore(Path.Combine(root, "store"), userDir, new[] { key.Public });
    string? StoreProblem(Action act) { try { act(); return null; } catch (Exception e) when (e is StoreException or PackageException) { return e.Message; } }
    Check(store.Installed().Mods.Count == 0 && store.Plan(null).Order.Count == 0, "store: empty before anything is installed");
    InstalledMod one = store.Install(Archive("s.one", "1.0.0"), "s.one", "1.0.0");
    Check(one.Enabled && one.Release.State == ReleaseState.Reviewed && one.Manifest.Directory == Path.Combine(store.ModsDirectory, "s.one")
        && File.ReadAllText(Path.Combine(store.ModsDirectory, "s.one", "A.dll")) == "code 1.0.0", "store: an installed release is in mods/<id>, switched on");
    Check(!Directory.Exists(Path.Combine(store.Root, "tmp")), "store: nothing is left of the install itself");
    store.Install(Archive("s.two", "0.1.0", reviewed: false));
    StoreListing listing = store.Installed();
    Check(string.Join(" ", listing.Mods.Select(m => $"{m.Id}:{m.Release.State}:{m.Enabled}")) == "s.one:Reviewed:True s.two:Unreviewed:True" && listing.Broken.Count == 0, "store: what is installed, with each one's review");

    store.SetEnabled("s.one", false);
    Check(Directory.Exists(Path.Combine(store.OffDirectory, "s.one")) && !Directory.Exists(Path.Combine(store.ModsDirectory, "s.one")) && store.Installed().Find("s.one") is { Enabled: false }, "store: switched off is moved out of the host's sight");
    store.SetEnabled("s.one", false);
    store.Install(Archive("s.one", "1.1.0"));
    Check(store.Installed().Find("s.one") is { Enabled: false, Manifest.VersionText: "1.1.0" } && !Directory.Exists(Path.Combine(store.ModsDirectory, "s.one")), "store: an update keeps a mod switched off, one copy only");
    store.SetEnabled("s.one", true);
    Check(store.Installed().Find("s.one") is { Enabled: true } && File.ReadAllText(Path.Combine(store.ModsDirectory, "s.one", "A.dll")) == "code 1.1.0", "store: and back on, as the new version");
    Check(StoreProblem(() => store.SetEnabled("s.nope", true))?.Contains("not installed") == true && StoreProblem(() => store.SetEnabled("../x", true)) != null, "store: switching a mod that isn't there");

    Check(StoreProblem(() => store.Install(Archive("s.bad", "1.0.0", with: SigningKey.Generate())))?.Contains("doesn't trust") == true, "store: a release signed by someone else is refused");
    Check(StoreProblem(() => store.Install(Archive("s.bad", "1.0.0", after: dir => File.WriteAllText(Path.Combine(dir, "A.dll"), "other"))))?.Contains("changed: A.dll") == true, "store: a file changed after signing");
    Check(StoreProblem(() => store.Install(Archive("s.bad", "1.0.0", after: dir => File.WriteAllText(Path.Combine(dir, "B.dll"), ""))))?.Contains("not in the release: B.dll") == true, "store: a file that wasn't signed");
    Check(StoreProblem(() => store.Install(Archive("s.bad", "1.0.0", after: dir => File.Delete(Path.Combine(dir, Release.FileName)))))?.Contains("no release.json") == true, "store: no release.json");
    Check(StoreProblem(() => store.Install(Archive("s.one", "9.9.9"), "s.other", "9.9.9"))?.Contains("not s.other 9.9.9") == true
        && StoreProblem(() => store.Install(Archive("s.one", "9.9.9"), "s.one", "9.9.8"))?.Contains("is s.one 9.9.9") == true, "store: a download that isn't what was asked for");
    Check(StoreProblem(() => store.Install("nope"u8.ToArray()))?.StartsWith("not a package") == true && StoreProblem(() => store.Install(new byte[Package.MaxArchive + 1])) != null, "store: not an archive, and one too big");
    Check(store.Installed().Mods.Count == 2 && store.Installed().Find("s.one")?.Manifest.VersionText == "1.1.0" && store.Installed().Find("s.bad") == null, "store: a refused install changes nothing");

    // revoked since it was installed, and before
    Revocations takes = Revocations.Make(1763700000, new[] { new Revocation(false, "s.two", "0.1.0", "found to steal logins"), new Revocation(true, "s.one", "1.1.0", "review withdrawn"), new Revocation(false, "s.never", "1.0.0", "bad") });
    takes.Sign(key);
    Check(store.KeepRevocations(takes.ToJson()) && !store.KeepRevocations(takes.ToJson()) && store.Revoked().Entries.Count == 3, "store: a newer revocation list is kept, the same one again is not");
    listing = store.Installed();
    Check(listing.Find("s.two") is { Release.State: ReleaseState.Revoked, Refusal: "revoked by the registry: found to steal logins" }, "store: a revoked mod says so, with the reason");
    Check(listing.Find("s.one") is { Release.State: ReleaseState.Unreviewed, Release.Note: "review withdrawn", Refusal: null }, "store: a withdrawn review counts as unreviewed");
    Check(StoreProblem(() => store.Install(Archive("s.never", "1.0.0")))?.Contains("revoked by the registry: bad") == true, "store: a revoked release can't be installed");
    Check(File.Exists(GameInstall.RevocationsFile(userDir)), "store: the list is kept where the host reads it");

    // what the host will make of it
    store.Install(Archive("s.needs", "1.0.0", more: """, "dependencies": { "s.absent": "*" }"""));
    store.Install(Archive("s.old", "1.0.0", more: """, "game": "<=100" """));
    LoadPlan storePlan = store.Plan(SemVer.Parse("26724394"));
    Check(string.Join(" ", storePlan.Order.Select(m => m.Id)) == "s.one" && string.Join(" ", storePlan.Refused.Select(p => p.Mod.Id).Order()) == "s.needs s.old", "store: the plan is of what is on and passes, and says what the host will refuse");

    // tampered with after the install, and a directory that isn't a mod
    File.WriteAllText(Path.Combine(store.ModsDirectory, "s.one", "A.dll"), "changed");
    Directory.CreateDirectory(Path.Combine(store.ModsDirectory, "junk"));
    File.WriteAllText(Path.Combine(store.ModsDirectory, "junk", "mod.json"), "{ nope");
    listing = store.Installed();
    Check(listing.Find("s.one") is { Release.State: ReleaseState.Bad, Refusal: "release.json: changed: A.dll" } && listing.Broken.Count == 1 && listing.Broken[0].Name == "junk", "store: a mod changed on disk, and a broken directory, are named");
    Directory.Delete(Path.Combine(store.ModsDirectory, "junk"), recursive: true);
    store.Remove("s.one");
    store.Remove("s.one");
    Check(store.Installed().Find("s.one") == null && !Directory.Exists(Path.Combine(store.ModsDirectory, "s.one")), "store: removed");

    // --- backing the saves up, and starting the game
    string saves = Path.Combine(userDir, "steam", "765", "saves");
    Directory.CreateDirectory(saves);
    Directory.CreateDirectory(Path.Combine(userDir, "data"));
    File.WriteAllText(Path.Combine(userDir, "data", "jwt.dat"), "secret");
    File.WriteAllText(Path.Combine(saves, "save_1.sav"), "one");
    string backups = Path.Combine(root, "backups");
    Check(SaveBackup.Make(Path.Combine(root, "no-user"), backups) == null && !Directory.Exists(backups), "backup: nothing to copy, nothing made");
    var at = new DateTime(2026, 11, 22, 10, 0, 0);
    string? firstBackup = SaveBackup.Make(userDir, backups, SaveBackup.Start, at);
    Check(firstBackup == Path.Combine(backups, "20261122-100000.start") && File.ReadAllText(Path.Combine(firstBackup, "steam", "765", "saves", "save_1.sav")) == "one"
        && Directory.GetFiles(firstBackup, "*", SearchOption.AllDirectories).Length == 1, "backup: the saves and nothing else (never the login token)");
    Check(SaveBackup.Make(userDir, backups, SaveBackup.Running, at.AddMinutes(1)) == null && SaveBackup.All(backups).Count == 1, "backup: saves that haven't changed are not copied again");
    File.WriteAllText(Path.Combine(saves, "save_1.sav"), "two");
    Check(SaveBackup.Make(userDir, backups, SaveBackup.Running, at) == Path.Combine(backups, "20261122-100000-2.running"), "backup: two in one second don't collide");
    Directory.CreateDirectory(Path.Combine(backups, "20261121-090000"));
    Directory.CreateDirectory(Path.Combine(backups, "20261121-090000", "steam", "765", "saves"));
    File.WriteAllText(Path.Combine(backups, "20261121-090000", "steam", "765", "saves", "save_1.sav"), "zero");
    Directory.CreateDirectory(Path.Combine(backups, "not-a-backup"));
    IReadOnlyList<BackupInfo> copies = SaveBackup.All(backups);
    Check(copies.Count == 3 && copies[0] is { Kind: "running", Files: 1, Bytes: 3, Why: "while the game was running" } && copies[1].Kind == "start"
        && copies[2] is { Kind: "start", Name: "20261121-090000" } && copies[2].When == new DateTime(2026, 11, 21, 9, 0, 0), "backup: the list, newest first, with why each was made (one from before there were reasons too)");
    File.SetLastWriteTime(Path.Combine(saves, "save_1.sav"), at);
    Check(!SaveBackup.Settled(userDir, at.AddSeconds(1)) && SaveBackup.Settled(userDir, at.AddSeconds(10)), "backup: a save written a moment ago is waited for");

    // putting one back
    File.WriteAllText(Path.Combine(saves, "save_2.sav"), "made since");
    Check(StoreProblem(() => SaveBackup.Restore(firstBackup!, userDir, backups, gameRunning: true))?.Contains("the game is running") == true
        && StoreProblem(() => SaveBackup.Restore(Path.Combine(root, "elsewhere"), userDir, backups, false))?.Contains("not there") == true
        && StoreProblem(() => SaveBackup.Restore(Path.Combine(backups, "not-a-backup"), userDir, backups, false)) != null, "restore: not while the game runs, and only one of this directory's backups");
    Check(!File.Exists(GameInstall.RestoredMarker(userDir)), "restore: a refused one leaves no marker");
    int restored = SaveBackup.Restore(firstBackup!, userDir, backups, false, at.AddMinutes(5));
    Check(restored == 1 && File.ReadAllText(Path.Combine(saves, "save_1.sav")) == "one" && !File.Exists(Path.Combine(saves, "save_2.sav")), "restore: the saves are the backup's, a save made since is gone");
    BackupInfo undo = SaveBackup.All(backups)[0];
    Check(undo is { Kind: "restore", Files: 2 } && File.ReadAllText(Path.Combine(undo.Directory, "steam", "765", "saves", "save_2.sav")) == "made since", "restore: what was there is backed up first");
    Check(File.ReadAllText(GameInstall.RestoredMarker(userDir)).Trim() == "20261122-100000.start" && File.ReadAllText(Path.Combine(userDir, "data", "jwt.dat")) == "secret", "restore: leaves the marker for the host, and touches nothing but saves");
    SaveBackup.Restore(undo.Directory, userDir, backups, false, at.AddMinutes(6));
    Check(File.ReadAllText(Path.Combine(saves, "save_1.sav")) == "two" && File.ReadAllText(Path.Combine(saves, "save_2.sav")) == "made since", "restore: and can be undone");
    File.Delete(Path.Combine(saves, "save_2.sav"));

    // what is kept
    string many = Path.Combine(root, "many-backups");
    for (int i = 0; i < 80; i++)
    {
        // three a day, going back
        File.WriteAllText(Path.Combine(saves, "save_1.sav"), "v" + i);
        string dir = Path.Combine(many, at.AddDays(-(i / 3)).AddHours(-(i % 3)).ToString("yyyyMMdd-HHmmss") + ".start");
        Directory.CreateDirectory(Path.Combine(dir, "steam", "765", "saves"));
        File.WriteAllText(Path.Combine(dir, "steam", "765", "saves", "save_1.sav"), "v" + i);
    }
    Directory.CreateDirectory(Path.Combine(many, "20260101-000000.start", "steam", "765", "saves"));
    File.WriteAllText(Path.Combine(many, "20260101-000000.start", "steam", "765", "saves", "save_1.sav"), "old");
    SaveBackup.Prune(many, at);
    IReadOnlyList<BackupInfo> kept2 = SaveBackup.All(many);
    // 40 newest (days 0 to 13, the 14th day's first), then one a day: days 13 (already its newest is in the 40) to 26
    Check(kept2.Take(SaveBackup.Keep).Select(b => b.When).SequenceEqual(Enumerable.Range(0, 40).Select(i => at.AddDays(-(i / 3)).AddHours(-(i % 3))))
        && kept2.Count == SaveBackup.Keep + 14 && kept2.Skip(SaveBackup.Keep).Select(b => b.When.Date).Distinct().Count() == 14 && kept2.Skip(SaveBackup.Keep).All(b => b.When.Hour == 10 || b.When.Date == at.AddDays(-13).Date)
        && kept2.All(b => b.When.Year == 2026 && b.When.Month >= 10), "backup: the newest forty are kept, then the last of each day for sixty days: " + kept2.Count);
    File.WriteAllText(Path.Combine(saves, "save_1.sav"), "two");

    // --- how far a start got
    string recordUser = Path.Combine(root, "record-user");
    Check(StartRecord.Read(recordUser) == null && StartRecord.Failed(recordUser) == null, "start record: none before a start");
    StartRecord.Step(recordUser, "load a.b");
    Check(StartRecord.Read(recordUser) == null, "start record: a step with no start writes nothing");
    StartRecord.Begin(recordUser, "0.5.0");
    Check(StartRecord.Failed(recordUser) is { Mod: null, Says: "the game closed before it finished starting last time" }, "start record: begun and no more");
    StartRecord.Step(recordUser, "load a.b"); StartRecord.Step(recordUser, "loaded a.b"); StartRecord.Step(recordUser, "load c.d");
    Check(StartRecord.Failed(recordUser) is { Mod: "c.d", Phase: null } loading && loading.Says.EndsWith(", while loading c.d"), "start record: the mod that was loading is named");
    StartRecord.Step(recordUser, "loaded c.d"); StartRecord.Step(recordUser, "run ModInit a.b");
    Check(StartRecord.Failed(recordUser) is { Mod: "a.b", Phase: "ModInit" } running && running.Says.EndsWith(", while a.b was starting (ModInit)"), "start record: and the one whose code was running");
    StartRecord.Step(recordUser, "ran ModInit a.b");
    Check(StartRecord.Failed(recordUser) is { Mod: null }, "start record: between mods nobody is named");
    StartRecord.Close(recordUser);
    Check(StartRecord.Failed(recordUser) == null && StartRecord.Read(recordUser) is { Closed: true, Ready: false }, "start record: closed by the player is not a crash");
    StartRecord.Begin(recordUser, "0.5.0"); StartRecord.Step(recordUser, "ready");
    Check(StartRecord.Failed(recordUser) == null && StartRecord.Read(recordUser) is { Ready: true }, "start record: a start that got there, and a new start begins afresh");

    // --- profiles
    foreach (InstalledMod left0 in store.Installed().Mods) store.Remove(left0.Id);
    store.Install(Archive("p.one", "1.0.0")); store.Install(Archive("p.two", "1.0.0")); store.Install(Archive("p.three", "1.0.0"));
    store.SetEnabled("p.three", false);
    Check(store.Profile == "default" && store.Profiles() is [{ Name: "default", Current: true, OwnSaves: false } only] && only.Mods.SequenceEqual(new[] { "p.one", "p.two" })
        && !store.OwnSaves && store.DataHome == null && store.UserDirectory == userDir && store.BackupsDirectory == Path.Combine(store.Root, "backups"), "profiles: only the default before any is made, on the real saves");
    Check(ModStore.ProfileName("  Hard  Mode ") == "hard mode" && ModStore.ProfileName("") == null && ModStore.ProfileName("../x") == null && ModStore.ProfileName(new string('a', 25)) == null, "profiles: names");
    Check(StoreProblem(() => store.CreateProfile("a/b", false)) != null && StoreProblem(() => store.CreateProfile("Default", false))?.Contains("already") == true
        && StoreProblem(() => store.SwitchProfile("nope"))?.Contains("no profile") == true && StoreProblem(() => store.RemoveProfile("default")) != null, "profiles: bad names, the default's, and one that isn't there");
    store.CreateProfile("Plain", false);
    Check(store.Profile == "default" && store.Profiles().Select(p => p.Name).SequenceEqual(new[] { "default", "plain" }) && store.Profiles()[1].Mods.SequenceEqual(new[] { "p.one", "p.two" })
        && StoreProblem(() => store.CreateProfile("plain", true))?.Contains("already") == true, "profiles: a new one has the mods that are on, and is not switched to");
    store.SetEnabled("p.two", false); store.SetEnabled("p.three", true);
    Check(store.SwitchProfile("plain").Count == 0 && store.Profile == "plain" && store.Installed().Mods.Where(m => m.Enabled).Select(m => m.Id).SequenceEqual(new[] { "p.one", "p.two" })
        && store.Profiles()[0] is { Name: "default", Current: false } left && left.Mods.SequenceEqual(new[] { "p.one", "p.three" }), "profiles: switching makes mods/ the other's set and writes down the one left");
    store.Remove("p.one");
    store.Install(Archive("p.four", "1.0.0"));
    Check(store.SwitchProfile("default").SequenceEqual(new[] { "p.one" }) && store.Installed().Mods.Where(m => m.Enabled).Select(m => m.Id).SequenceEqual(new[] { "p.three" })
        && store.Profiles()[1].Mods.SequenceEqual(new[] { "p.four", "p.two" }), "profiles: a mod removed since is named and skipped, one installed since is off in the others");
    Check(StoreProblem(() => store.RemoveProfile("default")) != null && store.RemoveProfile("plain") == null && store.Profiles().Count == 1, "profiles: removed");

    // one with its own saves
    Directory.CreateDirectory(Path.Combine(userDir, "device_settings"));
    File.WriteAllText(Path.Combine(userDir, "device_settings", "deviceSettings.json"), "{}");
    File.Delete(GameInstall.RestoredMarker(userDir));
    store.CreateProfile("test run", true);
    string ownUser = Path.Combine(store.Root, "profiles", "test run", "user", "Games By Malcs", "Melvor Idle 2");
    Check(File.ReadAllText(Path.Combine(ownUser, "steam", "765", "saves", "save_1.sav")) == "two" && File.Exists(Path.Combine(ownUser, "device_settings", "deviceSettings.json"))
        && !Directory.Exists(Path.Combine(ownUser, "data")) && !Directory.Exists(Path.Combine(ownUser, "umitoo")), "profiles: own saves start as a copy of the real ones, without the login token");
    Check(StoreProblem(() => store.RemoveProfile("test run")) == null && Directory.GetDirectories(Path.Combine(store.Root, "removed")).Length == 1, "profiles: a removed profile's saves are moved aside, not deleted");
    store.CreateProfile("test run", true);
    store.SwitchProfile("test run");
    Check(store.OwnSaves && store.DataHome == Path.Combine(store.Root, "profiles", "test run", "user") && store.UserDirectory == ownUser && store.RealUserDirectory == userDir
        && store.BackupsDirectory == Path.Combine(store.Root, "profiles", "test run", "backups") && store.RealBackupsDirectory == Path.Combine(store.Root, "backups"), "profiles: in use, it has its own user directory and backups");
    Check(StoreProblem(() => store.RemoveProfile("test run"))?.Contains("in use") == true, "profiles: the one in use can't be removed");
    Revocations shared = Revocations.Make(1900000000, new[] { new Revocation(false, "p.gone", "1.0.0", "why") });
    shared.Sign(key);
    Check(store.KeepRevocations(shared.ToJson()), "profiles: (a revocation list arrives)");
    store.ShareRevocations();
    Check(Revocations.Load(GameInstall.RevocationsFile(ownUser), new[] { key.Public }, out _).Entries.Count == 1, "profiles: one with its own saves is given the revocation list the host will read");

    string gameDir = Path.Combine(root, "game"), home = Path.Combine(root, "home");
    var fakeGame = new GameInstall(gameDir, gameDir, null);
    var hostFiles = new HostFiles(home);
    Check(hostFiles.Problem?.Contains("no loader") == true, "launch: a host that isn't there is said");
    Directory.CreateDirectory(Path.Combine(home, "loader")); Directory.CreateDirectory(Path.Combine(home, "preload"));
    File.WriteAllText(hostFiles.Loader, ""); File.WriteAllText(Path.Combine(home, "loader", "Umitoo.Api.dll"), "");
    Check(hostFiles.Problem?.Contains("preload") == true, "launch: half a host is said");
    File.WriteAllText(hostFiles.Preload, "");
    Check(hostFiles.Problem == null && Launcher.Blocker(null, hostFiles)?.Contains("not found") == true && Launcher.Blocker(fakeGame, hostFiles)?.Contains("program is not in") == true, "launch: no game, and a directory without its program");
    store.Install(Archive("s.shade", "1.0.0", shaders: "x.glsl"));
    store.Install(Archive("s.shade-off", "1.0.0", shaders: "x.glsl"));
    store.SetEnabled("s.shade-off", false);
    Environment.SetEnvironmentVariable("MODHOST_DEV", "1");
    Environment.SetEnvironmentVariable("MODHOST_PROFILE", "1");
    Environment.SetEnvironmentVariable("LD_PRELOAD", "/other.so");
    store.SwitchProfile("test run");
    System.Diagnostics.ProcessStartInfo modded = Launcher.StartInfo(fakeGame, hostFiles, store, new[] { "--audio-driver", "Dummy" });
    Check(modded.FileName == "/bin/sh" && modded.WorkingDirectory == gameDir && string.Join(" ", modded.ArgumentList.Skip(2)) == "sh ./MelvorIdle2.x86_64 --audio-driver Dummy", "launch: the game's own program, in its directory, with the engine's arguments");
    Check(modded.Environment["MODHOST_MODS"] == store.ModsDirectory && modded.Environment["MODHOST_LOADER"] == hostFiles.Loader && modded.Environment["LD_PRELOAD"] == hostFiles.Preload + ":/other.so"
        && modded.Environment["SteamAppId"] == "3218350", "launch: the host is pointed at the mods that are on");
    Check(!modded.Environment.ContainsKey("MODHOST_DEV") && modded.Environment["MODHOST_PROFILE"] == "1", "launch: never developer mode, whatever the shell had; the profile switch is handed on");
    Check(modded.Environment["MODHOST_SHADER_PATH"] == Path.Combine(store.ModsDirectory, "s.shade", "shaders"), "launch: shaders of the mods that are on, and only those");
    Check(modded.Environment["XDG_DATA_HOME"] == store.DataHome && !modded.Environment.ContainsKey("MODHOST_SAFE"), "launch: a profile with its own saves is started in its own user directory");
    Environment.SetEnvironmentVariable("MODHOST_SAFE", "1");
    Check(!Launcher.StartInfo(fakeGame, hostFiles, store).Environment.ContainsKey("MODHOST_SAFE") && Launcher.StartInfo(fakeGame, hostFiles, store, safe: true).Environment["MODHOST_SAFE"] == "1", "launch: safe mode only when asked for");
    Environment.SetEnvironmentVariable("MODHOST_SAFE", null);
    store.SwitchProfile("default");
    Environment.SetEnvironmentVariable("XDG_DATA_HOME", "/somewhere");
    System.Diagnostics.ProcessStartInfo real = Launcher.StartInfo(fakeGame, hostFiles, store);
    Check(real.Environment["XDG_DATA_HOME"] == "/somewhere" && real.Environment["MODHOST_PROFILE"] == "1", "launch: the default profile leaves the user directory as it finds it");
    Environment.SetEnvironmentVariable("XDG_DATA_HOME", null);

    System.Diagnostics.ProcessStartInfo plain = Launcher.StartInfo(fakeGame, null, null, logFile: Path.Combine(root, "logs", "game.log"));
    Check(!plain.Environment.ContainsKey("MODHOST_LOADER") && !plain.Environment.ContainsKey("MODHOST_MODS") && plain.Environment["LD_PRELOAD"] == "/other.so"
        && string.Join(" ", plain.ArgumentList.Skip(2)) == $"sh {Path.Combine(root, "logs", "game.log")} ./MelvorIdle2.x86_64" && Directory.Exists(Path.Combine(root, "logs")), "launch: plain is the game with nothing of the host");
    foreach (string name in new[] { "MODHOST_DEV", "MODHOST_PROFILE", "LD_PRELOAD" }) Environment.SetEnvironmentVariable(name, null);

    // a game that runs and closes: the saves are copied as it does (a stand-in program)
    using (System.Diagnostics.Process stand = System.Diagnostics.Process.Start("/bin/sh", new[] { "-c", "sleep 0.6" }))
    {
        StartRecord.Begin(userDir, "0.5.0");
        int had = SaveBackup.All(store.RealBackupsDirectory).Count;
        System.Threading.Tasks.Task watching = Launcher.Watch(stand, store, modded: true, every: TimeSpan.FromMilliseconds(150));
        File.WriteAllText(Path.Combine(saves, "save_1.sav"), "while running");
        File.SetLastWriteTime(Path.Combine(saves, "save_1.sav"), DateTime.Now.AddSeconds(-10));
        System.Threading.Thread.Sleep(350);
        IReadOnlyList<BackupInfo> during = SaveBackup.All(store.RealBackupsDirectory);
        Check(during.Count == had + 1 && during[0].Kind == "running", "watch: a copy while the game runs");
        File.WriteAllText(Path.Combine(saves, "save_1.sav"), "at the end");
        watching.GetAwaiter().GetResult();
        IReadOnlyList<BackupInfo> after = SaveBackup.All(store.RealBackupsDirectory);
        Check(after.Count == had + 2 && after[0].Kind == "closed" && StartRecord.Read(userDir) is { Closed: true }, "watch: one more when it closes, and a clean exit before it was ready is not a crash");
    }
    using (System.Diagnostics.Process stand = System.Diagnostics.Process.Start("/bin/sh", new[] { "-c", "exit 3" }))
    {
        StartRecord.Begin(userDir, "0.5.0");
        StartRecord.Step(userDir, "load s.shade");
        Launcher.Watch(stand, store, modded: true).GetAwaiter().GetResult();
        Check(StartRecord.Failed(userDir) is { Mod: "s.shade" }, "watch: a start that ended badly stays a crash, with its mod");
        File.Delete(StartRecord.PathIn(userDir));
    }
    File.WriteAllText(GameInstall.RestoredMarker(userDir), "x");
    Directory.CreateDirectory(gameDir);
    File.WriteAllText(Path.Combine(gameDir, "MelvorIdle2.x86_64"), "");
    string? plainProblem = null;
    try { Launcher.Start(fakeGame, hostFiles, store, modded: false).Dispose(); } catch (LaunchException e) { plainProblem = e.Message; }
    Check(plainProblem != null && (plainProblem.Contains("a backup was put back") || plainProblem.Contains("already running") || plainProblem.Contains("Steam is not running")), "launch: no start without mods while a restored backup waits for the cloud: " + plainProblem);
    File.Delete(GameInstall.RestoredMarker(userDir));
    File.Delete(Path.Combine(gameDir, "MelvorIdle2.x86_64"));

    // --- the registry, as a player's side sees it
    var answers = new Dictionary<string, (int Status, string Body)>();
    var registry = new RegistryClient("https://mods.example", new Answers(answers));
    string ModJson(string id, string version, string more = "") =>
        $$"""{ "id": "{{id}}", "name": "N {{id}}", "description": "d", "author": "tester", "tags": ["cheat"], "version": "{{version}}", "game": ">=1", "host": null, "dependencies": { "a.dep": "^1.0" }, "conflicts": [], "size": 12, "published": 1763700000, "downloads": 3, "license": "MIT", "source": "https://github.com/t/x", "page": "https://mods.example/m/{{id}}", "download": "https://mods.example/r/abcdefghjk/download"{{more}} }""";
    answers["/api/mods"] = (200, $$"""{ "mods": [ {{ModJson("r.one", "1.2.0")}}, {{ModJson("Not An Id", "1.0.0")}}, {{ModJson("r.elsewhere", "1.0.0").Replace("https://mods.example/r/", "https://evil.example/r/")}}, {{ModJson("r.two", "0.1.0-beta.1")}} ] }""");
    IReadOnlyList<RegistryMod> listed = registry.ListAsync().Result;
    Check(string.Join(" ", listed.Select(m => m.Id)) == "r.one r.two" && listed[0] is { Name: "N r.one", Author: "tester", Version: "1.2.0", Game: ">=1", Host: null, Size: 12, Downloads: 3, Reviewed: true, IsCheat: true }
        && listed[0].Dependencies["a.dep"] == "^1.0" && listed[0].SemVer.CompareTo(SemVer.Parse("1.1.9")) > 0, "registry: the list, without entries that aren't a mod or download from elsewhere");
    Check(registry.CodeOf("abcdefghjk") == "abcdefghjk" && registry.CodeOf(" https://mods.example/r/abcdefghjk ") == "abcdefghjk" && registry.CodeOf("https://mods.example/r/abcdefghjk/") == "abcdefghjk"
        && registry.CodeOf("https://evil.example/r/abcdefghjk") == null && registry.CodeOf("https://mods.example/m/a.b") == null && registry.CodeOf("abc") == null, "registry: a direct link is the registry's own, or the code alone");
    answers["/api/releases/abcdefghjk"] = (200, ModJson("r.link", "1.0.0", """, "reviewed": false"""));
    Check(registry.ReleaseAsync("abcdefghjk").Result is { Id: "r.link", Reviewed: false } && registry.ReleaseAsync("zzzzzzzzzz").Result == null && registry.ReleaseAsync("nope").Result == null, "registry: a release by its link is unreviewed unless the registry says otherwise");
    answers["/r/abcdefghjk/download"] = (200, "the archive");
    Check(System.Text.Encoding.UTF8.GetString(registry.DownloadAsync(listed[0]).Result) == "the archive", "registry: a download");
    answers.Remove("/r/abcdefghjk/download");
    string? RegistryProblem(Func<object?> ask) { try { ask(); return null; } catch (AggregateException e) when (e.InnerException is RegistryException inner) { return inner.Message; } }
    Check(RegistryProblem(() => registry.DownloadAsync(listed[0]).Result)?.Contains("not on the registry any more") == true, "registry: a download that was taken down says so");
    answers["/api/mods"] = (500, "");
    Check(RegistryProblem(() => registry.ListAsync().Result)?.Contains("answered 500") == true, "registry: an error is said");
    answers["/api/mods"] = (200, "<html>");
    Check(RegistryProblem(() => registry.ListAsync().Result)?.Contains("not JSON") == true, "registry: an answer that isn't JSON");
    answers["/api/mods"] = (0, "");
    Check(RegistryProblem(() => registry.ListAsync().Result)?.Contains("can't be reached") == true, "registry: out of reach");
    answers["/api/revocations"] = (200, takes.ToJson());
    Check(Revocations.Verified(registry.RevocationsAsync().Result, new[] { key.Public }).Entries.Count == 3, "registry: the revocation list");
    foreach (string address in new[] { "http://mods.example", "ftp://x", "nope" })
    {
        try { new RegistryClient(address).Dispose(); threw = false; } catch (RegistryException) { threw = true; }
        Check(threw, "registry: an address that isn't https is refused: " + address);
    }
    new RegistryClient("http://127.0.0.1:8787").Dispose();

    // --- a host fetched from the registry (Hosts.cs)
    byte[] HostArchive(string version, bool reviewed = true, string more = "", string id = ModStore.HostId, bool whole = true, SigningKey? with = null, string? manager = null)
    {
        string dir = Path.Combine(root, "host-src" + r++);
        Directory.CreateDirectory(Path.Combine(dir, "loader"));
        Directory.CreateDirectory(Path.Combine(dir, "preload", "linux-x64"));
        File.WriteAllText(Path.Combine(dir, "loader", "ModHost.Loader.dll"), "loader " + version);
        File.WriteAllText(Path.Combine(dir, "loader", "Umitoo.Api.dll"), "api");
        if (whole) File.WriteAllText(Path.Combine(dir, "preload", "linux-x64", "libmodhost.so"), "so");
        if (manager != null) File.WriteAllText(Path.Combine(dir, ManagerUpdate.FileName), manager);
        File.WriteAllText(Path.Combine(dir, "mod.json"), $$"""{ "schema": 1, "id": "{{id}}", "version": "{{version}}"{{more}} }""");
        Release made = Release.Make(Manifest.ReadDirectory(dir), reviewed);
        made.Sign(with ?? key);
        File.WriteAllText(Path.Combine(dir, Release.FileName), made.ToJson());
        string file = Path.Combine(root, "host" + r++ + ".zip");
        Package.Write(dir, file);
        return File.ReadAllBytes(file);
    }
    string hostsDir = Path.Combine(store.Root, "host");
    string HostNow() => store.Host(hostFiles) is var now && now.Fetched == null ? "beside" : now.Version.ToString();
    Check(hostFiles.Version == LoadPlan.HostVersion && hostFiles.Fetched == null && HostNow() == "beside", "host: the one beside the manager has the manager's version, and is used when nothing was fetched");
    HostFiles keptHost = store.KeepHost(HostArchive("9.1.0"), "9.1.0", hostFiles);
    Check(keptHost is { Problem: null } && keptHost.Version == SemVer.Parse("9.1.0") && keptHost.Home == Path.Combine(hostsDir, "9.1.0") && keptHost.Preload == Path.Combine(keptHost.Home, "preload", "linux-x64", "libmodhost.so")
        && HostNow() == "9.1.0", "host: a reviewed host release is kept, and is the one a start uses");
    Check(LoadPlan.Make(new[] { Mod("h.new", extra: """, "host": ">=9.1" """) }, null, hostVersion: store.Host(hostFiles).Version).Order.Count == 1
        && LoadPlan.Make(new[] { Mod("h.new", extra: """, "host": ">=9.1" """) }, null).Order.Count == 0, "host: a mod's host range is checked against the host that will run");
    Check(StoreProblem(() => store.KeepHost(HostArchive("9.2.0", reviewed: false), "9.2.0", hostFiles))?.Contains("not a reviewed release") == true, "host: an unreviewed one is never taken");
    Check(StoreProblem(() => store.KeepHost(HostArchive("9.2.0", id: "a.host"), "9.2.0", hostFiles))?.Contains("not a host release") == true, "host: a mod is not a host");
    Check(StoreProblem(() => store.KeepHost(HostArchive("9.3.0"), "9.2.0", hostFiles))?.Contains("is host 9.3.0, not 9.2.0") == true, "host: not the version the registry said");
    Check(StoreProblem(() => store.KeepHost(HostArchive("9.2.0", with: SigningKey.Generate()), "9.2.0", hostFiles))?.Contains("doesn't trust") == true, "host: signed by another key");
    Check(StoreProblem(() => store.KeepHost(HostArchive("9.2.0", whole: false), "9.2.0", hostFiles))?.Contains("preload") == true, "host: half a host");
    Check(StoreProblem(() => store.KeepHost(HostArchive("9.2.0", more: """, "host": ">=99" """), "9.2.0", hostFiles))?.Contains("needs manager >=99") == true, "host: one that needs a newer manager");
    Check(StoreProblem(() => store.KeepHost("not a zip"u8.ToArray(), "9.2.0", hostFiles))?.StartsWith("not a package") == true, "host: not an archive");
    Check(HostNow() == "9.1.0" && Directory.GetDirectories(hostsDir).Select(Path.GetFileName).SequenceEqual(new[] { "9.1.0" }), "host: a refused one leaves what is kept as it was");
    Check(StoreProblem(() => store.Install(HostArchive("9.1.0")))?.Contains("not a mod") == true && store.Installed().Find(ModStore.HostId) == null, "host: it can't be installed as a mod");
    store.KeepHost(HostArchive("0.0.1"), "0.0.1", hostFiles);
    Directory.Move(Path.Combine(hostsDir, "9.1.0"), Path.Combine(root, "host-aside"));
    Check(HostNow() == "beside", "host: one older than the one beside the manager is not used");
    Directory.Move(Path.Combine(root, "host-aside"), Path.Combine(hostsDir, "9.1.0"));

    // a first start with a fetched host is a trial
    string trialFile = Path.Combine(hostsDir, "trial");
    store.KeepHost(HostArchive("9.2.0"), "9.2.0", hostFiles);
    File.Delete(StartRecord.PathIn(userDir));
    store.HostStarting(store.Host(hostFiles), safe: false);
    Check(File.Exists(trialFile) && store.SettleHost(1)?.Contains("host 9.2.0 didn't get the game started") == true && store.HostIsBad(SemVer.Parse("9.2.0")) && HostNow() == "9.1.0" && !File.Exists(trialFile),
        "host trial: the game went down before the host's first line: given up on, and the one before it is used");
    store.HostStarting(store.Host(hostFiles), safe: true);
    Check(store.SettleHost(1) == null && HostNow() == "9.1.0", "host trial: in safe mode the host writes no record, so nothing is held against it");
    store.HostStarting(store.Host(hostFiles), safe: false);
    Check(store.SettleHost(0) == null && HostNow() == "9.1.0", "host trial: nor when the game closed cleanly");
    store.HostStarting(store.Host(hostFiles), safe: false);
    StartRecord.Begin(userDir, "9.1.0"); StartRecord.Step(userDir, "load a.b");
    Check(StartRecord.Read(userDir) is { Host: "9.1.0" } && store.SettleHost(1) == null && HostNow() == "9.1.0" && StartRecord.Failed(userDir) is { Mod: "a.b" }, "host trial: a start that failed while a mod was loading is the mod's, and stays a crash");
    store.HostStarting(store.Host(hostFiles), safe: false);
    StartRecord.Begin(userDir, "0.1.0");
    File.SetLastWriteTimeUtc(StartRecord.PathIn(userDir), DateTime.UtcNow.AddMinutes(-5));
    Check(store.SettleHost(0) == null && HostNow() == "9.1.0", "host trial: a record from an earlier start is not this one's");
    store.HostStarting(store.Host(hostFiles), safe: false);
    StartRecord.Begin(userDir, "9.1.0"); StartRecord.Step(userDir, "ready");
    Check(store.SettleHost(0) == null && HostNow() == "9.1.0", "host trial: the game got up");
    store.HostStarting(store.Host(hostFiles), safe: false);
    Check(!File.Exists(trialFile), "host trial: and after that a start is not a trial any more");
    store.KeepHost(HostArchive("9.3.0"), "9.3.0", hostFiles);
    store.HostStarting(store.Host(hostFiles), safe: false);
    StartRecord.Begin(userDir, "9.3.0");
    Check(store.SettleHost(null)?.Contains("host 9.3.0") == true && HostNow() == "9.1.0" && StartRecord.Failed(userDir) == null && StartRecord.Read(userDir) is { Closed: true },
        "host trial: a start that ended between mods before the game was up is the host's, and is not counted as a crash");
    store.HostStarting(hostFiles, safe: false);
    Check(!File.Exists(trialFile) && store.SettleHost(1) == null, "host trial: the host beside the manager is never on trial");
    File.Delete(StartRecord.PathIn(userDir));

    // changed on disk, the newest three, and revoked
    store.KeepHost(HostArchive("9.4.0"), "9.4.0", hostFiles);
    Check(HostNow() == "9.4.0" && string.Join(" ", Directory.GetDirectories(hostsDir).Select(Path.GetFileName).OrderBy(d => d, StringComparer.Ordinal)) == "9.2.0 9.3.0 9.4.0", "host: the three newest are kept");
    store.KeepHost(HostArchive("9.1.0"), "9.1.0", hostFiles);
    Check(!Directory.Exists(Path.Combine(hostsDir, "9.1.0")), "host: (an older one than those is not)");
    store.KeepHost(HostArchive("9.5.0"), "9.5.0", hostFiles);
    File.AppendAllText(Path.Combine(hostsDir, "9.5.0", "loader", "ModHost.Loader.dll"), "!");
    Check(HostNow() == "9.4.0", "host: one changed on disk is passed over");
    Revocations hostRevoked = Revocations.Make(1900000001, new[] { new Revocation(false, ModStore.HostId, "9.4.0", "broke saves") });
    hostRevoked.Sign(key);
    Check(store.KeepRevocations(hostRevoked.ToJson()) && HostNow() == "beside", "host: a revoked one is not used, nor a bad one, nor a changed one: back to the one beside the manager");

    // the registry's side of it
    var hostAnswers = new Dictionary<string, (int Status, string Body)>();
    var hostFilesServed = new Dictionary<string, byte[]>();
    var hostRegistry = new RegistryClient("https://mods.example", new Answers(hostAnswers, hostFilesServed));
    Check(hostRegistry.HostAsync().Result == null && HostUpdate.FetchAsync(hostRegistry, store, hostFiles).Result == null, "host update: a registry with no host release");
    hostAnswers["/api/host"] = (200, ModJson("r.one", "9.9.0"));
    Check(RegistryProblem(() => hostRegistry.HostAsync().Result)?.Contains("is not one") == true, "host update: the registry's host must be the host");
    hostAnswers["/api/host"] = (200, ModJson(ModStore.HostId, "9.3.0"));
    Check(HostUpdate.FetchAsync(hostRegistry, store, hostFiles).Result == null, "host update: a version that was given up on is not fetched again");
    hostAnswers["/api/host"] = (200, ModJson(ModStore.HostId, "9.8.0").Replace("\"host\": null", "\"host\": \">=99\""));
    Check(HostUpdate.FetchAsync(hostRegistry, store, hostFiles).Result == null, "host update: nor one that says it needs a newer manager");
    hostAnswers["/api/host"] = (200, ModJson(ModStore.HostId, "9.9.0"));
    Check(HostUpdate.TryFetchAsync(hostRegistry, store, hostFiles).Result?.Contains("not updated") == true && HostNow() == "beside", "host update: a download that fails is said, and nothing changes");
    hostFilesServed["/r/abcdefghjk/download"] = HostArchive("9.9.0");
    Check(HostUpdate.TryFetchAsync(hostRegistry, store, hostFiles).Result == "host 9.9.0 is ready for the next start" && HostNow() == "9.9.0", "host update: a newer host is fetched and kept for the next start");
    Check(HostUpdate.FetchAsync(hostRegistry, store, hostFiles).Result == null, "host update: and not fetched twice");
    Environment.SetEnvironmentVariable("UMITOO_HOST_UPDATES", "0");
    hostAnswers["/api/host"] = (200, ModJson(ModStore.HostId, "9.9.1"));
    Check(HostNow() == "beside" && HostUpdate.FetchAsync(hostRegistry, store, hostFiles).Result == null, "host update: switched off, it is the host beside the manager and nothing is asked");
    Environment.SetEnvironmentVariable("UMITOO_HOST_UPDATES", null);

    // a host that was given up on, tried again
    Check(string.Join(" ", store.BadHosts(hostFiles)) == "9.3.0 9.2.0", "bad hosts: the ones given up on, newest first: " + string.Join(" ", store.BadHosts(hostFiles)));
    store.ForgiveHost(SemVer.Parse("9.3.0"));
    Check(!store.HostIsBad(SemVer.Parse("9.3.0")) && store.HostIsBad(SemVer.Parse("9.2.0")) && string.Join(" ", store.BadHosts(hostFiles)) == "9.2.0", "bad hosts: one let off is not held back any more, the other still is");
    store.KeepHost(HostArchive("9.9.3"), "9.9.3", hostFiles);
    store.HostStarting(store.Host(hostFiles), safe: false);
    Check(store.SettleHost(1) != null && HostNow() == "9.9.0", "bad hosts: (9.9.3 fails its trial)");
    store.ForgiveHost(SemVer.Parse("9.9.3"));
    store.HostStarting(store.Host(hostFiles), safe: false);
    Check(HostNow() == "9.9.3" && File.Exists(trialFile), "bad hosts: let off, it is the one a start uses, and on trial again");
    File.Delete(trialFile);

    // --- the manager replacing itself (ManagerUpdate.cs)
    const string rid = "linux-x64";
    SemVer newer = SemVer.Parse("9.9.5");
    string ManagerJson(string version = "9.9.5", string? url = null, string hash = "", long size = 10, string system = rid) =>
        $$"""{ "version": "{{version}}", "packages": { "{{system}}": { "url": "{{url ?? ManagerUpdate.UrlOf(SemVer.Parse(version), rid)}}", "sha256": "{{(hash == "" ? new string('a', 64) : hash)}}", "size": {{size}} } } }""";
    ManagerPackage? Says(string json)
    {
        string dir = Path.Combine(root, "says" + r++);
        Directory.CreateDirectory(dir);
        File.WriteAllText(Path.Combine(dir, ManagerUpdate.FileName), json);
        return ManagerUpdate.Read(dir, newer, rid);
    }
    Check(Says(ManagerJson()) is { Size: 10, RuntimeId: rid, Top: "umitoo-9.9.5-linux-x64" } said && said.Url == "https://github.com/aevv/melvor/releases/download/v9.9.5/umitoo-9.9.5-linux-x64.tar.gz", "manager update: what a host release says of the manager");
    Check(Says(ManagerJson(version: "9.9.6")) == null && Says(ManagerJson(url: "https://example.org/umitoo-9.9.5-linux-x64.tar.gz")) == null && Says(ManagerJson(url: ManagerUpdate.UrlOf(SemVer.Parse("9.9.6"), rid))) == null,
        "manager update: only the manager of the host's own version, at that tag's own address");
    Check(Says(ManagerJson(hash: "xyz")) == null && Says(ManagerJson(hash: new string('A', 64))) == null && Says(ManagerJson(size: 0)) == null && Says(ManagerJson(size: ManagerUpdate.MaxDownload + 1)) == null
        && Says(ManagerJson(system: "win-x64")) == null && Says("[]") == null && Says("not json") == null, "manager update: a hash, a size or a system that can't be right is nothing");
    Check(ManagerUpdate.Read(Path.Combine(root, "nowhere"), newer, rid) == null, "manager update: a host release that says nothing");

    store.KeepHost(HostArchive("9.9.5", manager: ManagerJson()), "9.9.5", hostFiles);
    Check(HostNow() == "9.9.5" && store.ManagerOffer(hostFiles, rid) == null, "manager update: not offered from a host nobody has started yet");
    store.HostStarting(store.Host(hostFiles), safe: false);
    StartRecord.Begin(userDir, "9.9.5"); StartRecord.Step(userDir, "ready");
    Check(store.SettleHost(0) == null && store.ManagerOffer(hostFiles, rid) is { } offered && offered.Version == newer, "manager update: offered once that host has got the game up here");
    Check(store.ManagerOffer(hostFiles, null) == null && store.ManagerOffer(hostFiles, "osx-arm64") == null, "manager update: not on a system it has no package for");
    File.AppendAllText(Path.Combine(hostsDir, "9.9.5", ManagerUpdate.FileName), " ");
    Check(store.ManagerOffer(hostFiles, rid) == null, "manager update: the file is one of the signed ones: changed on disk, it is not believed");
    File.Delete(StartRecord.PathIn(userDir));

    if (OperatingSystem.IsLinux())
    {
        const UnixFileMode runs = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute, unrunnable = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        // launcher: what the package's umitoo-manager does when it is started
        byte[] Tar(string top, string launcher, Action<System.Formats.Tar.TarWriter>? more = null, bool whole = true)
        {
            using var bytes = new MemoryStream();
            using (var zipped = new System.IO.Compression.GZipStream(bytes, System.IO.Compression.CompressionLevel.Fastest, leaveOpen: true))
            using (var tar = new System.Formats.Tar.TarWriter(zipped, System.Formats.Tar.TarEntryFormat.Gnu))
            {
                void Entry(string name, string text, UnixFileMode mode) =>
                    tar.WriteEntry(new System.Formats.Tar.GnuTarEntry(System.Formats.Tar.TarEntryType.RegularFile, name) { Mode = mode, DataStream = new MemoryStream(System.Text.Encoding.UTF8.GetBytes(text)) });
                tar.WriteEntry(new System.Formats.Tar.GnuTarEntry(System.Formats.Tar.TarEntryType.Directory, top + "/"));
                Entry(top + "/umitoo-manager", launcher, runs);
                Entry(top + "/manager/umitoo-manager", "new manager", runs);
                Entry(top + "/loader/ModHost.Loader.dll", "new loader", unrunnable);
                Entry(top + "/loader/Umitoo.Api.dll", "new api", unrunnable);
                if (whole) Entry(top + "/preload/libmodhost.so", "new so", unrunnable);
                more?.Invoke(tar);
            }
            return bytes.ToArray();
        }
        var served = new Dictionary<string, byte[]>();
        var github = new Answers(new Dictionary<string, (int, string)>(), served);
        ManagerPackage Package(byte[] archive, long? size = null)
        {
            served[new Uri(ManagerUpdate.UrlOf(newer, rid)).AbsolutePath] = archive;
            return new ManagerPackage(newer, rid, ManagerUpdate.UrlOf(newer, rid), Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(archive)), size ?? archive.Length);
        }
        string? UpdateProblem(Action act)
        {
            try { act(); return null; }
            catch (UpdateException e) { return e.Message; }
            catch (AggregateException e) when (e.InnerException is UpdateException u) { return u.Message; }
        }
        const string top = "umitoo-9.9.5-linux-x64";
        // the new manager, as far as the swap can tell: it clears .update when it is up
        const string works = "#!/bin/sh\ncd \"$(dirname \"$0\")\"\nrm -rf .update\necho new >> ran\n";
        byte[] wholeTar = Tar(top, works);
        string got = Path.Combine(root, "got.tar.gz");
        ManagerUpdate.DownloadAsync(Package(wholeTar), got, github).Wait();
        Check(File.ReadAllBytes(got).SequenceEqual(wholeTar), "manager update: the file that was signed for is kept");
        Check(UpdateProblem(() => ManagerUpdate.DownloadAsync(Package(wholeTar) with { Sha256 = new string('0', 64) }, got, github).Wait())?.Contains("not the file") == true && !File.Exists(got), "manager update: another file is thrown away");
        Check(UpdateProblem(() => ManagerUpdate.DownloadAsync(Package(wholeTar, wholeTar.Length - 1), got, github).Wait())?.Contains("bigger") == true && !File.Exists(got), "manager update: nor one bigger than was signed for");
        served.Clear();
        Check(UpdateProblem(() => ManagerUpdate.DownloadAsync(Package(wholeTar) with { Url = "https://github.com/gone" }, got, github).Wait())?.Contains("404") == true, "manager update: a download that isn't there");

        string Unpacked(byte[] archive)
        {
            string file = Path.Combine(root, "tar" + r++), dir = Path.Combine(root, "untar" + r++);
            File.WriteAllBytes(file, archive);
            ManagerUpdate.Unpack(file, Package(archive), dir);
            return dir;
        }
        string untarred = Unpacked(wholeTar);
        Check(File.ReadAllText(Path.Combine(untarred, "loader", "ModHost.Loader.dll")) == "new loader" && (File.GetUnixFileMode(Path.Combine(untarred, "umitoo-manager")) & UnixFileMode.UserExecute) != 0
            && (File.GetUnixFileMode(Path.Combine(untarred, "loader", "Umitoo.Api.dll")) & UnixFileMode.UserExecute) == 0, "manager update: untarred without its top directory, a program still a program");
        string outside = Path.Combine(root, "outside");
        foreach ((string what, byte[] archive) in new (string, byte[])[]
        {
            ("another top directory", Tar("umitoo-1.0.0-linux-x64", works)),
            ("a path that leaves", Tar(top, works, t => t.WriteEntry(new System.Formats.Tar.GnuTarEntry(System.Formats.Tar.TarEntryType.RegularFile, top + "/../outside") { DataStream = new MemoryStream(new byte[1]) }))),
            ("a link", Tar(top, works, t => t.WriteEntry(new System.Formats.Tar.GnuTarEntry(System.Formats.Tar.TarEntryType.SymbolicLink, top + "/link") { LinkName = outside }))),
            ("a file beside the top directory", Tar(top, works, t => t.WriteEntry(new System.Formats.Tar.GnuTarEntry(System.Formats.Tar.TarEntryType.RegularFile, "loose") { DataStream = new MemoryStream(new byte[1]) }))),
            ("the same file twice", Tar(top, works, t => t.WriteEntry(new System.Formats.Tar.GnuTarEntry(System.Formats.Tar.TarEntryType.RegularFile, top + "/umitoo-manager") { DataStream = new MemoryStream(new byte[1]) }))),
            ("half a manager", Tar(top, works, whole: false)),
            ("not an archive", "nothing like one"u8.ToArray()),
        })
        {
            string before = string.Join(",", Directory.GetFileSystemEntries(root).Where(e => Path.GetFileName(e).StartsWith("untar")).OrderBy(e => e));
            Check(UpdateProblem(() => Unpacked(archive)) != null && !File.Exists(outside) && before == string.Join(",", Directory.GetFileSystemEntries(root).Where(e => Path.GetFileName(e).StartsWith("untar")).OrderBy(e => e)),
                "manager update: refused, and nothing left behind: " + what);
        }

        // the swap: an installed0, the new one staged beside it, and the script that changes them over
        string Install(string name)
        {
            string at = Path.Combine(root, name);
            foreach (string dir in new[] { "manager", "loader", "preload" }) Directory.CreateDirectory(Path.Combine(at, dir));
            File.WriteAllText(Path.Combine(at, "umitoo-manager"), "#!/bin/sh\ncd \"$(dirname \"$0\")\"\necho old >> ran\n");
            File.SetUnixFileMode(Path.Combine(at, "umitoo-manager"), runs);
            foreach (string file in new[] { "manager/umitoo-manager", "loader/ModHost.Loader.dll", "loader/Umitoo.Api.dll", "preload/libmodhost.so", "manager/only-in-old.dll" }) File.WriteAllText(Path.Combine(at, file), "old");
            return at;
        }
        int Gone()
        {
            using var done = System.Diagnostics.Process.Start("/bin/true")!;
            done.WaitForExit();
            return done.Id;
        }
        void Swap(string at)
        {
            using var swap = System.Diagnostics.Process.Start(ManagerUpdate.Swap(at, Gone(), wait: 3))!;
            swap.WaitForExit();
        }
        string installed0 = Install("install");
        Check(ManagerUpdate.InstallHome(Path.Combine(installed0, "manager")) == installed0 && ManagerUpdate.InstallHome(Path.Combine(root, "store")) == null && ManagerUpdate.InstallHome(Path.Combine(installed0, "loader")) == null,
            "manager update: only a packaged installed0 is one to replace");
        ManagerUpdate.StageAsync(Package(wholeTar), installed0, github).Wait();
        Check(File.ReadAllText(Path.Combine(installed0, "loader", "ModHost.Loader.dll")) == "old" && File.Exists(Path.Combine(installed0, ".update", "new", "umitoo-manager")) && !File.Exists(Path.Combine(installed0, ".update", "download")),
            "manager update: staged beside the installed0, which is not touched yet");
        Swap(installed0);
        for (int i = 0; i < 50 && !File.Exists(Path.Combine(installed0, "ran")); i++) System.Threading.Thread.Sleep(100);
        Check(File.ReadAllText(Path.Combine(installed0, "ran")) == "new\n" && File.ReadAllText(Path.Combine(installed0, "manager", "umitoo-manager")) == "new manager" && File.ReadAllText(Path.Combine(installed0, "preload", "libmodhost.so")) == "new so"
            && !File.Exists(Path.Combine(installed0, "manager", "only-in-old.dll")) && !Directory.Exists(Path.Combine(installed0, ".update")) && ManagerUpdate.Finish(installed0) == null,
            "manager update: swapped in, the new manager started, and nothing of the old one left");

        string unlucky = Install("unlucky");
        ManagerUpdate.StageAsync(Package(Tar(top, "#!/bin/sh\nexit 1\n")), unlucky, github).Wait();
        Swap(unlucky);
        Check(File.ReadAllText(Path.Combine(unlucky, "ran")) == "old\n" && File.ReadAllText(Path.Combine(unlucky, "manager", "umitoo-manager")) == "old" && File.Exists(Path.Combine(unlucky, "manager", "only-in-old.dll"))
            && File.ReadAllText(Path.Combine(unlucky, "loader", "ModHost.Loader.dll")) == "old", "manager update: a new manager that doesn't start is taken out again, and the old one started");
        Check(ManagerUpdate.Finish(unlucky)?.Contains("did not start") == true && !Directory.Exists(Path.Combine(unlucky, ".update")) && ManagerUpdate.Finish(unlucky) == null, "manager update: and the old one says so, once");
        Check(UpdateProblem(() => ManagerUpdate.StageAsync(Package(wholeTar) with { Sha256 = new string('0', 64) }, unlucky, github).Wait()) != null && File.ReadAllText(Path.Combine(unlucky, "manager", "umitoo-manager")) == "old",
            "manager update: a download that is refused leaves the installed0 alone");
    }

    // --- the uninstall (Uninstall.cs)
    {
        string unRoot = Path.Combine(root, "un-store"), unUser = Path.Combine(root, "un-user"), unHome = Path.Combine(root, "un-home");
        var un = new ModStore(unRoot, unUser, new[] { key.Public });
        void Put(params string[] files)
        {
            foreach (string f in files)
            {
                Directory.CreateDirectory(Path.GetDirectoryName(f)!);
                File.WriteAllText(f, "x");
            }
        }
        void Fill() => Put(Path.Combine(unRoot, "mods", "a.b", "mod.json"), Path.Combine(unRoot, "off", "c.d", "mod.json"), Path.Combine(unRoot, "host", "state"), Path.Combine(unRoot, "logs", "game.log"),
            Path.Combine(unRoot, "profile"), Path.Combine(unRoot, "profiles", "default.json"), Path.Combine(unRoot, "profiles", "test.json"), Path.Combine(unRoot, "profiles", "test", "user", "save"),
            Path.Combine(unRoot, "backups", "one", "save"), Path.Combine(unRoot, "removed", "gone", "save"), Path.Combine(unRoot, "mine.txt"),
            Path.Combine(unUser, "umitoo", "mods", "a.b", "settings.json"), Path.Combine(unUser, "umitoo", "revocations.json"), Path.Combine(unUser, "steam", "1", "saves", "save_a.sav"),
            Path.Combine(unHome, "umitoo-manager"), Path.Combine(unHome, "manager", "umitoo-manager"), Path.Combine(unHome, "loader", "x.dll"), Path.Combine(unHome, "preload", "libmodhost.so"), Path.Combine(unHome, "LICENSE"));
        Fill();
        string Rel(IEnumerable<string> paths) => string.Join(" ", paths.Select(p => Path.GetRelativePath(root, p).Replace('\\', '/')));
        UninstallPlan careful = un.Uninstall(unHome, saves: false, gameRunning: false);
        Check(careful.Blocker == null && Rel(careful.Keep) == "un-store/profiles/test un-store/backups un-store/removed", "uninstall: the copies of the saves are kept: " + Rel(careful.Keep));
        Check(Rel(careful.Remove) == "un-store/mods un-store/off un-store/host un-store/logs un-store/profile un-store/profiles/default.json un-store/profiles/test.json un-user/umitoo un-home/manager un-home/loader un-home/preload un-home/umitoo-manager un-home/LICENSE",
            "uninstall: what is deleted, each thing by its name: " + Rel(careful.Remove));
        Check(un.Uninstall(null, false, false) is { } notPackaged && notPackaged.Remove.All(p => !p.StartsWith(unHome)) && notPackaged.Notes.Any(n => n.Contains("not a packaged install")), "uninstall: a manager that isn't a packaged installed0 is left where it is");
        Check(un.Uninstall(unHome, false, gameRunning: true).Blocker?.Contains("running") == true && StoreProblem(() => Uninstaller.Run(un.Uninstall(unHome, false, true)))?.Contains("running") == true && Directory.Exists(Path.Combine(unRoot, "mods")),
            "uninstall: not while the game runs");
        Put(GameInstall.RestoredMarker(unUser));
        Check(un.Uninstall(unHome, true, false).Blocker?.Contains("Steam Cloud") == true, "uninstall: nor while a backup that was put back waits for the cloud");
        File.Delete(GameInstall.RestoredMarker(unUser));
        Check(Uninstaller.Run(careful).Count == 0 && !Directory.Exists(unHome) && !Directory.Exists(Path.Combine(unUser, "umitoo")) && File.Exists(Path.Combine(unUser, "steam", "1", "saves", "save_a.sav"))
            && string.Join(" ", Directory.GetFileSystemEntries(unRoot).Select(Path.GetFileName).OrderBy(n => n, StringComparer.Ordinal)) == "backups mine.txt profiles removed"
            && File.Exists(Path.Combine(unRoot, "profiles", "test", "user", "save")) && !File.Exists(Path.Combine(unRoot, "profiles", "test.json")),
            "uninstall: gone, with the game's saves, the copies and a file that isn't ours left");
        Fill();
        Put(Path.Combine(unHome, "notes.txt"));
        Check(Uninstaller.Run(un.Uninstall(unHome, saves: true, gameRunning: false)).Count == 0 && string.Join(" ", Directory.GetFileSystemEntries(unRoot).Select(Path.GetFileName)) == "mine.txt"
            && string.Join(" ", Directory.GetFileSystemEntries(unHome).Select(Path.GetFileName)) == "notes.txt", "uninstall: with the copies too, nothing of ours is left, and nothing else is taken");
        File.Delete(Path.Combine(unRoot, "mine.txt"));
        Fill();
        File.Delete(Path.Combine(unRoot, "mine.txt"));
        Check(Uninstaller.Run(un.Uninstall(unHome, saves: true, gameRunning: false)).Count == 0 && !Directory.Exists(unRoot) && Directory.Exists(unHome), "uninstall: a directory of ours goes when that leaves it empty, and stays when it doesn't");
        Check(un.Uninstall(null, true, false).Remove.Count == 0, "uninstall: and then there is nothing to delete");
    }

    // --- a new mod's project (Template.cs)
    {
        string made = Path.Combine(root, "made", "my-mod");
        string? TemplateProblem(string id, string dir, GameInstall? game = null)
        {
            try { Template.Create(id, dir, game, Path.Combine(root, "home", "loader")); return null; }
            catch (TemplateException e) { return e.Message; }
        }
        Check(TemplateProblem("Not An Id", made)?.Contains("not a mod id") == true && !Directory.Exists(made), "template: an id that isn't one");
        Check(TemplateProblem("aevv.my-mod", made, new GameInstall(gameDir, Path.Combine(gameDir, "data"), SemVer.Parse("26724394"))) == null
            && string.Join(" ", Directory.GetFiles(made).Select(Path.GetFileName).OrderBy(n => n, StringComparer.Ordinal)) == ".gitignore Mod.cs MyMod.csproj mod.json umitoo.local.props"
            && File.ReadAllText(Path.Combine(made, "mod.json")) is var project && project.Contains("\"id\": \"aevv.my-mod\"") && project.Contains("\"name\": \"My Mod\"") && project.Contains("\"game\": \"26724394\"")
            && project.Contains($"\"host\": \">={LoadPlan.HostVersion.Major}.{LoadPlan.HostVersion.Minor}\"")
            && File.ReadAllText(Path.Combine(made, Template.LocalProps)).Contains(Path.Combine(root, "home", "loader")), "template: a project for this game build and this host");
        Check(TemplateProblem("aevv.my-mod", made)?.Contains("not empty") == true, "template: never over what is there");
        Check(TemplateProblem("aevv.other", Path.Combine(root, "made", "other")) == null && !File.Exists(Path.Combine(root, "made", "other", Template.LocalProps)) && !File.ReadAllText(Path.Combine(root, "made", "other", "mod.json")).Contains("\"game\""),
            "template: without the game, no game range and no paths");
        Check(Template.DisplayName("aevv.my-first-mod") == "My First Mod" && Template.CodeName("aevv.3d-view") == "Mod3dView", "template: names from an id");
    }
}
finally
{
    if (Directory.Exists(root)) Directory.Delete(root, recursive: true);
}

Console.WriteLine(failed == 0 ? $"ok: {passed} checks" : $"{failed} FAILED, {passed} passed");
return failed == 0 ? 0 : 1;

/// <summary>A registry that isn't there: answers by path. Status 0 is "can't be reached".</summary>
sealed class Answers(Dictionary<string, (int Status, string Body)> answers, Dictionary<string, byte[]>? files = null) : System.Net.Http.HttpMessageHandler
{
    protected override System.Threading.Tasks.Task<System.Net.Http.HttpResponseMessage> SendAsync(System.Net.Http.HttpRequestMessage request, System.Threading.CancellationToken cancel)
    {
        if (files != null && files.TryGetValue(request.RequestUri!.AbsolutePath, out byte[]? bytes))
            return System.Threading.Tasks.Task.FromResult(new System.Net.Http.HttpResponseMessage(System.Net.HttpStatusCode.OK) { Content = new System.Net.Http.ByteArrayContent(bytes) });
        if (!answers.TryGetValue(request.RequestUri!.AbsolutePath, out var answer)) answer = (404, "");
        if (answer.Status == 0) throw new System.Net.Http.HttpRequestException("no route to host");
        return System.Threading.Tasks.Task.FromResult(new System.Net.Http.HttpResponseMessage((System.Net.HttpStatusCode)answer.Status) { Content = new System.Net.Http.StringContent(answer.Body) });
    }
}
