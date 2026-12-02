import { describe, expect } from 'vitest';
import { it } from '@effect/vitest';
import { Deferred, Effect, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import type { McpAuthenticationResult, WorkspaceMcpServerMeta } from '@lody/shared';
import {
  runMcpSignIn,
  type McpAuthenticationPort,
  type McpAuthenticationRequest,
  type McpSignInIO,
} from './mcp-auth';

const server: WorkspaceMcpServerMeta = {
  id: 'synthetic' as WorkspaceMcpServerMeta['id'],
  name: 'Synthetic',
  transport: 'http',
  connection: { transport: 'http', url: 'https://resource.example/mcp', authentication: 'local' },
  createdAt: 1,
  updatedAt: 1,
};
const result = (
  status: McpAuthenticationResult['status'],
  extra: Partial<McpAuthenticationResult> = {}
): McpAuthenticationResult => ({
  type: 'mcp/authentication',
  status,
  hasCredentials: status === 'authorized',
  ...extra,
});
const waiting = result('waiting', {
  attemptId: 'attempt-1',
  authorizationUrl: 'https://issuer.example/authorize?state=s1',
});

/** A daemon double: each action answers from its queue; the requests it saw are the boundary. */
function daemon(
  answers: Partial<Record<McpAuthenticationRequest['action'], McpAuthenticationResult[]>>
) {
  const requests: McpAuthenticationRequest[] = [];
  const port: McpAuthenticationPort = {
    request: (params) =>
      Effect.sync(() => {
        requests.push(params);
        const queue = answers[params.action] ?? [];
        const next = queue.length > 1 ? queue.shift() : queue[0];
        return next ?? result('unknown');
      }),
  };
  return { port, requests };
}

/** Terminal double: queued lines, then it waits forever and marks `waiting`. */
function terminal(lines: (string | undefined)[], waiting?: Deferred.Deferred<void>) {
  const printed: string[] = [];
  const io: McpSignInIO = {
    print: (line) => printed.push(line),
    readLine: Effect.suspend(() =>
      lines.length
        ? Effect.succeed(lines.shift())
        : (waiting ? Deferred.succeed(waiting, undefined) : Effect.void).pipe(
            Effect.andThen(Effect.never)
          )
    ),
  };
  return { io, printed };
}

describe('lody mcp auth login', () => {
  it.effect('finishes a remote sign-in from the address pasted back from another browser', () =>
    Effect.gen(function* () {
      const { port, requests } = daemon({
        authorize: [waiting],
        complete: [result('authorized', { mode: 'oauth' })],
      });
      const { io, printed } = terminal(['  http://127.0.0.1:43123/callback?code=c&state=s1  ']);

      const value = yield* runMcpSignIn(port, server, io);

      expect(value.status).toBe('authorized');
      expect(printed).toContain('  https://issuer.example/authorize?state=s1');
      expect(requests.map((request) => request.action)).toEqual(['authorize', 'complete']);
      expect(requests[1]).toMatchObject({
        attemptId: 'attempt-1',
        callbackUrl: 'http://127.0.0.1:43123/callback?code=c&state=s1',
      });
    })
  );

  it.effect('finishes without a paste when a browser on this machine reaches the callback', () =>
    Effect.gen(function* () {
      const { port, requests } = daemon({
        authorize: [waiting],
        status: [result('waiting'), result('authorized', { mode: 'oauth' })],
      });
      // End of input must not end the sign-in: the browser may still finish it.
      const fiber = yield* Effect.forkChild(runMcpSignIn(port, server, terminal([undefined]).io));

      yield* TestClock.adjust('2 seconds');
      yield* TestClock.adjust('2 seconds');
      const value = yield* Fiber.join(fiber);

      expect(value.status).toBe('authorized');
      expect(requests.map((request) => request.action)).toEqual(['authorize', 'status', 'status']);
    })
  );

  it.effect('asks again after a pasted address from another sign-in', () =>
    Effect.gen(function* () {
      const { port, requests } = daemon({
        authorize: [waiting],
        complete: [
          result('error', { reason: 'oauth_required' }),
          result('authorized', { mode: 'oauth' }),
        ],
      });
      const { io, printed } = terminal(['state=old', '', 'code=c&state=s1']);

      const value = yield* runMcpSignIn(port, server, io);

      expect(value.status).toBe('authorized');
      expect(printed.some((line) => line.includes('not this sign-in'))).toBe(true);
      expect(requests.filter((request) => request.action === 'complete')).toHaveLength(2);
    })
  );

  it.effect('cancels the daemon attempt when the user interrupts', () =>
    Effect.gen(function* () {
      const { port, requests } = daemon({ authorize: [waiting] });
      const reading = yield* Deferred.make<void>();
      const fiber = yield* Effect.forkChild(runMcpSignIn(port, server, terminal([], reading).io));

      yield* Deferred.await(reading);
      yield* Fiber.interrupt(fiber);

      expect(requests.at(-1)).toMatchObject({ action: 'cancel', attemptId: 'attempt-1' });
    })
  );

  it.effect('refuses a non-HTTPS authorization page and cancels the attempt', () =>
    Effect.gen(function* () {
      const { port, requests } = daemon({
        authorize: [{ ...waiting, authorizationUrl: 'http://issuer.example/authorize' }],
      });

      const error = yield* Effect.flip(runMcpSignIn(port, server, terminal([]).io));

      expect(error.message).toContain('not HTTPS');
      expect(requests.at(-1)).toMatchObject({ action: 'cancel', attemptId: 'attempt-1' });
    })
  );
});
