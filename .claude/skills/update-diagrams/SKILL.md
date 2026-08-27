---
description: Regenerate human-facing architecture and progress diagrams in the agent workspace from the codebase and any planning docs.
---

# Update Diagrams

Generate or refresh the human-facing mermaid diagrams in the agent workspace's `diagrams/` (tactical context, not code — see the agent-workspace rule):

```bash
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
WORKSPACE="$(dirname "$ROOT")/$(basename "$ROOT")-workspace"
mkdir -p "$WORKSPACE/diagrams"
```

Codemaps brief the AI; these diagrams brief the human — optimize for at-a-glance readability.

## Step 1: Identify Sources of Truth

Use what exists, skip what doesn't:

| Source | Provides |
|--------|----------|
| Code, schemas, configs | Actual architecture — always available, always authoritative |
| PRD / requirements docs | Target architecture, milestones, scope |
| Plan / phase files | Breakdown of in-progress work |
| Derived docs (`$WORKSPACE/codemaps/`, generated docs) | Shortcut input — only if fresh (Step 2) |

- A mature repo may have no PRD or plan files at all — derive everything from the code
- Where docs and code disagree, the code wins

## Step 2: Staleness Check

- A derived doc is fresh if its freshness header date (`<!-- Generated: ... -->`) is not older than the newest file it summarizes
- Stale, or no freshness header → don't use it as input
- When in doubt, review the codebase directly

## Step 3: Update the Architecture Diagram

`$WORKSPACE/diagrams/architecture.md` — reuse an existing architecture/target diagram file if one is already there.

1. One mermaid diagram of the system: components and how data/control flows between them
2. With a PRD: draw the target system; tag nodes with milestone/phase ownership
3. Without one: draw the system as the code actually is
4. Update only on real change — don't churn the file

## Step 4: Update the Progress Diagram

`$WORKSPACE/diagrams/progress.md` — only if a roadmap exists (PRD milestones, plan phases); skip otherwise.

1. One mermaid diagram of the stages, status-colored: done / in progress / pending
2. Expand the current stage into its concrete pieces, each marked present/missing per the repo scan
3. Status comes from the repo, not the docs — a stage marked done with no artifacts in the code gets flagged, not painted green

## Step 5: Add "Where We Are" Summary

Under the progress diagram, in the same file — no separate report file:

- 3–6 bullets translating repo facts into the picture (what exists, what's missing, what's next)
- Each bullet maps to something visible in the diagram

## Step 6: Add Freshness Header

Stamp both files so the next run (and Step 2) can judge them:

```markdown
<!-- Generated: 2026-06-11 | Sources: <files read> -->
```

## Rules

- **Readable at a glance**: these diagrams are for humans — if it needs studying, it failed
- **Layout fits the content**: `flowchart TD` for pipelines, `LR` for timelines/roadmaps; use a proven convention (`erDiagram` for data models, `sequenceDiagram` for interactions) when it matches better
- **Minimal nesting**: avoid nested subgraphs; prefer plain labeled nodes
- **Color carries status meaning only**, never decoration
- **Inline mermaid only**: GitHub and VS Code preview render it; no `.mmd`/`.svg`/`.png` files to keep in sync
- **Finish with a 2–3 line summary in chat** of what changed — not a report file
