---
name: verifying-claim-gate
description: Model-check the Claim Gate, the claim and the Hand-back (TLA+). Use when a change touches the claim block, claimLanded() or handBack() in src/work.ts, claimGate in src/run-plan.ts, or the blocked-agent `gh issue edit` in prompts/work-issue.md, and when working issue #83 or #99.
---

# Verifying the Claim Gate and Hand-back

`ClaimGate.tla` models what several runs of `npm run work` do to ONE issue, one GitHub API call per step, and TLC tries every order of those steps. Tests can't: the bugs live between two `gh` calls of different processes.

Sync commit: `c599d09` (the model was last compared with the covered code at this commit)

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

About 20 s: one TLC run per rule per scenario, about 1 s each. Name scenarios as arguments to run only those. Needs Java 11+; the first run downloads TLC 1.7.4 (checksum-pinned) to `~/.cache/sandcastle-factory/`. Each line is one scenario: a `.cfg` beside the script, whose constants the CONSTANTS comments at the top of `ClaimGate.tla` explain. The `.cfg`'s first line, its expect line, lists the rules that break in it today and why: `\* expect: holds` or `\* expect: <rules> | <why>`.

- `ok`: every rule holds. `known`: exactly the rules in the expect line break, as recorded under Findings. Exit 0.
- `BROKEN`: a rule broke that the expect line says holds. The script prints the steps. Exit 1.
- `GONE`: a rule in the expect line holds now. Right after a fix: go to "When the change is intended". Otherwise the model lost a step: treat as `BROKEN`. Exit 1.
- `ERROR`: TLC failed for another reason (a parse error, a deadlock); read the log it names. Exit 1.
- `DRIFT`: the covered code changed since the sync commit. Go to "When the covered code changed" before trusting any line. Exit 3 when every scenario is as expected.

Exit 2: the script can't run (a `.cfg` without its expect line, an unknown scenario name, no java, a wrong jar). Exit 4: the sync commit doesn't parse or is not in this clone (`git fetch --unshallow`); nothing ran. TLC shows only the shortest path to each broken rule, in the `<scenario>-<rule>.out` files of the TLC output folder printed last. A rule can break by more than one path, and a new path to a `known` rule stays `known`.

## What each part of the model covers

| Model | Code |
| --- | --- |
| `GatePasses`, `Gate` | `claimGate` jq in `planRun()`, `src/run-plan.ts`; run by the `gh issue view` that opens the claim block of `work()`, `src/work.ts` |
| `ClaimEdit`, `ClaimSucceeds`, `ClaimThrows` | the claim block's `gh issue edit` and its `catch` |
| `ClaimLanded`, `ReadBack` | `claimLanded()`; `partial` is `partialClaim` |
| `HandBackReadsPr`, `HandBackReadsLabels`, `HandBackUndoes`, `HandBackEdit` | `handBack()`: `newestPr()`, the labels read, its three branches (open PR, undo, "left as is") |
| `HandBackReadFails`, `"hand-back failed"` | `handBack()`'s first `catch` |
| `BlockEdit`, `AgentBlocks` | the blocked agent's `gh issue edit`, "If you are blocked" in `prompts/work-issue.md` |
| `EditReads`, `CallLands`, `CallFails`, `Apply` | gh 2.108.0 `issue edit`, `pkg/cmd/pr/shared/editable_http.go` `UpdateIssue` in cli/cli: one read, then `addLabelsToLabelable`, `removeLabelsFromLabelable` and `replaceActorsForAssignable` as concurrent calls; the assignee list sent is the one READ, plus or minus `@me` (`editable.go` `AssigneeLogins`) |

Each action is one API call, or a local decision between two calls.

## When the covered code changed

1. `git diff <sync commit> -- src/work.ts src/run-plan.ts prompts/work-issue.md`.
2. For each hunk, find its row above and make the model say what the code now says: a changed condition changes its operator; a new `gh` call is a new action (a read and a later decision are two steps); a new failure path is a new `pc` value.
3. Run `check.sh`. A hunk outside every row (the image build, the sandbox) needs no model change.
4. Only when every row matches the code at HEAD, set `Sync commit` above to the newest commit on `main` whose covered code is HEAD's (`git diff --quiet <commit> HEAD -- <covered files>`). A branch commit goes missing after a squash or rebase merge, and the script then exits 4. A branch that changes covered code exits 3 until it is merged and the sync commit set.

## Real bug or modeling error

Replay the printed steps against the code, one step per `gh` call, using the table above. If every step is something the code and gh can do, it is a bug: report it with the steps in the code's words and leave the rule alone. If a step can't happen (the model lets two calls interleave that one API call makes atomic, or a run does what the code never does), fix the model and say which step was wrong. A rule is weakened only when the user changes the promise.

## When the change is intended

A fix for a finding: change the model as above and run `check.sh`. For each `GONE` rule, take it out of the expect line of that scenario's `.cfg` (`holds` when none is left). For each `BROKEN` rule, replay its steps as in "Real bug or modeling error": add it to the expect line only if it is a finding or an accepted limit, and name which after the `|`. Delete a finding below once no expect line names it. A new scenario is a new `.cfg` with its expect line; `check.sh` runs every `.cfg` beside it.

#83's fix must make `concurrent-*` hold `NoDoubleClaim`; their `NoStuckClaim` and `BackInAQueue` stay in their expect lines while #99 is open. #83's Decision, step 5, refuses with no Hand-back when the claim comments' read-back fails, and accepts the claim left stuck. Model that read-back as a call that fails where `ClaimCanFail` is TRUE: the stuck claim it leaves is an accepted limit, like `hand-back-gh-fails`.

## Findings at the sync commit

**#83, double claim (`concurrent-*`, `NoDoubleClaim`).** Run A passes the Claim Gate; run B passes it before A's claim edit lands; both edits succeed (same login: adding what is there is a no-op; own logins: B's `replaceActorsForAssignable` sends only B, the assignees it read were empty); both emit `claimed:true`. Nothing reads the issue back after a claim edit that succeeds.

A second path starts the same way (`concurrent-one-login`, `BackInAQueue`): A fails at once and hands back while B's claim edit is still in flight. B's `remove ready-for-agent` lands after A's `add ready-for-agent`, and A's unassign after B's assign. B fails and takes "left as is". The issue ends with no label and no assignee. Whether #83's fix closes it is not model-checked; the steps are in a comment on PR #102.

**#99, Hand-back race (`start-during-hand-back` and `concurrent-*`, `NoStuckClaim` and `BackInAQueue`).** Needs no gh failure and no two runs past the gate together:
1. Run A claims, fails, and its Hand-back edit (`handBack()`'s undo branch) starts: three concurrent API calls.
2. The unassign and `add ready-for-agent` land; `remove agent:working` is still in flight.
3. Run B's Claim Gate sees `ready-for-agent` and no assignee: it passes. B's claim edit lands; its `add agent:working` is a no-op.
4. A's `remove agent:working` lands. B is assigned and working, with no `agent:working` label.
5. B fails. Its Hand-back finds no `agent:working` and `partialClaim` false: "left as is". The issue stays assigned with no `ready-for-agent`.

The window is the gap between gh's concurrent calls, so it needs one slow or retried call and a dispatcher that reruns at once. Not replayed against live GitHub; a fake `gh` that delays `removeLabelsFromLabelable` would settle it.

These steps are behaviors of `concurrent-*` too, so both rules stay in those expect lines after #83 is fixed. TLC's shortest paths there are not these steps: they start with both runs past the gate (#83).

**Accepted limit (`hand-back-gh-fails`, `NoStuckClaim` and `BackInAQueue`).** When a Hand-back `gh` call fails, the issue stays claimed and `handBack()` prints "Reset it by hand".

## Scope

Verified: the rules above, for one issue, up to 3 back-to-back runs and 2 overlapping runs, every interleaving of their API calls, with any subset of the claim edit's calls failing.

Assumed:
- `replaceActorsForAssignable` replaces the whole assignee list. gh sends the full list (seen with `GH_DEBUG=api`, #83); GitHub dropping an assignee added in between is inferred. Two concurrent `gh issue edit --add-assignee @me` under different tokens on a throwaway issue would settle it.
- An agent needs longer to open a PR or to mark itself blocked than another run spends in its claim or Hand-back (`AgentOutlastsGhCalls`; each gh call is cut off at `LIMITS.gh`, 60 s). Failing at once is allowed.
- The Target Repo's sandbox has a `gh` whose `issue edit` works like 2.108.0.

Left out: `--events` mode, where the Frontend does the Hand-back; a run killed before its Hand-back; humans editing the issue mid-run; a run failing after its PR opened; the blocked agent's own `gh issue edit` failing; the Claim Gate's own `gh` calls failing (they refuse, changing nothing); more than one issue.

## Seen failing

Each rule was seen to fail in `back-to-back-one-login` on a broken model: `HandBackUndoes` without `partial[r]` breaks `NoStuckClaim`; `GatePasses == TRUE` breaks `NoDoubleClaim` (dropping only the assignee check, or only `remove ready-for-agent` from `ClaimEdit`, still holds back-to-back: the two guard each other); `HandBackEdit` without `add ready-for-agent` breaks `BackInAQueue`.
