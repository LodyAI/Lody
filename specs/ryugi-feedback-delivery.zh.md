# Ryugi 反馈投递

Status: draft
Translation: current

[English](ryugi-feedback-delivery.md)

## 场景

Lody 会话里的 agent 打开了一个 [Artideck](https://github.com/Innei/artideck)（原 Ryugi）产物：画板、
文档、白板、幻灯片或验收报告。用户本人——或用户信任并分享了该产物的协作者——在页面
上选一个方案、钉一条评论，或者判定通过。无论会话由哪个 provider 运行，这条反馈都应
该回到同一个会话，出现在会话历史里，并像其他输入一样交给 agent 处理。

Ryugi 目前按各 harness 的原生方式投递反馈。在 Lody 里，这些方式要么绕过 Lody，
要么根本送不到：

- Pi 和 DeepSeek Harness 扩展会让 provider 自己起一个回合，这个回合不是 Lody 提交的。
  Lody 看不到它的输出，下一条 prompt 还会因为"正在忙"被拒绝；
  [acp-extension-pi#38](https://github.com/LodyAI/acp-extension-pi/issues/38)
  显示这个拒绝被报成内部错误，导致会话被终止。
- Codex 的投递需要 App Server 地址，而 Lody 的 stdio 适配层不提供。Kimi、Devin、
  Grok 则完全没有主动推送的通道。

## 决定

Lody 默认通过 Ryugi 公开的自定义宿主契约，充当本机所有者 Lody 会话的 Ryugi 宿主。
这个契约包括 `hosts` 配置、`RYUGI_HOSTS_CONFIG` 覆盖、每个事件执行一次的投递命令，
以及回执。整套机制只在 Lody 核心里实现一次，不含任何按 provider 区分的代码。

```text
Ryugi page ── event ──> ryugi-hook (host lody) ──> Lody delivery command
          ──> Session Inbox ──> ordinary ACP prompt ──> any provider
```

1. **环境变量。** 每个 ACP agent 进程和 Lody 提供的 terminal 已经带有
   `LODY_SESSION_ID`。在 macOS 和 Linux 的所有者会话里，Lody 再设置
   `RYUGI_HOSTS_CONFIG`，指向 Lody 数据目录下一个由 Lody 自己管理的文件。禁用了本机
   所有者凭证的非所有者会话不注入该覆盖。
2. **宿主文件。** 这个文件声明一个以 `LODY_SESSION_ID` 识别的 `lody` 宿主，命令调用
   `lody session inbox deliver --source artideck` 并绑定当前本机 daemon 的 control Unix
   socket（兼容 Node、SEA 以及桌面内嵌 Electron `ELECTRON_RUN_AS_NODE=1` 运行时路径）。
   Lody 只读地读取用户自己的 Artideck/Ryugi 配置（`~/.config/ryugi/config.json`，不存在
   时回退读取 `~/.config/artideck/config.json`），把其中的其他宿主一并带过来，从不写用户
   的文件。如果用户已经定义了 `lody` 宿主，或已有自定义宿主以会话环境中已存在的某个变量
   识别，Lody 就不注入，避免同时匹配到两个宿主。
3. **订阅。** Artideck 先匹配自定义宿主，再匹配内置宿主。所以无论哪个 provider，
   从会话里打开的产物都会订阅为 `lody/<sessionId>`。Claude 和 Codex watcher
   遇到自定义宿主会让路，Pi 和 DeepSeek Harness 的 watcher 收不到事件。
4. **投递。** 接收命令（`lody session inbox deliver`）完全与具体第三方产品解耦：
   支持任意小写 slug 形式的 `--source`（默认 `external`）、可选 `--label` 或
   `payload.label`，仅从 CLI 参数、stdin JSON 与 `LODY_SESSION_ID` 读取输入，不读取
   任何第三方环境变量。命令将 wake message 原样经本机 control Unix socket 提交为会话
   排队输入，附带外部来源标识（`kind: "external"`）。调用方未显式传入 `label` 时，Lody
   不绑定具体产品名，默认展示为通用「外部消息」（`External message`）；显式传入
   `--label` 或 `payload.label` 时，展示为「来自 `<label>`」。仅宿主文件注入侧
   （`RYUGI_HOSTS_CONFIG`）作为上游原生支持 Lody 前的过渡兼容层保留。daemon 继承会话
   当前运行配置，按规范化事件标识对至少一次重试做幂等去重，在加密工作区通过
   `signMachineInput` 进行机器签名，并唤醒 Session Inbox。输入排在正在运行的回合之后，
   从不 steer，也从不在 Lody 提交的 prompt 之外让 provider 开始工作。
5. **回执。** 输入被接受（包括去重命中）时退出码为 0，输出 `{"status":"queued",…}`。
   暂时失败时（例如 daemon 连不上、启动同步未完成、权限未确认或加密签名暂不可用）退出
   码为 1，输出 `{"status":"retry","reason":…}`，由 Ryugi 重试。会话已归档、已删除、
   已停止（`collaborationStopped`）、不属于本机或不再有访问权限时退出码为 10，输出
   `{"status":"unsubscribe","reason":…}`，取消订阅并让 Ryugi 的 worker 退出。

## 保证

- **信任边界。** 假设用户只会把 Ryugi 产物分享给受信任的协作者。因此 Lody 接收 Ryugi
  转发的反馈——包括已分享的 Ryugi Cloud 产物上的评论——在通过机器所有者编辑权限检查后
  进入目标会话，并在来源上标为 Ryugi 而非冒充当前 Lody 人类用户。
- Ryugi 反馈只会以 Inbox 输入的形式、经过常规准入进入会话，由 Lody 的队列与用户自己的
  消息统一排序。
- 历史记录和排队行默认把这条输入标为「外部消息」（若调用方显式传入 `label`，则标为
  「来自 `<label>`」，并附带可选的制品元数据），而不是用户输入的。如果用户在输入框里编辑
  了排队中的外部消息并保存实质修改，按照 [排队消息契约](message-queue.zh.md)，该行的作者
  转为编辑者本人。投递以 [自动化规则](../apps/cli/src/automations/AGENTS.md)为 CLI 命令规定
  的机器所有者身份执行，并在投递时重新检查对该会话的编辑权限。
- Lody 只加来源元数据，按照根规则中关于发给 agent 的文本的要求，不往 Ryugi 的文本里
  加任何指令。
- 没装 Ryugi 的会话行为不变。用户的 Ryugi 配置从不被修改。
- 适配层必须把"正在忙"的拒绝报成 `invalid request`（`-32600`），而不是内部错误。
  这个适配层修复单独跟踪，不依赖本 Spec。

## 范围限制

- agent 需要加载 Ryugi 的 skill。安装方式因 provider 而异，不在本 Spec 范围内；
  例如 Pi 需要在 Lody 里勾选该扩展。
- 如果某个 provider 在不继承 agent 环境的进程里执行工具，会回退到 Ryugi 的原生投递方式。
- Ryugi 的 hook 使用 Unix socket，只发布 macOS 和 Linux 版本，所以不覆盖 Windows。
- 会话结束后，Ryugi 的后台 worker 会在下一次投递收到退出码 10 时自行退出；Lody 不主
  动管理 Ryugi worker 的进程生命周期。

## 依据

已完成实现并通过单元测试、Loro 历史/队列、UI 及本机 Unix socket IPC 测试验证；尚未
在当前 checkout 中接入真实的 `ryugi-hook` 二进制做端到端运行：

- 共享契约：`packages/shared/src/message-author.ts`（`ExternalMessageAuthorSchema`）、
  `packages/shared/src/session-doc-schemas.ts`（`messageQueueItemSchema.author`）、
  `packages/shared/src/session-inbox-deliver.ts`（`/session-inbox-deliver` schema 与
  退出码 10）、`packages/shared/src/node/local-ipc.ts`（`sessionInboxDeliver`）及
  `packages/shared/tests/history-writer.test.ts`。
- 宿主文件与环境注入：`apps/cli/src/lib/ryugi-host.ts` 与
  `apps/cli/src/lib/ryugi-host.test.ts`，接入 `apps/cli/src/session/session.ts`
  （`buildShellEnv`，仅所有者会话）与 `apps/cli/src/lib/terminal-pty-service.ts`
  （`buildTerminalEnv`）。
- 投递命令与 daemon 处理：`apps/cli/src/commands/session-inbox.ts`、
  `apps/cli/src/lib/session-inbox-deliver.ts`、
  `apps/cli/src/lib/session-inbox-deliver.test.ts`、
  `apps/cli/src/lib/local-session-control.ts`、
  `apps/cli/src/lib/local-control-handler.ts`、`apps/cli/src/lib/lody-fleet.ts`、
  `apps/cli/src/lib/loro/doc.ts`、`apps/cli/src/lib/message-handler.ts`、
  `apps/cli/src/lib/notifications/turn-notification-audience.ts`、
  `apps/cli/src/session/session-dispatch-watcher.ts`、
  `apps/cli/src/mcp/session-history-handler.ts` 及
  `apps/cli/src/mcp/lody-mcp-server.ts`。
- UI 来源展示：`packages/components/src/components/ai-gui/message-author-identity.tsx`、
  `packages/components/src/components/ai-gui/view.tsx`、
  `packages/components/src/components/ai-gui/index.tsx`、
  `packages/components/src/components/sessions/session-chat-interface.tsx`、
  `packages/components/src/components/sessions/message-queue/message-queue-row.tsx`、
  `packages/components/src/components/sessions/message-queue/queued-message-details.tsx`、
  `packages/components/src/components/sessions/message-queue/queued-message-edit.ts`、
  `packages/components/src/stories/MessageAuthorIdentity.stories.tsx`、
  `packages/components/tests/user-message-sender-identity.test.tsx`、
  `packages/components/tests/message-queue-row-editing.test.tsx` 与
  `locales/*.json`。
- 查阅的上游源码：Ryugi `7a3ee3c`（1.108.2：`hook/src/{hosts,cmd,subs,watch,codex}.rs`、
  `.pi/extensions/ryugi.ts`、`.dsh/index.mjs`、`docs/install.md`）与 Pi 适配层
  `66cc30a`（`src/connection.ts`）。
