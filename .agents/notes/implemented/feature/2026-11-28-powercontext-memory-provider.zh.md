# PowerContext：连接 Agent 的记忆 Provider

Status: implemented
Translation: current

[English](2026-11-28-powercontext-memory-provider.md)

## 摘要

PowerContext 把记忆保存在用户自己的 Server 上，Agent 通过 `powercontext setup` 写入其全局配置的
集成访问这份记忆。Lody 把它作为继 [EverMe](2026-11-03-everme-memory-provider.zh.md) 之后的第二个
“连接 Agent”的 Provider 接入：每一步都交给 `powercontext` CLI，设置请求只接受来自这台机器自身的，
ACP 启动时也不注入任何内容。PowerContext 目前还没有稳定的“已设置”字段，连接状态因此从 doctor
的检查项名称中读取。

## 决策

- **每一步都由 CLI 完成。** 探测用一次 `powercontext doctor <hosts...> --json` 读取全部五个宿主；
  连接执行 `powercontext setup <host> --json`，断开执行 `powercontext setup <host> --remove --json`，
  每次调用只处理一个宿主。所有命令都在 Lody 数据目录下的一个空目录中运行，因为 setup 会从工作目录
  读取 `.env`，Kimi 的 doctor 也从工作目录解析工作区。Lody 不增加记忆流水线，也不注入 ACP 环境变量。
- **集成级别以在 Lody 下的实际运行为准，而不是 setup 安装了什么。**
  `hook` 表示在 Lody 下的每一轮，都由 PowerContext 的 hook 准备上下文并采集提示词。

  | Lody Agent           | 宿主          | 级别 | 原因                                                                                         |
  | -------------------- | ------------- | ---- | -------------------------------------------------------------------------------------------- |
  | `claude`、`claude-p` | `claude-code` | hook | SDK Agent 和 PTY Agent 下都完成了召回和采集。                                                |
  | `opencode`           | `opencode`    | hook | 在 Lody 下完成了召回和采集。                                                                 |
  | `kimi`、`kimi-code`  | `kimi-code`   | hook | hooks 和 MCP 条目都用 `POWERCONTEXT_KIMI_TOKEN` 认证；Lody 会把登录 shell 的环境传给 Agent。 |
  | `pi`                 | `pi`          | hook | 包中的扩展注册原生 `pc_*` 工具；在 Lody 的 Pi 设置中选中后，召回和采集都完成了。             |
  | `codex`              | `codex`       | mcp  | 用户在 Codex 的 TUI 中信任 hooks 后它们才运行，Lody 没有信任步骤。                           |

  已连接的 Pi 行带有 `select_extension` 提醒：Lody 的 Pi 只加载在该 Agent 设置中选中的扩展。
  连接不替用户选中：Lody 的 Pi 设置要求逐个勾选扩展，并提示选中的扩展以用户权限运行；
  一台机器也可能有多个 Pi provider，各自有自己的选择。断开则会改动这项选择。Lody 用 `-e`
  把每个选中的路径传给 Pi，路径不存在时 Pi 拒绝启动。所以只要 `setup pi --remove` 删掉了扩展，
  即使这次移除随后失败，
  守护进程在发起请求的工作区里，从这台机器的每个 Pi provider 中取消选中那些移除前存在、
  移除后消失的路径；其他选择保持不变。
  在终端里执行的移除、其他工作区里的 Pi provider，
  或者没能更新 Lody 设置的断开，选择都保持原样。
  DeepSeek Harness 没有对应的行：`setup dsh` 面向 DSH 的 `web`
  和 `desktop` profile，而 Lody 用自己的 `DSH_HOME` 和 `lody-acp` profile 运行 DSH。
  OpenCode 的行只覆盖 OpenCode 1.x。PowerContext 要求 1.x 系列中 1.18.21 或更新的 OpenCode，
  它的 setup 和 doctor 都检查 PATH 上的 `opencode`，Lody 的 `opencode` Agent 运行的也是它，
  尽管 Lody 的注册表列出的是 OpenCode 2.4.1。PATH 上是 OpenCode 2.x 时，
  doctor 把 `opencode` 检查报告为失败，所以这一行显示为本机不可用，“连接”按钮保持禁用。
  与 EverMe 不同，这个 provider 不映射旧的 `opencode-v2` Agent（它运行 Lody 下载的 OpenCode 2.4.1），
  所以面板把这个 Agent 显示为无法通过 PowerContext 使用。

- **Kimi 保留已保存的 Scope。** 没有已保存的选择时，缺少 `--scope-id` 或 `--workspace-scope`
  的 Kimi setup 会拒绝运行，而传入参数会替换已保存的选择。没有有效的已保存选择时，doctor 把 Kimi 的
  `configuration` 检查报告为失败；保存选择之后，doctor 不再报告这一项。因此 Lody 只在这项检查失败时
  传入 `--workspace-scope`。
- **状态来自检查项名称和状态。** doctor 的输出结构是 `hosts.<host>.status` 加上
  `hosts.<host>.checks.<name>.status`（`ok`、`degraded`、`failed`、`skipped`），说明文字是自由文本。
  注册检查（`plugin`，Pi 为 `package`）为 `ok` 或 `degraded` 时视为已连接；宿主自身命令的检查通过时
  视为可连接。任一宿主的 `server_liveness`（Kimi 为 `server`）通过时 Provider 为就绪，全部不通过时为
  `not_running`，命令不存在时为 `not_installed`。已连接宿主自身的状态为 `failed` 时带有
  `check_failed`：setup 不只在无法安装时以 1 退出，已安装但有检查失败时也是如此，
  例如 Kimi 的 Scope 检查无法认证。在实际运行中，健康的已连接宿主报告的是 `ok`。
- **每行只显示一个提示**，越具体越优先：任务自身的结果（`connect_failed`、`disconnect_failed`、
  `provider_outdated`，行达到所请求的状态后不再显示），然后是 `absent_on_machine`，然后是
  `check_failed`，最后是 Pi 的提醒。提醒以面板的普通样式显示，其他提示以警告样式显示。`not_running`
  的状态说明提到的是 Server 及其 URL，而不是这台机器，因为 PowerContext 的 Server 可能在远端。
- **较旧的 PowerContext 会提示更新。** 在 `setup --remove` 出现之前，Typer 以退出码 2 和
  `No such option: --remove` 拒绝这个选项；这个结果显示为 `provider_outdated` 提示。其他用法错误
  同样以 2 退出，并且可能提到 `--remove`，例如 `--env-file cannot be combined with --remove`，
  所以只认 Typer 的未知选项消息。旧版 doctor
  返回同样的结构，所以连接不需要检查版本。
- **每次连接和断开前都会先确认**（`confirmsEveryChange` 能力；EverMe 仍只在首次连接前确认）。
  在终端中设置过的 Agent 已经显示为已连接，所以“只在首次连接时提示”会让大多数 PowerContext 用户
  看不到提示。连接提示说明：提示词采集默认开启；连接写在每个 Agent 的全局配置中，所以在 Lody 之外
  同样生效；在共享会话中，已连接的 Agent 会把所有参与者的提示词采集到这台机器所有者的 PowerContext
  中。断开提示说明：它会在 Lody 之外也移除该 Agent 的 PowerContext，包括在终端中建立的连接，并删除
  保存的凭据；再次连接需要令牌的 Server 时，登录 shell 中要有这个令牌，因为 Lody 从不索取令牌。

像 Nowledge Mem 那样由 Role 绑定身份的方案被否决：在 ACP 启动时注入 Scope 会覆盖 PowerContext
的工作区绑定，而 Lody 的记忆关联跟随 Role 和机器，而不是项目。读取 doctor 说明文字的方案被否决，
因为它不是契约。Codex 仍为 `mcp`，因为在 Lody 之外信任之前，它的 hooks 在 Lody 下不起作用。

## 影响

连接和 EverMe 一样是全局的；Lody 每个会话的 worktree 没有绑定，所以 Lody 会话进入 PowerContext
的默认 Scope。对 Codex 来说，连接位于 PowerContext 的 setup 和 doctor
在 Lody 环境中看到的 Codex home：`CODEX_HOME`，未设置时是 `~/.codex`。
使用 Codex 账号配置的会话以该配置私有的 `CODEX_HOME` 运行，
所以它不会加载 PowerContext，而 Codex 行仍显示为已连接，这一点和 EverMe 的连接相同；
未设置 `CODEX_HOME` 时，Lody 内置 Codex 的标题 Agent 也以其工作目录下的 home 运行。
每个 Agent 都在进程启动时读取 hooks、插件、扩展和 MCP 配置，
所以正在运行的会话要等 Agent 进程重启后才会用上新的连接。
这是由 Agent 加载配置的方式推出的，没有在 Lody 下实际测试。
Lody 的标题生成 Agent 在临时目录中运行同一种 Agent。
在开发构建运行中，Claude Code 的标题生成没有产生 Source；
Pi 的标题 Agent 是单独的 Pi 进程，会加载已选中的扩展，并把它的标题提示词采集为 Source。
Lody 会在每条用户提示词后附加它的 MCP 工具说明，
所以已连接 Agent 的提示词 hook 会把这段说明随每条提示词一起采集，并作为召回查询的一部分发送。

doctor 会运行每个宿主自己的命令。到 PowerContext 1.6.1 为止，OpenCode 的检查都会先启动
`opencode serve`，只要 PowerContext 在 OpenCode 中没有生效，就最多等待 15 秒来查找插件；
1.6.2 在插件配置好之前跳过这段等待。在 oceanbase/powercontext#2889（c67226e93）上，
在联网的临时 home 中，`doctor opencode` 在 setup 之前耗时 17.6 秒，
setup 激活插件之后为 3.1–4.9 秒；OpenCode 已连接时，一次五个宿主的 doctor 耗时 4.2 秒；
离线时插件依赖无法安装，一次五个宿主的 doctor 耗时约 19 秒。离线使用 1.6.2 时，
`doctor opencode` 耗时 2.5 秒，一次五个宿主的 doctor 耗时 2.8 秒。其他宿主各 1.6–2.8 秒。面板每 30 秒以及每次获得焦点时都会询问，所以
Provider 在就绪时缓存结果五分钟，其他状态缓存一分钟；重叠的询问共用一次正在进行的读取，任务只重新
读取它涉及的宿主。CLI 缺失的结果从不缓存：这个回答是即时的，而安装之后通常会切回窗口。任务的
重新读取失败或找不到 CLI 时会丢弃缓存，所以下一次读取会重新运行 doctor，而不是显示 setup 之前的行。
刷新按钮发送带 `fresh: true` 的 `list`（记忆 Provider 协议 v4），跳过缓存，
但仍共用一次正在进行的读取；对于较旧的守护进程，RPC facade 会去掉这个字段，因为它的 schema 会拒绝。
任务开始前的检查使用缓存的就绪状态；之后才停止的 Server 会让 setup 明确失败。
在终端中做的修改要在刷新或缓存过期后才显示。
doctor 的执行预算为 60 秒，setup 为十分钟。PowerContext 需要在 doctor JSON 中提供按 Agent 的
“已设置”信号，Lody 才能不再依赖检查项名称。任务是 Provider 闭包中的 Promise，和 EverMe 一样在
进程重启后丢失。

OpenCode 可能处于已配置但未生效的状态：setup 写入了插件条目，但 OpenCode 无法加载插件，
例如缺少它的 `@opencode-ai/plugin` 依赖。此时 doctor 报告 `plugin` 为 `failed`，所以 Lody 把这个
Agent 显示为未连接，只提供“连接”，它会再次运行 setup；Lody 无法断开它。在终端中运行
`powercontext setup opencode --remove` 可以移除这个条目。

## 验证

`apps/cli/src/lib/memory-providers.test.ts` 覆盖按检查项名称读取状态、区分 CLI 缺失与 Server
不可达、每次一个宿主地连接、只在没有已保存选择时传入 Kimi 参数、任务后和普通读取时的
`check_failed`、Pi 提醒、共用和过期的 doctor 读取、按请求的新读取、不缓存的 CLI 缺失、重新读取失败
或找不到 CLI 的任务、与其他用法错误区分的旧版断开提示、
只取消选中移除所删除的 Pi 扩展（移除随后失败时也一样），
以及中转请求被拒绝。`apps/cli/tests/agent-config-machine-flock.test.ts` 覆盖从每个 Pi provider
中去掉一个路径，同时各自保留其他选择。
`packages/components/tests/memory-setting.test.tsx` 覆盖 PowerContext 的文案、PowerContext 每次点击都
显示而 EverMe 不显示的连接和断开确认，以及提醒的普通样式；`use-memory-provider.test.tsx` 覆盖只在
点击刷新后才请求新读取，`workspace-machine-rpc-facade.test.ts` 覆盖为 v3 守护进程去掉 `fresh`。
这些测试使用模拟的执行器。

这些命令在 oceanbase/powercontext#2889（c67226e93）的 PowerContext 上实际运行过，宿主为 Claude
Code 2.1.277、Codex 0.167.2、Kimi Code 0.6.0、OpenCode 1.19.5 以及 Pi 0.82.1 和 1.6.1，使用临时
home 和回环地址上强制认证的 Server。setup、doctor 和移除给出了上述检查项名称；PowerContext 1.4.1
以退出码 2 拒绝 `--remove`。离线时，OpenCode 无法安装插件依赖，Codex 无法构建插件运行时。
针对第一个带有 `setup --remove` 的发布版本 `powercontext-v1.6.2`（e1dc57bde），
用 OpenCode 1.19.6 和 Pi 1.6.1 离线重跑，检查项名称相同。setup 之后，
Claude Code、Codex 和 Pi 的所有检查都是 `ok`，Kimi Code 没有令牌时只有 `scope` 失败，
OpenCode 因为 `opencode serve` 离线时无法启动而 `plugin` 失败。每次移除都成功，再次移除报告 `not_set_up`。联网时，
OpenCode 的 setup 用 50.9 秒以退出码 0 完成，之后 doctor 对 `opencode`、`plugin_memory_protocol`、
`plugin`、`skill`、`service_support`、`service_registration`、`server_liveness`、`server_readiness`
和 `server_memory_protocol` 都报告 `ok`。随后移除插件依赖，doctor 报告 `plugin` 为 `failed`，
`setup opencode --remove` 移除了条目。联网时，Codex 的 setup 用 3.0 秒以退出码 0 完成，之后 doctor
对 `codex`、`mcp_full_profile`、`plugin`、`plugin_runtime`、`mcp_configuration`、`authorization`、
`mcp_tools`、`service_support`、`service_registration`、`server_liveness`、`server_readiness`
和 `server_memory_protocol` 都报告 `ok`，耗时 2.1–2.6 秒。

Lody 开发构建（`dev:local`）使用临时 home 和同一个 Server 运行了这个 Provider。设置 → 记忆把
Claude Code 和 Kimi Code 列为 `hook` 行。每次点击“连接”都先确认，包括 Claude Code 已连接时连接
Kimi。Claude Code 连接成功；Kimi Code 因为没有设置令牌，连接后带有 `check_failed` 提示。
Claude Code 的断开先确认，然后移除了连接。在终端中移除之后，定时读取仍显示缓存的行，点击刷新后
20.9 秒显示出变化。Codex 和 Pi 没有在其中添加：Lody 的 Codex 账号配置需要它管理的 Codex 运行时。
`hook` 级别来自 Lody 0.117.0 的运行。
