# Commit Authorization

## Workflow Checkpoint Commits

When a skill or agent's written workflow prescribes a commit, invoking
that skill or agent authorizes it — commit without a separate
confirmation. Treat this as a standing, advance authorization for
workflow checkpoint commits (`test:` / `fix:` / `feat:` / `refactor:`).

Local commits only. This does not authorize `git push`, PR creation,
history rewrites, or operations on shared branches — those still need
an explicit request.
