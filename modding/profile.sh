# Sourced by run.sh and run-stock.sh for --profile: a separate user directory
# (build/modhost/profile, or MODHOST_PROFILE_DIR) with Steam Cloud saves switched off
# (api/Profile.cs). The first time, it starts as a copy of the real saves and settings,
# without the Melvor Cloud login. Safe beside a running copy of the game.
profile="${MODHOST_PROFILE_DIR:-$host/profile}"
user="Games By Malcs/Melvor Idle 2"
if [[ ! -d "$profile/$user" ]]; then
  real="${XDG_DATA_HOME:-$HOME/.local/share}/$user"
  mkdir -p "$profile/$user"
  # never data/ (the login token), and not the caches or logs
  for part in steam device_settings; do
    [[ -e "$real/$part" ]] && cp -r "$real/$part" "$profile/$user/"
  done
fi
export XDG_DATA_HOME="$profile" MODHOST_PROFILE=1
