------------------------------ MODULE ClaimGate ------------------------------
(* The Claim Gate, the claim and the Hand-back of src/work.ts, as the GitHub   *)
(* API calls that several runs of `npm run work` make on ONE issue.            *)
(* Every action is one API call (or a local decision between two calls), so    *)
(* any other run's call can land between two of them. SKILL.md maps each       *)
(* operator to its code.                                                       *)
EXTENDS Naturals, FiniteSets, Sequences

CONSTANTS
  Runs,             \* the runs of work() started on the issue
  Overlap,          \* when a run may start while another is in flight:
                    \* "never", "during claim" (the other has not emitted its claim yet),
                    \* "during hand-back" (the other already failed), "any time"
  SameLogin,        \* TRUE: every run uses one token; FALSE: each its own login
  ClaimCanFail,     \* the claim edit's API calls and claimLanded()'s read can fail
  TiebreakCanFail,  \* the claim comment, its read-back and the loser's cleanup can fail
  HandBackCanFail,  \* the Hand-back's gh calls can fail
  HandBackAtOnce    \* NOT what gh does: the Hand-back edit lands as one call that reads nothing
                    \* first. Sets #99's races aside to show what the claim alone guarantees.

VARIABLES
  labels,     \* the issue's labels
  assignees,  \* the issue's assignees (logins)
  prOpen,     \* a PR from agent/issue-<n> is open
  pc,         \* where each run is
  snap,       \* the assignees `gh issue edit` read before it mutates
  todo,       \* the API calls of the run's current `gh issue edit` not yet made
  failed,     \* one of those calls failed
  partial,    \* work.ts partialClaim: the claim edit failed, claimLanded() said it landed
  hbPr,       \* what the Hand-back's newestPr() saw
  claimed,    \* the run emitted claim claimed:true and has not given the issue up
  claims      \* the issue's timeline as the CLAIMS jq keeps it: the runs' claim comments,
              \* lowest comment ID first, and "label" where the issue last got ready-for-agent

vars == <<labels, assignees, prOpen, pc, snap, todo, failed, partial, hbPr, claimed, claims>>

Login(r) == IF SameLogin THEN "factory" ELSE r

Ended == {"refused", "pr opened", "blocked", "handed back", "left claimed", "left as is", "hand-back failed"}
InFlight(r) == pc[r] \notin Ended \cup {"gate"}
Claiming == {"claim read", "claim edit", "read-back", "claim comment", "tiebreak", "lost read", "lost edit", "lost delete", "finish read", "finish edit", "verify", "repair read", "repair edit"}
HandingBack == {"hand-back labels", "hand-back read", "hand-back edit"}
MayStart(r) ==
  \/ Overlap = "any time"
  \/ Overlap = "during hand-back" /\ \A o \in Runs \ {r} : InFlight(o) => pc[o] \in HandingBack
  \/ Overlap = "during claim" /\ \A o \in Runs \ {r} : InFlight(o) => pc[o] \in Claiming
  \/ Overlap = "never" /\ \A o \in Runs \ {r} : ~InFlight(o)

\* Assumed: an agent needs longer to open a PR or to give up than another run
\* spends in its claim or its Hand-back, which are a few gh calls, each cut off
\* after LIMITS.gh = 60 s. A run can still FAIL at once (Docker down, a broken image).
AgentOutlastsGhCalls(r) ==
  \A o \in Runs \ {r} : pc[o] \notin Claiming \cup HandingBack \cup {"claimed, failed"}

--------------------------------------------------------------------------------
(* The code's decisions. Change these when the code changes.                   *)

\* src/run-plan.ts `claimGate`
GatePasses == "ready-for-agent" \in labels /\ assignees = {}

\* src/work.ts, the three `gh issue edit` calls: the claim, the Hand-back, and
\* the blocked agent's edit in prompts/work-issue.md
ClaimEdit    == {"assign", "add agent:working", "remove ready-for-agent"}
HandBackEdit == {"unassign", "remove agent:working", "add ready-for-agent"}
BlockEdit    == {"unassign", "remove agent:working", "add ready-for-human"}

\* src/work.ts claimLanded(), on one read of the issue
ClaimLanded(r) ==
  \/ Login(r) \in assignees
  \/ assignees = {} /\ ("agent:working" \in labels \/ "ready-for-agent" \notin labels)

\* src/work.ts readClaims(): Live is the claim comments after the latest `labeled
\* ready-for-agent`; the lowest ID there wins; a comment before it is outdated
LastLabel == IF \E i \in DOMAIN claims : claims[i] = "label" THEN CHOOSE i \in DOMAIN claims : claims[i] = "label" ELSE 0
Live == SubSeq(claims, LastLabel + 1, Len(claims))
InClaims(r) == \E i \in DOMAIN Live : Live[i] = r
WinsTie(r) == InClaims(r) /\ Head(Live) = r
Outdated(r) == \E i \in 1..LastLabel : claims[i] = r

\* src/work.ts claimIntact(), on one read of the issue: the claim edit's three changes are all there
ClaimIntact(r) == Login(r) \in assignees /\ "agent:working" \in labels /\ "ready-for-agent" \notin labels

\* src/work.ts handBack(): the branch that undoes the claim (after the open-PR branch)
HandBackUndoes(r) == partial[r] \/ "agent:working" \in labels

--------------------------------------------------------------------------------
(* gh 2.108.0 `issue edit` (pkg/cmd/pr/shared/editable_http.go UpdateIssue):   *)
(* reads the issue, then makes one API call per change, concurrently:          *)
(* addLabelsToLabelable, removeLabelsFromLabelable, and                        *)
(* replaceActorsForAssignable with the assignees it READ plus or minus @me.    *)

Apply(r, call) ==
  /\ assignees' = CASE call = "assign"   -> snap[r] \cup {Login(r)}
                    [] call = "unassign" -> snap[r] \ {Login(r)}
                    [] OTHER             -> assignees
  /\ labels' = CASE call = "add agent:working"      -> labels \cup {"agent:working"}
                 [] call = "add ready-for-agent"    -> labels \cup {"ready-for-agent"}
                 [] call = "add ready-for-human"    -> labels \cup {"ready-for-human"}
                 [] call = "remove agent:working"   -> labels \ {"agent:working"}
                 [] call = "remove ready-for-agent" -> labels \ {"ready-for-agent"}
                 [] OTHER                           -> labels
  \* A `labeled ready-for-agent` event: the claim comments before it stop counting.
  \* Adding a label the issue already has makes no event (seen on live GitHub).
  /\ claims' = IF call = "add ready-for-agent" /\ "ready-for-agent" \notin labels THEN Append(SelectSeq(claims, LAMBDA c : c # "label"), "label") ELSE claims

Editing == {"claim edit", "hand-back edit", "block edit", "lost edit", "finish edit", "repair edit"}
CallsCanFail(r) == \/ pc[r] \in {"claim edit", "repair edit"} /\ ClaimCanFail
                   \/ pc[r] \in {"lost edit", "finish edit"} /\ TiebreakCanFail
                   \/ pc[r] = "hand-back edit" /\ HandBackCanFail

\* `gh issue edit` reads the issue it is about to change.
EditReads(r) ==
  /\ pc[r] \in {"claim read", "hand-back read", "block read", "finish read", "repair read"}
  /\ snap' = [snap EXCEPT ![r] = assignees]
  /\ todo' = [todo EXCEPT ![r] = CASE pc[r] = "claim read"     -> ClaimEdit
                                   [] pc[r] = "hand-back read" -> HandBackEdit
                                   [] pc[r] = "block read"     -> BlockEdit
                                   [] pc[r] = "finish read"    -> {"remove ready-for-agent"}
                                   [] pc[r] = "repair read"    -> ClaimEdit]
  /\ pc' = [pc EXCEPT ![r] = CASE pc[r] = "claim read"     -> "claim edit"
                               [] pc[r] = "hand-back read" -> "hand-back edit"
                               [] pc[r] = "block read"     -> "block edit"
                               [] pc[r] = "finish read"    -> "finish edit"
                               [] pc[r] = "repair read"    -> "repair edit"]
  /\ UNCHANGED <<labels, assignees, prOpen, failed, partial, hbPr, claimed, claims>>

CallLands(r, call) ==
  /\ pc[r] \in Editing /\ call \in todo[r]
  /\ ~(HandBackAtOnce /\ pc[r] = "hand-back edit")
  /\ Apply(r, call)
  /\ todo' = [todo EXCEPT ![r] = @ \ {call}]
  /\ UNCHANGED <<prOpen, pc, snap, failed, partial, hbPr, claimed>>

\* Only where HandBackAtOnce: not what gh does.
HandBackLandsAtOnce(r) ==
  /\ HandBackAtOnce /\ pc[r] = "hand-back edit" /\ todo[r] = HandBackEdit
  /\ assignees' = assignees \ {Login(r)}
  /\ labels' = (labels \ {"agent:working"}) \cup {"ready-for-agent"}
  /\ claims' = IF "ready-for-agent" \notin labels THEN Append(SelectSeq(claims, LAMBDA c : c # "label"), "label") ELSE claims
  /\ todo' = [todo EXCEPT ![r] = {}]
  /\ UNCHANGED <<prOpen, pc, snap, failed, partial, hbPr, claimed>>

CallFails(r, call) ==
  /\ pc[r] \in Editing /\ call \in todo[r] /\ CallsCanFail(r)
  /\ todo' = [todo EXCEPT ![r] = @ \ {call}]
  /\ failed' = [failed EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<labels, assignees, prOpen, pc, snap, partial, hbPr, claimed, claims>>

--------------------------------------------------------------------------------
(* work(), one run.                                                            *)

\* The Claim Gate: `gh issue view --jq claimGate`.
Gate(r) ==
  /\ pc[r] = "gate"
  /\ MayStart(r)
  /\ pc' = [pc EXCEPT ![r] = IF GatePasses THEN "claim read" ELSE "refused"]
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, partial, hbPr, claimed, claims>>

\* The claim edit returned without an error: on to the claim comment.
ClaimSucceeds(r) ==
  /\ pc[r] = "claim edit" /\ todo[r] = {} /\ ~failed[r]
  /\ pc' = [pc EXCEPT ![r] = "claim comment"]
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, partial, hbPr, claimed, claims>>

\* `gh issue comment` posts the claim comment. If it fails (it may still have
\* landed), the run refuses with no Hand-back and no cleanup.
ClaimComments(r) ==
  /\ pc[r] = "claim comment"
  /\ \/ /\ claims' = Append(claims, r)
        /\ pc' = [pc EXCEPT ![r] = "tiebreak"]
     \/ /\ TiebreakCanFail
        /\ claims' \in {claims, Append(claims, r)}
        /\ pc' = [pc EXCEPT ![r] = "refused"]
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, partial, hbPr, claimed>>

\* The timeline read-back (a retry is one later read). Lowest ID is ours: check
\* the claim is intact, or after a partial claim emit claimed:true, finish the
\* claim and hand back. Another's, or ours is outdated (the issue was handed back
\* while this run claimed it): clean up, unassigning unless the winner has our login.
\* The read fails or lacks our comment: refuse with no Hand-back and no cleanup.
Tiebreak(r) ==
  /\ pc[r] = "tiebreak"
  /\ \/ /\ WinsTie(r) /\ partial[r]
        /\ claimed' = [claimed EXCEPT ![r] = TRUE]
        /\ pc' = [pc EXCEPT ![r] = "finish read"]
     \/ /\ WinsTie(r) /\ ~partial[r]
        /\ pc' = [pc EXCEPT ![r] = "verify"]
        /\ UNCHANGED claimed
     \/ /\ InClaims(r) /\ ~WinsTie(r)
        /\ pc' = [pc EXCEPT ![r] = IF SameLogin THEN "lost delete" ELSE "lost read"]
        /\ UNCHANGED claimed
     \/ /\ Outdated(r)
        /\ pc' = [pc EXCEPT ![r] = IF SameLogin /\ Live # <<>> THEN "lost delete" ELSE "lost read"]
        /\ UNCHANGED claimed
     \/ /\ (~InClaims(r) /\ ~Outdated(r)) \/ TiebreakCanFail
        /\ pc' = [pc EXCEPT ![r] = "refused"]
        /\ UNCHANGED claimed
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, partial, hbPr, claims>>

\* The loser removes its own login from the assignees, one API call with no
\* read before it (DELETE issues/<n>/assignees); a failure only warns.
LostUnassigns(r) ==
  /\ pc[r] = "lost read"
  /\ \/ assignees' = assignees \ {Login(r)}
     \/ TiebreakCanFail /\ assignees' = assignees
  /\ pc' = [pc EXCEPT ![r] = "lost delete"]
  /\ UNCHANGED <<labels, prOpen, snap, todo, failed, partial, hbPr, claimed, claims>>

\* The loser deletes its claim comment (a failure only warns) and refuses.
LostDeletes(r) ==
  /\ pc[r] = "lost delete"
  /\ \/ claims' = SelectSeq(claims, LAMBDA c : c # r)
     \/ TiebreakCanFail /\ claims' = claims
  /\ pc' = [pc EXCEPT ![r] = "refused"]
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, partial, hbPr, claimed>>

\* The winner of a partial claim has removed ready-for-agent (a failure only
\* warns), so its Hand-back's re-add is a label event: on to the Hand-back.
FinishDone(r) ==
  /\ pc[r] = "finish edit" /\ todo[r] = {}
  /\ pc' = [pc EXCEPT ![r] = "claimed, failed"]
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, partial, hbPr, claimed, claims>>

\* claimIntact(): one read (a failed read counts as intact). A Hand-back that
\* landed during the claim edit undid part of it: make the edit again.
Verify(r) ==
  /\ pc[r] = "verify"
  /\ \/ /\ ClaimIntact(r) \/ TiebreakCanFail
        /\ claimed' = [claimed EXCEPT ![r] = TRUE]
        /\ pc' = [pc EXCEPT ![r] = "agent"]
     \/ /\ ~ClaimIntact(r)
        /\ pc' = [pc EXCEPT ![r] = "repair read"]
        /\ UNCHANGED claimed
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, partial, hbPr, claims>>

\* The second claim edit is done: emit claimed:true. If it threw (a call failed, or
\* gh timed out after all of them landed), it is a partial claim.
RepairDone(r) ==
  /\ pc[r] = "repair edit" /\ todo[r] = {}
  /\ \/ /\ ~failed[r]
        /\ claimed' = [claimed EXCEPT ![r] = TRUE]
        /\ pc' = [pc EXCEPT ![r] = "agent"]
        /\ UNCHANGED partial
     \/ /\ failed[r] \/ ClaimCanFail
        /\ claimed' = [claimed EXCEPT ![r] = TRUE]
        /\ partial' = [partial EXCEPT ![r] = TRUE]
        /\ pc' = [pc EXCEPT ![r] = "finish read"]
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, hbPr, claims>>

\* The claim edit threw: a call failed, or gh timed out after all of them landed.
ClaimThrows(r) ==
  /\ pc[r] = "claim edit" /\ todo[r] = {} /\ (failed[r] \/ ClaimCanFail)
  /\ pc' = [pc EXCEPT ![r] = "read-back"]
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, partial, hbPr, claimed, claims>>

\* claimLanded(): one read. Landed, or the read failed (counts as landed): on to
\* the claim comment with partialClaim. Else refuse.
ReadBack(r) ==
  /\ pc[r] = "read-back"
  /\ \/ /\ ClaimLanded(r) \/ ClaimCanFail
        /\ partial' = [partial EXCEPT ![r] = TRUE]
        /\ pc' = [pc EXCEPT ![r] = "claim comment"]
     \/ /\ ~ClaimLanded(r)
        /\ pc' = [pc EXCEPT ![r] = "refused"]
        /\ UNCHANGED partial
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, hbPr, claimed, claims>>

\* The agent pushes and opens its PR; the run ends with the issue still claimed.
AgentOpensPr(r) ==
  /\ pc[r] = "agent" /\ AgentOutlastsGhCalls(r)
  /\ prOpen' = TRUE
  /\ pc' = [pc EXCEPT ![r] = "pr opened"]
  /\ UNCHANGED <<labels, assignees, snap, todo, failed, partial, hbPr, claimed, claims>>

\* The agent marks itself blocked (prompts/work-issue.md): it gives the issue up.
AgentBlocks(r) ==
  /\ pc[r] = "agent" /\ AgentOutlastsGhCalls(r)
  /\ claimed' = [claimed EXCEPT ![r] = FALSE]
  /\ pc' = [pc EXCEPT ![r] = "block read"]
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, partial, hbPr, claims>>

BlockDone(r) ==
  /\ pc[r] = "block edit" /\ todo[r] = {}
  /\ pc' = [pc EXCEPT ![r] = "blocked"]
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, partial, hbPr, claimed, claims>>

\* The run failed past the claim. handBack() starts: newestPr().
HandBackReadsPr(r) ==
  /\ pc[r] \in {"agent", "claimed, failed"}
  /\ claimed' = [claimed EXCEPT ![r] = FALSE]
  /\ hbPr' = [hbPr EXCEPT ![r] = prOpen]
  /\ pc' = [pc EXCEPT ![r] = "hand-back labels"]
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, partial, claims>>

\* handBack(): reads the labels, then picks its branch.
HandBackReadsLabels(r) ==
  /\ pc[r] = "hand-back labels"
  /\ pc' = [pc EXCEPT ![r] = IF hbPr[r] THEN "left claimed"
                             ELSE IF HandBackUndoes(r) THEN "hand-back read"
                             ELSE "left as is"]
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, partial, hbPr, claimed, claims>>

HandBackDone(r) ==
  /\ pc[r] = "hand-back edit" /\ todo[r] = {}
  /\ pc' = [pc EXCEPT ![r] = IF failed[r] THEN "hand-back failed" ELSE "handed back"]
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, partial, hbPr, claimed, claims>>

\* One of handBack()'s reads fails: "Reset it by hand".
HandBackReadFails(r) ==
  /\ HandBackCanFail
  /\ pc[r] \in {"agent", "claimed, failed", "hand-back labels", "hand-back read"}
  /\ claimed' = [claimed EXCEPT ![r] = FALSE]
  /\ pc' = [pc EXCEPT ![r] = "hand-back failed"]
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, partial, hbPr, claims>>

AllEnded == \A r \in Runs : pc[r] \in Ended
Finished == AllEnded /\ UNCHANGED vars

Init ==
  /\ labels = {"ready-for-agent"}
  /\ assignees = {}
  /\ prOpen = FALSE
  /\ pc = [r \in Runs |-> "gate"]
  /\ snap = [r \in Runs |-> {}]
  /\ todo = [r \in Runs |-> {}]
  /\ failed = [r \in Runs |-> FALSE]
  /\ partial = [r \in Runs |-> FALSE]
  /\ hbPr = [r \in Runs |-> FALSE]
  /\ claimed = [r \in Runs |-> FALSE]
  /\ claims = <<>>

Calls == ClaimEdit \cup HandBackEdit \cup BlockEdit  \* the loser's "unassign" is in HandBackEdit

Next ==
  \/ \E r \in Runs : Gate(r)
  \/ \E r \in Runs : EditReads(r)
  \/ \E r \in Runs, call \in Calls : CallLands(r, call)
  \/ \E r \in Runs, call \in Calls : CallFails(r, call)
  \/ \E r \in Runs : ClaimSucceeds(r)
  \/ \E r \in Runs : ClaimComments(r)
  \/ \E r \in Runs : Tiebreak(r)
  \/ \E r \in Runs : LostUnassigns(r)
  \/ \E r \in Runs : LostDeletes(r)
  \/ \E r \in Runs : FinishDone(r)
  \/ \E r \in Runs : Verify(r)
  \/ \E r \in Runs : RepairDone(r)
  \/ \E r \in Runs : HandBackLandsAtOnce(r)
  \/ \E r \in Runs : ClaimThrows(r)
  \/ \E r \in Runs : ReadBack(r)
  \/ \E r \in Runs : AgentOpensPr(r)
  \/ \E r \in Runs : AgentBlocks(r)
  \/ \E r \in Runs : BlockDone(r)
  \/ \E r \in Runs : HandBackReadsPr(r)
  \/ \E r \in Runs : HandBackReadsLabels(r)
  \/ \E r \in Runs : HandBackDone(r)
  \/ \E r \in Runs : HandBackReadFails(r)
  \/ Finished

Spec == Init /\ [][Next]_vars

--------------------------------------------------------------------------------
(* The rules.                                                                  *)

\* No two runs hold a claim on the issue at once: two agents would work it.
NoDoubleClaim == Cardinality({r \in Runs : claimed[r]}) <= 1

\* Once every run has ended and no PR is open, the issue is not left claimed:
\* nobody is working it, and the Claim Gate refuses it for ever.
NoStuckClaim == (AllEnded /\ ~prOpen) => (assignees = {} /\ "agent:working" \notin labels)

\* ...and it is back in a queue: the Claim Gate's, or a human's if the agent was blocked.
BackInAQueue == (AllEnded /\ ~prOpen) => ("ready-for-agent" \in labels \/ "ready-for-human" \in labels)
================================================================================
