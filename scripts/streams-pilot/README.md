# Lody Streams opt-in routing

Opt-in routing has no fixed end date. The Tokyo instance is retained, its scheduled destruction is cancelled and the old DNS cleanup task is paused. The existing grant lifetime and probe refresh intervals still apply. The node terminates TLS and must be trusted with bearer credentials. See `docs/tokyo-relay.md` in Loro Streams for DNS, certificates, firewall, alarms and retirement. Older binaries keep their original cutoff until rebuilt and installed.

| Client | How to opt in |
| --- | --- |
| iOS WebView | Use `buildDataRuntime(output, undefined, { gateway })` with the gateway origin supplied by the production backend. Omit the third argument to disable routing. |
| Android WebView | Set `LODY_STREAMS_PILOT=1` and `LODY_LORO_STREAMS_WS_ENABLED=1` on the production-backend Gradle build. The native CSP, StreamAccess and JS guard still enforce the granted workspace. |
| Electron Cloud, Capacitor | Set `LODY_STREAMS_PILOT=1` at production build time. Cloud Electron forwards it to the embedded JS CLI. Local desktop and staging builds do not enable it. |
| Standalone JS CLI | Set `LODY_STREAMS_PILOT=1` when starting a Node 22+ process using the patched SDK. |
| Other Vite consumers of this workspace's Streams JS SDK | Define `import.meta.env.VITE_LODY_STREAMS_PILOT` as the string `1` and allow HTTPS and WSS to the two explicit alternatives in CSP. A separate private web deployment needs its own integration. |
| Rust CLI, UniFFI, N-API | Build with the isolated overlays below. A JS build flag cannot change a precompiled native binary. |

## Selection

Keep the logical Cloudflare gateway supplied by the grant. Alternatives are `tokyo-streams.lody.ai` (Go relay → Hong Kong) and `streams-api.loro.dev` (Hong Kong). No changes to grant minting, queue keys or storage. Only recognized Lody endpoints use the pilot. No telemetry is uploaded.

- Anonymous GET /readyz and WSS /ds/ws probes run concurrently. Check the body and negotiated protocol. Score the slower setup time, failures, recent variability and actual write receipts. This does not measure raw packet loss or peer convergence.
- Demand-driven refresh, normally 60 s, with a 3.5 s timeout. Keep five recent rounds. Direct Hong Kong normally needs two wins. Failures and repeat slow ACKs can override probe preferences. Unknown writes are never replayed by this layer.
- JS uses the iOS selector. Wait up to 900 ms on cold WS startup. Keep healthy sockets, use the new choice on new requests and reconnects. Online and connection changes trigger a fresh race where supported. Node checks interfaces locally every five seconds. No address is sent to diagnostics.
- Rust uses the same routes with independent scoring. It starts on the original gateway and probes in the background. The default IPv4 source address is checked locally during activity. A change discards old samples. A change invisible to the OS hint relies on normal probes and failures. Two consecutive ACKs of at least 1.5 s or a transport failure quarantine a route for a minute. A live socket checks every five seconds and rejoins on a different route after pending requests settle.
- Disable by removing the opt-in, rebuilding and restarting. For Rust return to the normal build. Account for installed clients that still probe the node. Remove stale DNS and wait for cached answers to expire before releasing the IP. No Convex change is needed.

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
