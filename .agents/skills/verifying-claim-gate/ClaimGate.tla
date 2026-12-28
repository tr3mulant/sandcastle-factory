------------------------------ MODULE ClaimGate ------------------------------
(* The Claim Gate, the claim and the Hand-back of src/work.ts, as the GitHub   *)
(* API calls that several runs of `npm run work` make on ONE issue.            *)
(* Every action is one API call (or a local decision between two calls), so    *)
(* any other run's call can land between two of them. SKILL.md maps each       *)
(* operator to its code.                                                       *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Runs,             \* the runs of work() started on the issue
  Overlap,          \* when a run may start while another is in flight:
                    \* "never", "during hand-back" (the other already failed), "any time"
  SameLogin,        \* TRUE: every run uses one token; FALSE: each its own login
  ClaimCanFail,     \* the claim edit's API calls and claimLanded()'s read can fail
  HandBackCanFail   \* the Hand-back's gh calls can fail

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
  claimed     \* the run emitted claim claimed:true and has not given the issue up

vars == <<labels, assignees, prOpen, pc, snap, todo, failed, partial, hbPr, claimed>>

Login(r) == IF SameLogin THEN "factory" ELSE r

Ended == {"refused", "pr opened", "blocked", "handed back", "left claimed", "left as is", "hand-back failed"}
InFlight(r) == pc[r] \notin Ended \cup {"gate"}
Claiming == {"claim read", "claim edit", "read-back"}
HandingBack == {"hand-back labels", "hand-back read", "hand-back edit"}
MayStart(r) ==
  \/ Overlap = "any time"
  \/ Overlap = "during hand-back" /\ \A o \in Runs \ {r} : InFlight(o) => pc[o] \in HandingBack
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

Editing == {"claim edit", "hand-back edit", "block edit"}
CallsCanFail(r) == \/ pc[r] = "claim edit" /\ ClaimCanFail
                   \/ pc[r] = "hand-back edit" /\ HandBackCanFail

\* `gh issue edit` reads the issue it is about to change.
EditReads(r) ==
  /\ pc[r] \in {"claim read", "hand-back read", "block read"}
  /\ snap' = [snap EXCEPT ![r] = assignees]
  /\ todo' = [todo EXCEPT ![r] = CASE pc[r] = "claim read"     -> ClaimEdit
                                   [] pc[r] = "hand-back read" -> HandBackEdit
                                   [] pc[r] = "block read"     -> BlockEdit]
  /\ pc' = [pc EXCEPT ![r] = CASE pc[r] = "claim read"     -> "claim edit"
                               [] pc[r] = "hand-back read" -> "hand-back edit"
                               [] pc[r] = "block read"     -> "block edit"]
  /\ UNCHANGED <<labels, assignees, prOpen, failed, partial, hbPr, claimed>>

CallLands(r, call) ==
  /\ pc[r] \in Editing /\ call \in todo[r]
  /\ Apply(r, call)
  /\ todo' = [todo EXCEPT ![r] = @ \ {call}]
  /\ UNCHANGED <<prOpen, pc, snap, failed, partial, hbPr, claimed>>

CallFails(r, call) ==
  /\ pc[r] \in Editing /\ call \in todo[r] /\ CallsCanFail(r)
  /\ todo' = [todo EXCEPT ![r] = @ \ {call}]
  /\ failed' = [failed EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<labels, assignees, prOpen, pc, snap, partial, hbPr, claimed>>

--------------------------------------------------------------------------------
(* work(), one run.                                                            *)

\* The Claim Gate: `gh issue view --jq claimGate`.
Gate(r) ==
  /\ pc[r] = "gate"
  /\ MayStart(r)
  /\ pc' = [pc EXCEPT ![r] = IF GatePasses THEN "claim read" ELSE "refused"]
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, partial, hbPr, claimed>>

\* The claim edit returned without an error: emit claim claimed:true.
ClaimSucceeds(r) ==
  /\ pc[r] = "claim edit" /\ todo[r] = {} /\ ~failed[r]
  /\ claimed' = [claimed EXCEPT ![r] = TRUE]
  /\ pc' = [pc EXCEPT ![r] = "agent"]
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, partial, hbPr>>

\* The claim edit threw: a call failed, or gh timed out after all of them landed.
ClaimThrows(r) ==
  /\ pc[r] = "claim edit" /\ todo[r] = {} /\ (failed[r] \/ ClaimCanFail)
  /\ pc' = [pc EXCEPT ![r] = "read-back"]
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, partial, hbPr, claimed>>

\* claimLanded(): one read. Landed, or the read failed (counts as landed): emit
\* claimed:true and go to the Hand-back with partialClaim. Else refuse.
ReadBack(r) ==
  /\ pc[r] = "read-back"
  /\ \/ /\ ClaimLanded(r) \/ ClaimCanFail
        /\ claimed' = [claimed EXCEPT ![r] = TRUE]
        /\ partial' = [partial EXCEPT ![r] = TRUE]
        /\ pc' = [pc EXCEPT ![r] = "claimed, failed"]
     \/ /\ ~ClaimLanded(r)
        /\ pc' = [pc EXCEPT ![r] = "refused"]
        /\ UNCHANGED <<claimed, partial>>
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, hbPr>>

\* The agent pushes and opens its PR; the run ends with the issue still claimed.
AgentOpensPr(r) ==
  /\ pc[r] = "agent" /\ AgentOutlastsGhCalls(r)
  /\ prOpen' = TRUE
  /\ pc' = [pc EXCEPT ![r] = "pr opened"]
  /\ UNCHANGED <<labels, assignees, snap, todo, failed, partial, hbPr, claimed>>

\* The agent marks itself blocked (prompts/work-issue.md): it gives the issue up.
AgentBlocks(r) ==
  /\ pc[r] = "agent" /\ AgentOutlastsGhCalls(r)
  /\ claimed' = [claimed EXCEPT ![r] = FALSE]
  /\ pc' = [pc EXCEPT ![r] = "block read"]
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, partial, hbPr>>

BlockDone(r) ==
  /\ pc[r] = "block edit" /\ todo[r] = {}
  /\ pc' = [pc EXCEPT ![r] = "blocked"]
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, partial, hbPr, claimed>>

\* The run failed past the claim. handBack() starts: newestPr().
HandBackReadsPr(r) ==
  /\ pc[r] \in {"agent", "claimed, failed"}
  /\ claimed' = [claimed EXCEPT ![r] = FALSE]
  /\ hbPr' = [hbPr EXCEPT ![r] = prOpen]
  /\ pc' = [pc EXCEPT ![r] = "hand-back labels"]
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, partial>>

\* handBack(): reads the labels, then picks its branch.
HandBackReadsLabels(r) ==
  /\ pc[r] = "hand-back labels"
  /\ pc' = [pc EXCEPT ![r] = IF hbPr[r] THEN "left claimed"
                             ELSE IF HandBackUndoes(r) THEN "hand-back read"
                             ELSE "left as is"]
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, partial, hbPr, claimed>>

HandBackDone(r) ==
  /\ pc[r] = "hand-back edit" /\ todo[r] = {}
  /\ pc' = [pc EXCEPT ![r] = IF failed[r] THEN "hand-back failed" ELSE "handed back"]
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, partial, hbPr, claimed>>

\* One of handBack()'s reads fails: "Reset it by hand".
HandBackReadFails(r) ==
  /\ HandBackCanFail
  /\ pc[r] \in {"agent", "claimed, failed", "hand-back labels", "hand-back read"}
  /\ claimed' = [claimed EXCEPT ![r] = FALSE]
  /\ pc' = [pc EXCEPT ![r] = "hand-back failed"]
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, partial, hbPr>>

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

Calls == ClaimEdit \cup HandBackEdit \cup BlockEdit

Next ==
  \/ \E r \in Runs : Gate(r)
  \/ \E r \in Runs : EditReads(r)
  \/ \E r \in Runs, call \in Calls : CallLands(r, call)
  \/ \E r \in Runs, call \in Calls : CallFails(r, call)
  \/ \E r \in Runs : ClaimSucceeds(r)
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
