#!/usr/bin/env bash
# wrangler, for anything that touches the real D1 database (deploy, d1 execute --remote,
# d1 migrations apply --remote):
#
#   tools/wrangler-remote.sh deploy
#   tools/wrangler-remote.sh d1 execute melvor-db --remote --command "…"
#
# site/wrangler.jsonc carries a placeholder for the database's id, so the id is not in
# the repository. This writes a copy with the real one (site/wrangler.remote.jsonc,
# git-ignored) and runs wrangler on that, from site/. The id comes from D1_DATABASE_ID,
# or the first line of site/.database-id (git-ignored).
#
# Local work needs none of this: `wrangler dev`, --local commands and `wrangler deploy
# --dry-run` run on the placeholder. Don't use this for --local: wrangler keeps a local
# database per id, so it would be a different, empty one.
set -euo pipefail
site="$(cd "$(dirname "$0")/../site" && pwd)"
placeholder="00000000-0000-0000-0000-000000000000"
id="${D1_DATABASE_ID:-}"
[[ -z "$id" && -f "$site/.database-id" ]] && id="$(head -n1 "$site/.database-id" | tr -d '[:space:]')"
[[ "$id" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] || { echo "no database id: set D1_DATABASE_ID or write it to site/.database-id" >&2; exit 1; }
grep -q "$placeholder" "$site/wrangler.jsonc" || { echo "site/wrangler.jsonc has no placeholder id ($placeholder)" >&2; exit 1; }
for arg in "$@"; do [[ "$arg" == "--local" ]] && { echo "--local runs on the placeholder: use wrangler itself" >&2; exit 2; }; done
sed "s/$placeholder/$id/" "$site/wrangler.jsonc" > "$site/wrangler.remote.jsonc"
cd "$site"
exec wrangler "$@" --config wrangler.remote.jsonc
