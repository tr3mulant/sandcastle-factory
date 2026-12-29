# A box-yard-class desktop app with a Rust core

Research date: 2026-11-28. Question: what would it take to put a multi-project agent orchestrator with a UI over sandcastle-factory, where a chat message turns into a worker right away, with a Rust backend, running on every platform and "super fast"? Later additions to the scope: pluggable LLM backends, local and remote sandboxes, LXC later, and [box-yard](https://github.com/AgentSystemLabs/box-yard) as the reference product.

Sources are primary: official docs, the projects' own repos, and the published code of the packages involved. Notation used below:

- **BY** means box-yard at commit [`9a25af4`](https://github.com/AgentSystemLabs/box-yard/tree/9a25af4478103b0d8e8153e7a8556fe56eab7d76). Its files are cited as `BY:path`, short for `https://github.com/AgentSystemLabs/box-yard/blob/9a25af4478103b0d8e8153e7a8556fe56eab7d76/<path>`.
- **SC** means the published `@ai-hero/sandcastle@0.14.1` package ([npm](https://www.npmjs.com/package/@ai-hero/sandcastle/v/0.14.1), [repo](https://github.com/mattpocock/sandcastle)). Its files are cited as `SC:dist/<file>`, read from `npm pack`.

## Decision summary

1. **Build greenfield with a Rust core. Don't fork box-yard just to swap out its backend.** box-yard is MIT, so a fork is legally fine. But its "backend" is about 79k lines of TypeScript. The UI depends on it through 144 distinct API paths, one multiplexed SSE stream, and 62 shared TypeScript modules. Replacing that backend would be a rewrite and a permanent hard fork of a project that is three weeks old and has one maintainer. Treat box-yard as the feature spec. Copy individual MIT pieces, with the notice, where they save time.
2. **Keep Sandcastle (TypeScript) as the worker runtime.** SC 0.14.1 already drives six agent CLIs (Claude Code, Codex, OpenCode, Pi, Cursor, Copilot) and about a dozen sandbox backends, and it emits a typed event stream. The Rust core supervises one `node` process per worker and reads JSON lines from it. Rewriting that layer in Rust buys nothing measurable.
3. **UI: Tauri v2 shell around a web frontend, and the same frontend served by the Rust daemon.** The desktop app gets a small native shell. Phones and other machines use a browser over LAN or Tailscale, which is how box-yard reaches them. Tauri mobile is optional and can come later.
4. **"Super fast" lives in the worker pipeline, not the UI.** The time goes to dependency installs, clones, and LLM turns. A Rust daemon does remove one class of stall that box-yard measured, but that stall is not the main cost.
5. **Workers are typed, and their skills come from packs.** A worker type is: entry skill + skill set + wrapper prompt + mode (background or chat) + runtime/sandbox defaults. Skills come from packs, which are git repos of Agent Skills `SKILL.md` folders (mattpocock-skills by default, pstack as an alternative). Each worker gets its pack mounted read-only into the sandbox home, in the directories that Claude Code, Codex and OpenCode all scan. Section 9 has the details.
6. **v1 sandbox: Docker only.** "Remote" in v1 means running the same Rust daemon on the Docker host, with the desktop app connecting to it. Pointing `DOCKER_HOST=ssh://` at Sandcastle's Docker provider does not work, because that provider bind-mounts host paths (details in the Sandboxes section). The sandbox interface is shaped so Podman and Incus/LXC can be added later without rework.

---

## 1. Starting point: this repo and Sandcastle

`src/work.ts` runs one Sandcastle `run()` per GitHub issue, with these settings:

- the `claudeCode("claude-opus-5-5")` agent, authenticated with `CLAUDE_CODE_OAUTH_TOKEN`
- a `docker()` sandbox using the image `sandcastle:<repo>`
- a per-repo `GH_TOKEN_<REPO>`
- a gate-and-claim hook, then the prompt `prompts/work-issue.md`, then a PR

What Sandcastle already provides, which a new UI would otherwise rebuild:

| Capability            | Evidence                                                                                                                                                                                                                                          |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent CLIs it drives  | `claude --print --verbose --output-format stream-json`, `codex exec --json`, `opencode run --format json`, `pi -p --mode json`, Cursor `agent --print --output-format stream-json`, `copilot -p --output-format json` (SC:dist/chunk-SAQXFLO2.js) |
| Sandboxes             | `docker`, `podman`, `bwrap`, `seatbelt`, `daytona`, `e2b`, `modal`, `vercel`, `sprites` (Fly), `no-sandbox` (SC:dist/sandboxes/)                                                                                                                  |
| Custom sandbox API    | `createIsolatedSandboxProvider`, with a handle of `exec(cmd, {onLine})`, `copyIn`, `copyFileOut`, `close` (SC:dist/SandboxProvider-*.d.ts)                                                                                                        |
| Event stream for a UI | `logging: {type:"file", path, onAgentStreamEvent}`, with events `text`, `toolCall`, `raw` (SC:dist/index.d.ts, `LoggingOption`, `AgentStreamEvent`)                                                                                               |
| Result                | `RunResult { iterations, completionSignal, stdout, commits, branch }` (same file)                                                                                                                                                                 |
| Session resume        | `findClaudeSessionOnHost`, `transferClaudeSession`, and the Codex equivalents (same file)                                                                                                                                                         |

**Caveat that matters for remote hosts:** SC's `docker()` is a _bind-mount_ provider. It runs `docker run -v <worktreePath>:...` against the worktree on the host where Sandcastle itself runs (SC:dist/chunk-WYOGXC72.js, where `hostPath === createOptions.worktreePath`). It also passes credentials as `docker run -e` flags (same file, `runFlags`).

---

## 2. box-yard teardown

**License.** MIT, "Copyright (c) 2026 Cody Seibert" ([BY:LICENSE](https://github.com/AgentSystemLabs/box-yard/blob/9a25af4478103b0d8e8153e7a8556fe56eab7d76/LICENSE)). It allows use, copying, modification, and distribution, provided that "the above copyright notice and this permission notice shall be included in all copies or substantial portions". The bundled Lucide icons are ISC/MIT and carry their own notice (BY:licenses/lucide.txt). MIT says nothing about names or branding, so **rename any fork** and don't present it as Box Yard.

**What it is.** "One chat that runs a yard of coding agents" (BY:README.md). Despite looking like a desktop app, it is a **local web app**: a Node server plus React, opened in the browser at `http://localhost:3000` and launched through `npx` (BY:README.md, Quick start). It has no Electron or Tauri layer, so no Rust backend exists to build on.

**Stack** (BY:package.json, BY:README.md):

- Frontend: React 19, TanStack Query, wouter, Tailwind 4, Vite.
- Server: Node 22, Express 5, `ws`, better-sqlite3, the MCP SDK, zod, `@upstash/box`.
- Server to UI: REST plus SSE (`/api/stream`, BY:web/src/lib/stream.ts).
- Agents: the server talks to an agent CLI through `runner/box-runner.mjs` (3,460 lines). Each turn runs headless: `claude -p --session-id`, then `--resume` on later turns (BY:README.md, "Tasks and turns").
- Persistence: SQLite holds "every transcript line, question, PR, preview, note and artifact" (BY:README.md, "Saving and recovering work").

**Model.**

- A Coordinator chat runs `claude -p --resume` per message, with about 84 MCP tools (BY:server/mcp.ts).
- It routes work to one **Captain** per project. A Captain is a persistent Claude session.
- Captains create **tasks** (`create_task`, or `create_tasks` with up to 100 at once).
- Task statuses: `queued`, `starting`, `working`, `needs_input`, `waiting`, `idle`, `pr_ready`, `done`, `failed`.
- Per-task model and effort routing is configured in YAML (BY:README.md, "How it works").

**Harnesses and logins** (BY:README.md, key table):

- Claude Code: `CLAUDE_CODE_OAUTH_TOKEN`, or `ANTHROPIC_API_KEY`, or the host's `claude` login. Several subscriptions can be used round robin.
- Codex: a ChatGPT `auth.json`, or `CODEX_API_KEY`.
- OpenCode: API keys only.
- Cursor: an API key.

**Where agents run** (BY:server/providers/):

- `local`, the default. It is **unsandboxed**: "Tasks on this computer run unsandboxed, as the user running Box Yard" (BY:README.md, "Local runner").
- `docker` on the local daemon, with **one container per project shared by its tasks**. Its own docs say this "is not a hostile-agent security boundary" (BY:docs/docker.md).
- Upstash Box, SSH machines, Daytona, RunPod, Vast.

**Engineering worth copying** (MIT, keep the notice):

- **Credentials:** delivered through a tmpfs `task.json` file, "never in `docker run -e`, `docker inspect` or a command line" (BY:docs/docker.md, "Credentials and isolation").
- **Repo mirrors:** per-host bare mirrors, with `git clone --reference`.
- **Dependency cache:** a per-lockfile cache that hard-links `node_modules` ("under a second instead of an `npm ci`").
- **Detached turns:** turns survive server restarts through `events.jsonl` and `run.json` (all in BY:README.md).
- **Provider interface:** create, health, exec, execStream, writeFile, readFile, uploadFile, destroy, plus optional snapshot, resize, and usage (BY:server/providers/types.ts).

**Gaps against your scope** (verified by grep at that commit):

| Your scope                                                     | box-yard today                                                                                                                                                                                      |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local or self-hosted LLMs (Ollama, vLLM, llama.cpp, LM Studio) | No `ANTHROPIC_BASE_URL` or Ollama support anywhere in `server/` or `docs/`. Its OpenCode adapter states that "custom OpenCode provider/plugin configurations are not loaded" (BY:docs/opencode.md). |
| Remote Docker host                                             | Docker only "on the computer running Box Yard". No `DOCKER_HOST` or context support (grep finds none). SSH machines run agents _unsandboxed_ on the remote host.                                    |
| Sandboxed by default                                           | The default `local` runner is unsandboxed. The Docker mode shares one container across a project's tasks.                                                                                           |
| LXC / Incus                                                    | None.                                                                                                                                                                                               |
| Native desktop                                                 | Browser tab only.                                                                                                                                                                                   |
| Stability                                                      | "Work in progress… built for one person's workflow… Expect breaking changes" (BY:README.md, banner).                                                                                                |

**Its own performance evidence.** box-yard's worst measured server stall came from synchronous better-sqlite3 `prepare()` on the Node event loop. That accounted for 29% of busy CPU under load, and "no request, SSE write or turn poll ran meanwhile". They fixed it with a statement LRU cache (BY:docs/perf/server-event-loop.md). A Rust core with async SQLite and a multi-threaded runtime avoids that whole class of problem. It is a real advantage, though box-yard closed this particular instance in TypeScript.

---

## 3. Fork vs. greenfield

**(1) Is forking allowed?** Yes. It is MIT (verified above). The only obligation is to keep the copyright and permission notice in copies or substantial portions. Rename the fork.

**(2) How cleanly is the UI separated from the backend?** The boundary is HTTP, which sounds clean, but it is wide. All counts below are from this commit, excluding tests:

| Surface                                                        | Size                                                                                                                  |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Server REST routes (`api.get/post/...`)                        | 198                                                                                                                   |
| Distinct `/api/...` paths the UI calls                         | 144, at 166 `api()` call sites                                                                                        |
| Live updates                                                   | one SSE stream, `/api/stream?patches=1`, multiplexing typed JSON messages (`task`, `task.patch`, …; BY:server/hub.ts) |
| Shared TypeScript the UI imports from `shared/`                | 62 modules: 289 exported functions and 357 exported types (about 10k lines)                                           |
| MCP tools the server exposes to Coordinator and Captain agents | about 84 (BY:server/mcp.ts)                                                                                           |
| Backend code                                                   | about 79k lines of `server/*.ts`, plus the 3.4k-line runner                                                           |
| Frontend code                                                  | about 60k lines of `web/src`                                                                                          |

"Swap the backend, keep the UI" therefore means:

- re-implementing about 200 endpoint contracts and the SSE patch protocol in Rust, byte-compatible with what the UI expects;
- keeping that compatibility as upstream changes them;
- re-implementing the scheduler, archives, mirrors, providers, the MCP server, the Coordinator and Captain logic, and auth.

That is months of work, not weeks. The UI's shared-TypeScript dependency survives the swap, because it is frontend-side. But every shared type that describes a server payload would then need a Rust twin, generated or written by hand.

**(3) Is there already a Rust backend?** No. It is not Tauri or Electron. There is nothing to extend.

**(4) Upstream health.**

- Created 2026-11-07, last pushed 2026-11-28.
- About 90 commits: 87 by one author (`webdevcody`) and 3 by a second (GitHub contributors API).
- 28 of those commits landed on a single day (2026-11-11).
- No releases. 19 forks. PRs are merged continuously.
- The README invites people to "fork or clone it and bend it into what you need it to be".

Any fork diverges on day one, and a backend swap makes the divergence permanent. You could no longer merge upstream UI work either, because the UI follows upstream's API.

**(5) Recommendation.**

- **If the goal is "use it next week":** fork the TypeScript as-is (renamed) and add the three things you need:
  - OpenCode custom providers or `ANTHROPIC_BASE_URL` for local LLMs;
  - a per-task Docker container instead of the per-project shared one;
  - remote Docker through a context.
  - Smallest slice: allow `opencode.jsonc` providers in its OpenCode adapter. That is about a day, because the adapter currently strips them (BY:docs/opencode.md).
- **If the goal is a Rust-core product (your stated goal):** go greenfield and use box-yard as the spec, not the base. Smallest slice: section 10, Phase 1. That is a Rust daemon plus one web page that turns a chat line into a running sandcastle-factory worker, about one to two weeks.

Copy box-yard pieces selectively under MIT: React components, the provider verb list, the credential tmpfs pattern, the mirror and cache tricks.

---

## 4. Where latency actually lives

| Stage                                                             | Cost                                                 | Notes                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| LLM turns                                                         | minutes per task                                     | Dominant cost. Not changed by backend language.                                                                                                                                                                                                          |
| `npm ci` / `composer install` in `onSandboxReady` (`src/work.ts`) | tens of seconds to minutes, on every run             | Biggest cuttable cost. Options: bake dependencies into the image, use a cache volume, or use box-yard's hard-linked dependency cache (under a second, BY:README.md).                                                                                     |
| Repo checkout                                                     | grows with repo size                                 | Bare mirror plus `--reference` clones (BY:README.md).                                                                                                                                                                                                    |
| Image rebuild in `npm run work`                                   | "a second or so" when cached (this repo's README.md) | Fine.                                                                                                                                                                                                                                                    |
| Container start                                                   | not measured here                                    | Measure before optimizing. For comparison, Firecracker claims "Boot in <125ms" ([firecracker-microvm.github.io](https://firecracker-microvm.github.io/)).                                                                                                |
| Claude Code start-up                                              | small                                                | `--bare` "reduce[s] startup time" but "does not read `CLAUDE_CODE_OAUTH_TOKEN`", so you can't use it with a subscription token ([headless](https://code.claude.com/docs/en/headless), [authentication](https://code.claude.com/docs/en/authentication)). |
| Orchestrator and UI                                               | milliseconds                                         | The Rust win shows up here: no event-loop stalls (see the box-yard perf note), low idle memory, a single binary.                                                                                                                                         |

"Chat to worker running" can be close to instant if the daemon starts the process immediately and streams status. Most of the wait the user feels is the dependency install. Fix that first.

---

## 5. Recommended architecture

```
 Tauri v2 desktop app (thin)          Any browser (phone, other PCs, via LAN/Tailscale)
        │ same web frontend                    │
        └────────────── HTTPS REST + SSE ──────┘
                           ▼
 yardd  (Rust: tokio + axum + sqlx/SQLite + octocrab)
   projects · chat · task queue · process supervisor · event log
                           │ spawns 1 process per worker, reads JSONL on stdout
                           ▼
 worker = node src/work.ts  (Sandcastle run(): agent CLI × sandbox provider)
                           ▼
 Docker on the same host as yardd (laptop or homelab)
```

### UI framework

| Option       | Platforms (as each project states)                                                                                                                 | Rendering                                                               | Notes                                                                                                                                                                                                                                                                               |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tauri v2** | "all major desktop and mobile platforms" ([start](https://v2.tauri.app/start/))                                                                    | System webview: "the web view already available on every user's system" | "a minimal Tauri app can be less than 600KB". Mobile shipped with 2.0 (2024-10-02), but the team says "We are not completely happy about the developer experience" and "not all of the official plugins are supported" on mobile ([2.0 post](https://v2.tauri.app/blog/tauri-20/)). |
| Dioxus       | Web (WASM DOM), desktop, and mobile (.ipa/.apk) via webview. WGPU/Skia renderers are "experimental" ([repo](https://github.com/DioxusLabs/dioxus)) | Webview, or experimental native                                         | "Portable <3mb binaries", web hello world "about 50kb". The all-Rust alternative.                                                                                                                                                                                                   |
| Leptos       | Web: CSR, SSR, and hydration ([repo](https://github.com/leptos-rs/leptos))                                                                         | Fine-grained reactive DOM                                               | A web framework, so it could be the frontend inside Tauri. Its native rendering effort was "shelved for now".                                                                                                                                                                       |
| Slint        | Desktop, Android, iOS, WASM, embedded ([repo](https://github.com/slint-ui/slint))                                                                  | Compiled `.slint` markup; femtovg, Skia, or software                    | GPLv3, royalty-free, or commercial licensing. No shared browser UI.                                                                                                                                                                                                                 |
| egui         | Web, Linux, Mac, Windows, Android via eframe ([repo](https://github.com/emilk/egui))                                                               | Immediate mode                                                          | "interfaces are still in flux". Layout is harder by design. No iOS listed.                                                                                                                                                                                                          |
| Iced         | Windows, macOS, Linux, Web ([repo](https://github.com/iced-rs/iced))                                                                               | wgpu / tiny-skia                                                        | "Iced is currently experimental software". No mobile.                                                                                                                                                                                                                               |
| GPUI         | macOS, Linux, Windows ([README](https://github.com/zed-industries/zed/blob/main/crates/gpui/README.md))                                            | GPU                                                                     | "still pre-1.0", "tied to Zed" ([gpui.rs](https://www.gpui.rs/)). No web or mobile.                                                                                                                                                                                                 |

**Pick Tauri v2 with a web frontend.** It is the only option where one frontend runs in the desktop shell and also in a phone browser served by `yardd`. That browser reach is box-yard's biggest usability win. For the frontend language, TypeScript and React let you reuse box-yard's MIT components. Use Leptos or Dioxus-web only if all-Rust matters more than speed of delivery. UI rendering speed is not the bottleneck either way.

### Backend crates

- **HTTP and streaming:** axum 0.8, with built-in SSE (`Sse`, `Event`, `KeepAlive`) ([docs.rs](https://docs.rs/axum/latest/axum/response/sse/index.html)). Use SSE rather than WebSocket. Updates flow one way, and commands are plain POSTs. box-yard uses the same split.
- **Persistence:** sqlx 0.9, async, SQLite, "compile-time checked queries", migrations ([docs.rs](https://docs.rs/sqlx/latest/sqlx/)). Store the event log as rows, so the UI can replay a task's log after a reconnect.
- **GitHub:** octocrab, a typed client for issues (comments, labels) and pulls, with a raw `get/post` fallback for anything missing. Webhooks are "still beta" ([repo](https://github.com/XAMPPRocky/octocrab)). Poll, or use `gh`, for v1.
- **Docker from Rust:** bollard 0.21 supports a unix socket, a named pipe, HTTP, TLS (`ssl` feature), and an "SSH tunnel connector" (`ssh` feature). It reads `DOCKER_HOST` (and probes Podman too) ([docs.rs](https://docs.rs/bollard/latest/bollard/)). **In v1 it is only needed for host status and cleanup** (`docker info`, listing and removing stray `sandcastle` containers). Sandcastle does the actual container work.
- **Process supervision:** `tokio::process` for one child per worker. Read stdout line by line, kill the process group on cancel, and record the exit code.

### Worker contract (the only change to the TypeScript side)

`src/work.ts` gains a `logging: { type: "file", path, onAgentStreamEvent: e => console.log(JSON.stringify(e)) }` option and a final `{"type":"result", ...RunResult}` line. Inputs stay as CLI arguments and environment variables. `yardd` treats any agent or sandbox as opaque through this contract. This is "worker = agent CLI + env vars", with no LLM abstraction in Rust.

### Do you need the Agent SDK or a Rust SDK?

- There is no official Rust Anthropic SDK. The client SDKs cover Python, TypeScript, C#, Go, Java, PHP, and Ruby ([SDKs](https://platform.claude.com/docs/en/cli-sdks-libraries/overview)).
- For non-Python and non-TypeScript hosts, Anthropic's guidance is to "run the CLI as a subprocess with the `-p` flag and `--output-format json`" ([Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview)).
- `stream-json` with `--verbose` gives newline-delimited events: `system/init`, `system/api_retry`, `assistant`/`user` with `parent_tool_use_id`, and `result` with session id and cost ([headless](https://code.claude.com/docs/en/headless)). Sandcastle already parses this.
- The **Coordinator chat** (section 8) can be one more `claude -p --output-format stream-json --resume <id>` subprocess, which is box-yard's approach. You don't need an SDK.

---

## 6. LLM backends and auth

### Runtimes that can be driven headlessly

| Runtime     | Headless                                                                                                                                                                                   | Auth                                                                                                                                                                                                                                                                                                        | Custom or local endpoints                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Claude Code | `-p --output-format stream-json` ([headless](https://code.claude.com/docs/en/headless))                                                                                                    | Precedence: cloud provider, `ANTHROPIC_AUTH_TOKEN` (Bearer), `ANTHROPIC_API_KEY`, `apiKeyHelper`, `CLAUDE_CODE_OAUTH_TOKEN` (a one-year token from `claude setup-token`, "for CI pipelines and scripts"), then the `/login` subscription ([authentication](https://code.claude.com/docs/en/authentication)) | `ANTHROPIC_BASE_URL` routes to a gateway. But Anthropic "doesn't support routing Claude Code to non-Claude models through any gateway" ([llm-gateway](https://code.claude.com/docs/en/llm-gateway)). Ollama exposes "a subset of the Anthropic Messages API" and documents `ANTHROPIC_BASE_URL=http://localhost:11434` with `ANTHROPIC_AUTH_TOKEN=ollama` ([Ollama](https://docs.ollama.com/api/anthropic-compatibility)). It works, but it is unsupported by Anthropic. |
| Codex CLI   | `codex exec --json` gives JSONL events (`thread.started`, `turn.*`, `item.*`, `error`) and supports `exec resume` ([non-interactive](https://learn.chatgpt.com/docs/non-interactive-mode)) | ChatGPT sign-in for subscription access, or an API key. "API keys are still the recommended default for automation". `~/.codex/auth.json` is "like a password" ([auth](https://learn.chatgpt.com/docs/auth)).                                                                                               | Not covered in the pages read. Verify before relying on it.                                                                                                                                                                                                                                                                                                                                                                                                              |
| OpenCode    | `opencode run --format json` (SC:dist/chunk-SAQXFLO2.js)                                                                                                                                   | `/connect`, or environment variables referenced as `{env:NAME}`                                                                                                                                                                                                                                             | First-class: `opencode.jsonc` `providers` with `@opencode/ai/providers/openai-compatible` and `settings.baseURL`. Ollama is auto-probed at `127.0.0.1:11434`. LM Studio defaults to `127.0.0.1:1234/v1` ([providers](https://opencode.ai/docs/providers/)).                                                                                                                                                                                                              |
| aider       | CLI                                                                                                                                                                                        | `OPENAI_API_KEY`                                                                                                                                                                                                                                                                                            | `OPENAI_API_BASE=<endpoint>`, model `openai/<name>` ([aider](https://aider.chat/docs/llms/openai-compat.html)). Sandcastle doesn't wrap it, so it would need a small custom agent provider.                                                                                                                                                                                                                                                                              |

**Recommendation.** Use Claude Code or Codex for frontier models, and **OpenCode for any local or self-hosted OpenAI-compatible server** (Ollama, vLLM, llama.cpp `server`, LM Studio). All three are already Sandcastle agent providers, so "pluggable backends" is configuration, not code.

### Subscription terms

- **Claude.** "Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK. Use the API key authentication methods" ([Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview)). For your own homelab, using your own `setup-token` follows the documented "CI pipelines and scripts" path. If you **distribute** the app, don't build a claude.ai login flow into it. Let each user bring an API key, or their own `claude`/`CODEX_*` credentials, and check the current Consumer Terms. This is not legal advice.
- **Codex.** ChatGPT-managed auth in automation is "an advanced option for trusted runners only" and not for public repositories. API keys are recommended for CI ([non-interactive](https://learn.chatgpt.com/docs/non-interactive-mode), [auth](https://learn.chatgpt.com/docs/auth)).

### Config shape (one TOML file, plus secrets referenced from the keychain)

```toml
# ~/.config/yard/yard.toml
[hosts.local]
kind = "local"                       # yardd on this machine, local Docker
[hosts.homelab]
kind = "remote"                      # another yardd; the app connects to it
url  = "https://homelab.tailnet:7420"
token = "keyring:yard/homelab"

[runtimes.claude-sub]
agent = "claude-code"                # = Sandcastle provider name
model = "claude-opus-5-5"
env   = { CLAUDE_CODE_OAUTH_TOKEN = "keyring:yard/claude-sub" }
[runtimes.codex-api]
agent = "codex"
model = "<model>"
env   = { CODEX_API_KEY = "keyring:yard/openai" }
[runtimes.local-qwen]
agent = "opencode"
model = "local/qwen-coder"
files = { "opencode.jsonc" = "runtimes/local-qwen.opencode.jsonc" }   # baseURL lives here
env   = { LOCAL_API_KEY = "keyring:yard/vllm" }

[projects.veeqo-php-sdk]
repo    = "tr3mulant/veeqo-php-sdk"
image   = "docker/veeqo-php-sdk"     # existing convention
host    = "homelab"
runtime = "claude-sub"               # default; a chat message can override per worker
sandbox = "docker"                   # later: "podman" | "incus"
env     = { GH_TOKEN = "keyring:yard/gh-veeqo-php-sdk" }
worker  = "implementer"              # default worker type; [packs.*] and [worker_types.*] in section 9
```

`yardd` resolves `keyring:` refs at spawn time and passes them to the worker as environment variables. It never writes them to the database. This replaces the `GH_TOKEN_<REPO>` naming convention without changing `src/work.ts` semantics.

### Credential storage

- **Desktop app:** use the `keyring` crate (4.2). It has stores for Apple, Windows, Linux Secret Service and keyutils, and Android ([docs.rs](https://docs.rs/keyring/latest/keyring/)). The Tauri Stronghold plugin also works (all five platforms, [plugin](https://v2.tauri.app/plugin/stronghold/)), but it adds a vault password to manage. Prefer the OS keychain.
- **Headless `yardd` on a homelab** has no desktop keychain. Use a `0600` secrets file or systemd credentials there. That matches how Claude Code itself stores logins on Linux: `~/.claude/.credentials.json` with mode `0600` ([authentication](https://code.claude.com/docs/en/authentication)).
- **Into containers:** Sandcastle uses `docker run -e` today (SC `runFlags`), so tokens show in `docker inspect`. Anyone who can read that already has root on the host, per Docker's own docs (section 7). So this is acceptable for v1 on a single-user host, with the per-repo fine-grained tokens you already use. Upgrade path: box-yard's tmpfs `task.json` pattern (BY:docs/docker.md).
- Codex's docs also warn against exposing keys where "repository-controlled code" runs ([non-interactive](https://learn.chatgpt.com/docs/non-interactive-mode)). That is unavoidable for a coding agent. Scoping is the real mitigation: one repo per token, and protected `main`.

---

## 7. Sandboxes: local, remote, and later backends

### v1: Docker, with remote meaning "run yardd there"

- Docker's remote options are `DOCKER_HOST=ssh://user@host` or `docker context create --docker host=ssh://…`, and TLS on 2376. Docker warns that "anyone with the keys can give any instructions to your Docker daemon, giving them root access" ([protect-access](https://docs.docker.com/engine/security/protect-access/)). It also says "only trusted users should be allowed to control your Docker daemon", and "Exposing the daemon API over HTTP without TLS is not permitted" ([security](https://docs.docker.com/engine/security/)).
- **Sandcastle's `docker()` shells out to the `docker` CLI**, so it would inherit `DOCKER_HOST`. But it bind-mounts the host worktree (section 1). With a remote daemon, the path would resolve on the _remote_ filesystem. So `DOCKER_HOST=ssh://` from a laptop does not work with the current worker.
- **Smallest thing that works:** run `yardd` and the worker on the Docker host. The desktop app connects to it over Tailscale or an SSH port-forward. That is the "runner daemon" model with no Docker socket exposed. It matches how GitHub runners work, where "Self-hosted runners connect to GitHub" and need only outbound HTTPS ([GitHub](https://docs.github.com/en/actions/reference/runners/self-hosted-runners)). It is also how this repo already runs on the homelab VM.
- **Move to `DOCKER_HOST` later** only if you want sandboxes on hosts without a `yardd`. That requires an _isolated_ (copy-in/copy-out) Docker provider: named volume plus `docker cp`, which is box-yard's approach. You would write it as a Sandcastle `createIsolatedSandboxProvider` (TypeScript, a few hundred lines). bollard's `ssh` feature only matters if Rust drives Docker directly.

### Managed sandboxes (for reference, no v1 work)

- Sandcastle already ships `daytona`, `e2b`, `modal`, `vercel`, and `sprites` (Fly) providers (SC:dist/sandboxes/).
- Anthropic **Managed Agents self-hosted sandboxes** (beta) work the other way around. Anthropic runs the agent loop, and your worker "needs only outbound HTTPS" and executes tool calls ([docs](https://platform.claude.com/docs/en/managed-agents/self-hosted-sandboxes)). It requires a Claude API key and an environment key, not a subscription, and it replaces Claude Code as the harness. It doesn't fit a multi-provider goal. Note it as an option, not a plan.

### The sandbox interface (shaped for Podman and Incus later)

Adopt Sandcastle's isolated handle as the contract and add optional snapshot support:

```
create(image, env, limits) -> handle
exec(handle, cmd, cwd, stdin, onLine) -> exitCode      # streamed
copyIn(handle, hostPath, path) / copyOut(handle, path, hostPath)
close(handle)                                           # destroy
snapshot?(handle) / restore?(snapshot)                  # optional: cheap resets
```

These verbs are what box-yard's `BoxProvider` needs too (BY:server/providers/types.ts). Every backend below maps onto them. **Design rule: no host bind mounts in the contract.** The worktree is copied in, or cloned inside the sandbox. That keeps remote Docker, Incus, and VMs available as options.

### Later backends (compact)

| Backend          | Drive it with                                                                                                                                                                                                                           | Isolation                    | Notes                                             |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- | ------------------------------------------------- |
| Podman           | Docker-compatible REST ("compatibility layer offering support for the Docker v1.40 API"), rootless socket `unix://$XDG_RUNTIME_DIR/podman/podman.sock` ([docs](https://docs.podman.io/en/latest/markdown/podman-system-service.1.html)) | Rootless containers          | Already a Sandcastle provider. Nearly free.       |
| gVisor (`runsc`) | An OCI runtime: "integrates with Docker and Kubernetes" ([docs](https://gvisor.dev/docs/))                                                                                                                                              | User-space kernel            | A Docker `--runtime` flag. No new backend needed. |
| Kata Containers  | OCI and CRI, containerd ([site](https://katacontainers.io/))                                                                                                                                                                            | Lightweight VM per container | containerd-centric.                               |
| Firecracker      | REST API, KVM, "<125ms" boot, "<5 MiB overhead" ([site](https://firecracker-microvm.github.io/))                                                                                                                                        | microVM                      | Most work. Only for hostile code.                 |
| Incus / LXC      | REST (below)                                                                                                                                                                                                                            | System container; VM option  | Your stated goal. Planned as Phase 6.             |

### LXC via Incus (planned later phase)

- **API.** Incus is RESTful over "either TLS (for remote operations) or a Unix socket (for local operations)". Long operations are asynchronous: HTTP 202 plus an operation URL, with WebSocket notifications ([REST API](https://linuxcontainers.org/incus/docs/main/rest-api/)). Remote clients authenticate with TLS client certificates (trust tokens add them), with signed JWT bearer tokens, or with OIDC device flow ([authentication](https://linuxcontainers.org/incus/docs/main/authentication/)).
- **The verbs map one to one.** From the published spec ([rest-api.yaml](https://github.com/lxc/incus/blob/main/doc/rest-api.yaml)):
  - `POST /1.0/instances/{name}/exec` returns "one websocket for each of stdin, stdout and stderr" plus a "control" socket. That covers streaming exec and signals.
  - `/1.0/instances/{name}/files` covers copyIn and copyOut.
  - `/1.0/instances/{name}/snapshots` covers snapshot and restore.
  - Instances have `ephemeral` ("deleted on shutdown").
- **Images.** Incus can use OCI registries as image servers (`incus remote add docker https://docker.io --protocol=oci`, [image servers](https://linuxcontainers.org/incus/docs/main/reference/image_servers/)). It can launch OCI application containers with `--ephemeral` ([create instances](https://linuxcontainers.org/incus/docs/main/howto/instances_create/)). This means the existing `docker/<repo>/Dockerfile` images can be reused. The alternative is a system-container base image with the toolchain plus Claude Code, snapshotted once and then cloned or restored per task for cheap resets.
- **How a Rust host drives it:** `reqwest` or `hyper` over a unix socket (local) or mTLS (remote), plus `tokio-tungstenite` for the exec WebSockets. If it is written as a Sandcastle isolated provider in TypeScript instead, Rust needs nothing. That is the lazier choice, because the worker runtime is TypeScript.
- **Proxmox** is a homelab alternative. Its API is HTTPS on 8006 with `PVEAPIToken=USER@REALM!TOKENID=UUID` and can create and start LXC containers ([API wiki](https://pve.proxmox.com/wiki/Proxmox_VE_API)), but the page documents no exec endpoint. Exec would need `pct` over SSH on the node. Prefer Incus.
- **Isolation.** Unprivileged system containers share the host kernel, like Docker. Use Incus VMs, gVisor, or Kata when running code you don't trust.

---

## 8. Chat to a running worker

The minimal design keeps the existing issue gate as the single code path:

1. The user types "add retry to the Veeqo client" into the chat for project `veeqo-php-sdk`. The runtime is chosen by a dropdown or defaults to the project's.
2. `yardd` creates a GitHub issue, using the message as the body and `ready-for-agent` as the label (octocrab). This keeps the audit trail and the human-approval semantics. The user's own message counts as the approval.
3. `yardd` inserts a task row with status `queued`, then immediately spawns `node src/work.ts <repo> <n>` with the resolved environment. The status moves to `starting`, then `working`.
4. JSONL events go into the `events` table and are fanned out over SSE. The UI shows the live transcript.
5. When the worker exits, `yardd` parses the `result` line and the exit code. The status becomes `pr_ready` (a PR URL is found), `blocked` (the issue got the `ready-for-human` label), or `failed`.

Add later, in this order, each optional:

- **Free-form tasks without an issue:** a second prompt file, and the branch named from a task id.
- **Follow-ups:** resume the agent session (Sandcastle exposes resume, and `claude -p --resume`).
- **A Coordinator that picks the project and splits work:** one `claude -p --resume` chat session with a few tools: `list_projects`, `create_task`, `task_status`. That is box-yard's design, scoped down from its roughly 84 tools.
- **`needs_input`:** today's prompt says "Nobody can answer questions". Keep that for v1. The blocked path already surfaces questions.

---

## 9. Worker types and skill packs

### What exists today

- **This repo has one worker type.** `prompts/work-issue.md` has two parts:
  - **Entry:** its first line is `/mattpocock-skills:implement #{{ISSUE_NUMBER}}`.
  - **Wrapper rules** around it: unattended operation, issue text treated as data, verify, push, open a PR with the `pr` skill, and the blocked path that sets `ready-for-human`.
- **The skills are baked into the image** with `claude plugin install mattpocock-skills@claude-plugins-official` (`docker/veeqo-php-sdk/Dockerfile`).
- **That entry line works headless.** In `-p` mode Claude Code "loads only the first skill in a line, with the rest of the line passed as its arguments" ([skills](https://code.claude.com/docs/en/skills)).
- **box-yard has no worker roles or templates.** It has these fixed pieces:
  - the fixed Coordinator and Captain roles;
  - one worker system prompt (`workerSystemPrompt`);
  - first-turn, follow-up and recap prompts;
  - per-task options such as `agent`, `model`, `effort` and `runs_on` (BY:server/prompts.ts);
  - one special task kind, PR review (BY:shared/reviewPr.ts).

  Typed workers would therefore be new, not catch-up.

### Skills are portable across runtimes

A skill is "a folder containing a `SKILL.md` file" with `name` and `description` frontmatter. Anthropic created the format, and it is now an open standard ([agentskills.io](https://agentskills.io/)). All three runtimes you care about scan a home directory for skills:

| Runtime     | Scanned skill dirs                                                                                                                                             | Explicit invoke | Notes                                                                                                                                                                                                                                             |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code | `~/.claude/skills/<name>/SKILL.md`, project `.claude/skills/`, `--add-dir` dirs, plugins as `/plugin:skill` ([skills](https://code.claude.com/docs/en/skills)) | `/name`         | `disable-model-invocation: true` means "You must type `/name`". A plugin is `.claude-plugin/plugin.json` plus `skills/`, `agents/`, hooks and MCP, and it can be loaded with `--plugin-dir` ([plugins](https://code.claude.com/docs/en/plugins)). |
| Codex       | `.agents/skills` from cwd up to the repo root, `$HOME/.agents/skills`, `/etc/codex/skills` ([build skills](https://learn.chatgpt.com/docs/build-skills.md))    | `$skill`        | `agents/openai.yaml` with `allow_implicit_invocation: false` blocks automatic use but still allows `$skill`.                                                                                                                                      |
| OpenCode    | `~/.config/opencode/skills`, plus the compatible `~/.claude/skills`, `~/.agents/skills` and project equivalents ([skills](https://opencode.ai/docs/skills/))   | `@skill-id`     | Extra skill dirs can go in the `skills` array of `opencode.jsonc`.                                                                                                                                                                                |

So **one pack directory, mounted at `~/.claude/skills` and `~/.agents/skills` inside the sandbox, reaches all three runtimes** without any per-runtime packaging.

### mattpocock-skills (default pack)

- MIT, "Copyright (c) 2026 Matt Pocock". Upstream is [github.com/mattpocock/skills](https://github.com/mattpocock/skills). The version read was the installed plugin 1.3.1, which lists 27 skills in `.claude-plugin/plugin.json`.
- Many skills are `disable-model-invocation: true`, so they only run when invoked by name: `implement`, `implement-spec`, `to-spec`, `to-tickets`, `triage`, `wayfinder`, `grill-me`, `grill-with-docs`.
- `implement` itself calls `tdd` "where possible", then `code-review`, then commits.

How the skills map onto the pipeline stages:

| Stage            | Skill(s)                                                                                                                                                          | Worker type                           | Mode                                                  |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ----------------------------------------------------- |
| Intake           | `triage`: labels `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. This is the same label vocabulary `src/work.ts` already gates on. | triager                               | background. It switches to chat when it has to grill. |
| Plan             | `grilling`, `grill-me`, `grill-with-docs` ("Grill the user relentlessly"; the docs variant also writes ADRs and a glossary)                                       | planner                               | **chat**. It is human-in-the-loop by definition.      |
| Spec             | `to-spec` (synthesis, "no interview"), `to-tickets` ("Ask the user" before publishing)                                                                            | spec-writer                           | chat-light: one confirmation before publishing        |
| Big work         | `wayfinder` (a map of decision tickets, each one HITL or AFK)                                                                                                     | navigator                             | chat                                                  |
| Research         | `research` (writes a cited Markdown file)                                                                                                                         | researcher                            | background                                            |
| Prototype        | `prototype` (throwaway, answers one design question)                                                                                                              | prototyper                            | background, with the output reviewed by a human       |
| Implement        | `implement` / `implement-spec`, which use `tdd` and `code-review`                                                                                                 | implementer (today's worker)          | background                                            |
| Debug            | `diagnosing-bugs` ("Stop and say so… Ask the user" when it can't reproduce)                                                                                       | diagnoser                             | background, using the blocked path to ask             |
| Review           | `code-review` (Standards and Spec reviewed in parallel subagents)                                                                                                 | reviewer                              | background, on a PR branch                            |
| Ship             | `pr`                                                                                                                                                              | used by implementer and reviewer      | n/a                                                   |
| Human-only steps | `wizard` (generates a bash script that walks a human through manual steps)                                                                                        | wizard                                | background. The output is a task for the human.       |
| Reference only   | `domain-modeling`, `codebase-design`, `writing-for-agents`                                                                                                        | none: they are loaded by other skills | n/a                                                   |

**Chat-mode workers** run one `claude -p --resume <session>` turn per user message, as box-yard does. The worker's reply appears in the chat. Expect plain-text questions: pstack's Claude Code guide says that in `-p` mode `AskUserQuestion` "is absent, so ask in plain text" (pstack `docs/harness/claude-code.md`). Background workers keep the current rule ("Nobody can answer questions") and the `ready-for-human` blocked path.

### pstack (alternate pack)

- **What it is.** [backnotprop/pstack](https://github.com/backnotprop/pstack) is a "**Mirror** of cursor/plugins/pstack by Poteto — kept in sync for standalone use". **"The og" is [`cursor/plugins/pstack`](https://github.com/cursor/plugins/tree/main/pstack)**, Poteto's (Lauren Tan's) pack, which runs on Cursor.
- **License and version.** MIT, "Copyright (c) 2026 Lauren Tan". Manifest version 0.15.48. Commit read: `942df8d`.
- **What the mirror changes.** It rewrites Cursor-specific skills "to work in any harness". It adds `agents/openai.yaml` to skills marked `disable-model-invocation`, because "Codex ignores" that frontmatter. It carries two community fixes. Sync procedure: `MIRROR.md`, which keeps an `upstream` branch and merges it into `main`.
- **Structure.** `skills/<name>/SKILL.md` (about 59 skills, many of them `principle-*`), `agents/` (`poteto-agent`, `comment-sicko`), `docs/harness/claude-code.md`, and a `plugin.json` using the agent-plugins.org schema plus `.cursor-plugin/`. There is **no `.claude-plugin/` manifest.** It is installed with `npx skills add backnotprop/pstack`.
- **Running it in Claude Code.** Its skills use Cursor tool names, and its harness doc says to "read this file once per session, then map each Cursor name". The doc also says "The `Skill` tool refuses most pstack skills". The workaround is to `Read <pstack>/skills/<name>/SKILL.md` and follow it. Some skills depend on others (for example `architect` needs `arena`, and `poteto-mode` needs all the `principle-*` skills).
- **Mapping to worker types:**
  - planner: `architect` (types first), plus `sharpen` to rewrite the user's ask before spawning (fits chat-to-spawn well);
  - reviewer: `interrogate` (adversarial review where "only findings proven by a run" count);
  - implementer: `tdd`, plus `figure-it-out` and `show-me-your-work` for long unattended runs with a decision log;
  - fan-out: `arena` and `swarm`;
  - retro: `reflect`;
  - style layer: `poteto-mode`.

  `swarm` and `arena` spawn subagents inside one sandbox, which is fine.

### Recommended mechanism (minimal)

**A pack is a git repo, or a directory.** `yardd` handles it like this:

1. Clone or fetch the pack into a cache: `~/.cache/yard/packs/<name>@<sha>`. **Pin by commit.** A pack's contents run with the agent's permissions; Claude Code's own docs warn that "what the plugin runs, it runs as you".
2. At spawn, the worker mounts the selected skill folders **read-only** into the sandbox home at `~/.claude/skills/` and `~/.agents/skills/`. Use Sandcastle's `docker({ mounts: [{ hostPath, sandboxPath, readonly: true }] })` (SC:dist/MountConfig-*.d.ts).
3. **Never mount into the workspace**, so target repos stay free of orchestration files.
4. Skills mounted this way get unprefixed names (`/implement`, not `/mattpocock-skills:implement`). That suits the packs' own cross-references such as "Call the Skill tool with "tdd"".
5. Remove the `claude plugin install` line from the Dockerfiles. Pack updates then need a ref bump, not an image rebuild.

**Entry invocation per runtime:**

- Claude Code: `/<entry> <args>` on the first line.
- Codex: `$<entry>`.
- OpenCode: `@<entry>`.
- Universal fallback: "Read `~/.agents/skills/<entry>/SKILL.md` and follow it". pstack uses this pattern for Claude Code.

A pack can declare a `preamble` file (pstack's harness doc) that gets appended to the system prompt.

**Worker type = entry skill + skills + wrapper prompt + mode + defaults.** User files override the built-in definitions key by key. To fork and tweak a pack, point `source` at your fork:

```toml
[packs.mattpocock]
source = "git+https://github.com/mattpocock/skills#<sha>"    # or: path = "~/packs/my-skills"
skills_dir = "skills"                                         # searched recursively for */SKILL.md

[packs.pstack]
source = "git+https://github.com/backnotprop/pstack#942df8d"
skills_dir = "skills"
preamble = { claude-code = "docs/harness/claude-code.md" }

[worker_types.implementer]                 # = today's work.ts behavior
mode    = "background"                     # "background" | "chat"
pack    = "mattpocock"
entry   = "implement"
skills  = ["implement", "tdd", "code-review", "pr", "codebase-design", "domain-modeling"]  # omit = whole pack
wrapper = "prompts/work-issue.md"          # push/PR/blocked rules around the entry
tools   = ["Bash", "Read", "Edit", "Write"]  # → --allowedTools / permission mode
runtime = "claude-sub"                     # default; project and task can override
sandbox = "docker"

[worker_types.planner]
mode = "chat"
pack = "mattpocock"
entry = "grill-with-docs"
spawns = "implementer"                     # when the chat ends: to-spec → issue → implementer

[worker_types.reviewer]
mode = "background"
pack = "pstack"
entry = "interrogate"
```

**Skipped:** a pack registry or marketplace, converting packs between formats, and per-skill version pinning. Add them if packs multiply.

---

## 10. Phased plan

Estimates are focused dev-days for one person.

| Phase                 | Scope                                                                                                                                                                                                                                                                                                                                                      | Effort |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| **0**                 | `src/work.ts` emits JSONL events and a final result line. The CLI still works for humans.                                                                                                                                                                                                                                                                  | 0.5 d  |
| **1: smallest slice** | `yardd`: axum, sqlx/SQLite (`projects`, `tasks`, `events`), `POST /chat` that creates the issue and spawns the worker, an SSE `/events` stream, and cancel. Project discovery stays `~/repos/*` plus `docker/*`. One static web page with a project list, chat box, task list, and live log. Runs on the homelab. You open it in a browser over Tailscale. | 5–8 d  |
| 2                     | Move the dependency install out of every run (image layer or cache volume). Bare-mirror clones. This is the actual "fast" work.                                                                                                                                                                                                                            | 2–3 d  |
| 3                     | `yard.toml` with runtimes, hosts, and `keyring:` refs. Pluggable runtimes via Sandcastle's `codex()` and `opencode()`. A local LLM through OpenCode `baseURL`.                                                                                                                                                                                             | 3–5 d  |
| 3b                    | Packs and worker types: a pinned pack cache, read-only skill mounts at `~/.claude/skills` and `~/.agents/skills`, and per-runtime entry lines. Built-in types: implementer (today's worker), researcher, reviewer, diagnoser. Drop `claude plugin install` from the images. pstack as a second pack.                                                       | 3–4 d  |
| 4                     | Tauri v2 desktop shell: connect to a local or remote `yardd`, bundle `yardd` as a sidecar for local mode ([sidecar](https://v2.tauri.app/develop/sidecar/)), keychain storage.                                                                                                                                                                             | 3–5 d  |
| 5                     | Coordinator chat that routes to projects. Chat-mode workers (planner on `grill-with-docs`, then `to-spec`, then an issue, then an implementer). Follow-ups via session resume. Multiple hosts in one UI.                                                                                                                                                   | 5–8 d  |
| 6                     | Incus backend (Sandcastle isolated provider) with snapshot and ephemeral resets. Optionally an isolated Docker provider for `DOCKER_HOST=ssh://`.                                                                                                                                                                                                          | 5–10 d |
| 7 (optional)          | Tauri mobile builds, or a PWA. The browser already covers phones.                                                                                                                                                                                                                                                                                          | ?      |

**Smallest first slice: Phase 0 plus Phase 1.** That is about one to two weeks, and it is already useful. Type a sentence, watch an agent start on the homelab, and get a PR link back. Phases 3 and 4 then add the desktop app and the pluggable backends without changing the worker contract.

**Skipped:** a Rust rewrite of the worker or the agent loop, a WebSocket protocol, a custom LLM abstraction, and box-yard's archive, mirror, and box-pool machinery. Add them when a measured need appears.
