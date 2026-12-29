# Retry Machine RPC responses at the last processed offset

Status: implemented
Translation: current

[中文](2026-12-17-rpc-response-retries.zh.md)

## Abstract

A failed WebSocket catch-up could download the same HTTP page six times before
the response loop started a fresh subscription one second later. The dispatcher
now owns the retry delay across subscriptions. It advances after handling the
page and remembers notifications already delivered from a partially handled page.
A prolonged outage can still outlast an individual RPC deadline.

## Decision

The ordinary dispatcher owns one response stream and its pending calls.
Its separate cached Streams client sets `retry.maxAttempts` to zero. This also
covers SSE and long-poll fallback. Request intake, encrypted readers, creation
and appends keep their own policies. Replacing a connection preserves the delay,
while stop cancels the read or wait. Only advancing the processed offset resets
the delay. An empty read ending at the same offset also waits. One immediate
reset to the retained start allows recovery from a missing or expired stream.

A minute of waiting can outlast a new call even when connectivity has returned.
A gateway can recover without a browser online event, even just after a failed
foreground renewal. While appended calls await replies, the dispatcher can bring
long waits forward every ten seconds. Wake and the two-second renewal share this
limit. Count from read start so a slow failure consumes part of the interval.
Server delays still start at failure. A failed probe retains the backoff.

A ten-second goal request could expire before that next read. Reserve up to two
seconds (at most a third of the inactivity timeout) for delivery. If needed,
allow one additional read per ten seconds across the whole stream, at least
one second after the preceding read started. Preserve the existing probe and
background retry times across this extra attempt. Restarting either interval
could make a concurrent request miss its reply. A new server delay still takes
precedence. Recheck pending deadlines before reading. A reply, timeout or cancellation removes demand for these reads. Idle
history watches cannot accelerate retries. Server limits, a prolonged outage or
concurrent short deadlines can still outlast the shared budget.

The SDK can start the next HTTP page before the application finishes the current
one. A response header alone cannot confirm delivery. Version 0.17.2 emits JSON
items in order and reports the page start until its last item. On retry the
dispatcher counts from the committed position and suppresses already delivered
notifications per pending registration, even when the page boundaries change.
A throwing observer may already have acted. Isolate that failure and continue
to the next reply. Final replies remove their pending entry. This relies on
ordered replay within a stream and keeps no payload cache across reconnections.

## Verification

The [RPC suite](../../../../packages/loro-streams-rpc/tests/loro-streams-rpc.test.ts)
drives the pinned SDK with synthetic WebSocket and HTTP responses and a fake
clock. It covers a stalled second body, rate limiting, a non-advancing page,
transport changes, cancellation and a partial replay with throwing observers.
It cannot establish the cause or savings of any particular production read.
