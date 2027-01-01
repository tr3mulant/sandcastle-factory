# sandcastle-factory

Runs a coding agent on GitHub issues, one sandboxed Docker container per task, using [Sandcastle](https://github.com/mattpocock/sandcastle). No orchestration files go into Target Repos, and no Target Repos are listed in this one.

## First run

The factory is meant to run on Linux, macOS, and Windows through WSL. Every host needs `flock(1)` for the factory's locks: util-linux has it, and on macOS `brew install flock` installs it. Today it runs on Linux and WSL only: counting a lock's holders needs util-linux `lslocks` and GNU `stat` (#133), and switching `current` needs GNU `mv -T` (#138), and macOS ships none of them. CI runs the test suite on Ubuntu and macOS, and the macOS job fails until that changes. A green macOS job will mean the suite passes with macOS's `sh`, bash 3.2 and BSD tools, and nothing more. CI makes no real run on macOS, because a real run needs Docker.

```
git clone https://github.com/tr3mulant/sandcastle-factory.git
cd sandcastle-factory
npm run sync
```

This clone is the root that serves runs. To change the factory, work in a separate clone or worktree, not in the root: a sync fast-forwards the root, and fails when it can't.

Create `.env` (gitignored) with:

```
GH_TOKEN=...                         # one token for every Target Repo, or:
GH_TOKEN_<OWNER>__<REPO>=...         # a fine-grained token for one repo, e.g. GH_TOKEN_ACME__WIDGET_API for acme/widget-api
FACTORY_CLONE_TIMEOUT=300            # optional: seconds the clone, fetch or devcontainer checkout of a Target Repo may run, and a run may wait for another's clone or fetch (default 300)
FACTORY_BUILD_TIMEOUT=1800           # optional: seconds one image build or pull attempt may run (default 1800)
# Each declares a lease 60 s longer; a Frontend's maximum lease must be at least that. See docs/frontend-protocol.md.
```

Add your agent's credential to the same file, as described in [The agent](#the-agent).

Repo token permissions: Contents, Issues and Pull requests read/write. Contents covers the Claim, a ref under `refs/claims/` (see [Run one issue](#run-one-issue)). The per-repo name is owner and repo joined with `__`, uppercased, with any other character turned into `_`; it wins over `GH_TOKEN` when both are set.

The factory picks the Target Repo's Base Image (its toolchain), first match wins:

1. **Override:** a toolchain-only Dockerfile you wrote at `.overrides/<owner>__<repo>/Dockerfile` (gitignored). That folder is also the build context, so the Dockerfile can `COPY` files next to it.
2. **Devcontainer:** the repo's own `.devcontainer/devcontainer.json` (or `.devcontainer.json`). It's built every run with `devcontainer build` (installed by the sync) as `sandcastle-base:<owner>__<repo>-<version>`, with no lifecycle commands and no UID remap. Compose-based devcontainers (`dockerComposeFile`) are ignored. A failed devcontainer build stops the run; it never falls back. To skip a devcontainer that's broken or not meant for you, create an empty `.overrides/<owner>__<repo>/skip-devcontainer` file.
3. **Detection:** the factory reads the files the repo already declares, at `origin/HEAD`, and detects each Stack it finds:
   - **PHP** (`composer.json`): `php:<version>-cli-trixie`, the lowest of 8.2–8.5 that `require.php` allows (the newest when it says nothing), with exactly the `ext-*` extensions listed in `composer.json` and `composer.lock`, plus Composer. Installs with `composer install`.
   - **Python** (`pyproject.toml` or `requirements.txt`): `python:<version>-slim-trixie`, 3.11–3.15, from `.python-version`, else the lowest that `requires-python` allows, else the newest. A `uv.lock` adds uv and installs with `uv sync --frozen`; a `poetry.lock` adds Poetry and installs with `poetry install`; a `requirements.txt` installs with `pip install -r requirements.txt`.
   - **Go** (`go.mod`): `golang:<version>-trixie`, the lowest of 1.26–1.27 at or above go.mod's `toolchain` (else `go`) version. Installs with `go mod download`.
   - **Node** (`package.json`): `node:<major>-trixie-slim`, 22, 24 or 26, from `.nvmrc`, `.node-version` or `engines.node` (the newest when none says). The lockfile picks npm, pnpm, Yarn or Bun and its frozen install; no lockfile, no install.

   A repo with several Stacks gets one image: the first in PHP > Python > Go > Node gives the `FROM`, and the others are copied in from their official images (`COPY --from`). Every Detection image also gets a fixed set of common system libraries (compilers, `-dev` packages for ssl, zip, icu, xml, images, databases and so on). The values go into the Dockerfile as text, so a lockfile bump with the same versions reuses Docker's cache.

4. Otherwise the run stops and prints the Override path to create.

Write an Override when Detection gets it wrong or can't help: an unsupported language version, an extension the repo uses but doesn't declare, a stack Detection doesn't cover yet. (A missing system package alone just needs the Package List below.) An Override replaces Detection completely, so it carries the whole toolchain. For example:

```
FROM node:22-trixie
RUN apt-get update && apt-get install -y php-cli php-xml php-mbstring && rm -rf /var/lib/apt/lists/*
COPY --from=composer:2 /usr/bin/composer /usr/bin/composer
```

Whichever base wins, the factory adds the Factory Layer on top: the `agent` user with your UID/GID, git, gh, jq, curl, unzip, the [agent](#the-agent) and its skills. Only Debian/Ubuntu bases are supported: a base without `apt-get` fails the build with a message saying so.

To add system packages without writing a Dockerfile, list them in `.overrides/<owner>__<repo>/packages` (gitignored), one apt package per line. Blank lines and `#` comments are ignored. They're installed in one layer on top of the Factory Layer, so editing the list rebuilds only that layer, and an unchanged list is cached. A line that isn't an apt package name (lowercase letters, digits, `+`, `-`, `.`) stops the run.

The agent grows the list too: its only sudo command is `sudo add-package <pkg>...`, which installs packages and records them in `.runs/<owner>__<repo>/<run ID>/`, that run's own folder, outside the image's build context. When the run ends, even if it failed, valid new names are appended after your lines and printed as `added to Package List: ...`, and the folder is deleted. The file is only ever appended to, so two runs that end together both keep their names (a name both added appears twice, which apt accepts).

Protect the Target Repo's default branch so it only accepts PRs (admins included), and turn on its **"Automatically delete head branches"** setting, so merged `agent/*` branches don't pile up on GitHub.

## The agent

The factory runs Claude Code. Sandcastle also has providers for Codex, Copilot, Cursor, OpenCode, Pi and Vibe, but the factory has no setting to pick one yet (#90). These files depend on Claude Code:

- `src/work.ts`: the Sandcastle provider, the model and the token passed to the sandbox.
- `src/target.ts`: the token a run requires.
- `src/factory-layer.Dockerfile`: the install of the agent and its skills.
- `prompts/work-issue.md`: the first line, a Claude Code plugin command.
- `src/run-failure.ts`: the usage-limit message it recognizes.

Claude Code's credential is one line:

```
CLAUDE_CODE_OAUTH_TOKEN=...          # from `claude setup-token`
```

The token starts with `sk-ant-oat01-` and uses your Claude subscription. Use the one `claude setup-token` prints at the end, not the browser login code it asks for along the way. An API key (`sk-ant-api03-`) won't be picked up.

## Run one issue

```
npm run work -- <owner>/<repo> <issue-number>
```

| Command                                            | Does                                                                                                                                                                 |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run work -- <owner>/<repo> <n>`               | Starts a run through `launcher.sh`, on the Factory Version `current` points at.                                                                                      |
| `npm run sync`                                     | `git pull --ff-only`, then builds the commit as `versions/<commit>/` with its own `npm ci`, points `current` at it, and removes idle old versions with their images. |
| `npm run work:sync -- <owner>/<repo> <n>`          | `sync`, then `work`. A failed sync stops it before the run.                                                                                                          |
| `npm run work -- <owner>/<repo> <n> --clear-claim` | Deletes the issue's Claim and nothing else, after a run that was killed. Exits 0 when there is no Claim.                                                             |

Update the factory with `npm run sync`, not plain `git pull`: a pull alone builds no Factory Version. A sync never changes the code a live run uses, so it is safe while runs are live; it is refused while two older versions still have live runs. A failed install retries on the next sync. A sync to a version with another State Version Drains first: it says how many runs on the old State Version it waits for and stays in the foreground until they end, and a run started meanwhile stops at once with `failed: the factory is updating: …` and changes nothing. Killing the sync cancels the Drain, and the next sync starts it again. When more than one host works a Target Repo, sync every host before runs start on a version with a new State Version: a run on the old State Version doesn't see the new one's Claims.

A run:

- clones the Target Repo into `.repos/<owner>/<repo>` on first use, or fetches `origin` on later runs. The token is passed to git through a one-shot credential helper, so it never lands in the clone's `.git/config` or remote URL. `.sandcastle/` (Sandcastle's scratch folder) is added to the clone's `.git/info/exclude`. Runs on one Target Repo take turns at this step, holding `.repos/.locks/<owner>__<repo>` with `flock(1)`; a run that waits longer than `FACTORY_CLONE_TIMEOUT` for it stops before the claim.
- deletes the clone's local `agent/*` branches whose newest PR is merged or closed, printing `pruned agent/issue-<n> (PR #<m> merged)` for each. Branches with an open PR or no PR, branches with commits their PR never got, and branches checked out in a worktree, stay. A failed lookup only warns. This is why a re-run of an issue whose PR was closed starts fresh from `origin/HEAD`.
- runs the Claim Gate and takes the Claim, on the host before any build. The gate stops the run unless the issue has `ready-for-agent`, no `ready-for-human` and no assignee. The Claim is the ref `refs/claims/issue-<n>` in the Target Repo, which only one run can create. The run creates it at the default branch's head, reads the gate again, then assigns the token's owner and swaps `ready-for-agent` → `agent:working`, printing `claimed #<n>`. A refusal, a Claim another run holds, or any `gh` failure here, prints `#<n> not claimed: <why>` and stops the run with `claim refused`. From here on, any failure hands the issue back (under `--events`, the Frontend does). The run drops the Claim when it ends, after its Hand-back; under `--events`, a failed run leaves both to the Frontend. A run that is killed (Ctrl-C, a reboot) still holds it: reset the issue by hand (unassign it, remove `agent:working`, add `ready-for-agent`), then run `npm run work -- <owner>/<repo> <n> --clear-claim`, in that order.
- builds `sandcastle:<owner>__<repo>-<version>` (lowercased; `<version>` is the Factory Version's commit, or `dev` for a run started without the Launcher) and prints which base it used, a `building image …` line before each build and `image ready: …` after it (`using override Dockerfile`, `using devcontainer <path>`, or e.g. `detected: php 8.4, ext intl gd, composer`). Docker's layer cache decides what rebuilds, so a run with nothing changed takes a second or so. The agent and its skills rebuild once a day (a `CACHE_DATE` build arg set to today sits just above their install); the toolchain layers stay cached. Build output goes to a build log (see [Logs](#logs)). A failed build is retried once; a second failure stops the run, shows the log's last 100 lines and its path, and prints the `--fresh` command to run (and, with a Package List, the list's path, since `--fresh` never touches it).
- branches `agent/issue-<n>` from `origin/HEAD` in a Sandcastle worktree, so the clone's own working tree is never touched.
- prints the run's progress as plain lines (safe under `nohup … > out.log`): the install outcome, the agent's prose and a `▸ <tool>: <argument>` line per tool call. Everything the agent does goes to its agent log (see [Logs](#logs)). The last line is always the result: `done: PR <url> (<k> commits on agent/issue-<n>)`, `done: no PR …` when the agent marked itself blocked, or `failed: <reason>` (including an agent that stopped without signaling it finished).

To refresh the image, add `--fresh`. It's the only refresh: it builds with `--pull --no-cache` (and `devcontainer build --no-cache` for a devcontainer base, after a `docker pull` of its image when it has an `image` and no `features`) and leaves the Override, the `.repos/` clone and everything else alone. The run prints this command for you when the build fails twice or the sandbox doesn't start.

```
npm run work -- <owner>/<repo> <issue-number> --fresh
```

What happens in the sandbox:

1. **Setup** (fixed step, before the agent): `gh auth setup-git` so git can push with the token. Alongside it, each detected Stack installs its dependencies (as listed under Detection).
2. **Implement:** the agent works the issue with the `implement` skill from mattpocock-skills (tdd, tests, code-review skill, commit).
3. **Ship:** it reruns the repo's checks, pushes `agent/issue-<n>` and opens a PR (`Closes #<n>`) for a human to review and merge.
4. **Blocked:** it comments on the issue and swaps `agent:working` → `ready-for-human` instead.

### Logs

Every log the factory writes lives in `.logs/` in the factory checkout, which git ignores. Dates and times are UTC:

```text
.logs/
  factory/2026-12-20.log
  agents/<owner>/<repo>/2026-12-20T143005Z-<issue>-<agent>-<model>.log
  builds/<owner>/<repo>/2026-12-20T142810Z-<issue>-build-<image>.log
  builds/<owner>/<repo>/2026-12-20T142810Z-<issue>-pull-<image>.log
```

- **Factory log**: one file per day, shared by all runs, one JSON object per line. Each line is an event with the same fields as its `--events` line (leases, the agent's text and tool calls left out), plus the repo and issue once known. The line for the agent's Step also names the agent, its model and its agent log.
- **Agent log**: one file per agent run, written as the agent works: its text, every tool call and every tool result. `<agent>` is the Sandcastle provider's name (`claude-code`), `<model>` the exact model ID (`claude-opus-5-5`), with `/` and `:` turned into `-`.
- **Build log**: one file per image build or pull; its one retry overwrites it.

At the start of each run, `.log` files under `.logs/` last modified over 30 days ago are deleted. Symlinks are never followed.

### Frontend protocol

A Frontend (a program that drives the factory) runs it with `--events` and reads a versioned JSON-line stream. Inputs, output, exit codes, who does the Hand-back, `--clear-claim` and the compatibility rules: [docs/frontend-protocol.md](docs/frontend-protocol.md).
