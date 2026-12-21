# Authenticated iOS smoke out of the release gate

Status: implemented
Translation: current

English | [中文](2026-12-02-ios-auth-smoke-out-of-release-gate.zh.md)

## Abstract

The authenticated self-host iOS smoke started a full local self-host stack and an iOS Simulator together on a 3-core hosted Mac, then signed in through a self-signed TLS proxy. Over two days it failed the release gate more often than any other job, each time for a different fixture reason, and it caught no candidate defect that other gates would have missed. It no longer runs in `release-e2e-gate.yml`; the stub-backed iOS Simulator smoke and the Tonbo self-host gate remain. Making it stable was judged to need days of uncertain work, so removal was chosen over repair.

## Problem

Between 2026-11-30 and 2026-12-02 the authenticated iOS smoke failed at least six gate attempts: CocoaPods download errors, Preferences seeding that bypassed `cfprefsd`, a reused simulator with a stale trust store, the slow-open placeholder treated as fatal, session requests timing out, and finally, after those fixes, both `get-session` requests receiving no response for 15 seconds and the app routing back to `/login` (Nightly gate-only run 46797111122). Each fix exposed the next failure. The job also added about 15 minutes to the gate's longest path.

## Decision

- `release-e2e-gate.yml` runs only the stub-backed iOS Simulator smoke on `xcode-27`. The authenticated iOS smoke and the job that built its web bundle are removed, and the iOS job no longer uses a release Environment.
- The private harness keeps its authenticated iOS smoke for manual runs.
- The iOS-specific phase and reason reporting and the in-job setup retry, which existed only for this smoke, are removed from `selfhost-e2e-report.mjs` and the gate.

## Alternatives

- **Stabilize the smoke.** Plausible routes were replacing the self-signed TLS path or moving the backend off the hosted Mac. Both are multi-day changes with no evidence they would end the failures, which had a different cause each time.
- **Keep it as a non-blocking report.** It would still occupy the scarce `xcode-27` runner for about 15 minutes per release without gating anything.

## Consequences

Coverage that remains: the stub-backed iOS smoke boots the release web bundle in a real WKWebView and exercises native Preferences token seeding, bearer session requests and revoked-session cleanup; the Tonbo gate signs in with a valid account against the self-host stack and runs the authenticated Cloud journeys in Electron. Coverage lost: an end-to-end check that a valid session on iOS reaches a live Convex WebSocket. The only candidate defect seen during those two days, an unbound `Window.fetch` in WebKit, runs in the same request path the stub-backed smoke exercises.

## Verification

The failure history comes from the Nightly job records of that period. The remaining coverage was read from `apps/mobile-capacitor/scripts/test-ios-simulator-smoke.mjs` scenarios and the Tonbo gate's suites; no run has yet measured gate stability without the authenticated smoke.
