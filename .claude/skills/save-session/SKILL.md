---
name: save-session
description: Save current session state to a dated file in ~/.claude/session-data/ so work can be resumed in a future session with full context.
---

# Save Session Command

Capture everything that happened in this session — what was built, what worked, what failed, what's left — and write it to a dated file so the next session can pick up exactly where this one left off.

## When to Use

- End of a work session before closing Claude Code
- Before hitting context limits (run this first, then start a fresh session)
- After solving a complex problem you want to remember
- Any time you need to hand off context to a future session

## Process

### Step 1: Gather context

Before writing the file, collect:

- Read all files modified during this session (use git diff or recall from conversation)
- Review what was discussed, attempted, and decided
- Note any errors encountered and how they were resolved (or not)
- Check current test/build status if relevant

### Step 2: Create the sessions folder if it doesn't exist

Create the canonical sessions folder in the user's Claude home directory:

```bash
mkdir -p ~/.claude/session-data
```

### Step 3: Determine the canonical short-id and write the session file

The short-id MUST be derived from this conversation's UUID so that `/save-session` writes to the **same file** the Stop hook (`session-end.sh`) is maintaining — instead of creating a duplicate. This matches ECC's convention (`getSessionIdShort()` in their `lib/utils.js`).

Use this priority chain (run as a bash block, capture `SHORT_ID`):

```bash
SHORT_ID=""
# 1. Prefer $CLAUDE_SESSION_ID env var (last 8 chars, sanitized)
if [ -n "${CLAUDE_SESSION_ID:-}" ]; then
  SHORT_ID=$(printf '%s' "$CLAUDE_SESSION_ID" | awk '{print substr($0, length-7)}' | tr -cd '[:alnum:]_-')
fi
# 2. Fallback: most-recently-modified .jsonl in this project's transcripts dir
if [ -z "$SHORT_ID" ]; then
  PROJ_DIR="$HOME/.claude/projects/$(pwd -P | sed 's|/|-|g')"
  LATEST=$(ls -t "$PROJ_DIR"/*.jsonl 2>/dev/null | head -1)
  if [ -n "$LATEST" ]; then
    SHORT_ID=$(basename "$LATEST" .jsonl | awk '{print substr($0, length-7)}' | tr -cd '[:alnum:]_-')
  fi
fi
# 3. Final fallback: cwd basename, then literal "default"
if [ -z "$SHORT_ID" ]; then
  SHORT_ID=$(basename "$PWD" | tr -cd '[:alnum:]_-')
fi
SHORT_ID="${SHORT_ID:-default}"
```

Filename rules (must match `SESSION_FILENAME_REGEX` in ECC's `session-manager.js`):
- Allowed characters: `a-z` / `A-Z`, `0-9`, `-`, `_`
- Recommended: lowercase letters, digits, hyphens, 8+ chars

Final path: `~/.claude/session-data/$(date +%Y-%m-%d)-${SHORT_ID}-session.tmp`

**This file likely already exists** (the Stop hook creates and updates it). `/save-session` writes the rich structured handoff to it, **overwriting** the hook's auto-summary. The next Stop hook tick will append a fresh `<!-- SUMMARY:START -->...<!-- SUMMARY:END -->` block at the end (the hook's idempotent append-on-missing-markers logic). Result: one file per conversation, holding both the structured handoff and the auto-summary.

### Step 4: Populate the file with all sections below

Write every section honestly. Do not skip sections — write "Nothing yet" or "N/A" if a section genuinely has no content. An incomplete file is worse than an honest empty section.

### Step 5: Show the file to the user

After writing, display the full contents and ask:

```
Session saved to [actual resolved path to the session file]

Does this look accurate? Anything to correct or add before we close?
```

Wait for confirmation. Make edits if requested.

---

## Session File Format

```markdown
# Session: YYYY-MM-DD

**Started:** [approximate time if known]
**Last Updated:** [current time]
**Project:** [project name or path]
**Topic:** [one-line summary of what this session was about]

---

## What We Are Building

[1-3 paragraphs describing the feature, bug fix, or task. Include enough
context that someone with zero memory of this session can understand the goal.
Include: what it does, why it's needed, how it fits into the larger system.]

---

## What WORKED (with evidence)

[List only things that are confirmed working. For each item include WHY you
know it works — test passed, ran in browser, Postman returned 200, etc.
Without evidence, move it to "Not Tried Yet" instead.]

- **[thing that works]** — confirmed by: [specific evidence]
- **[thing that works]** — confirmed by: [specific evidence]

If nothing is confirmed working yet: "Nothing confirmed working yet — all approaches still in progress or untested."

---

## What Did NOT Work (and why)

[This is the most important section. List every approach tried that failed.
For each failure write the EXACT reason so the next session doesn't retry it.
Be specific: "threw X error because Y" is useful. "didn't work" is not.]

- **[approach tried]** — failed because: [exact reason / error message]
- **[approach tried]** — failed because: [exact reason / error message]

If nothing failed: "No failed approaches yet."

---

## What Has NOT Been Tried Yet

[Approaches that seem promising but haven't been attempted. Ideas from the
conversation. Alternative solutions worth exploring. Be specific enough that
the next session knows exactly what to try.]

- [approach / idea]
- [approach / idea]

If nothing is queued: "No specific untried approaches identified."

---

## Current State of Files

[Every file touched this session. Be precise about what state each file is in.]

| File              | Status         | Notes                      |
| ----------------- | -------------- | -------------------------- |
| `path/to/file.ts` | Complete       | [what it does]             |
| `path/to/file.ts` | In Progress    | [what's done, what's left] |
| `path/to/file.ts` | Broken         | [what's wrong]             |
| `path/to/file.ts` | Not Started    | [planned but not touched]  |

If no files were touched: "No files modified this session."

---

## Decisions Made

[Architecture choices, tradeoffs accepted, approaches chosen and why.
These prevent the next session from relitigating settled decisions.]

- **[decision]** — reason: [why this was chosen over alternatives]

If no significant decisions: "No major decisions made this session."

---

## Blockers & Open Questions

[Anything unresolved that the next session needs to address or investigate.
Questions that came up but weren't answered. External dependencies waiting on.]

- [blocker / open question]

If none: "No active blockers."

---

## Exact Next Step

[If known: The single most important thing to do when resuming. Be precise
enough that resuming requires zero thinking about where to start.]

[If not known: "Next step not determined — review 'What Has NOT Been Tried Yet'
and 'Blockers' sections to decide on direction before starting."]

---

## Environment & Setup Notes

[Only fill this if relevant — commands needed to run the project, env vars
required, services that need to be running, etc. Skip if standard setup.]

[If none: omit this section entirely.]
```

---

## Notes

- Each session gets its own file — never append to a previous session's file
- The "What Did NOT Work" section is the most critical — future sessions will blindly retry failed approaches without it
- If the user asks to save mid-session (not just at the end), save what's known so far and mark in-progress items clearly
- The file is meant to be read by Claude at the start of the next session via `/resume-session`
- Use the canonical global session store: `~/.claude/session-data/`
- Prefer the short-id filename form (`YYYY-MM-DD-<short-id>-session.tmp`) for any new session file
