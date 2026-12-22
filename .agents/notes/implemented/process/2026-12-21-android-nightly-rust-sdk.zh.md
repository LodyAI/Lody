# Android Nightly 打包 arm64-v8a 的 Rust SDK

Status: implemented
Translation: current

[English](2026-12-21-android-nightly-rust-sdk.md) | 中文

## 摘要

Nightly 的 Android APK 之前只执行普通的 `:app:assembleRelease`，从未包含锁定的 Rust UniFFI SDK，因此发布版里"Rust 引擎"开发者开关没有任何效果。现在 Nightly 会下载 `apps/mobile/android/rust-uniffi.lock.json` 锁定的归档，只打包 `arm64-v8a` 的库（owner 的决定），并且在成品 APK 缺少该库或 UniFFI 类、或带有其他 ABI 的副本时让构建失败。Rust 库的 Crashlytics 符号不上传。

## 决定

- **自己的暂存步骤，不用 `build-with-sdk.mjs`。** lody-android 的脚本会解出全部三个 ABI，同时跑 `assembleRelease` 和 `bundleRelease`，也无法加 `-Plody.crashlytics=true` 或签名环境，所以想"在 Gradle 打包前去掉其他 ABI"就得改那个子模块并更新指针。`.github/scripts/android-rust-sdk.mjs` 对同一份锁文件重复它的大小和 SHA-256 校验，只把一个库加 Kotlin 绑定解到检出目录之外，并通过现有的 `-Plody.releaseRustSdk` 参数交给 Gradle。`apps/mobile/android` 没有任何改动。
- **失败要响。** 下载失败、大小或摘要不符、归档缺成员，以及成品 APK 缺 `lib/arm64-v8a/liblody_mobile_uniffi.so` 或 DEX 里缺 UniFFI 类，都会在暂存 APK 之前让任务失败。没有 Rust 的 Nightly 视为坏构建，不做回退。同一检查也拒绝任何其他 ABI 的副本，以后锁文件或脚本改动不会悄悄让 APK 变大。
- **不上传 Rust 符号。** Crashlytics 靠 GNU build ID 匹配原生栈帧。去符号的库和发布里 `androidSymbols` 归档中未去符号的副本都没有 `.note.gnu.build-id` 段（对 `mobile-uniffi-70d99b12e03b-1` 的 `arm64-v8a` 库用 `readelf -n` 检查），上传的符号也匹配不上。SDK 也不放进 `app/src/main/jniLibs`：那会把库打包两次，还会让现有的符号上传步骤去上传它。要符号化 Rust 栈帧，需要 SDK 构建时加 `--build-id` 链接；这是改 Rust 构建，不是改这个任务。

## 限制

- 主 ABI 不是 `arm64-v8a` 的设备和模拟器（x86_64、armeabi-v7a）仍能安装 APK，因为第三方库有它们的版本，但 Rust 库在那里无法加载。
- Stable/Next（`release-clients.yml`）和手动恢复（`publish-android.yml`）仍然不带 SDK 构建，要不要迁移是另一个决定。
- 下载使用公开的 release 资源地址，不带凭据。网络错误、超时、响应体中断和 HTTP 429/5xx 最多尝试三次并带短退避；其他 HTTP 错误、超大响应体以及任何大小或 SHA-256 不符都立即失败，因为重试不能放松锁定。

## 验证

`android-rust-sdk.test.mjs` 用合成归档和 APK 覆盖暂存、下载失败、摘要和大小不符、缺库，以及不含 Rust、缺 Kotlin 类、带多余 ABI 的 APK。用真实锁定归档做的本地 release 构建，其 APK 大小和 `lib/` 条目记录在 PR 里。
