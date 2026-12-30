# Frontend Protocol v1

How a [Frontend](../GLOSSARY.md) (a program that runs the factory for a dev) drives the factory. [`frontend-protocol.schema.json`](frontend-protocol.schema.json) is the reference for every stdout line. Why there's no version flag and only the latest major is served: [ADR 0001](adr/0001-frontend-protocol-version-declared-latest-only.md).

## Entry point

```
sh <factory root>/launcher.sh <owner>/<repo> <issue-number> [--fresh] [--events] [--signature <text>]
```

`launcher.sh` is the Launcher, a file in the factory root. Call it with `sh` by its path, from any working directory: the Launcher changes to the root itself. It starts the run on the Factory Version that new runs use. A Frontend never starts a run through `npm run work`: `npm run` writes its own banner to stdout ahead of the `version` line.

This entry point never updates the factory. The update is the Frontend's step, or the dev's: `npm run sync` in the factory root. A sync is safe while runs are live, because it never changes the code a live run uses. The [README](../README.md#run-one-issue) says what a sync does. A sync that Drains refuses the runs that start meanwhile (see `retryable` under [Output](#output)). `npm run work` stays the command for a dev at a terminal.

- `--events`: stdout carries the protocol (below). Without it, the run prints console lines for a dev and nothing here applies.
- `--fresh`: rebuild the image from scratch.
- `--signature <text>`: the [Signature](../GLOSSARY.md) the agent starts its comments and PR bodies with, used verbatim (multi-line included). Without it, the run uses the default Signature. An empty or whitespace-only value fails the run with a usage error before the Claim Gate.

## Environment

- `CLAUDE_CODE_OAUTH_TOKEN`
- `GH_TOKEN_<OWNER>__<REPO>` (owner and repo joined with `__`, uppercased, any other character turned into `_`) or `GH_TOKEN`. The per-repo token wins.
- `FACTORY_CLONE_TIMEOUT` (optional): how long the clone or fetch of the Target Repo, or its checkout for a devcontainer build, may run, in seconds. Default 300.
- `FACTORY_BUILD_TIMEOUT` (optional): how long one image build or pull attempt may run, in seconds. Default 1800.

For both, an empty value means the default. Anything but a whole number from 1 to 86400 stops the run before it touches GitHub. Each declares a lease 60 s longer than its timeout (see [Lease](#lease)).

Each comes from the factory's `.env` or the Frontend's environment.

## Output

Stdout is only JSON lines, one event per line: `{"type": …, "ts": <ISO 8601 UTC>, …payload}`.

- The first line is always `{"type":"version","ts":…,"protocol":1}`, written before any work. The factory doesn't wait for the Frontend to accept it (see [Version check](#version-check)).
- The last line is always `result`, with `outcome` one of:
  - `pr_opened`: an open PR from `agent/issue-<n>` (`pr` is its URL);
  - `blocked`: the agent labeled the issue `ready-for-human`;
  - `failed`: with a `reason`. Past the claim it adds `resets` and `resetsAt` (Claude's usage-limit reset) and `kept` (the unpushed commits and uncommitted changes left behind) when there are any. A start refused because a sync is draining the factory (see [ADR 0002](adr/0002-factory-versions-side-by-side-state-version-drains.md)) adds `retryable: true`, and comes before any other event but `version` and `lease`.

Between them come `lease`, `message`, `build`, `claim`, `step`, `install`, `text` and `toolCall` events. The schema lists each one's fields.

### Lease

`{"type":"lease","ts":…,"within":<seconds>}` declares a Lease: `within` (a positive integer) is the longest silence on stdout until the next line. Every stdout line renews the current window; a `lease` sets its length. Stderr never counts.

The factory emits one right after `version` and at the start of each phase (setup, build, agent, PR). In practice that is right before every subprocess call it times out, and before each [Step](#step) of the agent run, with a `within` longer than that call's or Step's timeout. So a slow call ends in `result` `failed` with a reason, and only a factory that is itself stuck lets the lease run out.

A Frontend clamps `within` to its own maximum, and may still cap a run's total time. With the default timeouts the longest `within` is 1860 s, before an image build. Raising `FACTORY_BUILD_TIMEOUT` or `FACTORY_CLONE_TIMEOUT` raises it to that value plus 60 s. A maximum below it kills a slow call as hung before the factory's own timeout can fail it with a reason.

Stderr is a log for the dev: git, npm, Sandcastle and the factory's own lines, as free text. A Frontend may show or save it and must never parse it: its wording can change in any release without a major bump. Everything a Frontend acts on is on stdout.

### Step

The agent run goes through Steps, in order: `sandbox` (start the container), `install` (the Target Repo's install commands), `agent` and `close` (stop the container and remove its worktree). Each starts with `{"type":"step","ts":…,"name":…}`, then a `lease` sized to that Step alone. With no install commands there is no `install` Step and no `install` event. Otherwise `install` `{ok}` comes when the install ends, before `step` `agent`. `close` comes whenever the sandbox started, on a failed run too; a failed `sandbox` Step has no `close`.

A later release may add a Step. A Frontend shows a `name` it doesn't know as plain text.

## Version check

The Frontend reads the first line before anything else:

1. A `version` line with a major it supports: read on.
2. A `version` line with any other major: reject. Kill the process (SIGTERM) at once, read nothing more, and tell the dev the factory and the Frontend speak different majors, naming both.
3. Anything else (not JSON, another `type`, or no line before the stream ends): see [Failures](#failures).

The factory carries on while the Frontend reads the line: it clones or fetches the Target Repo and cleans up old branches, then runs the Claim Gate. A prompt kill lands seconds before the claim. If a slow one doesn't, the issue is left claimed (`agent:working`, assigned to the token's owner) and the stream can't be trusted to say so, so on a rejection the Frontend tells the dev to check the issue.

## Exit codes

| Code | When                                            |
| ---- | ----------------------------------------------- |
| 0    | `pr_opened` or `blocked`                        |
| 75   | `failed` on Claude's usage limit (`resets` set) |
| 1    | any other `failed`                              |

The `result` line is what happened; the exit code matches it. Without a `result` line, the exit code (1 included, or death by a signal) only says the factory didn't finish: see [Failures](#failures).

## Failures

| The Frontend sees                                                                         | It means                                                                                                                                                                                                                                                                                              | The Frontend                                                                                                                                                                                                |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `result` `failed` with `retryable: true`, no `claim` before it                            | The start was refused: a sync is waiting for the runs on the factory's old State Version to end, and the `reason` says how many. The run did nothing, and nothing changed on GitHub. Exit code 1.                                                                                                     | Shows `reason`. Never does the Hand-back. May start the run again later, when the sync has ended.                                                                                                           |
| `result` `failed`, no `claim` with `claimed: true` before it                              | The run stopped before the claim: a usage error, the Claim Gate refused or another run won the claim (a `claim` with `claimed: false` says why), or `gh` or git failed. Another run may hold the claim, and after a failed read-back of the claim comments the issue may be left claimed by this one. | Shows `reason`. Never does the Hand-back.                                                                                                                                                                   |
| `claim` with `claimed: true`, then `result` `failed`                                      | The run failed past the claim. The issue may be claimed: a claim edit that failed partway still counts as a claim.                                                                                                                                                                                    | Does the Hand-back and shows `reason`. `kept` is work a rerun continues from; `resetsAt` is when a rerun can succeed.                                                                                       |
| `message` with `level: "error"`                                                           | Something went wrong; a `result` still follows.                                                                                                                                                                                                                                                       | Shows it. Acts on the `result`, not on this.                                                                                                                                                                |
| No stdout at all, non-zero exit                                                           | The factory never started: a tool or `.env` is missing, or the code failed to load. Nothing changed on GitHub.                                                                                                                                                                                        | Shows stderr to the dev.                                                                                                                                                                                    |
| A first line that isn't a `version` line                                                  | A factory from before v1, or a broken one.                                                                                                                                                                                                                                                            | Rejects it as in [Version check](#version-check).                                                                                                                                                           |
| The stream ends without `result`, or a line that isn't a JSON object with a string `type` | The factory died mid-run (killed, out of memory) or has a bug. What it did is unknown.                                                                                                                                                                                                                | Kills the process if it's still running, then checks the issue: an open PR from `agent/issue-<n>` means the run got that far, so it leaves the claim; else, if the issue is claimed, it does the Hand-back. |
| No stdout line within the current `within`                                                | The factory is hung; what it did is unknown.                                                                                                                                                                                                                                                          | Kills it, then checks the issue as for a stream without `result`.                                                                                                                                           |

## Responsibilities

The factory claims the issue through the Claim Gate. When two runs pass it at once, each posts a claim comment and the lowest comment ID wins. The other run's claim is refused: a `claim` with `claimed: false`, then a failed `result` `claim refused`, and no Hand-back, from the factory or the Frontend. Under `--events` the factory never does the Hand-back: when a run fails past the claim, the Frontend does (see [Failures](#failures)).

A Frontend may start several runs at once on one Target Repo, on one host or on several. The factory keeps them apart, so a Frontend needs no lock of its own. What a Frontend can see of it:

- Runs in one factory root clone or fetch the Target Repo one at a time. A run can wait for another run's clone or fetch for up to `FACTORY_CLONE_TIMEOUT`, inside the `lease` it declared. A run that waits longer ends in a failed `result` before the claim, and its `reason` names the timeout.
- Two runs on one issue end as the claim tiebreak above describes: one run works the issue and the other's claim is refused.

## Compatibility rules

- Additive changes keep the major: a new event type, or a new optional field.
- A Frontend must ignore event types and fields it doesn't recognize.
- A breaking change bumps the major: a new `result.outcome` value, a new exit code, or renaming, removing or changing the meaning of anything.
- A Frontend must reject a `protocol` major it doesn't support. A sync can move the factory to a new major: the Frontend's own sync, or a dev's `npm run sync` (or `npm run work:sync`) in the same root. A run that is live stays on the Factory Version it started on, so two live runs can be on different majors at once. The `version` line on each run says which major that run speaks.
