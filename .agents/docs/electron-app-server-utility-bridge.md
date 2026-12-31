# Electron `utilityProcess` + `MessagePortMain` Bridge for `lody-app-server`

This document explains how Lody Desktop connects sandboxed Electron Renderer windows to the local Rust `lody-app-server` daemon **without routing data-plane traffic through the Electron Main thread** and **without opening any `127.0.0.1` loopback TCP port**.

Its lifecycle, brokering, binary framing, and teardown invariants are modeled directly on Microsoft VS Code's production `utilityProcess` + `MessagePortMain` architecture (`SharedProcess`, `ExtensionHost`, `PtyHost`, and `UtilityProcessWorker`).

Implementation: `apps/electron/src/main/app-server-bridge.ts` (bridge runtime), `apps/electron/src/main/services/app-server-bridge-manager.ts` (lifecycle and port brokering), `apps/electron/src/main/services/app-server-runtime.ts` (server host FSM and access epochs), `apps/electron/src/main/services/local-socket-channels.ts` (shared Electron-free local socket primitives), `packages/shared/src/node/local-daemon-run-file.ts` (pure leaf daemon run-file reader), `apps/electron/src/preload/app-server-bridge.ts`, `apps/electron/src/renderer/src/app-server-bridge-client.ts`, `apps/electron/src/renderer/src/app-server-doc-bridge.ts`, and `apps/cli-rs/bins/lody-app-server/src/transport.rs`.

---

## 1. Why This Architecture Exists

1. **Electron Main must never sit on the hot data path.** Electron's Main process shares a single-threaded Node.js event loop with the Chromium browser UI thread (window chrome, native menus, OS input, IPC routing for every window). Proxying high-frequency session streams, Roost history pages, or `Today` CRDT binary frames through Main starves OS UI events and freezes every window (see Slack's Main-thread stall postmortem, 2019-06-12).
2. **Loopback TCP (`127.0.0.1`) is an unacceptable local attack surface.** Sandboxed Chromium Renderers cannot open Unix Domain Sockets (UDS) or Windows Named Pipes directly, while any `127.0.0.1:<port>` listener is reachable from arbitrary websites via Cross-Site WebSocket Hijacking (CSWSH) and DNS Rebinding (e.g., Tailscale `CVE-2022-41924`, Claude Code IDE `CVE-2025-52882`, MCP Inspector `CVE-2025-49596`, OpenCode `CVE-2026-22812`, Anytype `CVE-2026-31863`).
3. **One-time Main brokering + `utilityProcess` solves both.** Main validates each Renderer window once, mints a `MessageChannelMain` pair, hands `port1` to the Renderer and `port2` to a dedicated `app-server-bridge` `utilityProcess`. Chromium re-routes the underlying Mojo message pipe directly between Renderer and `utilityProcess`, so **zero data-plane frames traverse Main**, while UDS/Named Pipe paths, auth tokens, and OS sockets stay completely outside the Renderer sandbox.

---

## 2. Process & Trust Topology

```mermaid
flowchart LR
  subgraph Main["Electron Main (Control Plane Only - Zero Data-Plane Traffic)"]
    Host["AppServerRuntime (spawn, handoff, Run local agent toggle)"]
    Gate["AppServerBridgeManager: sender validation & MessageChannelMain broker"]
    Auth["AuthService / Account & Access-Loss Control Signals"]
  end

  subgraph Bridge["Electron utilityProcess: app-server-bridge"]
    Mux["Per-Window Connection Registry + Access-Epoch Fence"]
    AuthZ["UiClient Method / Workspace Authorization & Schema Validator"]
    Flow["Per-Window Bidirectional Byte-Credit Backpressure Controller"]
    Conn["Per-Window UDS (0600) / Windows Named Pipe Connections"]
  end

  subgraph UI["Sandboxed Electron Renderer (sandbox: true, contextIsolation: true)"]
    Preload["Preload Bridge (window.postMessage handoff only)"]
    App["UI Store + Lightweight Today LoroDoc ExternalDocBridgePort"]
  end

  subgraph Rust["lody-app-server (Single Rust Binary)"]
    Core["loro-repo-rs + loro-e2ee + Toggleable lody-daemon"]
  end

  Gate -. "1. One-time port1 transfer" .-> Preload
  Preload -. "window.postMessage" .-> App
  Gate -. "1. One-time port2 + window scope" .-> Mux
  Auth -. "Account switch / revocation fence" .-> Mux
  Host <-->|"DesktopHost Control Pipe"| Core
  App <== "2. Direct Mojo MessagePort (Uint8Array, >64KiB auto-SHM)" ==> Mux
  Mux --- AuthZ --- Flow --- Conn
  Conn <== "3. OS-Protected UDS (0600) / Named Pipe" ==> Core
```

### Ownership Boundaries

| Process                                    | Owns                                                                                                                                                                                                                                                                                                                                          | Never Touches                                                                                                                                             |
| :----------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Electron Main**                          | Spawning/handoff/shutdown of `lody-app-server` and `app-server-bridge`; `DesktopHost` control (`daemon/start`, `daemon/stop`, `host/auth-token`); one-time `senderFrame` validation and `MessageChannelMain` creation; pushing account-change and access-loss invalidations to `app-server-bridge`.                                           | High-frequency workspace/session/Roost/Today data frames, CRDT snapshots, binary serialization, or per-chunk stream routing.                              |
| **`app-server-bridge` (`utilityProcess`)** | One UDS/Named Pipe connection, handshake, credit state, request table, and subscription state per window to `lody-app-server`; per-window `MessagePortMain` registry; schema validation of untrusted Renderer frames; `authorizeUiClientRpc` and `(accountEpoch, workspaceEpoch)` fencing; per-window bidirectional byte-credit backpressure. | OS window management, Electron `safeStorage`/cookies directly, or trusting Renderer-supplied workspace/account claims without Main-pushed scope bindings. |
| **Renderer + Preload**                     | UI rendering; lightweight local `LoroDoc` instances for rich editors (`Today`, `Schedule`, `PreviewComment`, `Prompt Shortcuts`) via `ExternalDocBridgePort`; opaque `MessagePort` handle.                                                                                                                                                    | Socket paths, `app-server.json`, bearer tokens, raw `ipcRenderer`, or arbitrary filesystem/socket APIs.                                                   |

---

## 3. `utilityProcess` Lifecycle, Crash Recovery & Build Integration

Derived from VS Code's `src/vs/platform/utilityProcess/electron-main/utilityProcess.ts`, `src/bootstrap-fork.ts`, `src/vs/platform/sharedProcess/electron-main/sharedProcess.ts`, and `src/vs/platform/extensions/electron-main/extensionHostStarter.ts`.

### 3.1 Electron Build Entry

`apps/electron/electron.vite.config.ts` and `electron.cloud.config.ts` declare a dedicated entry point (`main.build.lib.entry`) alongside `index` and `native-storage-smoke`:

- Entry: `'app-server-bridge'` → `src/main/app-server-bridge.ts`
- Forked via `utilityProcess.fork(bridgeEntryPath, args, options)` with:
  - `serviceName`: unique monotonic name `` `lody-app-server-bridge-${instanceId}` `` — mandatory for correlating Electron's app-wide `child-process-gone` event.
  - `stdio: ['ignore', 'pipe', 'pipe']` decoded with per-stream `new StringDecoder('utf-8')` (prevents multi-byte UTF-8 corruption across chunk boundaries) and routed into `desktop-log.ts`.
  - `allowLoadingUnsignedLibraries`: keep `false` for `app-server-bridge` (it uses pure Node `net.Socket` + JS framing; no unsigned native addons needed).
- **Pre-startup chunk isolation (`out/main/index.js`):** Keep credential stores and business modules behind dynamic imports so the Rollup entry `out/main/index.js` emits zero pre-startup local `./*.js` chunks before desktop ownership acquisition. `packages/shared/src/node/local-daemon-run-file.ts` is kept as a pure leaf module (`node:fs` and `zod` only, re-exported from `packages/shared/src/node/local-ipc.ts`) so `app-server-bridge.ts` can call `tryReadLocalDaemonRunFile` directly without pulling shared daemon-update code into a pre-startup chunk.
- **Shared Electron-free local socket primitives:** `apps/electron/src/main/services/local-socket-channels.ts` owns `LocalTerminalChannel`, `LocalDataPlaneChannel`, `createBoundedJsonLineSplitter` (UTF-8 byte-capped line splitting), `BoundedSocketWriteQueue`, `SocketLivenessWatchdog`, `ExponentialBackoffTimer`, and fail-closed Zod frame parsers. `app-server-bridge.ts`, `terminal-relay.ts`, and `loro-data-plane-relay.ts` share these primitives while keeping `WebContents` dispatch in the relay shells.

### 3.2 Environment Sanitization (`createEnv`)

Before calling `utilityProcess.fork()`:

1. Strip dangerous variables case-insensitively (`DEBUG`, `NODE_OPTIONS`, `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`), plus the `LODY_APP_SERVER_*` token/secret variables, matching VS Code's `removeDangerousEnvVariables`.
2. Inject only explicit non-secret configuration (`LODY_BRIDGE_PARENT_PID = String(process.pid)`, `LODY_BRIDGE_SERVICE_NAME`, data-dir/channel metadata). Deliver daemon auth tokens over `process.parentPort` after startup rather than via `process.env` (prevents exposure in OS process listings).
3. **String-coerce every env value (`env[k] = String(v)`):** Electron fails to start a `utilityProcess` if any env property is non-string (e.g., `undefined` or `number`).

### 3.3 Two-Stage Readiness Barrier

Mirror VS Code `SharedProcess` (`sharedProcess.ts`):

1. **Stage 1 (`ipcReady`)**: Main awaits `child.once('message', msg => msg.type === 'bridge:ipc-ready')` before delivering auth/endpoint config and brokering ports.
2. **Stage 2 (`initDone`)**: `app-server-bridge` validates and stores the endpoint, reusable UI token, and initial access epochs from `bridge:configure`, then sends `bridge:ready`. Pending window port acquisitions queue cleanly behind this barrier with a bounded timeout. Each attached window then opens its own UDS/Named Pipe connection to `lody-app-server`, completes its `initialize`/`initialized` handshake, and receives `ready` on its `MessagePort`.

### 3.4 Crash / OOM Detection & Sliding-Window Circuit Breaker

Never rely solely on `child.on('exit', code)` — Electron only passes an integer exit code with no crash/OOM reason.

1. Listen to **both**:
   - `child.on('exit', (code) => ...)`
   - `app.on('child-process-gone', (_event, details) => ...)` filtered by `details.type === 'Utility'` and the instance's `serviceName`, capturing `details.reason` (`'clean-exit' | 'abnormal-exit' | 'killed' | 'crashed' | 'oom' | 'launch-failed' | 'integrity-failure' | 'memory-eviction'`).
2. **Sliding-window circuit breaker** (matching VS Code `ExtensionHostCrashTracker`):
   - Allow automatic restart + re-brokering of active windows when crashes within a 5-minute window are `< 3` (exponential backoff: 250ms, 1s, 3s).
   - On the 3rd crash within 5 minutes — or on fatal errors (`launch-failed`, `integrity-failure`, protocol version mismatch, `ENOSPC`, `EMFILE`) — stop auto-restarting and report through `onRecoveryRequired`. `AppServerRuntime` records the active recovery event in `getStatus().recovery` (so newly opened or reloaded windows observe it on mount) and notifies `onRecoveryStateChanged`. `application.ts` broadcasts `app.appServerRecovery` to all product windows, which display a non-modal recovery banner offering Retry (`app.retryAppServerBridgeRecovery`, resetting the breaker and re-issuing ports) for non-fatal trips and Restart Lody (`app.relaunchForAppServerCutover`), clearing automatically once the bridge reports ready again.

### 3.5 Graceful Shutdown, Zombie Guard & Orphan Prevention

1. **Graceful shutdown**: On app quit (`desktop-shutdown.ts`), send `{ type: 'bridge:shutdown' }` over `parentPort` so `app-server-bridge` closes all `MessagePortMain` handles and flushes/closes each window's UDS/Named Pipe connection cleanly.
2. **Bounded force-kill (`waitForExit`)**: Race `exit` against a `6000 ms` deadline (well inside Electron Main's 15s quit budget); if still alive, call `child.kill()`.
3. **Post-exit zombie safeguard (`microsoft/vscode#194477`, 2023-09-29)**: Electron can emit `'exit'` while the OS process remains wedged at 100% CPU. Schedule a `1000 ms` probe via `process.kill(pid, 0)`; if it does not throw `ESRCH`, send `process.kill(pid)`.
4. **Child-side parent-PID watchdog (`bootstrap-fork.ts`)**: Inside `app-server-bridge`, run a 5-second interval checking `process.kill(parentPid, 0)` and calling `process.exit(0)` if Electron Main died via `SIGKILL`/segfault.

---

## 4. Eight-Step `MessagePortMain` Brokering & Teardown Sequence

Derived from VS Code's `ipc.mp.ts`, `ipcMain.ts`, `preload.ts`, and `sharedProcess.ts`.

```mermaid
sequenceDiagram
  participant R as Renderer (Main World)
  participant P as Preload (Isolated World)
  participant M as Electron Main
  participant U as app-server-bridge (utilityProcess)

  R->>P: 1. acquireBridgePort(nonce) [arms listener BEFORE request]
  P->>P: 2. ipcRenderer.on('lody:bridge-port', onPort)
  R->>M: 3. ipcRenderer.send('lody:acquire-bridge-port', nonce)
  M->>M: 4. Validate event.senderFrame (parent===null & origin allowlist)
  M->>M: 5. Create MessageChannelMain { port1, port2 }
  M->>U: 6. child.postMessage({ type: 'attach-window', windowId, scope }, [port2])
  alt e.sender.isDestroyed()
    M->>M: port1.close() (prevents utilityProcess leak!)
  else alive
    M->>P: 7. e.sender.postMessage('lody:bridge-port', nonce, [port1])
    P->>P: ipcRenderer.off(...) & match nonce
    P->>R: 8. window.postMessage(nonce, '*', [port1])
    R->>R: Verify e.source === window && nonce, bind BufferedEmitter, port1.start()
  end
```

### Mandatory Electron / VS Code Invariants

1. **Arm preload before requesting (`electron-browser/ipc.mp.ts`)**: Generate a random UUID `nonce` and attach the `ipcRenderer.on` listener synchronously _before_ sending the acquire request to Main so a fast Main reply is never missed.
2. **Validate `event.senderFrame`, not just `event.sender` (`ipcMain.ts`)**: Require `senderFrame !== null`, `senderFrame.parent === null` (main frame only; blocks iframes/subframes), and exact origin match against the trusted desktop origin (never check raw substring URLs).
3. **`contextBridge` cannot transfer `MessagePort` (`electron/electron#27024`, 2020-12-15)**: Under `contextIsolation: true`, preload MUST forward ports into the Main World via `window.postMessage(response, '*', e.ports)`, immediately unregister its `ipcRenderer` listener on match, and Renderer MUST verify both `e.source === window` and `nonce` equality. Never expose side-effecting getters on `contextBridge` (`electron/electron#25516`).
4. **Destroyed-window race guard (`sharedProcess.ts`)**: If `app-server-bridge` startup was async and `e.sender.isDestroyed()` became true before transferring `port1`, Main **MUST call `port1.close()`** so `port2` receives `'close'` in `app-server-bridge` instead of leaking forever.
5. **Attach listeners before `port.start()` (`electron/electron#38121`, 2023-04-25)**: `MessagePortMain` buffers incoming messages silently until `port.start()` is called. Attach `'message'` and `'close'` first, route incoming messages through a `BufferedEmitter` (microtask-ordered drain) if downstream consumers attach asynchronously, and **drop empty frames (`data.byteLength === 0`)** emitted during port teardown (`common/ipc.mp.ts`).
6. **Teardown on BOTH reload and close (`microsoft/vscode#291346`, 2026-01-28)**:
   - Main hooks `webContents.on('did-navigate', ...)`, `webContents.on('render-process-gone', ...)`, and `webContents.on('destroyed', ...)` to notify `app-server-bridge` to `.close()` the old window port immediately.
   - Inside `app-server-bridge`, `port2.on('close', ...)` cancels all in-flight RPCs for that window, sends a wire `close` frame, closes only that window's UDS/Named Pipe connection so `lody-app-server` frees its observations and `DesktopWindow`, and clears that window's send/credit queues without affecting other windows.
   - Inside Renderer, teardown rejects every pending RPC promise with a cancellation error and sets `port.onmessage = null; port.close()`.

---

## 5. Binary Passing & Bidirectional Backpressure Bridge

### 5.1 Binary Payloads over `MessagePortMain` (Zero Base64, No Transfer List Trap)

- **Do NOT pass `ArrayBuffer` in the `transfer` argument of `MessagePortMain.postMessage(msg, transfer)`**: Electron's `MessagePortMain` only supports `MessagePortMain[]` in `transfer`, not `ArrayBuffer[]` (`electron/electron#34905`, 2022-07-13: passing an `ArrayBuffer` detaches the sender's buffer and **silently loses the payload**). Furthermore, Node `Buffer` instances slice from a shared 8 KiB pool slab (`Buffer.poolSize`) whose backing `ArrayBuffer` cannot be detached safely.
- **Correct pattern**: Post a structured envelope containing **raw `Uint8Array` views** (`{ meta, payload?: Uint8Array }` — matching VS Code's `SerializableObjectWithBuffers` / `BufferWriter`).
  - Zero Base64 33% bloat and zero JSON number-array blowup (3.6× size / 1.8s UI stalls observed in JSON-only WebView IPC benchmarks).
  - Under the hood, Chromium Mojo's `mojo_base::BigBuffer` (`kMaxInlineBytes = 65,536` / 64 KiB) copies small payloads (`<= 64 KiB`) inline and **automatically promotes payloads `> 64 KiB` to OS shared memory handles** across the Renderer ↔ `utilityProcess` Mojo pipe.
- **No unbounded event buffering (`microsoft/vscode#329843`, 2026-08-09)**: High-volume event streams (LLM token deltas, terminal output, live CRDT updates) MUST NEVER be wrapped in an unbounded replay buffer while waiting for a subscriber.

### 5.2 Bidirectional Byte-Denominated Credit/ACK Flow Control

`MessagePortMain.postMessage()` has **no built-in backpressure** (`electron/electron#30811`, `#39819`); a fast producer will OOM Chromium or Node. `app-server-bridge` runs one `CreditChannel` per direction and window, and ties the Renderer → server direction to Node's `net.Socket` drain:

- **Parameters**: `WINDOW_BYTES = 1 MiB` per direction per window port; `REPLENISH_THRESHOLD = 256 KiB`; single frame/chunk ceiling `64 KiB` (larger binary payloads are sliced before crossing the port so Renderer structured-clone never blocks a 16 ms animation frame).
- **Inbound (`lody-app-server` → `net.Socket` → `app-server-bridge` → `MessagePortMain` → Renderer)**:
  1. `app-server-bridge` tracks each window's outbound credit (init `1 MiB`); each forwarded message spends its byte cost.
  2. When credit runs out, messages wait in a bounded per-window queue (`4 MiB` / `1024` messages). Each window owns its own socket and queue, so one slow window cannot stall the others. On overflow the bridge drops that window's subscriptions and pending RPCs and sends it a `resubscribe_required` error.
  3. When Renderer finishes processing `>= 256 KiB`, it posts `{ type: 'credit', bytes }` back; `app-server-bridge` replenishes the credit and drains the queue.
- **Outbound (Renderer → `MessagePortMain` → `app-server-bridge` → `net.Socket` → `lody-app-server`)**:
  1. Renderer tracks `sendCredit` (init `1 MiB`) and pauses local producers when `<= 0`.
  2. On receiving a frame from `port2`, `app-server-bridge` calls `const ok = socket.write(buf)` and accumulates `ungrantedBytes += buf.byteLength`.
  3. If `ok === true` and `ungrantedBytes >= 256 KiB`, immediately reply `{ type: 'credit', bytes: ungrantedBytes }`.
  4. If `ok === false` (`socket.writableNeedDrain === true`), withhold credit and register a **single guarded `socket.once('drain', ...)`** listener (`waitingForDrain = true`) on that window's socket to flush credit only once its socket drains.
- **Teardown guarantee**: On a window's `socket` `close`/`error` or `port2` `close`, immediately abort that window's credit state machines and pending RPCs without dropping other windows; a server shutdown (`close` wire frame) still reports to every window, and reconnecting works per window.

---

## 6. Cross-Platform Rust (`tokio`) ↔ Node (`utilityProcess`) UDS / Named Pipe Hardening

Applies to `lody-app-server` (Rust server) and `app-server-bridge` (Node client):

1. **Rust crate floor & direct Tokio primitives**:
   - Prefer direct `tokio::net::UnixListener` (POSIX) + `tokio::net::windows::named_pipe::ServerOptions` (Windows) behind a ~100-line `#[cfg]` wrapper over `parity-tokio-ipc` (deprecated) or `hyperlocal` (Unix/Hyper 0.14).
   - **Mandatory version floors**: Pin **`mio >= 0.8.11`** (`RUSTSEC-2024-0019` / `CVE-2024-27308`, Windows Named Pipe UAF) and **`tokio >= 1.24`** (`RUSTSEC-2023-0001` / `CVE-2023-22466`, `pipe_mode` resetting `reject_remote_clients`).
2. **Windows Named Pipe hardening**:
   - Initial instance ONLY: `first_pipe_instance(true)` (anti-squatting); all standby instances in the accept loop MUST use `first_pipe_instance(false)`.
   - `reject_remote_clients(true)` (`PIPE_REJECT_REMOTE_CLIENTS`) to block SMB exposure.
   - **Never pass `NULL` `SECURITY_ATTRIBUTES`** (grants Read to `Everyone` and `Anonymous`). Resolve the current process user SID at startup and construct a protected DACL via `ConvertStringSecurityDescriptorToSecurityDescriptorW`:
     `D:P(A;;GA;;;<USER_SID>)(A;;GA;;;SY)`
     passed via `create_with_security_attributes_raw`, keeping the `LocalFree` RAII guard alive across creation.
   - **Pre-spawn standby pipe instances** immediately after `connect().await?` using `std::mem::replace` _before_ `tokio::spawn` (optionally maintain 2–4 standby instances) to prevent `ERROR_PIPE_BUSY` (`231`) storms; Rust CLI clients still retry `ERROR_PIPE_BUSY` with short backoff (Node/libuv already loops on `WaitNamedPipeW` automatically).
   - **No TCP half-close**: Tokio's `AsyncWrite::poll_shutdown` on Windows Named Pipes is a no-op; use explicit protocol close frames rather than `shutdown(SHUT_WR)`.
3. **macOS / Linux UDS hardening**:
   - **104-byte `sun_path` limit on macOS** (103 usable bytes + NUL): store sockets under a short owner-only (`0700`) directory with short hashed filenames; assert byte length `< 104` (macOS) / `< 108` (Linux) before `bind()`.
   - **Lockfile-first stale socket takeover**: acquire `flock(LOCK_EX | LOCK_NB)` on `<name>.lock` and hold the FD for the daemon's entire lifetime; only after acquiring the lock, `unlink` any stale `.sock` and `bind()`.
4. **Peer identity verification**:
   - Linux: `peer_cred()` (`SO_PEERCRED`, UID/GID; prefer `SO_PEERPIDFD` on Linux 6.5+ over raw PID).
   - macOS: `peer_cred()` (handle `ENOTCONN` per-connection without crashing accept loop; use `LOCAL_PEERTOKEN` `audit_token_t` if binary-identity checks are ever needed).
   - Windows: enforce isolation via the owner-only pipe DACL (and `ImpersonateNamedPipeClient` + `OpenThreadToken` + `RevertToSelf` if verifying SID explicitly — never trust `GetNamedPipeClientProcessId` alone).
5. **Node client transport & approved wire framing (D1.5-A, approved 2026-12-11)**:
   - Connect via raw `net.createConnection(ipcPath)` — **do not run WebSocket over local UDS / Named Pipe** (avoids `nodejs/undici#4616` Windows Named Pipe hang, `#4273` swallowed errors, `ws+unix:` `:`/`?` path restrictions, HTTP Upgrade latency, and RFC 6455 XOR masking overhead; gains native libuv `WaitNamedPipeW` retry and direct `socket.pause()`/`resume()`/`drain` backpressure).
   - **Wire envelope (inspired by VS Code `PersistentProtocol` + `containerd/ttrpc`):**
     - Fixed big-endian binary header: `[kind(1B)][flags(1B)][seq_id(4B)][ack_id(4B)][stream_id(2B)][header_len(2B)][payload_len(4B)]` (18 bytes), followed by `[UTF-8 JSON control/routing header (header_len bytes)][raw binary payload (payload_len bytes)]`.
     - **Priority chunking (`<= 64 KiB` per frame)**: `P0` (Cancel/Stop/Ack/KeepAlive) > `P1` (Interactive RPC / LLM token deltas / small CRDT updates) > `P2` (Chunked CRDT snapshots). Eliminates head-of-line blocking without `yamux` backpressure deadlocks (`rust-yamux#227`, `#232`).
     - **Dual outbound budget**: cap per-connection outbound queue by both message count and aggregate bytes (`16 MiB`), returning `-32001 (Busy)` on overload (prevents Codex `#60242` slow-client OOM).
     - **Lossless reconnect replay (`seq_id`/`ack_id`)**: bounded unacked replay buffer survives transient local disconnects/sleep.
     - **Bulk blobs (`> 1 MiB`)**: write atomically to owner-only (`0600`) local content-addressed storage (CAS) and pass `{ path, sha256, byteLength }` over the control header (100% portable on Windows, unlike Unix `SCM_RIGHTS`).
     - **Future remote `wss://` reuse**: wrap the identical binary frame inside WebSocket Binary frames when connecting over remote TLS without altering upper-layer RPC/sync semantics.

---

## 7. Security & Authorization Invariants in `app-server-bridge`

- **Untrusted Renderer assumption**: Even though Renderer is sandboxed, `app-server-bridge` runs unsandboxed Node.js with access to `lody-app-server`. Every message from a Renderer `MessagePort` MUST pass strict schema validation and per-port authorization (`authorizeUiClientRpc`, workspace scope binding).
- **Main-driven access fence**: Main pushes monotonic `(accountEpoch, workspaceEpoch)` invalidation commands to `app-server-bridge` on sign-out and account switch, and when Main detaches or wipes an encrypted workspace that it has open (this includes member removal and device revocation). `app-server-bridge` synchronously adopts the newer epochs, drops every window's document and event subscriptions, and discards in-flight replies from `lody-app-server` that carry an older epoch before they reach `port2.postMessage`.
- **Role separation**: `app-server-bridge` connects to `lody-app-server` using `UiClient` (or scoped UI-bridge) privileges — never exposing `DesktopHost` control operations (`daemon/start`, `daemon/stop`, `server/shutdown`, migration/reset) to Renderer ports.
- **Positive E2EE action allowlist**: `UI_CLIENT_ALLOWED_E2EE_ACTIONS` in `app-server-bridge.ts` is a positive allowlist (replacing substring blacklists) that must match `apps/cli-rs/crates/lody-app-protocol/contracts/ui-allowed-e2ee-actions.json` one-to-one. Both Rust (`lody-app-protocol` against the exhaustive zero-wildcard `lody_ports::E2eeAction` enum) and TypeScript (`app-server-bridge.test.mjs`) enforce this parity.
- **Explicit bridge vs preload E2EE diff contract**: `app-server-doc-bridge.test.mjs` compares `E2EE_BRIDGE_ALLOWED_METHODS` (`app-server-doc-bridge.ts`) against the `e2ee` allowlist in `apps/electron/src/preload/ipc-invoke-policy.ts` and requires every difference to be explicitly classified:
  - _Preload-only (kept on Electron Main)_: `account`, legacy personal-join IPCs (`personalPairingOffer`, `pendingPersonalJoin`, `preparePersonalJoin`, `inspectPersonalJoin`, `approvePersonalJoin`, `claimPersonalJoin`, `cancelPersonalJoin`), `inspectCachedState`, and `contentStreamGcToken` (stream GC stays disabled when `metadataMode === 'external'`).
  - _Bridge-only (Rust host only)_: `privateSession`.

---

## 8. Workspace Data for the Renderer (`desktopWorkspace`)

Status: being built behind the Nightly/Canary Rust engine switch. Until the switch takes over the UI data path, the renderer still uses its JS repository.

The renderer keeps the `nativeWorkspaceMeta.*` contract (`packages/shared/src/native-workspace-meta-ipc.ts`). `app-server-doc-bridge.ts` sends each method over the bridge as `client/execute` with `Extended { namespace: "desktopWorkspace", action }`; Rust serves it in `crates/lody-client/src/desktop_workspace/`. Bytes travel as `{ "$bytes": "<base64>" }`.

- **One connection per window.** Each connection owns one `DesktopWindow`. Its pushes (`desktop-workspace/event`) go only to that connection, and closing the connection ends its observations. The shared engine stays open.
- **One store and one sync.** The daemon and the UI share one `LoroEngineHub`. `LodyClientRuntime::attach_workspace` is the only place that configures a workspace remote on the desktop. The daemon watches the engine for changes that must wake an Agent; it does not run a second room transport, which would upload downloaded content again.
- **Zero renderer Loro Streams (`appServerStreams`) and `WorkspaceStreamsPlane`.** `packages/components/src/providers/create-workspace-runtime.ts` selects a single `WorkspaceStreamsPlane` (`local-only` | `app-server` | `renderer-streams`). When `createAppServerIpcRouter` serves a window, it sets `appServerStreams: true`, so `createWorkspaceRuntime` routes ephemeral channels (`presence`, `prompt-suggestions`, `machine-monitor`) through `desktopWorkspace` actions `observeEphemeral` / `setEphemeral` (channel, key, acting-user, and encrypted minimal-schema allowlists enforced in Rust; encrypted workspaces allow only `presence`), encrypted Machine RPC through `warmEncryptedRpc` / `sendEncryptedDispatch` / `sendEncryptedFeatureRpc` (using `rpcOnly` tokens, `upgrade-required` halts checked before every chunk append, and access-loss/lock cancellation), and plaintext Machine RPC through `ensurePlaintextRpcStream` / `appendPlaintextRpcRequest` / `observePlaintextRpcResponse` (refusing encrypted workspaces and exchanging DesktopHost auth tokens via `mint_streams_sync_token_with_host_auth`). Renderer `StreamsTransportAdapter`, `prefetchedStreamsToken`, `getWorkspaceStreamsGrant`, and renderer Loro Streams WebSockets/SSE/HTTP calls are bypassed; `streamsWebSocketEnabled` reports `false`. Plaintext cloud Code Collab v3 reads retain `streamsV3` (`createStreamsCodeCollabV3ReadAdapter`). Legacy Electron (without `lody-app-server`), Web, and Mobile WebView paths stay unchanged.
- **Explicit `AppServerRuntime` FSM and `BUG-020` cookie coverage.** `app-server-runtime.ts` models lifecycle transitions with discriminated unions: `RuntimeState` (`stopped` | `starting` | `active` | `shutting_down`), `ActiveRuntimeState` (the sole owner of live resources such as `manager`, `host`, `ownership`, `discovery`, `recovery`, and `workspaceClientSession`), `ServerOwnershipState` (`none` | `spawned` | `attached`), `HostSlotState` (`none` | `active` | `preempted`), `UpgradeStatus`, `RecoveryState` (`idle` | `scheduled` | `running`), and `AgentSubsystemState`. `app-server-runtime.test.mjs` retains `BUG-020` coverage verifying `Set-Better-Auth-Cookie`-only servers and migration of legacy `better-auth_cookie` under `LODY_DESKTOP_APP_SERVER=1`.
- **Access is decided in Rust.** `desktop_workspace/access.rs` answers from control-plane facts or the verified ledger. Results that span Sessions (the catalog, search, pushes) are filtered there. The workspace id in a payload is routing input, not authority. Missing facts deny.
- **Two encrypted writers.** The personal device and the machine each seal with their own signer, so encrypted workspaces work while the local Agent is off.
- **Paths come from the engine.** A workspace database may live outside `<data_dir>/loro/namespaces/`, and several local workspaces may exist next to cloud ones.

For a [live Roost append](../notes/implemented/bug-fix/2026-12-29-desktop-roost-message-latency.md),
Rust sends affected message ids to the window. The renderer verifies the new
suffix against its last row before retaining earlier bodies. For one new id,
`roostReadPage` can return the two latest rows and the new body together.
Rust includes only the requested tail body, up to 64 KiB. A missing, mismatched
or concurrently edited body goes through the ordinary turn reader. A sealing hint asks
the window to refresh, so the watcher sends it only on a state transition or
resynchronization. The shared watcher still invalidates access independently.

---

## 9. Primary References

- Microsoft VS Code (`main`):
  - `src/vs/platform/utilityProcess/electron-main/utilityProcess.ts` & `utilityProcessWorkerMainService.ts`
  - `src/bootstrap-fork.ts` & `src/vs/base/common/processes.ts`
  - `src/vs/base/parts/sandbox/electron-browser/preload.ts`
  - `src/vs/base/parts/ipc/electron-main/ipcMain.ts`, `ipc.mp.ts`, `electron-browser/ipc.mp.ts`, `common/ipc.mp.ts`, `node/ipc.mp.ts`
  - `src/vs/base/parts/ipc/common/ipc.ts`, `ipc.net.ts`, `node/ipc.net.ts`, `src/vs/workbench/services/extensions/common/rpcProtocol.ts`
  - `src/vs/platform/sharedProcess/electron-main/sharedProcess.ts`, `src/vs/platform/extensions/electron-main/extensionHostStarter.ts`
  - Blog: _Migrating VS Code to Process Sandboxing_ (2022-11-28)
- Electron & VS Code Issues:
  - `electron/electron#25516` (2020-09-17), `#27024` (2020-12-15), `#34905` (2022-07-13), `#37157` (2023-02-06), `#38121` (2023-04-25), `#39427` (2023-08), `#30811`, `#39819`
  - `microsoft/vscode#147301` (2022-04-12), `#194477` (2023-09-29), `#291346` (2026-01-28), `#329843` (2026-08-09)
- Rust / Tokio / Node / Security Advisories:
  - `RUSTSEC-2024-0019` / `CVE-2024-27308` (`mio` Windows Named Pipe UAF, 2024-03)
  - `RUSTSEC-2023-0001` / `CVE-2023-22466` (`tokio` `reject_remote_clients`, 2023-01)
  - `nodejs/undici#4616` (2025-10-07), `#4273`, `#4487`, `#4771`
  - Chromium `mojo_base::BigBuffer` (`mojo/public/cpp/base/big_buffer.h`, `kMaxInlineBytes = 64 KiB`)
  - Localhost loopback CVEs: `CVE-2022-41924` (Tailscale), `CVE-2025-49596` (MCP Inspector), `CVE-2025-52882` (Claude Code IDE), `CVE-2026-22812` (OpenCode), `CVE-2026-31863` (Anytype)
