# Frontend Protocol v1

How a [Frontend](../GLOSSARY.md) (a program that runs the factory for a dev, such as [tidepool](https://github.com/tr3mulant/tidepool)) drives the factory. [`frontend-protocol.schema.json`](frontend-protocol.schema.json) is the reference for every stdout line. Why there's no version flag and only the latest major is served: [ADR 0001](adr/0001-frontend-protocol-version-declared-latest-only.md).

## Entry point

```
npm run work -- <owner>/<repo> <issue-number> [--fresh] [--events] [--signature <text>]
```

- `--events`: stdout carries the protocol (below). Without it, the run prints console lines for a dev and nothing here applies.
- `--fresh`: rebuild the image from scratch.
- `--signature <text>`: the [Signature](../GLOSSARY.md) the agent starts its comments and PR bodies with, used verbatim (multi-line included). Without it, the run uses the Sandcastle Captain Signature. An empty or whitespace-only value fails the run with a usage error before the Claim Gate.

## Environment

- `CLAUDE_CODE_OAUTH_TOKEN`
- `GH_TOKEN_<OWNER>__<REPO>` (owner and repo joined with `__`, uppercased, any other character turned into `_`) or `GH_TOKEN`. The per-repo token wins.

Each comes from the factory's `.env` or the Frontend's environment.

## Output

Stdout is only JSON lines, one event per line: `{"type": …, "ts": <ISO 8601 UTC>, …payload}`.

- The first line is always `{"type":"version","ts":…,"protocol":1}`, before any work.
- The last line is always `result`, with `outcome` one of:
  - `pr_opened`: an open PR from `agent/issue-<n>` (`pr` is its URL);
  - `blocked`: the agent labelled the issue `ready-for-human`;
  - `failed`: with a `reason`. Past the claim it adds `resets` and `resetsAt` (Claude's usage-limit reset) and `kept` (the unpushed commits and uncommitted changes left behind) when there are any.

Between them come `message`, `build`, `claim`, `install`, `text` and `toolCall` events. The schema lists each one's fields.

Stderr is free-form (git, warnings, Sandcastle's own lines) and not part of the protocol.

## Exit codes

| Code | When                                            |
| ---- | ----------------------------------------------- |
| 0    | `pr_opened` or `blocked`                        |
| 75   | `failed` on Claude's usage limit (`resets` set) |
| 1    | any other `failed`                              |

## Responsibilities

The factory claims the issue through the Claim Gate. Under `--events` it never does the Hand-back: when a run fails past the claim, the Frontend does.

## Compatibility rules

- Additive changes keep the major: a new event type, or a new optional field.
- A Frontend must ignore event types and fields it doesn't recognise.
- A breaking change bumps the major: a new `result.outcome` value, a new exit code, or renaming, removing or changing the meaning of anything.
- A Frontend must reject a `protocol` major it doesn't support. The factory's self-update can move it to a new major between two runs.
