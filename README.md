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

The factory picks the target repo's Base Image (its toolchain), first match wins:

1. **Override:** a toolchain-only Dockerfile you wrote at `.overrides/<owner>__<repo>/Dockerfile` (gitignored).
2. **Detection:** the factory reads the files the repo already declares, at `origin/HEAD`. Today that's PHP: a `composer.json` gives `php:<version>-cli-trixie`, where the version is the lowest of 8.2–8.5 that `require.php` allows (the newest when it says nothing). The image installs exactly the `ext-*` extensions listed in `composer.json` and `composer.lock`, plus Composer and a fixed set of common system libraries (compilers, `-dev` packages for ssl, zip, icu, xml, images, databases and so on). The values go into the Dockerfile as text, so a lockfile bump with the same versions and extensions reuses Docker's cache.
3. Otherwise the run stops and prints the Override path to create.

Write an Override when Detection gets it wrong or can't help: an unsupported PHP version, an extension the repo uses but doesn't declare, a system tool outside the fixed set, or a stack Detection doesn't cover yet. It replaces Detection completely, so it carries the whole toolchain. Base it on Debian or Ubuntu. For example:

```
FROM node:22-trixie
RUN apt-get update && apt-get install -y php-cli php-xml php-mbstring && rm -rf /var/lib/apt/lists/*
COPY --from=composer:2 /usr/bin/composer /usr/bin/composer
```

The Override's folder is the build context, so the Dockerfile can `COPY` files next to it. Either way, the factory adds the Factory Layer on top: the `agent` user with your UID/GID, git, gh, jq, curl, unzip, Claude Code and the mattpocock-skills plugin.

Protect the target repo's default branch so it only accepts PRs (admins included).

## Run one issue

```
npm run work -- <owner>/<repo> <issue-number>
```

Each run first updates itself: `git pull --ff-only` (so `main` of this repo is what runs; merging a PR is the deploy). It doesn't run `npm ci`: after a dependency change, run it once by hand. Then it:

- clones the target repo into `.repos/<owner>/<repo>` on first use, or fetches `origin` on later runs. The token is passed to git through a one-shot credential helper, so it never lands in the clone's `.git/config` or remote URL. `.sandcastle/` (Sandcastle's scratch folder) is added to the clone's `.git/info/exclude`.
- builds `sandcastle:<owner>__<repo>` (lowercased; cached, so a second or so when nothing changed) and prints where its Base Image came from, e.g. `detected: php 8.4, ext intl gd, composer` or `using override Dockerfile`.
- branches `agent/issue-<n>` from `origin/HEAD` in a Sandcastle worktree, so the clone's own working tree is never touched.

What happens in the sandbox:

1. **Gate + claim** (fixed step, before the agent): the run stops unless the issue has `ready-for-agent` and no assignee. Then it assigns the token's owner and swaps `ready-for-agent` → `agent:working`. Alongside it, each detected Stack installs its dependencies (PHP: `composer install --no-interaction`).
2. **Implement:** the agent runs `/mattpocock-skills:implement #<n>` (tdd, tests, code-review skill, commit).
3. **Ship:** it reruns the repo's checks, pushes `agent/issue-<n>` and opens a PR (`Closes #<n>`) for a human to review and merge.
4. **Blocked:** it comments on the issue and swaps `agent:working` → `ready-for-human` instead.
