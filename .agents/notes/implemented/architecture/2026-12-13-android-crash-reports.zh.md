# Android Nightly 崩溃报告的账号归属

Status: implemented
Translation: current

[English](2026-12-13-android-crash-reports.md)

## 摘要

Android Nightly 捕获完整的 JVM 和原生崩溃报告，方便定位用户来不及导出本地日志的故障。
Firebase 一次处理整个安装实例的待发报告。Lody 在重启后验证上次的账号并重新确认使用数据分享偏好。
归属不明的报告会被丢弃，因此可能丢失启动初期的故障证据。

## 决策

[Firebase 的采集设置](https://firebase.google.com/docs/reference/android/com/google/firebase/crashlytics/FirebaseCrashlytics)
会跨进程保留，关闭后要到下次启动才生效。启用自动上传可能在恢复登录之前发送旧账号的报告。
SDK 因此始终采用手动提交模式。应用启动时取出并清除按 Firebase 应用和后端隔离的本地账号哈希标记，
仅在验证通过后重新写入。切换账号或撤销分享后，当前进程失去上报资格。
SDK 对同一批报告只接受一次处理决定，Lody 无法撤回已交付的报告，也无法保证立即删除。
SDK 仍可在本地缓存报告。

Firebase 完整报告可能包含异常信息和路径。该选择仅限 Android Nightly，PostHog 规则与本地诊断脱敏导出保持不变。
Lody 只补充运行时和生命周期元数据。

## 验证

[Android 实现](https://github.com/LodyAI/lody-android/pull/270)

[MobileTelemetryTest](../../../../apps/mobile/android/app/src/test/kotlin/app/lody/android/cloud/MobileTelemetryTest.kt)
覆盖离线检查、同日重启、过期回复、撤销分享和切换账号。测试无法证明远端收件或符号还原成功。
