# sandcastle-factory

Runs Claude Code agents on GitHub issues, one sandboxed Docker container per task, using [Sandcastle](https://github.com/mattpocock/sandcastle). It runs on an isolated homelab VM. No orchestration files go into target repos.

## Setup (once per machine)

```
npm install
```

Create `.env` (gitignored) with:

```
CLAUDE_CODE_OAUTH_TOKEN=...      # from `claude setup-token`
GH_TOKEN_<REPO>=...              # one fine-grained token per target repo, e.g. GH_TOKEN_VEEQO_PHP_SDK
```

`CLAUDE_CODE_OAUTH_TOKEN` starts with `sk-ant-oat01-` and uses your Claude subscription. Use the token `claude setup-token` prints at the end, not the browser login code it asks for along the way. An API key (`sk-ant-api03-`) won't be picked up. Repo token permissions: Contents, Issues and Pull requests read/write.

## Add a target repo

```
git clone https://github.com/<owner>/<repo>.git ~/repos/<repo>
echo ".sandcastle/" >> ~/repos/<repo>/.git/info/exclude   # Sandcastle's scratch folder, ignored locally only
# write docker/<repo>/Dockerfile (start from an existing one)
npm run image -- <repo>
```

## Run one issue

```
npm run work -- <repo> <issue-number>
```

Each run first updates itself: `git pull --ff-only` (so `main` of this repo is what runs; merging a PR is the deploy), then rebuilds `sandcastle:<repo>` (cached, so a second or so when nothing changed). It doesn't run `npm ci`: after a dependency change, run it once by hand.

What happens:

1. **Gate + claim** (fixed step, before the agent): the run stops unless the issue has `ready-for-agent` and no assignee. Then it assigns the token's owner and swaps `ready-for-agent` → `agent:working`.
2. **Implement:** the agent runs `/mattpocock-skills:implement #<n>` (tdd, tests, code-review skill, commit).
3. **Ship:** it reruns the repo's checks, pushes `agent/issue-<n>` and opens a PR (`Closes #<n>`) for a human to review and merge.
4. **Blocked:** it comments on the issue and swaps `agent:working` → `ready-for-human` instead.

Protect each target repo's default branch so it only accepts PRs (admins included).
