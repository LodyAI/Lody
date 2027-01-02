---- MODULE Delivery ----
EXTENDS Naturals, FiniteSets
CONSTANTS LoseFirst, DurableFailures
VARIABLES scenario, body, rpc, localOffer, receipt, activation, latest, missing,
          failed, accepted, started, finished, active, badStart, wrongActivation
ids == 1..2
scenarios == {"ordinary", "prepared-first", "prepared-second", "owned-first", "imported-first"}
inputs == <<scenario, body, rpc, localOffer, receipt, activation, latest>>
work == <<missing, failed, accepted, started, finished, active, badStart, wrongActivation>>
vars == <<inputs, work>>

TypeOK == scenario \in scenarios
    /\ body \subseteq ids
    /\ rpc \subseteq ids
    /\ localOffer \subseteq ids
    /\ receipt \subseteq ids
    /\ activation \subseteq ids
    /\ latest \in 0..2
    /\ missing \in 0..2
    /\ failed \subseteq ids
    /\ accepted \subseteq ids
    /\ started \subseteq accepted
    /\ finished \subseteq started
    /\ active \in 0..2
    /\ badStart \in BOOLEAN
    /\ wrongActivation \in BOOLEAN

Init == scenario \in (IF LoseFirst THEN {"ordinary", "prepared-second"} ELSE scenarios)
    /\ body = {}
    /\ rpc = {}
    /\ localOffer = {}
    /\ receipt = {}
    /\ activation = {}
    /\ latest = 0
    /\ missing = 0
    /\ failed = {}
    /\ accepted = {}
    /\ started = {}
    /\ finished = {}
    /\ active = 0
    /\ badStart = FALSE
    /\ wrongActivation = FALSE

Blocked(i) == i = missing \/ (DurableFailures /\ i \in failed)
Prepared(i) == (i = 1 /\ scenario = "prepared-first") \/ (i = 2 /\ scenario = "prepared-second")
Excluded(i) == i = 1 /\ scenario \in {"owned-first", "imported-first"}
Source(i) == i \in body \/ i \in rpc

Body(i) == i \notin body /\ (~LoseFirst \/ i # 1)
    /\ body' = body \cup {i}
    /\ UNCHANGED <<scenario, rpc, localOffer, receipt, activation, latest, work>>

(* A full offer can be skipped or expire before admission. An imported
   history row has no corresponding live offer in this slice. *)
Rpc(i) == i \notin rpc /\ (~LoseFirst \/ i # 1)
    /\ ~(i = 1 /\ scenario = "imported-first")
    /\ rpc' = rpc \cup {i}
    /\ UNCHANGED <<scenario, body, localOffer, receipt, activation, latest, work>>

ExpireRpc(i) == i \in rpc /\ i \notin accepted
    /\ rpc' = rpc \ {i}
    /\ UNCHANGED <<scenario, body, localOffer, receipt, activation, latest, work>>

(* requireHistory carries only an ID. A failed lookup stutters. A successful
   lookup can wake a scan for a pending or seen row with a matching receipt. *)
RecoverLocal(i) == i \notin localOffer /\ ~Prepared(i) /\ ~Excluded(i)
    /\ i \in body /\ i \in receipt
    /\ localOffer' = localOffer \cup {i}
    /\ UNCHANGED <<scenario, body, rpc, receipt, activation, latest, work>>

Receipt(i) == i \notin receipt
    /\ receipt' = receipt \cup {i}
    /\ UNCHANGED <<scenario, body, rpc, localOffer, activation, latest, work>>

Activation(i) == i \notin activation
    /\ activation' = activation \cup {i}
    /\ latest' = (IF i > latest THEN i ELSE latest)
    /\ UNCHANGED <<scenario, body, rpc, localOffer, receipt, work>>

Expire == latest # 0 /\ ~Source(latest) /\ ~Excluded(latest)
    /\ latest \notin failed /\ latest \notin accepted
    /\ missing' = latest
    /\ failed' = failed \cup {latest}
    /\ UNCHANGED <<inputs, accepted, started, finished, active, badStart, wrongActivation>>

(* Another input can wake the watcher. Prepared history still needs its own
   activation. A usable full offer for that ID is a separate payload path. *)
Accept(i) == Source(i) /\ i \in receipt /\ ~Blocked(i) /\ i \notin accepted
    /\ (latest # 0 \/ rpc # {} \/ localOffer # {})
    /\ ~Excluded(i)
    /\ (~Prepared(i) \/ latest = i \/ i \in rpc)
    /\ wrongActivation' = (wrongActivation \/ (Prepared(i) /\ latest # i /\ i \notin rpc))
    /\ accepted' = accepted \cup {i}
    /\ UNCHANGED <<inputs, missing, failed, started, finished, active, badStart>>

Start(i) == active = 0 /\ i \in accepted /\ i \notin started /\ ~Blocked(i)
    /\ started' = started \cup {i}
    /\ active' = i
    /\ badStart' = (badStart \/ i \in failed)
    /\ UNCHANGED <<inputs, missing, failed, accepted, finished, wrongActivation>>

Finish == active # 0
    /\ finished' = finished \cup {active}
    /\ active' = 0
    /\ UNCHANGED <<inputs, missing, failed, accepted, started, badStart, wrongActivation>>

Deferred(i) == i \notin accepted /\ (Excluded(i) \/ (LoseFirst /\ i = 1)
    \/ (Prepared(i) /\ latest # i /\ i \notin rpc))
Done == (\A i \in ids : i \in finished \/ i \in failed \/ Deferred(i))
    /\ UNCHANGED vars

Next == (\E i \in ids : Body(i) \/ Rpc(i) \/ ExpireRpc(i) \/ RecoverLocal(i)
    \/ Receipt(i) \/ Activation(i) \/ Accept(i) \/ Start(i)) \/ Expire \/ Finish \/ Done
Spec == Init /\ [][Next]_vars
FairSpec == Spec
    /\ (\A i \in ids : WF_vars(Body(i)) /\ WF_vars(Receipt(i)) /\ WF_vars(Activation(i)))
    /\ (\A i \in ids : WF_vars(Accept(i)) /\ WF_vars(Start(i)))
    /\ WF_vars(Expire) /\ WF_vars(Finish)

ReceiptBeforeStart == started \subseteq receipt
PayloadBeforeStart == started \subseteq (body \cup rpc)
LocalOfferHasEvidence == localOffer \subseteq (body \cap receipt)
    /\ (\A i \in localOffer : ~Prepared(i) /\ ~Excluded(i))
OwnActivation == ~wrongActivation
NoReservedAdmission == \A i \in accepted : ~Excluded(i)
NoFailedReplay == ~badStart

HealthySecondProgress == <> (2 \in finished \/ 2 \in failed)
AdmittedProgress == \A i \in ids : (i \in accepted) ~> (i \in finished)
EveryInputOutcome == scenario \in {"ordinary", "prepared-second"} =>
    <> (\A i \in ids : i \in finished \/ i \in failed)
====
