# Keeping encrypted desktop chat responsive

Status: implemented
Translation: current

[中文](2026-12-29-desktop-roost-message-latency.zh.md)

## Abstract

An open Roost conversation could spend seconds waiting for a new message.
Each Rust access check requested the desktop session again, while a key status
refresh could trigger itself in every window. Electron now shares a verified
cookie answer briefly, Rust forwards sealing transitions, and the renderer
checks the new tail before reusing earlier messages. The five-second bound
limits how long a remote session change can go unnoticed through this shortcut.

## Decision

Joining concurrent login requests alone leaves sequential directory and body
reads waiting on the network. Only an unchanged cookie verified in the current
login generation can supply the same token and user id to ordinary host
requests. The interval ends at session expiry or five seconds after verification,
whichever comes first. Reads cannot extend it. A new check, rejection or local
sign-out invalidates reuse. Explicit refresh and CLI key requests still run
their normal checks. Rust continues to check workspace access and the ledger.

A window refreshes after a sealing hint. Republishing the same hint on every
sample kept the loop alive even with a local session answer. Access loss and
lag recovery must still reach each window. A missing Roost event can hide an
edit anywhere, so only complete intervals qualify for suffix validation.
Otherwise the view refreshes its loaded rows and batches retained body reads.

Electron can load bundled file viewers from disk when a file opens. Warming
Monaco, Office and PDF modules during chat kept their code in each main
renderer. The first preview now pays the import cost. Web warm-up is unchanged.

## Verification

Two isolated Electron clients paired to the same synthetic account used Rust
debug builds, a scripted agent and loopback encrypted Roost sync. Each HTTP
response on the Better Auth session endpoint, including preflight, was delayed
by 150 ms. From Send on the peer to the open conversation on the agent host,
the median fell from 7.70 s to 192 ms across 20 follow-ups per build. The
plaintext TypeScript Loro reference measured 207 ms. P95 was still higher
for encrypted chat (470 ms versus 277 ms) when session verification was due.
These are local measurements without wide-area network latency.

[Host tests](../../../../apps/electron/src/main/services/app-server-runtime.test.mjs)
exercise invalidation. [Window tests](../../../../apps/cli-rs/crates/lody-client/src/desktop_workspace/access_tests.rs)
cover repeated hints and revocation. [Reader tests](../../../../packages/components/tests/conversation-view-from-reader.test.ts)
cover overlap, append and ambiguous revisions.
