// A mod's archive: a zip of its directory (mod.json, the assembly, packs…, and
// release.json once it has one), which is what is sent to the registry and what a
// player's manager downloads. `umitoo pack` writes one.
//
// The same files always give the same archive bytes on one machine: entries in
// ordinal order of their paths, one fixed date, no owner or mode from the disk.
// Nothing relies on that across machines (the compressor may differ): what is
// compared and signed is each file's hash, in release.json.
//
// Extract is the only way an archive from outside becomes files: every entry's path
// must be one a release may list (Release.IsPath: relative, nothing that leaves the
// directory), no path twice (in any letter case, for systems that don't tell them
// apart), a cap on the number of files and on the bytes written, and only plain files
// are ever made: no links, no modes from the archive. The rules are the registry's own
// for an upload (site/src/mods/zip.js and registry.js), with room for release.json.
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;

namespace Umitoo;

public sealed class PackageException(string message) : Exception(message);

public static class Package
{
    /// <summary>The registry's 256 files a package, and the release.json it adds.</summary>
    public const int MaxFiles = 257;
    /// <summary>The registry's 32 MB unpacked, and room for release.json.</summary>
    public const long MaxUnpacked = (32L << 20) + (1L << 20);
    /// <summary>The most a download may be: the registry takes 8 MB, and adds release.json.</summary>
    public const int MaxArchive = (8 << 20) + (1 << 20);

    /// <summary>
    /// Unpacks an archive into a directory that doesn't exist yet (or is empty) and
    /// returns the paths written. Throws PackageException, leaving nothing behind, when
    /// the archive breaks a rule in this file's header.
    /// </summary>
    public static string[] Extract(Stream archive, string directory)
    {
        directory = Path.GetFullPath(directory);
        if (Directory.Exists(directory) && Directory.GetFileSystemEntries(directory).Length > 0)
            throw new PackageException($"{directory} is not empty");
        Directory.CreateDirectory(directory);
        try
        {
            using var zip = new ZipArchive(archive, ZipArchiveMode.Read);
            var files = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var directories = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var written = new List<string>();
            long total = 0;
            var buffer = new byte[81920];
            foreach (ZipArchiveEntry entry in zip.Entries)
            {
                string path = entry.FullName;
                if (path.EndsWith('/') && entry.Length == 0) continue; // a directory
                if (!Release.IsPath(path)) throw new PackageException($"a file's name can't be in a package: {path}");
                // the same path twice, or a file where another entry needs a directory
                if (!files.Add(path) || directories.Contains(path)) throw new PackageException($"two entries for one path: {path}");
                for (int slash = path.IndexOf('/'); slash >= 0; slash = path.IndexOf('/', slash + 1))
                {
                    if (files.Contains(path[..slash])) throw new PackageException($"two entries for one path: {path[..slash]}");
                    directories.Add(path[..slash]);
                }
                if (written.Count + 1 > MaxFiles) throw new PackageException($"more than {MaxFiles} files");
                if (entry.Length > MaxUnpacked - total) throw new PackageException($"more than {MaxUnpacked >> 20} MB unpacked");

                string target = Path.GetFullPath(Path.Combine(directory, path.Replace('/', Path.DirectorySeparatorChar)));
                if (!target.StartsWith(directory + Path.DirectorySeparatorChar, StringComparison.Ordinal))
                    throw new PackageException($"a file's name can't be in a package: {path}");
                Directory.CreateDirectory(Path.GetDirectoryName(target)!);
                using Stream from = entry.Open();
                using FileStream to = new(target, FileMode.CreateNew, FileAccess.Write);
                // counted as it is written: what an entry says of its size is not believed
                int read;
                while ((read = from.Read(buffer, 0, buffer.Length)) > 0)
                {
                    total += read;
                    if (total > MaxUnpacked) throw new PackageException($"more than {MaxUnpacked >> 20} MB unpacked");
                    to.Write(buffer, 0, read);
                }
                written.Add(path);
            }
            if (written.Count == 0) throw new PackageException("the archive has no files");
            return written.ToArray();
        }
        catch (Exception e) when (e is PackageException or InvalidDataException or IOException or UnauthorizedAccessException or NotSupportedException)
        {
            try { Directory.Delete(directory, recursive: true); } catch (IOException) { }
            throw e as PackageException ?? new PackageException("not a package: " + e.Message);
        }
    }

    private static readonly DateTimeOffset s_date = new(2000, 1, 1, 0, 0, 0, TimeSpan.Zero);

    /// <summary>"aevv.speed-1.2.0.zip"</summary>
    public static string FileName(Manifest manifest) => $"{manifest.Id}-{manifest.DisplayVersion}.zip";

    /// <summary>Writes the archive of a mod directory; returns the paths in it.</summary>
    public static string[] Write(string directory, string archivePath)
    {
        var paths = Release.FilesIn(directory);
        if (File.Exists(Path.Combine(directory, Release.FileName))) paths.Add(Release.FileName);
        paths.Sort(StringComparer.Ordinal);

        using FileStream stream = File.Create(archivePath);
        using var zip = new ZipArchive(stream, ZipArchiveMode.Create);
        foreach (string path in paths)
        {
            if (!Release.IsPath(path)) throw new ReleaseException($"a file's name can't be in a package: {path}");
            ZipArchiveEntry entry = zip.CreateEntry(path, CompressionLevel.SmallestSize);
            entry.LastWriteTime = s_date;
            entry.ExternalAttributes = 0;
            using Stream to = entry.Open();
            using FileStream from = File.OpenRead(Path.Combine(directory, path));
            from.CopyTo(to);
        }
        return paths.ToArray();
    }
}
