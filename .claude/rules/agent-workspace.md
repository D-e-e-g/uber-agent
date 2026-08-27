# Agent Workspace

Tactical, agent-produced workflow docs — PRDs, plans, research notes, codemaps, diagrams, run reports — do **not** belong in the code's git repo. They have no merge semantics (linear history is plenty), go stale as the code moves, and get lost across branches. Keep them in an **external workspace** beside the project: filesystem-accessible to the agent, persisted and recoverable, never committed with the code.

Evergreen docs stay in the repo: code, tests, `README`, `CONTRIBUTING`, `RUNBOOK`, standards, and genuine user-facing documentation.

## Location

The workspace is a sibling of the project root, named `<project>-workspace`:

```sh
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
WORKSPACE="$(dirname "$ROOT")/$(basename "$ROOT")-workspace"
```

Example: project at `~/projects/uber-agent-project/uber-agent` → workspace at `~/projects/uber-agent-project/uber-agent-workspace`.

Create it (and the subfolder you need) on first write; never fail because it's absent:

```sh
mkdir -p "$WORKSPACE"/{prds,plans,research,codemaps,diagrams,reports,reviews,tdd}
```

## What goes where

| Subfolder | Holds | Written by |
|---|---|---|
| `prds/` | requirement docs | `/plan-prd` |
| `plans/` | implementation plans, task lists | `/plan`, `/feature-dev` |
| `research/` | exploration + implementation notes | `/feature-dev`, ad-hoc |
| `codemaps/` | token-lean architecture maps | `/update-codemaps` |
| `diagrams/` | human-facing mermaid diagrams | `/update-diagrams` |
| `reports/` | run reports, audits, diffs | `/update-codemaps`, etc. |
| `reviews/` | PR review artifacts | `/code-review` |
| `tdd/` | TDD evidence reports | `/tdd-workflow` |

## Rules

- Never write these artifacts inside the code repo (`.claude/prds/`, `docs/CODEMAPS/`, `docs/diagrams/`, `.reports/`, etc.). Resolve `$WORKSPACE` and write there.
- When a skill hands off (PRD → plan → implementation), pass workspace paths, not repo paths.
- The workspace is the source of truth for tactical docs. Keep it current — update or delete stale files; never accumulate dated copies.
