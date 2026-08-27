#!/usr/bin/env bash
# help.sh — /sessions help. Prints usage and examples.
cat <<'EOF'
/sessions [subcommand] [args...]

Subcommands:
  list              List all sessions globally (default if no subcommand, limit 20)
  cwd               List sessions for the current working directory only
  load              Show stats summary for a session by id/alias/date/path
  alias             Create or remove an alias for a session
  unalias           Remove an alias
  aliases           List all aliases (formatted table)
  info              Show full details for a specific session
  help              Show this help

list/cwd flags:
  --limit N         Show only N sessions (list default 20; cwd unlimited)
  --date YYYY-MM-DD Filter by date
  --search <text>   Substring search across id/branch/worktree/alias/topic
  <bare keyword>    Same as --search <keyword> (positional shortcut)

Examples:
  /sessions                                # all sessions globally (limit 20)
  /sessions list                           # same as above
  /sessions cwd                            # current repo only
  /sessions list --search auth
  /sessions cwd --search auth
  /sessions backend                        # positional keyword (global list)
  /sessions load fb9d2c91
  /sessions load auth-refactor
  /sessions alias fb9d2c91 auth-refactor
  /sessions alias --remove auth-refactor
  /sessions unalias auth-refactor
  /sessions aliases
  /sessions info auth-refactor
EOF
