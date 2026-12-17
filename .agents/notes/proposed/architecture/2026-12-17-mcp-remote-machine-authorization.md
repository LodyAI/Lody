# Signing in to an MCP service for another machine

Status: proposed
Translation: current
Language: [中文](2026-12-17-mcp-remote-machine-authorization.zh.md)

## Abstract

MCP settings now show per-machine availability, but sign-in still works only on
the machine the window runs on: a user on a Mac who picked a service cannot
authorize it for a remote machine (for example a cloud Rust daemon), and the
Mac's OAuth tokens are not the remote machine's. Settings therefore show the
`lody mcp auth login|token <entry>` command to run on that machine. This note
proposes a target-issued authorization flow that keeps credentials on the target,
and lists what must be decided before it is built. Nothing here is implemented
or verified.

## Why the current boundary stays

[Local MCP credentials](../../implemented/architecture/2026-10-26-mcp-oauth-local-credentials.md)
bind every record to the executing machine, workspace, local account, entry and
connection, and the shared contracts forbid any workspace or remote RPC fallback
for authentication configuration or tokens. Forwarding the Mac's browser result
or token to another machine would move a credential across that boundary and
would let anyone who can reach the relay plant a login on a machine they do not
own. The settings change does not relax it: remote machines get the command, and
a machine the viewer does not own reads "identity unverified" rather than any
sign-in state.

## Proposed flow

1. The viewer asks the target machine, over an owner-verified channel, to start
   an authorization for an entry. The target creates the attempt, the PKCE
   verifier and the state, and returns only the authorization URL.
2. The Mac opens that URL in its browser. The redirect lands on a callback the
   target controls (its own loopback is unreachable from the Mac, so this needs a
   relayed callback or a device-code grant).
3. Only the target exchanges the code. The attempt is bound to account, machine,
   workspace, entry and connection fingerprint, expires, and is single use.
   The Mac never sees the code exchange or the tokens.
4. The target publishes a new `mcpReadiness` row; the UI learns the result from
   it, not from a reply carrying credential state.

## Decisions needed

- Callback transport: relayed callback through Lody's service versus device-code
  grants only (many MCP servers do not offer device code).
- Which channel admits the start request in ordinary and encrypted workspaces,
  and whether it is owner-only (proposed: owner-only, as `E2EE_RPC_POLICIES`
  `ownerOnly`).
- Replay and expiry limits for the attempt, and how a cancelled attempt is fenced.

## Other gaps found

- The Rust daemon advertises neither `mcpToolDiscovery` nor
  `mcpLocalAuthentication` and publishes no `mcpReadiness` rows, so its machines
  read "unsupported" until it does.
- A turn whose selected server failed to mount (for example an unverified synced
  turn) is not shown in the conversation; the send prompt only covers states
  known before sending.
- Agents cannot yet tell "off by default", "not selected" and "selected but not
  mounted" apart when asked which MCP servers they have.
- "Identity unverified" is derived from machine ownership only; there is no
  per-entry identity proof.

## Verification

None for the proposed flow. The settings behavior it builds on is pinned by
`packages/components/tests/mcp-setting.test.tsx`, the send prompt by
`packages/components/tests/session-chat-input-submission.test.tsx`, and the states
by `packages/components/src/stories/McpMachineReadiness.stories.tsx`.
