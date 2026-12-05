# Encrypted-workspace RPC over iroh

Status: implemented
Translation: current
Date: 2026-11-10

[中文](2026-11-10-e2ee-iroh-transport.zh.md)

## Abstract

Encrypted workspaces send realtime RPC frames over Streams, which depends on the
backend and adds a hop. The owner made iroh the preferred route on 2026-11-10:
the desktop main process and the CLI open one iroh endpoint per workspace ledger
device key, and carry the same signed frames on ALPN `lody/e2ee-rpc/1`, while
Streams RPC and durable dispatch remain as fallbacks. Reachability needs no
control plane: a dialer addresses the target with every Lody relay, so no address
is published and Convex is unchanged. In a clean scripted desktop run, send to
handler start took a median of 112.5 ms over iroh and 733 ms on the Streams
fallback; on simulators the median was 184 ms on iOS and 562.5 ms on Android.
Hole-punching rate, physical phones, Windows firewall behavior and
packaged-platform loading remain unmeasured. A [2026-12-03 proposal](../../proposed/architecture/2026-12-03-e2ee-pq-signatures-and-checkpoints.md)
would give each device its own iroh transport key, registered in the ledger, instead of
reusing the ledger signing key.

## Problem

The [foundations Spec](../../../../specs/e2ee-foundations.md#preferred-route-iroh)
deferred iroh from the MVP on 2026-10-28 but kept its identity decision: EndpointId
is the workspace ledger device's Ed25519 public key. Encrypted Streams RPC needs a
backend round trip on every request, and the owner wants to retire it from
encrypted workspaces once all platforms can use a device-to-device route.

## Decision

- **Transport only.** Iroh carries the existing request (purpose 8) and response
  (purpose 9) frames in the same `{id, frame}` JSON envelope that Streams uses.
  Receivers pass them to the existing receiver, journal, authorization and
  actual-start claim. Transport authentication of the dialer is never authority.
- **Wire format.** One bidirectional QUIC stream per request on ALPN
  `lody/e2ee-rpc/1`. The dialer writes one big-endian `u32` length-prefixed message
  and finishes; the listener writes zero or more replies and finishes. Messages
  above 2 MiB + 4 KiB are refused. A listener queues at most 128 unclaimed requests
  and resets streams beyond that, and allows 32 concurrent streams per peer.
- **Route order.** iroh → encrypted Streams RPC → durable dispatch. With a live
  connection to the target, the request goes over iroh only. Without one, the
  request goes over Streams RPC while the connection is prepared in the background.
  An iroh failure retries the same original over Streams; the shared claim
  deduplicates arrivals on both routes. The renderer bounds every wait so iroh
  never holds a request back from Streams: 100 ms for the readiness check, and its
  own deadline on the call (800 ms for dispatch, the request timeout for feature
  requests). On desktop, main also waits at most 250 ms for the account lock before
  the call. Each fallback logs `iroh-fallback` with its reason (`not-ready`,
  `call-failed` or `unverified`).
- **Identity and key custody.** Custody holds the device seed only transiently while
  importing it as a non-extractable WebCrypto key, and iroh has no external-signer
  hook. Node custody therefore gains one purpose-limited operation that decrypts
  the seed and hands it to the native opener. The native layer wipes the JavaScript
  buffer immediately and its own copy when the endpoint closes; it exposes no
  signing or export API and never crosses IPC. The seed signs only TLS 1.3 and iroh
  relay handshakes (domain-separated; relay protocol v3 also binds the challenge
  signature to the dialed relay URL); Pkarr records are not used. A process-wide
  registry allows one live endpoint per device key.
- **Reachability.** Every dial adds all configured relay URLs to the target's
  `EndpointAddr`; iroh sends QUIC Initial packets to all known paths, so the packet
  reaches the peer on whichever relay it chose as home. No DNS, Pkarr or Convex
  address lookup is configured. The target is Lody-run `iroh-relay` servers with
  shared-token access control (deployment package in the private repository).
- **Relay protocol v3.** Endpoints require relay protocol v3 (iroh 1.6.0). Before
  v3 the challenge signature is not bound to a relay, so any relay an endpoint
  authenticates to can replay it at the endpoint's home relay and evict the
  endpoint there ([GHSA-6c8f-xpqm-ff3v](https://github.com/n0-computer/iroh/security/advisories/GHSA-6c8f-xpqm-ff3v)). Every configured relay therefore
  runs iroh-relay 1.6.0 or later with its relay URLs configured, and relays are
  upgraded before clients that require v3 ship; an endpoint refuses an older relay
  instead of negotiating down, and its host keeps Streams RPC.
- **Interim relays.** On 2026-11-10 the owner chose n0's four public relays
  (`use1-1`, `usw1-1`, `euc1-1`, `aps1-1` under `relay.n0.iroh.link`, as listed in
  `iroh/src/defaults.rs` at v1.4.1; no token) until Lody relays are deployed. The
  switch is configuration only (`VITE_IROH_RELAYS`). Accepted costs: n0 can observe
  device public keys, IP addresses and who communicates with whom (content stays
  end-to-end encrypted); public relays are rate limited with no availability
  guarantee; and n0 retires public relays per release line, as it announced for
  0.35 on 2026-12-31.
- **Capability boundary.** Relay URLs and the token come only from the official
  build composition. The local-only desktop and hosts without the native module
  have no iroh capability and keep the existing routes.
- **Lifetimes.** The machine-side endpoint is a separate fiber beside the Streams
  listener started by `startRpc` in `apps/cli/src/lib/e2ee/workspace-legacy.ts`, so
  either can fail and restart (iroh every 30 seconds) without the other; `stopRpc`
  interrupts both and the endpoint closes in its finalizer. The desktop endpoint
  opens on first use inside the workspace entry in
  `apps/electron/src/main/services/e2ee-runtime.mts` and closes with it, so it
  follows the reader leases without a separate idle timer.
- **Scope of the first version.** Dispatch and single-frame feature requests use
  iroh. Chunked feature requests stay on Streams, whose receiver reassembles chunks
  across envelopes; carrying them on one QUIC stream needs a receiver change.
- **Loading.** The JavaScript loader takes an explicit file. The cloud desktop build
  ships `lody-iroh.<platform>-<arch>.node` in its resources directory; main loads it
  there and passes `LODY_IROH_NATIVE_PATH` and the relay settings to the embedded
  CLI. The public desktop and the standalone npm CLI ship no module.
- **Native code.** `packages/iroh-native` holds the platform-neutral `lody-iroh`
  crate and a napi-rs binding. Mobile uses a UniFFI binding of the same crate
  (`uniffi/`), dial-only with port mapping disabled. Every endpoint turns UDP
  segmentation offload (GSO) off: iroh 1.4.1 caches the socket's segment limit when
  it creates the sender, so after a NIC refuses a segmented send, open connections
  keep sending batches that fail
  ([iroh #4555](https://github.com/n0-computer/iroh/issues/4555), fixed in 1.6.0
  by [#4645](https://github.com/n0-computer/iroh/pull/4645)). RPC frames are small, so
  batching saves nothing; re-enable it only on a release that reads the limit per send.
- **Mobile seed handoff.** The mobile app runs the portable host in its WebView, which
  already holds the device seed. `BrowserDevice.withTransportSeed` passes a copy once
  per session to one native plugin (open, status, send, receive), which never returns
  it. Capacitor serializes the argument, so one unwipeable JavaScript string of the
  seed lives until garbage collection; the owner accepted that cost (2026-11-10).

- **Daily device diagnostics (owner 2026-11-12).** Only completed encrypted-workspace
  RPC routes count; ordinary-workspace RPC never enters this sender. A device with
  no completed E2EE RPC has an explicit inactive marker and starts no startup,
  foreground, online or hourly report checks. The first completed route activates
  checks, including across windows/restarts. Unfinished cancellation before Streams
  send excludes the entire request (owner clarification), rather than inventing a
  Streams attempt. Each completed route commits attempts and results atomically so
  a daily window cannot split its numerator and denominator. Caller-owned durable
  dispatch after a failed Streams RPC is outside these counters.
  The event's primary integer totals are `iroh_attempts`, `iroh_ready`,
  `iroh_success`, `streams_attempts`, `streams_success`,
  `fallback_streams_attempts`, `fallback_streams_success`. Each also has
  `dispatch_` / `feature_` distributions. Attempts count eligible single-frame
  iroh routes; ready counts actual iroh calls; success requires a verified reply
  (including a verified application-error response). Streams counts entry into its sending flow, including token/client/channel setup
  failure (owner clarification) and null/timeout/failure results; only verified replies succeed.
  `iroh_success <= iroh_ready <= iroh_attempts`; fallback counters are subsets of
  Streams counters, and `fallback_streams_attempts = iroh_attempts - iroh_success`.
  Auxiliary kind-prefixed fields retain `iroh_ok` (success alias), not-ready
  known/never, call-failed/unverified, unavailable/chunked, latency buckets
  `lt200` / `lt800` / `ge800` and `direct` / `relay` / `unknown` paths.
  `connectionPath` reads existing `Connection::paths()` without dialing; core,
  napi/uniffi return `direct | relay | none`, never addresses.
  Web Locks serialize device-local `lody:iroh-daily:v2`; salted target digests stay
  local. Each kind admits at most one million completed routes per window,
  dropping whole excess observations to preserve paired-counter invariants.
  Total fields sum both kinds (maximum two million). After 24 hours one
  `e2ee/iroh_daily` is SDK-enqueued and counters reset; offline days share one
  window. Immutable pending windows and stable SDK UUIDs preserve retry identity.
  The final SDK allowlist removes groups, URLs, IP and user-property envelopes.
  OSS local composition and machine CLI never run these counters. SDK enqueue
  does not establish production ingestion.

## Evidence

Inspected iroh source at v1.4.1:

- `iroh/src/socket/transports/relay/actor.rs` (`active_relay_handle_for_endpoint`):
  a dialer opens a connection to any relay URL named in the target address.
- `iroh/src/socket/remote_map/remote_state.rs`: Initial packets go to all known
  paths when no path is selected.
- `iroh-relay/src/protos/handshake.rs`: relay authentication signs a BLAKE3-derived
  challenge or 16 bytes of TLS exported keying material, both domain-separated.
- `iroh/src/tls.rs`: 1.x TLS uses RFC 7250 raw public keys.
- `iroh-base/src/key.rs`: `SecretKey::from_bytes(&[u8; 32])`.

Inspected at v1.6.0: `iroh-relay/src/http.rs` (`ProtocolVersion::V3`) covers the
canonical dialed relay URL in the challenge signature, and relays offer v3 only with
relay URLs configured, which `iroh-relay/src/main.rs` derives from `tls.hostname`.
`iroh/src/endpoint.rs` (`Builder::min_relay_protocol_version`) makes an endpoint
refuse relays below the minimum. On 2026-12-03 an endpoint requiring v3 came online
on n0's four public relays and completed a relayed call.

External facts:

- [iroh #3813](https://github.com/n0-computer/iroh/issues/3813) shows relay eviction
  when two endpoints share a key.
- [GHSA-7cq4-mhxw-xw78](https://github.com/n0-computer/iroh/security/advisories/GHSA-7cq4-mhxw-xw78)
  (fixed in 1.1.0) and [GHSA-6c8f-xpqm-ff3v](https://github.com/n0-computer/iroh/security/advisories/GHSA-6c8f-xpqm-ff3v) (relay protocol
  v3, 1.6.0) set the 1.6.0 floor.
- [fedimint #9378](https://github.com/fedimint/fedimint/issues/9378) records the iOS
  Local Network prompt caused by port mapping.
- n0 documents that public relays are rate limited and not recommended for
  production.

## Alternatives

- **Tailcat** (Tailscale, 2026): WireGuard Curve25519 identity cannot reuse the
  ledger Ed25519 key, so it would need the rejected separate network key. It is
  also an experimental Go library with no stability guarantee.
- **Publishing addresses in Convex.** This would add backend state and coupling for
  no benefit once multi-relay dialing reaches every peer.
- **n0 DNS/Pkarr address lookup.** This would add a third signed protocol for the
  device key and a third-party dependency.
- **Official iroh-ffi mobile bindings.** Their default features enable port mapping
  (iOS Local Network prompt) and `fast-apple-datapath` (private Apple APIs), with
  no switch exposed.
- **Browser iroh.** It is relay-only and has no official package, so it is out of
  scope by owner decision.
- **iroh compiled to WebAssembly inside the mobile WebView.** A spike (iroh 1.4.1,
  `tls-ring`, 0.97 MB gzip) completed relay-only round trips in WebKit (355 ms) and
  Chromium (319 ms) and kept the seed out of any bridge, but stays relay-only with no
  direct paths. The owner chose the native plugin for direct connectivity.

## Consequences

- A dialer keeps a connection to every configured relay. A relay outage affects
  only the devices homed on it until they move to another relay.
- The shared relay token can only be rotated by redeploying. Abuse would move
  relays to callback authorization.
- Streams RPC removal from encrypted workspaces needs a later Spec revision after
  every supported platform has migrated and compatibility is verified.

## Verification

- `packages/iroh-native/core/src/tests.rs` covers multi-reply calls, connection
  reuse, dialing a peer homed on a relay the dialer names among others, the one-key
  rule, oversized requests, unreachable peers, rejected streams and refusing a relay
  that offers only protocols before v3.
- `packages/iroh-native/test/endpoint.test.ts` covers the binding: seed wiping, the
  one-key rule, invalid seeds and close.
- `apps/cli/src/lib/e2ee/realtime-rpc.test.ts` serves one signed original through a
  real iroh listener and the real receiver, verifies the ACK, then delivers the same
  original over Streams and observes a single offer.
- `apps/cli/tests/e2ee-runtime.test.ts` opens an endpoint through CLI custody and
  checks that the EndpointId is the ledger device key and the seed is wiped.
- `packages/components/tests/encrypted-dispatch-legacy.test.ts` covers route
  selection: iroh with a live connection, Streams with the same original after no
  connection, a failed call or no verifiable reply, and chunked originals.
- `packages/components/tests/encrypted-dispatch-legacy.test.ts` also pins the call
  budget: a host that holds the iroh call does not delay the Streams append past
  800 ms.
- Clean scripted acceptance on 2026-11-11 (macOS arm64, local stack over HTTPS/h2,
  cloud desktop test-build, embedded CLI, n0 public relays through an HTTP proxy;
  harness `local-stack/desktop/iroh-journey.mjs` in the private repository): four
  messages, including one agent file edit, each went over iroh and executed once.
  Send to handler start took 266, 111, 114 and 109 ms (median 112.5 ms). A real
  diff, file preview and a feature request answered over iroh. Without the module,
  one message fell back with `not-ready` and reached handler start in 733 ms over
  Streams. A message sent before the previous turn finalized becomes queued input
  that the machine drains itself; it uses neither RPC route.
- Simulator acceptance on 2026-11-12 (Mac host, private mobile app with the native
  plugin, same local stack and relays): three messages per platform went over iroh,
  each with a matching CLI request and renderer `iroh-reply` and executed once.
  Send to handler start took 184, 169 and 204 ms on the iOS simulator, and 1034,
  461.5 and 562.5 ms on the Android emulator, where `call` to stream end took 186,
  145 and 129 ms over a direct path and the first send includes route preparation.
  An iOS build without the plugin fell back to Streams in 194 ms.
- Exploratory runs found four defects that shaped the current code:
  - Cargo's macOS strip step produced a dylib that Node and Electron refused to
    load ("mis-aligned LINKEDIT string pool").
  - On a network that reaches the internet only through an HTTP proxy, the endpoint
    never connected to a relay until it used the proxy (direct:
    `iroh_connect_timeout`).
  - The desktop iroh call waited on the account lock with no deadline, holding
    dispatch back from Streams. The 250 ms lock budget and the renderer deadline
    fix this.
  - The Android emulator NIC refused segmented UDP sends with `EIO`; with GSO on,
    27 of 28 mobile calls missed the 800 ms deadline and fell back to Streams.
    Turning GSO off removed the errors.
- Not yet verified: any client against a deployed Lody relay; separate direct and
  relay-only latency (the measured run used relays through a proxy); hole-punching
  rate; physical iOS and Android devices, including Android cellular
  ([iroh #4647](https://github.com/n0-computer/iroh/issues/4647)); Windows firewall
  prompts on the listening machine; native module loading and macOS signing in
  packaged installers on every platform.
