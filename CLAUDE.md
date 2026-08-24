# CLAUDE.md

Personal, single-user tool for one Uber delivery driver. Captures his own completed-trip and shift/session data and answers evidence-driven "when / where / what to drive" questions through a Claude conversational interface. Single-user by design - not productized, multi-tenant, or multi-platform.

## Where to start

Tactical agent docs (PRD, plans, research, codemaps, diagrams) live in the **agent workspace** beside this repo - `../uber-agent-workspace/` - not in version control with the code.

- `../uber-agent-workspace/prds/driver-analytics-agent.prd.md` - source-of-truth requirements (scope, milestones, risks, open questions).

Scope, constraints, and current status live in the PRD - not here.

## Testing conventions

- TDD (`npx vitest run`, bare, exit code read directly) is the whole cadence.
- Mutation checks are MANUAL and rare: only when a refactor moves logic that
  existing green tests were guarding (typically at code review's prompting).
  Start only from a clean, fully committed tree - never `git checkout`/`git restore`
  a file carrying uncommitted edits (that once wiped in-progress work). Plant one
  deliberate bug, run the suite bare, confirm the expected tests fail, then
  `git restore <file>`. No mutation framework: Stryker was trialed and removed
  on the driver's order.
