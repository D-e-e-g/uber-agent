#!/usr/bin/env bash
# alias-set.sh — /sessions alias <session-id> <name> subcommand.
set -uo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

if [ $# -lt 2 ]; then
  echo "Usage: /sessions alias <session-id> <name>" >&2
  exit 1
fi

id="$1"
name="$2"

match_path=$(resolve_session_identifier "$id") || {
  echo "✗ Error: No session file found matching id '$id'. Try /sessions to see available short-ids." >&2
  exit 1
}
match_bn=$(basename "$match_path")

aliases_write "
existing = data.get('aliases', {}).get('$name', {})
data.setdefault('aliases', {})['$name'] = {
    'sessionPath': '$match_bn',
    'createdAt': existing.get('createdAt') or datetime.datetime.utcnow().isoformat() + 'Z'
}
"
echo "✓ Alias created: $name → $match_bn"
