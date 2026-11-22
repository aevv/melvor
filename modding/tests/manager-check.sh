#!/usr/bin/env bash
# Checks the manager's whole path inside the real game, with nothing made up: the mods
# the real registry lists are installed into a fresh store by the manager's own window
# (off screen: modding/manager/shots --live), then the game is started the way the
# manager starts it (umitoo-manager --play, core/Launcher.cs) as a hidden test copy
# (modding/test.sh) and the log is read.
#
# What it shows: a download from the registry unpacks and passes the host's release
# check with the key built into the host, the host loads it as a player's host does
# (developer mode off), the saves are copied first, and the host records that the start
# finished (core/StartRecord.cs: a record left unfinished would make the next --play a
# safe mode start).
#
# Needs the network, Steam running, no other copy of the game, and aevv.devtools on the
# registry's list (test.sh drives the game through it).
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
out="$root/build/modhost/fixture-manager"
cd "$root"

modding/build.sh --host >/dev/null
rm -rf "$out"; mkdir -p "$out"
mise exec -- dotnet run --project modding/manager/shots -- --live "$out/store" "$out/shots" | tee "$out/install.log" | grep -v '^ok' || true
grep -q '^ok' "$out/install.log" || { echo "FAIL: the install from the registry" >&2; exit 1; }
[[ -d "$out/store/mods/aevv.devtools" ]] || { echo "aevv.devtools is not on the registry's list: test.sh can't drive the game without it" >&2; exit 1; }
mods=$(find "$out/store/mods" -mindepth 1 -maxdepth 1 -type d | wc -l)

# what test.sh starts in place of run-stock.sh: the manager's --play, in the test profile
dotnet="$(mise which dotnet)"
game="${MELVOR_DIR:-$HOME/.local/share/Steam/steamapps/common/Melvor Idle 2}"
cat > "$out/launch.sh" <<LAUNCH
#!/usr/bin/env bash
set -euo pipefail
host="$root/build/modhost"
export MELVOR_DIR="$game"
if [[ "\${1:-}" == "--profile" ]]; then shift; source "$root/modding/profile.sh"; fi
export UMITOO_DATA="$out/store"
export UMITOO_HOST_UPDATES=0  # this repo's host, whatever the registry has
exec "$dotnet" "$root/build/modhost/manager/umitoo-manager.dll" --play -- "\$@"
LAUNCH
chmod +x "$out/launch.sh"

MODTEST_LAUNCH="$out/launch.sh" modding/test.sh start >/dev/null
trap 'modding/test.sh stop >/dev/null' EXIT
log="$root/build/modhost/dev/log"
failed=0
want() { grep -qE -- "$1" "$log" || { echo "FAIL: no line matching: $1"; failed=1; }; }
never() { ! grep -qE -- "$1" "$log" || { echo "FAIL: a line matches: $1"; failed=1; }; }

want "modded: host [0-9.]+, game build [0-9]+, $mods mods? loaded\$"
want '  aevv.devtools [0-9.]+ \(reviewed release\)$'
never 'developer mode'
never 'not loaded'
want 'profile: separate user directory, Steam Cloud saves off'
want 'aevv.devtools: ModReady done'
ls -d "$out"/store/backups/*.start >/dev/null 2>&1 || { echo "FAIL: no backup named as made before a start"; failed=1; }
record="${MODHOST_PROFILE_DIR:-$root/build/modhost/profile}/Games By Malcs/Melvor Idle 2/umitoo/start.log"
sleep 1
grep -qx ready "$record" 2>/dev/null || { echo "FAIL: the host did not record that the start finished"; failed=1; }
ls "$out"/store/backups/*/steam/*/saves/*.sav >/dev/null 2>&1 || { echo "FAIL: the saves were not copied before the start"; failed=1; }
if find "$out/store/backups" -name 'jwt.dat' | grep -q .; then echo "FAIL: the login token is in a backup"; failed=1; fi
(( failed )) && { grep MODHOST "$log"; exit 1; }

# again in a profile with its own saves (core/Profiles.cs; written by hand here, the
# window's "make it" also copies the saves in): the game must be in that profile's own
# user directory, which the host's record of the start shows
modding/test.sh stop >/dev/null
mkdir -p "$out/store/profiles"
echo '{ "mods": ["aevv.crt", "aevv.devtools"], "ownSaves": true }' > "$out/store/profiles/own.json"
echo own > "$out/store/profile"
MODTEST_LAUNCH="$out/launch.sh" modding/test.sh start >/dev/null
own="$out/store/profiles/own/user/Games By Malcs/Melvor Idle 2"
want "modded: host [0-9.]+, game build [0-9]+, $mods mods? loaded\$"
want 'profile: separate user directory, Steam Cloud saves off'
never 'the game.s user directory is .*, not .* as worked out'
sleep 1
grep -qx ready "$own/umitoo/start.log" 2>/dev/null || { echo "FAIL: the game was not started in the profile's own user directory"; failed=1; }
[[ -f "$own/umitoo/revocations.json" ]] || { echo "FAIL: the profile was not given the revocation list"; failed=1; }
(( failed )) && { grep MODHOST "$log"; exit 1; }
echo "ok: $mods mods from the registry, installed by the manager, load in the game as a player's would, in a profile with its own saves too"
