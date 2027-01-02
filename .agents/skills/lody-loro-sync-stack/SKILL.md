---
name: lody-loro-sync-stack
description: Choose between durable Loro Streams, presence and machine monitoring in Lody. Use for transport changes, online status, Session activity, viewing indicators, progress publication or a machine that appears offline while history still syncs.
---

# Trace Loro transport and presence

Identify the workspace, producer, reader and delivery guarantee before changing
a writer. A healthy conversation can coexist with a stale machine heartbeat.

## Pick the channel

- **A reader needs to replay the change.** Use the durable path. Check the
  [UserSpace table](../../../.agents/docs/loro-streams-user-space.md) and
  [stream builders](../../../packages/shared/src/loro-streams-routing.ts).
  Session state and Roost history have distinct IDs. Follow the builder used
  by the affected client and host before inspecting offsets or changing routing.
- **Only the latest liveness or viewing state matters.** Read the
  [presence contract](../../../specs/loro-ephemeral-presence-channel.md) and
  [owner rules](../../../apps/cli/src/lib/loro/AGENTS.md#presence-is-ephemeral-and-partitioned-by-origin).
  Check the [origin stores and writer ownership](../../../.agents/docs/cli-lib-loro-presence.md)
  before publishing or relaying anything. Keep local and remote origins separate.
- **A reader needs device resource samples.** Follow the
  [machine monitor](../../../apps/cli/src/lib/loro/AGENTS.md#device-resources-use-machine-monitorts)
  and its observer lifetime. Keep snapshots off the heartbeat queue.

For a presence change, bound the worst-case rate, payload size and simultaneous
keys. A percentage that changes on every chunk defeats identical-value deduplication.
Throttle at the producer and keep each field within the
[shared schema](../../../packages/shared/src/presence.ts). Check whether other
writers can still deliver a fresh heartbeat during the burst. Keep unbounded
or sensitive detail local.

## Diagnose a machine that appears offline

Compare the affected client's view with `onlineStatus` from
`lody machine list --workspace <selector> --json`. A fresh heartbeat establishes
`online`. Absence establishes `offline` only on a synced transport. Preserve
`unknown` while the room is joining or unavailable.

Follow the [diagnostic stages](../../../.agents/docs/cli-lib-loro-presence.md#diagnostics-and-their-evidence-boundaries)
to separate local publication, auth, POST, flush and peer observation.
Record the last confirmed stage before a restart destroys the evidence.
A joined room or completed local barrier alone cannot establish peer receipt.
Keep credentials and raw stream URLs out of diagnostics.
