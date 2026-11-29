# sandcastle-factory

## Worktrees

Create git worktrees outside this checkout, at `../sandcastle-factory-worktrees/<name>`, always starting from the latest default branch:

```
git fetch origin && git worktree add ../sandcastle-factory-worktrees/<name> -b <branch> origin/HEAD
```

(If `origin/HEAD` is missing, run `git remote set-head origin --auto` once.) Never use a tool's built-in worktree location inside the repo. Remove the worktree when done.

`main` takes PRs only (ruleset, no bypass). Write PR bodies with the `mattpocock-skills:pr` skill.

## Gotchas (Sandcastle 0.14.1)

- `/mattpocock-skills:implement` has `disable-model-invocation`, so a prompt starts it only as its first line (see `prompts/work-issue.md`).
- Sandcastle has no hook after the agent finishes, so verify, push and PR live in the prompt, not in `work.ts`.
- `.env` holds the tokens and only the user edits it. A user hook blocks any Bash command that touches a `.env` file; `npm run work` loads it, so tokens never enter the chat.
- To see which skills a run actually called, read its session log on the VM: `~/.claude/projects/-home-ubuntu-repos-<repo>/`.

## Writing prompts

Use the `mattpocock-skills:writing-for-agents` skill when editing `prompts/` or this file, and `mattpocock-skills:grilling` to stress-test a new loop's design (generate step, scheduler, caps) with the user before building it.

## Agent skills

### Issue tracker

Issues live in GitHub Issues for `tr3mulant/sandcastle-factory` (via `gh`). See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: root `GLOSSARY.md` + `docs/adr/`. See `docs/agents/domain.md`.

### Branching

Branches are `feat/`, `fix/`, `docs/`, `research/` or `chore/`, with the issue number when there is one; worktrees live in `.agents/worktrees/`. See `docs/agents/branching.md`.
