# Can an auto-detecting image builder produce the sandbox image?

Research for issue #5 (map: #3). Researched 2026-11-28 against primary sources (upstream repos, specs, official docs) plus a local run of `railpack plan`/`railpack info` v0.44.0 against `tr3mulant/veeqo-php-sdk`.

## Short answer

**No, not as the whole sandbox image.** None of these tools can produce what Sandcastle needs from source alone. They all build *production app images*: the source is baked in, the entrypoint is a web server or launcher, the user is root or a fixed buildpack UID, and there is no hook for `gh`, Claude Code, or a plugin install unless you add a config file to the target repo, which the map rules out.

**Yes, as a detector.** `railpack info --format json` correctly detected veeqo-php-sdk as PHP and resolved `8.4.28` from `composer.json > require > php`, with no file in the repo. It's a cheap single static binary, needs no sudo and no BuildKit for `plan`/`info`, and is actively maintained. The best use found is to run it as an **optional detector** that picks the language and runtime version, then generate our own thin Dockerfile from a factory-owned template (non-root `agent` user, `gh`, Claude Code, plugins, `sleep infinity`). Railpack never builds the image.

## The sandbox image's requirements

Taken from `docker/veeqo-php-sdk/Dockerfile` and `work.ts`:

- a non-root `agent` user whose UID/GID match the host (`AGENT_UID`/`AGENT_GID` build args), with home `/home/agent`
- `git`, `curl`, `jq`, `gh`, and Claude Code (installed as `agent`) on PATH
- `claude plugin install mattpocock-skills@...` at build time, as `agent`
- `ENTRYPOINT ["sleep", "infinity"]`, a long-running container that Sandcastle execs into
- the repo is **mounted** at `/home/agent/workspace` at run time and not baked in. Deps are installed at run time by the `onSandboxReady` hook (`composer install` / `npm ci`).
- veeqo-php-sdk test case: PHP 8.4 CLI plus xml/mbstring/curl/zip, and Composer 2

## Per-tool findings

### Railpack (railwayapp/railpack)

- **Status:** active. MIT. v0.44.0 released 2026-11-26, last push 2026-11-29 ([repo](https://github.com/railwayapp/railpack), [releases](https://github.com/railwayapp/railpack/releases)). This is Railway's production builder and the official successor to Nixpacks ([README](https://github.com/railwayapp/railpack/blob/main/README.md)).
- **Install:** a static musl binary from GitHub releases. No sudo needed. `railpack build` needs a BuildKit daemon (`docker run --privileged moby/buildkit`, [README](https://github.com/railwayapp/railpack/blob/main/README.md)). `plan`/`info`/`prepare` need no BuildKit (verified locally).
- **PHP 8.4 + Composer:** detected from `composer.json` or `index.php`. Version comes from `composer.json`, else defaults to 8.4. Only PHP 8.2+ is supported. `ext-*` requirements are auto-installed ([docs: PHP](https://github.com/railwayapp/railpack/blob/main/docs/src/content/docs/languages/php.md)). Local run: `detectedProviders: ["php"]`, `php 8.4.28 (source: composer.json > require > php)`. The base image is `dunglas/frankenphp:php8.4.28-trixie`, and Composer is copied from `composer:latest` ([php.go](https://github.com/railwayapp/railpack/blob/main/core/providers/php/php.go)).
- **Non-root agent user matching host UID/GID:** no. The image config only sets `Env`, `WorkingDir`, `Entrypoint ["/bin/bash","-c"]` and `Cmd`. It never sets `User`, so the image runs as root ([buildkit/convert.go](https://github.com/railwayapp/railpack/blob/main/buildkit/convert.go)). The config file has no user field ([config file docs](https://github.com/railwayapp/railpack/blob/main/docs/src/content/docs/config/file.mdx)).
- **gh / Claude Code / plugin install:** only as extra steps or packages, via `railpack.json` `steps`, `RAILPACK_PACKAGES` (mise) or `RAILPACK_DEPLOY_APT_PACKAGES` ([env var docs](https://github.com/railwayapp/railpack/blob/main/docs/src/content/docs/config/environment-variables.md)). `railpack.json` is read from the repo root. `RAILPACK_CONFIG_FILE` is "a path relative to the directory being built" ([config file docs](https://github.com/railwayapp/railpack/blob/main/docs/src/content/docs/config/file.mdx)), so a full config means a file in the target repo, which breaks the map's rule. `--env` and `--build-cmd`/`--start-cmd` work from the CLI without one ([CLI reference](https://github.com/railwayapp/railpack/blob/main/docs/src/content/docs/reference/cli.md)). In a local test, passing an absolute out-of-repo path to `--config-file` did not apply it.
- **Long-running entrypoint:** possible: `--start-cmd 'sleep infinity'` produced `deploy.startCommand: "sleep infinity"` (verified). The PHP default is `/start-container.sh` (FrankenPHP).
- **Detected install/test commands:** `railpack plan`/`prepare --plan-out` emit a JSON plan with each step's commands (for veeqo: `composer install --optimize-autoloader --no-scripts --no-interaction`). `railpack info --format json` gives `detectedProviders` and `resolvedPackages` with version and source. There is **no test command**: the plan only has install, build and start steps.
- **Layering:** the output is an ordinary OCI image, so we could write `FROM <railpack image>` and add the user, gh, Claude and the entrypoint. But it bakes the repo source and `vendor/` into `/app` at build time. Sandcastle mounts the repo elsewhere and runs `composer install` itself, so that layer is dead weight and goes stale on every commit. Layering Railpack *onto ours* is not supported: for PHP, the deploy base is forced to the FrankenPHP image (docs: "PHP uses the FrankenPHP image for both the build and the final image").

### Nixpacks (railwayapp/nixpacks)

- **Status:** **maintenance mode.** The README says: "This project is currently in maintenance mode and is not under active development. We recommend using Railpack" ([README](https://github.com/railwayapp/nixpacks)). MIT. Last release is v1.41.0 (2025-10-24), with no release in the 13 months since. Ruled out on maintenance alone. It has the same production-image model as Railpack (Nix-based phases with install/build/start and no test phase, runs as root, config via `nixpacks.toml` in the repo).

### Cloud Native Buildpacks (`pack` + Paketo / Heroku builders)

- **Status:** active. `buildpacks/pack` is Apache-2.0, v0.40.11 released 2026-11-13 ([repo](https://github.com/buildpacks/pack)). `paketo-buildpacks/php` is Apache-2.0, v3.8.3 released 2026-11-27 ([repo](https://github.com/paketo-buildpacks/php)). `heroku/buildpacks-php` is BSD-3-Clause, v1.8.1 released 2026-11-19 ([repo](https://github.com/heroku/buildpacks-php)).
- **Install:** the `pack` binary needs no sudo. Builds need the Docker daemon.
- **PHP 8.4 + Composer:** supported. Paketo `php-dist` ships 8.3.x, 8.4.27/8.4.28 and 8.5.x ([buildpack.toml](https://github.com/paketo-buildpacks/php-dist/blob/main/buildpack.toml)), and Composer comes from the `composer` and `composer-install` buildpacks ([php README](https://github.com/paketo-buildpacks/php)). Heroku: `pack build app --builder heroku/builder:26` ([README](https://github.com/heroku/buildpacks-php)). No file is needed in the repo, because buildpacks can be chosen with `--buildpack`/`--builder` flags (`project.toml` is optional) ([docs](https://buildpacks.io/docs/for-app-developers/how-to/build-inputs/specify-buildpacks/)).
- **Non-root agent user matching host UID/GID:** no. The spec requires the build and run images to declare a `User` and to export it as `CNB_USER_ID`/`CNB_GROUP_ID` ([platform spec](https://github.com/buildpacks/spec/blob/main/platform.md)). The value is fixed by the builder/stack: Paketo jammy-full uses build uid 1001 and run uid 1002, both with gid 1000 ([stack.toml](https://github.com/paketo-buildpacks/jammy-full-stack/blob/main/stack/stack.toml)). Matching the host means building a custom stack. Buildpacks themselves run unprivileged ([lifecycle docs](https://buildpacks.io/docs/for-platform-operators/concepts/lifecycle/)), so installing `gh` via apt is impossible without **image extensions**. Extensions are Dockerfile-based, gated behind `pack config experimental true` in the official tutorial, and have to be packaged into a builder ([platform spec: image extensions](https://github.com/buildpacks/spec/blob/main/platform.md#image-extensions), [extension tutorial](https://github.com/buildpacks/docs/blob/main/content/docs/for-buildpack-authors/tutorials/basic-extension/01_setup-local-environment.md)).
- **gh / Claude Code / plugin:** only via a custom buildpack or extension that we would write and ship.
- **Long-running entrypoint:** the entrypoint is the CNB launcher ([lifecycle docs](https://buildpacks.io/docs/for-platform-operators/concepts/lifecycle/)). A custom process type or `docker run --entrypoint` works, but it is not natural.
- **Detected install/test commands:** none are exposed. Detection is opaque `bin/detect` per buildpack, and there is no test step.
- **Layering:** we could write `FROM` on top of the output. Layering onto ours means authoring a custom run image and stack that meet the spec's labels and `CNB_*` env. That is heavier than the Dockerfile we have now.

### Comparable: Dev Containers (`devcontainer` CLI + Features)

This is the only tool here built for **dev** containers rather than production. It has official Features for `github-cli`, `node` and `php`, and supports `remoteUser` and `updateRemoteUserUID` (host UID matching). But it **does not detect anything**: without a `devcontainer.json` it can only build a fixed image. The map allows reading a repo's existing `.devcontainer/devcontainer.json` as an optional source, and that remains the best "repo already told us" override. It is not a detector.

## Constraint matrix

| Constraint | Railpack | Nixpacks | CNB (pack) |
| --- | --- | --- | --- |
| No per-repo file needed | yes for detection, no for full customisation | same | yes (flags) |
| Non-root `agent`, host UID/GID | no (root) | no (root) | no (fixed stack UID) |
| gh + Claude Code + plugin at build | only via in-repo config | only via in-repo config | only via custom buildpack/extension |
| Long-running entrypoint | `--start-cmd` | `--start-cmd` | awkward (launcher) |
| PHP 8.4 + Composer (veeqo) | yes (verified detection) | yes | yes |
| Exposes detected install cmd | yes (`plan` JSON) | yes (`plan`) | no |
| Exposes test cmd | no | no | no |
| Output as base we layer on | yes, but bakes source/vendor | yes, same | yes |
| Layer onto our base | no (PHP forces FrankenPHP) | partly | needs custom stack |
| Maintained (Nov 2026) | active | maintenance mode | active |
| Licence | MIT | MIT | Apache-2.0 (Heroku PHP: BSD-3) |

## Verdict

- Don't use any of these tools to **build** the sandbox image. Their production-image model (root or fixed UID, baked source, server entrypoint, in-repo config for extras) conflicts with every Sandcastle requirement except the PHP runtime itself.
- If the design wants detection, **Railpack as a detector** is the strongest option. Shell out to `railpack info --format json <clone>` and read `detectedProviders` and `resolvedPackages` (language plus runtime version with its source), then feed a factory-owned Dockerfile template. The cost is one pinned binary and no daemon. Install commands are available from `railpack plan`. Test commands are not, so verify steps still need their own heuristic (for example `composer.json` `scripts.test`, or `package.json` `scripts.test`).
- Still open for the design: whether a detector is even worth it, versus a factory template keyed on lockfiles (the same heuristic `work.ts` already uses) plus a per-repo override. For veeqo, the only repo-specific lines in the Dockerfile are the PHP apt packages.
