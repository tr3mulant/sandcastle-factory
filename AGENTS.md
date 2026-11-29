# sandcastle-factory

## Worktrees

Create git worktrees outside this checkout, at `../sandcastle-factory-worktrees/<name>`, always starting from the latest default branch:

```
git fetch origin && git worktree add ../sandcastle-factory-worktrees/<name> -b <branch> origin/HEAD
```

(If `origin/HEAD` is missing, run `git remote set-head origin --auto` once.) Never use a tool's built-in worktree location inside the repo. Remove the worktree when done.

## Agent skills

### Issue tracker

GitHub Issues on tr3mulant/sandcastle-factory, via `gh`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: needs-triage, needs-info, ready-for-agent, ready-for-human, wontfix. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context. See `docs/agents/domain.md`.
