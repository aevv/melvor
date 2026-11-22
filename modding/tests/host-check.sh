#!/usr/bin/env bash
# Checks the host's rules inside the real game: starts a hidden test copy
# (modding/test.sh) with a made-up set of mods (tests/fixtures) and reads the log.
# Steam has to be running and no other copy of the game.
#
# What the mods are for:
#   fx.iso-a, fx.iso-b   each ships its own version of Shared.dll: each must get its own
#   fx.needs-a           depends on fx.iso-a and ships no Shared.dll: gets fx.iso-a's
#   fx.throws            its ModLoad throws: reported, and it gets no ModInit
#   fx.api               a Mod class: log, settings (a stored value comes back), data
#                        directory, and a node handler that throws and is switched off
#   fx.api-throws        a Mod class whose constructor throws: reported
#   Legacy               the other loader's mod.json: one patch applies, one fails
#   bad-manifest, fx.old-game, fx.needs-nothing-there, twice-1/2: refused, each with its reason
#   fx.tampered          a signed release with a file changed: loads here, with a warning,
#                        because this first run is in developer mode like every dev launch
#
# Then a second run with developer mode off, as a player's host is: only a release
# signed with the registry's key loads. The fixtures are signed with the repo's copy of
# that key (modding/keys/registry.key, git-ignored: this check can't run without it).
#   aevv.devtools        signed as reviewed: loads (and its code runs, or nothing answers)
#   fx.unreviewed        signed as unreviewed: loads, marked
#   fx.changed, fx.missing, fx.extra    a file changed, removed, added after signing
#   fx.edited            release.json edited from unreviewed to reviewed
#   fx.wrong-key         signed with a key the host doesn't trust
#   fx.unsigned          no release.json
#   fx.needs-unsigned    a good release depending on fx.unsigned: refused with it
# and the registry's revocation list (modding/core/Revocations.cs): one kept in the
# profile from "last time", and a newer one served from this machine for the host to fetch
#   fx.revoked           a good release the kept list revokes: not loaded, with the reason
#   fx.demoted           one whose review the kept list takes back: loads as unreviewed
#   fx.later             one only the newer list revokes: loads now, and is pointed out
# In that run the host also writes how far the start got (core/StartRecord.cs), which the
# developer mode run must not, and finds the marker a restored save backup leaves
# (api/RestoredSaves.cs; the test profile has no Steam Cloud, so there is nothing to send).
#
# Then a third run in safe mode (MODHOST_SAFE, what the manager sets after a start that
# didn't finish): no mod is loaded, and the record of the failed start is left as it was.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
fx="$root/modding/tests/fixtures"
out="$root/build/modhost/fixture"
mods="$out/mods"
cd "$root"
build() { mise exec -- dotnet build "$1" -c Release -o "$2" --nologo -v q -clp:NoSummary "${@:3}" >/dev/null; }

modding/build.sh devtools >/dev/null
rm -rf "$out"; mkdir -p "$mods"
build "$fx/shared" "$out/shared1" -p:Version=1.0.0
build "$fx/shared" "$out/shared2" -p:Version=2.0.0
build "$fx/iso" "$out/iso"
build "$fx/legacy" "$out/legacy"
build "$fx/api" "$out/api"

mod() { mkdir -p "$mods/$1"; cat > "$mods/$1/mod.json"; }
ln -s "$root/build/modhost/mods/devtools" "$mods/devtools"
mod iso-a <<< '{ "schema": 1, "id": "fx.iso-a", "version": "1.0.0", "assembly": "Iso.dll" }'
mod iso-b <<< '{ "schema": 1, "id": "fx.iso-b", "version": "1.0.0", "assembly": "Iso.dll" }'
mod needs-a <<< '{ "schema": 1, "id": "fx.needs-a", "version": "1.0.0", "assembly": "Iso.dll", "dependencies": { "fx.iso-a": "^1.0" } }'
mod throws <<< '{ "schema": 1, "id": "fx.throws", "version": "1.0.0", "assembly": "Iso.dll", "entry": "Fixture.Throws" }'
for m in iso-a iso-b needs-a throws; do cp "$out/iso/Iso.dll" "$mods/$m/"; done
cp "$out/shared1/Shared.dll" "$mods/iso-a/"
cp "$out/shared2/Shared.dll" "$mods/iso-b/"
cp "$out/shared2/Shared.dll" "$mods/throws/"
mod api <<< '{ "schema": 1, "id": "fx.api", "version": "1.2.3", "assembly": "Api.dll", "entry": "Fixture.ApiMod" }'
mod api-throws <<< '{ "schema": 1, "id": "fx.api-throws", "version": "1.0.0", "assembly": "Api.dll", "entry": "Fixture.ApiThrows" }'
cp "$out/api/Api.dll" "$mods/api/"; cp "$out/api/Api.dll" "$mods/api-throws/"
# a value kept from "last time", in the test profile's user directory
data="${MODHOST_PROFILE_DIR:-$root/build/modhost/profile}/Games By Malcs/Melvor Idle 2/umitoo/mods/fx.api"
mkdir -p "$data"; echo '{ "level": 5 }' > "$data/settings.json"
server=""
cleanup() { rm -rf "$data" "$kept" "${record:-}"; [[ -n "$server" ]] && kill "$server" 2>/dev/null; return 0; }
trap cleanup EXIT
mod legacy <<< '{ "id": "Legacy", "name": "Legacy", "version": "1.0", "assembly": "Legacy.dll", }'
cp "$out/legacy/Legacy.dll" "$mods/legacy/"
mod bad-manifest <<< '{ "schema": 1, "id": "Not An Id" }'
mod old-game <<< '{ "schema": 1, "id": "fx.old-game", "version": "1.0.0", "game": "<=26316041" }'
mod needs-nothing <<< '{ "schema": 1, "id": "fx.needs-nothing-there", "version": "1.0.0", "dependencies": { "fx.nope": "*" } }'
mod twice-1 <<< '{ "schema": 1, "id": "fx.twice", "version": "1.0.0" }'
mod twice-2 <<< '{ "schema": 1, "id": "fx.twice", "version": "1.0.0" }'

# signed releases, for both runs
umitoo="$root/modding/umitoo"
key="$root/modding/keys/registry.key"
[[ -f "$key" ]] || { echo "no $key: the fixtures are signed with the registry's key" >&2; exit 1; }
"$umitoo" keygen "$out/other.key" >/dev/null
rel="$out/mods-release"
release() { # name id [key file] [--reviewed]: a mod with one file beside its mod.json, signed
  mkdir -p "$rel/$1"
  echo "{ \"schema\": 1, \"id\": \"$2\", \"version\": \"1.0.0\" ${EXTRA:-}}" > "$rel/$1/mod.json"
  echo "as published" > "$rel/$1/notes.txt"
  "$umitoo" sign "$rel/$1" --key "${3:-$key}" ${4:-} >/dev/null
}
mkdir -p "$rel"
cp -rL "$root/build/modhost/mods/devtools" "$rel/devtools"
"$umitoo" sign "$rel/devtools" --key "$key" --reviewed >/dev/null
release unreviewed fx.unreviewed
release changed fx.changed "$key" --reviewed;  echo "as changed" > "$rel/changed/notes.txt"
release missing fx.missing "$key" --reviewed;  rm "$rel/missing/notes.txt"
release extra fx.extra "$key" --reviewed;      echo > "$rel/extra/Extra.dll"
release edited fx.edited;                    sed -i 's/"unreviewed"/"reviewed"/' "$rel/edited/release.json"
release wrong-key fx.wrong-key "$out/other.key" --reviewed
EXTRA=', "dependencies": { "fx.unsigned": "*" } ' release needs-unsigned fx.needs-unsigned "$key" --reviewed
mod unsigned <<< '{ "schema": 1, "id": "fx.unsigned", "version": "1.0.0" }'
mv "$mods/unsigned" "$rel/unsigned"
release revoked fx.revoked "$key" --reviewed
release demoted fx.demoted "$key" --reviewed
release later fx.later "$key" --reviewed
# the list kept from "last time", and a newer one for the host to fetch
user="${MODHOST_PROFILE_DIR:-$root/build/modhost/profile}/Games By Malcs/Melvor Idle 2"
kept="$user/umitoo/revocations.json"
mkdir -p "$user/umitoo" "$out/registry/api"
"$umitoo" revocations --make "$kept" --key "$key" --issued 1763700000 \
  "release:fx.revoked:1.0.0:found to steal logins" "review:fx.demoted:1.0.0:the registry withdrew its review" >/dev/null
"$umitoo" revocations --make "$out/registry/api/revocations" --key "$key" --issued 1763800000 \
  "release:fx.revoked:1.0.0:found to steal logins" "review:fx.demoted:1.0.0:the registry withdrew its review" "release:fx.later:1.0.0:taken down later" >/dev/null
cp -r "$rel/changed" "$mods/tampered"
sed -i 's/fx.changed/fx.tampered/' "$mods/tampered/mod.json" "$mods/tampered/release.json"

record="$user/umitoo/start.log"
rm -f "$record" "$user/umitoo/restored"
MODHOST_MODS="$mods" modding/test.sh start >/dev/null
trap 'modding/test.sh stop >/dev/null; modding/test.sh kill >/dev/null 2>&1; cleanup' EXIT
sleep 3 # a few frames, so the node handler has had its three goes
log="$root/build/modhost/dev/log"
failed=0
want() { grep -qE -- "$1" "$log" || { echo "FAIL: no line matching: $1"; failed=1; }; }
never() { ! grep -qE -- "$1" "$log" || { echo "FAIL: a line matches: $1"; failed=1; }; }

want 'FIXTURE: mod:fx.iso-a sees Shared 1.0.0'
want 'FIXTURE: mod:fx.iso-b sees Shared 2.0.0'
want 'FIXTURE: mod:fx.needs-a sees Shared 1.0.0'
want 'fx.throws: not loaded: ModLoad failed: .*thrown on purpose'
never 'a failed mod got a later phase'
want 'Legacy: patch Fixture.Broken failed'
want 'Legacy: 1 patch class applied, 1 failed'
want '\[fx.api\] made as fx.api 1.2.3, level 5'
want '\[fx.api\] data in .*/umitoo/mods/fx.api$'
want '\[fx.api\] error: OnNodeAdded handler failed again and is switched off'
want '\[fx.api\] ready with 7 mods'
want 'fx.api-throws: not loaded: failed to load: .*constructor thrown on purpose'
want 'bad-manifest: not loaded: mod.json: .*owner.name.*version is required'
want 'fx.old-game: not loaded: made for game build <=26316041, this is [0-9]+'
want 'fx.needs-nothing-there: not loaded: needs fx.nope, which is not loading'
want 'fx.twice: not loaded: id used by 2 directories'
want 'modded: host [0-9.]+, game build [0-9]+, 8 mods loaded, 6 not loaded, developer mode'
want 'warning: fx.tampered: release.json: .*: loaded anyway \(developer mode\)'
want '  fx.tampered 1.0.0 \(release check failed\)'
want '  fx.api 1.2.3 \(not a release\)'
want 'aevv.devtools: ModReady done'
[[ ! -e "$record" ]] || { echo "FAIL: the start was recorded in developer mode"; failed=1; }
(( failed )) && { grep MODHOST "$log"; exit 1; }

# the second run: developer mode off
modding/test.sh stop >/dev/null
echo "20261122-100000.start" > "$user/umitoo/restored"
port=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
python3 -m http.server "$port" --bind 127.0.0.1 --directory "$out/registry" >/dev/null 2>&1 &
server=$!
MODHOST_MODS="$rel" MODHOST_DEV=0 UMITOO_REGISTRY="http://127.0.0.1:$port" modding/test.sh start >/dev/null
never 'extra signing key'
want '  aevv.devtools [0-9.]+ \(reviewed release\)$'
want '  fx.unreviewed 1.0.0 \(unreviewed release\)$'
want 'fx.changed: not loaded: release.json: changed: notes.txt$'
want 'fx.missing: not loaded: release.json: missing: notes.txt$'
want 'fx.extra: not loaded: release.json: not in the release: Extra.dll$'
want 'fx.edited: not loaded: release.json: the signature doesn.t match'
want 'fx.wrong-key: not loaded: release.json: signed with a key this host doesn.t trust'
want 'fx.unsigned: not loaded: no release.json: .*developer mode'
want 'fx.needs-unsigned: not loaded: needs fx.unsigned, which is not loading'
want 'fx.revoked: not loaded: revoked by the registry: found to steal logins$'
want 'warning: fx.demoted: the registry withdrew its review: it counts as unreviewed$'
want '  fx.demoted 1.0.0 \(unreviewed release\)$'
want '  fx.later 1.0.0 \(reviewed release\)$'
want 'revocation list as of 2025-11-21 04:40 UTC: 2 entries$'
want 'revocation list updated: 3 entries, as of 2025-11-22 08:26 UTC$'
want 'warning: fx.later: revoked by the registry: taken down later: it is running now and will not load at the next start$'
never 'fx.demoted: .* from the next start'
grep -q '"fx.later"' "$kept" || { echo "FAIL: the fetched list was not kept"; failed=1; }
want 'modded: host [0-9.]+, game build [0-9]+, 4 mods loaded, 8 not loaded$'
never 'developer mode \('
want 'aevv.devtools: ModReady done'
want 'restored saves: a backup was put back'
want 'restored saves: no Steam Cloud saves here, nothing to send'
[[ ! -e "$user/umitoo/restored" ]] || { echo "FAIL: the restored-saves marker is still there"; failed=1; }
sleep 1
for line in 'start [0-9.]+' 'load aevv.devtools' 'loaded fx.later' 'run ModReady aevv.devtools' 'ran ModReady aevv.devtools' 'ready'; do
  grep -qxE -- "$line" "$record" || { echo "FAIL: the start record has no line: $line"; failed=1; }
done
(( failed )) && { grep MODHOST "$log"; cat "$record"; exit 1; }

# the third run: safe mode, after a start that stopped while a mod was loading
modding/test.sh stop >/dev/null
printf 'start 0.5.0\nload aevv.devtools\nloaded aevv.devtools\nload fx.unreviewed\n' > "$record"
before="$(cat "$record")"
MODHOST_MODS="$rel" MODHOST_DEV=0 MODHOST_SAFE=1 MODHOST_REVOCATIONS=0 MODTEST_NOWAIT=1 modding/test.sh start >/dev/null
for _ in $(seq 240); do grep -q 'MODHOST: modded:' "$log" 2>/dev/null && break; sleep 0.25; done
sleep 5 # long enough that a mod would have loaded and said so
want 'modded: host [0-9.]+, safe mode: no mods loaded \(the game closed before it finished starting last time, while loading fx.unreviewed\)$'
never 'reviewed release'
never 'ModReady done'
never 'not loaded:'
[[ "$(cat "$record")" == "$before" ]] || { echo "FAIL: safe mode changed the record of the failed start"; failed=1; }
pgrep -f '^\./MelvorIdle2' >/dev/null || { echo "FAIL: the game did not stay up in safe mode"; failed=1; }
modding/test.sh kill >/dev/null
(( failed )) && { grep MODHOST "$log"; exit 1; }
echo "ok: the host's rules hold in the game, with developer mode on and off, and in safe mode"
