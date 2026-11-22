#!/usr/bin/env bash
# Builds the host (loader, api, core) into build/modhost/loader, what gets it into the
# stock game into build/modhost/preload, the author's command line into
# build/modhost/cli (run it with modding/umitoo), the player's manager into
# build/modhost/manager (run it with modding/manager.sh) and example mods into
# build/modhost/mods/<name>, each with its mod.json.
#
#   build.sh              the host and the usual set: theme devtools speed xpboost
#                         (minigame3d and crt are left out: build them by name to load them)
#   build.sh <mod> …      the host and those examples (any directory under examples/)
#   build.sh --host       the host only
#
# The native example's library is built separately (scons, in its directory);
# this copies its C# half, mod.json and native.gdextension.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
out="$root/build/modhost"
cd "$root"
build() { mise exec -- dotnet build "$1" -c Release -o "$2" --nologo -v q -clp:NoSummary; }

build modding/loader "$out/loader"
build modding/api "$out/loader"
build modding/cli "$out/cli"
build modding/manager "$out/manager"
# the preload library, as run-stock.sh makes it: the manager starts the game with it too
mkdir -p "$out/preload"
if [[ ! -e "$out/preload/libmodhost.so" || modding/preload/modhost_preload.c -nt "$out/preload/libmodhost.so" ]]; then
  cc -shared -fPIC -O2 -Wall -Wextra -o "$out/preload/libmodhost.so" modding/preload/modhost_preload.c -ldl
fi
cp -u modding/preload/engine-table.txt "$out/preload/"
# what `umitoo run` starts the game with
printf '#!/usr/bin/env bash\nexec %q "$@"\n' "$root/modding/run-stock.sh" > "$out/launch.sh"
chmod +x "$out/launch.sh"
[[ "${1:-}" == "--host" ]] && exit 0

mods=("$@")
(( ${#mods[@]} )) || mods=(theme devtools speed xpboost)
for mod in "${mods[@]}"; do
  src="modding/examples/$mod"
  [[ -d "$src" ]] || { echo "no such example: $mod" >&2; exit 1; }
  dest="$out/mods/$mod"
  mkdir -p "$dest"
  if compgen -G "$src/*.csproj" >/dev/null; then build "$src" "$dest"; fi
  cp "$src/mod.json" "$dest/"
  [[ -d "$src/shaders" ]] && cp -r "$src/shaders" "$dest/"
  for extra in "$src"/*.gdextension "$src"/colors.toml; do
    [[ -e "$extra" ]] && cp "$extra" "$dest/"
  done
  echo "built $mod"
done
