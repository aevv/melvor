#!/usr/bin/env bash
# The Godot editor attached to the running game: its Remote scene tree, inspector (live
# edits), profiler and monitors, on the real game with mods loaded.
#
# The release engine the game ships has the debugger compiled out, so the game runs on
# Godot's own debug export template of the same version instead (build/debug-run, laid
# out like the install: nothing in the install directory changes). The editor has a
# stub project open (modding/editor/project) only so that its debug server runs.
#
#   editor.sh            editor and game on screen, the game in the test profile
#   editor.sh --real     the same with the real saves
#   editor.sh --hidden   both on the hidden workspace, for checks: the game is driven by
#                        test.sh, the editor by files in build/modhost/editor-dev (see
#                        editor/project/addons/modhost_shot/plugin.gd)
#   editor.sh cmd '<line>' …   run commands in a hidden editor and print the answers
#   editor.sh shot <file.png>  a picture of a hidden pair: the game floated over the
#                        editor's viewport, the workspace shown for a second and a half
#   editor.sh --stop     quit a hidden pair
#
# Needs, under engine/official (git-ignored), from Godot's 4.7.2-stable release page:
#   templates/linux_debug.x86_64   out of Godot_v4.7.2-stable_mono_export_templates.tpz
#   editor/Godot_v4.7.2-stable_mono_linux_x86_64/   the unzipped editor
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
game="${MELVOR_DIR:-$HOME/.local/share/Steam/steamapps/common/Melvor Idle 2}"
official="$root/engine/official"
editor="$official/editor/Godot_v4.7.2-stable_mono_linux_x86_64/Godot_v4.7.2-stable_mono_linux.x86_64"
template="$official/templates/linux_debug.x86_64"
run="$root/build/debug-run"
project="$root/modding/editor/project"
edev="$root/build/modhost/editor-dev"
port=6007

[[ -x "$editor" && -e "$template" ]] || { sed -n '20,22p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 1; }

# the debug engine, named like the game so it finds the pack and the .NET data dir
if [[ ! -e "$run/MelvorIdle2.x86_64" || "$template" -nt "$run/MelvorIdle2.x86_64" ]]; then
  mkdir -p "$run"
  cp "$template" "$run/MelvorIdle2.x86_64"
  chmod +x "$run/MelvorIdle2.x86_64"
fi
ln -sfn "$game/MelvorIdle2.x86_64" "$run/MelvorIdle2.pck"
ln -sfn "$game/data_GamesByMalcs.Melvor2_linuxbsd_x86_64" "$run/data_GamesByMalcs.Melvor2_linuxbsd_x86_64"

# the editor keeps its settings beside itself, not in ~/.config/godot
touch "$(dirname "$editor")/._sc_"
# "Keep Debug Server Open" (Debug menu), so the server runs without pressing play
mkdir -p "$project/.godot/editor"
[[ -e "$project/.godot/editor/project_metadata.cfg" ]] ||
  printf '[debug_options]\n\nserver_keep_open=true\n' > "$project/.godot/editor/project_metadata.cfg"

listening() { ss -ltn 2>/dev/null | grep -q ":$port "; }
wait_listening() {
  for _ in $(seq 240); do listening && return 0; sleep 0.25; done
  echo "the editor's debug server did not come up on port $port" >&2
  return 1
}

case "${1:-}" in
  --stop)
    "$root/modding/test.sh" stop || true
    [[ -d "$edev" ]] && echo quit > "$edev/cmd"
    ;;
  cmd)
    shift
    rm -f "$edev/done"
    printf '%s\n' "$@" > "$edev/cmd.tmp"
    mv "$edev/cmd.tmp" "$edev/cmd"
    for _ in $(seq 80); do [[ -e "$edev/done" ]] && break; sleep 0.25; done
    cat "$edev/done"
    ;;
  shot)
    out="${2:?a file to write}"
    win="$(hyprctl clients -j | python3 -c '
import json, sys
for c in json.load(sys.stdin):
    if c["workspace"]["name"] == "special:modtest" and c["class"] != "Godot":
        print(c["address"])
        break')"
    [[ -n "$win" ]] || { echo "no game window on the hidden workspace" >&2; exit 1; }
    hyprctl dispatch "hl.dsp.window.float({ action = \"on\", window = \"address:$win\" })" >/dev/null
    hyprctl dispatch "hl.dsp.window.resize({ x = 900, y = 600, window = \"address:$win\" })" >/dev/null
    hyprctl dispatch "hl.dsp.window.move({ x = 345, y = 200, window = \"address:$win\" })" >/dev/null
    hyprctl dispatch 'hl.dsp.workspace.toggle_special("modtest")' >/dev/null
    sleep 1.5
    grim "$out" || true
    hyprctl dispatch 'hl.dsp.workspace.toggle_special("modtest")' >/dev/null
    ;;
  --hidden)
    listening && { echo "something is already listening on port $port" >&2; exit 1; }
    mkdir -p "$edev"
    rm -f "$edev/cmd" "$edev/done" "$edev/log"
    line="env MODEDITOR_DIR='$edev' '$editor' --editor --path '$project' > '$edev/log' 2>&1"
    hyprctl dispatch "hl.dsp.exec_cmd(\"$line\", { workspace = \"special:modtest silent\" })" >/dev/null
    wait_listening
    MELVOR_DIR="$run" "$root/modding/test.sh" start --remote-debug "tcp://127.0.0.1:$port"
    ;;
  *)
    profile=(--profile)
    [[ "${1:-}" == "--real" ]] && profile=()
    if ! listening; then
      "$editor" --editor --path "$project" > /dev/null 2>&1 &
      wait_listening
    fi
    MELVOR_DIR="$run" exec "$root/modding/run-stock.sh" "${profile[@]}" --remote-debug "tcp://127.0.0.1:$port"
    ;;
esac
