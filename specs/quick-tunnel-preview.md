# Quick Tunnel preview

Status: draft
Translation: current

[中文](quick-tunnel-preview.zh.md)

A user can start a development server themselves and submit `localhost:5173`
in the Session Browser. The address always names the Session's machine. Enter
authorizes that exact loopback origin; it does not start the development server
and does not open another confirmation dialog. On remote-preview-enabled machines,
a validated report from the Session owner's active local Agent starts the remote
endpoint in the background, before Browser is opened. The report returns without
waiting for readiness; a Browser click joins that work. Identity comes from the
active execution, never report fields or an inferred machine owner. Other reports
remain candidates only. Typing and mounting a panel do not create endpoints.

The visible conversation may preload its reported page after the remote endpoint
becomes active and a non-renewing status request confirms that exact endpoint.
This requires remote-preview capability and support for preserving an iframe's
browsing context during reparenting; local desktop viewing is excluded. The client
keeps at most one unopened page for two minutes, using the exact candidate path
and query. Opening Browser adopts the same frame, including a still-loading one,
and retains normal control authorization and health checks. Existing opened pages
are not replaced by speculation. Session/target/endpoint changes, backgrounding,
and unmount cancel preparation; late results cannot recreate it. No polling,
automatic retry, tunnel creation, or control keepalive is added. Unsupported
clients retain normal on-demand loading.

Preloading executes application JavaScript and HTTP/WebSocket requests before a
click. Those authenticated application requests may renew the normal tunnel idle
deadline, but unopened frames expire independently. Iframe load is not a promise
of application interactivity, and browser scheduling may limit background work.

## Ownership and access

The CLI owns the target-bound HTTP/WebSocket proxy, endpoint credentials, and
cloudflared child. Local viewing uses a separate loopback endpoint without a
cloud dependency. Remote viewing uses an ephemeral Quick Tunnel directly; no
Worker gateway, custom transport protocol, legacy link mapping, or fallback.
The two endpoints share forwarding code, never credentials or listeners.

Share creates or reuses the Session's one remote endpoint and copies its clean
ephemeral Quick Tunnel URL (`https://<random>.trycloudflare.com/...`). Anyone
with that link may view and interact without logging into Lody; remote Web Quick
Tunnels do not append a separate URL capability token, whereas local desktop
proxies and device-preview tunnels continue enforcing endpoint tokens. A link
holder cannot create, restore, or retarget a tunnel; workspace members control
Web preview lifecycle through workspace RPC.

Under `previewControl` v2, ordinary remote Web preview create, status, and
revoke run directly over workspace RPC without the `machine/preview-control`
handshake or Convex proof minting. Destructive `stopProcess: true` revoke,
simulator/emulator controls, and legacy `previewControl` v1 daemons continue
using the `machine/preview-control` handshake (with per-machine cached runtime
nonce) and signed control proofs. Keep the general `machine/status` response
unchanged for older clients. Machines without `previewControl` v1 require an
upgrade, not a legacy Preview fallback.

Only exact localhost or literal loopback targets are allowed. Requests remain
bound to the approved origin. Probe and forwarding use the same literal loopback
address, preserving the approved Host and TLS identity; ambient DNS or HTTP proxy
settings cannot redirect local target traffic. Credentials must not reach the development server,
annotation data, logs, or navigation history. Revocation invalidates credentials
and closes in-flight requests and sockets before releasing owned resources.

HTTP/WS forwarding maps an Origin equal to the exact bound viewer origin back
to the approved local origin, consistently with Host/Referer translation.
Foreign, opaque and missing origins remain unchanged so application cross-site
checks still apply. This mapping grants no access without endpoint credentials
and does not require weakening a development server's origin allowlist.

## Lifecycle and Browser

A lightweight lifecycle child owns each native connector and its temporary
configuration. Normal shutdown and loss of the CLI's private IPC connection
release those resources, including when the CLI is forcibly killed. This child
has no polling or restart policy and never owns the development server. Shutdown
completion waits for actual process exit; cleanup failure is an error. This does
not promise recovery when the lifecycle child itself is forcibly killed.

Remote state is `creating`, `active`, `closed` (with reason), or `failed`.
Active requires a successful public round trip to the proxy's built-in
`/__lody_preview_health` endpoint, independently of optional annotation and
without triggering application SSR. Failures retain their cause; there is no
automatic replacement or silent transport fallback. One Session serializes
creation and closure. Foreground Browser status refreshes and 1-minute keepalives
verify public reachability directly against `/__lody_preview_health(?renew=1)`
over HTTPS (falling back to Machine RPC for older daemons); CLI `getStatus`
returns in-memory tunnel state immediately without blocking on a public probe.
Forwarded application 4xx/5xx responses are not tunnel faults. Observational
checks cannot renew idle time or overwrite a newer endpoint.

Remote idle timeout is one hour. Authorized HTTP requests, application WebSocket
data, and a foreground remote Browser's low-frequency control heartbeat renew it.
Probes, status reads, invalid requests, protocol ping/pong, hidden Browser panels,
and local viewing do not. Expiration cannot be reversed by a late request.
Activity stays in CLI memory, not high-frequency shared document writes.

Browser exposes connection state as one address-bar status control with a
distinct icon and accessible name; opening it shows the short textual state,
the local/remote relationship, relevant diagnostics, and applicable recovery or
stop-sharing actions. It preserves the facts that Enter authorizes the exact
localhost target, link holders can access the shared preview, and remote sharing
stops after one hour idle. Expired/failed remote content is replaced with a
reason and one-click restore action, preserving the development address, path,
and query. Restore is new explicit authorization and loads a new endpoint
without replaying application operations. Browser explains that the share link
changed and offers copying it. Offline/ended Sessions show why restoration is
unavailable. Closing remote sharing never stops local viewing or the user's
development server. Panel unmount does not close the endpoint. Repeated reports for the same origin
join preparation or reuse its live endpoint. A newly reported origin replaces
pending preparation; revoke and Session cleanup also cancel queued preparation.
Returning to a mounted Browser preserves its page while status refreshes. A
control-plane request failure alone does not invalidate the current viewer URL;
authoritative closed/failed endpoint state does. Resolving the current address must not unmount its page; navigation to a
different origin still replaces the old content.

## Boundaries and verification

Quick Tunnels have temporary addresses, no SLA, a 200-in-flight-request limit,
and no SSE support. Errors are explicit. Fixed-version, integrity-checked
cloudflared is product-managed, never an unknown PATH binary or system service.
Application cookies are forwarded for HTTP and WebSocket requests after isolation
by Session and target origin locally and by endpoint remotely. Local viewers use
separate stable localhost subdomains; their names survive endpoint replacement but
capability values remain freshly generated. When an application sets cookies, the
proxy reissues the capability last so application cookies may be evicted instead.
Chromium limits partitioned cookies to about 10 KiB per embedded site and partition;
other browsers and direct JavaScript cookie writes are not covered by this result.
The proxy removes Domain, preserves Path and expiry, and forces Secure,
SameSite=None and Partitioned. Capability cookies never reach the application.
This relaxes application SameSite protections: the endpoint token and preserved
foreign Origin do not replace application CSRF defenses. Applications that rely
only on SameSite for CSRF protection need additional checks. Renamed cookies are
not transparent to application JavaScript reading or writing document.cookie,
and browser enforcement of __Host- and __Secure- name prefixes no longer applies;
OAuth and browser compatibility are not guaranteed. The local viewer host is
separate from the approved development target; target access remains loopback-only.
No iOS simulator work is included.

Implementation is in progress. Acceptance requires behavioral HTTP/WS tests,
deterministic idle/cancellation tests, actual iframe authentication on supported
clients, Browser recovery tests, binary lifecycle checks, and separate real-network
performance measurements. Passing proxy tests alone does not establish completion.

Evidence: [CLI preview](../apps/cli/src/preview/AGENTS.md),
[annotation contract](preview-annotation-availability.md).

Startup public-route verification allows up to 90 seconds for a newly allocated
route to propagate; active-route health checks remain bounded to five seconds.
DNS publication is an optimization with a three-second budget and progressive
retry backoff, not a requirement that local DNS agree with proxy DNS. Persistent
local negative answers fall back to the public `/__lody_preview_health` probe
within the original startup deadline.
Default create RPC callers allow eight minutes for acquisition and startup.

During startup, temporary network/host unreachability retries within that same
deadline without replacing the registered tunnel. Public HTTP connections try
available address families while preserving configured proxy routing and TLS
verification. Permanent certificate/authorization failures remain immediate;
active health checks retain their existing five-second, no-retry behavior.
