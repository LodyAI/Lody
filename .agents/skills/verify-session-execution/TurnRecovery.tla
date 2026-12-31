---- MODULE TurnRecovery ----
EXTENDS Naturals
\* One request after a possible Stop, one handoff, an optional second
\* acceptance and one process loss. No provider or network fairness.
CONSTANTS TrustStash, TrustOldCut, SkipFlush, IgnoreRejection, LoseTail, ReplaySteer, IgnoreIntent, SkipSealed
VARIABLES wake, primary, activationWrite, rpcResult, pc, transfer, written, verdict, ledger, result
vars == <<wake, primary, activationWrite, rpcResult, pc, transfer, written, verdict, ledger, result>>
\* "changed" means another Stop committed between membership and admission.
Init == /\ wake = "none"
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
         /\ UNCHANGED <<wake, primary, activationWrite, transfer, written, verdict, ledger, result>>
\* Only an activation installs a wait on the otherwise idle receiver. A
\* changed boundary needs a fresh classification, never the original answer.
Recheck == /\ pc = "watch"
           /\ primary' \in (IF primary = "prior" THEN {"prior"} ELSE {"prior","later"})
           /\ pc' = IF primary' = "later" THEN "running" ELSE "stopped"
           /\ UNCHANGED <<wake, activationWrite, rpcResult, transfer, written, verdict, ledger, result>>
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
         /\ UNCHANGED <<wake, primary, activationWrite, rpcResult, pc, written, verdict, result>>
\* ACP has observed output. Its persisted prefix may still be empty.
Returned == /\ pc = "running" /\ transfer \in {"A","published"}
            /\ pc' = "flushing" /\ written' \in 0..1
            /\ verdict' = IF SkipFlush THEN "handled" ELSE "none"
            /\ UNCHANGED <<wake, primary, activationWrite, rpcResult, transfer, ledger, result>>
Drain == /\ pc = "flushing"
         /\ pc' \in {"committed","lost-ack","exhausted","rejected"}
         /\ written' = IF pc' \in {"committed","lost-ack"} THEN 2 ELSE written
         /\ UNCHANGED <<wake, primary, activationWrite, rpcResult, transfer, verdict, ledger, result>>
\* Retry uses the same operation IDs, so a lost reply cannot append twice.
Retry == /\ pc = "lost-ack" /\ pc' = "committed"
         /\ UNCHANGED <<wake, primary, activationWrite, rpcResult, transfer, written, verdict, ledger, result>>
Decide == /\ pc \in {"committed","exhausted","rejected"}
          /\ pc' = "decided"
          /\ verdict' = IF pc = "committed" \/ (IgnoreRejection /\ pc = "rejected")
                        THEN "handled" ELSE "failed"
          /\ UNCHANGED <<wake, primary, activationWrite, rpcResult, transfer, written, ledger, result>>
\* No live cleanup, provider callback, in-memory output or mandatory Stop.
\* A published owner may still see a newer request or a Stop on startup.
Crash == /\ pc \in {"running","flushing","committed","lost-ack","exhausted","rejected","decided"}
         /\ pc' = "reopened"
         /\ wake' \in (IF transfer \in {"published","next-accepted"} /\ verdict = "none"
                       THEN {"owner","newer","pending-stop","stop"} ELSE {"none"})
         /\ UNCHANGED <<primary, activationWrite, rpcResult, transfer, written, verdict, ledger, result>>
\* Queue reads can suspend local repair. Only a request for this reply
\* can revoke the right to continue while those reads are outstanding.
Intent == /\ pc = "recovered" /\ wake = "owner"
          /\ wake' \in {"newer","pending-stop","stale"}
          /\ UNCHANGED <<primary, activationWrite, rpcResult, pc, transfer, written, verdict, ledger, result>>
ApplyStop == /\ pc \in {"reopened","recovered"} /\ wake = "pending-stop"
             /\ wake' = "stop"
             /\ UNCHANGED <<primary, activationWrite, rpcResult, pc, transfer, written, verdict, ledger, result>>
Recover == /\ pc = "reopened"
           /\ ~(LoseTail /\ transfer = "published" /\ verdict = "none")
           /\ pc' = CASE ReplaySteer /\ ledger = "applied" -> "replayed"
                         [] transfer = "A" /\ verdict = "none" -> "ordinary"
                         [] OTHER -> "recovered"
           /\ verdict' = IF verdict = "none" /\ transfer # "A" THEN "canceled" ELSE verdict
           /\ UNCHANGED <<wake, primary, activationWrite, rpcResult, transfer, written, ledger, result>>
\* Without an adopted edge, B can retire but does not answer for A.
\* Only an interrupted published owner may issue a new system continuation.
Repair == /\ pc \in {"decided","recovered"}
          /\ pc' = IF wake = "owner" \/
                      (IF IgnoreIntent THEN wake = "pending-stop" ELSE wake = "stale")
                   THEN "continued" ELSE "done"
          /\ ledger' = IF ledger = "applied" /\ ~(SkipSealed /\ transfer = "next-accepted")
                       THEN verdict ELSE ledger
          /\ result' = IF transfer = "accepted" THEN "active" ELSE verdict
          /\ UNCHANGED <<wake, primary, activationWrite, rpcResult, transfer, written, verdict>>
Next == Offer \/ Recheck \/ Steer \/ Returned \/ Drain \/ Retry \/ Decide \/ Crash \/ Intent \/ ApplyStop \/ Recover \/ Repair \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars
FairSpec == Spec /\ WF_vars(Offer) /\ WF_vars(Recover) /\ WF_vars(Repair)
AckOwnsDelivery == pc # "stranded" /\ (pc = "watch" => rpcResult = "error")
CurrentBoundary == pc = "running" => CanAdmit
CompleteOutput == (verdict = "handled" \/ result = "handled") => written = 2
NoReplay == pc # "replayed"
Settled == pc \in {"done", "continued"}
SteerOutcome == Settled /\ transfer # "A" => ledger = verdict /\ verdict # "none"
UserWins == Settled => ((pc = "continued") <=> (wake \in {"owner","stale"}))
RestartSettles == (pc = "reopened" /\ transfer # "A") ~> Settled
ConfirmedSurvives == (verdict = "handled") ~> (result = "handled")
====
