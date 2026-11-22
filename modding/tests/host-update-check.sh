#!/usr/bin/env bash
# Checks that a packaged manager fetches a newer host from the registry and starts the
# game with it (modding/core/Hosts.cs), the way a player would have it: the Linux
# package is unpacked outside this repo and started as a hidden test copy
# (modding/test.sh), three times.
#
#   1. with a registry that has a newer host: the game starts on the host in the
#      package (nothing waits for the network), and the newer one is fetched meanwhile
#   2. with that registry gone: the game starts on the fetched host, from the manager's
#      own directory, and the host is marked good once the game is up
#   3. with the fetched host changed on disk: back on the host in the package
#
# The registry here is a stand-in on this machine, serving a host release built from a
# copy of modding/ with the version raised, and signed with the registry's key: so only
# the registry's keeper can run this (modding/keys/registry.key), as with host-check.sh.
#
#   host-update-check.sh [archive]    default: build the linux-x64 package first
#
# Needs the network once (aevv.devtools from the real registry: test.sh drives the game
# through it), Steam running and no other copy of the game.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
real="${UMITOO_REGISTRY:-https://mods.melvor.aevv.net}"
key="$root/modding/keys/registry.key"
[[ -e "$key" ]] || { echo "no modding/keys/registry.key: only the registry's keeper can run this" >&2; exit 1; }

archive="${1:-}"
if [[ -z "$archive" ]]; then
  modding/package.sh linux-x64 >/dev/null
  archive="$(ls -t build/package/umitoo-*-linux-x64.tar.gz | head -1)"
fi
archive="$(realpath "$archive")"

work="$(mktemp -d)"
server=""
trap 'modding/test.sh stop >/dev/null 2>&1 || true; [[ -n "$server" ]] && kill "$server" 2>/dev/null || true; rm -rf "$work"' EXIT
tar -C "$work" -xzf "$archive"
home="$(echo "$work"/umitoo-*)"
store="$work/store"

# a host one patch version up, built from a copy of the source
have="$(sed -n 's/.*HostVersion = new(\([0-9]*\), \([0-9]*\), \([0-9]*\)).*/\1.\2.\3/p' modding/core/LoadPlan.cs)"
IFS=. read -r major minor patch <<< "$have"
newer="$major.$minor.$((patch + 1))"
mkdir -p "$work/src"
tar -C "$root" --exclude=obj --exclude=bin --exclude=keys --exclude=examples -cf - modding mise.toml | tar -C "$work/src" -xf -
sed -i "s/HostVersion = new($major, $minor, $patch)/HostVersion = new($major, $minor, $((patch + 1)))/" "$work/src/modding/core/LoadPlan.cs"
MISE_TRUSTED_CONFIG_PATHS="$work/src" "$work/src/modding/package.sh" host >/dev/null
release="$work/src/build/package/host"
modding/umitoo sign "$release" --key "$key" --reviewed >/dev/null

# the stand-in registry: the host's entry, its archive, and nothing else
code="hostcheck1"
port="$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')"
local_registry="http://127.0.0.1:$port"
mkdir -p "$work/www/api" "$work/www/r/$code"
(cd "$release" && zip -qrX "$work/host.zip" .)
mv "$work/host.zip" "$work/www/r/$code/download"
cat > "$work/www/api/host" <<JSON
{ "id": "umitoo.host", "name": "Umitoo host", "author": "aevv", "version": "$newer", "host": ">=$have", "size": 1, "download": "$local_registry/r/$code/download" }
JSON
serve() { python3 -I -m http.server "$port" --bind 127.0.0.1 --directory "$work/www" >/dev/null 2>&1 & server=$!; sleep 0.5; }

clean=(env -u UMITOO_HOME -u DOTNET_ROOT -u UMITOO_HOST_UPDATES PATH=/usr/bin:/bin UMITOO_DATA="$store" UMITOO_REGISTRY="$local_registry")

link="$(curl -fsS "$real/api/mods/aevv.devtools" | grep -o '"download":"[^"]*"' | head -1 | cut -d'"' -f4)"
[[ -n "$link" ]] || { echo "aevv.devtools is not on the registry's list: test.sh can't drive the game without it" >&2; exit 1; }
curl -fsS -o "$work/devtools.zip" "$link"
"${clean[@]}" "$home/umitoo-manager" --install "$work/devtools.zip" >/dev/null

cat > "$work/launch.sh" <<LAUNCH
#!/usr/bin/env bash
set -euo pipefail
host="$root/build/modhost"
if [[ "\${1:-}" == "--profile" ]]; then shift; source "$root/modding/profile.sh"; fi
exec ${clean[@]@Q} "$home/umitoo-manager" --play -- "\$@"
LAUNCH
chmod +x "$work/launch.sh"

log="$root/build/modhost/dev/log"
failed=0
fail() { echo "FAIL: $1"; failed=1; }
want() { grep -qE -- "$1" "$log" || fail "no line matching: $1"; }
never() { ! grep -qE -- "$1" "$log" || fail "a line matches: $1"; }
loader_of_game() {
  local game
  game="$(pgrep -f '^\./MelvorIdle2' | head -1 || true)"
  [[ -n "$game" ]] && tr '\0' '\n' < "/proc/$game/environ" | sed -n 's/^MODHOST_LOADER=//p'
}
start() { MODTEST_LAUNCH="$work/launch.sh" modding/test.sh start >/dev/null; }
# the manager stays a moment after the game: the saves, the host's trial, the fetch
stop() { modding/test.sh stop >/dev/null; for _ in $(seq 40); do pgrep -f "^$home/manager/umitoo-manager" >/dev/null || return 0; sleep 0.25; done; }

# 1. the registry has a newer host
serve
start
want "modded: host $have, game build [0-9]+, 1 mod loaded\$"
[[ "$(loader_of_game)" == "$home/loader/ModHost.Loader.dll" ]] || fail "the first start was not on the host in the package"
stop
[[ -f "$store/host/$newer/loader/ModHost.Loader.dll" && -f "$store/host/$newer/release.json" ]] || fail "host $newer was not fetched while the game ran"
grep -q "host $newer is ready for the next start" "$log" || fail "the manager did not say it fetched host $newer"

# 2. the registry is gone: the fetched host, from the store
kill "$server"; server=""
start
want "host $newer, fetched from the registry\$"
want "modded: host $newer, game build [0-9]+, 1 mod loaded\$"
want '  aevv.devtools [0-9.]+ \(reviewed release\)$'
never 'not loaded'
[[ "$(loader_of_game)" == "$store/host/$newer/loader/ModHost.Loader.dll" ]] || fail "the second start was not on the fetched host"
game="$(pgrep -f '^\./MelvorIdle2' | head -1 || true)"
[[ -n "$game" ]] && grep -q "$store/host/$newer/preload/linux-x64/libmodhost.so" "/proc/$game/maps" || fail "the fetched preload library is not in the game"
stop
grep -qx "good $newer" "$store/host/state" 2>/dev/null || fail "host $newer was not marked good after it got the game up"

# 3. changed on disk: not used
echo >> "$store/host/$newer/preload/linux-x64/engine-table.txt"
start
want "modded: host $have, game build [0-9]+, 1 mod loaded\$"
[[ "$(loader_of_game)" == "$home/loader/ModHost.Loader.dll" ]] || fail "a fetched host that was changed on disk was used"
stop

(( failed )) && { grep -E 'MODHOST|umitoo-manager' "$log" || true; exit 1; }
echo "ok: $(basename "$archive") fetched host $newer, started the game with it with the registry gone, and went back when it was changed"
