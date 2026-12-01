# sandcastle-factory

Runs Claude Code agents on GitHub issues, one sandboxed Docker container per task, using [Sandcastle](https://github.com/mattpocock/sandcastle). It runs on an isolated homelab VM. No orchestration files go into target repos, and no target repos are listed in this one.

## First run

```
npm install
```

Create `.env` (gitignored) with:

```
CLAUDE_CODE_OAUTH_TOKEN=...          # from `claude setup-token`
GH_TOKEN=...                         # one token for every target repo, or:
GH_TOKEN_<OWNER>__<REPO>=...         # a fine-grained token for one repo, e.g. GH_TOKEN_ACME__WIDGET_API for acme/widget-api
```

`CLAUDE_CODE_OAUTH_TOKEN` starts with `sk-ant-oat01-` and uses your Claude subscription. Use the token `claude setup-token` prints at the end, not the browser login code it asks for along the way. An API key (`sk-ant-api03-`) won't be picked up. Repo token permissions: Contents, Issues and Pull requests read/write. The per-repo name is owner and repo joined with `__`, uppercased, with any other character turned into `_`; it wins over `GH_TOKEN` when both are set.

Write the target repo's Base Image: a toolchain-only Dockerfile (Debian or Ubuntu based) at `.overrides/<owner>__<repo>/Dockerfile` (gitignored). For example:

```
FROM node:22-trixie
RUN apt-get update && apt-get install -y php-cli php-xml php-mbstring && rm -rf /var/lib/apt/lists/*
COPY --from=composer:2 /usr/bin/composer /usr/bin/composer
```

The factory adds the Factory Layer on top: the `agent` user with your UID/GID, git, gh, jq, curl, unzip, Claude Code and the mattpocock-skills plugin. If the Override is missing, the run stops and prints the path to create.

Without an Override, a target repo's own `.devcontainer/devcontainer.json` (or `.devcontainer.json`) is the Base Image. It's built every run with `devcontainer build` (installed by `npm install`) as `sandcastle-base:<owner>__<repo>`, with no lifecycle commands and no UID remap. Compose-based devcontainers (`dockerComposeFile`) are ignored. A failed devcontainer build stops the run; it never falls back. To skip a devcontainer that's broken or not meant for you, create an empty `.overrides/<owner>__<repo>/skip-devcontainer` file. Only Debian/Ubuntu bases are supported: a base without `apt-get` fails the build with a message saying so. That folder is also the build context, so the Dockerfile can `COPY` files next to it.

To add system packages without writing a Dockerfile, list them in `.overrides/<owner>__<repo>/packages` (gitignored), one apt package per line. Blank lines and `#` comments are ignored. They're installed in one layer on top of the Factory Layer, so editing the list rebuilds only that layer, and an unchanged list is cached. A line that isn't an apt package name (lowercase letters, digits, `+`, `-`, `.`) stops the run.

The agent grows the list too: its only sudo command is `sudo add-package <pkg>...`, which installs packages and records them in `.overrides/<owner>__<repo>/.run/` (cleared each run). When the run ends, even if it failed, valid new names are appended after your lines and printed as `added to Package List: ...`.

Protect the target repo's default branch so it only accepts PRs (admins included).

## Run one issue

```
npm run work -- <owner>/<repo> <issue-number>
```

Each run first updates itself: `git pull --ff-only` (so `main` of this repo is what runs; merging a PR is the deploy). It doesn't run `npm ci`: after a dependency change, run it once by hand. Then it:

- clones the target repo into `.repos/<owner>/<repo>` on first use, or fetches `origin` on later runs. The token is passed to git through a one-shot credential helper, so it never lands in the clone's `.git/config` or remote URL. `.sandcastle/` (Sandcastle's scratch folder) is added to the clone's `.git/info/exclude`.
- builds `sandcastle:<owner>__<repo>` (lowercased) and prints which base it used (`using override Dockerfile` or `using devcontainer <path>`). Docker's layer cache decides what rebuilds, so a run with nothing changed takes a second or so. Claude Code and the plugin rebuild once a day (a `CACHE_DATE` build arg set to today sits just above their install); the toolchain layers stay cached. A failed build is retried once; a second failure stops the run, shows Docker's output and prints the `--fresh` command to run.
- branches `agent/issue-<n>` from `origin/HEAD` in a Sandcastle worktree, so the clone's own working tree is never touched.

To refresh the image, add `--fresh`. It's the only refresh: it builds with `--pull --no-cache` (and `devcontainer build --no-cache` for a devcontainer base) and leaves the Override, the `.repos/` clone and everything else alone. The run prints this command for you when the build fails twice or the sandbox won't start.

```
npm run work -- <owner>/<repo> <issue-number> --fresh
```

What happens in the sandbox:

1. **Gate + claim** (fixed step, before the agent): the run stops unless the issue has `ready-for-agent` and no assignee. Then it assigns the token's owner and swaps `ready-for-agent` → `agent:working`.
2. **Implement:** the agent runs `/mattpocock-skills:implement #<n>` (tdd, tests, code-review skill, commit).
3. **Ship:** it reruns the repo's checks, pushes `agent/issue-<n>` and opens a PR (`Closes #<n>`) for a human to review and merge.
4. **Blocked:** it comments on the issue and swaps `agent:working` → `ready-for-human` instead.
