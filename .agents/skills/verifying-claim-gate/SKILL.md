---
name: verifying-claim-gate
description: Model-check the Claim Gate, the claim and the Hand-back (TLA+). Use when a change touches the claim block, claimLanded() or handBack() in src/work.ts, claimGate in src/run-plan.ts, or the blocked-agent `gh issue edit` in prompts/work-issue.md, and when working issue #83 or #99.
---

# Verifying the Claim Gate and Hand-back

`ClaimGate.tla` models what several runs of `npm run work` do to ONE issue, one GitHub API call per step, and TLC tries every order of those steps. Tests can't: the bugs live between two `gh` calls of different processes.

Sync commit: `28cad03` (the model was last compared with the covered code at this commit)

## The rules

| Rule | Promise | Harm when it breaks |
| --- | --- | --- |
| `NoDoubleClaim` | No two runs hold a claim on the issue at once. A run holds it from emitting `claim` `claimed:true` until its Hand-back starts or its agent marks itself blocked; a run that opened a PR holds it for good. | Two agents work one issue: two pushes to `agent/issue-<n>`, duplicate PRs. |
| `NoStuckClaim` | Once every run has ended and no PR is open, the issue has no assignee and no `agent:working`. | Nobody works the issue and the Claim Gate refuses it forever. |
| `BackInAQueue` | ...and it is labeled `ready-for-agent` or `ready-for-human`. | The issue drops out of every queue. |

## Run it

```sh
.agents/skills/verifying-claim-gate/check.sh
```

About 6 s. Needs Java 11+; the first run downloads TLC 1.7.4 (checksum-pinned) to `~/.cache/sandcastle-factory/`. Each line is one scenario (a `.cfg` beside the script):

- `ok`: every rule holds. `known`: the rule listed in `check.sh` `EXPECTED` breaks, as recorded under Findings. Both exit 0.
- `BROKEN`: a rule broke that held at the sync commit. The script prints the steps.
- `GONE`: a known finding no longer shows. Right after a fix: go to "When the change is intended". Otherwise the model lost a step: treat as `BROKEN`.
- `WARNING: covered code changed`: go to "When the covered code changed" before trusting any line.

Read every `BROKEN` result, and the chart of a passing scenario, with the `/statechart` skill on `ClaimGate.tla` and the scenario's `.cfg`: it gives the shortest path to each broken rule in plain words.

| Scenario | Runs | Start | gh failures |
| --- | --- | --- | --- |
| `back-to-back-one-login`, `-own-logins` | 3 | only when no other run is in flight | claim edit, `claimLanded()` read |
| `concurrent-one-login`, `-own-logins` | 2 | any time | claim edit, `claimLanded()` read |
| `start-during-hand-back` | 2 | any time the other run is in its Hand-back | none |
| `hand-back-gh-fails` | 1 | | all, the Hand-back's included |

## What each part of the model covers

Line numbers are at the sync commit.

| Model | Code |
| --- | --- |
| `GatePasses`, `Gate` | `claimGate` jq, `src/run-plan.ts:127`; called at `src/work.ts:316` |
| `ClaimEdit`, `ClaimSucceeds`, `ClaimThrows` | the claim `gh issue edit` and its `catch`, `src/work.ts:321-330` |
| `ClaimLanded`, `ReadBack` | `claimLanded()`, `src/work.ts:361-371`; `partial` is `partialClaim` |
| `HandBackReadsPr`, `HandBackReadsLabels`, `HandBackUndoes`, `HandBackEdit` | `handBack()`, `src/work.ts:151-192`: `newestPr()`, the labels read, the three branches at 164-172 |
| `HandBackReadFails`, `"hand-back failed"` | `handBack()`'s first `catch`, `src/work.ts:173-176` |
| `BlockEdit`, `AgentBlocks` | the blocked agent's `gh issue edit`, `prompts/work-issue.md:40` |
| `EditReads`, `CallLands`, `CallFails`, `Apply` | gh 2.108.0 `issue edit`, `pkg/cmd/pr/shared/editable_http.go` `UpdateIssue` in cli/cli: one read, then `addLabelsToLabelable`, `removeLabelsFromLabelable` and `replaceActorsForAssignable` as concurrent calls; the assignee list sent is the one READ, plus or minus `@me` (`editable.go` `AssigneeLogins`) |

Each action is one API call, or a local decision between two calls.

## When the covered code changed

1. `git diff <sync commit> -- src/work.ts src/run-plan.ts prompts/work-issue.md`.
2. For each hunk, find its row above and make the model say what the code now says: a changed condition changes its operator; a new `gh` call is a new action (a read and a later decision are two steps); a new failure path is a new `pc` value.
3. Run `check.sh`. A hunk outside every row (the image build, the sandbox) needs no model change.
4. Only when every row matches the code at HEAD, set `Sync commit` above to HEAD and update the line numbers.

## Real bug or modeling error

Replay the printed steps against the code, one step per `gh` call, using the table above. If every step is something the code and gh can do, it is a bug: report it with the steps in the code's words and leave the rule alone. If a step can't happen (the model lets two calls interleave that one API call makes atomic, or a run does what the code never does), fix the model and say which step was wrong. A rule is weakened only when the user changes the promise.

## When the change is intended

A fix for a finding: change the model as above, then in `check.sh` `EXPECTED` set that scenario to `holds` and delete the finding below. With #83 fixed, both `concurrent-*` scenarios must hold all three rules, not only `NoDoubleClaim`.

## Findings at the sync commit

**#83, double claim (`concurrent-*`, `NoDoubleClaim`).** Run A passes the Claim Gate; run B passes it before A's claim edit lands; both edits succeed (same login: adding what is there is a no-op; own logins: B's `replaceActorsForAssignable` sends only B, the assignees it read were empty); both emit `claimed:true`. Nothing reads the issue back after a claim edit that succeeds.

**#99, Hand-back race (`start-during-hand-back`, `NoStuckClaim` and `BackInAQueue`).** Needs no gh failure and no two runs past the gate together:
1. Run A claims, fails, and its Hand-back edit (`src/work.ts:168`) starts: three concurrent API calls.
2. The unassign and `add ready-for-agent` land; `remove agent:working` is still in flight.
3. Run B's Claim Gate sees `ready-for-agent` and no assignee: it passes. B's claim edit lands; its `add agent:working` is a no-op.
4. A's `remove agent:working` lands. B is assigned and working, with no `agent:working` label.
5. B fails. Its Hand-back finds no `agent:working` and `partialClaim` false: "left as is" (`src/work.ts:171`). The issue stays assigned with no `ready-for-agent`.

The window is the gap between gh's concurrent calls, so it needs one slow or retried call and a dispatcher that reruns at once. Not replayed against live GitHub; a fake `gh` that delays `removeLabelsFromLabelable` would settle it.

**Accepted limit (`hand-back-gh-fails`).** When a Hand-back `gh` call fails, the issue stays claimed and `handBack()` prints "Reset it by hand".

## Scope

Verified: the rules above, for one issue, up to 3 back-to-back runs and 2 overlapping runs, every interleaving of their API calls, with any subset of the claim edit's calls failing.

Assumed:
- `replaceActorsForAssignable` replaces the whole assignee list. gh sends the full list (seen with `GH_DEBUG=api`, #83); GitHub dropping an assignee added in between is inferred. Two concurrent `gh issue edit --add-assignee @me` under different tokens on a throwaway issue would settle it.
- An agent needs longer to open a PR or to mark itself blocked than another run spends in its claim or Hand-back (`AgentOutlastsGhCalls`; each gh call is cut off at `LIMITS.gh`, 60 s). Failing at once is allowed.
- The Target Repo's sandbox has a `gh` whose `issue edit` works like 2.108.0.

Left out: `--events` mode, where the Frontend does the Hand-back; a run killed before its Hand-back; humans editing the issue mid-run; a run failing after its PR opened; the Claim Gate's own `gh` calls failing (they refuse, changing nothing); more than one issue.

## Seen failing

Each rule was seen to fail in `back-to-back-one-login` on a broken model: `HandBackUndoes` without `partial[r]` breaks `NoStuckClaim`; `GatePasses == TRUE` breaks `NoDoubleClaim` (dropping only the assignee check, or only `remove ready-for-agent` from `ClaimEdit`, still holds back-to-back: the two guard each other); `HandBackEdit` without `add ready-for-agent` breaks `BackInAQueue`.
