# 远程文件预览敏感路径黑名单策略

Status: implemented
Translation: current

[English](2026-11-29-remote-file-preview-sensitive-path-denylist.md)

## 摘要

此前远程 `file/preview` 严格限制在当前会话工作区根目录内，导致 Agent 在 `/tmp` 生成的临时产物、`~/` 下的文档以及跨 worktree 或计划目录的文件在远程端均无法预览。现在远程文件预览、Markdown 链接解析与付费分块下载改为允许以只读外部文件（`external: true`、`readonly: true`）读取会话工作区外的普通文件，同时通过黑名单拦截全局加密密钥、云厂商与包仓库凭据、系统认证数据库、浏览器配置目录、AI CLI 认证文件及 Lody 内部凭据状态路径。已获会话授权的远程查看者可读取该机器上非敏感的工作区外文件，而写入（`code-collab/save-text`）与项目目录列举（`file/list-dir`）仍严格限制在会话根目录内。

## 决策

[`packages/shared/src/node/file-preview-path-policy.ts`](../../../../packages/shared/src/node/file-preview-path-policy.ts) 中的 `resolveFilePreviewPath` 在远程请求上继续要求已解析的会话工作区根目录，以保留会话与机器归属校验并避免在缺少工作区时猜测相对路径基准。工作区解析完成后，远程请求不再要求目标落在工作区根目录内，而是执行预编译的敏感路径黑名单检查：

- **加密密钥与密码管理工具：** `~/.ssh`、`~/.gnupg`、`~/.password-store`、`~/.age`、`sops/age`、`~/.vault-token`、1Password（`~/.op`、`~/.config/op` 及桌面端容器）、Bitwarden CLI、macOS Keychains、Linux keyrings/KWallet、Windows DPAPI（`Microsoft/Protect`）、`Microsoft/Credentials`、`Microsoft/Crypto` 与 `Microsoft/Vault`。
- **云平台、容器与数据库凭据：** `~/.aws`、`~/.azure`、`gcloud`、`~/.aliyun`、`~/.tccli`、`~/.oci`、`~/.kube`、`~/.talos`、`~/.minikube`、Docker 认证与 TLS 私钥（`~/.docker/config.json`、`*.pem`、`key.json`、`contexts`）、Podman `auth.json`、Fly/Cloudflare/Wrangler/DigitalOcean/Hetzner/Terraform/Pulumi/Rclone/S3 凭据、`.pgpass`、`.my.cnf`、`.mylogin.cnf`、MongoDB 配置与数据库/Shell 历史文件，以及常用环境变量覆盖路径（`AWS_SHARED_CREDENTIALS_FILE`、`AWS_CONFIG_FILE`、`GOOGLE_APPLICATION_CREDENTIALS`、`KUBECONFIG`、`DOCKER_CONFIG`、`GNUPGHOME`、`SOPS_AGE_KEY_FILE`、`GH_CONFIG_DIR`）。
- **代码托管、网络与包管理器令牌：** `~/.netrc`、`~/_netrc`、`~/.git-credentials`、`gh` 与 `glab-cli` 配置、`~/.npmrc`、`~/.yarnrc*`、`pnpm/rc`、`~/.pypirc`、`pip.conf`/`pip.ini`、`~/.cargo/credentials*`、`~/.gem/credentials`、`composer/auth.json`、`~/.m2/settings*.xml`、`~/.gradle/gradle.properties`、`NuGet.Config`、`hex.config`、`pub-credentials.json` 以及主目录顶层的 `~/.env` 与 `~/.env.local`。
- **AI 编程代理、浏览器数据、系统安全文件与 Lody 内部状态：** 各 AI 工具的认证文件（`~/.claude/.credentials.json`、`~/.claude.json`、`~/.codex/auth.json`、`~/.gemini/oauth_creds.json`、`~/.kimi*/credentials`、`~/.grok/{auth.json,config.toml}`、`~/.pi/agent/{auth.json,models.json}` 及 `PI_CODING_AGENT_DIR`、Copilot/OpenCode/Cursor 认证存储）、Chrome/Chromium/Brave/Edge/Arc/Firefox/Safari 用户数据目录、`/etc/ssh`、`/etc/shadow*`、`/etc/sudoers*`、`/etc/ssl/private`、`/etc/kubernetes/*.conf`、`/run/secrets`、`/var/run/secrets`、macOS `dslocal` 用户记录、Linux `/proc`（防止读取 `/proc/self/environ` 泄漏守护进程环境变量）、Windows `System32/config` 与 `ProgramData/ssh`、Lody 桌面端 `userData`，以及 `.lody` / `.lody-oss` / `LODY_DATA_DIR` 中除 `chats/`、`repos/`、`session-files/` 与非机密会话工作区子目录外的全部路径（其中 `credentials.json`、`broker*.json*`、`run/`、`sorbet/`、`codex-profiles/`、`magpie/`、`deepseek-harness/`、`share-delivery-keys/`、`e2ee/` 与 `loro-repo/` 无条件拦截）。

黑名单按路径分段做大小写折叠匹配（黑名单折叠只会收紧访问，在区分和不区分大小写的文件系统上均安全），对以符号链接形式存在的敏感目录或凭据文件同步解析并保护其底层真实存储路径，并同时检查符号链接解析后的真实路径与命中的词法候选路径。目标不存在时，只要任一候选写法或其最深已存在父目录的真实路径落入敏感路径，立即返回 `path_not_allowed` 而非 `file_not_found` 或 I/O 错误，从而防止通过错误码差异探测机密文件是否存在。

[`SessionFileErrorState`](../../../../packages/components/src/components/sessions/session-file-error-state.tsx) 在通用 `permission-denied` 映射前优先识别 `"File path is restricted"` 并展示专门的 `restricted-path` 提示卡片，同时保留对旧版守护进程及仅工作区接口 `"outside the workspace"` 文案的兼容识别。

## 被拒绝的替代方案

- **仅恢复固定额外根目录（`os.tmpdir()` 与 `chats/`）：** 只能解决 `/tmp` 临时文件，仍无法预览 `~/Documents`、其他仓库/worktree、`~/.claude/plans` 及 `~/.cargo/registry` 下的依赖源码。
- **整目录封禁工具主目录（`~/.claude`、`~/.cargo`、`~/.m2`、`~/.gradle`）：** 虽然能阻止读取凭据，但会连带阻断预览 `~/.claude/plans/*.md` 计划文件及 `~/.cargo/registry/src/...` 中的依赖库源码；精确封禁其中的凭据文件可同时兼顾安全性与开发体验。
- **按文件名全局封禁 `.env`：** 工作区内的文件本来即可预览，开发者经常需要查看项目内的 `.env` 配置；仅主目录顶层的 `~/.env` 与 `~/.env.local` 属于全局密钥存储。

## 影响与权衡

已获会话访问权限的远程客户端可在既有大小上限（文本 10 MiB、二进制 5 MiB，付费分块下载 100 MiB）内以只读外部文件形式预览该机器上的非敏感普通文件。多人共享机器场景继续依赖工作区与机器级权限控制，而不将远程文件预览视为目录级沙箱；存放在非标准自定义路径且未通过标准环境变量声明的凭据无法被静态黑名单自动识别。本机 Electron 本地 IPC（`allowArbitraryPaths: true`）与 Code Collab 的写入和索引边界保持不变。

## 验证

- [`apps/cli/src/lib/file-preview/file-preview-path-policy.test.ts`](../../../../apps/cli/src/lib/file-preview/file-preview-path-policy.test.ts) 覆盖外部临时目录、主目录文档、计划文件与依赖缓存读取，跨类别敏感路径拦截（存在、缺失、大小写变形、环境变量覆盖及工作区内符号链接跳转），Lody 数据目录豁免与核心凭据无条件拦截，以及文件系统错误分类优先级。
- [`apps/cli/src/lib/file-preview/file-preview-service.test.ts`](../../../../apps/cli/src/lib/file-preview/file-preview-service.test.ts) 验证远程 `previewFile`、`resolveMarkdownLink` 与 `downloadFileChunk` 在 `/tmp`、`~/`、`..`、符号链接及前导空格存在性探测场景下的行为。
- [`packages/shared/tests/file-link-resolution.test.ts`](../../../../packages/shared/tests/file-link-resolution.test.ts) 与 [`packages/components/tests/session-file-content-view.test.tsx`](../../../../packages/components/tests/session-file-content-view.test.tsx) 覆盖外部 Markdown 链接解析与前端 `restricted-path` 错误提示卡片。
- Windows 注册表配置目录与 Linux `/proc/self/environ` 规则通过路径策略单元测试验证；打包后的 Windows 与 Linux 真机多端联动尚未在本次环境中验证。
