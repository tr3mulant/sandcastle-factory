# sandcastle-factory

## Gotchas (Sandcastle 0.14.1)

- `/mattpocock-skills:implement` has `disable-model-invocation`, so a prompt starts it only as its first line (see `prompts/work-issue.md`).
- Sandcastle has no hook after the agent finishes, so verify, push and PR live in the prompt, not in `src/work.ts`.
- `.env` holds the tokens, and only the user edits it. Never read, print or edit it. `npm run work` loads it, so tokens never enter the chat. If a hook blocks a command that touches `.env`, it's doing its job, so don't try to get around it.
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
