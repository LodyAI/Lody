import { createInterface } from 'node:readline';
import { Effect } from 'effect';
import {
  McpAuthenticationResultSchema,
  type LocalMachineRpcRequest,
  type McpAuthenticationResult,
  type McpLocalAuthentication,
  type WorkspaceId,
  type WorkspaceMcpServerMeta,
} from '@lody/shared';
import { makeLocalControlClientAuto } from '@lody/shared/node/local-ipc';
import { classifyLocalDaemonIpcError, type AuthContext } from '@/lib/command-runtime';

type AuthenticationParams = Extract<
  LocalMachineRpcRequest,
  { method: 'mcp/authentication' }
>['params'];
export type McpAuthenticationRequest = Omit<AuthenticationParams, 'requesterUserId'>;

/**
 * This machine's daemon owns sign-in attempts and the OS vault, so every
 * `lody mcp auth` action is a local Machine RPC to it. Nothing here reads or
 * writes credentials itself, and no other machine is ever addressed.
 */
export type McpAuthenticationPort = {
  request(
    params: McpAuthenticationRequest,
    options?: { timeoutMs?: number }
  ): Promise<McpAuthenticationResult>;
};

export function daemonMcpAuthentication(
  auth: Pick<AuthContext, 'userId' | 'machineId'>,
  workspaceId: WorkspaceId
): McpAuthenticationPort {
  const client = makeLocalControlClientAuto();
  return {
    request: async (params, options) => {
      const timeoutMs = options?.timeoutMs ?? 35_000;
      const outcome = await Effect.runPromise(
        Effect.result(
          client.machineRpc(
            {
              machineId: auth.machineId,
              workspaceId,
              method: 'mcp/authentication',
              params: { ...params, requesterUserId: auth.userId },
              timeoutMs,
            },
            { timeoutMs: timeoutMs + 5_000 }
          )
        )
      );
      if (outcome._tag === 'Failure') throw classifyLocalDaemonIpcError(outcome.failure);
      const response = outcome.success;
      if (!response.ok)
        throw new Error(
          response.error === 'invalid_request'
            ? 'This machine’s Lody daemon does not support this MCP action. Update Lody, then retry.'
            : response.error
        );
      return McpAuthenticationResultSchema.parse(response.result);
    },
  };
}

const REASONS: Record<NonNullable<McpAuthenticationResult['reason']>, string> = {
  oauth_required: 'sign-in required',
  client_required:
    'the service does not register clients automatically; configure a client id in Settings → MCP',
  unsupported: 'this server does not offer MCP sign-in',
  expired: 'the sign-in expired; sign in again',
  cancelled: 'sign-in was cancelled',
  connection_failed: 'the service could not be reached',
  storage_unavailable: 'the system credential store is unavailable or locked on this machine',
};

export function describeMcpAuthentication(value: McpAuthenticationResult): string {
  const reason = value.reason ? ` (${REASONS[value.reason]})` : '';
  switch (value.status) {
    case 'authorized':
      return `signed in${value.mode === 'manual' ? ' with a stored token' : ''}`;
    case 'not_required':
      return 'no sign-in required';
    case 'required':
      return `not signed in${reason}`;
    case 'waiting':
      return 'waiting for browser approval';
    case 'error':
      return `error${reason}`;
    case 'unknown':
      return 'not checked yet';
  }
}

export type McpSignInIO = {
  print(line: string): void;
  /** Resolves with one pasted line, or undefined at end of input or on abort. */
  readLine(signal: AbortSignal): Promise<string | undefined>;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  /** Optional: open the authorization page on this machine's own browser. */
  open?(url: string): Promise<void>;
};

/**
 * Sign in on a machine whose browser may not reach the daemon's loopback
 * callback (SSH, containers, remote hosts). The user opens the printed link
 * anywhere; a browser on this machine completes on its own, any other browser
 * ends on an unreachable `127.0.0.1` page whose address is pasted back here.
 * Both paths end the same attempt; its `state` check stays in the daemon.
 */
export async function runMcpSignIn(
  port: McpAuthenticationPort,
  server: WorkspaceMcpServerMeta,
  io: McpSignInIO,
  options: { pollIntervalMs?: number; signal?: AbortSignal } = {}
): Promise<McpAuthenticationResult> {
  const started = await port.request({ action: 'authorize', server });
  if (started.status !== 'waiting' || !started.attemptId || !started.authorizationUrl)
    return started;
  const attemptId = started.attemptId;
  const url = new URL(started.authorizationUrl);
  if (url.protocol !== 'https:') {
    await port.request({ action: 'cancel', server, attemptId }).catch(() => undefined);
    throw new Error('The service returned an authorization page that is not HTTPS.');
  }
  io.print(`Open this link in any browser to sign in to ${server.name}:`);
  io.print('');
  io.print(`  ${url.toString()}`);
  io.print('');
  io.print(
    'If the browser ends on an address starting with http://127.0.0.1 that does not load, copy that whole address and paste it here.'
  );
  if (io.open) await io.open(url.toString()).catch(() => undefined);

  const stop = new AbortController();
  const outer = options.signal;
  const abort = () => stop.abort();
  outer?.addEventListener('abort', abort, { once: true });
  // An interrupt during the authorize request has already fired.
  if (outer?.aborted) stop.abort();
  const interval = options.pollIntervalMs ?? 2_000;
  const polled = (async (): Promise<McpAuthenticationResult | undefined> => {
    while (!stop.signal.aborted) {
      await io.sleep(interval, stop.signal);
      if (stop.signal.aborted) return undefined;
      const value = await port.request({ action: 'status', server });
      if (value.status !== 'waiting') return value;
    }
    return undefined;
  })();
  try {
    for (;;) {
      const pasted = io.readLine(stop.signal).then((line) => ({ line }));
      const next = await Promise.race([pasted, polled.then((status) => ({ status }))]);
      if ('status' in next) {
        if (next.status) return next.status;
        break;
      }
      if (next.line === undefined) {
        // No more input: keep waiting for the browser on this machine.
        const status = await polled;
        if (status) return status;
        break;
      }
      if (!next.line.trim()) continue;
      const completed = await port.request(
        { action: 'complete', server, attemptId, callbackUrl: next.line.trim() },
        { timeoutMs: 90_000 }
      );
      if (completed.status !== 'error' || completed.reason !== 'oauth_required') return completed;
      io.print(
        'That address is not this sign-in’s callback. Paste the full address the browser ended on.'
      );
    }
    throw new Error('MCP sign-in was cancelled.');
  } catch (error) {
    await port.request({ action: 'cancel', server, attemptId }).catch(() => undefined);
    throw error;
  } finally {
    stop.abort();
    outer?.removeEventListener('abort', abort);
    await polled.catch(() => undefined);
  }
}

export function terminalLineReader(): {
  readLine: McpSignInIO['readLine'];
  close(): void;
} {
  const reader = createInterface({ input: process.stdin, terminal: false });
  const lines: string[] = [];
  const waiters: ((line: string | undefined) => void)[] = [];
  let ended = false;
  reader.on('line', (line) => {
    const waiter = waiters.shift();
    if (waiter) waiter(line);
    else lines.push(line);
  });
  reader.on('close', () => {
    ended = true;
    for (const waiter of waiters.splice(0)) waiter(undefined);
  });
  return {
    readLine: (signal) =>
      new Promise((resolve) => {
        const queued = lines.shift();
        if (queued !== undefined) return resolve(queued);
        if (ended || signal.aborted) return resolve(undefined);
        const waiter = (line: string | undefined) => {
          signal.removeEventListener('abort', onAbort);
          resolve(line);
        };
        const onAbort = () => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          resolve(undefined);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiters.push(waiter);
      }),
    close: () => reader.close(),
  };
}

/**
 * Reads one secret without echoing it on a terminal, or the whole of piped
 * stdin. Never accepted as an argument, which would land in shell history.
 */
export async function readSecretFromStdin(prompt: string): Promise<string> {
  const input = process.stdin;
  if (!input.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of input) chunks.push(Buffer.from(chunk as Buffer));
    return Buffer.concat(chunks).toString('utf8').trim();
  }
  process.stderr.write(prompt);
  input.setRawMode(true);
  input.resume();
  input.setEncoding('utf8');
  try {
    return await new Promise<string>((resolve, reject) => {
      let value = '';
      const onData = (chunk: string) => {
        for (const character of chunk) {
          if (character === '\r' || character === '\n' || character === '\u0004') {
            input.off('data', onData);
            process.stderr.write('\n');
            resolve(value.trim());
            return;
          }
          if (character === '\u0003') {
            input.off('data', onData);
            process.stderr.write('\n');
            reject(new Error('Cancelled.'));
            return;
          }
          if (character === '\u007f' || character === '\b') value = value.slice(0, -1);
          else value += character;
        }
      };
      input.on('data', onData);
    });
  } finally {
    input.setRawMode(false);
    input.pause();
  }
}

export function manualMcpAuthentication(
  server: WorkspaceMcpServerMeta,
  secret: string,
  target: { header?: string; env?: string }
): McpLocalAuthentication {
  if (!secret) throw new Error('No value was entered.');
  if (target.header && target.env) throw new Error('Use either --header or --env, not both.');
  if (server.transport === 'stdio') {
    if (!target.env)
      throw new Error(
        'A stdio server receives credentials as environment values: pass --env NAME.'
      );
    return { mode: 'manual', env: { [target.env]: secret } };
  }
  if (target.env) throw new Error('--env applies to stdio servers. Use --header for HTTP.');
  return target.header
    ? { mode: 'manual', headers: { [target.header]: secret } }
    : { mode: 'manual', bearerToken: secret };
}
