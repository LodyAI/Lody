import { createInterface } from 'node:readline';
import { Effect, Exit, type Duration } from 'effect';
import {
  McpAuthenticationResultSchema,
  type LocalMachineRpcRequest,
  type McpAuthenticationResult,
  type McpLocalAuthentication,
  type WorkspaceId,
  type WorkspaceMcpServerMeta,
} from '@lody/shared';
import { localMachineRpc, type AuthContext } from '@/lib/command-runtime';

type AuthenticationParams = Extract<
  LocalMachineRpcRequest,
  { method: 'mcp/authentication' }
>['params'];
export type McpAuthenticationRequest = AuthenticationParams extends infer P
  ? P extends unknown
    ? Omit<P, 'requesterUserId'>
    : never
  : never;

/**
 * This machine's daemon owns sign-in attempts and the local credential store, so every
 * `lody mcp auth` action is a local Machine RPC to it. Nothing here reads or
 * writes credentials itself, and no other machine is ever addressed.
 */
export type McpAuthenticationPort = {
  request(
    params: McpAuthenticationRequest,
    options?: { timeoutMs?: number }
  ): Effect.Effect<McpAuthenticationResult, Error>;
};

export function daemonMcpAuthentication(
  auth: Pick<AuthContext, 'userId' | 'machineId'>,
  workspaceId: WorkspaceId
): McpAuthenticationPort {
  return {
    request: (params, options) => {
      const timeoutMs = options?.timeoutMs ?? 35_000;
      return Effect.tryPromise({
        try: async () =>
          McpAuthenticationResultSchema.parse(
            await localMachineRpc(
              {
                machineId: auth.machineId,
                workspaceId,
                method: 'mcp/authentication',
                params: { ...params, requesterUserId: auth.userId },
                timeoutMs,
              },
              { timeoutMs: timeoutMs + 5_000 }
            )
          ),
        catch: (error) =>
          !(error instanceof Error)
            ? new Error(String(error))
            : error.message === 'invalid_request'
              ? new Error(
                  'This machine’s Lody daemon does not support this MCP action. Update Lody, then retry.'
                )
              : error,
      });
    },
  };
}

/** A result without its attempt handle and authorization link, for printing. */
export function publicAuthenticationStatus(
  value: McpAuthenticationResult
): Omit<McpAuthenticationResult, 'authorizationUrl' | 'attemptId'> {
  const { authorizationUrl: _url, attemptId: _attempt, ...status } = value;
  return status;
}

const REASONS: Record<NonNullable<McpAuthenticationResult['reason']>, string> = {
  oauth_required: 'sign-in required',
  client_required:
    'the service does not register clients automatically; configure a client id in Settings → MCP',
  unsupported: 'this server does not offer MCP sign-in',
  expired: 'the sign-in expired; sign in again',
  cancelled: 'sign-in was cancelled',
  connection_failed: 'the service could not be reached',
  storage_unavailable: 'the local credential store is unavailable on this machine',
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
  /** One pasted line, or undefined at end of input. Interruptible. */
  readLine: Effect.Effect<string | undefined>;
  /** Optional: open the authorization page on this machine's own browser. */
  open?(url: string): Promise<void>;
};

/** Fails with "cancelled" on the first Ctrl-C. */
export const untilInterrupted: Effect.Effect<never, Error> = Effect.callback((resume) => {
  const onSigint = () => resume(Effect.fail(new Error('MCP sign-in was cancelled.')));
  process.once('SIGINT', onSigint);
  return Effect.sync(() => process.off('SIGINT', onSigint));
});

/**
 * Sign in on a machine whose browser may not reach the daemon's loopback
 * callback (SSH, containers, remote hosts). The user opens the printed link
 * anywhere; a browser on this machine completes on its own, any other browser
 * ends on an unreachable `127.0.0.1` page whose address is pasted back here.
 * Both paths end the same attempt; its `state` check stays in the daemon.
 * Any end other than a result, including interruption, cancels the attempt.
 */
export const runMcpSignIn = (
  port: McpAuthenticationPort,
  server: WorkspaceMcpServerMeta,
  io: McpSignInIO,
  options: { pollInterval?: Duration.Input } = {}
): Effect.Effect<McpAuthenticationResult, Error> =>
  Effect.gen(function* () {
    const started = yield* port.request({ action: 'authorize', server });
    if (started.status !== 'waiting' || !started.attemptId || !started.authorizationUrl)
      return started;
    const attemptId = started.attemptId;
    const url = new URL(started.authorizationUrl);
    const signIn = Effect.gen(function* () {
      if (url.protocol !== 'https:')
        return yield* Effect.fail(
          new Error('The service returned an authorization page that is not HTTPS.')
        );
      io.print(`Open this link in any browser to sign in to ${server.name}:`);
      io.print('');
      io.print(`  ${url.toString()}`);
      io.print('');
      io.print(
        'If the browser ends on an address starting with http://127.0.0.1 that does not load, copy that whole address and paste it here.'
      );
      const open = io.open;
      if (open) yield* Effect.promise(() => open(url.toString()).catch(() => undefined));
      return yield* Effect.raceFirst(
        pollUntilSettled(port, server, options.pollInterval ?? '2 seconds'),
        completeFromPaste(port, server, io, attemptId)
      );
    });
    return yield* signIn.pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit)
          ? Effect.void
          : port.request({ action: 'cancel', server, attemptId }).pipe(Effect.ignore)
      )
    );
  });

const pollUntilSettled = (
  port: McpAuthenticationPort,
  server: WorkspaceMcpServerMeta,
  interval: Duration.Input
) =>
  Effect.gen(function* () {
    for (;;) {
      yield* Effect.sleep(interval);
      const value = yield* port.request({ action: 'status', server });
      if (value.status !== 'waiting') return value;
    }
  });

/** At end of input it never settles, leaving the attempt to the browser. */
const completeFromPaste = (
  port: McpAuthenticationPort,
  server: WorkspaceMcpServerMeta,
  io: McpSignInIO,
  attemptId: string
) =>
  Effect.gen(function* () {
    for (;;) {
      const line = yield* io.readLine;
      if (line === undefined) return yield* Effect.never;
      const callbackUrl = line.trim();
      if (!callbackUrl) continue;
      const completed = yield* port.request(
        { action: 'complete', server, attemptId, callbackUrl },
        { timeoutMs: 90_000 }
      );
      if (completed.status !== 'error' || completed.reason !== 'oauth_required') return completed;
      io.print(
        'That address is not this sign-in’s callback. Paste the full address the browser ended on.'
      );
    }
  });

/** Lines typed or piped on stdin, queued until read. */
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
    readLine: Effect.callback((resume) => {
      const queued = lines.shift();
      if (queued !== undefined || ended) return resume(Effect.succeed(queued));
      const waiter = (line: string | undefined) => resume(Effect.succeed(line));
      waiters.push(waiter);
      return Effect.sync(() => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
      });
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
