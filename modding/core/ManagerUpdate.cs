// The manager updating itself. A fetched host is a fix to what goes into the game; this
// is the other half, a newer manager (the window, and the host that lies beside it).
//
// Where the news comes from: a host release may hold manager.json, written when the
// release is built for a tag (modding/package.sh host, in CI):
//   { "version": "0.7.1",
//     "packages": { "linux-x64": { "url": "<the tag's file on GitHub Releases>",
//                                  "sha256": "<hex>", "size": <bytes> } } }
// It is a file of the host release like any other, so the registry's signature covers
// it, and it is only read from a host that has passed every check a start makes
// (ModStore.ManagerOffer in Hosts.cs) and has got the game up on this machine. Nothing
// about a manager is believed from anywhere else: the registry's signature is the one
// thing trusted, as it is for mods and hosts.
//
// What it points at is the package the release workflow attached to that tag. The
// address must be exactly that tag's file for this system (UrlOf), and what comes
// down must have the size and the SHA-256 the signed file says, or it is thrown away.
//
// Only a packaged manager updates itself (InstallHome: the layout package.sh makes, on
// Linux), and only when asked to in the window. The steps:
//   <home>/.update/download   the archive, checked as it is written
//   <home>/.update/new/       unpacked: plain files and directories only, under the
//                             archive's one top directory, with a cap on both counts
//   <home>/.update/swap.sh    run as the window closes: waits for it to be gone, moves
//                             each part of the old install into .update/old and the
//                             new one into its place, and starts the new manager
//   <home>/.update/old/       what to go back to. The new manager clears .update when
//                             its window is up (Finish); if it is gone again before
//                             that, the script puts the old parts back and starts those
// <home> itself keeps its path, so Steam's launch option goes on working.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Formats.Tar;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace Umitoo;

public sealed class UpdateException(string message) : Exception(message);

/// <summary>A manager's package for one system, as a signed host release describes it.</summary>
public sealed record ManagerPackage(SemVer Version, string RuntimeId, string Url, string Sha256, long Size)
{
    /// <summary>The one directory its archive holds.</summary>
    public string Top => $"umitoo-{Version}-{RuntimeId}";
}

public static class ManagerUpdate
{
    public const string FileName = "manager.json";
    /// <summary>Where the packages are, and the page a player is sent to.</summary>
    public const string Releases = "https://github.com/aevv/melvor/releases";
    public const long MaxDownload = 300L << 20;
    private const long MaxUnpacked = 1L << 30;
    private const int MaxFiles = 4000;
    private const string Work = ".update";

    /// <summary>The system this manager can update itself on, as package.sh names it; null elsewhere.</summary>
    public static string? RuntimeId => OperatingSystem.IsLinux() && RuntimeInformation.ProcessArchitecture == Architecture.X64 ? "linux-x64" : null;

    /// <summary>The only address a package of that version for that system may have.</summary>
    public static string UrlOf(SemVer version, string runtimeId) => $"{Releases}/download/v{version}/umitoo-{version}-{runtimeId}.tar.gz";

    /// <summary>
    /// What a host release's directory says of the manager of its version, for one
    /// system. Null when it says nothing, or anything that can't be right. The caller
    /// has checked the directory as a release (the file is one of the signed ones).
    /// </summary>
    public static ManagerPackage? Read(string hostDirectory, SemVer hostVersion, string runtimeId)
    {
        try
        {
            string file = Path.Combine(hostDirectory, FileName);
            if (!File.Exists(file) || new FileInfo(file).Length > 64 << 10) return null;
            using JsonDocument doc = JsonDocument.Parse(File.ReadAllText(file));
            JsonElement root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return null;
            if (!root.TryGetProperty("version", out JsonElement v) || v.ValueKind != JsonValueKind.String || v.GetString() != hostVersion.ToString()) return null;
            if (!root.TryGetProperty("packages", out JsonElement packages) || packages.ValueKind != JsonValueKind.Object) return null;
            if (!packages.TryGetProperty(runtimeId, out JsonElement p) || p.ValueKind != JsonValueKind.Object) return null;
            string? url = p.TryGetProperty("url", out JsonElement u) && u.ValueKind == JsonValueKind.String ? u.GetString() : null;
            string? hash = p.TryGetProperty("sha256", out JsonElement h) && h.ValueKind == JsonValueKind.String ? h.GetString() : null;
            long size = p.TryGetProperty("size", out JsonElement s) && s.ValueKind == JsonValueKind.Number && s.TryGetInt64(out long n) ? n : 0;
            if (url != UrlOf(hostVersion, runtimeId)) return null;
            if (hash == null || hash.Length != 64 || !hash.All(c => c is (>= '0' and <= '9') or (>= 'a' and <= 'f'))) return null;
            if (size <= 0 || size > MaxDownload) return null;
            return new ManagerPackage(hostVersion, runtimeId, url, hash, size);
        }
        catch (Exception e) when (e is JsonException or IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    /// <summary>
    /// The directory of a packaged install this program is running from (the layout
    /// modding/package.sh makes for Linux), or null: a build in the repository, or a
    /// host pointed at with UMITOO_HOME, is not something to replace.
    /// </summary>
    public static string? InstallHome(string? baseDirectory = null)
    {
        if (baseDirectory == null && Environment.GetEnvironmentVariable("UMITOO_HOME") is { Length: > 0 }) return null;
        string program = Path.GetFullPath(baseDirectory ?? AppContext.BaseDirectory).TrimEnd(Path.DirectorySeparatorChar);
        string home = Path.GetDirectoryName(program)!;
        return Path.GetFileName(program) == "manager" && IsInstall(home) ? home : null;
    }

    private static readonly string[] s_parts = { "umitoo-manager", "manager/umitoo-manager", "loader/ModHost.Loader.dll", "loader/Umitoo.Api.dll", "preload/libmodhost.so" };

    private static bool IsInstall(string home) => s_parts.All(p => File.Exists(Path.Combine(home, p.Replace('/', Path.DirectorySeparatorChar))));

    /// <summary>Fetches a package into a file, which is only left there when it is the one that was signed for.</summary>
    public static async Task DownloadAsync(ManagerPackage package, string file, HttpMessageHandler? handler = null, CancellationToken cancel = default)
    {
        try
        {
            using HttpClient http = handler == null ? new HttpClient() : new HttpClient(handler, disposeHandler: false);
            http.Timeout = TimeSpan.FromMinutes(10);
            http.DefaultRequestHeaders.UserAgent.ParseAdd("umitoo-manager/" + LoadPlan.HostVersion);
            using HttpResponseMessage response = await http.GetAsync(package.Url, HttpCompletionOption.ResponseHeadersRead, cancel);
            if (!response.IsSuccessStatusCode) throw new UpdateException($"the download answered {(int)response.StatusCode}");
            using IncrementalHash hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            long total = 0;
            Directory.CreateDirectory(Path.GetDirectoryName(file)!);
            await using (Stream from = await response.Content.ReadAsStreamAsync(cancel))
            await using (FileStream to = new(file, FileMode.Create, FileAccess.Write))
            {
                var buffer = new byte[81920];
                int read;
                while ((read = await from.ReadAsync(buffer, cancel)) > 0)
                {
                    total += read;
                    if (total > package.Size) throw new UpdateException("the download is bigger than the release says");
                    hash.AppendData(buffer, 0, read);
                    await to.WriteAsync(buffer.AsMemory(0, read), cancel);
                }
            }
            if (total != package.Size || Convert.ToHexStringLower(hash.GetHashAndReset()) != package.Sha256)
                throw new UpdateException("the download is not the file the release was signed for");
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException or IOException or UnauthorizedAccessException or UpdateException)
        {
            try { File.Delete(file); } catch (Exception d) when (d is IOException or UnauthorizedAccessException) { }
            throw e as UpdateException ?? new UpdateException(e is TaskCanceledException ? "the download took too long" : "the download failed: " + e.Message);
        }
    }

    /// <summary>
    /// Unpacks a package's archive into a directory that doesn't exist yet, without its
    /// top directory. Throws UpdateException, leaving nothing behind, when the archive
    /// holds anything but files and directories under that one directory, or is not a
    /// whole install.
    /// </summary>
    public static void Unpack(string archiveFile, ManagerPackage package, string directory)
    {
        directory = Path.GetFullPath(directory);
        if (Directory.Exists(directory)) throw new UpdateException($"{directory} is in the way");
        Directory.CreateDirectory(directory);
        try
        {
            using FileStream file = File.OpenRead(archiveFile);
            using var unzipped = new GZipStream(file, CompressionMode.Decompress);
            using var tar = new TarReader(unzipped);
            long total = 0;
            int files = 0;
            var buffer = new byte[81920];
            while (tar.GetNextEntry() is { } entry)
            {
                if (entry.EntryType is TarEntryType.GlobalExtendedAttributes or TarEntryType.ExtendedAttributes) continue;
                string name = entry.Name.TrimEnd('/');
                string[] parts = name.Split('/');
                if (parts[0] != package.Top || name.Contains('\\') || parts.Any(p => p is "" or "." or ".."))
                    throw new UpdateException($"a name that can't be in the package: {entry.Name}");
                bool isDirectory = entry.EntryType == TarEntryType.Directory;
                if (parts.Length == 1 && isDirectory) continue;
                string target = Path.GetFullPath(Path.Combine(directory, Path.Combine(parts[1..])));
                if (parts.Length == 1 || !target.StartsWith(directory + Path.DirectorySeparatorChar, StringComparison.Ordinal))
                    throw new UpdateException($"a name that can't be in the package: {entry.Name}");
                if (isDirectory) { Directory.CreateDirectory(target); continue; }
                if (entry.EntryType is not (TarEntryType.RegularFile or TarEntryType.V7RegularFile) || entry.DataStream == null)
                    throw new UpdateException($"not a plain file: {entry.Name}");
                if (++files > MaxFiles) throw new UpdateException($"more than {MaxFiles} files");
                Directory.CreateDirectory(Path.GetDirectoryName(target)!);
                using (FileStream to = new(target, FileMode.CreateNew, FileAccess.Write))
                {
                    int read;
                    while ((read = entry.DataStream.Read(buffer, 0, buffer.Length)) > 0)
                    {
                        total += read;
                        if (total > MaxUnpacked) throw new UpdateException($"more than {MaxUnpacked >> 20} MB unpacked");
                        to.Write(buffer, 0, read);
                    }
                }
                // the one thing kept of a mode: whether the file can be run
                if (!OperatingSystem.IsWindows() && (entry.Mode & UnixFileMode.UserExecute) != 0)
                    File.SetUnixFileMode(target, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute | UnixFileMode.GroupRead | UnixFileMode.GroupExecute | UnixFileMode.OtherRead | UnixFileMode.OtherExecute);
            }
            if (!IsInstall(directory)) throw new UpdateException("the package is not a whole manager");
        }
        catch (Exception e) when (e is UpdateException or InvalidDataException or IOException or UnauthorizedAccessException or EndOfStreamException or FormatException)
        {
            try { Directory.Delete(directory, recursive: true); } catch (Exception d) when (d is IOException or UnauthorizedAccessException) { }
            throw e as UpdateException ?? new UpdateException("not a package: " + e.Message);
        }
    }

    /// <summary>
    /// Fetches and unpacks a package beside the install it will replace, ready for Swap.
    /// Nothing of the install is touched. Throws UpdateException.
    /// </summary>
    public static async Task StageAsync(ManagerPackage package, string home, HttpMessageHandler? handler = null, CancellationToken cancel = default)
    {
        string work = Path.Combine(home, Work);
        try
        {
            if (Directory.Exists(work)) Directory.Delete(work, recursive: true);
            Directory.CreateDirectory(work);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            throw new UpdateException($"{home} can't be written to, so the manager can't replace itself: get the new one from {Releases}");
        }
        string archive = Path.Combine(work, "download");
        await DownloadAsync(package, archive, handler, cancel);
        await Task.Run(() => Unpack(archive, package, Path.Combine(work, "new")), cancel);
        File.Delete(archive);
        File.WriteAllText(Path.Combine(work, "swap.sh"), SwapScript.ReplaceLineEndings("\n"));
    }

    /// <summary>
    /// How to start the script that swaps a staged update in once the process `pid` is
    /// gone, and starts the new manager. wait: the seconds the new manager has to get its
    /// window up before the old one is put back. Nothing is started here.
    /// </summary>
    public static ProcessStartInfo Swap(string home, int pid, int wait = 20)
    {
        var info = new ProcessStartInfo { FileName = "/bin/sh", WorkingDirectory = home, UseShellExecute = false };
        foreach (string arg in new[] { Path.Combine(home, Work, "swap.sh"), home, pid.ToString(), wait.ToString() }) info.ArgumentList.Add(arg);
        return info;
    }

    /// <summary>
    /// Called by a manager whose window is up: clears what an update left beside it,
    /// which is also what tells the swap script that this one works. Returns what to tell
    /// the player when the update before this start did not take, else null. Never throws.
    /// </summary>
    public static string? Finish(string? home)
    {
        if (home == null) return null;
        string work = Path.Combine(home, Work);
        try
        {
            if (!Directory.Exists(work)) return null;
            string log = Path.Combine(work, "log");
            bool failed = File.Exists(log) && File.ReadAllText(log).Contains(Failed, StringComparison.Ordinal);
            Directory.Delete(work, recursive: true);
            return failed ? "the new manager did not start, so this is the one before it again" : null;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    private const string Failed = "umitoo: put back";

    // Kept to what every sh has. `back` undoes as much as was done.
    private const string SwapScript = """
        #!/bin/sh
        # Written by the mod manager to replace itself with the version unpacked in
        # .update/new (core/ManagerUpdate.cs in the source has the whole story).
        home="$1"; pid="$2"; wait="${3:-20}"
        cd "$home" || exit 1
        exec >.update/log 2>&1 </dev/null
        while kill -0 "$pid" 2>/dev/null; do sleep 1; done

        back() {
          for path in .update/old/*; do
            [ -e "$path" ] || continue
            name="${path##*/}"
            rm -rf "./$name"
            mv "$path" "./$name"
          done
          echo "umitoo: put back ($1)"
          exec ./umitoo-manager
        }

        mkdir -p .update/old || exit 1
        for path in .update/new/*; do
          [ -e "$path" ] || continue
          name="${path##*/}"
          if [ -e "./$name" ]; then mv "./$name" ".update/old/$name" || back "the old $name would not move"; fi
          mv "$path" "./$name" || back "the new $name would not move"
        done

        ./umitoo-manager &
        new=$!
        n=0
        while [ "$n" -lt "$wait" ]; do
          sleep 1
          n=$((n + 1))
          # the new manager clears .update once its window is up
          [ -d .update/old ] || exit 0
          kill -0 "$new" 2>/dev/null || break
        done
        [ -d .update/old ] || exit 0
        kill -0 "$new" 2>/dev/null && exit 0
        back "the new manager closed before its window was up"

        """;
}
