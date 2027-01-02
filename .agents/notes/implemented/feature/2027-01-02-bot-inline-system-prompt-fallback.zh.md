# ACP agent 不接受 system prompt 时的内联 fallback

Status: implemented
Translation: current

[English](2027-01-02-bot-inline-system-prompt-fallback.md)

## 摘要

Bot 对话需要客户端 system prompt，但并非每个 ACP agent 都声明 `sessionCapabilities.systemPrompt`。此前启动会以 `[ACP_SYSTEM_PROMPT_UNSUPPORTED]` 失败，直接排除这些 agent，而 Lody 无法改动它们的适配器。现在 `AgentClient` 在能力被声明时使用 ACP 字段，否则把同一份提示词作为带 `<lody_system_prompt>` 标签的文本块，放在每次会话建立后的第一条提示词最前面。这样提示词会留在 agent 自己的对话记录里，而不是 system 通道，并且每次会话建立（包括 resume 和 fork）都会重发一次。

## 决定

[项目协调者笔记](../../proposed/feature/2026-11-11-project-coordinator-mode.zh.md) 曾记录：不支持 ACP `systemPrompt` 的 agent 不能运行 Bot 对话，也不把提示词拼进用户消息。owner 撤回了这条限制，选择 fallback，让已有的 ACP agent 继续可用。

当 agent 声明能力时，`AgentClient` 仍在 `session/new`、`session/load`、`session/resume`、`session/fork` 发送 `systemPrompt: { mode: 'append', ... }`。没有声明时启动继续，之后每次会话建立（`session/new`、load、resume、fork，以及被采用的编辑重发替换会话）后的第一次 `prompt()` 会在用户内容前面加一个 `<lody_system_prompt>` 包裹的文本块。V2 的斜杠 skill 展开会先作用于用户块，再前置这个文本块。同一个 ACP 连接上的后续提示词只带用户内容。按每次会话建立重发意味着保留记录的 agent 在 resume 或 fork 后可能再次看到提示词；这是为了兼容只恢复部分会话状态的适配器。

能力探测和会话启动仍会把 `systemPrompt` 记到 agent 能力条目上，但它不再限制 Bot 资格。`isSupportedBotAgentConfig` 允许所有 ACP 配置（`builtin`、`registry`、`custom`，保留原有的 `custom-e2e-*` 测试门禁），`canStartBotSession` 只看 daemon 协议支持。注入发生在 ACP 提交边界而不是 `buildAcpPromptBlocks`，所以 Lody 自己的历史和界面不变。

## 备选方案

- 保留启动失败并要求 agent 支持 system prompt。这样提示词不会进入 user 角色，但会排除用户已经配置好的 agent。
- 静默退回 Lody Agent（`builtin:sorbet`）。这会不经用户选择就改变 agent、工具和模型。
- 每一轮都前置提示词。这会在每次请求重复几千字节的提示词和记忆指引，损害提示词缓存；按会话建立发送一次可以保留大部分行为。
- 通过 Role 风格的 `promptPrefix` 放进 Lody 历史。这样会把内部 Bot 协议文字暴露在普通对话历史中，所以选择了传输层的边界。

## 后果与限制

对被调用的 agent 来说，内联提示词只是普通 user 文本，模型给予它的权威可能低于真正的 system prompt，展示 agent 自身记录时也会看到它。如果 agent 截断或压缩历史，提示词可能在下一次会话建立前丢失。这个 fallback 不改变 Lody 保存的消息和权限。

## 验证

[AgentClient 会话启动测试](../../../../apps/cli/src/agent/agent-client-session-start.test.ts) 覆盖每次会话建立时的 ACP 能力下发，以及新会话、替换会话和 resume 会话的内联下发，并验证第二次提示词不带提示词。[共享工作区测试](../../../../packages/shared/tests/workspace-flock.test.ts) 覆盖无能力门槛的 ACP agent 选择；[机器能力测试](../../../../apps/cli/src/lib/loro/machine-document-capabilities.test.ts) 覆盖 `canStartBotSession`。上游模型对内联提示词的遵从尚未做端到端验证。
