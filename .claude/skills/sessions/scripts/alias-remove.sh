#!/usr/bin/env bash
# alias-remove.sh — /sessions unalias <name> (also /sessions alias --remove <name>).
set -uo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

if [ $# -lt 1 ]; then
  echo "Usage: /sessions unalias <name>   (or: /sessions alias --remove <name>)" >&2
  exit 1
fi

name="$1"
ensure_aliases_file

existing=$(alias_resolve "$name")
if [ -z "$existing" ]; then
  echo "✗ Error: No alias named '$name'"
  exit 0
fi

aliases_write "
if '$name' in data.get('aliases', {}):
    data['aliases'].pop('$name')
"
echo "✓ Alias removed: $name"
