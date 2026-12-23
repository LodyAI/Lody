# 以文本形式 fork 通过带标记的文件附件传递

Status: implemented
Translation: current

[English](2026-12-22-fork-as-text-attachment.md)

## 摘要

以前要换一个 Agent、项目或机器继续对话，只能手动复制 Markdown。“以文本形式 fork”把这段历史作为普通文件附到新对话，用 MIME 类型标记，由各 daemon 展开为提示词文本。没有新增消息块类型或机器能力，因此旧版 daemon 会退化为一个可读的 Markdown 文件。代价是两套 daemon 需要手动保持标记、措辞和大小上限一致。

## 决策

- `packages/shared/src/forked-conversation.ts` 负责标记 `text/vnd.lody.forked-conversation+markdown`、提示词文本、内联上限和重放引用。`apps/cli-rs/crates/runtime/src/loro_prompt_blocks.rs` 与 `agent_switch_handover.rs` 输出相同的值。
- 标记位于已签名的输入块。来源名称、id 和 token 数位于未签名的 `inputConfig.forkContext`，仅供显示。只有带标记的文件同时存在时，对话才显示来源；执行只读取文件。
- 消息正文从不截断，因此导出可能超出任何预算。不超过 600,000 字节的文件内联；更大或非 UTF-8 的文件保留为链接。
- 跨 Agent 和恢复失败时的重放有界，并会跳过文件。对带标记的文件，重放加入一行位置说明，而不是内容。

## 备选方案

- **新增块类型并用能力门控。** 输入校验是严格的，旧版 daemon 会拒绝整条消息；每种附件传输（本地路径、中继、加密）也都要再实现一遍。
- **把历史放进消息正文。** 标题、搜索、编辑重发和预览都读取正文，几万 token 会淹没用户自己的话。
- **把源对话逐条重现。** 看起来像是新 Agent 做了这些工作，而且会带入另一个对话的轮次标识、差异和权限。
- **像 Paseo 那样固定字符上限、丢弃最早的轮次。** 开头通常是任务本身，因此导出先压缩工具输出，再给出提示。

## 影响

- 修改标记或文本时，两套 daemon 与 shared 必须一起改。
- 原生移动端把第一条消息显示为带普通文件；目前既不能发起这种 fork，也不显示来源。
- 分享新对话时，更早的历史会随之分享。

## 验证

`packages/shared/tests/forked-conversation.test.ts`、`apps/cli/tests/message-handler-image-upload.test.ts`、`apps/cli/src/lib/replay-prompt-builder.test.ts`、`packages/components/tests/forked-conversation.test.ts` 和 Rust 模块测试固定了标记、提示词文本、重放行和草稿行为。没有用接近内联上限的历史跑过真实的提供方。
