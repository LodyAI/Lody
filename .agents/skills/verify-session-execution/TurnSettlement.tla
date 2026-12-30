---- MODULE TurnSettlement ----
\* One already bound input and reply. A stalled projection never recovers in
\* this run. Only the control store and exact-ID history lane are available.
CONSTANTS RequireIndexForStop, RequireIndexForRepair, ReplaceOutcome, ClearNewer, OverwriteTerminal
VARIABLES prior, projection, stop, callback, first, receipt, released, terminal, newer, cleared, retry
vars == <<prior, projection, stop, callback, first, receipt, released, terminal, newer, cleared, retry>>
Replies == {"handled", "failed", "delivery_unknown"}
Outcomes == Replies \cup {"canceled"}
TypeOK == /\ prior \in Outcomes \cup {"none"}
          /\ projection \in {"ready", "failed", "blocked"}
          /\ stop \in {"none", "requested", "paused", "signaled"}
          /\ callback \in BOOLEAN /\ released \in BOOLEAN /\ retry \in BOOLEAN
          /\ first \in Outcomes \cup {"none"} /\ receipt \in Outcomes \cup {"none"}
          /\ terminal \in Outcomes \cup {"none"}
          /\ newer \in BOOLEAN /\ cleared \in BOOLEAN
\* A terminal primary can arrive independently of the host's execution
\* decision. terminal records the resolved history after the writer runs.
Init == /\ prior \in Outcomes \cup {"none"}
        /\ projection \in {"ready", "failed", "blocked"}
        /\ stop = "none" /\ callback = FALSE /\ released = FALSE /\ retry = FALSE
        /\ first = "none" /\ receipt = "none" /\ terminal = "none"
        /\ newer \in BOOLEAN /\ cleared = FALSE
\* first is a history variable, never read by the implementation.
Choose(outcome) ==
    /\ first' = IF first = "none" THEN outcome ELSE first
    /\ receipt' = IF receipt = "none" \/ ReplaceOutcome THEN outcome ELSE receipt
RequestStop ==
    /\ stop = "none" /\ ~released
    /\ stop' = "requested"
    /\ UNCHANGED <<prior, projection, callback, first, receipt, released, terminal, newer, cleared, retry>>
\* SQLite pause and the conditional verdict share one transaction. If the
\* execution was already released, only its prior verdict can be authoritative.
Pause ==
    /\ stop = "requested" /\ (~RequireIndexForStop \/ projection = "ready")
    /\ stop' = "paused"
    /\ IF released THEN UNCHANGED <<first, receipt>> ELSE Choose("canceled")
    /\ UNCHANGED <<prior, projection, callback, released, terminal, newer, cleared, retry>>
Signal ==
    /\ stop = "paused" /\ ~released
    /\ stop' = "signaled"
    /\ UNCHANGED <<prior, projection, callback, first, receipt, released, terminal, newer, cleared, retry>>
\* A non-cooperative Agent need never return. A callback can race a Stop.
Reply ==
    /\ ~released /\ ~callback
    /\ callback' = TRUE
    /\ \E outcome \in Replies : Choose(outcome)
    /\ UNCHANGED <<prior, projection, stop, released, terminal, newer, cleared, retry>>
\* Normal release or safe owner handoff after a decision. Without a reply
\* the active host needs its cancellation signal to start bounded teardown.
Release ==
    /\ ~released /\ receipt # "none" /\ (callback \/ stop = "signaled")
    /\ released' = TRUE
    /\ UNCHANGED <<prior, projection, stop, callback, first, receipt, terminal, newer, cleared, retry>>
CanRepair == released /\ receipt # "none" /\ terminal = "none"
             /\ (~RequireIndexForRepair \/ projection = "ready")
FailWrite ==
    /\ CanRepair /\ ~retry
    /\ retry' = TRUE
    /\ UNCHANGED <<prior, projection, stop, callback, first, receipt, released, terminal, newer, cleared>>
Repair ==
    /\ CanRepair
    /\ terminal' = IF prior = "none" \/ OverwriteTerminal THEN receipt ELSE prior
    /\ UNCHANGED <<prior, projection, stop, callback, first, receipt, released, newer, cleared, retry>>
ClearClaim ==
    /\ terminal # "none" /\ ~cleared /\ (~newer \/ ClearNewer)
    /\ cleared' = TRUE
    /\ UNCHANGED <<prior, projection, stop, callback, first, receipt, released, terminal, newer, retry>>
Ack ==
    /\ receipt # "none" /\ terminal # "none" /\ (cleared \/ newer)
    /\ receipt' = "none"
    /\ UNCHANGED <<prior, projection, stop, callback, first, released, terminal, newer, cleared, retry>>
Done == released /\ receipt = "none" /\ stop # "requested" /\ UNCHANGED vars
Next == RequestStop \/ Pause \/ Signal \/ Reply \/ Release \/ FailWrite \/ Repair
        \/ ClearClaim \/ Ack \/ Done
Spec == Init /\ [][Next]_vars
FairSpec == Spec /\ WF_vars(Pause) /\ WF_vars(Signal) /\ WF_vars(Release)
                 /\ WF_vars(Repair) /\ WF_vars(ClearClaim) /\ WF_vars(Ack)
FirstOutcomeWins == /\ receipt # "none" => receipt = first
                    /\ terminal # "none" /\ prior = "none" => terminal = first
PreserveTerminal == terminal # "none" /\ prior # "none" => terminal = prior
EvidenceRetained == first # "none" /\ receipt = "none" => (terminal = (IF prior = "none" THEN first ELSE prior) /\ (newer \/ cleared))
PreserveSuccessor == newer => ~cleared
Settled == released /\ terminal # "none" /\ receipt = "none" /\ (newer \/ cleared)
StopSettles == (stop = "requested") ~> (stop \in {"paused", "signaled"} /\ Settled)
DecisionSettles == (first # "none") ~> Settled
====
