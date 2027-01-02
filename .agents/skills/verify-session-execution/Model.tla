---- MODULE Model ----
EXTENDS Naturals
CONSTANTS FaultA, IsolateRetries, AllowStop, ChartOnly, PermitReplay, DropRetryEvidence, StaleRelease
VARIABLES aAttempted, aRetry, aReleased, aFailureObserved, bArrived, bIntent, bBatch, bWorker, bRunning, bActive, bDispatch, bConsumed, bReleased, paused, stopUsed, scanner, wake, readFoundB, invalidStart, readAck, settledEmpty, launchReady, retryHeld
vars == <<aAttempted, aRetry, aReleased, aFailureObserved, bArrived, bIntent, bBatch, bWorker, bRunning, bActive, bDispatch, bConsumed, bReleased, paused, stopUsed, scanner, wake, readFoundB, invalidStart, readAck, settledEmpty, launchReady, retryHeld>>
TypeOK == aAttempted \in BOOLEAN
    /\ aRetry \in BOOLEAN
    /\ aReleased \in BOOLEAN
    /\ aFailureObserved \in BOOLEAN
    /\ bArrived \in BOOLEAN
    /\ bIntent \in BOOLEAN
    /\ bBatch \in {"none", "prepared", "submitting", "settled", "unknown", "superseded"}
    /\ bWorker \in BOOLEAN
    /\ bRunning \in BOOLEAN
    /\ bActive \in BOOLEAN
    /\ bDispatch \in 0..2
    /\ bConsumed \in BOOLEAN
    /\ bReleased \in BOOLEAN
    /\ paused \in BOOLEAN
    /\ stopUsed \in BOOLEAN
    /\ scanner \in {"waiting", "retry", "read", "prepare", "launch", "failed"}
    /\ wake \in BOOLEAN
    /\ readFoundB \in BOOLEAN
    /\ invalidStart \in BOOLEAN
    /\ readAck \in BOOLEAN
    /\ settledEmpty \in BOOLEAN
    /\ launchReady \in BOOLEAN
    /\ retryHeld \in BOOLEAN
Init == aAttempted = FALSE
    /\ aRetry = FALSE
    /\ aReleased = FALSE
    /\ aFailureObserved = FALSE
    /\ bArrived = FALSE
    /\ bIntent = FALSE
    /\ bBatch = "none"
    /\ bWorker = FALSE
    /\ bRunning = FALSE
    /\ bActive = FALSE
    /\ bDispatch = 0
    /\ bConsumed = FALSE
    /\ bReleased = FALSE
    /\ paused = FALSE
    /\ stopUsed = FALSE
    /\ scanner = "waiting"
    /\ wake = TRUE
    /\ readFoundB = FALSE
    /\ invalidStart = FALSE
    /\ readAck = FALSE
    /\ settledEmpty = FALSE
    /\ launchReady = FALSE
    /\ retryHeld = FALSE

RecordASettlement == ~aAttempted
    /\ aAttempted' = (TRUE)
    /\ aRetry' = (FaultA)
    /\ wake' = (TRUE)
    /\ UNCHANGED <<aReleased, aFailureObserved, bArrived, bIntent, bBatch, bWorker, bRunning, bActive, bDispatch, bConsumed, bReleased, paused, stopUsed, scanner, readFoundB, invalidStart, readAck, settledEmpty, launchReady, retryHeld>>

ReleaseA == aAttempted /\ ~aReleased
    /\ aReleased' = (TRUE)
    /\ wake' = (TRUE)
    /\ bActive' = (IF StaleRelease THEN FALSE ELSE bActive)
    /\ UNCHANGED <<aAttempted, aRetry, aFailureObserved, bArrived, bIntent, bBatch, bWorker, bRunning, bDispatch, bConsumed, bReleased, paused, stopUsed, scanner, readFoundB, invalidStart, readAck, settledEmpty, launchReady, retryHeld>>

BResultArrives == ~bArrived /\ (~ChartOnly \/ aReleased)
    /\ bArrived' = (TRUE)
    /\ bIntent' = (~paused)
    /\ UNCHANGED <<aAttempted, aRetry, aReleased, aFailureObserved, bBatch, bWorker, bRunning, bActive, bDispatch, bConsumed, bReleased, paused, stopUsed, scanner, wake, readFoundB, invalidStart, readAck, settledEmpty, launchReady, retryHeld>>

Wake == ~wake /\ (aRetry \/ bIntent)
    /\ wake' = (TRUE)
    /\ UNCHANGED <<aAttempted, aRetry, aReleased, aFailureObserved, bArrived, bIntent, bBatch, bWorker, bRunning, bActive, bDispatch, bConsumed, bReleased, paused, stopUsed, scanner, readFoundB, invalidStart, readAck, settledEmpty, launchReady, retryHeld>>

TakeWake == wake /\ scanner = "waiting" /\ (~ChartOnly \/ (aReleased /\ bArrived))
    /\ wake' = (FALSE)
    /\ scanner' = ("retry")
    /\ readFoundB' = (FALSE)
    /\ UNCHANGED <<aAttempted, aRetry, aReleased, aFailureObserved, bArrived, bIntent, bBatch, bWorker, bRunning, bActive, bDispatch, bConsumed, bReleased, paused, stopUsed, invalidStart, readAck, settledEmpty, launchReady, retryHeld>>

RetryReceipts == scanner = "retry"
    /\ scanner' = (IF aRetry /\ FaultA /\ ~IsolateRetries THEN "failed" ELSE "read")
    /\ aFailureObserved' = (aFailureObserved \/ (aRetry /\ FaultA))
    /\ aRetry' = (IF aRetry /\ (~FaultA \/ DropRetryEvidence) THEN FALSE ELSE aRetry)
    /\ UNCHANGED <<aAttempted, aReleased, bArrived, bIntent, bBatch, bWorker, bRunning, bActive, bDispatch, bConsumed, bReleased, paused, stopUsed, wake, readFoundB, invalidStart, readAck, settledEmpty, launchReady, retryHeld>>

ReadPending == scanner = "read"
    /\ readFoundB' = (bIntent)
    /\ scanner' = ("prepare")
    /\ UNCHANGED <<aAttempted, aRetry, aReleased, aFailureObserved, bArrived, bIntent, bBatch, bWorker, bRunning, bActive, bDispatch, bConsumed, bReleased, paused, stopUsed, wake, invalidStart, readAck, settledEmpty, launchReady, retryHeld>>

(* The single wakeable result can be read until prepare claims it. *)
AcknowledgeB == bIntent /\ ~readAck /\ bBatch = "none"
    /\ readAck' = TRUE
    /\ UNCHANGED <<aAttempted, aRetry, aReleased, aFailureObserved, bArrived, bIntent, bBatch, bWorker, bRunning, bActive, bDispatch, bConsumed, bReleased, paused, stopUsed, scanner, wake, readFoundB, invalidStart, settledEmpty, launchReady, retryHeld>>

CanPrepareB == readFoundB /\ bIntent /\ ~paused /\ ~bRunning /\ ~retryHeld
PrepareBatch == scanner = "prepare"
    /\ bIntent' = (bIntent /\ ~(CanPrepareB /\ readAck))
    /\ settledEmpty' = (settledEmpty \/ (CanPrepareB /\ readAck))
    /\ bBatch' = (IF CanPrepareB /\ ~readAck /\ bBatch = "none" THEN "prepared" ELSE bBatch)
    /\ scanner' = (IF CanPrepareB /\ ~readAck /\ bBatch \in {"none", "prepared"} THEN "launch" ELSE "waiting")
    /\ UNCHANGED <<aAttempted, aRetry, aReleased, aFailureObserved, bArrived, bWorker, bRunning, bActive, bDispatch, bConsumed, bReleased, paused, stopUsed, wake, readFoundB, invalidStart, readAck, launchReady, retryHeld>>

LaunchWorker == scanner = "launch"
    /\ bWorker' = (TRUE)
    /\ bRunning' = (TRUE)
    /\ scanner' = ("waiting")
    /\ UNCHANGED <<aAttempted, aRetry, aReleased, aFailureObserved, bArrived, bIntent, bBatch, bActive, bDispatch, bConsumed, bReleased, paused, stopUsed, wake, readFoundB, invalidStart, readAck, settledEmpty, launchReady, retryHeld>>

(* Admission can eventually succeed. Until then the launch port can return
   without taking the slot, leaving this same prepared batch pending. *)
LaunchBecomesReady == ~launchReady /\ bBatch = "prepared"
    /\ launchReady' = TRUE
    /\ UNCHANGED <<aAttempted, aRetry, aReleased, aFailureObserved, bArrived, bIntent, bBatch, bWorker, bRunning, bActive, bDispatch, bConsumed, bReleased, paused, stopUsed, scanner, wake, readFoundB, invalidStart, readAck, settledEmpty, retryHeld>>

ReturnUnconsumed == bWorker /\ ~launchReady /\ ~paused /\ bBatch = "prepared"
    /\ bWorker' = FALSE
    /\ bRunning' = FALSE
    /\ retryHeld' = TRUE
    /\ UNCHANGED <<aAttempted, aRetry, aReleased, aFailureObserved, bArrived, bIntent, bBatch, bActive, bDispatch, bConsumed, bReleased, paused, stopUsed, scanner, wake, readFoundB, invalidStart, readAck, settledEmpty, launchReady>>

(* The intent timer expires or a release in B cancels the delay early.
   ReleaseA and ordinary Wake leave the hold in place. *)
RetryDue == retryHeld
    /\ retryHeld' = FALSE
    /\ wake' = TRUE
    /\ UNCHANGED <<aAttempted, aRetry, aReleased, aFailureObserved, bArrived, bIntent, bBatch, bWorker, bRunning, bActive, bDispatch, bConsumed, bReleased, paused, stopUsed, scanner, readFoundB, invalidStart, readAck, settledEmpty, launchReady>>

BeginB == bWorker /\ launchReady /\ ~bActive /\ bBatch = "prepared" /\ ~paused
    /\ bWorker' = (FALSE)
    /\ bActive' = (TRUE)
    /\ UNCHANGED <<aAttempted, aRetry, aReleased, aFailureObserved, bArrived, bIntent, bBatch, bRunning, bDispatch, bConsumed, bReleased, paused, stopUsed, scanner, wake, readFoundB, invalidStart, readAck, settledEmpty, launchReady, retryHeld>>

RejectWorker == bWorker /\ (paused \/ bBatch # "prepared" \/ bActive)
    /\ bWorker' = (FALSE)
    /\ bRunning' = (FALSE)
    /\ UNCHANGED <<aAttempted, aRetry, aReleased, aFailureObserved, bArrived, bIntent, bBatch, bActive, bDispatch, bConsumed, bReleased, paused, stopUsed, scanner, wake, readFoundB, invalidStart, readAck, settledEmpty, launchReady, retryHeld>>

SubmitB == bActive /\ bDispatch < 2 /\ ((~paused /\ bBatch = "prepared") \/ (PermitReplay /\ bBatch \in {"submitting", "unknown"}))
    /\ bBatch' = ("submitting")
    /\ bDispatch' = (bDispatch + 1)
    /\ invalidStart' = (invalidStart \/ paused)
    /\ UNCHANGED <<aAttempted, aRetry, aReleased, aFailureObserved, bArrived, bIntent, bWorker, bRunning, bActive, bConsumed, bReleased, paused, stopUsed, scanner, wake, readFoundB, readAck, settledEmpty, launchReady, retryHeld>>

SettleB == bBatch = "submitting"
    /\ bBatch' = ("settled")
    /\ bConsumed' = (TRUE)
    /\ bIntent' = (FALSE)
    /\ UNCHANGED <<aAttempted, aRetry, aReleased, aFailureObserved, bArrived, bWorker, bRunning, bActive, bDispatch, bReleased, paused, stopUsed, scanner, wake, readFoundB, invalidStart, readAck, settledEmpty, launchReady, retryHeld>>

UnknownB == bBatch = "submitting"
    /\ bBatch' = ("unknown")
    /\ bConsumed' = (TRUE)
    /\ bIntent' = (FALSE)
    /\ UNCHANGED <<aAttempted, aRetry, aReleased, aFailureObserved, bArrived, bWorker, bRunning, bActive, bDispatch, bReleased, paused, stopUsed, scanner, wake, readFoundB, invalidStart, readAck, settledEmpty, launchReady, retryHeld>>

ReleaseB == bActive /\ bConsumed
    /\ bActive' = (FALSE)
    /\ bReleased' = (TRUE)
    /\ wake' = (TRUE)
    /\ UNCHANGED <<aAttempted, aRetry, aReleased, aFailureObserved, bArrived, bIntent, bBatch, bWorker, bRunning, bDispatch, bConsumed, paused, stopUsed, scanner, readFoundB, invalidStart, readAck, settledEmpty, launchReady, retryHeld>>

ReleaseStoppedB == bActive /\ paused /\ bDispatch = 0
    /\ bActive' = (FALSE)
    /\ bReleased' = (TRUE)
    /\ wake' = (TRUE)
    /\ UNCHANGED <<aAttempted, aRetry, aReleased, aFailureObserved, bArrived, bIntent, bBatch, bWorker, bRunning, bDispatch, bConsumed, paused, stopUsed, scanner, readFoundB, invalidStart, readAck, settledEmpty, launchReady, retryHeld>>

EndWorker == bRunning /\ bReleased
    /\ bRunning' = (FALSE)
    /\ UNCHANGED <<aAttempted, aRetry, aReleased, aFailureObserved, bArrived, bIntent, bBatch, bWorker, bActive, bDispatch, bConsumed, bReleased, paused, stopUsed, scanner, wake, readFoundB, invalidStart, readAck, settledEmpty, launchReady, retryHeld>>

StopB == AllowStop /\ ~stopUsed
    /\ stopUsed' = (TRUE)
    /\ paused' = (TRUE)
    /\ bIntent' = (FALSE)
    /\ bBatch' = (IF bBatch = "prepared" THEN "superseded" ELSE bBatch)
    /\ UNCHANGED <<aAttempted, aRetry, aReleased, aFailureObserved, bArrived, bWorker, bRunning, bActive, bDispatch, bConsumed, bReleased, scanner, wake, readFoundB, invalidStart, readAck, settledEmpty, launchReady, retryHeld>>

EndFailedScan == scanner = "failed"
    /\ scanner' = ("waiting")
    /\ UNCHANGED <<aAttempted, aRetry, aReleased, aFailureObserved, bArrived, bIntent, bBatch, bWorker, bRunning, bActive, bDispatch, bConsumed, bReleased, paused, stopUsed, wake, readFoundB, invalidStart, readAck, settledEmpty, launchReady, retryHeld>>

Idle == scanner = "waiting" /\ ~wake /\ ~aRetry /\ ~bIntent /\ aReleased /\ ~bWorker /\ ~bRunning /\ ~bActive
    /\ UNCHANGED <<aAttempted, aRetry, aReleased, aFailureObserved, bArrived, bIntent, bBatch, bWorker, bRunning, bActive, bDispatch, bConsumed, bReleased, paused, stopUsed, scanner, wake, readFoundB, invalidStart, readAck, settledEmpty, launchReady, retryHeld>>

Next == RecordASettlement \/ ReleaseA \/ BResultArrives \/ Wake \/ TakeWake \/ RetryReceipts \/ ReadPending \/ AcknowledgeB \/ PrepareBatch \/ LaunchWorker \/ LaunchBecomesReady \/ ReturnUnconsumed \/ RetryDue \/ BeginB \/ RejectWorker \/ SubmitB \/ SettleB \/ UnknownB \/ ReleaseB \/ ReleaseStoppedB \/ EndWorker \/ StopB \/ EndFailedScan \/ Idle
Spec == Init /\ [][Next]_vars
FairSpec == Spec /\ WF_vars(Wake) /\ WF_vars(TakeWake) /\ WF_vars(RetryReceipts) /\ WF_vars(ReadPending) /\ WF_vars(PrepareBatch) /\ WF_vars(LaunchWorker) /\ WF_vars(LaunchBecomesReady) /\ WF_vars(RetryDue) /\ WF_vars(BeginB) /\ WF_vars(RejectWorker) /\ WF_vars(SubmitB) /\ WF_vars(EndFailedScan)
AtMostOnce == bDispatch <= 1
NoStartAfterStop == ~invalidStart
ConsumedOnlyAfterStart == bConsumed => bDispatch > 0
RetryEvidenceRetained == (FaultA /\ aAttempted) => aRetry
OldReleaseCannotFreeSuccessor == (bDispatch = 1 /\ ~bReleased) => bActive
ReadHonorsClaim == readAck => (bBatch = "none" /\ bDispatch = 0)
EmptyHasEvidence == settledEmpty => (readAck /\ ~bIntent)
RelaunchRespectsHold == retryHeld => (~bRunning /\ scanner # "launch")
HealthySessionProgress == (aReleased /\ bIntent /\ ~paused) ~>
    (bDispatch = 1 \/ (readAck /\ settledEmpty))
====
