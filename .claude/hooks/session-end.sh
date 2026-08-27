#!/usr/bin/env bash
# session-end.sh — wired to Stop event (fires after every Claude response).
# Writes ~/.claude/session-data/YYYY-MM-DD-<shortId>-session.tmp
# Idempotent: each Stop re-mines the transcript and replaces the block between
# <!-- SUMMARY:START --> / <!-- SUMMARY:END --> markers.

set -uo pipefail

REPO_DIR="${CLAUDE_PROJECT_DIR:-$PWD}"
PROJECT=$(basename -- "$REPO_DIR")
SESS_DIR="$HOME/.claude/session-data"
mkdir -p "$SESS_DIR"

INPUT=$(cat)

TRANSCRIPT=$(printf '%s' "$INPUT" | jq -r '.transcript_path // empty' 2>/dev/null || true)
[ -z "$TRANSCRIPT" ] && TRANSCRIPT="${CLAUDE_TRANSCRIPT_PATH:-}"

# shortId = last 8 chars of transcript UUID; fallback to epoch tail.
# Filename prevents parent/subprocess session collisions.
SHORT_ID=""
if [ -n "$TRANSCRIPT" ]; then
  fn=$(basename -- "$TRANSCRIPT" .jsonl)
  if printf '%s' "$fn" | grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'; then
    SHORT_ID=$(printf '%s' "$fn" | awk '{print substr($0, length-7)}')
  fi
fi
[ -z "$SHORT_ID" ] && SHORT_ID=$(date +%s | awk '{print substr($0, length-7)}')

TODAY=$(date +%Y-%m-%d)
NOW=$(date +%H:%M:%S)
SESSION_FILE="$SESS_DIR/${TODAY}-${SHORT_ID}-session.tmp"

BRANCH=$(git -C "$REPO_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)
WORKTREE="$REPO_DIR"

build_summary() {
  local tpath="$1"
  echo "## Session Summary"
  echo ""
  if [ -z "$tpath" ] || [ ! -f "$tpath" ]; then
    echo "(transcript unavailable)"
    return
  fi
  local tasks files tools total
  tasks=$(jq -r 'select(.type=="user") | (.message.content // .content) | if type=="string" then . else (map(.text // "") | join(" ")) end | gsub("\n"; " ") | .[0:200]' "$tpath" 2>/dev/null | grep -v '^$' | tail -10 | awk 'NF{print "- "$0}')
  files=$(jq -r 'select(.type=="assistant" and (.message.content | type=="array")) | .message.content[] | select(.type=="tool_use" and (.name=="Edit" or .name=="Write")) | .input.file_path // empty' "$tpath" 2>/dev/null | sort -u | head -30 | awk 'NF{print "- "$0}')
  tools=$(jq -r 'select(.type=="assistant" and (.message.content | type=="array")) | .message.content[] | select(.type=="tool_use") | .name' "$tpath" 2>/dev/null | sort | uniq -c | sort -rn | head -20 | awk 'NF{print "- "$2" ("$1")"}')
  total=$(jq -r 'select(.type=="user")' "$tpath" 2>/dev/null | grep -c '^{' || echo 0)

  echo "### Tasks"
  echo "${tasks:-- (none)}"
  echo ""
  echo "### Files Modified"
  echo "${files:-- (none)}"
  echo ""
  echo "### Tools Used"
  echo "${tools:-- (none)}"
  echo ""
  echo "### Stats"
  echo "- Total user messages: ${total:-0}"
}

SUMMARY=$(build_summary "$TRANSCRIPT")

SUMMARY_TMP=$(mktemp)
{
  echo "<!-- SUMMARY:START -->"
  printf '%s\n' "$SUMMARY"
  echo "<!-- SUMMARY:END -->"
} > "$SUMMARY_TMP"

if [ -f "$SESSION_FILE" ]; then
  python3 - "$SESSION_FILE" "$SUMMARY_TMP" "$TODAY" "$NOW" "$PROJECT" "$BRANCH" "$WORKTREE" <<'PYEOF'
import sys, re
path, blockp, today, now, project, branch, worktree = sys.argv[1:8]
content = open(path).read()
newblock = open(blockp).read().rstrip("\n")

# Faithful port of ECC mergeSessionHeader + buildSessionHeader
# (scripts/hooks/session-end.js). Split on first '\n---\n', rebuild the
# canonical 6-line header on every Stop tick — preserve heading/Date/Started
# from existing content, refresh Last Updated/Project/Branch/Worktree —
# then re-attach the body untouched.
sep = '\n---\n'
idx = content.find(sep)
if idx >= 0:
    existing = content[:idx]
    body = content[idx + len(sep):]

    h = re.search(r'^#\s+.+$', existing, re.MULTILINE)
    heading = h.group(0) if h else f'# Session: {today}'

    def field(label):
        m = re.search(rf'^\*\*{re.escape(label)}:\*\*\s*(.+)$', existing, re.MULTILINE)
        return m.group(1).strip() if m else None

    date = field('Date') or today
    started = field('Started') or now

    new_header = '\n'.join([
        heading,
        f'**Date:** {date}',
        f'**Started:** {started}',
        f'**Last Updated:** {now}',
        f'**Project:** {project}',
        f'**Branch:** {branch}',
        f'**Worktree:** {worktree}',
        '',
    ])
    content = new_header + sep + body

if '<!-- SUMMARY:START -->' in content:
    content = re.sub(r'<!-- SUMMARY:START -->[\s\S]*?<!-- SUMMARY:END -->',
                     lambda _m: newblock, content)
else:
    content = content.rstrip() + '\n\n' + newblock + '\n'
open(path, 'w').write(content)
PYEOF
else
  {
    echo "# Session: ${TODAY}"
    echo "**Date:** ${TODAY}"
    echo "**Started:** ${NOW}"
    echo "**Last Updated:** ${NOW}"
    echo "**Project:** ${PROJECT}"
    echo "**Branch:** ${BRANCH}"
    echo "**Worktree:** ${WORKTREE}"
    echo ""
    echo "---"
    cat "$SUMMARY_TMP"
    echo ""
    echo "### Notes for Next Session"
    echo "-"
    echo ""
    echo "### Context to Load"
    echo '```'
    echo "[relevant files]"
    echo '```'
  } > "$SESSION_FILE"
fi

rm -f "$SUMMARY_TMP"
exit 0
