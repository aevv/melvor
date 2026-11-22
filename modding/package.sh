#!/usr/bin/env bash
# Builds what a player downloads: the mod manager with its own copy of .NET (nothing
# to install first) and the host it starts the game with, in one archive.
#
#   package.sh <runtime id> …     linux-x64  win-x64  osx-arm64  osx-x64
#   package.sh --all              all four
#   package.sh host               the host alone, as a release for the registry (on Linux)
#
# Out, under build/package:
#   umitoo-<host version>-<runtime id>.tar.gz   (Linux; .zip for the others)
#   host/ and umitoo-host-<host version>.zip    the host release, as a directory and packed
#   SHA256SUMS                                   a line per archive built
#
# The host release is what a manager fetches when the registry has a newer host than the
# one it came with (core/Hosts.cs has the layout and the rules): mod.json with the id
# umitoo.host, loader/ and preload/linux-x64/. Publishing one is the registry keeper's,
# and then approving it in the review queue, which is what sends it to players. So a
# host fix is: raise HostVersion (core/LoadPlan.cs), commit, tag it, and when the
# release workflow has built it, modding/publish-host.sh <tag> (CI's build, checked
# against its attestation), then approve. Without a tag: package.sh host and
# modding/umitoo publish build/package/host. No release.json is written here: that is
# the registry's.
#
# Built for a tag (UMITOO_RELEASE_TAG=v<version>, which the workflow sets) after the
# Linux package, the host release also gets manager.json: the address, size and SHA-256
# of that package on the tag's GitHub Release. It is how a manager learns there is a
# newer manager and what file to believe (core/ManagerUpdate.cs). It is left out of any
# other build, since the hash of a package built here is not the released one's.
#
# What is in one (the layout core/Launcher.cs looks for: the host is used where it
# lies, in the directory above the manager's program):
#   umitoo-<version>-<runtime id>/
#     umitoo-manager        Linux: a script that starts manager/umitoo-manager, so there
#                           is one path to give Steam ("<here>/umitoo-manager --play # %command%")
#     manager/              the manager, self-contained
#     loader/               the host: what the game loads (ModHost.Loader, Umitoo.Api, …)
#     preload/              Linux: libmodhost.so and engine-table.txt, the way in
#                           (the manager uses this host until it has fetched a newer one)
#     LICENSE, NOTICE.md    when the repo has them
# macOS gets Umitoo.app instead: Contents/MacOS is manager/, Contents/loader the host.
#
# .NET builds all four from any one system, with two things to know:
# - the host is built against GodotSharp: the installed game's own copy when the game
#   is there, the same version from NuGet when it isn't (api/Umitoo.Api.csproj);
# - a macOS program built on Linux is not signed at all, and an Apple Silicon Mac
#   refuses to run one. The macOS archives are only good when built on macOS (the SDK
#   signs there). Built here they show the layout and nothing more.
# Only the Linux archive starts the game with mods (Launcher.Unsupported).
#
# The author's command line (modding/cli) is not in it: it needs the .NET SDK and, for
# `umitoo run`, this repo's scripts.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
out="$root/build/package"

dotnet() { if command -v mise >/dev/null; then mise exec -- dotnet "$@"; else command dotnet "$@"; fi; }

[[ $# -gt 0 ]] || { sed -n '2,9p' "$0" | sed 's/^# \?//' >&2; exit 2; }
rids=("$@")
[[ "$1" == "--all" ]] && rids=(linux-x64 win-x64 osx-arm64 osx-x64)
# the oldest manager a host release built here works with: what it is started with
# (core/Launcher.cs) and what it leaves for the manager to read (core/StartRecord.cs).
# Raise it when the host starts needing something of the manager that older ones lack
host_needs_manager=">=0.6.0"

version="$(sed -n 's/.*HostVersion = new(\([0-9]*\), \([0-9]*\), \([0-9]*\)).*/\1.\2.\3/p' modding/core/LoadPlan.cs)"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "the host's version was not found in modding/core/LoadPlan.cs" >&2; exit 1; }

# the newest glibc a library asks for
glibc_of() { objdump -T "$1" | grep -o 'GLIBC_[0-9.]*' | sort -uV | tail -1; }

# macOS before 15 has shasum and no sha256sum; a Windows runner's shell may have 7z and no zip
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi; }
zipped() { # archive, directory (in the current one); further arguments go to zip
  local archive="$1" dir="$2"; shift 2
  rm -f "$archive"
  if command -v zip >/dev/null; then zip -qr "$@" "$archive" "$dir"; else 7z a -tzip -bso0 -bsp0 "$archive" "$dir"; fi
}

sum() { # archive name: its line in SHA256SUMS, replacing an older one
  touch "$out/SHA256SUMS"
  { grep -v "  $1\$" "$out/SHA256SUMS" || true; (cd "$out" && sha256 "$1"); } | sort -k2 > "$out/SHA256SUMS.new"
  mv "$out/SHA256SUMS.new" "$out/SHA256SUMS"
}

# the host's managed half: the game loads these into its own .NET, so they are the same
# for every system. Paths on the machine that built them are kept out of the files
build_loader() { # into a directory
  local project
  for project in modding/loader modding/api; do
    dotnet build "$project" -c Release -o "$1" --nologo -v q -clp:NoSummary "-p:PathMap=$root/=/umitoo/"
  done
}

# the way in on Linux: libmodhost.so and engine-table.txt
build_preload() { # into a directory
  mkdir -p "$1"
  cc -shared -fPIC -O2 -Wall -Wextra "-ffile-prefix-map=$root/=" -o "$1/libmodhost.so" modding/preload/modhost_preload.c -ldl
  cp modding/preload/engine-table.txt "$1/"
  # it is loaded into the game by whatever glibc the player has (or Steam's runtime
  # has): it must ask for nothing newer than every supported one. 2.17 is CentOS 7's
  local asks
  asks="$(glibc_of "$1/libmodhost.so")"
  if [[ "$(printf '%s\n' "$asks" GLIBC_2.17 | sort -V | tail -1)" != GLIBC_2.17 ]]; then
    echo "libmodhost.so asks for $asks: build it on an older system" >&2; exit 1
  fi
}

build_host() {
  [[ "$(uname -s)" == Linux ]] || { echo "the host release is built on Linux: its preload library is" >&2; exit 1; }
  local dir="$out/host" archive="umitoo-host-$version.zip"
  rm -rf "$dir"; mkdir -p "$dir"
  build_loader "$dir/loader"
  build_preload "$dir/preload/linux-x64"
  cat > "$dir/mod.json" <<JSON
{
  "schema": 1,
  "id": "umitoo.host",
  "version": "$version",
  "name": "Umitoo host",
  "author": "aevv",
  "description": "the mod host: what the manager starts the game with",
  "license": "MIT",
  "source": "https://github.com/aevv/melvor",
  "host": "$host_needs_manager"
}
JSON
  if [[ -n "${UMITOO_RELEASE_TAG:-}" ]]; then
    [[ "$UMITOO_RELEASE_TAG" == "v$version" ]] || { echo "the tag is $UMITOO_RELEASE_TAG and the host is $version" >&2; exit 1; }
    local package="umitoo-$version-linux-x64.tar.gz"
    [[ -f "$out/$package" ]] || { echo "manager.json needs $package: build linux-x64 before host" >&2; exit 1; }
    cat > "$dir/manager.json" <<JSON
{
  "version": "$version",
  "packages": {
    "linux-x64": {
      "url": "https://github.com/aevv/melvor/releases/download/v$version/$package",
      "sha256": "$(sha256 "$out/$package" | cut -d' ' -f1)",
      "size": $(wc -c < "$out/$package" | tr -d ' ')
    }
  }
}
JSON
  fi
  rm -f "$out/$archive"
  if command -v zip >/dev/null; then (cd "$dir" && zip -qrX "$out/$archive" .); else (cd "$dir" && 7z a -tzip -bso0 -bsp0 "$out/$archive" .); fi
  sum "$archive"
  echo "built $archive ($(du -h "$out/$archive" | cut -f1)) and build/package/host"
  if git -C "$root" rev-parse HEAD >/dev/null 2>&1; then
    [[ -z "$(git -C "$root" status --porcelain -- modding)" ]] || echo "note: modding/ has changes that aren't committed, so this is not the build of a commit" >&2
  fi
}

for rid in "${rids[@]}"; do
  if [[ "$rid" == host ]]; then build_host; continue; fi
  case "$rid" in linux-x64|win-x64|osx-arm64|osx-x64) ;; *) echo "not a runtime id this builds: $rid" >&2; exit 2;; esac
  name="umitoo-$version-$rid"
  stage="$out/stage/$name"
  rm -rf "$stage"; mkdir -p "$stage"

  if [[ "$rid" == osx-* ]]; then
    home="$stage/Umitoo.app/Contents"; manager="$home/MacOS"
  else
    home="$stage"; manager="$stage/manager"
  fi

  build_loader "$home/loader"

  dotnet publish modding/manager -c Release -r "$rid" --self-contained true -o "$manager" --nologo -v q -clp:NoSummary \
    -p:DebugType=none -p:PublishReadyToRun=false

  for file in LICENSE NOTICE.md; do [[ -e "$file" ]] && cp "$file" "$stage/"; done

  case "$rid" in
    linux-*)
      build_preload "$stage/preload"
      cat > "$stage/umitoo-manager" <<'RUN'
#!/bin/sh
# Starts the mod manager that lies beside this file. For Steam's Play button, set the
# game's launch options to:  <this file's full path> --play # %command%
here="$(cd "$(dirname "$0")" && pwd)"
exec "$here/manager/umitoo-manager" "$@"
RUN
      chmod +x "$stage/umitoo-manager"
      tar -C "$out/stage" --sort=name --owner=0 --group=0 --numeric-owner -czf "$out/$name.tar.gz" "$name"
      archive="$name.tar.gz"
      ;;
    osx-*)
      cat > "$home/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Umitoo</string>
  <key>CFBundleDisplayName</key><string>Umitoo</string>
  <key>CFBundleIdentifier</key><string>net.aevv.melvor.umitoo</string>
  <key>CFBundleExecutable</key><string>umitoo-manager</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST
      chmod +x "$manager/umitoo-manager"
      (cd "$out/stage" && zipped "$out/$name.zip" "$name" -y)
      archive="$name.zip"
      ;;
    win-*)
      (cd "$out/stage" && zipped "$out/$name.zip" "$name")
      archive="$name.zip"
      ;;
  esac
  sum "$archive"
  echo "built $archive ($(du -h "$out/$archive" | cut -f1))"
done
