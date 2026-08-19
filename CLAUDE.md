# CLAUDE.md

Personal, single-user tool for one Uber delivery driver. Captures his own completed-trip and shift/session data and answers evidence-driven "when / where / what to drive" questions through a Claude conversational interface. Single-user by design - not productized, multi-tenant, or multi-platform.

## Where to start

Tactical agent docs (PRD, plans, research, codemaps, diagrams) live in the **agent workspace** beside this repo - `../uber-agent-workspace/` - not in version control with the code.

- `../uber-agent-workspace/prds/driver-analytics-agent.prd.md` - source-of-truth requirements (scope, milestones, risks, open questions).
- `../uber-agent-workspace/prds/capability-test.md` - the fixed 10-question MVP exit gate.
- `../uber-agent-workspace/research/capture-findings.md` - capture/ingestion implementation notes (the "how").

Scope, constraints, and current status live in the PRD - not here.

## Testing conventions

- TDD (`npm test`, bare, exit code read directly) is the whole cadence.
- Mutation checks are MANUAL and rare: only when a refactor moves logic that
  existing green tests were guarding (typically at code review's prompting).
  Plant one deliberate bug on a FULLY COMMITTED tree, run the suite bare,
  confirm the expected tests fail, restore with `git checkout <file>`.
- StrykerJS is installed but DORMANT - a one-time baseline exists (see the
  workspace reports/mutation-baseline.md). `npm run test:mutation` is NOT part
  of the development cadence; do not run it unprompted.
