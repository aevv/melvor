#!/usr/bin/env bash
# Checks the Linux package (modding/package.sh) the way a player would have it: the
# archive is unpacked outside this repo, and its own manager, with only /usr/bin and
# /bin on the path (no mise, none of this repo's build), installs a mod downloaded from
# the real registry and starts the game with it as a hidden test copy (modding/test.sh).
#
# What it shows: the archive holds everything, the manager runs on the .NET it brought
# along, the host is found beside it, and the game loads a reviewed release through it.
#
#   package-check.sh [archive]    default: build the linux-x64 package first
#
# Needs the network, Steam running, no other copy of the game, and aevv.devtools on the
# registry's list (test.sh drives the game through it).
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
registry="${UMITOO_REGISTRY:-https://mods.melvor.aevv.net}"

archive="${1:-}"
if [[ -z "$archive" ]]; then
  modding/package.sh linux-x64 >/dev/null
  archive="$(ls -t build/package/umitoo-*-linux-x64.tar.gz | head -1)"
fi
archive="$(realpath "$archive")"
(cd "$(dirname "$archive")" && sha256sum --check --ignore-missing --quiet SHA256SUMS) || { echo "FAIL: the archive is not the one SHA256SUMS names" >&2; exit 1; }

work="$(mktemp -d)"
trap 'modding/test.sh stop >/dev/null 2>&1 || true; rm -rf "$work"' EXIT
tar -C "$work" -xzf "$archive"
home="$(echo "$work"/umitoo-*)"
# UMITOO_HOST_UPDATES=0: this is about the host in the package, whatever the registry has
# (host-update-check.sh is the one about a fetched host)
clean=(env -u UMITOO_HOME -u DOTNET_ROOT PATH=/usr/bin:/bin UMITOO_DATA="$work/store" UMITOO_HOST_UPDATES=0)

# a release as a player's browser downloads it, installed by the packaged manager
link="$(curl -fsS "$registry/api/mods/aevv.devtools" | grep -o '"download":"[^"]*"' | head -1 | cut -d'"' -f4)"
[[ -n "$link" ]] || { echo "aevv.devtools is not on the registry's list: test.sh can't drive the game without it" >&2; exit 1; }
curl -fsS -o "$work/devtools.zip" "$link"
"${clean[@]}" "$home/umitoo-manager" --install "$work/devtools.zip"
[[ -d "$work/store/mods/aevv.devtools" ]] || { echo "FAIL: the packaged manager did not install the download" >&2; exit 1; }

# what test.sh starts in place of run-stock.sh: the packaged manager's --play, in the test profile
cat > "$work/launch.sh" <<LAUNCH
#!/usr/bin/env bash
set -euo pipefail
host="$root/build/modhost"
if [[ "\${1:-}" == "--profile" ]]; then shift; source "$root/modding/profile.sh"; fi
exec ${clean[@]@Q} "$home/umitoo-manager" --play -- "\$@"
LAUNCH
chmod +x "$work/launch.sh"

MODTEST_LAUNCH="$work/launch.sh" modding/test.sh start >/dev/null
log="$root/build/modhost/dev/log"
failed=0
want() { grep -qE -- "$1" "$log" || { echo "FAIL: no line matching: $1"; failed=1; }; }
never() { ! grep -qE -- "$1" "$log" || { echo "FAIL: a line matches: $1"; failed=1; }; }
want 'modded: host [0-9.]+, game build [0-9]+, 1 mod loaded$'
want '  aevv.devtools [0-9.]+ \(reviewed release\)$'
never 'developer mode'
never 'not loaded'
want 'aevv.devtools: ModReady done'

# the manager that is waiting on the game is the packaged one, on its own .NET, and
# the game was given the packaged host
pid="$(pgrep -f "^$home/manager/umitoo-manager" | head -1 || true)"
if [[ -z "$pid" ]]; then echo "FAIL: the packaged manager is not the one running"; failed=1
else
  grep -q "$home/manager/libcoreclr.so" "/proc/$pid/maps" || { echo "FAIL: the manager is not running on the .NET in the package"; failed=1; }
  if grep -E 'libcoreclr|libhostfxr' "/proc/$pid/maps" | grep -qv "$home/"; then echo "FAIL: the manager loaded .NET from outside the package"; failed=1; fi
fi
game="$(pgrep -f '^\./MelvorIdle2' | head -1 || true)"
if [[ -n "$game" ]]; then
  tr '\0' '\n' < "/proc/$game/environ" | grep -qxF "MODHOST_LOADER=$home/loader/ModHost.Loader.dll" || { echo "FAIL: the game was not given the packaged host"; failed=1; }
  grep -q "$home/preload/libmodhost.so" "/proc/$game/maps" || { echo "FAIL: the packaged preload library is not in the game"; failed=1; }
fi
(( failed )) && { grep MODHOST "$log" || true; exit 1; }
echo "ok: $(basename "$archive") unpacked outside the repo installs a mod from the registry and starts the game with it"
