# Hosting MCP Apps in Lody sessions

Status: proposed
Translation: current

[中文](2026-09-30-mcp-apps-host.zh.md)

## Abstract

Codex renders a tool whose MCP server declares an MCP Apps UI (SEP-1865) as an
interactive embedded view, while Lody showed only "Ran mcp.…". The proposal keeps the
MCP connection in the agent: history stores a small descriptor, and the desktop fetches
the app's HTML, tool input and tool result on demand from the live agent through a
Machine RPC, sandboxing the view in an iframe. The app may read resources and call
tools only on its originating server, and only tools visible to apps. The main
trade-offs are that a view needs the session's agent to be running, so history viewed
later without one shows the app as unavailable, and that a remote machine trusts the
viewer's claimed identity, as it does for steer, goal and turn dispatch.

## Decision

- **Negotiation.** The Lody client advertises `clientCapabilities._meta.lody.mcpApps`
  only from the real session client; capability probes and history-catalog clients
  never render tool calls. An adapter emits `tool_call._meta.lody.mcpApp` only after
  that negotiation, and Lody uses the `_lody/mcp_apps/*` methods only when the agent
  advertised `agentCapabilities._meta.lody.mcpApps`.
- **Lazy storage.** `history-apply` stores `toolCall.mcpApp = {server, tool,
  resourceUri, appName?}` (strings at most 2048 characters, `resourceUri` must be
  `ui://`). Invalid descriptors are ignored, an oversized app name or any other meta
  field drops only that field, and an update without the meta keeps the stored
  descriptor. The field is optional, so older documents stay valid and older readers
  ignore it; HTML, input and result never enter the CRDT.
- **Transport.** One Machine RPC, `session/mcp-app`, local or over Streams, carries a
  discriminated request (`load`, `resource_read`, `tool_call`) with the viewer's
  `userId`; an unknown viewer sends nothing. The daemon checks machine access, then
  forwards with the agent's own session id. Failures are typed:
  `MCP_APP_UNAVAILABLE`, `MCP_APP_ACCESS_DENIED`, `MCP_APP_AGENT_ERROR`,
  `MCP_APP_RESPONSE_TOO_LARGE` (16 MiB less 64 KiB of serialized JSON: a real app's
  HTML was 7,091,831 bytes before escaping, and the daemon's 16 MiB local IPC response
  cap bounds it), and `MCP_APP_REQUEST_TOO_LARGE` (tool-call `arguments` over 1 MiB of
  UTF-8 JSON). An older daemon rejects the method, which the client reports as
  `MCP_APP_UNAVAILABLE`, as it does a timeout.
- **Remote trust.** Over Streams the claimed `userId` is trusted as steer, goal and
  `session/dispatch-turn` trust theirs: workspace RPC cannot authenticate it, and the
  machine owner's id passes without a backend check. A workspace member who forges it
  can already send turns as the owner, an identity boundary the
  [session access Spec](../../../../specs/session-access.md#accepted-trust-boundary-and-later-phases)
  accepts. App requests differ in returning tool results directly and leaving no history
  entry. Encrypted workspaces keep the method local-only (`E2EE_RPC_POLICIES`), and
  results cross Streams in plaintext, like steer and goal payloads.
- **No agent boot.** Goal control starts a Lody-owned turn when no agent runs. MCP
  Apps must not: opening history would spawn agent processes. Without a live agent the
  request reports `MCP_APP_UNAVAILABLE`.
- **Scoping.** Every request names the originating `toolCallId`. The adapter pins
  resource reads and tool calls to that call's server and rejects tools whose
  `_meta.ui.visibility` excludes `"app"`. Codex lists and calls `codex_apps` tools as
  `<connector>.<tool>` while the app's HTML calls the bare name. `codex_apps` aggregates
  many connectors on one server, so there an app name always resolves inside the
  originating tool's connector prefix and is forwarded namespaced; any other
  connector's tool is rejected, even by its exact name.
- **Sandbox.** The renderer hosts the view in a `credentialless` frame with
  `sandbox="allow-scripts"` (an opaque origin) and no preload, with a CSP derived from
  the resource's `_meta.ui.csp` and a deny-by-default fallback. `connectDomains` accepts `https://` and `wss://` origins,
  every other directive only `https://`; plaintext `http://` and `ws://` are always
  dropped. A wildcard source needs a dotted host, so `https://*.com` cannot admit a
  public suffix. The OSS desktop makes no product-cloud requests.
- **View sandbox.** Before writing the app document, the proxy installs in-memory
  `localStorage`, `sessionStorage` and `document.cookie`, so views that use them run
  without `SecurityError` and nothing reaches disk. `_meta.ui.domain` is not honored:
  Lody has no public sandbox domain.
- **Sandbox proxy scheme.** `srcdoc`, `blob:` and `data:` frames inherit the renderer's
  meta CSP, which has no `'unsafe-inline'`; checked in Electron 39.5.1 and Chromium 153,
  app inline scripts never run there. The frame therefore loads the fixed proxy page
  `lody-mcp-app://sandbox/`, whose response CSP is an upper bound (`https:`, plus
  `wss:` in `connect-src`). The
  renderer posts the app HTML after `sandbox-proxy-ready` (the SEP-1865 proxy
  handshake) and the proxy replaces its document; the per-app policy is prepended as
  the first `<head>` node. The renderer `frame-src` admits only this scheme besides
  its existing sources, so the frame cannot navigate to an arbitrary https page.
  Electron accepts a single `registerSchemesAsPrivileged` call, so the scheme joins
  the existing registration, and only the Electron renderer creates an app host.
- **Color scheme.** Some apps theme only from `prefers-color-scheme`. On real hardware
  in Dark (NowledgeMem), the product renderer's media query was dark but the
  out-of-process sandbox frame's stayed light. While a window has mounted MCP App frames
  (renderer reports first mount and last unmount; navigation, a gone renderer or closed
  contents also deactivate), main keeps one DevTools session (`mcp-app-frame-theme.ts`)
  sending `Emulation.setEmulatedMedia` with the `nativeTheme` value to the page and, via
  flattened iframe-only `Target.setAutoAttach` without pausing, to every out-of-process
  frame, re-sent by `syncNativeThemeWindows`; ChatGPT desktop themes its webviews the same
  way. If the session cannot attach, frames keep Chromium's value. A card sets `src` once
  activation is dispatched (at most one second), not applied: dark first paint relies on
  Chromium applying `Target.setAutoAttach` synchronously and queueing frame emulation
  until commit, and `@LODY-MCPAPP-001` asserts a dark first read to catch a change.
  Frames are indistinguishable before commit, so the window's other out-of-process frames
  (HTML preview, Managed Preview) get the value in-process frames already see. The frame
  element is transparent and pinned to `color-scheme: light`, because Chromium paints an
  opaque canvas behind a frame whose document's used scheme differs from the element's:
  in Dark, NowledgeMem (no declared scheme) composited blank areas as `rgb(255, 255, 255)`,
  with `light` as the card surface `rgb(19, 20, 22)`; `normal` stayed white. A view
  declaring `color-scheme: dark` would get an opaque dark canvas (not measured). The
  scenario samples a synthetic app's composited pixel against the card surface.
- **Display.** A completed call renders "Opened {app}" with the frame inline; fullscreen
  moves the same frame into a dialog (`moveBefore`, else reload and re-handshake). A
  failed call keeps the ordinary tool row; a missing host, read-only viewer or load
  error shows the app as unavailable. An app call is a result, never folded into an
  activity group. Collapsing hides the frame without unmounting it.
- **Retention.** Unmounting a virtualized row destroys the frame and all app state in it,
  so the three rows last seen with a running view stay mounted while their conversation
  is (`use-mcp-app-retention.ts`). Each holds a history lease, because an evicted turn
  becomes a placeholder row. The scroll engine already mounts arbitrary extra rows for
  native selection. Three bounds live documents of about 7 MB each; a fourth view evicts
  the oldest, which loads again when scrolled back.
- **Host context.** The official SDK validates `ui/initialize` and `host-context-changed`
  and disconnects on a mismatch, so dimensions always pair a width and a height
  constraint and `toolInfo`, which needs the full tool definition, is omitted. Input and
  result follow `ui/notifications/initialized`; every `sandbox-proxy-ready`, including
  after a reload, restarts the handshake. A component test checks the SDK's schemas.

## Alternatives considered

- Caching load results in a 32 MiB LRU across remounts saved the agent request but still
  restarted the app: a synthetic app lost its counter and inner scroll position, and a
  third 7.1 MB document already evicted one. Parking frames outside the list, as Managed
  Preview does, would also survive a session switch, but a parked frame needs its own
  bridge, theme and tool-call ownership.
- Storing the HTML and tool result in history makes views work offline but puts large,
  possibly sensitive payloads into the synced CRDT.
- Keeping the method local until remote requests carry a cloud-issued, target-verified
  proof, as [remote automation control](../../implemented/architecture/2026-10-30-remote-session-automation-control.md)
  does, would stop members from forging the viewer, but they can already send turns as
  the owner; it would remove remote views without closing that path. The
  owner-session envelope cannot authenticate the caller, because its key derives from
  the session id.
- Setting `color-scheme` on the iframe element (before or after load) or on the host
  root, and passing `styles.variables`, left the frame's media query light in the same
  NowledgeMem check. A `matchMedia` shim in the proxy page would not change CSS
  `@media` rules.
- Writing `color-scheme: dark` into the view document from the proxy also removed the
  white canvas in the NowledgeMem check, but it changes the app's own document and UA
  defaults, so the host pins its frame element instead.
- Pausing each frame at attach (`waitForDebuggerOnStart`) and resuming it after the
  emulation would guarantee the value before any script, but in E2E the sandbox frame
  stayed blank: its proxy handshake never completed.
- A per-app origin with `allow-same-origin` was rejected. Under `credentialless`,
  Chromium (Electron 43.7.6) keeps each load's nonce-partitioned storage in the default
  session's LevelDB permanently, and neither `clearData` nor `clearStorageData` removes
  it; without `credentialless`, views would see the default session's cookies.
  Persistent per-app storage needs a dedicated in-memory session (a `<webview>`
  partition), left for a follow-up.
- Awaiting the emulation commands before `setMcpAppFramesActive` resolves, and reporting
  a failure to the renderer, was deferred: the dispatch ordering already gives a dark
  first paint in E2E, a failure only means a light view, and the change adds an
  asynchronous activation that must not race a deactivation. Revisit if the scenario's
  first-paint assertion starts failing.

## Limits

In native subagent child sessions the Codex adapter attaches no `_meta.lody.mcpApp` and
refuses `_lody/mcp_apps/*`, so those calls render as ordinary rows. Views need the agent
that ran the tool (Codex falls back to `thread/read` after a restart). In encrypted
workspaces, views of sessions on another machine are unavailable. Views run in an opaque origin
(`Origin: null`, no IndexedDB or Cache Storage); Web Storage and cookies last one load
and are not `instanceof Storage`. A view that
declares no `color-scheme` keeps light native widgets in Dark: the Linux E2E run showed a
light scrollbar and default button. Emulated media is last-writer-wins per page: after
a Playwright client attached over CDP, the frame read light, also once the client had
detached, until the next Lody theme change. Opening DevTools gave the same reading in a
run that may have sampled the wrong page. A retained or collapsed view keeps running and
can call tools. Switching sessions unmounts views, and they load again only from a live
agent. Activation does not confirm the
emulation applied; a late or failed command paints light first, which media-query
`change` listeners correct. Unverified: whether page-level emulation alone would reach
the frame; the per-frame sessions make the outcome independent of that.
