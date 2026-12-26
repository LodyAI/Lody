# Android emulator preview

Configured AVDs use the shared [device preview core](../device-preview/README.md).
ADB resolves the exact case-sensitive AVD name to one `emulator-*` serial. Physical
devices and ambiguous duplicate AVD instances are excluded. Install the Android
SDK and create AVDs separately; Lody does not install SDKs or create devices.
Stopping preview never shuts down the emulator or the user's ADB server.
The Stop preview button is directly available in desktop and mobile headers.
After 30 seconds with no viewer streams, capture ends through the normal joined
cleanup and releases the device lease. A never-viewed agent start gets the same
30-second grace after boot finishes. Multiple viewers share the grace: one remaining
viewer keeps the operation alive. Reopening a preview closed for viewer idleness automatically reconnects the same AVD
and quality after cleanup. Explicit Stop and capture failures remain stopped.
Another conversation may acquire the AVD once cleanup completes; reconnect never
takes over its lease.

Tango talks to loopback ADB on port 5037. The owned TCP connector settles reads and
writes on abort/error/close. Every capture has an isolated scrcpy connection ID;
control cancellation closes its native connections before joining pending work.
Clipboard input is explicit Unicode paste, with a bounded ACK wait. Touch supports
one or two pointers. Navigation is Back/Home/Recents. Rotate uses scrcpy's native
rotation toggle. Light/Dark changes Android system night mode through a fixed
ADB `cmd uimode night` command; apps with their own theme overrides may not follow it.
iOS-only controls are unavailable. Audio and clipboard autosync
are disabled. APK installation and arbitrary shell commands are not exposed.

H.264 has three per-operation quality presets: Data saver (300 kbps, 640-pixel
maximum edge, 15 FPS), Balanced (default: 600 kbps, 960 pixels, 24 FPS), and Clear
(1 Mbps, 1280 pixels, 30 FPS). New local previews start Clear; remote previews start Balanced. An agent-started
preview selects its default when the first viewer attaches. The running preview exposes a quality button;
selecting another tier replaces the capture operation while keeping the AVD running. Only hosts advertising `androidEmulatorQuality: 1` receive the option. Per-viewer credits and recovery use the common flow controller; viewers do
not compete to configure the encoder. Annex-B SPS/PPS and frames are converted to
avcC/AVCC at this adapter. Android requires WebCodecs H.264 and has no MJPEG fallback.

## Runtime release boundary

scrcpy-server 3.3.3 is pinned by exact size and SHA-256 in `connection.ts`. Cache hits
are verified; downloads use the injected public managed-runtime base URL. No PATH
scrcpy, npm executable, latest-version resolution or unsigned fallback is used.
Tango versions are locked; stream-extra is deduplicated because Consumable uses
class identity across the ADB and scrcpy packages.

Prepare the official release artifact with:

```
node scripts/package-scrcpy-runtime.mjs /path/to/scrcpy-server-v3.3.3 /path/to/output
```

The public runtime channel must publish the manifest path before a clean install
can start preview. This repository prepares the artifact but does not deploy that
channel. Remote authorization also needs the external signer to accept the exact
`android-emulator` operation. Public desktop stays local-only. Tests using an
explicit official server file do not verify channel deployment or remote TURN.

An opt-in real-device smoke test uses an already configured AVD:

```
LODY_E2E=1 LODY_TEST_AVD=Pixel_8 LODY_TEST_SCRCPY_SERVER=/path/to/scrcpy-server-v3.3.3 pnpm --dir apps/cli exec vitest run tests/android-preview.e2e.test.ts
```

The local Pixel_8 smoke received a framed H.264 keyframe and completed gateway and
capture cleanup on macOS. Linux/Windows hosts and real remote/mobile networks
remain unverified.
