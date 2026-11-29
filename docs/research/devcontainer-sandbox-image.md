# Can a target repo's devcontainer.json drive the sandbox image?

Research for issue #6, under map #3. Researched 2026-11-28 against the containers.dev spec, `devcontainers/cli` `main`, and Sandcastle 0.14.1's published `dist/`.

## Verdict

**Yes, for image- and Dockerfile-based configs, as an optional base.** `devcontainer build` works headless (no VS Code needed). It builds the repo's image and installs its `features` into it. The factory then puts its own thin Dockerfile on top (`FROM` that image): it renames or creates the `agent` user with the host UID/GID, installs gh, Claude Code and plugins, and sets `ENTRYPOINT sleep infinity`.

Treat it as a best-effort tier, not the main path. Only about 16% of popular PHP/JS/TS/Python repos have a devcontainer at all, and about a fifth of those are compose-based, which the factory can't use cleanly. Lifecycle commands, the UID remap and runtime-only feature settings all happen at `devcontainer up` time, not build time. Sandcastle runs the container with its own plain `docker run`, so the factory would have to rebuild those parts itself or drop them. Stack detection stays the default (see `research/auto-detect-image-builders`). A devcontainer is something extra to read when it exists, which fits map #3's rule that reading such a file is "allowed, never required".

## Findings

### 1. Building without VS Code: yes

- `@devcontainers/cli` has `devcontainer build [path]`, described as "Build a dev container image", alongside `up`, `run-user-commands`, `exec` and others ([cli README](https://github.com/devcontainers/cli)).
- Relevant flags in `buildOptions` ([`src/spec-node/devContainersSpecCLI.ts`](https://github.com/devcontainers/cli/blob/main/src/spec-node/devContainersSpecCLI.ts)): `--workspace-folder`, `--config` (default `.devcontainer/devcontainer.json`, else `.devcontainer.json`), `--image-name` (can repeat), `--no-cache`, `--cache-from`, `--platform`, `--push`, `--label`, `--output`, `--additional-features` (JSON in the same shape as `features`).
- The build handler splits on config type ([same file](https://github.com/devcontainers/cli/blob/main/src/spec-node/devContainersSpecCLI.ts)):
  - **Dockerfile config:** `buildNamedImageAndExtend`, which builds the Dockerfile and then adds features.
  - **Image config:** `inspectDockerImage`, then `extendImage`, which adds features to the named image.
  - **Compose config:** `buildAndExtendDockerCompose` for the named `service` only. It rejects `--platform`, `--push`, `--output` and `--cache-to`.
- The spec expects this: tools are "encouraged" to offer "a command that just executes this step" (image creation), so images can be prebuilt and reused ([spec](https://containers.dev/implementors/spec/)).
- Cost: the factory gains a Node CLI dependency (`npx @devcontainers/cli`), which is fine since the factory is already Node.

### 2. Adding the factory's layer on top: plain `FROM`

`devcontainer build --image-name sandcastle-base:<repo>` produces a normal local image. The factory's Dockerfile, which is about the agent-specific half of today's `docker/veeqo-php-sdk/Dockerfile`, then does `FROM sandcastle-base:<repo>`.

`--additional-features` could install gh this way too (`ghcr.io/devcontainers/features/github-cli:1`). The `agent` user, Claude Code and plugins still need a Dockerfile, so one hand-written layer is simpler than splitting the work across two mechanisms.

What the layer has to handle:

- **The user.** Sandcastle runs `docker run --user <hostUid>:<hostGid> -e HOME=/home/agent` and mounts the worktree at `/home/agent/workspace`. Before running, `checkImageUid` checks that a numeric image `USER` matches the host UID (Sandcastle `dist/chunk-WYOGXC72.js`). Devcontainer base images ship a non-root user, usually `vscode` (mcr `base`/`python`/`universal` images) or `node` (Node images), usually at UID 1000. The `remoteUser` from the sample below varies: `vscode`, `node`, `devcontainer`, `developer`, `devuser`, `langflow`, and often `root`. The layer should find that user and rename and remap it the same way today's Dockerfile does with `node` (`usermod -o -u $AGENT_UID ... -d /home/agent -m -l agent <user>`). If there is no non-root user, it should create `agent`. The CLI reports the merged `remoteUser`/`containerUser` through `devcontainer read-configuration --include-merged-configuration`, or the factory can read the image's `devcontainer.metadata` label (spec: metadata is "added to the image as a devcontainer.metadata label with a JSON string value").
- **The distro.** It is unknown. gh's apt repo and the Claude Code installer assume a Debian-family distro or curl. Most devcontainer bases are Debian or Ubuntu, but some configs use Alpine or a custom image. If `apt-get` is missing, the build should fail loudly and the factory should fall back to detection.
- **The entrypoint.** Set it to `sleep infinity`. Devcontainer images often have no long-running command because tools inject one, so `overrideCommand` defaults to `true` and runs `while sleep 1000; do :; done` ([json reference](https://containers.dev/implementors/json_reference/)). Sandcastle does `docker run -d <image>` with no command override, so the factory layer must provide one.

### 3. `features`: installed at build time, runtime parts lost

- Features are installed by `install.sh`, run "as root during the container image build", one image layer per feature. The scripts receive `_REMOTE_USER` and `_CONTAINER_USER` ([features spec](https://containers.dev/implementors/features/)). `devcontainer build` therefore bakes them in, which is what's wanted.
- Some feature metadata only applies at run time: `privileged`, `init`, `capAdd`, `securityOpt`, `mounts`, `entrypoint` ([features spec](https://containers.dev/implementors/features/)). `devcontainer up` applies them. Sandcastle's `docker run` cannot, because its docker provider exposes `capDrop`, `devices`, `groups` and `network`, but no `--privileged`, `--cap-add` or entrypoint chaining (`chunk-WYOGXC72.js` `runFlags`). So features like `docker-in-docker` (privileged plus an entrypoint that starts dockerd) will install but not work. Plain toolchain features (node, python, php, gh, common-utils) need nothing at run time and work fine.
- Features can be limited to certain base images, for example "Debian-based images using apt". Compatibility is not guaranteed ([features spec](https://containers.dev/implementors/features/)). The CLI surfaces those build failures as usual.

### 4. docker-compose configs: the weak spot

- `build` builds only the `service` named in devcontainer.json and tags it ([CLI source](https://github.com/devcontainers/cli/blob/main/src/spec-node/devContainersSpecCLI.ts)). The other services (databases, Redis, etc.) are the reason these repos use compose. Sandcastle runs one container, so tests that need those services fail.
- Compose defaults: `overrideCommand` is `false` and `workspaceFolder` is `"/"` ([json reference](https://containers.dev/implementors/json_reference/)). The service often expects the source at a path set by its own `volumes:`, not `/home/agent/workspace`.
- Recommendation: skip compose configs and fall back to detection. In the sample, 6 of 29 readable configs were compose-based (nextcloud, freeCodeCamp, n8n, immich, AFFiNE, langchain).

### 5. Lifecycle commands: not run by `build`, factory must choose

- `devcontainer build` sets `postCreateEnabled: false` and `updateRemoteUserUIDDefault: 'never'` (CLI source, build handler). Lifecycle hooks only run from `up` or `run-user-commands`, and those need a container that the CLI created.
- Meaning per the spec ([json reference](https://containers.dev/implementors/json_reference/)):
  - `initializeCommand` runs **on the host**. The factory must never run it, since running a target repo's script on the host breaks the sandbox model.
  - `onCreateCommand`, `updateContentCommand` and `postCreateCommand` run in the container at first start.
  - `postStartCommand` runs on every start.
  - `postAttachCommand` runs on every tool attach.
  - When one command fails, the later ones are skipped.
- 24 of the 29 sampled configs use at least one of these, mostly for `npm install`, `pip install -e .` or `composer install` style setup. That's the same job as today's `onSandboxReady` dependency-install hook in `work.ts`. Simplest mapping: read `onCreateCommand`, `updateContentCommand` and `postCreateCommand` with `devcontainer read-configuration` (the merged config includes feature-contributed commands), then run them in order through `onSandboxReady` instead of the lockfile guess. The CLI's own runner can't be reused because it expects a container it started.

### 6. remoteUser / UID mapping: the factory keeps doing it

- `updateRemoteUserUID` (default `true`, Linux only) changes the `remoteUser`/`containerUser` UID/GID to the local user's to "avoid permission problems with bind mounts" ([json reference](https://containers.dev/implementors/json_reference/)).
- The CLI does this as **another image build at `up` time**: [`scripts/updateUID.Dockerfile`](https://github.com/devcontainers/cli/blob/main/scripts/updateUID.Dockerfile) seds `/etc/passwd` and `/etc/group` and chowns the home folder. It is skipped when the remote user is `root` or numeric ([`containerFeatures.ts` `getRemoteUserUIDUpdateDetails`](https://github.com/devcontainers/cli/blob/main/src/spec-node/containerFeatures.ts)). `build` never does it (`'never'` default above).
- So the factory's layer remains the single place for UID mapping, exactly as today. It also has to rename the user to `agent` with home `/home/agent`, which devcontainers have no concept of.

## How common are devcontainers?

Method: the 50 most-starred repos per language (`language:X stars:>1000 pushed:>2026-05-01`, GitHub search API), checking for `.devcontainer/` or `.devcontainer.json` via the contents API (2026-11-28).

| Language   | Has devcontainer |
|------------|------------------|
| PHP        | 3 / 50           |
| JavaScript | 6 / 50           |
| TypeScript | 14 / 50          |
| Python     | 9 / 50           |
| **Total**  | **32 / 200 (16%)** |

The 29 configs that had a root-level devcontainer.json break down as follows (3 more only had configs in subfolders such as `base/`, `cpu/` and `cuda/`):

- **By config type:** 13 image-based (mostly `mcr.microsoft.com/devcontainers/*`), 10 Dockerfile-based, 6 compose-based.
- **Features:** about 20 use them.
- **Lifecycle commands:** 24 use at least one.
- **remoteUser:** 6 set it to `root`.

This sample is skewed toward big, well-staffed projects. Typical small and private repos, which are this factory's audience, are likely lower, and PHP is the lowest even among the most popular. Detection has to be the main path.

## Shape this suggests for the design

1. If `.devcontainer/devcontainer.json` (or `.devcontainer.json`) exists **and** is not compose-based: run `npx @devcontainers/cli build --workspace-folder <clone> --image-name sandcastle-base:<repo>`, then build the factory layer `FROM` it.
2. Otherwise, or if that build fails: use stack detection.
3. The factory layer covers the `agent` user/UID, gh, Claude Code, plugins and `sleep infinity`, and is the same for both paths. Only the `FROM` differs.
4. Run the merged `onCreate`, `updateContent` and `postCreate` commands in `onSandboxReady` when they exist. Never run `initializeCommand`.
5. Ignore runtime-only feature metadata (`privileged`, `mounts`, feature entrypoints) and say so in the docs.

Not verified hands-on: no `devcontainer build` was executed for this note (running Docker was not permitted in the research session). All claims come from the spec and the CLI and Sandcastle source.
