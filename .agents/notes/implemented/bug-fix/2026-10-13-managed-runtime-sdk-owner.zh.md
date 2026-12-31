# 使用 adapter 的 SDK 校验托管 runtime 清单

Status: implemented
Translation: current

[English](2026-10-13-managed-runtime-sdk-owner.md)

## 摘要

CLI 使用实际启动 runtime 的 Claude adapter 的 SDK 元数据来校验托管 Claude runtime 清单。此前它使用自己的开发 SDK，因此 adapter 依赖更新后，即使清单已正确刷新，也可能无法通过版本检查。严格的版本与文件完整性检查继续保留。Windows 桌面下载尚未验证。

## 决策与证据

Claude adapter 拥有内置启动使用的 SDK，因此预期 SDK 与 Claude Code 版本由它的 package 和 manifest JSON 决定。CLI 开发依赖可能解析到不同版本，不能用来决定 adapter runtime 清单。删除版本检查会隐藏不兼容的归档，所以保留检查，并读取 adapter 的元数据（`apps/cli/src/agent/managed-agent-runtime.ts`）。

runtime 清单只在文件哈希和大小校验后更新。锁文件与已提交的 adapter 依赖声明对齐，并遵守正常的依赖发布等待期规则。

本决策与[登录下载取消](2026-09-21-acp-auth-runtime-download.zh.md)不同：它规定清单的版本来源，不涉及登录进度或取消行为。

## 验证

`apps/cli/src/agent` 中的托管 runtime 测试导入同一份 adapter 元数据，并与清单核对。各平台原生执行与 Windows 桌面引导尚未验证。
