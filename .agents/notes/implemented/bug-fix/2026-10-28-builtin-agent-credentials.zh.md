# 内置 Agent 凭据检测

Status: implemented
Translation: current

[English](2026-10-28-builtin-agent-credentials.md)

## 摘要

此前即使本地没有凭据也会自动注册 Kimi 和 Grok。默认注册现在只检查各 Agent 在本机留下的文件是否存在，不读取密钥。显式 CLI 选择和用户删除后的行为不变。文件存在不代表凭据有效。

Kimi 使用 `KIMI_CODE_HOME/credentials/kimi-code.json`，Grok 使用 `GROK_HOME/auth.json`，未设置时使用各自默认目录。其他 Agent 的判断依据各不相同：

- Devin：`$XDG_DATA_HOME/devin`（默认 `~/.local/share/devin`）下的 `credentials.toml`，Windows 上是 `%APPDATA%\devin`。只有目录不算，因为运行任何 Devin 命令都会创建它。
- Antigravity：`~/.gemini/antigravity-cli` 目录。登录信息存在系统钥匙串里，读取可能弹窗打扰用户。目录存在只说明 CLI 运行过，不代表已登录。单独的 `~/.gemini` 可能属于 Gemini CLI。
- Pi：`$PI_CODING_AGENT_DIR` 目录（默认 `~/.pi/agent`）。Pi 也能用环境变量里的 API key 运行，要求 `auth.json` 会漏掉这些用户。

Node 和 Rust 后台使用同样的规则。检测在后台启动时执行；之后登录需要重启才能自动注册。仍可手动创建 Provider。
