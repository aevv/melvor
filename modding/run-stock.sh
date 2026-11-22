#!/usr/bin/env bash
# Runs the installed game, on its own unmodified engine, with the mods in
# build/modhost/mods (or MODHOST_MODS). No engine build: preload/modhost_preload.c
# starts the loader. Steam has to be running. Nothing in the install directory changes.
#
#   run-stock.sh            the real saves
#   run-stock.sh --profile  a separate user directory with Steam Cloud saves switched
#                           off (see profile.sh). Safe beside a running copy of the game.
#
# Shader mods (a mod's shaders/ directory) work here too: the preload library detours
# the engine's ShaderRD::setup, at the address preload/engine-table.txt gives for this
# engine. An engine the table doesn't know runs with its own shaders.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
host="$root/build/modhost"
game="${MELVOR_DIR:-$HOME/.local/share/Steam/steamapps/common/Melvor Idle 2}"
lib="$host/preload/libmodhost.so"
src="$root/modding/preload/modhost_preload.c"
mkdir -p "$host/preload"
if [[ ! -e "$lib" || "$src" -nt "$lib" ]]; then
  cc -shared -fPIC -O2 -Wall -Wextra -o "$lib" "$src" -ldl
fi
cp -u "$root/modding/preload/engine-table.txt" "$host/preload/"
if [[ "${1:-}" == "--profile" ]]; then
  shift
  source "$root/modding/profile.sh"
fi
export SteamAppId=3218350 SteamGameId=3218350
export MODHOST_LOADER="$host/loader/ModHost.Loader.dll"
export MODHOST_MODS="${MODHOST_MODS:-$host/mods}"
# developer mode: what build.sh makes are not signed releases. MODHOST_DEV=0 for the
# host as a player has it, where only a verified release loads
export MODHOST_DEV="${MODHOST_DEV-1}"
# every mod's shaders/ directory, in mod order (-L: a mod may be a link)
export MODHOST_SHADER_PATH="$(find -L "$MODHOST_MODS" -mindepth 2 -maxdepth 2 -type d -name shaders | sort | paste -sd:)"
export LD_PRELOAD="$lib${LD_PRELOAD:+:$LD_PRELOAD}"
cd "$game"
exec ./MelvorIdle2.x86_64 "$@"
