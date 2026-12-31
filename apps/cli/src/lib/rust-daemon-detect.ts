import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { inspectLocalCliHost } from '@lody/shared/node/local-cli-host-lease';
import { parseAppServerEndpoint } from './app-server-discovery';

const DEFAULT_PROBE_TIMEOUT_MS = 400;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 15_000;
const SHUTDOWN_POLL_INTERVAL_MS = 100;
const RUST_IPC_TOKEN_HEADER = 'x-lody-local-token';

export type RunningRustAppServer = {
  kind: 'app-server';
  pid: number | null;
  endpoint: string;
  ipcPath: string;
  dataDir: string;
  metadataPath: string;
};

export type RunningStandaloneRustDaemon = {
  kind: 'standalone';
  pid: number | null;
  controlSocketPath: string;
  socketPath: string | null;
  token: string | null;
  version: string | null;
  dataDir: string;
  metadataPath: string;
};

export type RunningRustDaemon = RunningRustAppServer | RunningStandaloneRustDaemon;

export type RustDaemonShutdownResult =
  | { status: 'stopped' }
  | { status: 'timeout' }
  | { status: 'error'; message: string };

function readJsonFile(filePath: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function parsePositivePid(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

function parseNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export function probeSocketConnect(
  socketPath: string,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath);
    let settled = false;
    const finish = (connected: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(connected);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(timeoutMs, () => finish(false));
  });
}

/**
 * Detects a live Rust daemon owning `dataDir` by connecting to the live IPC
 * endpoint in `run/app-server.json` (desktop embedded `lody-app-server`) or
 * `run/daemon.json` (`controlSocketPath` for standalone Rust `lody daemon`).
 *
 * Leftover files from a crashed process fail to connect and return `null`.
 */
export async function detectRunningRustDaemon(
  options: {
    dataDir?: string;
    timeoutMs?: number;
    /** Skip the TS host-lease check when probing a non-default data directory (e.g. `migrate --source`). */
    skipTsHostCheck?: boolean;
  } = {}
): Promise<RunningRustDaemon | null> {
  const dataDir = options.dataDir ?? getLodyDataDir();
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const runDir = path.join(dataDir, 'run');

  // 1. Desktop embedded `lody-app-server` (`<dataDir>/run/app-server.json`).
  const appServerPath = path.join(runDir, 'app-server.json');
  const appServerMeta = readJsonFile(appServerPath);
  if (appServerMeta) {
    const endpoint = parseNonEmptyString(appServerMeta.endpoint);
    if (endpoint) {
      try {
        const parsed = parseAppServerEndpoint(endpoint);
        if (await probeSocketConnect(parsed.ipcPath, timeoutMs)) {
          return {
            kind: 'app-server',
            pid: parsePositivePid(appServerMeta.pid),
            endpoint: parsed.endpoint,
            ipcPath: parsed.ipcPath,
            dataDir,
            metadataPath: appServerPath,
          };
        }
      } catch {
        // Malformed endpoint metadata: ignore.
      }
    }
  }

  // 2. Standalone Rust `lody daemon` (`<dataDir>/run/daemon.json` without a TS Host lease).
  const daemonJsonPath = path.join(runDir, 'daemon.json');
  const daemonMeta = readJsonFile(daemonJsonPath);
  if (daemonMeta) {
    const controlSocketPath = parseNonEmptyString(daemonMeta.controlSocketPath);
    if (controlSocketPath) {
      if (!options.skipTsHostCheck) {
        const tsHost = await inspectLocalCliHost(undefined, timeoutMs).catch(() => null);
        // A Rust daemon answers on the same endpoint; only a TypeScript Host rules one out.
        if (tsHost && tsHost.runtime !== 'rust') {
          return null;
        }
      }
      if (await probeSocketConnect(controlSocketPath, timeoutMs)) {
        return {
          kind: 'standalone',
          pid: parsePositivePid(daemonMeta.pid),
          controlSocketPath,
          socketPath: parseNonEmptyString(daemonMeta.socketPath),
          token: parseNonEmptyString(daemonMeta.token),
          version: parseNonEmptyString(daemonMeta.version),
          dataDir,
          metadataPath: daemonJsonPath,
        };
      }
    }
  }

  return null;
}

export async function requestRustDaemonShutdown(
  daemon: RunningStandaloneRustDaemon,
  options: { timeoutMs?: number; pollIntervalMs?: number } = {}
): Promise<RustDaemonShutdownResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? SHUTDOWN_POLL_INTERVAL_MS;

  const postOutcome = await new Promise<{ ok: true } | { ok: false; message: string }>(
    (resolve) => {
      const headers: Record<string, string> = { 'content-length': '0' };
      if (daemon.token) {
        headers[RUST_IPC_TOKEN_HEADER] = daemon.token;
      }
      const req = http.request(
        {
          socketPath: daemon.controlSocketPath,
          path: '/daemon-shutdown',
          method: 'POST',
          headers,
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => {
            const status = res.statusCode ?? 0;
            if (status >= 200 && status < 300) {
              resolve({ ok: true });
            } else {
              resolve({
                ok: false,
                message: `Rust daemon rejected shutdown (HTTP ${status})${body.trim() ? `: ${body.trim()}` : ''}`,
              });
            }
          });
        }
      );
      req.setTimeout(5_000, () => {
        req.destroy(new Error('Timed out sending /daemon-shutdown to Rust daemon'));
      });
      req.on('error', (error) => {
        resolve({ ok: false, message: error.message });
      });
      req.end();
    }
  );

  if (!postOutcome.ok) {
    return { status: 'error', message: postOutcome.message };
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const stillAlive = await probeSocketConnect(daemon.controlSocketPath, 200);
    if (!stillAlive) {
      return { status: 'stopped' };
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
  return { status: 'timeout' };
}

export function formatRustDaemonOwnershipMessage(daemon: RunningRustDaemon): string {
  const pidText = daemon.pid ? ` (PID ${daemon.pid})` : '';
  if (daemon.kind === 'app-server') {
    return `This data directory is owned by the Lody desktop app's Rust engine${pidText}; quit the desktop app first.`;
  }
  return `This data directory is owned by a running Rust lody daemon${pidText}; stop it with \`lody daemon stop\` first.`;
}
