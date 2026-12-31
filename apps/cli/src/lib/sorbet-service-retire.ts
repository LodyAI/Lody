/*
 * Best-effort retirement of the shared Sorbet ACP service.
 *
 * The service is a detached TCP daemon owned by Sorbet, not a CLI child, so it
 * outlives this process (idle-timeout aside). On Windows the running daemon
 * holds file locks on its install tree, blocking an NSIS upgrade until the
 * idle timeout fires. On daemon exit we therefore ask it to retire: connect to
 * its registered socket and write the documented `_daemonControl: "retire"`
 * control line. The service acknowledges, writes its retired marker and drains
 * in-flight work itself (bounded by its own drain budget).
 *
 * This is an exit path: every failure is silent, and the whole operation is
 * bounded well under the user's patience for closing the app. Retirement is
 * unconditional — the service only refuses new work after retiring and drains
 * what is in flight, which is Sorbet-side behavior by design.
 */
import { connect } from 'node:net';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { getSorbetDataDirectory } from './sorbet-data-directory';

/** Total wall-clock budget for the whole retire attempt, connection included. */
export const SORBET_SERVICE_RETIRE_BUDGET_MS = 2_000;

const MAX_REGISTRATION_BYTES = 64 * 1024;
const MAX_LINE_BYTES = 4096;

type AcpServiceRegistration = {
  host: string;
  port: number;
  token: string;
};

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost', '[::1]']);

function parseRegistration(raw: string): AcpServiceRegistration | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.host !== 'string' ||
    !LOOPBACK_HOSTS.has(record.host.trim().toLowerCase()) ||
    typeof record.port !== 'number' ||
    !Number.isInteger(record.port) ||
    record.port < 1 ||
    record.port > 65_535 ||
    typeof record.token !== 'string' ||
    record.token.length < 32
  ) {
    return undefined;
  }
  const normalizedHost = record.host.trim();
  return {
    host: normalizedHost === '[::1]' ? '::1' : normalizedHost,
    port: record.port,
    token: record.token,
  };
}

/**
 * Ask the shared ACP service registered in `dataDirectory` to retire.
 * Returns true only when the service acknowledged the control line; false for
 * every other outcome (no registration, stale registration, unreachable or
 * silent service, negative ack). Never throws.
 */
export async function retireSorbetAcpService(options?: {
  dataDirectory?: string;
  budgetMs?: number;
}): Promise<boolean> {
  const budgetMs = options?.budgetMs ?? SORBET_SERVICE_RETIRE_BUDGET_MS;
  const deadline = Date.now() + budgetMs;
  const dataDirectory = options?.dataDirectory ?? getSorbetDataDirectory();
  try {
    const raw = await readFile(join(dataDirectory, 'acp-service.json'), 'utf8');
    if (raw.length > MAX_REGISTRATION_BYTES) return false;
    const registration = parseRegistration(raw);
    if (!registration) return false;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    return await requestRetire(registration, remaining);
  } catch {
    return false;
  }
}

async function requestRetire(
  registration: AcpServiceRegistration,
  budgetMs: number
): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };

    const socket = connect({ host: registration.host, port: registration.port });
    socket.setNoDelay(true);
    const timer = setTimeout(() => finish(false), budgetMs);
    timer.unref?.();

    let buffer = '';
    socket.on('connect', () => {
      socket.write(
        `${JSON.stringify({
          token: registration.token,
          _daemonControl: 'retire',
        })}\n`
      );
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > MAX_LINE_BYTES) {
        finish(false);
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      // Only the first line matters; the service either acks or errors there.
      try {
        const ack: unknown = JSON.parse(buffer.slice(0, newline));
        finish(
          Boolean(
            ack &&
            typeof ack === 'object' &&
            !Array.isArray(ack) &&
            (ack as Record<string, unknown>).ok === true
          )
        );
      } catch {
        finish(false);
      }
    });
    socket.once('error', () => finish(false));
    socket.once('close', () => finish(false));
  });
}
