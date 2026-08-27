---
name: branch
description: Put the working tree on the right feature branch before implementation. Run after a plan is approved, before TDD or coding.
---

# Branch

## Detect

```bash
git rev-parse --is-inside-work-tree 2>/dev/null || echo NOT_A_REPO
```

`NOT_A_REPO` → report "not a git repo — skipping branch setup", stop.

## Git State

```bash
git branch --show-current
git status --porcelain
```

## Branch Decision

| Current State | Action |
|---|---|
| On feature branch | Use current branch |
| On main, clean working tree | Create feature branch: `git checkout -b feat/{plan-name}` |
| On main, dirty working tree | **STOP** — Ask user to stash or commit first |
| In a git worktree for this feature | Use the worktree |

`{plan-name}`: kebab-case slug of the approved plan's subject, taken from conversation context.

## Sync Remote

```bash
git pull --rebase origin "$(git branch --show-current)" 2>/dev/null || true
```

**Done:** report the branch work proceeds on — created or reused.
