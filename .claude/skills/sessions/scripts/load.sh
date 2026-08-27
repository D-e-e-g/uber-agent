#!/usr/bin/env bash
# load.sh — /sessions load <id|alias|date|path>. ECC-faithful: prints stats summary.
set -uo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

if [ $# -lt 1 ]; then
  echo "Usage: /sessions load <id|alias|date|path>" >&2
  exit 1
fi

f=$(resolve_session_identifier "$1") || { echo "Session not found: $1" >&2; exit 1; }
bn=$(basename "$f")

{ read -r LINES; read -r TOTAL; read -r COMPLETED; read -r INPROGRESS; read -r HUMAN; } < <(session_stats "$f")

echo "Session: $bn"
echo "Path: $f"
echo
echo "Statistics:"
echo "  Lines: $LINES"
echo "  Total items: $TOTAL"
echo "  Completed: $COMPLETED"
echo "  In progress: $INPROGRESS"
echo "  Size: $HUMAN"
echo

aliases=$(aliases_lookup "$bn")
if [ -n "$aliases" ]; then
  echo "Aliases: $aliases"
  echo
fi

title=$(grep -m1 -E '^\*\*(Title|Topic):\*\*' "$f" 2>/dev/null | sed -E 's/^\*\*(Title|Topic):\*\*[[:space:]]*//')
[ -n "$title" ] && { echo "Title: $title"; echo; }

started=$(grep -m1 '^\*\*Started:\*\*' "$f" 2>/dev/null | sed 's/^\*\*Started:\*\*[[:space:]]*//')
[ -n "$started" ] && echo "Started: $started"

last_updated=$(grep -m1 '^\*\*Last Updated:\*\*' "$f" 2>/dev/null | sed 's/^\*\*Last Updated:\*\*[[:space:]]*//')
[ -n "$last_updated" ] && echo "Last Updated: $last_updated"

project=$(grep -m1 '^\*\*Project:\*\*' "$f" 2>/dev/null | sed 's/^\*\*Project:\*\*[[:space:]]*//')
[ -n "$project" ] && echo "Project: $project"

branch=$(grep -m1 '^\*\*Branch:\*\*' "$f" 2>/dev/null | sed 's/^\*\*Branch:\*\*[[:space:]]*//')
[ -n "$branch" ] && echo "Branch: $branch"

worktree=$(grep -m1 '^\*\*Worktree:\*\*' "$f" 2>/dev/null | sed 's/^\*\*Worktree:\*\*[[:space:]]*//')
[ -n "$worktree" ] && echo "Worktree: $worktree"

exit 0
