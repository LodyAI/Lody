# Where a Meta peer may be handed off

Status: implemented
Translation: current

[中文](2026-12-20-meta-peer-lease.zh.md)

## Abstract

Opening a fresh writer for every CLI command grows the catalogue's peer vector. Keeping a fixed ID in the catalogue would let two copies write under that ID. The CLI therefore consumes a receipt in a separate temporary SQLite database. Browser windows keep receipts in memory, accepting a new ID after reload.

## Ownership and cost

A reusable receipt is a bearer capability. It must never be part of a workspace backup. An atomic delete in the private local pool must commit before use. Restoring the temporary pool itself, cloning a live process or sharing it over an unreliable filesystem invalidates that assumption. Busy or missing storage costs a fresh ID. A timeout cannot revoke another writer. Only the owner of the actual successful Repo shutdown can publish once, after rotating the old Flock's peer. An ambiguous publication cannot be retried.

The receipt contains a peer and a digest of sorted keys and clocks. Advancing one key does not confirm any other key. Checking only the maximum misses a lost deletion. The check costs work proportional to the peer's retained records plus a version lookup. Skip handoff beyond 1024 tracked keys to bound that cost. [Design and proof](../../../docs/meta-peer-lease.md).

## Verification

[SQLite owners](../../../../apps/cli/src/lib/loro/sqlite-repo-store.test.ts) cover sequential and overlapping opens. [Renderer transport](../../../../packages/components/tests/workspace-streams-transport.test.ts) covers retained references, partial recovery, failed close and offline delivery. These tests do not simulate physical power loss or a cloned host.
