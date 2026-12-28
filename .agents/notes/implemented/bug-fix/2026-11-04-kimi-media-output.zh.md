# Kimi 媒体输出与 ACP 历史记录

Status: implemented
Translation: current
PR: [LodyAI/Lody#2307](https://github.com/LodyAI/Lody/pull/2307)

[English](2026-11-04-kimi-media-output.md)

## 摘要

Kimi 可能把含有 Base64 图片的媒体工具结果生成为一整段 JSON 文本，Lody 会因此显示很长的编码字符串。Kimi 适配器将可识别的图片数据作为 ACP 图片块发送，并保留相邻文字的顺序。Lody 会从持久化历史中过滤工具图片，因此编码文本不再出现，但也不会增加图片预览。当前固定的托管运行时由包含该转换的适配器源码构建。尚未验证真实的 Kimi 登录请求。

## 边界与取舍

[Kimi PR #20](https://github.com/LodyAI/acp-extension-kimi/pull/20) 修复源码中的转换（`packages/acp-extension-kimi/packages/acp-server/src/convert.ts`）。非媒体结果和无法识别的数组保留原有表示方式，`rawOutput` 也继续发送。Lody 现有的[工具图片历史策略](2026-10-11-drop-tool-images-from-history.zh.md)最初会移除结构化图片；现在会把每张图片显示为已保存的会话图片或“未保存”标记，不会显示为编码文本。在 Lody 中通用地识别 Base64 可能误删正常文本，对已知的供应商格式也没有必要。已有的历史记录不会被改写。

## 交付与证据

适配器测试覆盖混合文字和图片、多张图片、错误以及保持原样的回退结果。一条由适配器生成的合成通知经过 Lody 历史处理后，文字得到保留，图片数据没有被保存。Lody 测试还使用适配器的内容和原始输出格式验证写入边界。尚未验证真实的 Kimi 登录请求。

源码子模块指针本身不会更新托管运行时。已安装的客户端使用 `apps/cli/src/agent/kimi-runtime-manifest.json` 固定的运行时；修改清单前，必须先构建、发布对应 `sourceCommit` 的产物并校验其哈希。当前固定的版本已包含该转换。
