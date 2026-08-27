#!/usr/bin/env bash
# common.sh — shared helpers for the /sessions skill scripts.
# Sourced by list.sh, load.sh, alias-set.sh, alias-remove.sh, aliases-list.sh, info.sh.

export SESS_DIR="$HOME/.claude/session-data"
export ALIASES_FILE="$HOME/.claude/session-aliases.json"

mkdir -p "$SESS_DIR"

# Print 5 lines for a session file: line-count, total-items, completed, in-progress, human-size.
# Used by load.sh and info.sh to mirror ECC's stats output.
session_stats() {
  local f="$1" lines bytes total completed inprogress human
  lines=$(wc -l < "$f" 2>/dev/null | tr -d ' ')
  bytes=$(wc -c < "$f" 2>/dev/null | tr -d ' ')
  total=$(grep -cE '^- ' "$f" 2>/dev/null; true)
  completed=$(grep -cE '^- \[x\]' "$f" 2>/dev/null; true)
  inprogress=$(grep -cE '^- \[ \]' "$f" 2>/dev/null; true)
  if [ "$bytes" -lt 1024 ]; then human="${bytes} B"
  elif [ "$bytes" -lt 1048576 ]; then human=$(awk -v b="$bytes" 'BEGIN{printf "%.1f KB", b/1024}')
  else human=$(awk -v b="$bytes" 'BEGIN{printf "%.1f MB", b/1048576}')
  fi
  printf '%s\n%s\n%s\n%s\n%s\n' "$lines" "$total" "$completed" "$inprogress" "$human"
}

ensure_aliases_file() {
  if [ ! -f "$ALIASES_FILE" ]; then
    printf '{\n  "version": "1.0.0",\n  "aliases": {},\n  "metadata": { "totalCount": 0, "lastUpdated": "" }\n}\n' > "$ALIASES_FILE"
  fi
}

# Reverse lookup: given a session filename basename, return comma-sep aliases pointing to it.
aliases_lookup() {
  local target="$1"; ensure_aliases_file
  python3 - "$ALIASES_FILE" "$target" <<'PY' 2>/dev/null || true
import json, sys
try:
    d = json.load(open(sys.argv[1]))
    names = [n for n, info in d.get("aliases", {}).items() if info.get("sessionPath") == sys.argv[2]]
    print(",".join(names))
except Exception:
    pass
PY
}

# Forward lookup: given an alias name, return its sessionPath (or empty).
alias_resolve() {
  local name="$1"; ensure_aliases_file
  python3 - "$ALIASES_FILE" "$name" <<'PY' 2>/dev/null || true
import json, sys
try:
    d = json.load(open(sys.argv[1]))
    print(d.get("aliases", {}).get(sys.argv[2], {}).get("sessionPath", ""))
except Exception:
    pass
PY
}

# Resolve an identifier (short-id, alias, date, or full path) to an absolute .tmp path.
# Prints path on stdout; returns 1 if not found.
resolve_session_identifier() {
  local ident="$1"

  # 1. Absolute path
  if [ -f "$ident" ]; then echo "$ident"; return 0; fi

  # 2. Alias name
  local via_alias
  via_alias=$(alias_resolve "$ident")
  if [ -n "$via_alias" ] && [ -f "$SESS_DIR/$via_alias" ]; then
    echo "$SESS_DIR/$via_alias"; return 0
  fi

  # 3. Short-id → latest file with that short-id suffix
  local by_shortid
  by_shortid=$(find "$SESS_DIR" -maxdepth 1 -type f -name "*-${ident}-session.tmp" 2>/dev/null | sort | tail -1)
  if [ -n "$by_shortid" ]; then echo "$by_shortid"; return 0; fi

  # 4. Date (YYYY-MM-DD) → most-recently-modified file for that date
  if echo "$ident" | grep -Eq '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'; then
    local by_date
    by_date=$(ls -t "$SESS_DIR/${ident}-"*-session.tmp 2>/dev/null | head -1)
    [ -n "$by_date" ] && { echo "$by_date"; return 0; }
  fi

  return 1
}

# Atomic write helpers for the aliases JSON file. Called by alias-set.sh / alias-remove.sh.
# Usage: aliases_write <python-snippet-that-mutates-`data`>
aliases_write() {
  local mutator="$1"
  ensure_aliases_file
  python3 - "$ALIASES_FILE" <<PY
import json, os, shutil, datetime
path = "$ALIASES_FILE"
with open(path) as f: data = json.load(f)
$mutator
data["metadata"] = {
    "totalCount": len(data.get("aliases", {})),
    "lastUpdated": datetime.datetime.utcnow().isoformat() + "Z"
}
tmp, bak = path + ".tmp", path + ".bak"
if os.path.exists(path): shutil.copy(path, bak)
with open(tmp, "w") as f: json.dump(data, f, indent=2)
os.rename(tmp, path)
PY
}
