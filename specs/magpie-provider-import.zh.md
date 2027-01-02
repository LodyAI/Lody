# 本地 Magpie Provider 导入

Status: draft
Translation: current

[English](magpie-provider-import.md)

在桌面打开 Magpie 导入链接时，无论当前页面是什么，都展示全局确认对话框。
用户通过 checkbox 选择 Claude、Codex、Pi、DSH、Kimi Code、Grok、Bub 与 Lody Agent（`sorbet`），可用目标默认全选。确认后仅在
当前桌面的本地执行机器创建 `Claude-magpie`、`Codex-magpie`、`Pi-magpie`、
`DSH-magpie`、`Kimi Code-magpie`、`Grok-magpie`、`Bub-magpie` 内置 Provider（并为 `Lody Agent` 复用或创建内置实例并在 Sorbet 中注册回环 `Magpie` 自定义网关）；当前选中的远程机器不参与。保留已有 Provider、Role、
账号绑定和原生配置。

## 公开链接

`lody://provider/import?v=1&data=<base64url UTF-8 JSON>` 携带以下有界数据：

```json
{
  "kind": "custom",
  "id": "magpie",
  "name": "Magpie",
  "auth": { "method": "apiKey", "apiKey": "magpie-lody" },
  "endpoints": [
    {
      "protocol": "anthropic-messages",
      "baseUrl": "http://127.0.0.1:3425",
      "targets": ["claude-code"],
      "modelsUrl": "http://127.0.0.1:3425/v1/models"
    },
    {
      "protocol": "openai-responses",
      "baseUrl": "http://127.0.0.1:3425/v1",
      "targets": ["codex"],
      "modelsUrl": "http://127.0.0.1:3425/v1/models"
    },
    {
      "protocol": "openai-chat",
      "baseUrl": "http://127.0.0.1:3425/v1",
      "targets": ["pi", "dsh", "kimi-code", "grok", "bub", "sorbet"],
      "modelsUrl": "http://127.0.0.1:3425/v1/models"
    }
  ]
}
```

允许只提供部分端点或目标。这是本地 Magpie 专用协议，不是任意 Provider 或密钥
导入。只允许 HTTP 回环主机 `127.0.0.1`、`localhost`、`[::1]`，所有端点同源且
API 路径固定。`magpie-lody` 是公开的用量归属标识，不是上游密钥。拒绝供应商密钥、
命令、任意环境变量、未知版本、重复参数或目标、错误数据和超过 8 KiB 的链接。
链接不能指定机器、工作区、模型、权限模式或可执行文件。

公共链接留在操作系统选中的 Lody 安装中，OSS 同样如此。打开链接只暂存在内存中，
不会写入设置或请求网关。错误链接显示脱敏提示；新有效请求替换待处理请求。冷启动
时等待工作区和本地机器就绪。不支持或关闭本地 Agent 时禁止导入，没有远程或云端
回退。本地 daemon 必须声明 `magpieImport` v1 和 `providerSetup`；Pi 还要求
`builtinPi`。部分成功的写入在失败后保留，重试跳过已绑定同一网关和运行时的
Provider，不覆盖已有配置。

## 无桌面 CLI 导入

显式执行 `lody agent-config import-magpie` 即授权在运行命令的服务器上导入相同的
固定 Provider 映射，无需桌面确认。命令不选择远程机器，也不接受环境变量中的远程
机器默认值。`--gateway` 接受回环地址，`--link` 复用现有有界公开数据格式；可选的
目标子集只能缩小链接提供的集合。写入前检查所有选中运行时所需的能力。已有
Provider 和准备任务复用原 ID；重新执行命令可以显式重试失败任务。本地持久化与
发布结果分别报告，进入准备队列不代表模型请求成功。桌面链接仍需原有确认流程。

## 运行时职责

渲染器只生成已知环境变量映射，经本机[自己的 Agent 存储](machine-owned-agent-config.zh.md)持久化。托管运行时
沿用后台准备队列；Bub 使用现有队列探测用户已安装的 `bub acp`（需 ACP 插件），不自动安装 Bub。DSH 沿用非托管创建路径。导入成功表示配置持久化，不表示模型
请求已成功。Providers 展示托管准备进度和错误。工作区、机器或请求变化时停止
剩余写入，不撤销已经持久化的配置。

`AgentConfigMeta.magpieGatewayUrl` 是经过校验的 Provider 元数据，独立于 `env`，
在存储、编辑、恢复与分叉时保留。它选择 daemon 拥有的准备流程。每次启动检查 `/api/hello`，
在超时、大小限制和禁止重定向的条件下读取 `/v1/models`。网关不可用、目录无效或
为空时明确失败。网关地址参与能力缓存身份；正常刷新启动新的实时探测。Magpie
目录变化不会热更新已运行的 Agent。

- Claude 接收 Anthropic 端点、标识 token 和 `CLAUDE_MODEL_CONFIG` 模型目录。
- Codex 在 Lody 自有、按网关隔离的 Codex home 中使用 Responses Provider，其
  `model_catalog_url` 指向 Magpie 提供的 Codex 形状目录
  （`<gateway>/v1/codex/models`），能力投影由 Magpie 完成，不在本地重复生成，
  也不复用 ChatGPT 账号绑定。
  启动时，独立配置目录会链接原生 Codex 已安装的 `magpie-skills` 和
  `magpie-setup`，已有的同名入口优先。绑定此 Provider 的技能选择器在执行机器上解析这两个入口。
- Pi 在 Lody 自有隔离配置中使用生成的 `models.json` 和 OpenAI Chat Completions，
  不导入原生全局配置中的扩展和设置。
- Kimi Code 在隔离 `KIMI_CODE_HOME/config.toml` 中生成 Provider 和模型目录。
- Grok 在隔离 `GROK_HOME/config.toml` 中生成模型目录，选择器和辅助模型均限定为 Magpie 模型。
- Bub 使用 `BUB_MODEL`、`BUB_API_BASE`、`BUB_API_KEY`；默认选择目录首个模型，
  不启用自动备用模型。Bub 的模型菜单由其 ACP 插件决定，本次不将完整目录伪装成 fallback 列表。
- DSH 接收 `DEEPSEEK_BASE_URL`、`DEEPSEEK_API_KEY`，由 adapter 发现模型。
- Lody Agent（`sorbet`）复用或创建本机 `builtin/sorbet` 实例（不附加启动环境变量覆盖），并在 Sorbet 自定义 Provider 注册表中创建或刷新回环 `Magpie` 网关（`<gateway>/v1`，`magpie-lody`）。

供应商密钥由 Magpie 保管。新运行时默认使用目录首个模型；明确的会话选择通过
正常 ACP 启动契约生效。

## 接入边界与证据

Magpie 必须运行在同一机器。Magpie 的 Agents 列表中新增 Lody 行需要单独提交上游
适配器；本仓库实现接收协议，不修改 Magpie。本次不引入状态 API 或直接编辑数据库
的契约。

- [导入解析与映射](../packages/shared/src/magpie-import.ts)
- [运行时准备](../apps/cli/src/agent/magpie-runtime.ts)
- [决策与验证](../.agents/notes/implemented/feature/2026-10-09-magpie-provider-import.zh.md)
