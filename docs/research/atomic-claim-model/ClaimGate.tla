------------------------------ MODULE ClaimGate ------------------------------
(* PROTOTYPE for issue #136: the atomic Claim decided in #99, in a copy of     *)
(* .agents/skills/verifying-claim-gate/ClaimGate.tla. It models a DESIGN, not  *)
(* code: nothing in src/ does this yet.                                        *)
(* The Claim is one ref, refs/claims/issue-<n>. Creating it succeeds for one   *)
(* run only. Only the run holding it edits the labels and the assignee.        *)
(* Every action is one API call (or a local decision between two calls), so    *)
(* any other run's call can land between two of them.                          *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Runs,             \* the runs of work() started on the issue
  Overlap,          \* when a run may start while another is in flight:
                    \* "never", "during claim" (the other has not emitted its claim yet),
                    \* "during hand-back" (the other already failed), "any time"
  SameLogin,        \* TRUE: every run uses one token; FALSE: each its own login
  EventsRuns,       \* the runs started with --events: the factory drops the Claim and a
                    \* Frontend does the Hand-back, to ready-for-human
  ClaimCanFail,     \* the second gate read and the claim edit's API calls can fail
  RefCanFail,       \* creating or deleting the ref can fail (it may still have landed)
  HandBackCanFail,  \* the Hand-back's gh calls can fail, the Frontend's too
  CanDie,           \* a run can be killed at any step while it holds the Claim. Then
                    \* one Hand-back (a Frontend's or a dev's) and --clear-claim follow
  ClearFirst,       \* TRUE: --clear-claim may also run before that Hand-back is done
  Amend             \* changes to #99's design, to see which close a broken rule. Any of:
                    \* "gate refuses ready-for-human": the Claim Gate also refuses an issue labeled ready-for-human
                    \* "claim removes ready-for-human": the claim edit also removes ready-for-human
                    \* "hand-back removes ready-for-agent": a Hand-back to ready-for-human, a Frontend's
                    \*   or the blocked agent's, also removes ready-for-agent
                    \* "frontend hands back inside the Claim": under --events a run that failed past the
                    \*   claim keeps the Claim, and the Frontend's Hand-back ends with --clear-claim
                    \* "frontend requeues": a Frontend's Hand-back returns the issue to ready-for-agent,
                    \*   as a direct run's does, so a failed run is retried with no human
                    \* "unassign names the login": every unassign is DELETE issues/<n>/assignees, which
                    \*   removes one login and reads nothing, in place of gh's write-back of the list it read

VARIABLES
  labels,     \* the issue's labels
  assignees,  \* the issue's assignees (logins)
  prOpen,     \* a PR from agent/issue-<n> is open
  ref,        \* the Claim: the run that holds refs/claims/issue-<n>, or "free"
  pc,         \* where each run is
  snap,       \* the assignees `gh issue edit` read before it mutates
  todo,       \* the API calls of the run's current `gh issue edit` not yet made
  failed,     \* one of those calls failed
  hbPr,       \* what the Hand-back's newestPr() saw
  claimed,    \* the run emitted claim claimed:true and has not given the issue up
  out,        \* where the run goes once it dropped the Claim
  died,       \* the run was killed while it held the Claim
  cleared     \* --clear-claim ran for the dead run

vars == <<labels, assignees, prOpen, ref, pc, snap, todo, failed, hbPr, claimed, out, died, cleared>>

Login(r) == IF SameLogin THEN "factory" ELSE r

Ended == {"refused", "pr opened", "blocked", "handed back", "left alone", "hand-back failed",
          "fe handed back", "fe failed", "recovered"}
InFlight(r) == pc[r] \notin Ended \cup {"gate"}
Claiming == {"take", "gate2", "claim read", "claim edit"}
\* Past a failure: the factory's Hand-back, the drop after it, the Frontend's Hand-back.
FailedOut == {"handed back", "left alone", "hand-back failed", "fe read", "fe handed back", "fe failed"}
HandingBack(o) == \/ pc[o] \in {"hb labels", "hb read", "hb edit", "fe read", "fe edit"}
                  \/ pc[o] = "drop" /\ out[o] \in FailedOut
MayStart(r) ==
  \/ Overlap = "any time"
  \/ Overlap = "during hand-back" /\ \A o \in Runs \ {r} : InFlight(o) => HandingBack(o)
  \/ Overlap = "during claim" /\ \A o \in Runs \ {r} : InFlight(o) => pc[o] \in Claiming
  \/ Overlap = "never" /\ \A o \in Runs \ {r} : ~InFlight(o)

\* Assumed, as in the model on main: an agent needs longer to open a PR or to give
\* up than another run spends in its gh calls. A run can still FAIL at once.
AgentOutlastsGhCalls(r) ==
  \A o \in Runs \ {r} : /\ pc[o] \notin Claiming \cup {"failed", "drop", "rec edit"}
                        /\ ~HandingBack(o)

--------------------------------------------------------------------------------
(* The design's decisions.                                                     *)

\* The Claim Gate, unchanged. Read twice: before and after taking the Claim.
GatePasses == /\ "ready-for-agent" \in labels /\ assignees = {}
              /\ "gate refuses ready-for-human" \in Amend => "ready-for-human" \notin labels

ClaimEdit    == {"assign", "add agent:working", "remove ready-for-agent"}
                  \cup (IF "claim removes ready-for-human" \in Amend THEN {"remove ready-for-human"} ELSE {})
HandBackEdit == {"unassign", "remove agent:working", "add ready-for-agent"}
\* The blocked agent's edit, and a Frontend's Hand-back: never ready-for-agent.
BlockEdit    == {"unassign", "remove agent:working", "add ready-for-human"}
                  \cup (IF "hand-back removes ready-for-agent" \in Amend THEN {"remove ready-for-agent"} ELSE {})

\* The Hand-back's rule: leave the issue alone if its PR is open or it is labeled
\* ready-for-human. Otherwise undo the claim.
HandBackLeaves(r) == hbPr[r] \/ "ready-for-human" \in labels

\* After a dead run: nothing to fix when a PR is open, or the issue is unclaimed and in a queue.
NothingToFix ==
  \/ prOpen
  \/ /\ assignees = {} /\ "agent:working" \notin labels
     /\ ("ready-for-agent" \in labels \/ "ready-for-human" \in labels)

--------------------------------------------------------------------------------
(* gh 2.108.0 `issue edit`: reads the issue, then makes one API call per       *)
(* change, concurrently. The assignee list sent is the one READ, plus or minus *)
(* one login.                                                                  *)

Apply(r, call) ==
  /\ assignees' = CASE call = "assign"   -> snap[r] \cup {Login(r)}
                    [] call = "unassign" -> (IF "unassign names the login" \in Amend THEN assignees ELSE snap[r]) \ {Login(r)}
                    [] OTHER             -> assignees
  /\ labels' = CASE call = "add agent:working"      -> labels \cup {"agent:working"}
                 [] call = "add ready-for-agent"    -> labels \cup {"ready-for-agent"}
                 [] call = "add ready-for-human"    -> labels \cup {"ready-for-human"}
                 [] call = "remove agent:working"   -> labels \ {"agent:working"}
                 [] call = "remove ready-for-agent" -> labels \ {"ready-for-agent"}
                 [] call = "remove ready-for-human" -> labels \ {"ready-for-human"}
                 [] OTHER                           -> labels

Editing == {"claim edit", "hb edit", "block edit", "fe edit", "rec edit"}
CallsCanFail(r) == \/ pc[r] = "claim edit" /\ ClaimCanFail
                   \/ pc[r] \in {"hb edit", "fe edit"} /\ HandBackCanFail

EditReads(r) ==
  /\ pc[r] \in {"claim read", "hb read", "block read", "fe read"}
  /\ snap' = [snap EXCEPT ![r] = assignees]
  /\ failed' = [failed EXCEPT ![r] = FALSE]
  /\ todo' = [todo EXCEPT ![r] = CASE pc[r] = "claim read" -> ClaimEdit
                                   [] pc[r] = "hb read"    -> HandBackEdit
                                   [] pc[r] = "block read" -> BlockEdit
                                   [] pc[r] = "fe read"    -> IF "frontend requeues" \in Amend THEN HandBackEdit ELSE BlockEdit]
  /\ pc' = [pc EXCEPT ![r] = CASE pc[r] = "claim read" -> "claim edit"
                               [] pc[r] = "hb read"    -> "hb edit"
                               [] pc[r] = "block read" -> "block edit"
                               [] pc[r] = "fe read"    -> "fe edit"]
  /\ UNCHANGED <<labels, assignees, prOpen, ref, hbPr, claimed, out, died, cleared>>

CallLands(r, call) ==
  /\ pc[r] \in Editing /\ call \in todo[r]
  /\ Apply(r, call)
  /\ todo' = [todo EXCEPT ![r] = @ \ {call}]
  /\ UNCHANGED <<prOpen, ref, pc, snap, failed, hbPr, claimed, out, died, cleared>>

CallFails(r, call) ==
  /\ pc[r] \in Editing /\ call \in todo[r] /\ CallsCanFail(r)
  /\ todo' = [todo EXCEPT ![r] = @ \ {call}]
  /\ failed' = [failed EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<labels, assignees, prOpen, ref, pc, snap, hbPr, claimed, out, died, cleared>>

--------------------------------------------------------------------------------
(* work(), one run.                                                            *)

\* The Claim Gate, first read.
Gate(r) ==
  /\ pc[r] = "gate"
  /\ MayStart(r)
  /\ pc' = [pc EXCEPT ![r] = IF GatePasses THEN "take" ELSE "refused"]
  /\ UNCHANGED <<labels, assignees, prOpen, ref, snap, todo, failed, hbPr, claimed, out, died, cleared>>

\* Take the Claim: POST git/refs. One step, and it succeeds only when the ref is
\* free; a 422 refuses the run. If the call fails another way (a timeout), the run
\* refuses, and the ref may exist all the same.
Take(r) ==
  /\ pc[r] = "take"
  /\ \/ /\ ref = "free"
        /\ ref' = r
        /\ pc' = [pc EXCEPT ![r] = "gate2"]
     \/ /\ ref # "free"
        /\ UNCHANGED ref
        /\ pc' = [pc EXCEPT ![r] = "refused"]
     \/ /\ RefCanFail
        /\ ref' \in (IF ref = "free" THEN {"free", r} ELSE {ref})
        /\ pc' = [pc EXCEPT ![r] = "refused"]
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, hbPr, claimed, out, died, cleared>>

\* The Claim Gate, second read, holding the Claim. It refuses, or the read fails:
\* drop the Claim and refuse, with no Hand-back, since this run edited nothing.
Gate2(r) ==
  /\ pc[r] = "gate2"
  /\ \/ /\ GatePasses
        /\ pc' = [pc EXCEPT ![r] = "claim read"]
        /\ UNCHANGED out
     \/ /\ ~GatePasses \/ ClaimCanFail
        /\ pc' = [pc EXCEPT ![r] = "drop"]
        /\ out' = [out EXCEPT ![r] = "refused"]
  /\ UNCHANGED <<labels, assignees, prOpen, ref, snap, todo, failed, hbPr, claimed, died, cleared>>

\* The claim edit is done: emit claimed:true. If it threw (a call failed, or gh
\* timed out after all of them landed), the run fails past the claim: an ordinary Hand-back.
ClaimDone(r) ==
  /\ pc[r] = "claim edit" /\ todo[r] = {}
  /\ claimed' = [claimed EXCEPT ![r] = TRUE]
  /\ \/ /\ ~failed[r]
        /\ pc' = [pc EXCEPT ![r] = "agent"]
     \/ /\ failed[r] \/ ClaimCanFail
        /\ pc' = [pc EXCEPT ![r] = "failed"]
  /\ UNCHANGED <<labels, assignees, prOpen, ref, snap, todo, failed, hbPr, out, died, cleared>>

\* The agent pushes and opens its PR. The run drops the Claim; the issue stays
\* assigned with no ready-for-agent, which is what refuses the next run.
AgentOpensPr(r) ==
  /\ pc[r] = "agent" /\ AgentOutlastsGhCalls(r)
  /\ prOpen' = TRUE
  /\ pc' = [pc EXCEPT ![r] = "drop"]
  /\ out' = [out EXCEPT ![r] = "pr opened"]
  /\ UNCHANGED <<labels, assignees, ref, snap, todo, failed, hbPr, claimed, died, cleared>>

\* The agent marks itself blocked, in the sandbox (prompts/work-issue.md, unchanged).
AgentBlocks(r) ==
  /\ pc[r] = "agent" /\ AgentOutlastsGhCalls(r)
  /\ claimed' = [claimed EXCEPT ![r] = FALSE]
  /\ pc' = [pc EXCEPT ![r] = "block read"]
  /\ UNCHANGED <<labels, assignees, prOpen, ref, snap, todo, failed, hbPr, out, died, cleared>>

BlockDone(r) ==
  /\ pc[r] = "block edit" /\ todo[r] = {}
  /\ pc' = [pc EXCEPT ![r] = "drop"]
  /\ out' = [out EXCEPT ![r] = "blocked"]
  /\ UNCHANGED <<labels, assignees, prOpen, ref, snap, todo, failed, hbPr, claimed, died, cleared>>

\* The run failed past the claim. Under --events the factory drops the Claim and
\* the Frontend hands back. Otherwise handBack() starts: newestPr().
Fails(r) ==
  /\ pc[r] \in {"agent", "failed"}
  /\ claimed' = [claimed EXCEPT ![r] = FALSE]
  /\ IF r \in EventsRuns
       THEN /\ pc' = [pc EXCEPT ![r] = IF "frontend hands back inside the Claim" \in Amend THEN "fe read" ELSE "drop"]
            /\ out' = [out EXCEPT ![r] = "fe read"]
            /\ UNCHANGED hbPr
       ELSE /\ pc' = [pc EXCEPT ![r] = "hb labels"]
            /\ hbPr' = [hbPr EXCEPT ![r] = prOpen]
            /\ UNCHANGED out
  /\ UNCHANGED <<labels, assignees, prOpen, ref, snap, todo, failed, died, cleared>>

\* handBack(): reads the labels, then leaves the issue alone or undoes the claim.
HandBackReadsLabels(r) ==
  /\ pc[r] = "hb labels"
  /\ IF HandBackLeaves(r)
       THEN /\ pc' = [pc EXCEPT ![r] = "drop"]
            /\ out' = [out EXCEPT ![r] = "left alone"]
       ELSE /\ pc' = [pc EXCEPT ![r] = "hb read"]
            /\ UNCHANGED out
  /\ UNCHANGED <<labels, assignees, prOpen, ref, snap, todo, failed, hbPr, claimed, died, cleared>>

HandBackDone(r) ==
  /\ pc[r] = "hb edit" /\ todo[r] = {}
  /\ pc' = [pc EXCEPT ![r] = "drop"]
  /\ out' = [out EXCEPT ![r] = IF failed[r] THEN "hand-back failed" ELSE "handed back"]
  /\ UNCHANGED <<labels, assignees, prOpen, ref, snap, todo, failed, hbPr, claimed, died, cleared>>

\* One of handBack()'s reads fails: "Reset it by hand". The Claim is still dropped.
HandBackReadFails(r) ==
  /\ HandBackCanFail
  /\ pc[r] \in {"hb labels", "hb read"}
  /\ pc' = [pc EXCEPT ![r] = "drop"]
  /\ out' = [out EXCEPT ![r] = "hand-back failed"]
  /\ UNCHANGED <<labels, assignees, prOpen, ref, snap, todo, failed, hbPr, claimed, died, cleared>>

\* The last call of every outcome: delete the ref. If the delete fails, the Claim
\* may be left stale.
Drop(r) ==
  /\ pc[r] = "drop"
  /\ \/ ref' = "free"
     \/ RefCanFail /\ ref' = ref
  /\ pc' = [pc EXCEPT ![r] = out[r]]
  /\ UNCHANGED <<labels, assignees, prOpen, snap, todo, failed, hbPr, claimed, out, died, cleared>>

\* The Frontend's Hand-back, after the factory dropped the Claim: "fe read" and
\* "fe edit" through EditReads and CallLands, then this.
FrontendDone(r) ==
  /\ pc[r] = "fe edit" /\ todo[r] = {}
  /\ LET end == IF failed[r] THEN "fe failed" ELSE "fe handed back" IN
     IF "frontend hands back inside the Claim" \in Amend
       THEN pc' = [pc EXCEPT ![r] = "drop"] /\ out' = [out EXCEPT ![r] = end]  \* the drop is its --clear-claim
       ELSE pc' = [pc EXCEPT ![r] = end] /\ UNCHANGED out
  /\ UNCHANGED <<labels, assignees, prOpen, ref, snap, todo, failed, hbPr, claimed, died, cleared>>

--------------------------------------------------------------------------------
(* A dead run, and what a Frontend or a dev does about it.                     *)

\* Killed while it holds the Claim: its calls not yet made are never made. A run
\* that already opened its PR keeps the issue.
Dies(r) ==
  /\ CanDie /\ ref = r /\ ~died[r]
  /\ pc[r] \in {"gate2", "claim read", "claim edit", "agent", "failed", "block read", "block edit",
                "hb labels", "hb read", "hb edit", "drop"}
  /\ ~(pc[r] = "drop" /\ out[r] \in {"fe handed back", "fe failed"})  \* the factory has exited
  /\ died' = [died EXCEPT ![r] = TRUE]
  /\ claimed' = [claimed EXCEPT ![r] = pc[r] = "drop" /\ out[r] = "pr opened"]
  /\ todo' = [todo EXCEPT ![r] = {}]
  /\ pc' = [pc EXCEPT ![r] = "dead"]
  /\ UNCHANGED <<labels, assignees, prOpen, ref, snap, failed, hbPr, out, cleared>>

\* --clear-claim: deletes the ref, whoever holds it, and edits nothing. The last
\* step after the Hand-back below, as #99 decided, unless ClearFirst.
Clears(r) ==
  /\ died[r] /\ ~cleared[r]
  /\ ClearFirst \/ pc[r] = "recovered"
  /\ ref' = "free"
  /\ cleared' = [cleared EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<labels, assignees, prOpen, pc, snap, todo, failed, hbPr, claimed, out, died>>

\* One Hand-back for the dead run, as `gh issue edit` makes it: a Frontend's (to
\* ready-for-human) or a dev's reset (to ready-for-agent). None when there is nothing to fix.
RecoveryReads(r) ==
  /\ pc[r] = "dead"
  /\ IF NothingToFix
       THEN /\ pc' = [pc EXCEPT ![r] = "recovered"]
            /\ UNCHANGED <<snap, todo>>
       ELSE /\ pc' = [pc EXCEPT ![r] = "rec edit"]
            /\ snap' = [snap EXCEPT ![r] = assignees]
            /\ \E edit \in {HandBackEdit, BlockEdit} : todo' = [todo EXCEPT ![r] = edit]
  /\ UNCHANGED <<labels, assignees, prOpen, ref, failed, hbPr, claimed, out, died, cleared>>

RecoveryDone(r) ==
  /\ pc[r] = "rec edit" /\ todo[r] = {}
  /\ pc' = [pc EXCEPT ![r] = "recovered"]
  /\ UNCHANGED <<labels, assignees, prOpen, ref, snap, todo, failed, hbPr, claimed, out, died, cleared>>

AllEnded == \A r \in Runs : pc[r] \in Ended /\ (died[r] => cleared[r])
Finished == AllEnded /\ UNCHANGED vars

Init ==
  /\ labels = {"ready-for-agent"}
  /\ assignees = {}
  /\ prOpen = FALSE
  /\ ref = "free"
  /\ pc = [r \in Runs |-> "gate"]
  /\ snap = [r \in Runs |-> {}]
  /\ todo = [r \in Runs |-> {}]
  /\ failed = [r \in Runs |-> FALSE]
  /\ hbPr = [r \in Runs |-> FALSE]
  /\ claimed = [r \in Runs |-> FALSE]
  /\ out = [r \in Runs |-> "refused"]
  /\ died = [r \in Runs |-> FALSE]
  /\ cleared = [r \in Runs |-> FALSE]

Calls == ClaimEdit \cup HandBackEdit \cup BlockEdit

Next ==
  \/ \E r \in Runs : Gate(r)
  \/ \E r \in Runs : Take(r)
  \/ \E r \in Runs : Gate2(r)
  \/ \E r \in Runs : EditReads(r)
  \/ \E r \in Runs, call \in Calls : CallLands(r, call)
  \/ \E r \in Runs, call \in Calls : CallFails(r, call)
  \/ \E r \in Runs : ClaimDone(r)
  \/ \E r \in Runs : AgentOpensPr(r)
  \/ \E r \in Runs : AgentBlocks(r)
  \/ \E r \in Runs : BlockDone(r)
  \/ \E r \in Runs : Fails(r)
  \/ \E r \in Runs : HandBackReadsLabels(r)
  \/ \E r \in Runs : HandBackDone(r)
  \/ \E r \in Runs : HandBackReadFails(r)
  \/ \E r \in Runs : Drop(r)
  \/ \E r \in Runs : FrontendDone(r)
  \/ \E r \in Runs : Dies(r)
  \/ \E r \in Runs : Clears(r)
  \/ \E r \in Runs : RecoveryReads(r)
  \/ \E r \in Runs : RecoveryDone(r)
  \/ Finished

Spec == Init /\ [][Next]_vars

--------------------------------------------------------------------------------
(* The rules. The first three are the ones on main, word for word.             *)

\* No two runs hold a claim on the issue at once: two agents would work it.
NoDoubleClaim == Cardinality({r \in Runs : claimed[r]}) <= 1

\* Once every run has ended and no PR is open, the issue is not left claimed:
\* nobody is working it, and the Claim Gate refuses it for ever.
NoStuckClaim == (AllEnded /\ ~prOpen) => (assignees = {} /\ "agent:working" \notin labels)

\* ...and it is back in a queue: the Claim Gate's, or a human's if the agent was blocked.
BackInAQueue == (AllEnded /\ ~prOpen) => ("ready-for-agent" \in labels \/ "ready-for-human" \in labels)

\* New with the Claim: once every run has ended, no Claim is left. A stale one
\* refuses every later run until --clear-claim.
NoStaleClaim == AllEnded => ref = "free"
================================================================================
