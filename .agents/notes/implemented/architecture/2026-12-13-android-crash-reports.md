# Android Nightly crash report ownership

Status: implemented
Translation: current

[中文](2026-12-13-android-crash-reports.zh.md)

## Abstract

The Android Nightly build captures full JVM and native crash reports for failures
that users cannot reproduce long enough to export a local log. Firebase handles
a whole installation's pending reports together. Lody waits for verification of
the previous account and a fresh usage-sharing decision on restart. Unattributed
reports are discarded, which can lose evidence from very early failures.

## Decision

[Firebase's collection override](https://firebase.google.com/docs/reference/android/com/google/firebase/crashlytics/FirebaseCrashlytics)
persists between launches and disabling it takes effect on the next run. Enabling
automatic upload can release an old account's reports before login restoration.
Instead the SDK stays in manual delivery mode. A local hashed owner marker scoped
to the Firebase app and backend is consumed on launch and renewed only after
verification. A changed account or revocation disqualifies the current process.
The SDK accepts one decision per batch, so Lody cannot recall a report already
handed off or promise immediate deletion. The SDK can still buffer locally.

Full Firebase reports may contain exception messages and paths. This choice is
limited to Android Nightly and leaves the PostHog rules and the sanitized
Diagnostics export unchanged. Lody supplies only runtime and lifecycle metadata.

## Verification

[Android implementation](https://github.com/LodyAI/lody-android/pull/270)

[MobileTelemetryTest](../../../../apps/mobile/android/app/src/test/kotlin/app/lody/android/cloud/MobileTelemetryTest.kt)
covers offline checks, same-day restarts, stale replies, revocation and account
changes. These tests cannot establish remote delivery or symbolication.
