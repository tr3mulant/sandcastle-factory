# sandcastle-factory

## Gotchas (Sandcastle 0.20.0)

- `/mattpocock-skills:implement` has `disable-model-invocation`, so a prompt starts it only as its first line (see `prompts/work-issue.md`).
- Verify, push and PR live in the prompt, not in `src/work.ts`, though `work()` could run them between `sandbox.run()` and `sandbox.close()`: only the agent finds the repo's checks, fixes one that fails, and writes the PR. `work()` judges the outcome afterwards: a PR opened, or the issue labeled `ready-for-human`, else the run failed.
- `.env` holds the tokens, and only the user edits it. Never read, print or edit it. `npm run work` loads it, so tokens never enter the chat. If a hook blocks a command that touches `.env`, it's doing its job, so don't try to get around it.

## Logs

Every log the factory writes lives under `.logs/`, one folder per kind, with UTC times: `factory/<day>.log`, `agents/<owner>/<repo>/<stamp>-<issue>-<agent>-<model>.log`, `builds/<owner>/<repo>/<stamp>-<issue>-<action>-<image>.log`. A new log follows this layout, its path function beside the others in `src/logs.ts`, and ends in `.log` so the 30-day cleanup covers it. To see which skills a run called, read its agent log. The README's Logs section has the details.

## State Version

Two Factory Versions share the state `test/state-version.test.ts` pins. When that test fails, decide whether a run on the previous State Version still works beside the change; if not, bump `STATE_VERSION` in `src/state.ts`. A Sandcastle version change always bumps. See ADR 0002.

## Writing prompts

Use the `mattpocock-skills:writing-for-agents` skill when editing `prompts/` or this file, and `mattpocock-skills:grilling` to stress-test a new loop's design (generate step, scheduler, caps) with the user before building it.

## Agent skills

### Issue tracker

Issues live in GitHub Issues for `tr3mulant/sandcastle-factory` (via `gh`). See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: root `GLOSSARY.md` + `docs/adr/`. See `docs/agents/domain.md`.

### Verifying the Claim Gate and Hand-back

After changing the claim, the Claim Gate or the Hand-back, run `.agents/skills/verifying-claim-gate/check.sh`. See `.agents/skills/verifying-claim-gate/SKILL.md`.

### Branching

Branches are `feat/`, `fix/`, `docs/`, `research/` or `chore/`, with the issue number when there is one; worktrees live in `.agents/worktrees/`. See `docs/agents/branching.md`.
