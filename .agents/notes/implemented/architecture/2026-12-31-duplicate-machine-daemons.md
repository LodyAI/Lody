# Two daemons with one machine ID: warn, and keep one host per installation

Status: implemented
Translation: current

[中文](2026-12-31-duplicate-machine-daemons.zh.md)

## Abstract

Copying a data directory gives two computers the same machine ID and credentials. Both then act as one machine: they can run the same tasks, and Rust daemons also shared one Loro PeerID, which corrupts session documents. This change makes the PeerID random, lets only one daemon of either implementation run per installation, and warns when two computers use one machine ID. It does not stop either computer.

## Decision

- A Rust hub draws a random session PeerID. The Roost owner stays bound to the machine because it owns recorded turns.
- The Rust daemon and `lody-app-server` take the same Host endpoint as the TypeScript daemon. A child of the holder runs under the holder's lease after checking that the live endpoint names its launcher.
- A duplicate is reported only when both presence heartbeats advance after each was already seen.

The product owner set two limits for all duplicate handling: no Convex involvement and no new streams.

## Alternatives

- **A machine epoch in Convex.** It gives one definite winner, but couples running daemons to Convex and does not cover self-hosted deployments the same way. The owner rejected it.
- **A claim log on its own stream.** Ordered appends also give one winner. The owner rejected adding streams.
- **An owner row in the machine Flock.** The last writer wins, so it excludes nobody, and it leaves stale ownership after a crash.
- **Treat two fresh presence entries as a duplicate.** Every crash and quick restart would raise a false warning for up to 90 seconds.
- **Let an unlent child retake the lease when its launcher dies.** An orphaned engine would then block the relaunched desktop.

## Consequences

Two computers with one ID still both run tasks until the user quits one. Choosing one automatically needs a presence protocol change, and first an answer to whether another workspace member can publish presence for a machine they do not own. Until then a forged heartbeat can at most raise a false warning.

Releases before this change do not take the Host lease from Rust. New TypeScript daemons detect a running Rust daemon separately after taking the lease. Documents already damaged by a shared PeerID are not repaired, and a virtual machine resumed from a snapshot of a running daemon still shares its PeerID.

## Verification

Rust and Node processes were started in either order and at the same time on Linux (`apps/cli-rs/bins/lody/tests/host_lease_e2e.rs`). The Windows pipe path and two real computers were not tested.
