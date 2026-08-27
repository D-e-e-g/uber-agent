#!/usr/bin/env bash
# info.sh — /sessions info <id|alias>. ECC-faithful: structured session metadata + content stats.
set -uo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

if [ $# -lt 1 ]; then
  echo "Usage: /sessions info <id|alias>" >&2
  exit 1
fi

f=$(resolve_session_identifier "$1") || { echo "Session not found: $1" >&2; exit 1; }
bn=$(basename "$f")
fn=$(basename "$f" -session.tmp)
date=$(echo "$fn" | grep -oE '^[0-9]{4}-[0-9]{2}-[0-9]{2}')
sid=$(echo "$fn" | sed -E 's/^[0-9]{4}-[0-9]{2}-[0-9]{2}-?//')
[ -z "$sid" ] && sid="(none)"
modified=$(TZ=UTC stat -f "%Sm" -t "%Y-%m-%d %H:%M:%S" "$f" 2>/dev/null)

project=$(grep -m1 '^\*\*Project:\*\*' "$f" 2>/dev/null | sed 's/^\*\*Project:\*\*[[:space:]]*//')
branch=$(grep -m1 '^\*\*Branch:\*\*' "$f" 2>/dev/null | sed 's/^\*\*Branch:\*\*[[:space:]]*//')
worktree=$(grep -m1 '^\*\*Worktree:\*\*' "$f" 2>/dev/null | sed 's/^\*\*Worktree:\*\*[[:space:]]*//')

{ read -r LINES; read -r TOTAL; read -r COMPLETED; read -r INPROGRESS; read -r HUMAN; } < <(session_stats "$f")

aliases=$(aliases_lookup "$bn")

echo "Session Information"
echo "════════════════════"
printf "ID:          %s\n" "$sid"
printf "Filename:    %s\n" "$bn"
printf "Date:        %s\n" "$date"
printf "Modified:    %s\n" "$modified"
printf "Project:     %s\n" "${project:--}"
printf "Branch:      %s\n" "${branch:--}"
printf "Worktree:    %s\n" "${worktree:--}"
echo
echo "Content:"
printf "  Lines:         %s\n" "$LINES"
printf "  Total items:   %s\n" "$TOTAL"
printf "  Completed:     %s\n" "$COMPLETED"
printf "  In progress:   %s\n" "$INPROGRESS"
printf "  Size:          %s\n" "$HUMAN"
if [ -n "$aliases" ]; then
  printf "Aliases:     %s\n" "$aliases"
fi

exit 0
