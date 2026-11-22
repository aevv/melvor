#!/usr/bin/env bash
# The mod manager (modding/manager/Program.cs), from this repo's build:
#   modding/manager.sh                      the window
#   modding/manager.sh --play [--plain] [-- <engine args>]
#   modding/manager.sh --install <file.zip>
# Build it first with modding/build.sh --host. It keeps what it installs in
# ~/.local/share/umitoo (UMITOO_DATA), not in this repo.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
app="$root/build/modhost/manager/umitoo-manager.dll"
[[ -e "$app" ]] || { echo "not built: run modding/build.sh --host" >&2; exit 1; }
dotnet="$(cd "$root" && mise which dotnet)"
exec "$dotnet" "$app" "$@"
