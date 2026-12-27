# Lody Local Web (`@lody/local-web`)

Browser entrypoint for running Lody's local-first open-source workspace without Electron, backed by `lody web`.

## How it works

1. **`lody web`** (`apps/cli/src/commands/web.ts`) ensures the local Lody CLI daemon is running and starts a loopback HTTP + WebSocket bridge server (`127.0.0.1:3456` by default) guarded by a random per-session token (exchanged into an `HttpOnly; SameSite=Strict` cookie) and Origin checks.
2. **Browser bridge** (`src/web-ipc-bridge.ts`) connects to `/ws/ipc` and exposes the same `window.ipc` contract that `@lody/components` consumes in OSS local mode (`VITE_LODY_PLATFORM=local`, zero cloud requests, zero telemetry).
3. **Daemon relays** (`apps/cli/src/web/loro-relay.ts`, `terminal-relay.ts`, `local-ipc-dispatcher.ts`, `local-file-service.ts`) bridge Loro data-plane sync, embedded PTY terminals, session/project control, machine RPC, and range-served local file previews directly to the local daemon's Unix domain sockets / named pipes.
4. **Folder picker** (`src/directory-picker.ts`) backs `localProjects.selectDirectory` via `GET /api/fs/list` so you can add local projects directly from the browser.

## Usage

### Build and start (recommended)

```bash
pnpm install
pnpm start:web
```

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

In terminal 2, start the local bridge server proxying UI requests to Vite:

```bash
pnpm --filter lody dev -- web --dev-proxy http://127.0.0.1:5173
```

### CLI options (`lody web`)

| Option | Default | Description |
| --- | --- | --- |
| `--host <host>` | `127.0.0.1` | Bind address (loopback strongly recommended) |
| `-p, --port <port>` | `3456` | HTTP/WS port (`0` for ephemeral) |
| `--ui-dir <dir>` | auto-detected `apps/local-web/dist` | Built browser UI directory |
| `--dev-proxy <url>` | none | Reverse-proxy UI requests to a Vite dev server |
| `--token <token>` | random 32-byte hex | Session token override (or `LODY_WEB_TOKEN`) |
| `--no-daemon` | auto-start enabled | Attach to an already running daemon only |
| `--no-open` | auto-open enabled | Print URL without launching the system browser |
