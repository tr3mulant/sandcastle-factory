# The Claim is a ref, and every Hand-back is inside it

A run used to claim an issue by editing three fields: the assignee, `agent:working` and `ready-for-agent`. `gh issue edit` writes them as separate concurrent calls, and the code read them back to decide who had the issue. Each order of those writes between two runs was a state of its own to handle: #83 added a claim comment and a tiebreak, and #99, #106 and #107 are orders it still gets wrong. None of them lets two agents work one issue. Each can leave an issue claimed with nothing running. We decided to stop handling the orders one by one. A run now takes one thing that only one run can take, the Claim, before it edits anything, and only the run that holds it edits the issue.

## The Claim

- **The Claim is a git ref in the Target Repo**, `refs/claims/issue-<n>`, created at the default branch's head with `POST repos/<owner>/<repo>/git/refs`. GitHub answers a second create with `422 Reference already exists`, and that refuses the run.
- **The order of a claim:** read the Claim Gate, take the Claim, read the Claim Gate again, then edit the labels and the assignee. A second read that refuses, or a `gh` failure before any edit, drops the Claim and refuses the run with no Hand-back.
- **The labels and the assignee stay.** They show the Claim to a human, and they are the human's signals: `ready-for-agent` to approve, an assignee to take over.
- **The Claim Gate also refuses an issue labeled `ready-for-human`.** An issue can carry both queue labels after a claim edit that failed partway, and a run that claimed it would have its own Hand-back leave it alone.
- **The Claim lasts as long as the run.** The factory drops it as the last call of every outcome it finishes itself: PR opened, blocked, refused after taking it, and a direct run's Hand-back. After a PR the issue has no `ready-for-agent` and keeps its assignee, so the Claim Gate refuses it without the Claim.
- **The sandbox never touches the ref.** The blocked agent's `gh issue edit` stays as it is.

## The Hand-back

- **Every Hand-back is inside the Claim.** A direct run does its own and then drops the Claim. Under `--events` a run that failed past the claim exits with the Claim held, and the Frontend's Hand-back ends by clearing it.
- **A Frontend hands back a dead run only after `held`.** The factory emits `held` once the ref create has returned. After a factory that died or hung, the Frontend does the Hand-back and `--clear-claim` only if the stream had `held` with no refused `claim` after it. A run that died before `held` took no Claim, and a Hand-back for it could strip the claim and the Claim of another run that is live. A run that dies between the create and `held` leaves the Claim until someone runs `--clear-claim`.
- **Its rule:** leave the issue alone if its PR is open or it is labeled `ready-for-human`. Otherwise undo the claim. The branch that left an issue alone for lacking `agent:working` goes.
- **A Hand-back may return the issue to `ready-for-agent`**, a Frontend's too, so a failed run can be retried with no human. The Frontend keeps its own Hand-back and its own comment.
- **`sh launcher.sh <owner>/<repo> <issue> --clear-claim`** deletes the ref and edits nothing. It does nothing when there is no Claim, starts no run, and is not refused by a Drain. It trusts its caller that no run holds the Claim. A Frontend calls it as the last step of every Hand-back. A dev calls it after resetting the labels of a run that was killed.
- **`--clear-claim` is the last step, never the first.** Once the ref is gone another run can claim, and a Hand-back that is still editing would strip that claim.
- **A refused run says** that another run holds the Claim, and names `--clear-claim` for a run that is dead. It gives no age: a ref carries no time.

## Deleted with it

The claim comment and its marker, the timeline `jq` program, the tiebreak, the loser's cleanup, the read-back after a failed claim edit, the winner's check that its claim is intact, and the alert about a dead claim comment.

## Evidence

- **The model** (#136, PR #139): a rewrite of the Claim Gate model to this design. `NoDoubleClaim` holds in every scenario, with any `gh` call failing and any run killed. Every scenario with no `gh` failure holds all rules when `--clear-claim` comes last, with three overlapping runs, a killed run, and a Frontend's Hand-back to either queue label.
- **What the model ruled out.** With the Frontend's Hand-back after the factory dropped the Claim, a call of that Hand-back lands on the next run's claim. That leaves the issue claimed, and after one failed call of a claim edit it lets two agents work one issue. Without the `ready-for-human` refusal, a killed run and a correct Hand-back still lead to a claimed issue.
- **The ref create,** measured on this repo on 2026-12-29: six concurrent creates of one ref, three rounds, one success and five `422` in each. GitHub documents no atomicity for creating a ref. Git's protocol does: a create carries a zero old value, and the server rejects it if the ref exists.

## Considered Options

- **Add `ready-for-agent` in a second call, after the rest of the Hand-back:** closes the order #99 names. Model-checked twice: two runs that pass the Claim Gate together still leave an issue assigned and labeled `ready-for-agent`, which the Claim Gate refuses from then on. It is one more fix for one order.
- **Hand back to `ready-for-human`, never to `ready-for-agent`:** one changed label on the old code closes the order #99 names, because the Hand-back no longer reopens the Claim Gate. Rejected: every failed run would wait for a human, usage limits included, and the label would be used to stop a queue, which is not what it means.
- **The factory drops the Claim on every exit, and the Frontend hands back afterwards:** the first form of this decision. It needed the rule that a Frontend never adds `ready-for-agent`, and the model still found the paths under Evidence.
- **The factory does every Hand-back, under `--events` too:** holds in the model with only the Claim Gate change, and leaves a Frontend nothing to get wrong after a failed run. Rejected: the Hand-back's comment and its destination belong to the Frontend's product, and a Frontend still needs its own Hand-back for a factory that died.
- **Remove `ready-for-human` in the claim edit**, in place of refusing it at the Claim Gate: one more call that can fail, and the model breaks when it does.
- **An expiry, or the owner's ID in the Claim:** either needs more than a ref, and an expiry can strip the Claim of a live run.

## Consequences

- **A Frontend that skips `--clear-claim` leaves the issue claimed**, after a failed run as after a dead one. Every later run is refused until someone runs it. This is the lasting cost of the design.
- **A direct run that is killed needs `--clear-claim`** beside the label reset it already needed.
- **A State Version bump, with its Drain.** A run on the old State Version ignores the ref. Hosts are handled by documentation: sync every host that works a Target Repo before runs start on the new version. [ADR 0002](0002-factory-versions-side-by-side-state-version-drains.md) lists the claim comment's marker and its `jq` program under what the State Version covers. The Claim's ref name replaces them.
- **A Frontend Protocol major.** `claim` `claimed: true` followed by a failed `result` now means the Claim is still held, and the Frontend's Hand-back gains its last step.
- **The design rests on GitHub creating a ref atomically**, which the probe supports and no document promises.
- **A ref create that fails another way than a `422`** (a timeout) refuses the run, and the ref may exist. The run can't delete it: the ref carries no owner, so the delete could take another run's Claim. A failed drop leaves the Claim too. `--clear-claim` frees both, and the run's reason names it.
- **A Hand-back whose `gh` call fails** still leaves the issue claimed for a dev to reset by hand, as before. The Claim is dropped all the same.
- **The token must be able to create and delete refs under `refs/claims/`.** A token that pushes the agent's branch already may. A ref that GitHub won't allow is a refused claim with GitHub's reason. Whether a ruleset can block that namespace is not in GitHub's docs.
- **The ref is out of the way:** the default fetch refspec skips it. Webhooks and Actions `push`, `create` and `delete` are documented for branches and tags only, so that they don't fire for it is inferred.
