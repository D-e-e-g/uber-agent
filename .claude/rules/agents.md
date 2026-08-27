# Agent Orchestration

## Available Agents

Located in:
- `~/.claude/agents/` (user-level agents)
- `repo/.claude/agents/` (repo-level agents)

| Agent | Purpose | When to Use |
|-------|---------|-------------|
| planner | Implementation planning | Complex features, refactoring |
| architect | System design | Architectural decisions |
| tdd-guide | Test-driven development | New features, bug fixes |
| code-reviewer | Code review | After writing code |
| build-error-resolver | Fix build errors | When build fails |
| e2e-runner | E2E testing | Critical user flows |
| refactor-cleaner | Dead code cleanup | Code maintenance (after green validation) |
| doc-updater | Documentation | Updating docs |

## Immediate Agent Usage

No user prompt needed:
1. Complex feature requests - Use **planner** agent
2. Code just written/modified - Use **code-reviewer** agent
3. Bug fix or new feature - Use **tdd-guide** agent
4. Architectural decision - Use **architect** agent
5. Build or toolchain failure - Use **build-error-resolver** agent
6. Post-green cleanup pass - Use **refactor-cleaner** agent
7. End-to-end flow verification - Use **e2e-runner** agent
8. Documentation or repo map update - Use **doc-updater** agent

Delegate proactively when the task benefits from specialization, context isolation, or a clean review pass. Do not wait for the user to explicitly ask for delegation when the workflow clearly benefits from it.

## Parallel Task Execution

ALWAYS use parallel Task execution for independent operations:

```markdown
# GOOD: Parallel execution
Launch 3 agents in parallel:
1. Agent 1: Security-focused code review of auth module
2. Agent 2: Performance review of cache system
3. Agent 3: Type checking of utilities

# BAD: Sequential when unnecessary
First agent 1, then agent 2, then agent 3
```

## Multi-Perspective Analysis

For complex problems, use split role sub-agents:
- Factual reviewer
- Senior engineer
- Security expert
- Consistency reviewer
- Redundancy checker
