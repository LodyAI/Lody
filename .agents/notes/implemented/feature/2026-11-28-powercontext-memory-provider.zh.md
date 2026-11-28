# PowerContext：连接 Agent 的记忆 Provider

Status: implemented
Translation: current

[English](2026-11-28-powercontext-memory-provider.md)

## 摘要

PowerContext 把记忆保存在用户自己的 Server 上，Agent 通过 `powercontext setup` 写入其全局配置的
集成访问这份记忆。Lody 把它作为继 [EverMe](2026-11-03-everme-memory-provider.zh.md) 之后的第二个
“连接 Agent”的 Provider 接入：每一步都交给 `powercontext` CLI，设置请求只接受来自这台机器自身的，
ACP 启动时也不注入任何内容。在 Lody 下自动召回和采集只在部分 Agent 上得到确认，所以面板只对
Claude Code 和 OpenCode 标注 `hook`。PowerContext 目前还没有稳定的“已设置”字段，连接状态
因此从 doctor 的检查项名称中读取。

## 决策

- **每一步都由 CLI 完成。** 探测执行 `powercontext doctor <hosts...> --json`，连接执行
  `powercontext setup <host> --json`，断开执行 `powercontext setup <host> --remove --json`，
  每次调用只处理一个宿主。Lody 不增加记忆流水线，也不注入 ACP 环境变量。
- **集成级别以在 Lody 下的实际运行为准，而不是 setup 安装了什么。**

  | Lody Agent | 宿主 | 级别 | 原因 |
  | --- | --- | --- | --- |
  | `claude`、`claude-p` | `claude-code` | hook | SDK Agent 和 PTY Agent 下都完成了召回和采集。 |
  | `opencode` | `opencode` | hook | 在 Lody 下完成了召回和采集。 |
  | `codex` | `codex` | mcp | 用户在 Codex 的 TUI 中信任 hooks 后它们才运行，Lody 没有信任步骤。 |
  | `kimi`、`kimi-code` | `kimi-code` | mcp | hooks 只用 Agent 环境中的 `POWERCONTEXT_KIMI_TOKEN` 认证。 |
  | `pi` | `pi` | mcp | Lody 的 Pi 只加载在其 Provider 中选中的扩展；未选中时 Server 收不到请求。 |

  DeepSeek Harness 没有对应的行：`setup dsh` 面向 DSH 的 `web` 和 `desktop` profile，而 Lody
  用自己的 `DSH_HOME` 和 `lody-acp` profile 运行 DSH。
- **Kimi 解析工作区的 Scope。** 没有 `--scope-id` 或 `--workspace-scope` 时 Kimi 的 setup
  拒绝运行，而 Lody 没有可以指定的 Scope，因此传入 `--workspace-scope`：先用工作区绑定，
  再用 Server 的默认 Scope。
- **状态来自检查项名称和状态。** doctor 的输出结构是 `hosts.<host>.checks.<name>.status`
  （`ok`、`degraded`、`failed`、`skipped`），说明文字是自由文本。注册检查（`plugin`，Pi 为
  `package`）为 `ok` 或 `degraded` 时视为已连接；宿主自身命令的检查（`claude_code`、`codex`、
  `kimi_code`、`opencode`、`pi`）通过时视为可连接。任一宿主的 `server_liveness`（Kimi 为
  `server`）通过时 Provider 为就绪，全部不通过时为 `not_running`，命令不存在时为
  `not_installed`。setup 已注册 Agent 但以 1 退出时（例如 Kimi 的 Scope 检查无法认证），
  仍显示为已连接。
- **较旧的 PowerContext 会提示更新。** 在 `setup --remove` 出现之前，Typer 以退出码 2 和
  `No such option: --remove` 拒绝这个选项；这个结果显示为 `provider_outdated` 提示，而不是普通的
  断开失败。旧版 doctor 返回同样的结构，所以探测不需要检查版本。
- **首次连接说明它会做什么。** 提示词采集默认开启；连接写在每个 Agent 的全局配置中，所以在 Lody
  之外同样生效；在共享会话中，已连接的 Agent 会把所有参与者的提示词采集到这台机器所有者的
  PowerContext 中。

像 Nowledge Mem 那样由 Role 绑定身份的方案被否决：在 ACP 启动时注入 Scope 会覆盖 PowerContext
的工作区绑定，而 Lody 的记忆关联跟随 Role 和机器，而不是项目。读取 doctor 说明文字的方案被否决，
因为它不是契约。因为 setup 安装了 hooks 就把所有 Agent 标为 `hook` 的方案也被否决：在 Lody 之外
完成额外步骤之前，Codex、Kimi 和 Pi 的 hooks 在 Lody 下不起作用。

## 影响

连接和 EverMe 一样是全局的；Lody 每个会话的 worktree 没有绑定，所以 Lody 会话进入 PowerContext
的默认 Scope。对于上表中的 `mcp` Agent，“已连接”本身并不代表在 Lody 下能召回和采集。Lody 的
标题生成 Agent 在临时目录中运行同一种 Agent，所以已连接的 Agent 也会采集 Lody 自己的标题提示词。
移除会删除已保存的凭据，所以再次连接需要认证的 Server 时，Lody 的环境中要有 `POWERCONTEXT_CLIENT_API_TOKEN`；Lody 从不索取令牌。

doctor 会运行每个宿主自己的命令。OpenCode 的 `plugin` 检查会启动 `opencode serve`，并最多等待
15 秒让插件激活，所以在 OpenCode 已安装但插件未激活时，一次五个宿主的读取约需 20 秒；设置 → 记忆
页面可见时，面板每 30 秒重复一次。doctor 的执行预算为 60 秒，setup 为十分钟。由于这个检查是实时的
激活探测，无法安装插件依赖的 OpenCode 会显示为未连接。PowerContext 需要在 doctor JSON 中提供
按 Agent 的“已设置”信号，Lody 才能不再依赖检查项名称。任务是 Provider 闭包中的 Promise，
和 EverMe 一样在进程重启后丢失。

## 验证

`apps/cli/src/lib/memory-providers.test.ts` 覆盖按检查项名称读取状态、区分 CLI 缺失与 Server
不可达、每次一个宿主地连接并为 Kimi 传入参数、setup 以 1 退出但已注册的 Agent、旧版断开提示，以及
中转请求被拒绝。`packages/components/tests/memory-setting.test.tsx` 覆盖 PowerContext 的文案和
首次连接提示。这些测试使用模拟的执行器。

这些命令在 oceanbase/powercontext#2889（c67226e93）的 PowerContext 上实际运行过，宿主为 Claude
Code 2.1.277、Codex 0.167.2、Kimi Code 0.6.0、OpenCode 1.19.5 以及 Pi 0.82.1 和 1.6.1，使用临时
home、回环地址上强制认证的 Server，并且没有网络。setup、doctor 和移除给出了上述检查项名称；
PowerContext 1.4.1 以退出码 2 拒绝 `--remove`。由于没有网络，OpenCode 无法安装插件依赖，Codex
无法构建插件运行时，两者在该环境中都没有达到通过状态。`hook` 级别来自一次 Lody 0.117.0 的运行；
在 Lody 应用中完整运行这个 Provider 仍未验证。
