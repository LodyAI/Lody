# Lody 本地 Web 入口（`@lody/local-web`）

[English](./README.md) | 简体中文

无需 Electron，在浏览器中运行 Lody 开源本地优先工作区的前端入口，由 `lody web` 提供本地桥接服务。

## 工作原理

1. **`lody web`**（`apps/cli/src/commands/web.ts`）自动拉起本机 Lody CLI 守护进程，并启动一个仅监听回环地址的 HTTP + WebSocket 桥接服务（默认 `127.0.0.1:3456`）。
2. **浏览器 IPC 桥接**（`src/web-ipc-bridge.ts`）通过 `/ws/ipc` 连接本地服务，向 `@lody/components` 暴露与桌面端一致的 `window.ipc` 契约，以纯本地模式运行（`VITE_LODY_PLATFORM=local`，零云端请求、零遥测上报）。
3. **守护进程中继**（`apps/cli/src/web/loro-relay.ts`、`terminal-relay.ts`、`local-ipc-dispatcher.ts`、`local-file-service.ts`）将 Loro 数据平面同步、嵌入式 PTY 终端、会话/项目控制、Machine RPC 以及支持 Range 的本地文件预览直接桥接到本机守护进程的 Unix Domain Socket / Named Pipe。
4. **目录选择器**（`src/directory-picker.ts`）通过 `GET /api/fs/list` 实现 `localProjects.selectDirectory`，便于在浏览器内直接添加本地项目目录。

## 使用方法

### 构建并启动（推荐）

```bash
pnpm install
pnpm start:web
```

`pnpm start:web` 会依次构建 CLI（`apps/cli`）与浏览器前端产物（`apps/local-web/dist`），然后执行 `node apps/cli/dist/index.js web`。

也可以构建一次后直接通过 CLI 启动：

```bash
pnpm --filter lody build
pnpm build:web
node apps/cli/dist/index.js web
```

### 热重载开发模式

在终端 1 启动 Vite 开发服务器：

```bash
pnpm dev:web
```

在终端 2 启动本地桥接服务，并将页面与 Vite HMR WebSocket 反向代理到 Vite：

```bash
pnpm --filter lody dev -- web --dev-proxy http://127.0.0.1:5173
```

### 开发时隔离本地数据

与开源桌面端一致，`lody web` 默认将数据保存在 `~/.lody-oss`。如需隔离开发数据，可设置 `LODY_DATA_DIR`：

```bash
LODY_DATA_DIR="$(pwd)/.lody-dev-data" pnpm start:web
```

## CLI 选项（`lody web`）

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `--host <host>` | `127.0.0.1` | 监听地址（强烈建议保持回环地址） |
| `-p, --port <port>` | `3456` | HTTP / WebSocket 监听端口（`0` 表示自动分配随机端口） |
| `--ui-dir <dir>` | 自动探测 `apps/local-web/dist` | 已构建的浏览器 UI 产物目录（也可通过 `LODY_WEB_UI_DIR` 指定） |
| `--dev-proxy <url>` | 无 | 将前端与 HMR 请求反向代理到运行中的 Vite 开发服务器 |
| `--token <token>` | 随机 32 字节十六进制 | 自定义会话令牌（也可通过 `LODY_WEB_TOKEN` 指定） |
| `--no-daemon` | 默认自动启动守护进程 | 仅附着到已运行的守护进程，不自动拉起 |
| `--no-open` | 默认自动打开浏览器 | 仅打印访问链接，不自动拉起系统浏览器 |

## 安全模型

- **默认仅监听回环地址**：除非显式通过 `--host` 覆盖，服务仅绑定 `127.0.0.1`。绑定到非回环地址时会输出安全警告，因为同网络中持有启动令牌的任意用户都将拥有本地 Agent 与文件访问权限。
- **一次性会话令牌与 HttpOnly Cookie**：首次访问终端打印的启动链接（`http://127.0.0.1:3456/?token=...`）时，服务端以常量时间校验 32 字节令牌，写入 `HttpOnly; SameSite=Strict` 会话 Cookie（`lody_web_session`），并 `302` 重定向至 `/`，避免令牌残留在浏览器地址栏和历史记录中。
- **受保护的 API 与 WebSocket 端点**：所有 HTML 文档、`/api/*` 接口（目录浏览、本地文件预览）与 `/ws/ipc` 均校验有效会话 Cookie（或令牌）以及同源 `Origin` 请求头，防止跨站 WebSocket 劫持与 DNS 重绑定。静态 JS/CSS/字体/图片资源允许无 Cookie 读取，以兼容标准 `crossorigin` ES Module 脚本加载。

## 常见问题

- **构建时报堆内存不足（OOM）**：打包 `@lody/components` 需要超过 Node 默认 4 GiB 的堆内存。`pnpm build:web` 已内置 `--max-old-space-size=8192`；如手动执行 `vite build`，请设置 `NODE_OPTIONS=--max-old-space-size=8192`。
- **提示 UI 未构建或页面空白**：启动 `lody web` 前请先运行 `pnpm build:web`，或通过 `--ui-dir` 指向 `apps/local-web/dist`（开发期改用 `--dev-proxy http://127.0.0.1:5173`）。不要将 `--ui-dir` 指向未构建的 `apps/local-web` 源码目录。
- **无头服务器 / SSH 环境**：使用 `lody web --no-open` 启动，通过 SSH 端口转发将 `3456` 映射到本地（`ssh -L 3456:127.0.0.1:3456 ...`），再在本地浏览器打开终端打印的 `http://127.0.0.1:3456/?token=...` 链接。
