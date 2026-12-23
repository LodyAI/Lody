# Lody Streams grant-driven routing

The backend decides. A Streams grant (`/api/loro-streams/token` or the E2EE content grant) carries `routeCandidates` (`["tokyo"]`, `["gcp"]` or `["tokyo","gcp"]`) while the backend's route switch offers routes to the user: a global switch for everyone, with per-user overrides that also serve as an allowlist (see the private backend runbook). Clients ignore route names they do not support, so a new route ships in clients before the switch offers it. Clients route only while their latest grant for the managed gateway lists `tokyo` or `gcp`; a renewed grant without them withdraws the offer and closes proxied sockets. Installed clients from before LodyAI/lody-ios#480 ignore `gcp` and keep racing only Tokyo. JS keeps one selector per process, which may hold grants for several workspaces and accounts, so it routes only through the routes every live grant offers; one live grant without a route, or a grant for another gateway or without one, keeps the whole process on the gateway until it expires (checked at the next request) or its holder releases it. Another holder expiring without changing the shared routes keeps the selection and its sockets. A changed offer restarts the race and closes proxied sockets; the sync layer resends their unacknowledged writes with the same producer sequence, which the server de-duplicates. There is no build flag. The Tokyo instance is retained; the node terminates TLS and must be trusted with bearer credentials. See `docs/tokyo-relay.md` in Loro Streams for DNS, certificates, firewall, alarms and retirement.

| Client                                                             | How the grant reaches the selector                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| iOS WebView                                                        | The data runtime passes `routeCandidates` from each grant to `streamsRoutes.configure` on production backends.                                                                                                                                                                                                        |
| Android WebView                                                    | Grant-driven (LodyAI/lody-android#329). The native allowlist and CSP permit the relay only for a runtime built from a grant that offers it.                                                                                                                                                                           |
| Electron Cloud renderer, embedded and standalone JS CLI, Capacitor | `makeLoroStreamsTokenProvider` hands every fetched or restored grant to `configureLodyStreamsRoutes`, exported by the patched SDK. The Cloud renderer CSP always permits `tokyo-streams.lody.ai`.                                                                                                                     |
| Other consumers of this workspace's Streams JS SDK                 | Call `configureLodyStreamsRoutes(grant, owner)` with each grant (expiry on the local clock) and one owner object per grant holder, call `releaseLodyStreamsRoutes(owner)` when the holder is done, and allow HTTPS and WSS to the offered routes in CSP. A separate private web deployment needs its own integration. |
| Rust CLI, UniFFI, N-API                                            | Build with the isolated overlays below. They are not grant-driven.                                                                                                                                                                                                                                                    |

## Selection

Keep the logical Cloudflare gateway supplied by the grant. Grant-driven clients race it against each offered route: `tokyo` is `tokyo-streams.lody.ai` (Go relay → Hong Kong), and `gcp` is `streams-api.loro.dev` (the Hong Kong deployment, managed gateway only). Offering `gcp` turns on the three-route mode, which ranks recent samples and scores write ACKs and heartbeats. Every offered route competes equally: in the three-route mode the fastest wins a cold race, and afterwards a route must be clearly faster than the current one. A Tokyo-only grant keeps the shipped iOS rule, where even the first race requires Tokyo to be clearly faster than the gateway. When the 900 ms cold budget runs out, the fastest route already verified on both protocols is used. No changes to queue keys or storage. Only recognized Lody endpoints are routed. No telemetry is uploaded.

- Anonymous GET /readyz and WSS /ds/ws probes run concurrently. Check the body and negotiated protocol. A route must be clearly faster (candidate + 50 ms < current × 80%) to switch.
- Demand-driven routine re-race every 10 minutes (30 minutes on a constrained network), with a 3.5 s probe timeout; after a transport failure the next race comes one minute later. A transport failure on the selected route falls back to the gateway. Unknown writes are never replayed by this layer.
- JS uses the iOS selector. The last race result per gateway, offer and transport is kept in local storage for 24 hours (iOS, Electron renderer and Capacitor); a start with a remembered route waits only for that route's own probe (within the same 900 ms budget), uses it once the probe passes and races the rest in the background; until then, and if it fails, traffic stays on the gateway. A race that finds the selected relay down closes sockets still connecting to it. Without one (first start, the CLI), wait up to 900 ms in total on cold WS startup, shared by the capability probe and the first socket. On iOS, background and foreground on the same network keep the selection and re-race behind it. Keep healthy sockets, use the new choice on new requests and reconnects. Online and connection changes trigger a fresh race where the platform reports them; the JS adapter has no foreground or constrained-network signal, so the desktop and CLI re-race on the 10-minute routine and on network changes only. Node checks interfaces locally every five seconds. No address is sent to diagnostics.
- Disable by setting the backend switch to no routes; clients stop routing at their next grant renewal. Account for installed clients that still probe the node. Remove stale DNS and wait for cached answers to expire before releasing the IP.

## Verification from the Lody root

```sh
pnpm install --frozen-lockfile --ignore-scripts
node --test scripts/streams-pilot/test.mjs
# Supply the managed gateway origin via LODY_LORO_STREAMS_BASE_URL first.
node scripts/streams-pilot/smoke.mjs   # live, anonymous, no stream reads or writes
(cd apps/mobile/android/runtime && npm ci && npm test)
(cd apps/mobile/ios && node --experimental-strip-types --test apps/ios/tests/cloud/streams-routes.test.mjs)
```

The JS patch pins streams-client 0.17.2. Regenerate it with `node scripts/streams-pilot/generate.mjs` after reviewing the iOS selector and Android receipt hooks, then reinstall. Regeneration requires the corresponding mobile source checkouts and npm access. Android pins 0.17.1 and mirrors just the two selector files in its verified vendor snapshot. Update the provenance and hashes when changing the source. The generated patch retains the existing catch-up marker.

## Native pilot

The CLI, mobile and Node engines pin the same streams-client Git revision. Stage an isolated copy of that SDK and the chosen workspace to avoid changing global Cargo sources, release locks or the upstream SDK. The CLI overlay also wires raw HTTP, SSE, Roost catchup and encrypted RPC through the same selector. The SDK handles WS, HTTP and ACKs. The SDK checkout must already exist from `cargo fetch --locked` in apps/cli-rs. The repo command assumes a sibling loro-repo checkout, or pass `--repo /path/to/loro-repo`.

```sh
set -e
sdk=$(python3 scripts/streams-pilot/rust/stage.py sdk)
cli=$(python3 scripts/streams-pilot/rust/stage.py cli)
repo=$(python3 scripts/streams-pilot/rust/stage.py repo)
(cd "$sdk" && cargo test --no-default-features --features rustls,ws --lib)
(cd "$cli" && cargo check -p lody-backend -p lody-engine -p lody-mobile-uniffi)
(cd "$repo" && cargo check -p loro-repo-engine -p loro-repo-napi)
```

Build the intended target from the printed/staged workspace using its normal toolchain and packaging steps. A host check does not replace a cross-build, signing or device tests. For acceptance, change networks during a real sync, verify the matching ACK, check the second device converges, and test after removing Tokyo. Do not publish test artifacts or log document data.
