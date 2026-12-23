# iOS Simulator

`CLAUDE.md` is a symlink to this file. CLI ancestor rules apply.

- `../device-preview/service.ts` owns ephemeral workspace/session preview operations; its `deviceControlLeases`
  is the machine Worker singleton that excludes other sessions across workspaces.
  Acquire before boot/download, revoke inputs and join cleanup before release. A stale
  operation must never release a replacement lease. Do not persist devices, frames,
  credentials or heartbeats in Repo metadata. Only the UUID `iosSimulatorPreviewRequestId`
  may publish agent-start discovery, never live state/authority; publication is best-effort.
- `service.ts` owns simctl listing/boot; `runSimulatorHostControl` in `controls.ts` owns fixed device controls.
  Validate foreign JSON and UDIDs; invoke argv directly. Listing never downloads a runtime, starts devices or opens a tunnel.
- `../device-preview/gateway.ts` exposes only the fixed viewer, bound device stream and typed private
  control endpoint. It is behind the authenticated preview proxy; never forward arbitrary Baguette requests. Validate every input and active lease. Frames/status probes do not renew
  idle expiry; only explicit viewer heartbeat or valid input does.
- WS/RTC share validation and teardown; never replay input. Local viewers stay offline.
  Lift single before dual; release both together. Keep ICE credentials ephemeral.
- `createGuestButtons` in `controls.ts` owns the preview-local Home/App Switcher/Lock helper. Compile only
  bundled source with the installed simulator SDK into a private temporary directory;
  bind one guest service to the device; acknowledge releases, never replay uncertain
  commands, join teardown. Never restart SpringBoard. Prewarm failure preserves video.
- `createSimulatorDeviceControls` in `controls.ts` maps the shared control union to fixed loopback routes. Text
  uses `runSimulatorHostControl` to write the device clipboard, then sends acknowledged Cmd-V.
  The IPC worker owns fixed simctl/devicectl commands for text, appearance,
  shake and deep links; abort joins child close before release. Do not delegate these to
  Baguette's subprocess paths: they can outlive the native server. Control bodies/errors never enter logs or RPC.
  iPhone/iPad preparation disables device-local `AutomaticMinimizationEnabled` and
  notifies keyboard preferences so the guest software keyboard remains available.
  Never rewrite host-global Simulator preferences or reboot to change keyboards.
  Controls v1 supports the original actions; v2 adds the iPhone/iPad software keyboard toggle.
- `readSimulatorExterior` in `controls.ts` reads only the bound device's fixed definition/bezel routes, strips all
  upstream URLs, and validates geometry plus bounded PNG dimensions. The gateway serves
  these behind the same private capability; resource reads never renew the lease.
  The separately negotiated `exterior {udid}` read uses fixed `chrome layout/composite`
  CLI arguments without boot, lease or server. Its bounded static artwork (256 KiB PNG)
  may cross authenticated RPC; never include screen pixels, paths or capabilities.
  Serialize reads, bound the in-memory cache, and recheck authorization before replying.
- The H.264 parser in `service.ts` validates the pinned progressive AVC layout and `frame_num` continuity;
  reject unknown layouts to MJPEG. `DeviceH264Flow` in `../device-preview/gateway.ts` owns ordered video credit,
  bounded queues, fixed byte budgets and rate-limited IDR recovery. Never latest-drop encoded
  deltas; native backlog gaps invalidate the reference chain. Decoder ACK/recovery/config never
  renew leases.
- `SimulatorFrameFlow` in `../device-preview/gateway.ts` owns sequenced JPEGs, bounded sliding credit, cumulative
  receiver ACK validation, latest-only pending replacement and bounded viewport scale. ACK/config
  traffic never renews the lease.
- `../device-preview/viewer.ts` is fixed iframe HTML (with WebCodecs H.264, JPEG RAF decoding,
  and the WebRTC viewer script), without React/annotation injection. Probe actual avcC config, bound
  queues, close all VideoFrames and fence async probes. ACK decoded H.264 output independently
  of RAF; retain only one unpainted picture with a bounded paint timer. Reset recovery budget
  only after sustained decoded progress (30+ frames), never one output. Codec failures fall back
  once to MJPEG; transport failures retry H.264 at most twice per iframe, then stop. Parent
  commands bind source, origin and operation. Opaque init requires the exact parent, operation,
  boolean visibility and one port; bind once, reject later window commands, and reply only
  through that port, never `*`. Capture PNGs are bounded and request-bound. Release touches on
  blur/cancel/disconnect without replaying controls. Wheel input uses the touch protocol,
  releasing on idle and before pointer takeover. Bottom-7% gestures retain `edge: bottom`
  through release; the gateway validates start band and rejects mid-gesture edge changes.
  Authenticated init chooses mobile upright or desktop-following display rotation;
  layout/input/capture share that angle, independent of native rotation.
- Use `@lody/shared/node/process`; keep EOF release and join bounded tree cleanup.
- `baguette-worker.ts` owns the native process through an IPC lease. Owner loss must
  reap it and join pending host controls; never terminate the worker as normal cleanup. All build compositions emit
  the same sibling worker entry. Normal stop/cleanup never shuts down a simulator; explicit user `shutdownDevice: true` runs `simctl shutdown` before lease release (denied to agents).
- Keep Baguette version, artifact digest and executable digest pinned in the manifest;
  no PATH/Homebrew/upstream fallback. Use the runtime artifact channel with license
  notices; see [README](README.md).
- Mirror the official Baguette release archive byte-for-byte. Verify native heartbeat,
  close and reconnect behavior before advancing the pin.
- Local controls use trusted Machine RPC without Cloud I/O. Remote commands require
  exact signed preview-control proofs, including list/status and the ephemeral response
  key. Never put a viewer URL in workspace-readable Streams. Revocation fences proof
  verification as well as startup; owner/machine reassignment closes existing viewers.
  Browser and Simulator have independent service/proxy owners and share only transport
  primitives. No simulator sharing or anonymous viewer grant.
- One operation owns one native process and gateway, with lazy local and remote
  endpoints. Return only the requesting plane's URL/status, including while connecting.
  The remote gateway path selects remote flow budgets without reinitializing controls.
  Concurrent attachments coalesce; tunnel failure/retry leaves a local viewer running.
  Stop and remote revocation of an attached operation close both planes before release.
- Agent starts reserve/prepare but defer capture until the first
  authorized panel start/status. Agent reads never attach or renew; cancellation and
  idle expiry must settle that wait and release its lease. Agent ingress derives the
  active invocation user in the daemon; never accept an agent-supplied requester.
