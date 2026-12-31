---- MODULE TurnHandoff ----
EXTENDS Naturals
\* A, B and C share one execution. D is unrelated. An adapter may accept
\* the next input before ownership moves, or never finish its first prompt.
\* The first Stop is immediate. A second request can be delayed and replayed.
CONSTANTS SplitBinding, ForgetDelivery, ReadLedger, SignalLatest, LoseEdge, RecheckReply,
          EarlyRelease, IndexForDrain
VARIABLES head, visible, bound, accepted, delivered, edge, seals, handled,
          result, stop, delayed, slot, answer
vars == <<head, visible, bound, accepted, delivered, edge, seals, handled,
          result, stop, delayed, slot, answer>>
Replies == 1..3
Pending == 0
Final == 4
Init == /\ head = 1 /\ visible = 1 /\ bound = 1 /\ slot = "owner"
        /\ accepted = {} /\ delivered = {} /\ handled = {}
        /\ edge = [i \in Replies |-> 0] /\ seals = [i \in Replies |-> Pending]
        /\ result = "open" /\ stop = "none" /\ delayed = 0 /\ answer = 0
CanAdvance == slot = "owner" /\ result = "open" /\ visible = head /\ head < 3
Accept == /\ CanAdvance /\ head+1 \notin accepted
          /\ accepted' = accepted \cup {head+1} /\ delivered' = delivered \cup {head+1}
          /\ UNCHANGED <<head, visible, bound, edge, seals, handled, result, stop, delayed, slot, answer>>
\* A commit seals the predecessor's decision and binds the successor
\* together. A transaction failure preserves both the owner and delivery.
Adopt == /\ CanAdvance /\ head+1 \in accepted
         /\ head' = head+1 /\ bound' = IF SplitBinding THEN 0 ELSE head+1
         /\ edge' = IF LoseEdge THEN edge ELSE [edge EXCEPT ![head] = head+1]
         /\ UNCHANGED <<visible, accepted, delivered, seals, handled, result, stop, delayed, slot, answer>>
\* Teardown may interrupt either the transfer or the local publication
\* after its commit. Neither case retracts delivery or the durable edge.
Abort == /\ ((CanAdvance /\ head+1 \in accepted)
             \/ (slot = "owner" /\ result = "open" /\ visible < head))
         /\ result' = "aborted"
         /\ UNCHANGED <<head, visible, bound, accepted, delivered, edge, seals, handled, stop, delayed, slot, answer>>
\* Model both projections as permanently unavailable. The negative control
\* makes a local exit wait for a rebuild that never finishes.
Publish == /\ visible < head /\ (~IndexForDrain \/ result = "open")
           /\ visible' = head /\ bound' = head
           /\ UNCHANGED <<head, accepted, delivered, edge, seals, handled, result, stop, delayed, slot, answer>>
\* In the split-binding mutant the old fallback accidentally works for A
\* (the execution id). The second handoff exposes the missed Stop(B).
Pause == /\ slot = "owner" /\ stop = "none"
         /\ stop' = IF (bound = 0 /\ visible # 1) \/ (RecheckReply /\ bound # visible)
                     THEN "missed" ELSE "paused"
         /\ result' = IF stop' = "paused" /\ result = "open" THEN "cancel" ELSE result
         /\ UNCHANGED <<head, visible, bound, accepted, delivered, edge, seals, handled, delayed, slot, answer>>
Signal == /\ stop = "paused" /\ stop' = "signaled"
          /\ UNCHANGED <<head, visible, bound, accepted, delivered, edge, seals, handled, result, delayed, slot, answer>>
Capture == /\ delayed = 0 /\ slot = "owner" /\ delayed' = visible
           /\ UNCHANGED <<head, visible, bound, accepted, delivered, edge, seals, handled, result, stop, slot, answer>>
\* An exact, current second Stop is another Pause (or an idempotent retry).
\* Redelivery after a switch or release must never signal the latest owner.
LateStop == /\ delayed # 0 /\ (delayed # visible \/ slot = "D")
            /\ slot' = IF SignalLatest THEN "wrongTarget" ELSE slot
            /\ UNCHANGED <<head, visible, bound, accepted, delivered, edge, seals, handled, result, stop, delayed, answer>>
Finish == /\ slot = "owner" /\ result = "open" /\ visible = head
          /\ result' \in {"success", "disconnect"}
          /\ delivered' = IF ForgetDelivery /\ result' = "disconnect" THEN {} ELSE delivered
          /\ UNCHANGED <<head, visible, bound, accepted, edge, seals, handled, stop, delayed, slot, answer>>
Drain == /\ result # "open" /\ Publish
Release == /\ slot = "owner" /\ result # "open"
           /\ (EarlyRelease \/ visible = head)
           /\ (result # "cancel" \/ stop = "signaled") /\ slot' = "free"
           /\ UNCHANGED <<head, visible, bound, accepted, delivered, edge, seals, handled, result, stop, delayed, answer>>
Fresh == /\ slot = "free" /\ slot' = "D"
         /\ UNCHANGED <<head, visible, bound, accepted, delivered, edge, seals, handled, result, stop, delayed, answer>>
\* The two primaries can arrive in either order. Only the coordinator's
\* observed user statuses and reply seals are available to Observe.
Seal == /\ \E i \in Replies :
             /\ seals[i] = Pending /\ (i < head \/ (i = head /\ result # "open"))
             /\ seals' = [seals EXCEPT ![i] = IF edge[i] = 0 THEN Final ELSE edge[i]]
        /\ UNCHANGED <<head, visible, bound, accepted, delivered, edge, handled, result, stop, delayed, slot, answer>>
Handle == /\ \E i \in Replies \ handled :
               /\ i < head \/ (i = head /\ result = "success")
               /\ handled' = handled \cup {i}
          /\ UNCHANGED <<head, visible, bound, accepted, delivered, edge, seals, result, stop, delayed, slot, answer>>
Observe == /\ answer = 0
           /\ \E i \in Replies :
                /\ (1..i) \subseteq handled
                /\ \A j \in 1..(i-1) : seals[j] = j+1
                /\ IF ReadLedger THEN seals[i] # Pending ELSE seals[i] = Final
                /\ answer' = i
           /\ UNCHANGED <<head, visible, bound, accepted, delivered, edge, seals, handled, result, stop, delayed, slot>>
Next == Accept \/ Adopt \/ Abort \/ Publish \/ Pause \/ Signal \/ Capture \/ LateStop
        \/ Finish \/ Release \/ Fresh \/ Seal \/ Handle \/ Observe \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars
\* Teardown joins only the committed local transfer. No fairness for a
\* provider verdict, ordinary publication, prompt completion or either index.
FairSpec == Spec /\ WF_vars(Signal) /\ WF_vars(Drain) /\ WF_vars(Release)
                 /\ WF_vars(Seal) /\ WF_vars(Handle) /\ WF_vars(Observe)
BoundOwner == head \in Replies /\ visible <= head /\ head <= visible+1 /\ bound = head
UniqueSuccessor == \A i \in Replies : edge[i] = (IF i < head THEN i+1 ELSE 0)
NoEarlyRelease == slot # "owner" => visible = head
StopEffective == stop # "missed" /\ slot # "wrongTarget"
DeliveryRetained == delivered = accepted
FinalAnswer == answer # 0 => (answer = head /\ result = "success" /\ (1..head) \subseteq handled)
ExitProgress == (result # "open") ~> (slot # "owner")
StopReleases == (stop = "paused") ~> (slot # "owner" /\ stop = "signaled")
SuccessObserved == (result = "success") ~> (answer = head)
====
