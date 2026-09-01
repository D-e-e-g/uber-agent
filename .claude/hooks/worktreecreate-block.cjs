#!/usr/bin/env node
/**
 * WorktreeCreate Hook — unconditional block.
 *
 * Fires when Claude Code is about to create a worktree via ANY native path:
 *   - Agent tool with isolation: "worktree"
 *   - EnterWorktree tool
 *   - claude --worktree <name> CLI flag
 *
 * User manages worktrees manually with plain `git worktree add`, which does
 * NOT fire this event. So this hook only catches Claude-Code-initiated
 * worktree creation, never user-shell-initiated.
 *
 * Exit codes:
 *   2 - BLOCK (always)
 */
'use strict';

const MAX_STDIN = 1024 * 1024;
let raw = '';

function run(rawInput) {
  return {
    stdout: typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput),
    stderr: [
      '[Hook] BLOCKED: Claude Code worktree creation.',
      '[Hook] User manages worktrees manually with `git worktree add`.',
    ].join('\n'),
    exitCode: 2,
  };
}

if (require.main === module) {
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    if (raw.length < MAX_STDIN) {
      const remaining = MAX_STDIN - raw.length;
      raw += chunk.substring(0, remaining);
    }
  });

  process.stdin.on('end', () => {
    const result = run(raw);
    process.stderr.write(`${result.stderr}\n`);
    process.stdout.write(String(result.stdout || ''));
    process.exit(result.exitCode);
  });
}

module.exports = { run };
