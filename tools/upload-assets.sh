#!/usr/bin/env bash
# Upload generated game assets (build/assets/, made by tools/build-data.mjs and
# tools/build-db.mjs) to R2. They're served at /assets/<path> by site/src/assets.js.
# Usage: tools/upload-assets.sh [local|remote] [--all]   (default: remote; needs `wrangler login`)
# Only files that changed since the last upload in that mode are sent (tracked in
# build/assets/.uploaded-<mode>); --all re-uploads everything.
set -euo pipefail

mode=${1:-remote}
all=${2:-}
root=$(cd "$(dirname "$0")/.." && pwd)
bucket=melvor-aevv-net-assets
src="$root/build/assets"
state="$src/.uploaded-$mode"

[[ -d "$src" ]] || { echo "build/assets not found, run 'node tools/build-data.mjs' first" >&2; exit 1; }
[[ $all == --all ]] && rm -f "$state"
touch "$state"

# "sha path" for every file, minus the ones already uploaded with the same content.
current=$(mktemp)
todo=$(mktemp)
done_list=$(mktemp)
failed=0
trap 'rm -f "$current" "$todo" "$done_list"' EXIT
(cd "$src" && find . -type f ! -name '.uploaded-*' -printf '%P\n' | sort | xargs -r sha1sum) > "$current"
sort "$state" | comm -23 <(sort "$current") - | cut -d' ' -f3- > "$todo"
total=$(wc -l < "$current")
n=$(wc -l < "$todo")
echo "$n of $total files to upload ($mode)"
((n)) || exit 0

cd "$root/site" # so --local uses the same state dir as `wrangler dev`
# The local emulator is a single SQLite file and fails under concurrent writes.
jobs=8; [[ $mode == local ]] && jobs=1
export mode bucket src
xargs -P "$jobs" -I{} sh -c '
  case "{}" in
    *.webp) type=image/webp ;;
    *.png) type=image/png ;;
    *.svg) type=image/svg+xml ;;
    *.ogg) type=audio/ogg ;;
    *.json) type=application/json ;;
    *) type=application/octet-stream ;;
  esac
  wrangler r2 object put "$bucket/{}" --file "$src/{}" --content-type "$type" --"$mode" >/dev/null && echo "  {}"' < "$todo" | tee "$done_list" || failed=1
# Only what uploaded goes into the state, so a rerun sends just the files that failed
# (a long upload can hit the odd 401 or timeout).
sed 's/^  //' "$done_list" | sort > "$done_list.sorted"
awk -v ok="$done_list.sorted" -v todo="$todo" '
  BEGIN { while ((getline l < ok) > 0) sent[l] = 1; while ((getline l < todo) > 0) want[l] = 1 }
  { path = $0; sub(/^[^ ]+  /, "", path) } !(path in want) || path in sent' "$current" > "$state.new"
mv "$state.new" "$state"
rm -f "$done_list.sorted"
sent=$(wc -l < "$done_list")
echo "uploaded $sent of $n files to $bucket ($mode)"
if ((failed)); then echo "$((n - sent)) failed: run this again to send them" >&2; exit 1; fi
