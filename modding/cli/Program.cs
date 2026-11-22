// umitoo: the author's command line.
//
//   umitoo new <owner.name> [dir]    a new mod project (default dir: the name)
//   umitoo build [dir]               build it into <dir>/bin/mod and check its mod.json. A
//                                    directory with a mod.json and no .csproj is a mod with
//                                    no code (shaders, packs, data): its files are copied
//   umitoo run [dir] [--with <mod dir>]… [-- <engine args>]
//                                    build it and start the game with it, in the test
//                                    profile (its own saves; the real ones are not touched)
//   umitoo pack [dir] [--key <key file> [--reviewed]]
//                                    build it and write its archive, <dir>/bin/<id>-<version>.zip:
//                                    what is sent to the registry. With --key the archive
//                                    is a signed release, as the registry would send it out
//   umitoo keygen <key file>         a new signing key (keep the file to yourself)
//   umitoo sign <mod dir> --key <key file> [--reviewed]
//                                    write release.json into a built mod's directory: every
//                                    file's hash, signed. Stands in for the registry until
//                                    there is one; without --reviewed it says "unreviewed"
//   umitoo verify <mod dir> [--trust <public key or key file>]… [--revocations <file>]
//                                    check a mod's directory the way the host does at every start,
//                                    against a revocation list too when one is given
//   umitoo revocations <file> [--trust <public key or key file>]…
//                                    check a revocation list (core/Revocations.cs) and say what
//                                    it revokes. The registry's is at <registry>/api/revocations
//   umitoo revocations --make <file> --key <key file> [--issued <unix seconds>] [<what>:<id>:<version>:<reason>]…
//                                    write a signed list, what being release or review. For
//                                    the host's own checks: the registry writes the real one
//   umitoo login | logout | whoami   sign in to the registry with GitHub (cli/Registry.cs)
//   umitoo publish [dir] [--commit <hash>] [--dirty]
//                                    build it, pack it and send it to the registry with the
//                                    commit it was built from. It goes into the review queue
//                                    and gets a direct link that installs it as unreviewed.
//                                    mod.json needs a license and a source (a GitHub
//                                    repository); the directory must be a clean git checkout
//                                    (--dirty sends it anyway, --commit names the commit)
//   umitoo where                     what was found on this machine
//
// A host only loads a release signed by a key it trusts (core/Release.cs), or anything
// at all in developer mode, which `run` switches on. The host trusts the registry's
// key only: `verify --trust` is how to see a key of your own pass.
//
// It finds the game through Steam (core/GameInstall.cs; MELVOR_DIR overrides) and the
// host beside itself: <home>/cli/umitoo.dll, <home>/loader/, <home>/launch.sh, where
// <home> is UMITOO_HOME or the directory above this program. modding/build.sh lays
// that out under build/modhost; the manager looks for the same layout (core/Launcher.cs).
//
// `run` hands over to <home>/launch.sh (Linux only for now: modding/run-stock.sh).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using Umitoo;
using Umitoo.Cli;

try
{
    return args.Length == 0 ? Usage() : args[0] switch
    {
        "new" => New(args[1..]),
        "build" => Build(args[1..]) == null ? 1 : 0,
        "run" => Run(args[1..]),
        "pack" => Pack(args[1..]),
        "keygen" => Keygen(args[1..]),
        "sign" => Sign(args[1..]),
        "verify" => Verify(args[1..]),
        "revocations" => RevocationList(args[1..]),
        "login" => Login(args[1..]),
        "logout" => Logout(args[1..]),
        "whoami" => WhoAmI(args[1..]),
        "publish" => Publish(args[1..]),
        "where" => Where(),
        _ => Usage(),
    };
}
catch (Exception p) when (p is Problem or KeyException or ReleaseException or ManifestException)
{
    Console.Error.WriteLine("umitoo: " + (p is ManifestException ? Manifest.FileName + ": " : "") + p.Message);
    return 1;
}

static int Usage()
{
    Console.Error.WriteLine("""
        umitoo new <owner.name> [dir]   a new mod project
        umitoo build [dir]              build it into <dir>/bin/mod and check its mod.json
        umitoo run [dir] [--with <mod dir>]… [-- <engine args>]
                                        build it and start the game with it, in the test profile
        umitoo pack [dir] [--key <key file> [--reviewed]]
                                        build it and write its archive (signed, with --key)
        umitoo keygen <key file>        a new signing key
        umitoo sign <mod dir> --key <key file> [--reviewed]
                                        write a signed release.json into a built mod
        umitoo verify <mod dir> [--trust <public key or key file>]… [--revocations <file>]
                                        check a mod the way the host does
        umitoo revocations <file> [--trust <public key or key file>]…
                                        check a revocation list and say what it revokes
        umitoo login | logout | whoami  sign in to the registry with GitHub
        umitoo publish [dir] [--commit <hash>] [--dirty]
                                        build it and send it to the registry for review
        umitoo where                    what was found on this machine
        """);
    return 2;
}

static string Home()
{
    string home = Environment.GetEnvironmentVariable("UMITOO_HOME") is { Length: > 0 } given
        ? given
        : Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, ".."));
    if (!File.Exists(Path.Combine(home, "loader", "Umitoo.Api.dll")))
        throw new Problem($"the mod host is not in {home} (no loader/Umitoo.Api.dll): set UMITOO_HOME");
    return home;
}

static GameInstall Game() => GameInstall.Find()
    ?? throw new Problem("the game was not found through Steam: set MELVOR_DIR to its directory");

static int Where()
{
    GameInstall? game = GameInstall.Find();
    Console.WriteLine("game        " + (game?.Directory ?? "not found (set MELVOR_DIR)"));
    if (game != null)
    {
        Console.WriteLine("assemblies  " + game.DataDirectory);
        Console.WriteLine("build       " + (game.Build?.Major.ToString() ?? "unknown"));
    }
    Console.WriteLine("user data   " + GameInstall.UserDirectory());
    Console.WriteLine("host        " + Home() + "  (" + LoadPlan.HostVersion + ")");
    return game == null ? 1 : 0;
}

static int New(string[] args)
{
    if (args.Length is 0 or > 2) return Usage();
    string id = args[0];
    string directory = Path.GetFullPath(args.Length > 1 ? args[1] : id.Split('.').Last());
    if (Directory.Exists(directory) && Directory.EnumerateFileSystemEntries(directory).Any())
        throw new Problem($"{directory} is not empty");

    // the manifest reader's own rules decide whether the id is one
    try
    {
        Manifest.Parse($$"""{ "schema": 1, "id": {{System.Text.Json.JsonSerializer.Serialize(id)}}, "version": "0.1.0" }""", ".");
    }
    catch (ManifestException)
    {
        throw new Problem($"'{id}' is not a mod id: it must be owner.name in a-z, 0-9 and '-'");
    }

    GameInstall? game = GameInstall.Find();
    string display = string.Join(' ', id.Split('.').Last().Split('-').Where(p => p != "").Select(p => char.ToUpperInvariant(p[0]) + p[1..]));
    string host = $"{LoadPlan.HostVersion.Major}.{LoadPlan.HostVersion.Minor}";
    Dictionary<string, string> files = Template.Files(id, display, id.Split('.')[0], game?.Build?.Major.ToString(), host);

    Directory.CreateDirectory(directory);
    foreach ((string name, string text) in files) File.WriteAllText(Path.Combine(directory, name), text);
    if (game != null) WriteProps(directory, game);
    Console.WriteLine($"made {directory}");
    if (game == null) Console.WriteLine("the game was not found, so mod.json has no `game` range: set MELVOR_DIR before building");
    Console.WriteLine("next: umitoo run " + Path.GetRelativePath(Environment.CurrentDirectory, directory));
    return 0;
}

static void WriteProps(string directory, GameInstall game)
{
    string path = Path.Combine(directory, Template.LocalProps);
    string text = Template.Props(game.DataDirectory, Path.Combine(Home(), "loader"));
    if (!File.Exists(path) || File.ReadAllText(path) != text) File.WriteAllText(path, text);
}

// Builds the project in a directory; returns the built mod's manifest, or null when
// the build or its mod.json failed (already reported).
static Manifest? Build(string[] args)
{
    string directory = Path.GetFullPath(args.Length > 0 ? args[0] : ".");
    string[] projects = Directory.Exists(directory) ? Directory.GetFiles(directory, "*.csproj") : Array.Empty<string>();
    bool plain = projects.Length == 0 && File.Exists(Path.Combine(directory, Manifest.FileName));
    if (projects.Length != 1 && !plain) throw new Problem($"{directory} must hold one .csproj, or a {Manifest.FileName} for a mod with no code (found {projects.Length} projects)");

    string output = Path.Combine(directory, "bin", "mod");
    if (Directory.Exists(output)) Directory.Delete(output, recursive: true);
    if (plain) CopyPlain(directory, output);
    else
    {
        WriteProps(directory, Game());
        // the dotnet this program is running on, so there is one SDK to have
        string dotnet = Path.GetFileNameWithoutExtension(Environment.ProcessPath) == "dotnet" ? Environment.ProcessPath! : "dotnet";
        int code = Start(dotnet, new[] { "build", projects[0], "-c", "Release", "-o", output, "--nologo", "-v", "q", "-clp:NoSummary" });
        if (code != 0) return null;
    }

    try
    {
        Manifest manifest = Manifest.ReadDirectory(output);
        if (manifest.Kind != ModKind.Schema1) throw new ManifestException("no mod.json with \"schema\": 1 in the build output");
        Console.WriteLine($"built {manifest.Id} {manifest.DisplayVersion} in {output}");
        return manifest;
    }
    catch (ManifestException e)
    {
        Console.Error.WriteLine("umitoo: mod.json: " + e.Message);
        return null;
    }
}

// A mod with no code is its directory as it is, without what isn't part of the mod:
// anything hidden (.git, .gitignore), bin and obj, key files and umitoo's own props.
static void CopyPlain(string directory, string output)
{
    foreach (string file in Directory.EnumerateFiles(directory, "*", SearchOption.AllDirectories))
    {
        string path = Path.GetRelativePath(directory, file);
        string[] parts = path.Split(Path.DirectorySeparatorChar);
        if (parts.Any(p => p.StartsWith('.')) || parts[0] is "bin" or "obj" || path.EndsWith(".key") || path == Template.LocalProps) continue;
        string to = Path.Combine(output, path);
        Directory.CreateDirectory(Path.GetDirectoryName(to)!);
        File.Copy(file, to);
    }
}

static int Run(string[] args)
{
    var with = new List<string>();
    var engine = new List<string>();
    string? directory = null;
    for (int i = 0; i < args.Length; i++)
    {
        if (args[i] == "--") { engine.AddRange(args[(i + 1)..]); break; }
        if (args[i] == "--with" && i + 1 < args.Length) with.Add(Path.GetFullPath(args[++i]));
        else if (directory == null && !args[i].StartsWith('-')) directory = args[i];
        else return Usage();
    }
    directory = Path.GetFullPath(directory ?? ".");

    string launcher = Path.Combine(Home(), "launch.sh");
    if (OperatingSystem.IsWindows() || !File.Exists(launcher))
        throw new Problem("starting the game is only set up on Linux so far (no launch.sh in " + Home() + ")");
    Manifest? manifest = Build(new[] { directory });
    if (manifest == null) return 1;

    // a mods directory holding just this mod and the ones asked for, as links
    string mods = Path.Combine(directory, "obj", "umitoo-mods");
    if (Directory.Exists(mods)) Directory.Delete(mods, recursive: true);
    Directory.CreateDirectory(mods);
    Directory.CreateSymbolicLink(Path.Combine(mods, manifest.Id), manifest.Directory);
    foreach (string other in with)
    {
        if (!Directory.Exists(other)) throw new Problem($"--with {other}: no such directory");
        Directory.CreateSymbolicLink(Path.Combine(mods, "with-" + Path.GetFileName(Path.TrimEndingDirectorySeparator(other))), other);
    }

    Console.WriteLine("starting the game in the test profile");
    // developer mode: a mod being worked on is not a signed release
    return Start(launcher, engine.Prepend("--profile"), ("MODHOST_MODS", mods), ("MODHOST_DEV", "1"));
}

// --key <file>, --reviewed, --trust <key>… and one plain argument, in any order
static (string? Directory, SigningKey? Key, bool Reviewed, List<PublicKey> Trust)? Options(string[] args, bool trust = false)
{
    string? directory = null;
    SigningKey? key = null;
    bool reviewed = false;
    var trusted = new List<PublicKey>();
    for (int i = 0; i < args.Length; i++)
    {
        if (args[i] == "--key" && !trust && i + 1 < args.Length) key = ReadKey(args[++i]);
        else if (args[i] == "--reviewed" && !trust) reviewed = true;
        else if (args[i] == "--trust" && trust && i + 1 < args.Length)
        {
            string given = args[++i];
            trusted.Add(File.Exists(given) ? ReadKey(given).Public : PublicKey.Parse(given));
        }
        else if (directory == null && !args[i].StartsWith('-')) directory = args[i];
        else return null;
    }
    if (reviewed && key == null) return null;
    return (directory, key, reviewed, trusted);
}

static SigningKey ReadKey(string path) => File.Exists(path)
    ? SigningKey.Parse(File.ReadAllText(path))
    : throw new Problem($"no key file at {path}");

static Manifest BuiltMod(string directory)
{
    Manifest manifest = Manifest.ReadDirectory(directory);
    return manifest.Kind == ModKind.Schema1 ? manifest : throw new Problem($"{directory} has no mod.json with \"schema\": 1");
}

static void WriteRelease(Manifest manifest, SigningKey key, bool reviewed)
{
    Release release = Release.Make(manifest, reviewed);
    release.Sign(key);
    File.WriteAllText(Path.Combine(manifest.Directory, Release.FileName), release.ToJson());
    Console.WriteLine($"signed {manifest.Id} {manifest.DisplayVersion} as {(reviewed ? "reviewed" : "unreviewed")}: " +
        $"{release.Files.Count} file{(release.Files.Count == 1 ? "" : "s")}, key {key.Public.Id}");
}

static int Keygen(string[] args)
{
    if (args.Length != 1) return Usage();
    string path = Path.GetFullPath(args[0]);
    if (File.Exists(path)) throw new Problem($"{path} is already there, and a key is never written over");
    SigningKey key = SigningKey.Generate();
    key.Save(path);
    Console.WriteLine($"made {path}  (a secret: not for git, not for anyone else)");
    Console.WriteLine("public key  " + key.Public.Text);
    Console.WriteLine("key id      " + key.Public.Id);
    return 0;
}

static int Sign(string[] args)
{
    if (Options(args) is not { Directory: { } directory, Key: { } key } options) return Usage();
    WriteRelease(BuiltMod(Path.GetFullPath(directory)), key, options.Reviewed);
    return 0;
}

static int Verify(string[] args)
{
    string? listPath = null;
    int at = Array.IndexOf(args, "--revocations");
    if (at >= 0)
    {
        if (at + 1 >= args.Length) return Usage();
        listPath = args[at + 1];
        args = args.Where((_, i) => i != at && i != at + 1).ToArray();
    }
    if (Options(args, trust: true) is not { Directory: { } directory } options) return Usage();
    Manifest manifest = Manifest.ReadDirectory(Path.GetFullPath(directory));
    List<PublicKey> keys = TrustedKeys.Registry.Concat(options.Trust).ToList();
    Revocations? revoked = listPath == null ? null : ReadRevocations(listPath, keys);
    ReleaseCheck check = Release.Check(manifest, keys, revoked);
    Console.WriteLine($"{manifest.Id} {manifest.DisplayVersion}: " + check.State switch
    {
        ReleaseState.None => $"no {Release.FileName}: loads in developer mode only",
        ReleaseState.Bad => $"FAILED: {check.Problem}",
        ReleaseState.Revoked => $"REVOKED by the registry: {check.Problem}",
        _ => $"{check.Label}, signed by {check.KeyId}, every file as signed" + (check.Note == null ? "" : $" ({check.Note})"),
    });
    return check.Verified ? 0 : 1;
}

static Revocations ReadRevocations(string path, IEnumerable<PublicKey> keys)
{
    if (!File.Exists(path)) throw new Problem($"no revocation list at {path}");
    try
    {
        return Revocations.Verified(File.ReadAllText(path), keys);
    }
    catch (RevocationsException e)
    {
        throw new Problem($"{path}: {e.Message}");
    }
}

static int RevocationList(string[] args)
{
    if (args.Length > 0 && args[0] == "--make") return MakeRevocations(args[1..]);
    if (Options(args, trust: true) is not { Directory: { } path } options) return Usage();
    Revocations list = ReadRevocations(path, TrustedKeys.Registry.Concat(options.Trust));
    Console.WriteLine($"signed by {list.KeyId}, as of {list.IssuedAt:yyyy-MM-dd HH:mm} UTC, {list.Entries.Count} entr{(list.Entries.Count == 1 ? "y" : "ies")}");
    foreach (Revocation e in list.Entries) Console.WriteLine($"  {(e.ReviewOnly ? "review " : "release")}  {e.Id} {e.Version}  {e.Reason}");
    return 0;
}

static int MakeRevocations(string[] args)
{
    string? path = null;
    SigningKey? key = null;
    long issued = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
    var entries = new List<Revocation>();
    for (int i = 0; i < args.Length; i++)
    {
        if (args[i] == "--key" && i + 1 < args.Length) key = ReadKey(args[++i]);
        else if (args[i] == "--issued" && i + 1 < args.Length && long.TryParse(args[++i], out long given)) issued = given;
        else if (path == null && !args[i].StartsWith('-')) path = args[i];
        else if (args[i].Split(':', 4) is [("release" or "review") and var what, var id, var version, var reason]) entries.Add(new Revocation(what == "review", id, version, reason));
        else return Usage();
    }
    if (path == null || key == null) return Usage();
    try
    {
        Revocations list = Revocations.Make(issued, entries);
        list.Sign(key);
        File.WriteAllText(path, list.ToJson());
    }
    catch (RevocationsException e)
    {
        throw new Problem(e.Message);
    }
    Console.WriteLine($"wrote {path}: {entries.Count} entr{(entries.Count == 1 ? "y" : "ies")}, key {key.Public.Id}");
    return 0;
}

static int Pack(string[] args)
{
    if (Options(args) is not { } options) return Usage();
    string directory = Path.GetFullPath(options.Directory ?? ".");
    Manifest? manifest = Build(new[] { directory });
    if (manifest == null) return 1;
    if (options.Key != null) WriteRelease(manifest, options.Key, options.Reviewed);

    string archive = Path.Combine(directory, "bin", Package.FileName(manifest));
    string[] files = Package.Write(manifest.Directory, archive);
    foreach (string file in files)
        Console.WriteLine($"  {Release.Hash(File.ReadAllBytes(Path.Combine(manifest.Directory, file)))[..16]}  {file}");
    Console.WriteLine($"packed {archive}  ({new FileInfo(archive).Length:N0} bytes, sha-256 {Release.Hash(File.ReadAllBytes(archive))})");
    if (options.Key == null) Console.WriteLine($"not signed: it has no {Release.FileName}, so a host loads it in developer mode only");
    return 0;
}

static int Login(string[] args)
{
    if (args.Length != 0) return Usage();
    var registry = new Registry();
    Console.WriteLine($"signing in to {registry.Url} with GitHub");
    Console.WriteLine($"signed in as {registry.Login()}");
    return 0;
}

static int Logout(string[] args)
{
    if (args.Length != 0) return Usage();
    var registry = new Registry();
    registry.Logout();
    Console.WriteLine($"signed out of {registry.Url}");
    return 0;
}

static int WhoAmI(string[] args)
{
    if (args.Length != 0) return Usage();
    var registry = new Registry();
    string? login = registry.WhoAmI();
    Console.WriteLine(login == null ? $"not signed in to {registry.Url}" : $"{login} at {registry.Url}");
    return login == null ? 1 : 0;
}

static int Publish(string[] args)
{
    string? directory = null, commit = null;
    bool dirty = false;
    for (int i = 0; i < args.Length; i++)
    {
        if (args[i] == "--commit" && i + 1 < args.Length) commit = args[++i];
        else if (args[i] == "--dirty") dirty = true;
        else if (directory == null && !args[i].StartsWith('-')) directory = args[i];
        else return Usage();
    }
    directory = Path.GetFullPath(directory ?? ".");
    var registry = new Registry();
    if (registry.Session() == null) throw new Problem("not signed in: run umitoo login");

    // before the build, so what it writes can't make the checkout look changed
    commit ??= Commit(directory, dirty);
    Manifest? manifest = Build(new[] { directory });
    if (manifest == null) return 1;
    string archive = Path.Combine(directory, "bin", Package.FileName(manifest));
    string[] files = Package.Write(manifest.Directory, archive);
    Console.WriteLine($"sending {manifest.Id} {manifest.DisplayVersion} to {registry.Url}  ({files.Length} file{(files.Length == 1 ? "" : "s")}, {new FileInfo(archive).Length:N0} bytes, commit {commit[..Math.Min(12, commit.Length)]})");

    (bool isNew, string state, string link) = registry.Publish(archive, commit);
    Console.WriteLine(isNew ? "sent: it is in the review queue" : $"already there ({state})");
    Console.WriteLine("direct link  " + link);
    if (state != "approved") Console.WriteLine("until it is reviewed, the link installs it as an unreviewed mod, with a warning");
    return 0;
}

// The commit a mod directory is at, for the reviewer to read the source beside the package.
static string Commit(string directory, bool dirty)
{
    (int code, string head) = Capture("git", "-C", directory, "rev-parse", "HEAD");
    if (code != 0) throw new Problem($"{directory} is not in a git repository with a commit: publishing needs the commit the mod was built from (or --commit <hash>)");
    (_, string changes) = Capture("git", "-C", directory, "status", "--porcelain", "--", ".");
    if (changes.Trim() != "" && !dirty)
        throw new Problem("there are changes that aren't committed, so the commit wouldn't be what is sent: commit them, or pass --dirty");
    return head.Trim();
}

static (int Code, string Output) Capture(string program, params string[] arguments)
{
    var info = new ProcessStartInfo(program) { UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true };
    foreach (string a in arguments) info.ArgumentList.Add(a);
    try
    {
        using Process process = Process.Start(info) ?? throw new Problem("could not start " + program);
        string output = process.StandardOutput.ReadToEnd();
        process.StandardError.ReadToEnd();
        process.WaitForExit();
        return (process.ExitCode, output);
    }
    catch (System.ComponentModel.Win32Exception)
    {
        return (-1, "");
    }
}

static int Start(string program, IEnumerable<string> arguments, params (string Name, string Value)[] environment)
{
    var info = new ProcessStartInfo(program) { UseShellExecute = false };
    foreach (string a in arguments) info.ArgumentList.Add(a);
    foreach ((string name, string value) in environment) info.Environment[name] = value;
    using Process process = Process.Start(info) ?? throw new Problem("could not start " + program);
    process.WaitForExit();
    return process.ExitCode;
}

internal sealed class Problem(string message) : Exception(message);
