---
name: code-study-lavish
description: Turn a finished task's diff into a Lavish study artifact - concepts, good code, watch-outs, drills - tracking learned concepts in a ledger. Run after a task, cycle, or milestone completes, or on any commit range worth studying.
argument-hint: [focus, task, or commit range]
---

# Diff Study

Thin wrapper: this skill composes the study brief; the lavish skill renders it and runs the review loop. Runs after implementation + review, never before.

## 1. Scope

From session context: what just finished (task, cycle, or milestone) and its diff - commits since the previous checkpoint plus anything uncommitted. If `$ARGUMENTS` gives a range or focus, honor it: reword it for agent clarity and fold it into the brief.

## 2. Learner profile & concept ledger

`<repo-parent>/<repo-name>-workspace/learning/concept-ledger.md` (agent-workspace convention; create on first write). The file opens with a profile line, then one line per concept:

`level: <beginner | intermediate | senior> | language: <project's primary language>`
`- <concept> | first: <scope-slug> | seen: <n> | anki: yes|no`

Read it now. If the file or its `level:` line is missing, ask the user one short question before composing anything: their skill level in the project's primary language (beginner / intermediate / senior). Record the answer in this file. Never assume or hardcode a level - it differs per repo and per language. The file then does two jobs: the level calibrates how the artifact teaches (step 4), and the concept lines decide which concepts badge new vs reviewed-before, and which are already carded.

## 3. Triage

Correctness-critical (a silent bug corrupts data or output): domain math, schemas/types for persisted or exchanged data, parsing/serialization, date/time boundaries, file/DB writes, validation gates, tests encoding invariants. Glue: config, docs, formatting, scaffolding, generated files, lockfiles.

| Diff contains | Tier |
|---|---|
| only glue | skip - report that in one line, stop |
| logic, nothing correctness-critical | light - brief sections 1-2 |
| any correctness-critical code | full - all sections |

## 4. Invoke lavish

Invoke the lavish skill with a brief: the scope, the diff, the user's focus, and this rubric. Audience: set by the recorded `level` (concepts the ledger already records never need re-defining, at any level):

- **beginner** - assume no knowledge of the language's type system, standard library, or jargon. Define every term in plain everyday words the first time it appears (a concrete analogy beats a formal definition); never let a card use a word the page hasn't explained. Write card prose the way you would explain in conversation - short sentences building one idea at a time - never compressed info-dump summaries. Walk through each quoted snippet's execution as numbered steps tracing ONE pass through the code line by line, naming what each line does to real values from the diff or the project's data (actual inputs, actual outputs) - never a compressed summary of many passes ("it loops and they all match" teaches nothing the learner can't see). Quote snippets self-contained: include the declaration of every variable the highlighted lines use, so the learner never has to leave the card to find where a value comes from. Close each walkthrough with the literal contents of the variables involved (a small monospace values block: each stage's actual value on its own line), plus a contrast case showing the failure path where one exists. The learner should never have to ask how the shown code runs.
- **intermediate** - skip elementary syntax; define only non-obvious constructs and idioms, briefly. Spend the space on why-this-shape and trade-offs.
- **senior** - no language teaching; mention constructs only when genuinely unusual. Lead with design decisions, invariants, good-code exhibits, and watch-outs at architecture altitude.

Quote real snippets; omit any section with no real input. Artifact: `.lavish/<scope-slug>-study.html` (lavish's default location; keep `.lavish/` gitignored).

1. **Task context (the story first)** - before any code: why this task exists and where it sits in the plan/pipeline (what feeds it, what consumes it, why it was built in this order); what the cycle actually did (each commit in one plain-language line); why each new or major file was created, what it does, and why it matters; then a high-level flow of the main function(s) - numbered steps naming each helper and its job in one sentence, ending with what the output is and who consumes it. Plain language, no snippets - the reader should understand the whole task before seeing a line of code
2. **Changed-files map** - per file: why it changed, what it owns, read depth (line / module / skim)
3. **Language concepts** - each anchored to a diff snippet; badge per ledger: NEW, or REVIEWED BEFORE (first: <scope>). At beginner level, four beats per concept: plain words first (what the construct *is*), the snippet, a step-by-step walkthrough of how the snippet executes ending in a worked example with real project values, then why this code uses it; at higher levels drop the plain-words and walkthrough beats unless the construct is genuinely unusual
4. **Good-code exhibits** - snippet + why: names, contracts, encoded invariants, pure testable logic
5. **Improved in review** - before/after from review or refactor fixes
6. **Watch-outs** - sharp edges future diffs to these files must respect
7. **Drills** - 3 tiny exercises from this diff

Lavish owns serving, polling, feedback, and session end.

## 5. After the loop

- Update the ledger: add new concepts, bump seen counts. Record BOTH the card concepts and any foundational language concepts taught along the way (in card content or review Q&A - e.g. what a function, an interface, or map is), so future artifacts stop re-explaining what the learner already owns.
- Anki - never create cards automatically. If any new concept is card-worthy (important, non-elementary, not `anki: yes` in the ledger), ask in one short line - no deck for this repo yet (check via the anki-cards script `status`): "No Anki deck for <repo> - create one and card these concepts: <list>?"; deck exists: "New concepts from this study: <list> - add to the <repo> deck?". Only on yes, invoke the anki-cards skill; set `anki: yes` after carding. Nothing card-worthy → skip silently.
