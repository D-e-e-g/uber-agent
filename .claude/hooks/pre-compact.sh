#!/usr/bin/env bash
# pre-compact.sh — wired to PreCompact event.
# Writes ~/.claude/session-data/compaction-log.txt (global) and breadcrumbs
# into the active session .tmp (latest by sort order).

set -uo pipefail

SESS_DIR="$HOME/.claude/session-data"
mkdir -p "$SESS_DIR"

TS=$(date +"%Y-%m-%d %H:%M:%S")
TIME=$(date +%H:%M:%S)

echo "[$TS] Context compaction triggered" >> "$SESS_DIR/compaction-log.txt"

latest=$(ls -t "$SESS_DIR"/*-session.tmp 2>/dev/null | head -n 1)
if [ -n "$latest" ]; then
  {
    echo ""
    echo "---"
    echo "**[Compaction occurred at $TIME]** - Context was summarized"
  } >> "$latest"
fi

exit 0
