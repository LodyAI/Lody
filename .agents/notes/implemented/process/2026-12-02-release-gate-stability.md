# Release gate stability

Status: implemented
Translation: current

English | [中文](2026-12-02-release-gate-stability.zh.md)

## Abstract

Between 2026-11-30 and 2026-12-02 no Nightly run finished green; most failures came from hosted macOS runners that never started a job and from fragile test fixtures, not from defects in the candidate. macOS jobs no longer start on every main push. Infrastructure and fixture failures are now retried only where the retry repeats no verification, and fixture changes can be tried without publishing. Releasing the last green commit instead of main was considered and deferred, because with unstable fixtures a green commit would rarely exist.

## Problem

Sixteen Nightly runs and their reruns in that window were classified by root cause from the Actions job records:

| Cause                                                                                                                                                                                                                                                                                           | Occurrences              |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| iOS gate job never acquired an `xcode-27` runner and was cancelled after 15 minutes to 2 hours                                                                                                                                                                                                  | 9 attempts               |
| Fixture defects: harness called a removed API, Preferences seeding bypassed `cfprefsd`, a shared simulator kept a stale trust store, Tonbo port collision, a bash empty array, an unhandled poll error, Android cleanup hanging until the 35-minute timeout, an E2EE timeout on a 4-core runner | about 8 distinct defects |
| Candidate defects: unbound `Window.fetch` in WebKit, an 8-second session timeout, a comment-ratchet overflow on main                                                                                                                                                                            | 3                        |
| Other infrastructure: CDN HTTP 618, Windows pnpm cache, macOS disk image detach, tag creation refused after main changed workflow files                                                                                                                                                         | 4 kinds                  |

Every main push started three macOS jobs (`macos-product-tests` on `macos-15` and `xcode-27`, and the iroh native macOS leg), about 27 pushes a day at the time, each holding a runner for up to an hour. The release gate's iOS jobs queued behind them.

## Decision

- Darwin product coverage, including the iroh native module, runs once a day on the latest main in `macos-product-tests.yml`, eight hours before the Nightly gate. Neither pull requests nor main pushes start macOS jobs. The binding rule is in [workflow security](../../../../.github/workflow-security.md#darwin-coverage).
- `release-runner-retry.yml` reruns a failed release run, up to attempt 3, only when every failed job either never reached a runner and ran no step, or is a Stable publisher whose only failed step waited for that gate.
- The self-host iOS smoke runs once more in its job only when it failed before the app launched. A pass after that retry posts a fixture notice to Feishu, so fixture instability stays visible instead of being absorbed.
- The gate resolves the private harness commit once per run; all gate jobs, the Tonbo machine and reruns use it. Nightly `mode=gate-only` with `harness_ref` tries an unmerged fixture branch without publishing.
- A Nightly tag refused for lack of the `workflows` permission ends the run with a warning: the tag only lets a scheduled run skip an unchanged main, and the refusal implies main changed.
- Android cleanup stops the emulator's whole process group, bounds `adb` cleanup calls and closes the stub server's open connections.

## Alternatives

- **Release the last green commit.** A gate running continuously on main would make Nightly publish the newest commit that passed. It helps only when failures are real regressions; with most failures coming from fixtures and runners, a green commit would rarely exist. Reconsider once fixture failures are rare.
- **Gate each platform separately.** An iOS gate failure would block only iOS. The owner kept the all-platform gate.
- **Dedicated Mac for the release gate.** Not needed while removing per-push macOS jobs frees the hosted pool; reconsider if the gate still waits for `xcode-27`.

## Consequences

A Darwin-only regression is found within a day rather than on the pushing commit. Real gate failures still stop the release and still need a person; the automatic paths cover only jobs that ran no step and fixture setup before app launch.

## Verification

`release-runner-retry.test.mjs` pins the retry policy; it was also evaluated against the recorded runs above and reruns exactly the attempts whose only failures were unacquired runners. `selfhost-e2e-report.test.mjs` pins which iOS phases count as fixture setup. `native-startup-smoke-lib.test.mjs` shows that stopping the process group releases output held by children that ignore SIGTERM. The Android hang was diagnosed from code; its job log was not retrievable. The end-to-end effect on Nightly success is unmeasured.
