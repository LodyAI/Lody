# Local ownership of MCP authentication credentials

Status: implemented
Translation: current

[中文](2026-10-26-mcp-oauth-local-credentials.zh.md)

## Abstract

MCP definitions keep workspace ownership and synchronization, while OAuth and manual
credentials stay on the executing machine, normally in its system credential store. A native
daemon service connects settings, discovery and selected Agent calls through the MCP
SDK; HTTP Agents receive scoped loopback connections rather than upstream tokens.
Synthetic authorization and cancellation tests pass. Live Slim Tools consent and
secure-store acceptance on every supported OS remain unverified.

## Boundary and compatibility

Catalog names, transports, credential-free endpoints and exact `${VAR}` references
remain shared. `authentication: 'local'` describes a requirement, never a machine binding
or shared login. OAuth tokens, refresh tokens, client registration, client secrets and
literal manual token/header/env values are local. Arbitrary literal env/header values
are conservatively private rather than classified by guessed secret names. Records
bind machine, workspace, local account, entry and expanded connection (including environment-based destinations); SDK issuer/client
stamps preserve authorization-server binding. Destination changes invalidate reuse.
Local RPC checks the UI account against the daemon account; legacy discovery without an account never reads the vault. Other machines authorize independently; foreign requesters receive neither the owner's
vault record nor its daemon environment. E2EE sharing needs separate recipient,
consent and rotation contracts and is not enabled here.

[Shared serialization](../../../../packages/shared/src/mcp-authentication.ts) rejects
new literal credentials at renderer and daemon writers. Legacy reads strip these values
and credential-bearing URL components without importing them into another user's vault.
Normalization does not erase raw CRDT history or make previously shared credentials
private again. Arbitrary secrets in command arguments or URL paths cannot be detected
reliably; authentication must use credential fields or environment references.

## Runtime and interaction

[The native service](../../../../apps/cli/src/mcp/authentication/service.ts) owns
attempts, serialized refresh and per-runtime relay scopes. Its
[I/O adapter](../../../../apps/cli/src/mcp/authentication/io.ts) uses the locked MCP
client SDK 2.0.0. A deprecated Promise facade bridges SessionManager/local RPC; the
surrounding Session lifecycle remains Legacy. Sessions retire before service shutdown.

Detection requires an actual 401 Bearer challenge plus validated protected-resource
and issuer metadata. Plain 401, Cloudflare 403 and network failures do not infer an
OAuth login. Settings reuse the MCP editor with an explicit Settings entry and Sign-in
and authorization section. Saving/checking never opens the browser. An explicit action
after saving starts PKCE S256 with a state-validated, single-use loopback callback.
Network steps have finite deadlines; attempts expire after ten minutes. Cancellation
joins callback cleanup and fences late replies/codes; cancelling a replacement attempt
preserves an earlier sign-in. Optional client fields support pre-registered clients,
without promising arbitrary bespoke login. The rejected scope helper line is omitted.

Manual secrets are separated from shared form values and sent only through capability-
gated local Machine RPC, never a remote fallback. Secret fields do not read back tokens.
`@napi-rs/keyring` uses Keychain, Credential Manager or Linux Secret Service. Missing or
locked secure storage reports failure without plaintext fallback. Anonymous services
work without a secure-store backend; OS interaction still needs platform acceptance.
Sign-out closes HTTP relays and deletes the local record. Already running stdio
processes retain their environment until restarted. Provider-side consent revocation
and automatic vault deletion on catalog removal are not implemented.

HTTP relays bind selected entry, exact runtime instance and requester. Agents receive
random local capabilities. The relay rejects Origin/foreign Host; Linux also proves
peer uid with the existing full socket-tuple lookup. It preserves GET/SSE streaming,
bounds bodies/queues, uses four workers, rejects redirects and redacts provider error
bodies. Retirement/sign-out close endpoints, and late startup cannot recreate a retired
owner's connection. Stdio credentials go only into the selected process environment.
Changing the requester retires MCP-bearing Sessions before another human reuses them.
Refresh rotation is serialized, and replacement records become durable before reuse.
Browser codes/verifiers remain attempt-local; UI status contains no tokens.

The [experimental Rust daemon](../../../../apps/cli-rs/README.md#local-mcp-credentials-on-headless-linux)
can also read a host-provisioned file secret on Linux when the system helper is
absent. If both are absent, an explicit local HTTP bearer grant may use a
private plaintext file. Windows uses a user-bound DPAPI file. This exception
is specific to the Rust CLI on machines without its vault integration.
Lody never writes a second copy of a vault entry. A lookup miss or refusal must
remain final so a stale file cannot silently undo sign-out. No storage path
can turn a synced user ID into authority to read an account's credentials.

## Official catalog, headless sign-in and readiness

The official catalog ([templates](../../../../packages/shared/src/official-mcp-catalog.ts))
seeds ordinary catalog rows, so sessions, defaults and authorization need no template
awareness. Rows carry no template id; Settings and `lody_catalog` recognise an entry by its
HTTPS host and path, a loopback HTTP address (desktop apps such as Figma), or stdio package.
Figma's remote server refuses dynamic client registration (403), so only its desktop server is listed. Logos are inlined SVG paths from licensed sources
(listed in THIRD_PARTY_NOTICES.md), so the catalog makes no network request in local-only
builds; DeepWiki has no licensed mark yet and keeps a monogram. Cards show the viewer's
machines as side-by-side monitor icons whose hover or focus names each machine and its state.

Machines without a reachable browser keep the same attempt, PKCE verifier and state. The
loopback listener still runs; a `complete` action takes the browser's final
`127.0.0.1/callback` address and resolves the same single-use exchange after the attempt's
own `state` matches. Whichever arrives first wins and the attempt ends. `lody mcp auth`
drives this through local Machine RPC to the machine's own daemon, so an SSH or container
host signs in on itself and no machine manages another's credentials. The action is gated by
`mcpLocalAuthentication` v2.

Cards need "ready on N of your machines" without cross-machine RPC. After the owner's own
status, sign-in or tool listing, the daemon publishes a Machine Flock `mcpReadiness` row:
state, tool count, observation time and a fingerprint of the shared connection. It holds no
token, header, URL, authorization link or account, and a fingerprint mismatch hides it after
an edit. Settings counts only the viewer's own machines, because another member's sign-in
never serves the viewer's sessions. A row reveals that the machine owner checked or signed
in to a service; members who can read that Machine Flock already see its Providers and
quotas. Status reads never demote a listed "ready" row to "authorized".

## Evidence and limits

[Service fixtures](../../../../apps/cli/src/mcp/authentication/service.test.ts) exercise
the real SDK authorization-code/PKCE and refresh flow with injected provider HTTP,
clocks and vault ports. They cover cancellation, late exchange results, earlier-login
preservation and destination/principal/issuer isolation.
[Listener fixtures](../../../../apps/cli/src/mcp/authentication/io.test.ts) cover callback
state, replay/refusal and relay admission. [Settings tests](../../../../packages/components/tests/mcp-setting.test.tsx),
[local RPC routing](../../../../packages/components/tests/workspace-machine-rpc-facade.test.ts)
and [catalog tests](../../../../packages/shared/tests/workspace-flock.test.ts) cover
explicit authorization, late replies, local-only credential transport, shared-write
rejection and legacy normalization. [Session cleanup tests](../../../../apps/cli/tests/session-terminate-cleanup.test.ts)
cover independent release. Tests do not contact live providers or exercise real OS vaults.

Earlier public [Slim Tools metadata](https://slim.tools/.well-known/oauth-authorization-server)
advertised registration, authorization-code/refresh grants and S256. An initialize
probe also returned Cloudflare 403 without an OAuth challenge. Live Slim consent,
authenticated provider calls, production token persistence and secure-store acceptance
on each supported OS remain unverified. The independent authorization view has
[Storybook states](../../../../packages/components/src/stories/McpAuthentication.stories.tsx);
this does not establish a full Electron smoke test.

[Magpie](https://github.com/yetone/magpie/blob/main/internal/mcpauth/mcpauth.go) was a
reference for local custody/relaying, not proof of universal compatibility. Standards:
[RFC 8252](https://www.rfc-editor.org/rfc/rfc8252.html),
[MCP authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization).
Managing another machine's callbacks or credentials, provider revocation and credential
sharing remain outside this implementation. Template, paste and readiness behaviour is covered
by [service](../../../../apps/cli/src/mcp/authentication/service.test.ts),
[CLI](../../../../apps/cli/src/commands/mcp-auth.test.ts),
[Flock](../../../../packages/shared/tests/machine-flock.test.ts) and Settings tests; live
provider consent for the official templates is unverified.

PR: [#1938](https://github.com/LodyAI/Lody/pull/1938).
