# 移动端共用视频文件预览

Status: implemented
Translation: current
PR: https://github.com/LodyAI/Lody/pull/1363

[English](2026-10-09-mobile-video-preview.md)

## 摘要

Lody 的文件卡片能够识别 WebM 视频，但移动端文件查看器此前显示不支持的二进制文件提示。
会话查看器和移动端项目文件浏览器现在共用原生视频元素，播放浏览器可以解码的视频容器。
播放器使用已有授权字节或资源 URL，隐藏时停止播放，解码失败时保留文件操作。
会话查看器通过[付费分片下载](../bug-fix/2026-10-26-paid-file-download.zh.md)支持更大的远程视频。

## 决策和职责

- `SessionFileBinaryPreview` 将 WebM、MP4/M4V、MOV 和 OGV 交给静态导入的
  `SessionFileMediaPreview`；移动端项目文件浏览器复用同一播放器。
- `video-file-preview.ts` 将扩展名映射为生成 Blob 时使用的 MIME 类型。
  扩展名只代表候选容器，不保证支持内部编码；真实媒体错误显示本地化提示及调用者已有的文件操作。
- provider 快照继续负责授权和传输。播放器不解析机器路径、不启动 agent、不请求新的云端接口。
- 共用视频播放器提供进度和播放控件，音频使用原生控件。两者仅在预览处于活动状态时挂载，均不自动播放。
  `useMediaSource` 在应用进入后台时暂停播放，在播放器卸载时释放解码器。
  预览组件只撤销自己创建的 Blob URL。

文件操作遵循[本地文件契约](../../../../specs/local-file-link-actions.zh.md)和
[原生分享决策](2026-09-14-native-file-sharing.md)。查看器不对媒体转码。

## 验证

`session-file-binary-preview.test.tsx` 覆盖播放源切换、资源释放和失败后的文件操作。
`session-video-preview-acceptance.spec.ts` 使用合成 WebM 和 WAV 文件验证浏览器播放及进度跳转。
这些用例直接提供已授权的字节，未覆盖线上网关或 iOS 和 Android 原生播放器。
