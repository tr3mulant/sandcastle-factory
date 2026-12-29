---
name: verifying-claim-gate
description: Model-check the Claim Gate, the claim and the Hand-back (TLA+). Use when a change touches the claim block, claimLanded() or handBack() in src/work.ts, claimGate in src/run-plan.ts, or the blocked-agent `gh issue edit` in prompts/work-issue.md, and when working issue #83 or #99.
---

# Verifying the Claim Gate and Hand-back

`ClaimGate.tla` models what several runs of `npm run work` do to ONE issue, one GitHub API call per step, and TLC tries every order of those steps. Tests can't: the bugs live between two `gh` calls of different processes.

Sync commit: `c599d09` (the model was last compared with the covered code at this commit)

## The rules

| Rule            | Promise                                                                                                                                                                                                    | Harm when it breaks                                                        |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `NoDoubleClaim` | No two runs hold a claim on the issue at once. A run holds it from emitting `claim` `claimed:true` until its Hand-back starts or its agent marks itself blocked; a run that opened a PR holds it for good. | Two agents work one issue: two pushes to `agent/issue-<n>`, duplicate PRs. |
| `NoStuckClaim`  | Once every run has ended and no PR is open, the issue has no assignee and no `agent:working`.                                                                                                              | Nobody works the issue and the Claim Gate refuses it forever.              |
| `BackInAQueue`  | ...and it is labeled `ready-for-agent` or `ready-for-human`.                                                                                                                                               | The issue drops out of every queue.                                        |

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

| Model                                                                      | Code                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GatePasses`, `Gate`                                                       | `claimGate` jq in `planRun()`, `src/run-plan.ts`; run by the `gh issue view` that opens the claim block of `work()`, `src/work.ts`                                                                                                                                                                            |
| `ClaimEdit`, `ClaimSucceeds`, `ClaimThrows`                                | the claim block's `gh issue edit` and its `catch`                                                                                                                                                                                                                                                             |
| `ClaimLanded`, `ReadBack`                                                  | `claimLanded()`; `partial` is `partialClaim`                                                                                                                                                                                                                                                                  |
| `ClaimComments`, `claims`                                                  | the claim block's `gh issue comment`; `claims` is what the `CLAIMS` jq keeps of the timeline: the claim comments in ID order, and where the issue last got `ready-for-agent`                                                                                                                                  |
| `Tiebreak`, `Live`, `WinsTie`, `Outdated`                                  | `readClaims()` with its one retry: `winner` is the lowest ID after the latest `labeled ready-for-agent`; a run whose own comment is before it is outdated                                                                                                                                                     |
| `LostUnassigns`, `LostDeletes`                                             | the cleanup of a run that lost or is outdated: `DELETE issues/<n>/assignees` naming its login (skipped when the winner has that login), and the delete of its claim comment                                                                                                                                   |
| `Verify`, `ClaimIntact`, `"repair read"`, `RepairDone`                     | `claimIntact()` and the second `claimEdit()` of a tie winner whose claim a Hand-back partly undid                                                                                                                                                                                                             |
| `"finish read"`, `FinishDone`                                              | the `--remove-label ready-for-agent` of a partial claim that won the tie                                                                                                                                                                                                                                      |
| `HandBackReadsPr`, `HandBackReadsLabels`, `HandBackUndoes`, `HandBackEdit` | `handBack()`: `newestPr()`, the labels read, its three branches (open PR, undo, "left as is")                                                                                                                                                                                                                 |
| `HandBackReadFails`, `"hand-back failed"`                                  | `handBack()`'s first `catch`                                                                                                                                                                                                                                                                                  |
| `BlockEdit`, `AgentBlocks`                                                 | the blocked agent's `gh issue edit`, "If you are blocked" in `prompts/work-issue.md`                                                                                                                                                                                                                          |
| `EditReads`, `CallLands`, `CallFails`, `Apply`                             | gh 2.108.0 `issue edit`, `pkg/cmd/pr/shared/editable_http.go` `UpdateIssue` in cli/cli: one read, then `addLabelsToLabelable`, `removeLabelsFromLabelable` and `replaceActorsForAssignable` as concurrent calls; the assignee list sent is the one READ, plus or minus `@me` (`editable.go` `AssigneeLogins`) |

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

`concurrent-*` keep `NoStuckClaim` and `BackInAQueue` in their expect lines while #99 is open.

## Findings

**#83's fix (the claim comment and its tiebreak) holds `NoDoubleClaim` in `concurrent-*`**, with the claim edit, the comment, the read-back and the cleanup all able to fail. Two things the model forced into the fix:

- A claim edit that failed partway goes through the tiebreak too. Before, it emitted `claimed:true` and handed back at once, and that Hand-back could strip the claim of a run whose edit landed whole.
- A partial claim that wins the tie removes `ready-for-agent` before its Hand-back. If the failed edit left the label on, the Hand-back's re-add made no label event, the dead run's claim comment kept the lowest ID, and every later run lost the tie to it. Deleting the comment instead breaks `NoDoubleClaim`: the other run is promoted while the Hand-back strips the claim.

**A Hand-back during another run's claim edit is closed on the claim's side (`start-during-claim-one-login` holds).** A claims, fails at once and hands back while B's claim edit is still in flight, so B's calls and A's interleave. Two things close it:

- B's claim comment is before A's `labeled ready-for-agent`: B is outdated. It removes its own assignee, deletes its comment and refuses.
- B's claim comment is after it: B wins the tie, reads the issue, and makes its claim edit again if the Hand-back undid part of it.

`start-during-claim-*` set `HandBackAtOnce`, which is NOT what gh does: the Hand-back edit lands as one call that reads nothing first. That sets #99 aside. Without it the same scenarios break by #99's paths (a Hand-back call still in flight after the next run's claim), as `concurrent-*` show.

**gh writes back the whole assignee list it read (`start-during-claim-own-logins`, `NoStuckClaim`; #99).** Under separate logins, B's claim edit reads the assignees while A is still assigned, A's Hand-back unassigns A, then B's `replaceActorsForAssignable` writes A back. The issue ends handed back but assigned to A, and the Claim Gate refuses it. The Hand-back's own `--remove-assignee` has the same read-then-write. The fix is the calls that name one login (`POST` and `DELETE issues/<n>/assignees`), as the loser's cleanup already uses.

**#99, Hand-back race (`start-during-hand-back` and `concurrent-*`, `NoStuckClaim` and `BackInAQueue`).** Needs no gh failure and no two runs past the gate together:

1. Run A claims, fails, and its Hand-back edit (`handBack()`'s undo branch) starts: three concurrent API calls.
2. The unassign and `add ready-for-agent` land; `remove agent:working` is still in flight.
3. Run B's Claim Gate sees `ready-for-agent` and no assignee: it passes. B's claim edit lands; its `add agent:working` is a no-op.
4. A's `remove agent:working` lands. B is assigned and working, with no `agent:working` label.
5. B fails. Its Hand-back finds no `agent:working` and `partialClaim` false: "left as is". The issue stays assigned with no `ready-for-agent`.

The window is the gap between gh's concurrent calls, so it needs one slow or retried call and a dispatcher that reruns at once. Not replayed against live GitHub; a fake `gh` that delays `removeLabelsFromLabelable` would settle it.

These steps are behaviors of `concurrent-*` too, so both rules stay in those expect lines.

**Accepted limit (`hand-back-gh-fails`, `NoStuckClaim` and `BackInAQueue`).** When a Hand-back `gh` call fails, the issue stays claimed and `handBack()` prints "Reset it by hand".

**Accepted limit (`tiebreak-gh-fails`, `NoStuckClaim` and `BackInAQueue`).** When the claim comment or its read-back fails, the run refuses with no Hand-back and the issue stays claimed with nothing running (#83's Decision, step 5: a Hand-back there could strip a live winner's claim). The same holds when the read-back doesn't show the run's own comment. `TiebreakCanFail` is TRUE only there and in `concurrent-*`, so the other scenarios still show the rules hold when only the claim edit fails.

Two cleanup calls that only warn when they fail are inside this limit too (#107):

- A partial claim that wins the tie can't take `ready-for-agent` off. The Hand-back's re-add makes no label event, so the run's dead claim comment wins every later tie. The run's reason says so and tells the dev to delete that comment before a rerun.
- A loser under another login can't unassign itself. If the winner then hands back, the loser's login stays assigned and the Claim Gate refuses the issue. The warning names the login.

**The model can't see the timeline's order within one second (#106).** `claims` is in exact order. On live GitHub a claim comment is listed before a `labeled` event of the same second, even when the label landed first, so `readClaims()` can take a live claim for an outdated one: the run unassigns itself and refuses. No scenario covers it. A fix needs a step where a claim comment lands before a same-second label.

Seen on live GitHub (#104, gh 2.108.0): adding a label the issue already has makes no `labeled` event; removing a label the issue lacks succeeds; `DELETE issues/<n>/assignees` removes one login and succeeds when it isn't assigned. Seen on #105: a label then a comment in one second are listed comment first (2 of 2 pairs); in different seconds, in true order.

## Scope

Verified: the rules above, for one issue, up to 3 back-to-back runs, 3 runs overlapping in their claims (one login) and 2 overlapping at any time, every interleaving of their API calls, with any subset of the claim edit's calls failing, and in `concurrent-*` and `tiebreak-gh-fails` the claim comment, its read-back and the loser's cleanup failing too.

Assumed:

- `replaceActorsForAssignable` replaces the whole assignee list. gh sends the full list (seen with `GH_DEBUG=api`, #83); GitHub dropping an assignee added in between is inferred. Two concurrent `gh issue edit --add-assignee @me` under different tokens on a throwaway issue would settle it.
- The timeline shows a comment and a label event as soon as the call that made them returns. Seen on live GitHub for comments, 5 of 5 on a throwaway issue (#104); a lag the one retry doesn't cover refuses the claim, the `tiebreak-gh-fails` limit.
- An agent needs longer to open a PR or to mark itself blocked than another run spends in its claim or Hand-back (`AgentOutlastsGhCalls`; each gh call is cut off at `LIMITS.gh`, 60 s). Failing at once is allowed.
- The Target Repo's sandbox has a `gh` whose `issue edit` works like 2.108.0.

Left out: `--events` mode, where the Frontend does the Hand-back; a run killed before its Hand-back; humans editing the issue mid-run; a run failing after its PR opened; the blocked agent's own `gh issue edit` failing; the Claim Gate's own `gh` calls failing (they refuse, changing nothing); more than one issue.

## Seen failing

Each rule was seen to fail in `back-to-back-one-login` on a broken model: `HandBackUndoes` without `partial[r]` breaks `NoStuckClaim`; `GatePasses == TRUE` breaks `NoDoubleClaim` (dropping only the assignee check, or only `remove ready-for-agent` from `ClaimEdit`, still holds back-to-back: the two guard each other); `HandBackEdit` without `add ready-for-agent` breaks `BackInAQueue`. In `concurrent-one-login`, `WinsTie(r) == InClaims(r)` (any claim comment wins) breaks `NoDoubleClaim`. In `start-during-claim-one-login`, `ClaimIntact(r) == TRUE` (the winner never checks its claim) breaks `NoStuckClaim` and `BackInAQueue`.
