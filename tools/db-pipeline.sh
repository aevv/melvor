#!/usr/bin/env bash
# Build and import the game database (db.melvor.aevv.net) for the installed game version.
# Every step derives from the installed game, so rerunning after an update reproduces it.
#
# Usage: tools/db-pipeline.sh <local|remote> [--extract] [--label <text>] [--skip-assets]
#   local    import into the `wrangler dev` D1 (cd site && wrangler dev --local-upstream db.melvor.aevv.net)
#   remote   import into the production D1 and upload icons to R2 (needs `wrangler login`)
#   --extract       re-extract game data, decompiled code and the Godot project first
#                   (needed whenever the game's buildid changes)
#   --label         version label shown on the site (default: "demo" for the demo app, else none)
#   --skip-assets   don't upload icons
#
# Steps:
#   1. read appid/buildid/installdir from the Steam manifest
#   2. (--extract) ILSpy decompile + GDRE data extract + GDRE project recovery, stamped with the buildid
#   3. tools/gen-ref-schema.mjs   reference schema from the game's data-editor code
#   4. tools/build-data.mjs       save-editor data (kept in sync with the same extraction)
#      tools/build-combat-data.mjs  combat calculator data, then tools/test-combat-sim.mjs
#   5. tools/build-db.mjs         SQL import + report for this version, icons into build/assets/,
#                                 and the gp/hour ranking data (then tools/test-gp.mjs)
#   6. D1 migrations + import, icon upload
#   7. set DATA_VERSION in site/wrangler.jsonc; commit + push to deploy and make it the default
#
# Environment: MELVOR_APPID (default 3218350, the early access game; the demo was 5373510), STEAM_DIR (default ~/.local/share/Steam).
# If a build changes the data editor or package layout, update tools/gen-ref-schema.mjs /
# tools/build-db.mjs and rerun (check the report it prints).
set -euo pipefail

mode=${1:-}
[[ $mode == local || $mode == remote ]] || { sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
shift
extract=0 label= skip_assets=0
while (($#)); do
  case $1 in
    --extract) extract=1 ;;
    --label) label=$2; shift ;;
    --skip-assets) skip_assets=1 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
appid=${MELVOR_APPID:-3218350}
steam=${STEAM_DIR:-$HOME/.local/share/Steam}
manifest="$steam/steamapps/appmanifest_$appid.acf"
[[ -f $manifest ]] || { echo "no Steam manifest at $manifest" >&2; exit 1; }
acf() { sed -n "s/^\t\"$1\"\t\t\"\(.*\)\"$/\1/p" "$manifest" | head -1; }
buildid=$(acf buildid)
installdir="$steam/steamapps/common/$(acf installdir)"
appname=$(acf name)
[[ -z $label && $appname == *Demo* ]] && label=demo
echo "== $appname (appid $appid) build $buildid${label:+ ($label)}"

binary=$(find "$installdir" -maxdepth 1 -name '*.x86_64' -type f | head -1)
datadir=$(find "$installdir" -maxdepth 1 -type d -name 'data_*' | head -1)
gdre=${GDRE:-$HOME/.local/share/gdre_tools/gdre_tools.x86_64}

if ((extract)); then
  pgrep -f "$(basename "$binary")" >/dev/null && { echo "the game is running; close it first" >&2; exit 1; }
  echo "== extracting (this takes a while)"
  rm -rf extracted/decompiled extracted/data extracted/project
  mkdir -p extracted
  mise exec -- dotnet ilspycmd -p -o extracted/decompiled -r "$datadir" "$datadir/GamesByMalcs.Melvor2.dll" >/dev/null
  "$gdre" --headless --extract="$binary" --include='res://Data/**' --output=extracted/data >/dev/null
  "$gdre" --headless --recover="$binary" --output=extracted/project >/dev/null
  # Icons are regenerated from the new project.
  rm -rf build/assets
  echo "$buildid" > extracted/BUILDID
fi

stamp=$(cat extracted/BUILDID 2>/dev/null || true)
if [[ $stamp != "$buildid" ]]; then
  echo "extracted/ is from build '${stamp:-unknown}', the installed game is $buildid: rerun with --extract" >&2
  exit 1
fi

packages=(extracted/data/Data/Packages/*.json)
((${#packages[@]} == 1)) || { echo "expected one data package, found: ${packages[*]}" >&2; exit 1; }
package=${packages[0]}

echo "== reference schema"
node tools/gen-ref-schema.mjs extracted/decompiled build/db/ref-schema.json "$package"
echo "== save editor data"
node tools/build-data.mjs "$package" extracted/project
node tools/build-combat-data.mjs "$package" extracted/project
node tools/test-combat-sim.mjs >/dev/null || echo "!! tools/test-combat-sim.mjs fails with this data: check the combat calculator" >&2
echo "== database import"
node tools/build-db.mjs --version "$buildid" --label "$label" --data "$package" --project extracted/project --schema build/db/ref-schema.json
node tools/test-gp.mjs "$package" >/dev/null || echo "!! tools/test-gp.mjs fails with this data: check the gp/hour ranking" >&2

cd site
echo "== D1 ($mode)"
# the production database's id is not in wrangler.jsonc: tools/wrangler-remote.sh adds it
d1=(wrangler); [[ $mode == remote ]] && d1=("$root/tools/wrangler-remote.sh")
"${d1[@]}" d1 migrations apply melvor-db --"$mode"
"${d1[@]}" d1 execute melvor-db --"$mode" --file "../build/db/import-$buildid.sql" -y >/dev/null
echo "imported build $buildid"
if ((!skip_assets)); then
  echo "== icons ($mode)"
  "$root/tools/upload-assets.sh" "$mode"
fi

sed -i "s/\"DATA_VERSION\": \"[^\"]*\"/\"DATA_VERSION\": \"$buildid\"/" wrangler.jsonc
echo
echo "done. Report: build/db/report-$buildid.txt"
if [[ $mode == remote ]]; then
  echo "Build $buildid is in the production D1; once deployed it's at https://db.melvor.aevv.net/v/$buildid/."
  echo "site/wrangler.jsonc now has DATA_VERSION=$buildid: commit and push to deploy and make it the default."
else
  echo "Check it: cd site && wrangler dev --local-upstream db.melvor.aevv.net, then node tools/check-db-links.mjs"
fi
