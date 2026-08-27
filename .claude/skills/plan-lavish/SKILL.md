---
name: plan-lavish
description: Visual confirmation gate for /plan - render a plan artifact as a lavish-axi HTML review surface where the user annotates elements, chats, and clicks Approve plan or Request changes; approve counts as the typed confirmation. Use after /plan writes a plan, or when the user asks to review a plan in the browser.
argument-hint: "[path/to/name.plan.md]"
---

# Plan Lavish

Browser review loop for plan artifacts, built on the `lavish` skill (lavish-axi). The user reviews the rendered plan, annotates the exact element they mean, and delivers an **Approve plan / Request changes** verdict instead of typing a confirmation.

## Resolve the Plan

1. Explicit path argument.
2. Else the most recently modified `$WORKSPACE/plans/*.plan.md` - resolve the workspace per the agent-workspace rule:
   ```sh
   ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
   WORKSPACE="$(dirname "$ROOT")/$(basename "$ROOT")-workspace"
   ```
3. Else ask what to review.

## Workflow

1. Open the `plan` and `input` playbooks (`npx -y lavish-axi playbook plan`, `npx -y lavish-axi playbook input`), plus any others the content needs (diagram, comparison).
2. Render the plan to HTML at `.lavish/{name}.plan.html` (lavish's default location, gitignored). The `.plan.md` in `$WORKSPACE/plans/` stays the source of truth; the HTML is a disposable render.
   - Top of the artifact: a verdict form per the input playbook with two controls - **Approve plan** and **Request changes** - submitting exactly one queued prompt (`VERDICT: approve` / `VERDICT: request-changes`) via `window.lavish.queuePrompt()`.
   - When part of the plan is a flow, architecture, sequence, state machine, ER model, or dependency graph, author it as Mermaid via the diagram playbook - use a diagram when a picture reads faster than a paragraph; skip it for simple lists or tables. Never hand-build boxes-and-arrows from divs or ASCII art.
3. Invoke the `lavish` skill and follow its review loop (open, poll, reply, end - lavish owns serving, polling, layout_warnings, reopen rules, and visual guidance) with these deltas:
   - `VERDICT: approve` - plan CONFIRMED. End the session, then start implementing.
   - `VERDICT: request-changes`, annotations, or chat - apply the feedback to the `.plan.md` first, re-render the HTML (re-run the open command if the page does not refresh; open acts as resume), reply, keep looping.

## Rules

- Never edit only the HTML. Every accepted change lands in the `.plan.md` first, then re-render.
- Approve is equivalent to the typed "confirmed" in /plan's gate.
- The canvas is the conversation surface: one-line terminal updates while a session is open; never paste the full plan into chat alongside an open canvas.
- Sibling assets sit next to the HTML file, referenced by relative path.
