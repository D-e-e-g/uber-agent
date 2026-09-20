# CLAUDE.md

Personal, single-user tool for one Uber delivery driver. Captures his own completed-trip and shift/session data and answers evidence-driven "when / where / what to drive" questions through a Claude conversational interface. Single-user by design - not productized, multi-tenant, or multi-platform.

## Where to start

Tactical agent docs (PRD, plans, research, codemaps, diagrams) live in the **agent workspace** beside this repo - `../uber-agent-workspace/` - not in version control with the code.

- `../uber-agent-workspace/prds/driver-analytics-agent.prd.md` - source-of-truth requirements (scope, milestones, risks, open questions).

Scope, constraints, and current status live in the PRD - not here.

## Testing conventions

- Proof-first cadence: per task, prove the **user-visible contract** with the
  proof that matches the risk. Each plan task names its **Proof:**
  `reconcile test` | `golden` | `cli-e2e` | `unit: <rule>` | `manual evidence`.
  - Pure domain rule (cents, checksum, day identity, 4 AM join): strict
    red -> green on that behavior; the test text reads like the PRD rule.
  - CLI / ingest glue: extend the thin REAL CLI or ingest-path tests; no pile
    of mocked-argv unit tests.
  - Prompt / extraction tweak: the golden eval is the bar; no shallow unit
    tests around prompt strings.
  - Refactor with good guards already: a mutation check or one killer test if
    review asks - not a full TDD restart.
  - Throwaway spike: no ceremony; throw it away or add tests when it graduates.
- Always-on: the gates (`npx vitest run`, bare, exit code read directly; tsc;
  eslint; prettier; build), the golden eval, and the requirement tests.
  `/tdd-workflow` is NOT a mandatory opener for every task. Coverage is a
  signal, never a merge bar.
- Trust boundary: screenshots and LLM JSON are untrusted; reconcile is the
  line; CSVs on the far side are trusted. The model proposes, the harness
  decides.
- Mutation checks are MANUAL and rare: only when a refactor moves logic that
  existing green tests were guarding (typically at code review's prompting).
  Start only from a clean, fully committed tree - never `git checkout`/`git restore`
  a file carrying uncommitted edits (that once wiped in-progress work). Plant one
  deliberate bug, run the suite bare, confirm the expected tests fail, then
  `git restore <file>`. No mutation framework: Stryker was trialed and removed
  on the driver's order.
