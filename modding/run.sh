#!/usr/bin/env bash
# Runs the game on the mod host engine (our Godot build, build/engine-run) with the
# mods in build/modhost/mods (or MODHOST_MODS). This is the engine that replaces
# built-in shaders from a mod's shaders/ directory. Steam has to be running. Nothing
# in the game's install directory is changed.
#
#   run.sh            the real saves
#   run.sh --profile  a separate user directory with Steam Cloud saves switched off
#                     (see profile.sh)
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
host="$root/build/modhost"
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
cd "$root/build/engine-run"
exec ./MelvorIdle2.x86_64 "$@"
