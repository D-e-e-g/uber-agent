---
name: sessions
description: Manage saved Claude Code sessions — list, load, alias (tag), and inspect session history and metadata.
---

# Sessions Command

Self-contained `/sessions` skill:
- `SKILL.md` — this file, thin dispatcher
- `scripts/common.sh` — shared helpers (env vars, aliases JSON I/O, identifier resolver)
- `scripts/list.sh` — list subcommand (all sessions globally)
- `scripts/cwd.sh` — list subcommand scoped to the current working directory
- `scripts/load.sh` — load subcommand
- `scripts/alias-set.sh` — create alias
- `scripts/alias-remove.sh` — remove alias (shared by `unalias` and `alias --remove`)
- `scripts/aliases-list.sh` — formatted alias table
- `scripts/info.sh` — session detail view
- `scripts/help.sh` — usage/examples printer

## Usage

```
/sessions [subcommand] [args...]

Subcommands:
  list              List all sessions globally (default if no subcommand, limit 20)
  cwd               List sessions for the current working directory only
  load              Load a session by id/alias/date/path
  alias             Create or remove an alias
  unalias           Remove an alias
  aliases           List all aliases (formatted table)
  info              Show details for a specific session
  help              Show this help

List/cwd flags:
  --limit N         Show only N sessions (list default 20; cwd unlimited)
  --date YYYY-MM-DD Filter by date
  --search <text>   Substring search across id/branch/worktree/alias/topic
  <bare keyword>    Same as --search <keyword> (positional shortcut)
```

## Examples

```
/sessions                               # list all sessions globally (limit 20)
/sessions list                          # same as above
/sessions cwd                           # list sessions for the current repo only
/sessions list --limit 10
/sessions list --date 2026-04-24
/sessions list --search auth
/sessions cwd --search auth
/sessions backend                       # positional keyword (global list)
/sessions load fb9d2c91
/sessions load auth-refactor
/sessions load 2026-04-24
/sessions alias fb9d2c91 auth-refactor
/sessions alias --remove auth-refactor
/sessions unalias auth-refactor
/sessions aliases
/sessions info auth-refactor
```

## Dispatcher

Run this bash block. It just forwards `$ARGUMENTS` to the appropriate script in `scripts/`.

```bash
SKILL_DIR="$HOME/.claude/skills/sessions"
SCRIPTS="$SKILL_DIR/scripts"
ARGS="${ARGUMENTS:-}"

# zsh compat: force bash-style word-splitting of $ARGS
[ -n "${ZSH_VERSION:-}" ] && setopt SH_WORD_SPLIT 2>/dev/null

set -- $ARGS
SUB="${1:-}"

case "$SUB" in
  list|"")
    shift 2>/dev/null || true
    bash "$SCRIPTS/list.sh" "$@"
    ;;
  cwd)
    shift
    bash "$SCRIPTS/cwd.sh" "$@"
    ;;
  load)
    shift
    bash "$SCRIPTS/load.sh" "$@"
    ;;
  alias)
    shift
    if [ "${1:-}" = "--remove" ]; then
      shift
      bash "$SCRIPTS/alias-remove.sh" "$@"
    else
      bash "$SCRIPTS/alias-set.sh" "$@"
    fi
    ;;
  unalias)
    shift
    bash "$SCRIPTS/alias-remove.sh" "$@"
    ;;
  aliases)
    bash "$SCRIPTS/aliases-list.sh"
    ;;
  info)
    shift
    bash "$SCRIPTS/info.sh" "$@"
    ;;
  help|--help|-h)
    bash "$SCRIPTS/help.sh"
    ;;
  *)
    # Unknown first token → treat as positional keyword for list
    bash "$SCRIPTS/list.sh" "$@"
    ;;
esac
```

## Column Reference

| Column | Source |
|---|---|
| ID | short-id |
| DATE | filename date |
| TIME | mtime HH:MM |
| BRANCH | `**Branch:**` |
| WORKTREE | basename of `**Worktree:**` |
| ALIAS | reverse lookup in aliases.json |
| TOPIC | `**Topic:**` → first task bullet → fallback |

## Aliases Storage

File: `~/.claude/session-aliases.json`
```json
{
  "version": "1.0.0",
  "aliases": {
    "auth-refactor": {
      "sessionPath": "2026-04-24-fb9d2c91-session.tmp",
      "createdAt": "2026-04-24T14:00:00.000Z"
    }
  },
  "metadata": { "totalCount": 1, "lastUpdated": "..." }
}
```
Atomic writes via `.tmp` + rename + `.bak` backup.

## Storage & Notes

- Sessions are markdown files in `~/.claude/session-data/`, named `YYYY-MM-DD-<id>-session.tmp`. The session-start hook prunes them after 30 days (`SESSION_RETENTION_DAYS`).
- Aliases live in `~/.claude/session-aliases.json` (structure under [Aliases Storage](#aliases-storage)) — atomic writes via `.tmp` + rename + `.bak`.
- Session IDs can be shortened — the first 4–8 chars are usually unique.
- `load` and `info` accept a short-id, alias name, date, or full path.
- `list` (the default) is global with limit 20; `cwd` is the same view scoped to the current working directory, with no limit.
- Positional keyword == `--search <keyword>` (shortcut).
- No explicit `--help`; this SKILL.md body is the help.
