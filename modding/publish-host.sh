#!/usr/bin/env bash
# Sends a tag's host release to the registry: the file the release workflow built and
# attached to that tag's GitHub Release, not a build of this machine's.
#
#   modding/publish-host.sh v0.7.0
#
# It downloads umitoo-host-<version>.zip from the release, has GitHub confirm that the
# release workflow built it from that tag (`gh attestation verify`), unpacks it and
# hands it to `umitoo publish` with the tag's commit. Then it is in the review queue:
# approving it there is what sends it to players (and, with it, the news of that tag's
# manager: its manager.json names the package on the same release).
#
# Needs gh signed in, `umitoo login` done as the owner of the `umitoo` prefix, and
# this repo's build (modding/build.sh) for the umitoo command.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
repo="aevv/melvor"
tag="${1:-}"
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "publish-host.sh <tag>, like v0.7.0" >&2; exit 2; }
version="${tag#v}"
archive="umitoo-host-$version.zip"
work="$root/build/package/published/$tag"

rm -rf "$work"; mkdir -p "$work/host"
gh release download "$tag" --repo "$repo" --pattern "$archive" --dir "$work"
gh attestation verify "$work/$archive" --repo "$repo" --signer-workflow "$repo/.github/workflows/release.yml" --source-ref "refs/tags/$tag"
commit="$(gh api "repos/$repo/commits/$tag" --jq .sha)"

unzip -q "$work/$archive" -d "$work/host"
grep -q "\"version\": \"$version\"" "$work/host/mod.json" || { echo "$archive is not host $version" >&2; exit 1; }
echo "host $version, built by the release workflow from $commit"
[[ -f "$work/host/manager.json" ]] && cat "$work/host/manager.json"

"$root/modding/umitoo" publish "$work/host" --commit "$commit"
echo "next: approve it in the review queue"
