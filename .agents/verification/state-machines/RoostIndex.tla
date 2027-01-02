---- MODULE RoostIndex ----
EXTENDS Naturals
CONSTANTS Limit, Counts, Fault
VARIABLES keys, phase, left, width, snapshot, token, late, foreign,
          outcome, slot, paused, signaled, notice, pending, input, reply
index == <<keys, phase, left, width, snapshot, token, late, foreign>>
turn == <<outcome, slot, paused, signaled, notice, pending, input, reply>>
vars == <<index, turn>>
Stopping == outcome \in {"stop", "beforePrompt"}
Status == CASE outcome = "success" -> "handled" [] outcome = "error" -> "failed" [] OTHER -> "canceled"
\* Any change to primary history invalidates a previously observed cursor.
cursor == <<notice, input, reply, pending>>
Init == /\ phase \in {"patch", "post", "rebuild", "broken"}
        /\ keys \in Counts /\ left = keys /\ width = 0 /\ token = 1 /\ late = 0 /\ foreign = FALSE
        /\ outcome \in {"stop", "beforePrompt", "interrupt", "success", "error", "agentCancel"}
        /\ slot = "owned" /\ paused = FALSE /\ signaled = FALSE /\ notice = FALSE /\ pending \in BOOLEAN
        /\ input = "processing" /\ reply = FALSE /\ snapshot = cursor

\* left counts expanded row keys, excluding the trailing checkpoint. The
\* combined patch includes a head and possibly a goal. Never attach a prefix.
Patch == /\ phase = "patch"
         /\ \E extra \in {1,2} :
             LET fits == left + 1 + (IF Fault = "omitHead" THEN 0 ELSE extra) <= Limit IN
             /\ width' = IF fits THEN left + 1 + extra ELSE extra
             /\ left' = IF fits THEN 0 ELSE left
             /\ phase' = IF fits THEN "ready" ELSE "post"
         /\ UNCHANGED <<keys, snapshot, token, late, foreign, turn>>
\* publishCursor either commits directly or claims a private building marker.
Post == /\ phase = "post"
        /\ IF left + 1 <= Limit
           THEN /\ width' = left + 1 /\ left' = 0 /\ phase' = "ready"
           ELSE /\ width' = 1 /\ left' = left + 1 /\ phase' = "delta"
        /\ UNCHANGED <<keys, snapshot, token, late, foreign, turn>>
\* Simulate one expanded page. Delta includes the checkpoint in its last
\* write. A repair has a separate cursor check and final marker CAS.
Write == /\ phase \in {"delta", "rebuild"} /\ left > 0
         /\ width' = IF left > Limit /\ Fault # "wholeRow" THEN Limit ELSE left
         /\ left' = left - width'
         /\ phase' = IF Fault = "early" THEN "ready"
                     ELSE IF left' > 0 THEN phase
                     ELSE IF phase = "delta" THEN "ready" ELSE "verify"
         /\ UNCHANGED <<keys, snapshot, token, late, foreign, turn>>
Verify == /\ phase = "verify"
          /\ phase' = IF cursor = snapshot THEN "publish" ELSE "broken"
          /\ UNCHANGED <<keys, left, width, snapshot, token, late, foreign, turn>>
Publish == /\ phase = "publish" /\ phase' = "ready" /\ width' = 1
           /\ UNCHANGED <<keys, left, snapshot, token, late, foreign, turn>>

Interrupted == /\ phase \in {"delta", "rebuild", "verify", "publish"}
               /\ phase' = "broken" /\ UNCHANGED <<keys, left, width, snapshot, token, late, foreign, turn>>
Retry == /\ phase = "broken" /\ token = 1 /\ token' = 2
         /\ phase' = "rebuild" /\ left' = keys /\ width' = 0 /\ snapshot' = cursor
         /\ UNCHANGED <<keys, late, foreign, turn>>

\* Another builder may clear a partial index and publish an empty branch.
\* A delayed attempt by the old writer must leave that branch untouched.
Replace == /\ phase \in {"delta", "rebuild"} /\ width = Limit /\ left > 0
           /\ phase' = "ready" /\ left' = 0 /\ width' = 1 /\ snapshot' = cursor
           /\ token' = token + 1 /\ late' = token /\ UNCHANGED <<keys, foreign, turn>>
LateWrite == /\ late # 0 /\ late' = 0 /\ foreign' = (late = token \/ Fault = "unguarded")
             /\ UNCHANGED <<keys, phase, left, width, snapshot, token, turn>>

\* A broken index or permanently blocked repair may coincide with any step.
\* Stop snapshots pending IDs and saves pause before signaling the Agent.
Prepare == /\ slot = "owned" /\ slot' = "settling" /\ paused' = Stopping
           /\ UNCHANGED <<outcome, signaled, notice, pending, input, reply>>
Cancel == /\ outcome \in {"stop", "interrupt"} /\ ~signaled /\ signaled' = TRUE
          /\ UNCHANGED <<slot, outcome, paused, notice, pending, input, reply>>
\* A finite queue of warning and goal callbacks, including the read before
\* clearing a goal. The finalizer waits for their writes before closing the reply.
Drain == /\ pending /\ pending' = FALSE
         /\ (Fault = "waitNotice" => phase # "rebuild")
         /\ UNCHANGED <<slot, outcome, paused, signaled, notice, input, reply>>
Diagnostic == /\ (outcome = "error" \/ (outcome = "agentCancel" /\ reply))
              /\ ~notice /\ notice' = TRUE
              /\ UNCHANGED <<slot, outcome, paused, signaled, pending, input, reply>>
Persist == /\ (outcome \in {"stop", "interrupt"} => signaled)
           /\ (outcome = "error" => notice)
           /\ (\/ /\ input = "processing" /\ (outcome = "agentCancel" => notice)
                  /\ input' = Status /\ UNCHANGED reply
               \/ /\ ~reply /\ (~pending \/ Fault = "skipDrain")
                  /\ reply' = TRUE /\ UNCHANGED input)
           /\ UNCHANGED <<slot, outcome, paused, signaled, notice, pending>>
Release == /\ input # "processing" /\ reply /\ slot' = "free"
           /\ UNCHANGED <<outcome, paused, signaled, notice, pending, input, reply>>
Turn == /\ phase \notin {"patch", "post", "delta"}
        /\ (Fault = "wait" => phase # "rebuild")
        /\ (Prepare \/ (slot = "settling" /\ (Cancel \/ Drain \/ Diagnostic \/ Persist \/ Release)))
        /\ UNCHANGED index
Done == /\ slot = "free" /\ UNCHANGED vars
Next == Patch \/ Post \/ Write \/ Verify \/ Publish \/ Interrupted \/ Retry
        \/ Replace \/ LateWrite \/ Turn \/ Done
\* Ordinary storage and the Agent respond. No fairness for a repair.
Writer == Patch \/ Post \/ (phase = "delta" /\ Write)
Spec == Init /\ [][Next]_vars /\ WF_vars(Writer) /\ WF_vars(Turn)
BatchFits == width <= Limit
Visible == phase = "ready" /\ (cursor = snapshot \/ Fault = "stale")
Complete == (phase = "ready" => left = 0) /\ ~foreign
Current == Visible => snapshot = cursor
PausePolicy == /\ (slot # "owned" => paused = Stopping)
               /\ (signaled => outcome \in {"stop", "interrupt"})
Drained == reply => ~pending
Settled == slot = "free" => input = Status /\ reply /\ (outcome \in {"error", "agentCancel"} => notice)
EventuallyFree == <> (slot = "free")
====
