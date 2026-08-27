---
name: repo-bootstrap
description: Create a CLAUDE.md at the root of a repository when one is missing. Follows Anthropic's official CLAUDE.md guidance. Use when a repo has no CLAUDE.md or AGENTS.md file.
version: 2.0.0
---

# Repo Bootstrap

Use this skill when a repository lacks a `CLAUDE.md` and needs one for Claude Code to understand the project.

## Scope (What This Skill Does)

Creates exactly one file:
- `CLAUDE.md` at the repository root

## Explicitly Out of Scope

- Does NOT create `.claude/settings.json` — hooks are configured globally in `~/.claude/settings.json`.
- Does NOT create `.claude/sessions/` — session summaries live globally in `~/.claude/session-data/`.
- Does NOT create session handoff files — session-end hook generates them automatically on every Claude response.

## Procedure

1. Inspect the repository deeply (source folders, package manifests, test setup, CI config, README).
2. Read existing `CLAUDE.md` or `AGENTS.md` if present. Preserve any useful repo-specific facts before overwriting.
3. Write `CLAUDE.md` following Anthropic's official template (below).
4. Keep content repo-specific — do not duplicate global rules from `~/.claude/rules/*.md`.

## CLAUDE.md Template (Anthropic official pattern)

```markdown
# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

<1-3 sentence summary of what this repo is and does>

## Key Commands

- `<build command>`
- `<test command>`
- `<lint command>`
- `<run/dev command>`

## Architecture

<Folder-by-folder or module-by-module explanation of structure>

## Code Style

<Language/framework conventions enforced in this repo>

## Testing

<Test framework, how to run tests, coverage expectations>

## Development Environment

<Setup steps, dependencies, env vars, prerequisites>

## Repo Etiquette

<Commit conventions, PR process, branch naming>

## Notable Warnings

<Anything Claude should avoid or be cautious about in this repo>
```

## Rules

- Be smart, not destructive. Replace weak structure; keep useful facts.
- Focus on repo-specific truth. Global workflow defaults belong in `~/.claude/rules/`.
- Skip sections that don't apply to this repo (e.g., no tests → omit `## Testing`).
- Reference: https://docs.anthropic.com/en/docs/claude-code/memory
