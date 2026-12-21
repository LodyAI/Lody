# Android Nightly ships the Rust SDK for arm64-v8a

Status: implemented
Translation: current

English | [中文](2026-12-21-android-nightly-rust-sdk.zh.md)

## Abstract

The Nightly Android APK was built with a plain `:app:assembleRelease`, so it never contained the pinned Rust UniFFI SDK and the developer switch for the Rust engine did nothing in released builds. Nightly now fetches the archive pinned by `apps/mobile/android/rust-uniffi.lock.json`, packages the `arm64-v8a` library only (an owner decision), and fails the build if the finished APK lacks the library or the UniFFI classes or carries another ABI's copy. Crashlytics symbols for the Rust library are not uploaded.

## Decisions

- **Own staging step, not `build-with-sdk.mjs`.** lody-android's script extracts all three ABIs, runs both `assembleRelease` and `bundleRelease` and cannot add `-Plody.crashlytics=true` or the signing environment, so dropping ABIs "before Gradle packages them" would need a change in that submodule and a pointer bump. `.github/scripts/android-rust-sdk.mjs` repeats its size and SHA-256 checks against the same lock file, extracts one library plus the Kotlin bindings outside the checkout, and hands the directory to Gradle through the existing `-Plody.releaseRustSdk` property. Nothing in `apps/mobile/android` changed.
- **Fail loudly.** A failed download, a size or digest mismatch, a missing member and a finished APK without `lib/arm64-v8a/liblody_mobile_uniffi.so` or the UniFFI classes in DEX each stop the job before the APK is staged. A Nightly without Rust is treated as a broken build, never as a fallback. The same check rejects a copy for any other ABI, so a future lock or script change cannot widen the APK unnoticed.
- **No Rust symbol upload.** Crashlytics matches native frames by GNU build ID. Neither the stripped library nor the unstripped copy in the release's `androidSymbols` archive carries a `.note.gnu.build-id` section (checked with `readelf -n` on the `arm64-v8a` libraries of `mobile-uniffi-70d99b12e03b-1`), so uploaded symbols could not be matched. The SDK also stays out of `app/src/main/jniLibs`, which would package it twice and make the existing symbol step upload it. Symbolication of Rust frames needs the SDK build to link with `--build-id`; that is a change to the Rust build, not to this job.

## Limits

- Devices and emulators whose primary ABI is not `arm64-v8a` (x86_64, armeabi-v7a) still install the APK because third-party libraries ship for them, but the Rust library cannot load there.
- Stable/Next (`release-clients.yml`) and manual recovery (`publish-android.yml`) still build without the SDK. Moving them is a separate decision.
- The download uses the public release asset URL without credentials. It makes up to three attempts with a short backoff for network errors, timeouts, broken bodies and HTTP 429/5xx only; other HTTP errors, an oversized body and any size or SHA-256 mismatch fail at once, because a retry must never loosen the pin.

## Verification

`android-rust-sdk.test.mjs` covers staging, download failure, digest and size mismatch, a missing library, and APKs without Rust, without the Kotlin classes and with extra ABIs, each against synthetic archives and APKs. A local release build with the real pinned archive recorded the APK size and `lib/` entries in the pull request.
