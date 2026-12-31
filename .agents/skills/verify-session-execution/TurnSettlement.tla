---- MODULE TurnSettlement ----
\* One exact repair obligation (bound execution or an identified orphan).
\* A stalled projection never recovers. Either primary may arrive late.
\* Only persistent state survives a failed write or a lost acknowledgement.
CONSTANTS SkipRetirement, IgnoreRetained, EarlyAck, RequireIndexForStop, RequireIndexForRepair, ReplaceOutcome, ClearNewer, OverwriteTerminal, SplitIdle, DropSteer
VARIABLES prior, projection, stop, callback, first, receipt, released, terminal, newer, cleared, retry, sealed, pointer, notice, idle, steer
vars == <<prior, projection, stop, callback, first, receipt, released, terminal, newer, cleared, retry, sealed, pointer, notice, idle, steer>>
Replies == {"handled", "failed", "delivery_unknown"}
Outcomes == Replies \cup {"canceled"}
TypeOK == /\ prior \in Outcomes \cup {"none", "absent"}
          /\ projection \in {"ready", "failed", "blocked"}
          /\ stop \in {"none", "requested", "paused", "signaled"}
          /\ callback \in BOOLEAN /\ released \in BOOLEAN /\ retry \in BOOLEAN
          /\ first \in Outcomes \cup {"none"} /\ receipt \in Outcomes \cup {"none"}
          /\ terminal \in Outcomes \cup {"none"}
          /\ newer \in BOOLEAN /\ cleared \in BOOLEAN /\ idle \in BOOLEAN
          /\ steer \in Outcomes \cup {"none","processing"}
          /\ sealed \in {"absent","open","closed"} /\ notice \in BOOLEAN
          /\ pointer \in {"none", "failed", "ok", "successor"}
\* A terminal primary can arrive independently of the host's execution
\* decision. terminal records the resolved history after the writer runs.
Init == /\ prior \in Outcomes \cup {"none", "absent"}
        /\ projection \in {"ready", "failed", "blocked"}
        /\ stop = "none" /\ callback = FALSE /\ released = FALSE /\ retry = FALSE
        /\ first = "none" /\ receipt = "none" /\ terminal = "none"
        /\ newer = FALSE /\ cleared = FALSE /\ idle = FALSE
        /\ steer \in {"none","processing"}
        /\ sealed \in {"absent","open"} /\ pointer = "none" /\ notice = FALSE
\* first is a history variable, never read by the implementation.
Choose(outcome) ==
    /\ first' = IF first = "none" THEN outcome ELSE first
    /\ receipt' = IF receipt = "none" \/ ReplaceOutcome THEN outcome ELSE receipt
RequestStop ==
    /\ stop = "none" /\ ~released
    /\ stop' = "requested"
    /\ UNCHANGED <<prior, projection, callback, first, receipt, released, terminal, newer, cleared, retry, sealed, pointer, notice, idle, steer>>
\* SQLite pause and the conditional verdict share one transaction. If the
\* execution was already released, only its prior verdict can be authoritative.
Pause ==
    /\ stop = "requested" /\ (~RequireIndexForStop \/ projection = "ready")
    /\ stop' = "paused"
    /\ IF released THEN UNCHANGED <<first, receipt>> ELSE Choose("canceled")
    /\ UNCHANGED <<prior, projection, callback, released, terminal, newer, cleared, retry, sealed, pointer, notice, idle, steer>>
Signal ==
    /\ stop = "paused" /\ ~released
    /\ stop' = "signaled"
    /\ UNCHANGED <<prior, projection, callback, first, receipt, released, terminal, newer, cleared, retry, sealed, pointer, notice, idle, steer>>
\* A non-cooperative Agent need never return. A callback can race a Stop.
Reply ==
    /\ ~released /\ ~callback
    /\ callback' = TRUE
    /\ \E outcome \in Replies : Choose(outcome)
    /\ UNCHANGED <<prior, projection, stop, released, terminal, newer, cleared, retry, sealed, pointer, notice, idle, steer>>
\* Normal release or safe owner handoff after a decision. Without a reply
\* the active host needs its cancellation signal to start bounded teardown.
Release ==
    /\ ~released /\ receipt # "none" /\ (callback \/ stop = "signaled")
    /\ released' = TRUE
    /\ UNCHANGED <<prior, projection, stop, callback, first, receipt, terminal, newer, cleared, retry, sealed, pointer, notice, idle, steer>>
CanRepair == (released \/ callback \/ stop = "signaled") /\ receipt # "none" /\ (~RequireIndexForRepair \/ projection = "ready")
\* Crash/reopen or lost write receipt at any durable boundary. A retry
\* reobserves the same store, with no in-memory flags to reconstruct.
FailWrite ==
    /\ CanRepair /\ ~retry
    /\ retry' = TRUE
    /\ UNCHANGED <<prior, projection, stop, callback, first, receipt, released, terminal, newer, cleared, sealed, pointer, notice, idle, steer>>
Arrive ==
    /\ prior = "absent" /\ prior' \in Outcomes \cup {"none"}
    /\ UNCHANGED <<projection, stop, callback, first, receipt, released, terminal, newer, cleared, retry, sealed, pointer, notice, idle, steer>>
ReplyArrives ==
    /\ sealed = "absent" /\ sealed' = "open"
    /\ UNCHANGED <<prior, projection, stop, callback, first, receipt, released, terminal, newer, cleared, retry, pointer, notice, idle, steer>>
Repair ==
    /\ CanRepair /\ terminal = "none" /\ prior # "absent"
    /\ terminal' = IF prior = "none" \/ OverwriteTerminal THEN receipt ELSE prior
    /\ UNCHANGED <<prior, projection, stop, callback, first, receipt, released, newer, cleared, retry, sealed, pointer, notice, idle, steer>>
Seal ==
    /\ CanRepair /\ sealed = "open" /\ sealed' = "closed"
    /\ UNCHANGED <<prior, projection, stop, callback, first, receipt, released, terminal, newer, cleared, retry, pointer, notice, idle, steer>>
\* A later owner takes the slot between arbitrary writes. The old claim
\* can no longer affect the new owner's pointers.
TakeOver ==
    /\ released /\ ~newer /\ newer' = TRUE /\ pointer' = "successor" /\ cleared' = FALSE /\ idle' = FALSE
    /\ UNCHANGED <<prior, projection, stop, callback, first, receipt, released, terminal, retry, sealed, notice, steer>>
Display(status) == IF status = "failed" THEN "failed" ELSE "ok"
Expected == Display(IF terminal = "none" THEN receipt ELSE terminal)
Retire ==
    /\ CanRepair /\ (~newer \/ ClearNewer)
    /\ terminal # "none" \/ prior = "absent"
    /\ ~cleared \/ pointer # Expected
    /\ cleared' = TRUE /\ idle' = ~SplitIdle
    /\ pointer' = IF IgnoreRetained THEN Display(receipt) ELSE Expected
    /\ UNCHANGED <<prior, projection, stop, callback, first, receipt, released, terminal, newer, retry, sealed, notice, steer>>
ProjectSteer ==
    /\ CanRepair /\ terminal # "none" /\ steer = "processing" /\ steer' = terminal
    /\ UNCHANGED <<prior, projection, stop, callback, first, receipt, released, terminal, newer, cleared, retry, sealed, pointer, notice, idle>>
NeedsNotice == terminal = receipt /\ receipt \in {"failed","delivery_unknown"}
Notify ==
    /\ CanRepair /\ NeedsNotice /\ ~notice /\ notice' = TRUE
    /\ UNCHANGED <<prior, projection, stop, callback, first, receipt, released, terminal, newer, cleared, retry, sealed, pointer, idle, steer>>
Ack ==
    /\ released /\ CanRepair /\ terminal # "none"
    /\ DropSteer \/ steer = "none" \/ steer = terminal
    /\ EarlyAck \/ (sealed = "closed" /\ (notice \/ ~NeedsNotice)
                     /\ (newer \/ (SkipRetirement /\ retry) \/ (cleared /\ (IgnoreRetained \/ pointer = Expected))))
    /\ receipt' = "none"
    /\ UNCHANGED <<prior, projection, stop, callback, first, released, terminal, newer, cleared, retry, sealed, pointer, notice, idle, steer>>
Done == released /\ receipt = "none" /\ stop # "requested" /\ UNCHANGED vars
Next == RequestStop \/ Pause \/ Signal \/ Reply \/ Release \/ FailWrite \/ Arrive \/ ReplyArrives
        \/ Repair \/ Seal \/ Retire \/ ProjectSteer \/ Notify \/ TakeOver \/ Ack \/ Done
Spec == Init /\ [][Next]_vars
FairSpec == Spec /\ WF_vars(Pause) /\ WF_vars(Signal) /\ WF_vars(Release)
                 /\ WF_vars(Repair) /\ WF_vars(Seal) /\ WF_vars(Retire) /\ WF_vars(ProjectSteer) /\ WF_vars(Notify) /\ WF_vars(Ack)
FirstOutcomeWins == /\ receipt # "none" => receipt = first
                    /\ terminal # "none" /\ prior = "none" => terminal = first
PreserveTerminal == terminal # "none" /\ prior \in Outcomes => terminal = prior
Acknowledged == first # "none" /\ receipt = "none"
SteerSettled == Acknowledged => (steer = "none" \/ steer = terminal)
IdleOnRetire == cleared => idle
NoticeOwed == terminal = first /\ first \in {"failed","delivery_unknown"}
EvidenceRetained == Acknowledged => (terminal # "none" /\ sealed = "closed" /\ (notice \/ ~NoticeOwed))
NoOrphanClaim == Acknowledged => (newer \/ cleared)
CorrectPointer == Acknowledged /\ cleared => pointer = Display(terminal)
PreserveSuccessor == newer => (~cleared /\ ~idle /\ pointer = "successor")
StopSettles == (stop = "requested") ~> (stop \in {"paused", "signaled"} /\ released)
DecisionSettles == (first # "none") ~> (released /\ (newer \/ cleared))
HistorySettles == (first # "none" /\ prior # "absent" /\ sealed # "absent") ~> Acknowledged
====
