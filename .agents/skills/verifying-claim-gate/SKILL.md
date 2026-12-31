---
name: verifying-claim-gate
description: Model-check the Claim, the Claim Gate and the Hand-back (TLA+). Use when a change touches claimGate(), Claim.take(), Claim.drop(), Claim.handBack() or clearClaim() in src/claim.ts, newestPr() or gh() in src/github.ts, the claim's order or the --events decision in work(), src/work.ts, the Frontend's Hand-back in docs/frontend-protocol.md, or the blocked-agent `gh issue edit` in prompts/work-issue.md.
---

# Verifying the Claim Gate and Hand-back

`ClaimGate.tla` models what several runs of `npm run work` do to ONE issue, one GitHub API call per step, and TLC tries every order of those steps. Tests can't: the bugs live between two `gh` calls of different processes. The design it models is [ADR 0003](../../../docs/adr/0003-the-claim-is-a-ref-and-every-hand-back-is-inside-it.md).

Sync commit: `7f25992` (the model was last compared with the covered code at this commit)

## The rules

| Rule            | Promise                                                                                                                                                                                                    | Harm when it breaks                                                        |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `NoDoubleClaim` | No two runs hold a claim on the issue at once. A run holds it from emitting `claim` `claimed:true` until its Hand-back starts or its agent marks itself blocked; a run that opened a PR holds it for good. | Two agents work one issue: two pushes to `agent/issue-<n>`, duplicate PRs. |
| `NoStuckClaim`  | Once every run has ended and no PR is open, the issue has no assignee and no `agent:working`.                                                                                                              | Nobody works the issue and the Claim Gate refuses it forever.              |
| `BackInAQueue`  | ...and it is labeled `ready-for-agent` or `ready-for-human`.                                                                                                                                               | The issue drops out of every queue.                                        |
| `NoStaleClaim`  | Once every run has ended, no Claim is left: the ref `refs/claims/issue-<n>` is gone.                                                                                                                       | Every later run is refused until someone runs `--clear-claim`.             |

## Run it

```sh
.agents/skills/verifying-claim-gate/check.sh
```

About 2 minutes: one TLC run per rule per scenario. Name scenarios as arguments to run only those. Needs Java 11+; the first run downloads TLC 1.7.4 (checksum-pinned) to `~/.cache/sandcastle-factory/`. Each line is one scenario: a `.cfg` beside the script, whose constants the CONSTANTS comments at the top of `ClaimGate.tla` explain. The `.cfg`'s first line, its expect line, lists the rules that break in it today and why: `\* expect: holds` or `\* expect: <rules> | <why>`.

- `ok`: every rule holds. `known`: exactly the rules in the expect line break, as recorded under Findings. Exit 0.
- `BROKEN`: a rule broke that the expect line says holds. The script prints the steps. Exit 1.
- `GONE`: a rule in the expect line holds now. Right after a fix: go to "When the change is intended". Otherwise the model lost a step: treat as `BROKEN`. Exit 1.
- `ERROR`: TLC failed for another reason (a parse error, a deadlock); read the log it names. Exit 1.
- `DRIFT`: the covered code changed since the sync commit. Go to "When the covered code changed" before trusting any line. Exit 3 when every scenario is as expected.

Exit 2: the script can't run (a `.cfg` without its expect line, an unknown scenario name, no java, a wrong jar). Exit 4: the sync commit doesn't parse or is not in this clone (`git fetch --unshallow`); nothing ran. TLC shows only the shortest path to each broken rule, in the `<scenario>-<rule>.out` files of the TLC output folder printed last. A rule can break by more than one path, and a new path to a `known` rule stays `known`.

## What each part of the model covers

| Model                                                                            | Code                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GatePasses`, `Gate`                                                             | `claimGate()` jq in `src/claim.ts`, which also refuses `ready-for-human`; run by the `gh issue view` that opens `Claim.take()`                                                                                                                                                                                |
| `Take`, `ref`                                                                    | `Claim.take()`: `gh api -X POST repos/<repo>/git/refs` for the ref `claimRef()` names (`src/state.ts`). A `422 Reference already exists` refuses; another failure refuses and the ref may exist (`RefCanFail`)                                                                                                |
| `Gate2`                                                                          | the second Claim Gate read in `Claim.take()`, after the ref create; a refusal or a failed read drops the Claim and refuses with no Hand-back                                                                                                                                                                  |
| `ClaimEdit`, `ClaimDone`                                                         | the claim edit's `gh issue edit` in `Claim.take()` and its `catch`: a throw sets `partial`, a failure past the claim                                                                                                                                                                                          |
| `Drop`, `out`                                                                    | `Claim.drop()`: `gh api -X DELETE` of the ref, the last `gh` call of every outcome the factory finishes itself (`work()`, `src/work.ts`). A failure only warns (`RefCanFail`)                                                                                                                                 |
| `Fails`, `HandBackReadsLabels`, `HandBackLeaves`, `HandBackEdit`, `HandBackDone` | `Claim.handBack()`: `newestPr()` (`src/github.ts`), the labels read, leave the issue alone if its PR is open or it is labeled `ready-for-human`, else undo the claim                                                                                                                                          |
| `HandBackReadFails`, `"hand-back failed"`                                        | `Claim.handBack()`'s `catch`                                                                                                                                                                                                                                                                                  |
| `Fails` for `EventsRuns`, `FrontendEdit`, `FrontendDone`                         | under `--events`, a run that failed past the claim exits with the Claim held (`failedAfterClaim()` and the drop in `work()`). The Frontend's Hand-back to either queue label, ending with `--clear-claim`, `docs/frontend-protocol.md`                                                                        |
| `AgentOpensPr`, `AgentBlocks`, `BlockEdit`, `BlockDone`                          | the agent's PR, and the blocked agent's `gh issue edit`, "If you are blocked" in `prompts/work-issue.md`                                                                                                                                                                                                      |
| `Dies`, `RecoveryReads`, `NothingToFix`, `RecoveryDone`                          | a run killed while it holds the Claim, then one Hand-back: the Frontend's after a stream with `held` that ends without `result` (`docs/frontend-protocol.md`), or a dev's label reset                                                                                                                         |
| `Clears`                                                                         | `clearClaim()`, `src/claim.ts`, for `--clear-claim`: deletes the ref and edits nothing                                                                                                                                                                                                                        |
| `EditReads`, `CallLands`, `CallFails`, `Apply`                                   | gh 2.108.0 `issue edit`, `pkg/cmd/pr/shared/editable_http.go` `UpdateIssue` in cli/cli: one read, then `addLabelsToLabelable`, `removeLabelsFromLabelable` and `replaceActorsForAssignable` as concurrent calls; the assignee list sent is the one READ, plus or minus `@me` (`editable.go` `AssigneeLogins`) |

Each action is one API call, or a local decision between two calls.

## When the covered code changed

1. `git diff <sync commit> -- <the files in COVERED in check.sh>`.
2. For each hunk, find its row above and make the model say what the code now says: a changed condition changes its operator; a new `gh` call is a new action (a read and a later decision are two steps); a new failure path is a new `pc` value.
3. Run `check.sh`. A hunk outside every row (the image build, the sandbox) needs no model change.
4. Only when every row matches the code at HEAD, set `Sync commit` above to the newest commit on `main` whose covered code is HEAD's (`git diff --quiet <commit> HEAD -- <covered files>`). A branch commit goes missing after a squash or rebase merge, and the script then exits 4. A branch that changes covered code exits 3 until it is merged and the sync commit set.

## Real bug or modeling error

Replay the printed steps against the code, one step per `gh` call, using the table above. If every step is something the code and gh can do, it is a bug: report it with the steps in the code's words and leave the rule alone. If a step can't happen (the model lets two calls interleave that one API call makes atomic, or a run does what the code never does), fix the model and say which step was wrong. A rule is weakened only when the user changes the promise.

## When the change is intended

A fix for a finding: change the model as above and run `check.sh`. For each `GONE` rule, take it out of the expect line of that scenario's `.cfg` (`holds` when none is left). For each `BROKEN` rule, replay its steps as in "Real bug or modeling error": add it to the expect line only if it is a finding or an accepted limit, and name which after the `|`. Delete a finding below once no expect line names it. A new scenario is a new `.cfg` with its expect line; `check.sh` runs every `.cfg` beside it.

## Findings

**`NoDoubleClaim` holds in every scenario**, with any `gh` call failing and any run killed while it holds the Claim. Every scenario with no `gh` failure holds all four rules when `--clear-claim` comes last: three overlapping runs, a killed run, and a Frontend's Hand-back to either queue label (`-requeue` is `ready-for-agent`).

**Why the Claim Gate refuses `ready-for-human`.** Without it, `dead-run-one-login` and `claim-gh-fails` break `NoStuckClaim`. The path in `dead-run-one-login`:

1. Run A's claim edit assigns the issue. A is killed before its `remove ready-for-agent` lands.
2. A's Hand-back, to `ready-for-human`, then `--clear-claim`. The issue has both queue labels and no assignee.
3. Run B passes the Claim Gate, claims and fails. B's Hand-back sees `ready-for-human` and leaves the issue alone: assigned, with `agent:working`.

**Why the Claim Gate is read again after the ref create.** Without the second read, `frontend-and-direct` breaks `NoStuckClaim`:

1. Runs A (under `--events`) and B pass the first read together. A takes the Claim.
2. A claims and fails. Its Frontend hands back to `ready-for-human`, then `--clear-claim`.
3. B takes the Claim and claims an issue with no `ready-for-agent`. B fails, and its Hand-back leaves the issue alone for its `ready-for-human`.

**Why the Frontend's Hand-back is inside the Claim.** If the factory dropped the Claim when an `--events` run failed, the next run could take it while the Frontend's edit is still in flight. The two edits interleave, and gh writes back an assignee list it read before the other's calls landed. `dead-run-own-logins` then breaks `NoStuckClaim`. With the Frontend's Hand-back to `ready-for-agent` and one failed call of a claim edit, `claim-gh-fails-requeue` breaks `NoDoubleClaim` too.

**`--clear-claim` comes last (`dead-run-clear-first`, `NoStuckClaim`).** It is the record of why, and its expect line stays:

1. Run A takes the Claim and is killed. `--clear-claim` runs before A's Hand-back.
2. Run B takes the Claim and starts its claim edit.
3. A's Hand-back lands between B's calls: it unassigns B and adds `ready-for-human`. B's `add agent:working` lands after it.
4. B fails. Its Hand-back sees `ready-for-human` and leaves `agent:working` on.

**Accepted limit (`hand-back-gh-fails`, `NoStuckClaim` and `BackInAQueue`).** A Hand-back whose `gh` call fails leaves the issue claimed, and `Claim.handBack()` tells the dev to reset it by hand. The Claim is dropped all the same.

**Accepted limit (`ref-gh-fails`, `NoStaleClaim`).** A ref create that fails another way than a `422` refuses the run, and the ref may exist. The run can't delete it: the ref carries no owner, so the delete could take another run's Claim. A failed `Claim.drop()` leaves the Claim too. The run's reason, or its warning, names `--clear-claim`, which frees it.

`all-gh-fails` lets every `gh` call above fail and breaks only the rules of those two limits.

## Scope

Verified: the four rules, for one issue, up to 3 runs back-to-back, starting during another's claim or Hand-back, or overlapping at any time, every interleaving of their API calls. The scenarios add, each as its constants say: the second gate read and any call of the claim edit failing, the ref create or delete failing, the Hand-back's calls failing, a run killed at any step while it holds the Claim, and the Frontend's Hand-back to either queue label.

"Fixed by `--clear-claim` plus one Hand-back" for the limits is not a TLC result. It follows from the model: once every run has ended no call is in flight, so a Hand-back with nothing beside it sets all three fields, and `--clear-claim` frees the ref.

Assumed:

- GitHub creates a ref atomically: a second create of one ref gets a `422`. ADR 0003's probe supports it; no GitHub document promises it.
- `replaceActorsForAssignable` replaces the whole assignee list. gh sends the full list (seen with `GH_DEBUG=api`, #83); GitHub dropping an assignee added in between is inferred.
- An agent needs longer to open a PR or to mark itself blocked than another run spends in its claim or Hand-back (`AgentOutlastsGhCalls`; each gh call is cut off at `LIMITS.gh`, 60 s). Failing at once is allowed.
- `--clear-claim` runs only for a run that is dead. It trusts its caller.
- A Frontend hands back a dead run only if that run took the Claim: the `held` line, emitted once the ref create returned. `Dies` needs `ref = r` for that reason. A run that dies between the create and `held` leaves the Claim with no Hand-back, as a failed drop does.
- The Target Repo's sandbox has a `gh` whose `issue edit` works like 2.108.0. Seen on live GitHub (#104, gh 2.108.0): removing a label the issue lacks succeeds.

Left out: humans editing the issue mid-run; a run failing after its PR opened; the blocked agent's own `gh issue edit` failing; the first Claim Gate read failing (it refuses, changing nothing); a Frontend that dies mid-Hand-back or skips `--clear-claim` (ADR 0003's lasting cost: the Claim stays); more than one issue.

## Seen failing

Each break below is one change to a copy of `ClaimGate.tla`, run with `check.sh` on the scenarios named:

- `GatePasses` without `"ready-for-human" \notin labels`: `dead-run-one-login` and `claim-gh-fails` break `NoStuckClaim`.
- `Gate2` that always passes: `frontend-and-direct` breaks `NoStuckClaim`. `concurrent-one-login` and `start-during-hand-back` still hold.
- The Frontend's Hand-back outside the Claim (`Fails` frees the ref for `EventsRuns`, and `FrontendDone` ends with no drop): `dead-run-own-logins` breaks `NoStuckClaim`, and `claim-gh-fails-requeue` breaks `NoDoubleClaim` and `NoStuckClaim`. `frontend-and-direct` and `frontend-hand-back-requeue` still hold.
- `Take` that succeeds when the ref is held: `concurrent-one-login` breaks `NoDoubleClaim` and `NoStuckClaim`.
- `HandBackEdit` without `add ready-for-agent`: `back-to-back-one-login` breaks `BackInAQueue`.
- `HandBackLeaves(r) == TRUE`: `back-to-back-one-login` breaks `NoStuckClaim` and `BackInAQueue`.
- `Drop` that never deletes the ref: `back-to-back-one-login` breaks `NoStaleClaim`.
