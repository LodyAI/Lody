# Session Browser engines, Managed Preview, HTML viewer, annotations

The two browser engines, the loopback-only Managed Preview boundary, static HTML rendering, and visual annotation.

Scope: `packages/components/src/components/sessions`. Binding rules and the
pointer to this page live in
[that directory's AGENTS.md](../../packages/components/src/components/sessions/AGENTS.md);
this page is the full text of the rules summarised there.

- [Preview annotation availability](../../specs/preview-annotation-availability.md) separates
  page loading from optional annotation. Runtime loading reports are optional toolbar
  hints for in-frame navigation; native iframe load clears them independently. They
  never gate frame readiness or content visibility;
  missing runtime messages leave annotation unavailable without a timeout error or content
  cover. Reload can navigate the frame directly. Runtime control binds the first valid
  message from `window.parent`, never `document.referrer` (which changes after navigation).
  A data-free ready signal starts this handshake before page resources finish loading;
  one pending navigation is retained until the parent binds, keeping its policy in control.
  Tunnel readiness uses a proxy response marker independent of HTML injection; injection
  overhead that exceeds the response limit leaves the original document intact.

- Encrypted remote previews reuse the signed feature RPC for create, status/renewal
  and revoke. Missing host support and a verified non-writer are refused before
  signing; the receiving machine still checks current authority. No ordinary
  preview-control proof is minted for this path. The Browser shows the tunnel
  disclosure before creation and while viewing: page bytes pass through the tunnel
  service as plaintext, even though preview controls and comments remain protected.
  This entry does not depend on a local Agent. Public-browser navigation retains
  its declared host capability and cannot fall back to a preview iframe.

- Complete `.html` / `.htm` viewer text may switch between Monaco source and Managed Preview without
  a Machine RPC endpoint. Build a policy-owned document from the current complete viewer text,
  inject the shared annotation runtime, and run it in an uncached opaque-origin frame.
  Static frames must be destroyed as soon as the file
  tab or rendered mode becomes inactive; never park their JavaScript in the Browser frame cache.
  Keep CSP/referrer/base policy and the annotation runtime ahead of source scripts, map runtime
  messages to a file-path logical URL whose namespace distinguishes relative, POSIX-absolute,
  Windows-drive, and UNC paths. Same-document `#fragment` links stay inside the frame. Leave
  rendered mode on every other navigation request because local subresources/pages are not part of
  the single-document contract. Both desktop and mobile session file tabs default to rendered
  HTML preview, with the preview toggle switching to source code. Truncated documents never enter either HTML preview. The iframe is a
  permission boundary, not a promised
  renderer-process/thread boundary; do not claim arbitrary user JS cannot consume the app renderer.
  On the web, the frame uses `srcdoc` with only `allow-scripts`. CSP governs the initial
  document and may cease to apply after self-navigation. Do
  not describe the executable self-contained/no-network rule as a hard browser guarantee.
  `getExecutableHtmlPreviewSupport()` decides whether scripts may run: `automatic` with
  credentialless iframes (Chromium); `opt-in` on WebKit (every iOS browser), where a
  self-navigation is an ordinary request and frame JS shares the app's main thread, so the
  rendered view starts read-only and runs scripts only after the user presses "Run scripts"
  for that exact document text (revoked when rendered mode ends or the text changes; the frame
  cache refuses an executable static frame there without `scriptsOptedIn`); `unsupported`
  (Gecko and any other engine) never runs them. The read-only fallback is `ReadOnlyHtmlPreview`: an empty sandbox,
  script-blocking CSP, and a document stripped of navigation, scripts, nested documents, and
  SVG mutation. It preserves inline CSS and embedded media but offers no script interaction
  or annotation. Any executable static document goes through `useManagedPreviewFrame`
  (frame policy from the frame cache, runtime handshake, navigation policy); never build a
  second executable iframe. When page script replaces the document, the runtime's `pagehide`
  unload signal (with a parent-initiated load as fallback) removes the frame at once and is
  treated as a navigation request that leaves rendered mode. This narrows, but does not close,
  the window in which a replacement page can run; the outgoing request has already been sent.

- When a chat attachment opens as a standalone file, Electron previews complete HTML with
  inline scripts automatically. Web and mobile attachments use `ReadOnlyHtmlPreview`.
  Source and Copy preserve the uploaded text. See the
  [attachment and mobile preview decisions](../notes/implemented/feature/2026-10-13-mobile-html-preview.md).
  Electron loads executable static documents through a fixed
  `lody-html-preview://static/index.html` bootstrap with its own restrictive CSP so they
  can run without changing the renderer's script policy. The shell sends a one-shot
  message port. Only the current iframe's opaque window receives the prepared document
  through that port. The endpoint has no file token or access to sibling assets.
  `allow-forms` lets local submit handlers run, while `form-action 'none'` blocks submissions.
  Main blocks cross-document navigation from this frame.

- Desktop direct HTML preview applies when the
  file is on this desktop's machine and `useSessionFileActions().resolveHostPath` yields its
  absolute path. Large HTML files keep a paged, read-only source view and open the complete
  file from disk through the same preview protocol. Entering rendered mode opens the preview
  directly with JavaScript enabled (`allowScripts: true`) without a confirmation dialog. Electron
  main (`machineRpc.openHtmlPreview`) serves local regular files from a fresh
  `lody-html-preview://<random token>/` origin. Relative CSS, scripts and images load, including
  from sibling, parent and hidden directories, and reload re-reads disk. The iframe sandbox
  allows scripts, same-origin and forms, never modals, popups or top navigation (when
  `allowScripts` is false, the sandbox stays empty and the response carries `script-src 'none'`).
  The unique origin keeps that cross-origin to the renderer. Main's `will-frame-navigate` guard
  keeps a preview frame on `lody-html-preview:` URLs, and the default session refuses every
  permission a preview requests. The renderer CSP admits the scheme only in `frame-src`. Main
  refuses non-regular files and other machines. A null answer falls back to static preview for complete
  text or to the paged source for large files. This mode has no annotation or script toggle,
  shows the saved file rather than unsaved editor text, and with scripts allowed the page can
  read local files and reach the network. Remote files and Web sessions use static preview.
  The standalone mobile project browser treats repository HTML as untrusted: it opens the
  read-only preview with the eye toggle and runs scripts only behind an explicit "Run
  scripts" opt-in (`StaticHtmlScriptPreview`, no annotation), on any engine that supports it.
  The session rendered frame exists only while
  its viewer tab and containing sidebar are visible. Key the file viewer by session + tab so switching
  session targets resets the HTML mode to that surface’s default.
- Session Browser has strict dual engines, split on exactly one question: is the address the
  agent machine's own LOOPBACK? Only that uses Managed Preview, where the machine opens one
  approved port on itself; those are the only pages eligible for Visual Annotation. Everything
  else — public sites AND private LAN / `.local` / `host.docker.internal` — uses the declared
  public-browser capability (Electron `WebContentsView` today), which is the user's own browser
  on the user's own machine reaching the user's own network. Never fall back from a missing
  public engine to iframe, system browser, CLI, Preview Gateway, or a different Machine RPC plane.
  INVARIANT — a managed preview is never a pivot: routing a LAN address through the machine
  would let whoever holds the tunnel reach hosts behind that machine that they could never reach
  themselves, and the approver sits on the OTHER side of the tunnel, so approval cannot make it
  safe. `parseBrowserAddress` never routes LAN there and `PreviewTargetApproval.targetClass` is
  the literal `'loopback'`, but the CLI's `normalizeTarget` is the authoritative rejection.
  The public engine has NO network guard — no resolver check, no per-request hostname policy.
  It is a sandboxed view with no preload, script injection, or agent tool. Its only page
  capture is the freeze frame `captureSnapshot` returns to the renderer, so the only reader of what it renders is the person looking at it, and it is strictly less
  capable than the user's own Chrome. The DNS guard it once had broke every fake-IP proxy user
  (Clash, Surge, sing-box, Shadowrocket — all their answers land in `198.18.0.0/15`) while
  protecting nothing. The engine split is therefore by hostname TEXT: a public name that
  RESOLVES to loopback still opens in the public engine. Do not document it as
  resolution-accurate.
  A guard must return if the view gains a non-human READER, attached to that path rather than
  to human navigation. A non-human NAVIGATOR already exists and is handled here, not in
  Electron: a Managed Preview page is served by the agent machine, so the navigation requests
  its injected script posts up (`onNavigationRequest`) are agent-authored. Those
  carry `fromPage`, and `openAddress` refuses a private-LAN destination for them —
  public is an ordinary external link and loopback still needs its own approval in the managed
  branch, but a LAN address would open silently on the USER's network at a page's request.
  Only the address bar may reach one.
  The composer info-bar Browser action is an explicit candidate-navigation request, not merely a
  panel-open action. It opens the reported candidate even when another page is already visible.
  Reports validate and record loopback candidates without opening tunnels.
  Same-machine desktop navigation acquires a local proxy. Remote navigation
  authorizes the exact target and creates or reuses a Quick Tunnel. Sharing
  from the desktop keeps the local viewer mounted even if tunnel creation fails.
  Enter on a typed loopback address and Share likewise authorize the exact target,
  without a second confirmation. No candidate is required for a user-started server.
  The approver is any authenticated user with Session machine/project access (machine owner or authorized team member; encrypted workspaces still require a verified writer role).
  Desktop `SessionDetail` keeps up to five recently-opened `SessionBrowserPanel` instances mounted in stable insertion order (avoiding DOM `insertBefore` iframe reloads) with `active={false}`, `inert`, and `visibility: hidden` across conversation and tab switches for a 10-minute background TTL, while explicit Browser tab close removes that session immediately; `managed-preview-frame-cache.ts` likewise parks frames across full unmount in an inert offscreen non-zero container with the same 10-minute background TTL.
  Consume the request after handling it so a later panel remount cannot replay stale user intent —
  but NOT while the candidate is still in flight. Session meta carries only the candidate status;
  its target lives in the session doc `preview` state, and the two planes sync independently, so a
  click landing between those writes must wait for the doc (bounded by the doc reaching `synced`)
  instead of consuming the request and leaving an empty panel.
  `SessionPreviewPreload` consumes the visible conversation's existing preview document.
  An available candidate plus active endpoint verifies liveness directly via the
  proxy's `/__lody_preview_health` endpoint (without renewal), falling back to a
  non-renewing status RPC only for older daemons without the health endpoint;
  only a matching live endpoint may load the candidate's exact path/query. Remote-preview
  capability and atomic iframe moves are required; local Electron routes are skipped.
  `managed-preview-frame-cache.ts` owns one speculative frame outside its opened-page LRU,
  in an inert offscreen host with a nonzero viewport. Browser acquisition moves that same
  frame into its surface, then releases the preparation host and its two-minute timer.
  Subsequent preparation cleanup cannot destroy the claimed page. Target/endpoint changes,
  unmount, and backgrounding dispose unclaimed work. Expiry does not retry, and no poller
  or control keepalive is added. Application scripts and traffic do run before the click;
  their ordinary requests can extend tunnel idle time within this bounded
  preparation lifetime. Unsupported engines retain on-demand loading. Browser still
  verifies live status when opened. Candidate navigation waits for
  that initial observation, avoiding a redundant create and empty viewer state that
  would otherwise discard a prepared frame before it could be adopted.
  When a live Quick Tunnel URL is present in cache or the session doc, Browser verifies
  liveness and performs foreground 1-minute keepalives directly against
  `/__lody_preview_health(?renew=1)` over HTTPS without hitting Machine RPC; older daemons
  or missing URLs fall back to Machine RPC (skipped while `machineOnline === 'offline'`).
  Hidden panels, background documents, local viewers, and observational queries do not
  renew remote access.
  Creation/revoke fences stale status responses. Navigation progress keeps existing
  content mounted, and a failed status RPC retains the current viewer URL; only
  an authoritative endpoint state invalidates it. The toolbar and expiry placeholder share
  `PreviewConnectionStatus`; restore retains the logical address/path/query and explicitly
  requests a new endpoint, then offers the replacement share link. Local content stays mounted
  when remote sharing expires. The endpoint owner, not the panel, enforces the one-hour deadline.
  An empty Browser must always say WHY it is empty — a bare globe reads as a broken panel. With no
  reported candidate the empty state names that (the agent never called `lody_report_preview_candidate`,
  which is the common case, not a bug); with one, an idle desktop panel points at the address bar. Mobile Browser clicks
  request candidate navigation automatically. While that request waits for the initial
  status read or candidate document, and while its endpoint is being opened, the mobile
  panel shows “Establishing network connection” instead of address-entry instructions.
  Explicitly reopening an existing Browser retains its current page.
  Annotation mode installs a full-viewport transparent interaction layer inside the managed page;
  it must remain the pointer target while hit-testing temporarily ignores it to inspect the page
  below. Do not revert to listener-only interception, which lets page pointer handlers activate.
  Draft and persisted comment UI render outside the iframe, so both must be registered with the
  injected runtime as tracked anchors. Their overlay position must come from refreshed resolved
  rects on page scroll; an initial click rect is only a pre-resolution placeholder.
  Injected annotation target payloads use path-relative `page.url` values; resolve them against the
  logical preview URL before stripping capability parameters. Treat parse failures as visible runtime
  errors instead of silently dropping the selection message.
  Creating a new preview comment immediately stages its visual-annotation reference in the matching
  session composer through the idempotent `addVisualAnnotationReference` path. Existing-comment
  controls use the separate toggle path so users can remove or re-add a staged reference.
  Preview comment create/resolve/unresolve/submitted writes MUST go through
  `runtime.writer.mutatePreviewVisualComments`; never call the preview comment store's `setState`
  from UI code. Preview comments are renderer-authored user data on every platform.
  Preview shortcut passthrough splits by host window: detached Browser windows
  (`SIDE_PANEL_REGISTRY.browser.detachedShortcutPassthrough`) receive web-page shortcuts
  directly while OS window focus owns escape (plain `Escape` reaches the page natively and
  `Cmd/Ctrl+W` still closes the window); docked sidebar previews opt in via a single
  `focusCapture` target (`useManagedPreviewFocus` for Managed Preview iframes and native
  `publicBrowser.focus` leases for `PublicBrowserSurface`), showing a reserved 2px focus frame
  and toolbar `Esc` pill without layout shift, yielding Lody shortcuts while focused, and
  exiting on `Escape`, outside clicks, annotation mode, or any blocking overlay detected by
  `lib/blocking-overlay.ts`. Static HTML file previews omit `focusCapture` and do not capture
  shortcuts or `Escape`.

## Desktop public browser sessions & cookie import

- **Shared persistent partition**: Desktop public-browser `WebContentsView` surfaces and their
  OAuth popups share `PUBLIC_BROWSER_PARTITION` (`persist:lody-public-browser`, defined in
  `apps/electron/src/main/services/public-browser-state.ts`). This partition is strictly separate
  from `session.defaultSession` so untrusted website storage never mixes with Lody's auth or E2EE
  state, and is cleared on `hard` desktop local reset (`local-reset-service.ts`).
- **OAuth compatibility & popup parity**: The shared public-browser session strips `Electron/`
  and `Lody*/` tokens from its User-Agent, permits only `clipboard-sanitized-write` and
  `fullscreen`, and blocks downloads (`will-download`). `setWindowOpenHandler` allows auxiliary
  OAuth/SSO popups (`disposition === 'new-window'` or explicit popup window features targeting
  `about:blank` or a `public-web` URL) using the exact same `PUBLIC_BROWSER_WEB_PREFERENCES`
  (sandbox, context isolation, no preload) and attaches `will-navigate` + `will-redirect`
  engine-routing guards to the child window so popups cannot escape into loopback or non-HTTP(S).
  Context-menu navigation routes through `goBack`/`goForward`/`reload` so `navigationSequence`
  stays synchronized, and external links reuse `openExternalUrl` (`@/lib/native-browser`).
- **On-demand per-domain cookie import (`browser-cookie-import-service.ts`)**:
  - `listProfiles()` inspects only profile metadata (`Local State`, `profiles.ini`, cookie DB file
    presence) and MUST NEVER touch macOS Keychain.
  - `importCookiesForUrl()` runs strictly in Electron main and NEVER returns cookie plaintext over
    IPC (only domain, imported/skipped counts, and browser/profile labels).
  - Imports and per-site clears resolve scope through the complete Public Suffix List (`tldts`,
    `allowIcannDomains: true`, `allowPrivateDomains: true`) so independent sites under public or
    private suffixes (e.g. `a.blogspot.com` vs `b.blogspot.com`, `example.com.pk`) never cross
    boundaries. When a host has no registrable domain (IPs, bare public suffixes like `co.uk`, or
    unlisted internal/LAN hosts), scope falls back to exact-host-only (`matchSubdomains: false`).
  - Partitioned and non-default container cookies cannot preserve their original isolation semantics
    in Electron's flat cookie store and MUST be skipped (Chromium rows with non-empty
    `top_frame_site_key` / CHIPS; Firefox rows with non-empty `originAttributes` such as
    Multi-Account Containers, First-Party Isolation, State Partitioning, or Private Browsing).
  - Firefox `cookies.sqlite` stores `expiry` in Unix milliseconds starting at SQLite
    `PRAGMA user_version >= 16` (seconds in older schemas); convert to Unix seconds before expiry
    filtering and `session.cookies.set`.
  - Async post-import and post-clear reloads MUST be fenced (`captureReloadGuard`) on the original
    `PublicBrowserRecord` instance, `navigationSequence`, and `committedUrl` captured before the
    async work starts, so navigating away while an import/clear is in flight never reloads the new
    page.
  - Cookie databases are copied alongside `-wal` / `-shm` sidecars into a temporary directory
    snapshot (cleaned in `finally`) and read via `better-sqlite3` (`readonly: true`) so running
    browsers are never locked or mutated.
  - macOS Chromium decryption (`v10` AES-128-CBC with Keychain Safe Storage PBKDF2-SHA1 key cached
    in memory only, keyed by `service\0account`) verifies and strips the 32-byte `SHA-256(host_key)`
    prefix added in Chrome 130+ (`meta.version >= 24`); hash mismatches return `null`.
  - Electron `session.cookies.set` conversion omits `domain` on host-only cookies (preventing
    Electron from widening them into `.host` domain cookies) and skips expired cookies; Chromium's
    native `cookies.set` validation handles RFC 6265 prefix/SameSite rejection.
  - Deliberate platform boundaries: never probe Safari's TCC-protected `Cookies.binarycookies`
    (avoiding Full Disk Access prompts) and never attempt to bypass Windows Chromium `v20`
    App-Bound Encryption (cross-platform Firefox remains supported and persistent sign-in inside
    Lody covers all other sites).
- **Native view overlay ordering & bounds**: `PublicBrowserSurface` passes `{ includeMenus: true }`
  to `observeBlockingOverlay` so opening toolbar menus or `PublicBrowserSessionMenu` hides the
  native `WebContentsView` instead of letting it paint over DOM overlays. Before hiding an active
  healthy view for an overlay, `PublicBrowserSurface` requests a bounded renderer-only freeze-frame
  JPEG via `publicBrowser.captureSnapshot`, paints it into the host backdrop before calling
  `setVisible(false)`, and clears it once the view becomes visible again (never persisted or exposed
  to agents/CLI). `normalizePublicBrowserBounds` scales renderer CSS pixel bounds by
  `hostWindow.webContents.getZoomFactor()` and clamps edge overshoot to the host window content
  area while still rejecting completely off-screen rects.
