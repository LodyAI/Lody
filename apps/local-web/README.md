# Lody Local Web (`@lody/local-web`)

English | [简体中文](./README.zh-CN.md)

Browser entrypoint for running Lody's local-first open-source workspace without Electron, backed by `lody web`.

## How it works

1. **`lody web`** (`apps/cli/src/commands/web.ts`) ensures the local Lody CLI daemon is running and starts a loopback HTTP + WebSocket bridge server (`127.0.0.1:3456` by default).
2. **Browser bridge** (`src/web-ipc-bridge.ts`) connects to `/ws/ipc` and exposes the same `window.ipc` contract that `@lody/components` consumes in OSS local mode (`VITE_LODY_PLATFORM=local`, zero cloud requests, zero telemetry).
3. **Daemon relays** (`apps/cli/src/web/loro-relay.ts`, `terminal-relay.ts`, `local-ipc-dispatcher.ts`, `local-file-service.ts`) bridge Loro data-plane sync, embedded PTY terminals, session/project control, machine RPC, and range-served local file previews directly to the local daemon's Unix domain sockets / named pipes.
4. **Folder picker** (`src/directory-picker.ts`) backs `localProjects.selectDirectory` via `GET /api/fs/list` so you can add local projects directly from the browser.

## Usage

### Build and start (recommended)

```bash
pnpm install
pnpm start:web
```

`pnpm start:web` builds the CLI (`apps/cli`), builds the browser bundle (`apps/local-web/dist`), and launches `node apps/cli/dist/index.js web`.

Or build once and run the CLI directly:

```bash
pnpm --filter lody build
pnpm build:web
node apps/cli/dist/index.js web
```

### Hot-reload development

In terminal 1, start the Vite dev server:

```bash
pnpm dev:web
```

In terminal 2, start the local bridge server proxying UI requests (including Vite HMR WebSockets) to Vite:

```bash
pnpm --filter lody dev -- web --dev-proxy http://127.0.0.1:5173
```

### Isolate local data while developing

Like the open-source desktop app, `lody web` uses `~/.lody-oss` by default. Set `LODY_DATA_DIR` to isolate development data:

```bash
LODY_DATA_DIR="$(pwd)/.lody-dev-data" pnpm start:web
```

## CLI options (`lody web`)

| Option | Default | Description |
| --- | --- | --- |
| `--host <host>` | `127.0.0.1` | Bind address (loopback strongly recommended) |
| `-p, --port <port>` | `3456` | HTTP/WS port (`0` for ephemeral) |
| `--ui-dir <dir>` | auto-detected `apps/local-web/dist` | Path to built browser UI directory (or set `LODY_WEB_UI_DIR`) |
| `--dev-proxy <url>` | none | Reverse-proxy UI & HMR requests to a running Vite dev server |
| `--token <token>` | random 32-byte hex | Session token override (or set `LODY_WEB_TOKEN`) |
| `--no-daemon` | auto-start enabled | Attach to an already running daemon without starting one |
| `--no-open` | auto-open enabled | Print the launch URL without opening the system browser |

## Security model

- **Loopback by default:** The server binds to `127.0.0.1` unless `--host` is explicitly overridden. Binding to a non-loopback address prints a security warning because anyone with the launch token on that network gains local agent and file access.
- **Per-session token & HttpOnly cookie:** Opening the printed launch URL (`http://127.0.0.1:3456/?token=...`) validates the 32-byte token in constant time, sets an `HttpOnly; SameSite=Strict` session cookie (`lody_web_session`), and redirects (`302`) to `/` so the token is stripped from the browser address bar and history.
- **Authenticated API & WebSocket endpoints:** All HTML documents, `/api/*` endpoints (directory listing, local file previews), and `/ws/ipc` require the valid session cookie (or token) plus a matching `Origin` header to defend against cross-site WebSocket hijacking and DNS rebinding. Static JS/CSS/font/image assets are served without cookies so standard `crossorigin` ES module scripts load normally.

## Troubleshooting

- **Build runs out of heap memory:** Bundling `@lody/components` requires more than Node's default 4 GiB heap. `pnpm build:web` already passes `--max-old-space-size=8192`; if invoking `vite build` manually, set `NODE_OPTIONS=--max-old-space-size=8192`.
- **UI not built / blank page:** Run `pnpm build:web` before starting `lody web`, or pass `--ui-dir /path/to/apps/local-web/dist` (or `--dev-proxy http://127.0.0.1:5173` during development). Never point `--ui-dir` at the unbuilt `apps/local-web` source directory.
- **Headless / SSH environments:** Use `lody web --no-open` and forward port `3456` over SSH (`ssh -L 3456:127.0.0.1:3456 ...`), then open the printed `http://127.0.0.1:3456/?token=...` URL in your local browser.
