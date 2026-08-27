#!/usr/bin/env bash
# aliases-list.sh — /sessions aliases subcommand. Prints formatted alias table.
set -uo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

ensure_aliases_file
python3 - "$ALIASES_FILE" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
aliases = d.get("aliases", {})
if not aliases:
    print("No aliases defined yet.")
    print("Create one with: /sessions alias <session-id> <name>")
    sys.exit(0)
print(f"{'ALIAS':<24}  {'CREATED (UTC)':<22}  SESSION FILE")
print("─" * 90)
for name in sorted(aliases, key=lambda n: aliases[n].get("createdAt", ""), reverse=True):
    info = aliases[name]
    created = info.get("createdAt", "")[:19].replace("T", " ")
    sp = info.get("sessionPath", "")
    print(f"{name:<24}  {created:<22}  {sp}")
print()
print(f"Total: {len(aliases)} alias(es)")
PY
