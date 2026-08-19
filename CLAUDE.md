# CLAUDE.md

Personal, single-user tool for one Uber delivery driver. Captures his own completed-trip and shift/session data and answers evidence-driven "when / where / what to drive" questions through a Claude conversational interface. Single-user by design - not productized, multi-tenant, or multi-platform.

## Where to start

Tactical agent docs (PRD, plans, research, codemaps, diagrams) live in the **agent workspace** beside this repo - `../uber-agent-workspace/` - not in version control with the code.

- `../uber-agent-workspace/prds/driver-analytics-agent.prd.md` - source-of-truth requirements (scope, milestones, risks, open questions).
- `../uber-agent-workspace/prds/capability-test.md` - the fixed 10-question MVP exit gate.
- `../uber-agent-workspace/research/capture-findings.md` - capture/ingestion implementation notes (the "how").

Scope, constraints, and current status live in the PRD - not here.

## Testing conventions

- Mutation verification = targeted Stryker runs (`npx stryker run --mutate <file>`
  or `npm run test:mutation` for the full audit) - never hand-edit source to
  plant mutants. TDD (`npm test`) is the fast inner loop; Stryker is the
  periodic audit. Survived mutants are triaged into either a new test or a
  documented acceptance (equivalent mutants exist; 100% score is not the goal).
