# The atomic Claim in the Claim Gate model

A prototype for #136. It answers whether the atomic Claim decided in #99 holds in the model. It is not for merging: the model in `.agents/skills/verifying-claim-gate/` changes only with the implementation.

`ClaimGate.tla` here is a rewrite of that model to the design, not to the code. Nothing in `src/` does this yet.

```sh
docs/research/atomic-claim-model/check.sh
```

About 3 minutes. `check.sh` and the expect lines work as in `.agents/skills/verifying-claim-gate/SKILL.md`, without the sync-commit check.

## What is modeled

- **The Claim** is one variable, `ref`: a run, or `"free"`. Taking it is one step that succeeds only when it is free.
- **A claim:** gate read, take the Claim, gate read again, then the claim edit as gh makes it (one read, then one API call per change, in any order).
- **Every outcome drops the Claim as its last step:** PR opened, blocked, handed back, refused after taking it.
- **The Hand-back** leaves the issue alone if its PR is open or it is labeled `ready-for-human`. Otherwise it undoes the claim, as three calls in any order.
- **A Frontend's Hand-back** (`EventsRuns`): after the factory dropped the Claim, an edit that unassigns, removes `agent:working` and adds `ready-for-human`.
- **A dead run** (`CanDie`): killed at any step while it holds the Claim. One Hand-back follows, a Frontend's or a dev's reset to `ready-for-agent`, then `--clear-claim`.
- **Out:** the claim comment, the tiebreak, the loser's cleanup, `ClaimLanded`, `ClaimIntact` and `partial`.

A fourth rule is new, `NoStaleClaim`: once every run has ended, no Claim is left.

## Scenarios

Each scenario runs as #99 decided it (`Amend = {}`) and again as `-amended`, with the two changes under Findings. Every edit is non-atomic. Runs are three, except `hand-back-gh-fails` (one) and `dead-run-clear-first` (two).

| Scenario                 | What it allows                                                  | As decided                       | Amended                          |
| ------------------------ | --------------------------------------------------------------- | -------------------------------- | -------------------------------- |
| `back-to-back-*`         | Runs that never overlap. The claim edit can fail.               | holds                            | holds                            |
| `concurrent-*`           | Runs that overlap at any time. The claim edit can fail.         | holds                            | holds                            |
| `start-during-claim-*`   | A run starts during another's claim. The claim edit can fail.   | holds                            | holds                            |
| `start-during-hand-back` | A run starts during another's Hand-back.                        | holds                            | holds                            |
| `frontend-hand-back`     | Every run under `--events`, overlapping at any time.            | holds                            | holds                            |
| `frontend-and-direct`    | One run under `--events`, two direct.                           | holds                            | holds                            |
| `dead-run-one-login`     | Runs can die.                                                   | `NoStuckClaim` breaks            | holds                            |
| `dead-run-own-logins`    | Runs can die, one of them under `--events`.                     | `NoStuckClaim` breaks            | holds                            |
| `dead-run-clear-first`   | Runs can die, and `--clear-claim` may run before the Hand-back. | `NoStuckClaim` breaks            | `NoStuckClaim` breaks            |
| `claim-gh-fails`         | One run under `--events`, two direct. The claim edit can fail.  | `NoStuckClaim` breaks            | holds                            |
| `hand-back-gh-fails`     | The Hand-back's calls can fail.                                 | the accepted limit, as on `main` | the accepted limit, as on `main` |
| `ref-gh-fails`           | Creating or deleting the ref can fail.                          | `NoStaleClaim` breaks            | `NoStaleClaim` breaks            |
| `all-gh-fails`           | Every `gh` call above can fail.                                 | both limits                      | both limits                      |

`NoDoubleClaim` holds in every scenario, with any failure and any death.

## Findings

**1. An issue can carry `ready-for-agent` and `ready-for-human` at once, and then a failed run leaves it claimed.** The shortest path, `dead-run-one-login`:

1. Run A's claim edit assigns the issue. A dies before `remove ready-for-agent`.
2. A Frontend hands back: unassign, remove `agent:working`, add `ready-for-human`. Then `--clear-claim`. The issue has both labels.
3. Run B passes the Claim Gate, which reads only `ready-for-agent` and the assignees. B claims and fails.
4. B's Hand-back sees `ready-for-human` and leaves the issue alone. It stays assigned with `agent:working`.

`claim-gh-fails` reaches the same state with no death: one failed call of a claim edit under `--events`.

**2. A Hand-back outside the Claim can land on a later run's claim.** Under `--events` the factory drops the Claim, then the Frontend edits. A call of that edit still in flight lands after the next run claimed: its `add ready-for-human` makes that run's Hand-back leave the issue alone, and under separate logins its unassign writes back an assignee list it read earlier.

**3. `--clear-claim` must be the last step.** If it runs before the dead run's Hand-back, another run claims in between and the Hand-back strips that claim (`dead-run-clear-first`). #99 already says last. #136 asked for both orders.

**Two changes to the design close 1 and 2** (`-amended`):

- **The Claim Gate also refuses an issue labeled `ready-for-human`.**
- **Under `--events` a run that failed past the claim keeps the Claim, and the Frontend's Hand-back ends with `--clear-claim`.** Every Hand-back is then inside the Claim. This is what a Frontend already does after a dead run.

Removing `ready-for-human` in the claim edit, in place of the gate change, holds in `dead-run-*` and breaks in `claim-gh-fails-amended-claim`: that removal is one more call that can fail. Naming the login in every unassign was tried and is not needed once the Hand-back is inside the Claim.

**4. Automatic retries hold, when the Hand-back is inside the Claim.** With the two changes, a Frontend's Hand-back may return the issue to `ready-for-agent`, as a direct run's does (`-requeue`: `frontend-hand-back`, `frontend-and-direct`, `dead-run-own-logins` and `claim-gh-fails` all hold). Outside the Claim the same Hand-back breaks `NoStuckClaim`, and with one failed call of a claim edit `NoDoubleClaim` (`-requeue-outside`). So #99's rule "a Frontend's Hand-back must never add `ready-for-agent`" is needed only while that Hand-back is outside the Claim.

**Limits that stay, each fixed by `--clear-claim` or one Hand-back:**

- A Hand-back whose `gh` call fails leaves the issue claimed, as on `main`. The Claim is still dropped.
- A ref create that fails another way than a 422 refuses the run, and the ref may exist. The run can't delete it: the ref carries no owner, so the delete could take another run's Claim. A failed delete leaves the Claim too.

## Not covered

- TLC prints the shortest path to a broken rule. A second path to a rule already in an expect line stays hidden.
- "Fixed by `--clear-claim` plus one Hand-back" is not a TLC result. It follows from the model: once every run has ended no call is in flight, so a Hand-back with nothing beside it sets all three label fields, and `--clear-claim` frees the ref.
- Humans, more than one issue, and a `--clear-claim` for a run that is still alive.
- Whether GitHub's ref create is atomic. The model assumes it, on #99's evidence.

## Seen failing

With a `Take` that succeeds when the ref is held, `concurrent-one-login` breaks `NoDoubleClaim` and `NoStuckClaim`.
