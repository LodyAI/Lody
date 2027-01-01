---- MODULE TurnRecovery ----
EXTENDS Naturals
\* One request after a possible Stop, one handoff, an optional second
\* acceptance and a second loss during repair. No network fairness.
CONSTANTS TrustStash, TrustOldCut, SkipFlush, IgnoreRejection, LoseTail, ReplaySteer, IgnoreIntent, SkipSealed,
          TrustPlan, SkipSavedStop, SkipStartCheck, LoseInheritedStop,
          ForgetCause, DropLateInput, RewriteSaved, DropLink, KeepOrphan,
          RetireFirst, SplitRetirement
VARIABLES wake, primary, activationWrite, rpcResult, pc, transfer, written, verdict, ledger, result
VARIABLES link, resume, retried, copies
recovery == <<resume, retried, copies>>
vars == <<link, recovery, wake, primary, activationWrite, rpcResult, pc, transfer, written, verdict, ledger, result>>
\* "changed" means another Stop committed between membership and admission.
Init == /\ link = "absent" /\ resume = FALSE /\ retried = FALSE /\ copies = 0
        /\ wake = "none"
        /\ primary \in {"no-stop", "prior", "missing", "later", "changed"}
        /\ activationWrite \in {"saved", "failed"} /\ rpcResult = "waiting" /\ pc = "offer"
        /\ transfer = "A" /\ written = 0 /\ verdict = "none" /\ ledger = "none"
        /\ result = "active"
CanAdmit == primary \in {"no-stop", "later"}
Offer == /\ pc = "offer"
         /\ LET admitted == CanAdmit \/ (TrustOldCut /\ primary = "changed")
            IN /\ rpcResult' = IF admitted \/ TrustStash THEN "accepted" ELSE "error"
               /\ pc' = IF admitted THEN "running"
                        ELSE IF activationWrite = "saved" THEN "watch"
                        ELSE IF rpcResult' = "accepted" THEN "stranded" ELSE "send-error"
         /\ UNCHANGED <<link, recovery, wake, primary, activationWrite, transfer, written, verdict, ledger, result>>
\* Only an activation installs a wait on the otherwise idle receiver. A
\* changed boundary needs a fresh classification, never the original answer.
Recheck == /\ pc = "watch"
           /\ primary' \in (IF primary = "prior" THEN {"prior"} ELSE {"prior","later"})
           /\ pc' = IF primary' = "later" THEN "running" ELSE "stopped"
           /\ UNCHANGED <<link, recovery, wake, activationWrite, rpcResult, transfer, written, verdict, ledger, result>>
\* ACK is durable before adoption. Only adoption creates A -> B and a
\* submitted B binding. Publication moves the claim and opens the reply.
\* In next-accepted, C was accepted but only B was adopted. The ledger
\* tracks the latest acceptance. Recovery may close B before retiring C.
Steer == /\ pc = "running" /\ transfer # "next-accepted"
         /\ transfer' = CASE transfer = "A" -> "accepted"
                          [] transfer = "accepted" -> "adopted"
                          [] transfer = "adopted" -> "published"
                          [] OTHER -> "next-accepted"
         /\ ledger' = "applied"
         /\ UNCHANGED <<link, recovery, wake, primary, activationWrite, rpcResult, pc, written, verdict, result>>
\* A failed open or expired gate leaves ACP to create its target.
\* Legacy prefixes already on disk can lack the link to the input.
Returned == /\ pc = "running" /\ transfer \in {"A","published"}
            /\ pc' = "flushing" /\ written' \in 0..1
            /\ link' \in (IF written' = 0 THEN {"bound","absent"} ELSE {"bound","legacy"})
            /\ verdict' = IF SkipFlush THEN "handled" ELSE "none"
            /\ UNCHANGED <<recovery, wake, primary, activationWrite, rpcResult, transfer, ledger, result>>
Drain == /\ pc = "flushing"
         /\ pc' \in {"committed","lost-ack","exhausted","rejected"}
         /\ written' = IF pc' \in {"committed","lost-ack"} THEN 2 ELSE written
         /\ link' = IF written' = 2 /\ link = "absent" /\ ~DropLink THEN "bound" ELSE link
         /\ UNCHANGED <<recovery, wake, primary, activationWrite, rpcResult, transfer, verdict, ledger, result>>
\* Retry uses the same operation IDs, so a lost reply cannot append twice.
Retry == /\ pc = "lost-ack" /\ pc' = "committed"
         /\ UNCHANGED <<link, recovery, wake, primary, activationWrite, rpcResult, transfer, written, verdict, ledger, result>>
Decide == /\ pc \in {"committed","exhausted","rejected"}
          /\ pc' = "decided"
          /\ verdict' = IF pc = "committed" \/ (IgnoreRejection /\ pc = "rejected")
                        THEN "handled" ELSE "failed"
          /\ UNCHANGED <<link, recovery, wake, primary, activationWrite, rpcResult, transfer, written, ledger, result>>
\* No live cleanup, provider callback, in-memory output or mandatory Stop.
\* Local ordinary claims and published handoffs can both authorize recovery.
Interrupted == transfer \in {"A","published","next-accepted"} /\ verdict = "none"
Crash == /\ pc \in {"running","flushing","committed","lost-ack","exhausted","rejected","decided"}
         /\ pc' = "reopened"
         /\ wake' \in (IF Interrupted
                       THEN {"owner","newer","pending-stop","stop"} ELSE {"none"})
         /\ UNCHANGED <<link, recovery, primary, activationWrite, rpcResult, transfer, written, verdict, ledger, result>>
\* A user request can win at any suspension point. A marker seen before
\* planning is enough. Later Stop and RPC races linearize in the Inbox.
Planning == {"waiting","recovered"}
Dispatching == {"planned","written","admitted"}
fixed == <<primary, activationWrite, rpcResult, transfer, written>>
snapshot == <<link, fixed, verdict, ledger, result>>
Intent == /\ pc \in Planning \cup Dispatching /\ wake \in {"owner","stale"}
          /\ wake' \in (IF pc \in Planning THEN {"newer","pending-stop","stale"}
                         ELSE {"newer","stop","stale"})
          /\ UNCHANGED <<pc, recovery, snapshot>>
ApplyStop == /\ pc \in {"reopened","written"} \cup Planning /\ wake = "pending-stop"
             /\ wake' = "stop"
             /\ UNCHANGED <<pc, recovery, snapshot>>
\* Commit the cause with the canceled verdict. A missing handoff input
\* may remain missing forever, even after its claim has been retired.
Recover == /\ pc = "reopened"
           /\ ~(LoseTail /\ transfer = "published" /\ verdict = "none")
           /\ resume' = Interrupted
           /\ pc' \in CASE ReplaySteer /\ ledger = "applied" -> {"replayed"}
                          [] resume' /\ transfer # "A" -> {"waiting","recovered"}
                          [] OTHER -> {"recovered"}
           /\ verdict' = IF verdict = "none" /\ transfer # "A" THEN "canceled" ELSE verdict
           /\ UNCHANGED <<wake, fixed, ledger, result, link, retried, copies>>
Arrive == /\ pc = "waiting" /\ pc' = "recovered"
          /\ resume' = (resume /\ ~DropLateInput)
          /\ UNCHANGED <<wake, retried, copies, snapshot>>
\* A handoff has a durable interruption receipt. An ordinary turn has
\* only its claim until the continuation commits. Its stable ID survives
\* a lost receipt or a crash between saving the primary and activation.
Reopen == /\ pc \in {"recovered","planned","written"} /\ resume /\ ~retried
          /\ pc' = "recovered" /\ retried' = TRUE
          /\ resume' = IF transfer = "A" THEN verdict = "none" ELSE ~ForgetCause
          /\ UNCHANGED <<wake, copies, snapshot>>
Eligible == wake \in {"owner","stale"}
Repair == /\ pc \in {"decided","recovered"}
          /\ pc' = CASE copies = 1 /\ ~RewriteSaved -> "written"
                        [] resume /\ (Eligible \/ (IgnoreIntent /\ wake = "pending-stop")) -> "planned"
                        [] OTHER -> "done"
          /\ ledger' = IF ledger = "applied" /\ ~(SkipSealed /\ transfer = "next-accepted")
                       THEN verdict ELSE ledger
          /\ link' = IF link = "legacy" /\ ~KeepOrphan THEN "bound" ELSE link
          /\ verdict' = IF Interrupted /\ transfer = "A" /\ (pc' = "done" \/ RetireFirst)
                        THEN "canceled" ELSE verdict
          /\ result' = IF transfer = "accepted" \/ verdict' = "none" THEN "active" ELSE verdict'
          /\ UNCHANGED <<wake, fixed, recovery>>
Write == /\ pc = "planned" /\ pc' = "written" /\ copies' = copies + 1
         /\ UNCHANGED <<wake, resume, retried, snapshot>>
\* A bound ordinary input and its original reply retire as one pair.
\* TurnSettlement refines the retained decision and primary repair here.
Retire == /\ pc = "written" /\ transfer = "A" /\ verdict = "none"
          /\ verdict' = "canceled"
          /\ result' = IF SplitRetirement THEN "active" ELSE "canceled"
          /\ UNCHANGED <<pc, wake, recovery, link, fixed, ledger>>
\* An input written after Stop cannot lift it. The eligibility sampled
\* here records the admission decision, not permission to start later.
InboxAllows == wake \notin {"newer","stop"}
\* A saved primary can be found before the startup Stop reaches SQLite.
\* Check its source marker too, without holding admission while waiting.
Admit == /\ pc = "written" /\ verdict # "none"
         /\ (wake # "pending-stop" \/ IgnoreIntent \/ (SkipSavedStop /\ retried))
         /\ resume' = InboxAllows
         /\ pc' = IF resume' \/ TrustPlan THEN "admitted" ELSE "done"
         /\ UNCHANGED <<wake, retried, copies, snapshot>>
Submit == /\ pc = "admitted"
          /\ pc' = IF InboxAllows \/ SkipStartCheck \/ (LoseInheritedStop /\ wake = "stop")
                   THEN "continued" ELSE "done"
          /\ UNCHANGED <<wake, recovery, snapshot>>
Dispatch == Write \/ Retire \/ Admit \/ Submit
Next == Offer \/ Recheck \/ Steer \/ Returned \/ Drain \/ Retry \/ Decide \/ Crash
        \/ Intent \/ ApplyStop \/ Recover \/ Arrive \/ Reopen \/ Repair \/ Dispatch \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars
FairSpec == Spec /\ WF_vars(Offer) /\ WF_vars(Recover) /\ WF_vars(Repair)
                 /\ WF_vars(ApplyStop) /\ WF_vars(Dispatch)
AckOwnsDelivery == pc # "stranded" /\ (pc = "watch" => rpcResult = "error")
CurrentBoundary == pc = "running" => CanAdmit
CompleteOutput == (verdict = "handled" \/ result = "handled") => written = 2
FirstWriteLinked == written > 0 => link # "absent"
AnswerLinked == result = "handled" => link = "bound"
NoReplay == pc # "replayed" /\ copies <= 1
Settled == pc \in {"done", "continued"}
SteerOutcome == Settled /\ transfer # "A" => ledger = verdict /\ verdict # "none"
AdmissionCurrent == pc = "admitted" => resume
UserWins == Settled => ((pc = "continued") <=> Eligible)
OrdinaryClosed == Settled /\ transfer = "A" /\ verdict = "canceled" => result = "canceled"
RestartSettles == /\ (pc = "reopened") ~> (pc = "waiting" \/ Settled)
                  /\ (pc = "recovered") ~> Settled
ConfirmedSurvives == (verdict = "handled") ~> (result = "handled" /\ link = "bound")
====
