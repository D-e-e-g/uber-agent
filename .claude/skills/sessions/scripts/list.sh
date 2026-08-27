#!/usr/bin/env bash
# list.sh — /sessions list subcommand. Lists all sessions across all repos.
# Flags: --limit N, --date YYYY-MM-DD, --search <text>, or positional keyword.

set -uo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

LIMIT="20"
DATE=""
FILTER=""
while [ $# -gt 0 ]; do
  case "$1" in
    --limit)  LIMIT="${2:-}"; shift 2 ;;
    --date)   DATE="${2:-}"; shift 2 ;;
    --search) FILTER="${2:-}"; shift 2 ;;
    *)        [ -z "$FILTER" ] && FILTER="$1"; shift ;;
  esac
done

if [ -z "$(find "$SESS_DIR" -maxdepth 1 -type f -name '*-session.tmp' 2>/dev/null)" ]; then
  echo "No session files found in $SESS_DIR"
  echo "Run /save-session to create one."
  exit 0
fi

scope="all sessions"
[ -n "$DATE" ] && scope="$scope, date=$DATE"
[ -n "$FILTER" ] && scope="$scope, filter=\"$FILTER\""
[ -n "$LIMIT" ] && scope="$scope, limit=$LIMIT"

printf "%-14s  %-10s  %-5s  %-14s  %-18s  %-16s  %-50s\n" "ID" "DATE" "TIME" "BRANCH" "WORKTREE" "ALIAS" "TOPIC"
printf '%.0s─' {1..130}; echo

shown=0; total=0
for f in $(find "$SESS_DIR" -maxdepth 1 -type f -name '*-session.tmp' 2>/dev/null | sort -r); do
  total=$((total + 1))
  bn=$(basename "$f")
  fn=$(basename "$f" -session.tmp)
  dt=$(echo "$fn" | grep -oE '^[0-9]{4}-[0-9]{2}-[0-9]{2}')
  sid=$(echo "$fn" | sed -E 's/^[0-9]{4}-[0-9]{2}-[0-9]{2}-?//')

  [ -n "$DATE" ] && [ "$dt" != "$DATE" ] && continue

  mt=$(stat -f "%Sm" -t "%H:%M" "$f" 2>/dev/null)
  worktree=$(grep -m1 '^\*\*Worktree:\*\*' "$f" 2>/dev/null | sed 's/^\*\*Worktree:\*\*[[:space:]]*//')
  wb=$(basename "${worktree:-}" 2>/dev/null)
  br=$(grep -m1 '^\*\*Branch:\*\*' "$f" 2>/dev/null | sed 's/^\*\*Branch:\*\*[[:space:]]*//')
  al=$(aliases_lookup "$bn")
  tp=$(grep -m1 '^\*\*Topic:\*\*' "$f" 2>/dev/null | sed 's/^\*\*Topic:\*\*[[:space:]]*//')
  [ -z "$tp" ] && tp=$(awk '/^### Tasks/{t=1;next} t && /^- /{sub(/^- */,"");print;exit}' "$f" 2>/dev/null)
  [ -z "$tp" ] && tp="(no topic)"

  if [ -n "$FILTER" ]; then
    haystack="$sid $br $worktree $al $tp"
    echo "$haystack" | grep -qi -- "$FILTER" || continue
  fi

  if [ -n "$LIMIT" ] && [ "$shown" -ge "$LIMIT" ]; then break; fi

  shown=$((shown + 1))
  printf "%-14s  %-10s  %-5s  %-14s  %-18s  %-16s  %-50s\n" \
    "${sid:0:14}" "$dt" "${mt:--}" "${br:-unknown}" "${wb:--}" "${al:--}" "$(echo "$tp" | head -c 50)"
done

echo
echo "Showing $shown of $total sessions (scope: $scope)"
