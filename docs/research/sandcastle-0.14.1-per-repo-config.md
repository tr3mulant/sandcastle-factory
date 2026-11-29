# What Sandcastle 0.14.1 offers for per-repo images and config

Research for issue #4 (map #3). Sources: the installed package `node_modules/@ai-hero/sandcastle@0.14.1` (`dist/` paths below; line numbers are from that build) and the upstream docs at tag `v0.14.1` of github.com/mattpocock/sandcastle (`docs/guide/*.md`).

## Short answer

- `docker()` takes a **prebuilt image name only**. It never builds. Building happens in the CLI (`sandcastle docker build-image`), and that command requires a `.sandcastle/` directory in the cwd. The `buildImage` helper isn't exported from the JS API.
- `init` scaffolds a `.sandcastle/` **inside the target repo** (Dockerfile, main, prompt, `.env.example`, `.gitignore`). There are no per-language image templates. The one Dockerfile template per agent only varies in the agent CLI and the issue-tracker tools.
- No devcontainer support. Neither the dist code nor the docs mention `devcontainer`.
- Env: Sandcastle only forwards keys listed in `<cwd>/.sandcastle/.env`. Everything else must be passed explicitly through `docker({ env })` / `claudeCode(..., { env })`, which is what `work.ts` already does.
- Hooks: `sandbox.onSandboxReady` can run **as root** (`sudo: true`) in Docker without a `sudo` binary. So a generic image plus per-run root installs is possible with what ships today. `host.onWorktreeReady` runs on the host before the container starts.
- Image contract that Sandcastle itself enforces: the image must exist locally, it must stay alive with no command (`sleep infinity`), `$HOME=/home/agent` must be writable by the run UID, the image's `USER` UID must match the host UID (or `containerUid` must be passed), and `git` + `claude` must be on PATH. The user doesn't have to be *named* `agent`.
- Sandcastle writes `<cwd>/.sandcastle/{worktrees,logs,patches}/` into the target clone on every run, whatever we configure. The worktree location can't be changed. The log path can (`logging: { type: "file", path }`).

## `docker()` options

`dist/sandboxes/docker.d.ts:14-137` (`DockerOptions`): `imageName`, `containerUid`, `containerGid`, `selinuxLabel`, `mounts`, `env`, `network`, `groups`, `capDrop`, `devices`, `maxOutputTailChars`, `cpus`, `memory`, `pidsLimit`. Nothing for a Dockerfile, a build context, build args, or pulling.

The implementation is in `dist/chunk-WYOGXC72.js:116-160`:

- `imageName ?? defaultImageName(hostRepoPath)` (line 140). `defaultImageName` = `sandcastle:<sanitised repo dir name>` (`dist/chunk-7PHPLDVS.js:170-174`). Our `sandcastle:<repo>` naming already matches this default.
- UID/GID default to `process.getuid()/getgid()` (or 1000) and are passed as `docker run --user uid:gid` (lines 141-142, 155).
- Env always gets `HOME: "/home/agent"` (line 151). Workdir is the worktree mount, `/home/agent/workspace` (`SANDBOX_REPO_DIR`, `dist/chunk-7PHPLDVS.js:141`).
- `docker run -d --name … <flags> imageName` runs **with no command** (`startContainer`, lines 72-100). The image's own ENTRYPOINT/CMD has to keep the container alive, because Sandcastle then `docker exec`s into it.
- `checkImageUid` (lines 295-330) runs `docker image inspect --format {{.Config.User}}`. A missing image fails with "Build it first with 'sandcastle docker build-image'". If `USER` is a numeric UID that differs from the expected one, the run fails with "UID mismatch". If `USER` is empty or non-numeric (e.g. `agent`), the check passes silently.

## Building images

- `buildImage(imageName, dir, { dockerfile, buildArgs })` (`dist/chunk-WYOGXC72.js:34-47`) is a thin wrapper around `docker build -t <name> [--build-arg …] <dir>`, or with `-f <dockerfile> <process.cwd()>`. It's internal: `dist/index.d.ts:1309` (the export list) doesn't include it.
- CLI `sandcastle docker build-image [--image-name] [--dockerfile]` (`dist/main.js:19657-19685`) calls `requireConfigDir(cwd)` first ("No .sandcastle/ found. Run `sandcastle init` first.", `main.js:19137-19144`). It defaults to `.sandcastle/Dockerfile` and passes `AGENT_UID`/`AGENT_GID` from `defaultUidBuildArgs()` (`main.js:19125-19133`). Upstream `docs/guide/cli.md` documents the same thing.
- So the CLI adds nothing over our `npm run image` (`docker build --build-arg AGENT_UID=$(id -u) …`), and it would need a `.sandcastle/` in whatever cwd it runs from.

## `init` and `.sandcastle/` conventions

- Upstream `docs/guide/init.md`: "All per-repo sandbox configuration lives in `.sandcastle/`". Init writes `Dockerfile`, `main.mts`, `prompt.md`, `.env.example` and `.gitignore` into the repo, and it "Errors if `.sandcastle/` already exists".
- `.gitignore` content: `.env`, `logs/`, `worktrees/` (`main.js:18109-18112`). The `.gitignore` file itself would still show up as untracked in a target repo, which is why our README tells people to use `.git/info/exclude`.
- Templates (`dist/templates/{blank,simple-loop,sequential-reviewer,parallel-planner,parallel-planner-with-review}`) are orchestration and prompt templates, not image templates.
- Dockerfile templates: one per agent (`CLAUDE_CODE_DOCKERFILE` at `main.js:18215`, followed by pi, codex, cursor, opencode, copilot). All are `node:22-bookworm` with one `{{ISSUE_TRACKER_TOOLS}}` slot. For GitHub Issues the slot is `GITHUB_CLI_TOOLS` (`main.js:18531-18537`). Sandcastle has no language, runtime or stack detection.
- Run-time paths that depend on `cwd` (`dist/index.d.ts:627-641`): `.sandcastle/worktrees/`, `.sandcastle/.env`, `.sandcastle/logs/`, `.sandcastle/patches/`. The worktrees dir is hard-wired: `join(repoDir, ".sandcastle", "worktrees")` (`dist/chunk-EM4QNWKF.js:956`). Logs can be redirected with `logging: { type: "file", path }` (`index.d.ts:581-593`).
- `promptFile` resolves against `process.cwd()`, not `cwd` (`index.d.ts`, `RunOptions.promptFile` doc). The factory's `./prompts/work-issue.md` works because it runs from the factory dir.

## Env forwarding

- `resolveEnv(repoDir)` (`dist/index.js:733-746`) reads `<repoDir>/.sandcastle/.env`. For each key there, it uses the file's value, or falls back to `process.env[key]`. A key that isn't listed in that file is never forwarded.
- `mergeProviderEnv` (`index.js:748-763`) merges `resolvedEnv`, then `sandbox.env`, then `agent.env`. It **throws** if the agent and sandbox providers set the same key.
- Conclusion: with no `.sandcastle/.env` in target repos, explicit `docker({ env })` + `claudeCode({ env })` is the only route, and work.ts already uses it.

## Hooks

`SandboxHooks` (`dist/index.d.ts:397-413`) and upstream `docs/guide/hooks.md`:

- `host.onWorktreeReady[]`: runs sequentially on the host, in the worktree, after `copyToWorktree` and before the container starts.
- `host.onSandboxReady[]` and `sandbox.onSandboxReady[]`: run in parallel once the container is up. Sandbox hooks take `{ command, sudo?, timeoutMs? }`, with a 60 s default timeout. On docker, `sudo: true` runs the command as container root, so the image doesn't need a `sudo` binary.
- Before the hooks run, Sandcastle execs `git config --global --add safe.directory <repo>` in the sandbox (`index.js:2269-2295`). That needs `git` in the image and a writable `$HOME`.
- `copyToWorktree: string[]` copies host-repo-relative paths into the worktree (`index.d.ts:677-678`).

## The `agent` user

- Upstream `docs/guide/init.md` → "Custom Dockerfile": keep "a non-root user (the default `agent` user) for Claude to run as", `git`, `gh` ("required for issue fetching", meaning for the GitHub-Issues templates), and the Claude Code CLI on PATH.
- What the code actually enforces: it runs as `--user <hostUID>:<hostGID>` with `HOME=/home/agent` and checks only a numeric image `USER` against that UID. The `agent` name is a template convention. The real requirements are an existing `/home/agent` that the host UID can write to, and an image `USER` that matches the host UID.
- The template gets there by renaming the base image's `node` user: `groupmod -o -g $AGENT_GID node && usermod -o -u $AGENT_UID -g $AGENT_GID -d /home/agent -m -l agent node`, then `USER ${AGENT_UID}:${AGENT_GID}` (`main.js:18226-18235`). Since `USER` is numeric, the UID check is active. The UID is baked in at build time, so a prebuilt image shared across hosts only works for hosts with the same UID, or with `containerUid` overridden.

## Line by line: `docker/veeqo-php-sdk/Dockerfile`

| Line(s) | Verdict |
| --- | --- |
| `FROM node:22-trixie` | **Our choice** (template: `node:22-bookworm`). Any base works if it can satisfy the rows below. Using a `node:*` image is what makes the `node`→`agent` rename trick work. |
| `apt-get install git` | **Required** (safe.directory exec, commits, worktree). |
| `curl` | Needed only to install gh/claude (template default). |
| `jq` | Template default. Nothing in `run()` uses it, and our hook uses `gh --jq`, which is built into gh. **Optional.** |
| `unzip php-cli php-xml php-mbstring php-curl php-zip` | **Our choice**, per repo (PHP 8.4 stack). |
| `COPY --from=composer:2 …` | **Our choice**, per repo. |
| gh install block | Verbatim copy of `GITHUB_CLI_TOOLS`. Sandcastle itself doesn't need it. **Our workflow requires it** (gate/claim hook, the prompt, PR creation). |
| `ARG AGENT_UID/GID` + `groupmod/usermod … -l agent node` | Matches the template. **Required in effect**: `/home/agent` has to exist and be writable by the host UID. |
| `USER ${AGENT_UID}:${AGENT_GID}` | Template. Makes the UID check apply. Runs use `--user` anyway. |
| `curl … claude.ai/install.sh` + `ENV PATH=/home/agent/.local/bin:…` | **Required** (`claude --print …` is exec'd, `dist/chunk-SAQXFLO2.js:1208`). |
| `claude plugin … mattpocock-skills` | **Our choice** (the prompt calls `/mattpocock-skills:implement`). It's generic across repos, not per repo. |
| `WORKDIR /home/agent` | Template. Ignored at run time because `-w /home/agent/workspace` overrides it. |
| `ENTRYPOINT ["sleep","infinity"]` | **Required**: `docker run -d` passes no command. |

Only the PHP and Composer lines (and the base tag that PHP 8.4 forced) are actually specific to this repo. Everything else is the same for every target.

## Implications for the image-strategy decision (facts, not a recommendation)

- A **derived or generic image has to be built by the factory** (with `docker build`, as `npm run image` does today). Sandcastle won't build from a Dockerfile, a context, a devcontainer or a stack.
- One shared **base image** (git, curl, gh, claude, skills, `agent` user, sleep entrypoint) can run any repo. Stack-specific tools can then be added either (a) in a thin per-repo layer `FROM` that base, or (b) at run time through `sandbox.onSandboxReady` with `sudo: true` (apt and similar on every run: slower, but needs no per-repo image). Both use only APIs that ship today.
- Not choosing an image strategy at all (keeping the default `imageName`) still means a local image named `sandcastle:<clone dir name>` has to exist before `run()`.
- Any design keeps a local-only `.sandcastle/` (worktrees, logs, patches) in each factory-managed clone. That doesn't break "no factory files in target repos" as long as it stays uncommitted (the exclude step, or the factory writing `.git/info/exclude` when it clones).
- Native `bwrap()` (Linux) needs no image at all, but runs the host's own tools read-only and can't use `sudo` (`docs/guide/sandbox-providers.md` "Native sandboxes"). Every stack would then have to be installed on the VM. It's noted here as an option that exists, not one that has been evaluated.
