#!/usr/bin/env bash
# A hidden test copy of the game, driven through the devtools mod. The window opens on
# a hidden Hyprland workspace with no sound, in the test profile (separate user
# directory, Steam Cloud saves off). Steam has to be running.
#
#   test.sh start [engine args]   start it and wait until the game's main scene is up
#   test.sh cmd '<line>' …        run devtools commands (see examples/devtools/Mod.cs:
#                                 shot, tree, press, call, click, key, size) and print
#                                 what each answered
#   test.sh load [n]              from the title screen into save slot n (default 1, the first)
#   test.sh log [pattern]         the game's output, or the lines matching a pattern
#   test.sh stop                  quit it
#   test.sh kill                  end it without asking it to (when devtools isn't loaded:
#                                 safe mode). Only ever the test copy: the game whose
#                                 MODDEV_DIR is this one's
#
# Everything is under build/modhost/dev: log, and whatever shot and tree write.
# MODTEST_LAUNCH picks the launcher (default modding/run-stock.sh); it is given
# --profile --audio-driver Dummy and the engine args. MELVOR_DIR (another engine laid
# out like the install, e.g. build/debug-run), MODHOST_MODS, MODHOST_PROFILE_DIR,
# MODHOST_DEV, MODHOST_REVOCATIONS, MODHOST_SAFE and UMITOO_REGISTRY are passed on to it
# when set. MODTEST_NOWAIT=1: start doesn't wait for devtools to answer (it isn't loaded
# in safe mode); read the log instead.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
dev="$root/build/modhost/dev"
launch="${MODTEST_LAUNCH:-$root/modding/run-stock.sh}"

running() { pgrep -f '^\./MelvorIdle2' >/dev/null; }

wait_done() { # seconds
  local n=$(( $1 * 4 ))
  while (( n-- > 0 )); do
    [[ -e "$dev/done" ]] && return 0
    running || { echo "the game is not running (crashed? see: test.sh log, coredumpctl)" >&2; return 1; }
    sleep 0.25
  done
  echo "no answer after $1 seconds" >&2
  return 1
}

send() {
  rm -f "$dev/done"
  printf '%s\n' "$@" > "$dev/cmd.tmp"
  mv "$dev/cmd.tmp" "$dev/cmd"
  wait_done 30
  cat "$dev/done"
}

case "${1:-}" in
  start)
    shift
    if running; then echo "a copy of the game is already running" >&2; exit 1; fi
    pgrep -x steam >/dev/null || { echo "Steam is not running" >&2; exit 1; }
    mkdir -p "$dev"
    rm -f "$dev/cmd" "$dev/done" "$dev/log"
    args=""
    for a in "$@"; do args+=" $(printf '%q' "$a")"; done
    # the window is started by Hyprland, not by this shell, so hand these on by name
    vars=""
    for v in MELVOR_DIR MODHOST_MODS MODHOST_PROFILE_DIR MODHOST_DEV MODHOST_REVOCATIONS MODHOST_SAFE UMITOO_REGISTRY MODTHEME_PALETTE MODTHEME_TEXTURES MODTHEME_STRENGTH; do
      [[ -n "${!v:-}" ]] && vars+=" $v='${!v}'"
    done
    line="env MODDEV_DIR='$dev'$vars '$launch' --profile --audio-driver Dummy$args > '$dev/log' 2>&1"
    hyprctl dispatch "hl.dsp.exec_cmd(\"$line\", { workspace = \"special:modtest silent\" })" >/dev/null
    sleep 2
    [[ -n "${MODTEST_NOWAIT:-}" ]] && { echo "started"; exit 0; }
    wait_done 120
    echo "up: $(cat "$dev/done")"
    ;;
  cmd)
    shift
    send "$@"
    ;;
  load)
    # each screen takes a moment to appear, so every step is retried until it lands
    step() {
      local answer
      for _ in $(seq 180); do
        answer="$(send "$1")"
        if [[ "$answer" != *"no visible"* && "$answer" != *"ERROR"* ]]; then echo "$answer"; return 0; fi
        sleep 0.5
      done
      echo "$answer" >&2
      return 1
    }
    step "press SkipButton"
    step "call HoldForActionButton:${2:-1} ActionTimerTimeoutHandler"
    step "press ConfirmButton"
    ;;
  log)
    if [[ -n "${2:-}" ]]; then grep -E -- "$2" "$dev/log" || true; else cat "$dev/log"; fi
    ;;
  stop)
    running || { echo "not running"; exit 0; }
    rm -f "$dev/done"
    echo quit > "$dev/cmd"
    for _ in $(seq 40); do running || { echo stopped; exit 0; }; sleep 0.25; done
    echo "still running after 10 seconds" >&2
    exit 1
    ;;
  kill)
    for pid in $(pgrep -f '^\./MelvorIdle2' || true); do
      if tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null | grep -qxF "MODDEV_DIR=$dev"; then kill "$pid"; fi
    done
    for _ in $(seq 40); do running || { echo stopped; exit 0; }; sleep 0.25; done
    echo "a copy of the game is still running (not the test copy?)" >&2
    exit 1
    ;;
  *)
    sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'
    exit 1
    ;;
esac
