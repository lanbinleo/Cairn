#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 || ! -s "$1/cairn.sqlite3" ]]; then
  printf 'Usage: bash %s /path/to/Windows/AppData/Roaming/app.cairn.desktop\n' "$0" >&2
  exit 1
fi

source_profile=$1
target_profile=${CAIRN_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/app.cairn.desktop}
if [[ -e "$target_profile" || -L "$target_profile" ]]; then
  printf 'Cairn profile already exists at %s\n' "$target_profile" >&2
  exit 1
fi

command -v sqlite3 >/dev/null
umask 077
target_parent=$(dirname -- "$target_profile")
mkdir -p -- "$target_parent"
staging=$(mktemp -d "$target_parent/.cairn-migration.XXXXXXXX")
trap 'rm -r -- "$staging"' EXIT

cp -R -- "$source_profile/." "$staging/"
find "$staging" -type d -exec chmod 700 {} +
find "$staging" -type f -exec chmod 600 {} +

# Replay and checkpoint the copied WAL on a writable volume before publishing.
checkpoint=$(sqlite3 -batch -bail "$staging/cairn.sqlite3" 'PRAGMA wal_checkpoint(TRUNCATE);')
if [[ ${checkpoint%%|*} != 0 ]] ||
    [[ $(sqlite3 -batch -bail "$staging/cairn.sqlite3" 'PRAGMA integrity_check;') != ok ]]; then
  printf 'SQLite verification failed for the copied profile.\n' >&2
  exit 1
fi

mv -T --update=none-fail -- "$staging" "$target_profile"
trap - EXIT
printf 'Migrated Cairn profile to %s\n' "$target_profile"
