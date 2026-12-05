import { LocalMachineRpcResponseSchema } from '@lody/shared/local-machine-rpc';
import { E2eeFeatureInputSchema } from '@lody/shared/e2ee-rpc';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildSessionTurnInputConfig } from '../../shared/src/session-input';
import { Deferred, Effect } from 'effect';
import {
  decodeE2eeRpcResponseBody,
  encodeE2eeRpcResponseBody,
  encodeE2eeRpcRequestBody,
} from '../src/e2ee-wire';
import { e2eeRpcResource } from '../src/e2ee-resource';
import { makeE2eeRpcNative, E2eeRpcOriginals, e2eeRpcDigest } from '../src/e2ee-native';
import { encryptedRpcFixture } from './fixtures/e2ee-native-fixture';
import { callEncryptedReadFeature } from '../src/e2ee-read-adapter';
import { makeRealtimeContentBinding } from '@lody/e2ee-core/adapters/loro-streams';
import { Bytes } from '@lody/e2ee-core/protocol';
import { Result } from 'effect';
import { verifyExecutionIntent } from '@lody/e2ee-core/protocol';
import { decodeE2eeIntentRecord, E2EE_INTENT_KIND, turnExecutionDigest } from '@lody/shared';
import { copyEpochKeyBytes } from '../../e2ee-core/src/internal/foundation/epoch-key';
import { SessionIdSchema } from '@lody/shared';

const fixtures: ReturnType<typeof encryptedRpcFixture>[] = [];
const fixture = () => {
  const value = encryptedRpcFixture();
  fixtures.push(value);
  return value;
};
afterEach(() => {
  for (const value of fixtures.splice(0)) value.close();
});

describe('trusted-host encrypted dispatch originals', () => {
  it.each([
    'dispatch-request',
    'feature-request',
    'dispatch-response',
    'feature-response',
  ] as const)(
    'wipes the returned %s plaintext when cancellation precedes caller registration',
    async (kind) => {
      const f = fixture();
      const entered = Effect.runSync(Deferred.make<void>()),
        release = Effect.runSync(Deferred.make<void>());
      let plaintext: Uint8Array | undefined;
      const response = kind.endsWith('response'),
        who = response ? 'owner' : 'phone';
      const pause = <A extends { plaintext: Uint8Array }, E, R>(
        work: Effect.Effect<A, E, R>,
        phase: 'request' | 'response'
      ) =>
        kind.endsWith(phase)
          ? Effect.uninterruptible(
              Effect.gen(function* () {
                const opened = yield* work;
                plaintext = opened.plaintext;
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
                return opened;
              })
            )
          : work;
      const client = makeE2eeRpcNative({
        workspaceId: f.workspaceId,
        requesterDevice: Buffer.from(f.ledger[who].publicKey.toBytes()).toString('hex'),
        originals: new E2eeRpcOriginals(
          join(f.directory, response ? 'owner.sqlite' : 'held-decrypt.sqlite')
        ),
        ledger: f.ledger.ledger,
        signIntent: () => Effect.fail(new Error('unused')),
        binding: (resource) =>
          Effect.gen(function* () {
            const binding = yield* makeRealtimeContentBinding({
              genesis: f.ledger.context.genesis,
              resource,
              signer: f.ledger[who].ledgerSigner,
              ledger: f.ledger.ledger,
              readEpochKey: () =>
                Effect.sync(() =>
                  Result.getOrThrow(Bytes.epochKey(copyEpochKeyBytes(f.ledger.secret)))
                ),
            });
            return {
              ...binding,
              openRequest: (frame) => pause(binding.openRequest(frame), 'request'),
              openResponse: (...args) => pause(binding.openResponse(...args), 'response'),
            };
          }),
      });
      try {
        let task: Effect.Effect<unknown, unknown>;
        if (kind.startsWith('dispatch')) {
          const original = await Effect.runPromise(f.sender.prepareDispatch(f.machineId, f.input));
          if (response) {
            const opened = await Effect.runPromise(
              f.receiver.openDispatch(f.machineId, original.frameHex)
            );
            const frame = await Effect.runPromise(f.receiver.sealAck(f.machineId, opened, f.ack));
            task = client.acceptResponse(f.machineId, f.input, Buffer.from(frame).toString('hex'));
          } else task = client.openDispatch(f.machineId, original.frameHex);
        } else {
          const input = {
            requestId: '57'.repeat(16),
            request: {
              workspaceId: f.workspaceId,
              machineId: f.machineId,
              method: 'machine/status' as const,
              params: {},
            },
          };
          const original = await Effect.runPromise(f.sender.prepareFeature(input));
          if (response) {
            const opened = await Effect.runPromise(
              f.receiver.openFeature(f.machineId, original.frameHex)
            );
            if (!opened) throw new Error('missing feature request');
            const frames = await Effect.runPromise(
              f.receiver.sealFeatureResult(f.machineId, opened, {
                ok: false,
                error: 'synthetic private response',
              })
            );
            task = client.acceptFeatureResponse(input, Buffer.from(frames[0]!).toString('hex'));
          } else task = client.openFeature(f.machineId, original.frameHex);
        }
        const abort = new AbortController();
        const outcome = Effect.runPromise(task, { signal: abort.signal }).then(
          () => false,
          () => true
        );
        await Effect.runPromise(Deferred.await(entered));
        expect(plaintext?.some((byte) => byte !== 0)).toBe(true);
        abort.abort();
        await Effect.runPromise(Deferred.succeed(release, undefined));
        expect(await outcome).toBe(true);
        expect(plaintext?.every((byte) => byte === 0)).toBe(true);
      } finally {
        await Effect.runPromise(Deferred.succeed(release, undefined));
        await Effect.runPromise(client.close());
      }
    }
  );

  it('rejects a valid old Guest-signed Pi query at the receiving host before retaining or executing it', async () => {
    const f = encryptedRpcFixture({ guest: true });
    fixtures.push(f);
    const frame = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const binding = yield* makeRealtimeContentBinding({
            genesis: f.ledger.context.genesis,
            resource: e2eeRpcResource(f.machineId),
            signer: f.ledger.owner.ledgerSigner,
            ledger: f.ledger.ledger,
            readEpochKey: () =>
              Effect.sync(() =>
                Result.getOrThrow(Bytes.epochKey(copyEpochKeyBytes(f.ledger.secret)))
              ),
          });
          return yield* binding.sealRequest(
            encodeE2eeRpcRequestBody({
              requestId: new Uint8Array(16).fill(42),
              expiresAt: 60_000,
              method: 'machine/pi-extensions',
              params: new TextEncoder().encode(
                JSON.stringify({ queryId: 'old-guest', params: {} })
              ),
            })
          );
        })
      )
    );
    await expect(
      Effect.runPromise(f.receiver.openFeature(f.machineId, Buffer.from(frame).toString('hex')))
    ).rejects.toThrow();
  });
  it('retains read request/response originals without an execution journal', async () => {
    const f = fixture();
    const input = {
      requestId: '11'.repeat(16),
      request: {
        workspaceId: f.workspaceId,
        machineId: f.machineId,
        method: 'machine/status' as const,
        params: {},
      },
    };
    const original = await Effect.runPromise(f.sender.prepareFeature(input));
    expect(await Effect.runPromise(f.native('owner').prepareFeature(input))).toEqual(original);
    const opened = await Effect.runPromise(f.receiver.openFeature(f.machineId, original.frameHex));
    if (!opened) throw new Error('missing request');
    await Effect.runPromise(f.receiver.retainFeatureRequest(f.machineId, opened));
    await Effect.runPromise(f.receiver.retainFeatureRequest(f.machineId, opened));
    await expect(
      Effect.runPromise(
        f.receiver.retainFeatureRequest(f.machineId, {
          ...opened,
          frame: Uint8Array.from([...opened.frame, 0]),
        })
      )
    ).rejects.toThrow();
    const result = { ok: false as const, error: 'PRIVATE_QUERY_CANARY' };
    const response = await Effect.runPromise(
      f.receiver.sealFeatureResult(f.machineId, opened, result)
    );
    expect(response[0]?.length).toBeLessThanOrEqual(1048576);
    expect(Buffer.from(response[0] ?? []).includes(Buffer.from('PRIVATE_QUERY_CANARY'))).toBe(
      false
    );
    expect(
      await Effect.runPromise(
        f.sender.acceptFeatureResponse(input, Buffer.from(response[0] ?? []).toString('hex'))
      )
    ).toEqual(result);
    expect(
      await Effect.runPromise(
        f.native('phone').sealFeatureResult(f.machineId, opened, { ok: false, error: 'changed' })
      )
    ).toEqual(response);
    for (const method of ['machine/restart', 'machine/memory'])
      await expect(
        Effect.runPromise(
          f.sender.prepareFeature({ ...input, request: { ...input.request, method } } as never)
        )
      ).rejects.toThrow();
  });

  it('waits for every signed page, including across reopen, and returns an explicit error above 16 MiB', async () => {
    const f = fixture();
    const input = {
      requestId: '12'.repeat(16),
      request: {
        workspaceId: f.workspaceId,
        machineId: f.machineId,
        method: 'machine/status' as const,
        params: {},
      },
    };
    const original = await Effect.runPromise(f.sender.prepareFeature(input));
    const opened = await Effect.runPromise(f.receiver.openFeature(f.machineId, original.frameHex));
    if (!opened) throw new Error('missing request');
    const result = { ok: false as const, error: '合成'.repeat(300_000) };
    const frames = await Effect.runPromise(
      f.receiver.sealFeatureResult(f.machineId, opened, result)
    );
    expect(frames.length).toBeGreaterThan(1);
    const accept = (index: number) =>
      Effect.runPromise(
        f.sender.acceptFeatureResponse(input, Buffer.from(frames[index] ?? []).toString('hex'))
      );
    expect(await accept(frames.length - 1)).toBeNull();
    for (let index = 0; index < frames.length - 2; index++) expect(await accept(index)).toBeNull();
    expect(await accept(frames.length - 2)).toEqual(result);
    expect(
      await Effect.runPromise(
        f.native('owner').acceptFeatureResponse(input, Buffer.from(frames[0] ?? []).toString('hex'))
      )
    ).toEqual(result);
    expect(
      await Effect.runPromise(
        f
          .native('phone')
          .sealFeatureResult(f.machineId, opened, { ok: false, error: 'replacement' })
      )
    ).toEqual(frames);
    const large = { ...input, requestId: '13'.repeat(16) };
    const prepared = await Effect.runPromise(f.sender.prepareFeature(large));
    const request = await Effect.runPromise(f.receiver.openFeature(f.machineId, prepared.frameHex));
    if (!request) throw new Error('missing request');
    const rejected = await Effect.runPromise(
      f.receiver.sealFeatureResult(f.machineId, request, {
        ok: false,
        error: 'x'.repeat(16 * 1024 * 1024),
      })
    );
    expect(
      await Effect.runPromise(
        f.sender.acceptFeatureResponse(large, Buffer.from(rejected[0] ?? []).toString('hex'))
      )
    ).toMatchObject({
      ok: false,
      code: 'e2ee_query_too_large',
      data: { truncated: true, maxBytes: 16 * 1024 * 1024 },
    });
  });

  it('reuses every sealed feature response byte after an uncertain atomic outbox write', async () => {
    const f = fixture();
    const input = {
      requestId: '14'.repeat(16),
      request: {
        workspaceId: f.workspaceId,
        machineId: f.machineId,
        method: 'machine/status' as const,
        params: {},
      },
    };
    const original = await Effect.runPromise(f.sender.prepareFeature(input));
    const opened = await Effect.runPromise(f.receiver.openFeature(f.machineId, original.frameHex));
    if (!opened) throw new Error('missing request');
    const retain = E2eeRpcOriginals.prototype.retainResponsePages;
    let sealed: Uint8Array[] = [];
    const fault = vi
      .spyOn(E2eeRpcOriginals.prototype, 'retainResponsePages')
      .mockImplementationOnce(function (this: E2eeRpcOriginals, key, frames) {
        sealed = frames.map((frame) => Uint8Array.from(frame));
        retain.call(this, key, frames);
        throw new Error('synthetic uncertain commit');
      });
    try {
      await expect(
        Effect.runPromise(
          f.receiver.sealFeatureResult(f.machineId, opened, {
            ok: false,
            error: 'PRIVATE_OUTBOX'.repeat(30_000),
          })
        )
      ).rejects.toThrow();
    } finally {
      fault.mockRestore();
    }
    expect(sealed.length).toBeGreaterThan(1);
    expect(await Effect.runPromise(f.receiver.readFeatureResponse(opened))).toEqual(sealed);
    expect(
      await Effect.runPromise(
        f
          .native('phone')
          .sealFeatureResult(f.machineId, opened, { ok: false, error: 'replacement' })
      )
    ).toEqual(sealed);
    let completed;
    for (const frame of sealed)
      completed = await Effect.runPromise(
        f.sender.acceptFeatureResponse(input, Buffer.from(frame).toString('hex'))
      );
    expect(completed).toEqual({ ok: false, error: 'PRIVATE_OUTBOX'.repeat(30_000) });
  });

  it.each(['before', 'after'] as const)(
    'recovers outbox faults %s commit without exhausting later Guest reads',
    async (phase) => {
      const f = encryptedRpcFixture({ guest: true });
      fixtures.push(f);
      const retain = E2eeRpcOriginals.prototype.retainResponsePages;
      for (let index = 0; index < 33; index++) {
        const input = {
          requestId: index.toString(16).padStart(32, '0'),
          request: {
            workspaceId: f.workspaceId,
            machineId: f.machineId,
            method: 'machine/status' as const,
            params: {},
          },
        };
        const prepared = await Effect.runPromise(f.sender.prepareFeature(input));
        const opened = await Effect.runPromise(
          f.receiver.openFeature(f.machineId, prepared.frameHex)
        );
        if (!opened) throw new Error('missing request');
        const fault = vi
          .spyOn(E2eeRpcOriginals.prototype, 'retainResponsePages')
          .mockImplementation(function (this: E2eeRpcOriginals, key, frames) {
            const current =
              key ===
              `feature-response:${Buffer.from(e2eeRpcDigest(opened.frame)).toString('hex')}`;
            if (current && phase === 'before') throw new Error('synthetic uncommitted write');
            retain.call(this, key, frames);
            if (current) throw new Error('synthetic uncertain commit');
          });
        try {
          await expect(
            Effect.runPromise(
              f.receiver.sealFeatureResult(f.machineId, opened, {
                ok: false,
                error: 'synthetic read outcome',
              })
            )
          ).rejects.toThrow();
        } finally {
          fault.mockRestore();
        }
        if (index !== 32) continue;
        const saved = await Effect.runPromise(f.receiver.readFeatureResponse(opened));
        expect(saved).toHaveLength(1);
        expect(
          await Effect.runPromise(
            f.sender.acceptFeatureResponse(input, Buffer.from(saved[0]!).toString('hex'))
          )
        ).toEqual({ ok: false, error: 'synthetic read outcome' });
      }
    }
  );

  it("withholds another member's dispatch only on a verified sharing denial", async () => {
    const f = encryptedRpcFixture({ teammate: true });
    fixtures.push(f);
    const prepare = (authorize?: (machineId: string) => Effect.Effect<boolean, unknown>) =>
      Effect.runPromise(
        f.native('teammate', 'teammate', authorize).prepareDispatch(f.machineId, f.input)
      );
    await expect(prepare(() => Effect.succeed(false))).rejects.toThrow(/^e2ee_machine_not_shared$/);
    // Refusal retained no original, so an unverifiable policy signs the first one;
    // the receiving machine still decides.
    const original = await prepare(() => Effect.fail(new Error('offline')));
    const opened = await Effect.runPromise(f.receiver.openDispatch(f.machineId, original.frameHex));
    expect(opened.requesterDevice).not.toBe(Buffer.from(f.ledger.owner.raw).toString('hex'));
    expect(opened.args).toEqual(f.input);
  });

  it("signs another member's fork under the sharing preflight, while other features stay same-member", async () => {
    const f = encryptedRpcFixture({ teammate: true });
    fixtures.push(f);
    const request = (method: 'session/fork' | 'session/edit-and-resend', requestId: string) =>
      E2eeFeatureInputSchema.parse({
        requestId: requestId.repeat(16),
        request: {
          workspaceId: f.workspaceId,
          machineId: f.machineId,
          method,
          params:
            method === 'session/fork'
              ? {
                  sourceSessionId: f.input.sessionId,
                  sourceTurnId: 'assistant-1',
                  targetSessionId: '00000000-0000-4000-8000-0000000000f4',
                  requestedByUserId: 'member-account',
                }
              : {
                  sessionId: f.input.sessionId,
                  expectedUserTurnId: 'user-1',
                  replacementUserTurnId: 'user-2',
                  requestedByUserId: 'member-account',
                  timestamp: '2026-11-13T00:00:00.000Z',
                  inputConfig: { prompt: 'edited' },
                },
        },
      });
    const prepare = (
      input: ReturnType<typeof request>,
      authorize?: (machineId: string) => Effect.Effect<boolean, unknown>
    ) => Effect.runPromise(f.native('teammate', 'teammate', authorize).prepareFeature(input));
    // A verified withdrawal refuses before signing, with nothing retained.
    await expect(
      prepare(request('session/fork', 'a1'), () => Effect.succeed(false))
    ).rejects.toThrow(/^e2ee_machine_not_shared$/);
    // An unknown policy signs; the receiving machine applies its own policy.
    const fork = request('session/fork', 'a1');
    const original = await prepare(fork, () => Effect.fail(new Error('offline')));
    const opened = await Effect.runPromise(f.receiver.openFeature(f.machineId, original.frameHex));
    if (!opened) throw new Error('missing shared fork request');
    expect(opened.input).toEqual(fork);
    expect(opened.requesterDevice).not.toBe(Buffer.from(f.ledger.owner.raw).toString('hex'));
    // Edit and resend still requires the machine owner's own device.
    await expect(prepare(request('session/edit-and-resend', 'a2'))).rejects.toThrow(
      /^e2ee_machine_not_owned$/
    );
  });

  it("completes another member's Session and project work, while machine work stays the owner's", async () => {
    const f = encryptedRpcFixture({ teammate: true });
    fixtures.push(f);
    const teammate = f.native('teammate', 'teammate', () => Effect.fail(new Error('offline')));
    const sessionId = f.input.sessionId;
    const request = (id: string, method: string, params: unknown) =>
      E2eeFeatureInputSchema.parse({
        requestId: id.repeat(16),
        request: { workspaceId: f.workspaceId, machineId: f.machineId, method, params },
      });
    const shared = [
      request('b1', 'session/fork', {
        sourceSessionId: sessionId,
        sourceTurnId: 'assistant-1',
        targetSessionId: '00000000-0000-4000-8000-0000000000f5',
        requestedByUserId: 'member-account',
      }),
      request('b2', 'session/cancel', { sessionId, turnId: 'assistant-1', subagentTaskId: 't1' }),
      request('b3', 'session/steer', {
        sessionId,
        expectedTurnId: 'assistant-1',
        userTurnId: 'user-2',
        userId: 'member-account',
        timestamp: '2026-11-13T00:00:00.000Z',
        inputConfig: { prompt: 'SYNTHETIC_STEER' },
      }),
      request('b4', 'session/terminate', { sessionId }),
      request('b5', 'local-project/git-state', {
        localProjectId: 'project-1',
        requestedByUserId: 'member-account',
      }),
      request('b6', 'session/live-status', { sessionId }),
    ];
    for (const input of shared) {
      const original = await Effect.runPromise(teammate.prepareFeature(input));
      const opened = await Effect.runPromise(
        f.receiver.openFeature(f.machineId, original.frameHex)
      );
      if (!opened) throw new Error(`missing ${input.request.method}`);
      expect(opened.input).toEqual(input);
      const result = { ok: false as const, error: 'SYNTHETIC_REFUSAL' };
      const frames = await Effect.runPromise(
        f.receiver.sealFeatureResult(f.machineId, opened, result)
      );
      expect(
        await Effect.runPromise(
          teammate.acceptFeatureResponse(input, Buffer.from(frames[0]!).toString('hex'))
        )
      ).toEqual(result);
    }
    for (const input of [
      request('c1', 'machine/pi-extensions', {}),
      request('c2', 'machine/acp-binary-install', { agentType: 'codex' }),
      request('c3', 'local-project/control', {
        request: { type: 'local-project/list', machineId: f.machineId },
      }),
      request('c4', 'file/list-dir', { v: 3, sessionId, path: '' }),
    ])
      await expect(Effect.runPromise(teammate.prepareFeature(input))).rejects.toThrow(
        /^e2ee_machine_not_owned$/
      );
  });

  it("refuses a Guest's writes and project reads before signing, but signs its Session reads", async () => {
    const f = encryptedRpcFixture({ teammate: true });
    fixtures.push(f);
    f.ledger.append([3, new Uint8Array(16).fill(13), 3]);
    const guest = f.native('teammate');
    const request = (id: string, method: string, params: unknown) =>
      E2eeFeatureInputSchema.parse({
        requestId: id.repeat(16),
        request: { workspaceId: f.workspaceId, machineId: f.machineId, method, params },
      });
    const sessionId = f.input.sessionId;
    for (const input of [
      request('d1', 'session/cancel', { sessionId, turnId: 'assistant-1' }),
      request('d2', 'session/goal', { sessionId, action: 'pause', userId: 'member-account' }),
      request('d3', 'project/probe-local-member', { localProjectId: 'project-1' }),
    ])
      await expect(Effect.runPromise(guest.prepareFeature(input))).rejects.toThrow(
        /^e2ee_rpc_denied$/
      );
    for (const input of [
      request('d5', 'code-collab/save-text', {
        sessionId,
        requestedByUserId: 'member-account',
        path: 'a.ts',
        baseDigest: `sha256:${'1'.repeat(64)}`,
        text: { encoding: 'plain', text: 'x', rawBytes: 1 },
      }),
      request('d6', 'code-collab/init-directory', { sessionId, path: 'src' }),
      request('d7', 'code-collab/open-current-diff', { sessionId, path: 'a.ts' }),
    ])
      await expect(Effect.runPromise(guest.prepareFeature(input))).rejects.toThrow(
        /^e2ee_rpc_denied$/
      );
    for (const input of [
      request('d4', 'session/live-status', { sessionId }),
      request('d8', 'code-collab/open-diff-manifest', { sessionId, path: 'a.ts' }),
      request('d9', 'code-collab/read-blob', {
        sessionId,
        key: `sha256:${'1'.repeat(64)}`,
        offset: 0,
        length: 100,
      }),
    ]) {
      const original = await Effect.runPromise(guest.prepareFeature(input));
      const opened = await Effect.runPromise(
        f.receiver.openFeature(f.machineId, original.frameHex)
      );
      if (!opened) throw new Error(`missing ${input.request.method}`);
      expect(opened.input).toEqual(input);
      const result = { ok: false as const, error: 'SYNTHETIC_REFUSAL' };
      const frames = await Effect.runPromise(
        f.receiver.sealFeatureResult(f.machineId, opened, result)
      );
      expect(
        await Effect.runPromise(
          guest.acceptFeatureResponse(input, Buffer.from(frames[0]!).toString('hex'))
        )
      ).toEqual(result);
    }
  });

  it('refuses to sign plugin queries for a Guest even when the descriptor only reads data', async () => {
    const f = encryptedRpcFixture({ guest: true });
    fixtures.push(f);
    const target = {
      workspaceId: f.workspaceId,
      machineId: f.machineId,
      sessionId: f.input.sessionId,
    };
    const input = E2eeFeatureInputSchema.parse({
      requestId: 'ad'.repeat(16),
      request: {
        workspaceId: f.workspaceId,
        machineId: f.machineId,
        method: 'plugin/query',
        params: { pluginId: 'sample', descriptorId: 'demo', scope: 'session', target, input: null },
      },
    });
    await expect(Effect.runPromise(f.sender.prepareFeature(input))).rejects.toThrow(
      'e2ee_rpc_denied'
    );
  });
  it('reopens only the exact owner-signed project approval after restart; another member cannot issue it', async () => {
    const f = encryptedRpcFixture({ teammate: true });
    fixtures.push(f);
    const signer = Buffer.from(f.ledger.owner.raw).toString('hex'),
      targetDevice = Buffer.from(f.ledger.phone.raw).toString('hex');
    const input = E2eeFeatureInputSchema.parse({
      requestId: 'bd'.repeat(16),
      request: {
        workspaceId: f.workspaceId,
        machineId: f.machineId,
        method: 'plugin/control',
        params: {
          action: 'manage-workflow-grant',
          grant: {
            plugin_id: 'architect',
            grant_id: '00000000-0000-4000-8000-000000000002',
            workspace_id: f.workspaceId,
            machine_id: f.machineId,
            issued_by_user_id: signer,
            issued_at_ms: Date.now(),
            allowed_project_ids: ['selected'],
            allowed_role_ids: '*',
            allowed_ops: ['sessions.create'],
            machineDigest: 'aa'.repeat(32),
            targetDevice,
            action: 'grant',
          },
        },
      },
    });
    await expect(Effect.runPromise(f.native('teammate').prepareFeature(input))).rejects.toThrow(
      'e2ee_machine_not_owned'
    );
    const original = await Effect.runPromise(f.sender.prepareFeature(input));
    const verified = await Effect.runPromise(
      f.receiver.openFeature(f.machineId, original.frameHex)
    );
    if (!verified) throw Error('Expected signed approval');
    await Effect.runPromise(f.receiver.retainFeatureRequest(f.machineId, verified));
    const restart = f.native('phone');
    const signature = Buffer.from(verified.frame).toString('hex');
    expect(
      await Effect.runPromise(restart.openDeclaredWorkflowGrant(f.machineId, signature))
    ).toEqual({ request: input.request, signer });
    await expect(
      Effect.runPromise(restart.openDeclaredWorkflowGrant('different-machine', signature))
    ).rejects.toThrow();
    await expect(
      Effect.runPromise(restart.openDeclaredWorkflowGrant(f.machineId, signature.slice(0, -2)))
    ).rejects.toThrow();
  });
  it('returns encrypted plugin catalog pages to a shared member but refuses machine-scoped handlers and remote control', async () => {
    const f = encryptedRpcFixture({ teammate: true });
    fixtures.push(f);
    const codec = f.native('teammate', 'teammate');
    const base = { workspaceId: f.workspaceId, machineId: f.machineId };
    const input = E2eeFeatureInputSchema.parse({
      requestId: 'ab'.repeat(16),
      request: { ...base, method: 'plugin/catalog', params: {} },
    });
    const prepared = await Effect.runPromise(codec.prepareFeature(input));
    const opened = await Effect.runPromise(f.receiver.openFeature(f.machineId, prepared.frameHex));
    if (!opened) throw new Error('missing catalog request');
    const reply = {
      ok: true as const,
      result: { type: 'plugin/catalog' as const, installations: [] },
    };
    const frames = await Effect.runPromise(
      f.receiver.sealFeatureResult(f.machineId, opened, reply)
    );
    expect(
      await Effect.runPromise(
        codec.acceptFeatureResponse(input, Buffer.from(frames[0]!).toString('hex'))
      )
    ).toEqual(reply);
    const ownerCall = E2eeFeatureInputSchema.parse({
      ...input,
      requestId: 'ac'.repeat(16),
      request: {
        ...base,
        method: 'plugin/query',
        params: {
          scope: 'machine',
          target: base,
          input: null,
          pluginId: 'sample',
          descriptorId: 'demo',
        },
      },
    });
    await expect(Effect.runPromise(codec.prepareFeature(ownerCall))).rejects.toThrow(
      'e2ee_machine_not_owned'
    );
    const control = E2eeFeatureInputSchema.parse({
      ...input,
      request: {
        ...base,
        method: 'plugin/control',
        params: { pluginId: 'sample', action: 'reload' },
      },
    });
    await expect(Effect.runPromise(codec.prepareFeature(control))).rejects.toThrow(
      'e2ee_machine_not_owned'
    );
  });

  it("signs another member's dispatch on a host with no sharing policy reader", async () => {
    const f = encryptedRpcFixture({ teammate: true });
    fixtures.push(f);
    const original = await Effect.runPromise(
      f.native('teammate', 'teammate').prepareDispatch(f.machineId, f.input)
    );
    const opened = await Effect.runPromise(f.receiver.openDispatch(f.machineId, original.frameHex));
    expect(opened.args).toEqual(f.input);
  });

  it('persists an original before returning it and reopens exact ID/ciphertext without re-signing', async () => {
    const f = fixture();
    const first = await Effect.runPromise(f.sender.prepareDispatch(f.machineId, f.input));
    const reopened = f.native('owner');
    expect(await Effect.runPromise(reopened.prepareDispatch(f.machineId, f.input))).toEqual(first);
    const opened = await Effect.runPromise(f.receiver.openDispatch(f.machineId, first.frameHex));
    expect(opened.args).toEqual(f.input);
    expect(opened.requestId).toBe(first.requestId);
    expect(opened.requesterDevice).toBe(Buffer.from(f.ledger.owner.raw).toString('hex'));
    expect(
      Buffer.from(first.frameHex, 'hex').includes(Buffer.from(f.input.inputConfig.prompt))
    ).toBe(false);
    expect(
      readFileSync(join(f.directory, 'owner.sqlite')).includes(
        Buffer.from(f.input.inputConfig.prompt)
      )
    ).toBe(false);
    // Input that cannot run is never signed.
    await expect(
      Effect.runPromise(
        reopened.prepareDispatch(f.machineId, { ...f.input, inputConfig: { prompt: 'different' } })
      )
    ).rejects.toThrow('e2ee_rpc_invalid');
    expect(await Effect.runPromise(reopened.prepareDispatch(f.machineId, f.input))).toEqual(first);
  });

  it('signs exactly the final composer transformation approved after Role and mention expansion', async () => {
    const { prepareFirstComposerInput, registerComposerTransform } =
      await import('../../components/src/plugins/composer-before-send');
    const f = fixture();
    const lifetime = new AbortController();
    const displayed: string[] = [];
    const expanded = 'Review as maintainer\n\nInspect /project/docs/file.md';
    registerComposerTransform(f.workspaceId, lifetime.signal, ({ text }) =>
      text.replace('/project', '/public')
    );
    registerComposerTransform(
      f.workspaceId,
      lifetime.signal,
      ({ text }) => `  ${text}\nInclude findings  `
    );
    try {
      const submit = async (approve: boolean) => {
        const controls = Object.assign(new EventTarget(), {
          confirm: (message: string) => {
            displayed.push(message);
            return approve;
          },
        });
        vi.stubGlobal('window', controls);
        const input = await prepareFirstComposerInput({
          workspace: f.workspaceId,
          inputBlocks: [{ type: 'text', text: 'Inspect /project/docs/file.md' }],
          rolePrompt: 'Review as maintainer',
          signal: lifetime.signal,
          isCurrent: () => true,
        });
        if (!input) return;
        const inputConfig = buildSessionTurnInputConfig({
          ...input,
          cliType: 'builtin',
          agentType: 'codex',
        });
        return Effect.runPromise(
          f.sender.prepareDispatch(f.machineId, { ...f.input, inputConfig })
        );
      };
      expect(await submit(false)).toBeUndefined();
      const signed = await submit(true);
      expect(displayed).toEqual(
        Array(2).fill(
          'Send this plugin-modified message?\n\nReview as maintainer\n\nInspect /public/docs/file.md\nInclude findings'
        )
      );
      const confirmed = displayed[1]!.split('message?\n\n')[1]!;
      const received = await Effect.runPromise(
        f.receiver.openDispatch(f.machineId, signed!.frameHex)
      );
      const record = decodeE2eeIntentRecord(received.e2eeIntent)!;
      const signerP384Key = f.ledger.owner.ledgerSigner.keyBundle.signingPublicKey;
      expect(received.args.inputConfig).toMatchObject({
        prompt: confirmed,
        inputBlocks: [{ type: 'text', text: confirmed }],
      });
      const verifies = (prompt: string) =>
        Result.isSuccess(
          verifyExecutionIntent(
            {
              genesis: f.ledger.context.genesis,
              workspaceId: f.workspaceId,
              targetMachineId: f.machineId,
              kind: E2EE_INTENT_KIND.memberInput,
              scope: f.input.sessionId,
              messageId: f.input.userTurnId,
              contentDigest: Buffer.from(
                turnExecutionDigest({
                  inputConfig: {
                    ...(received.args.inputConfig as Record<string, unknown>),
                    prompt,
                  },
                })!,
                'hex'
              ),
              ledgerPosition: record.ledgerPosition,
              ledgerHead: Result.getOrThrow(Bytes.recordHash(record.ledgerHead)),
            },
            signerP384Key,
            record.signature
          )
        );
      expect(verifies(confirmed!)).toBe(true);
      expect(verifies(expanded)).toBe(false);
    } finally {
      lifetime.abort();
      vi.unstubAllGlobals();
    }
  });
  it('signs one execution intent that the receiver gets back and a retry reuses', async () => {
    const f = fixture();
    const view = f.ledger.view();
    const original = await Effect.runPromise(f.sender.prepareDispatch(f.machineId, f.input));
    const record = decodeE2eeIntentRecord(original.e2eeIntent);
    expect(record).toMatchObject({
      kind: E2EE_INTENT_KIND.memberInput,
      ledgerPosition: view.length - 1,
      ledgerHead: view.head.toBytes(),
    });
    expect(Buffer.from(record!.signerDeviceId).toString('hex')).toBe(
      Buffer.from(f.ledger.owner.deviceId.toBytes()).toString('hex')
    );
    const signerP384Key = f.ledger.owner.ledgerSigner.keyBundle.signingPublicKey;
    const intent = {
      kind: E2EE_INTENT_KIND.memberInput,
      genesis: f.ledger.context.genesis,
      workspaceId: f.workspaceId,
      targetMachineId: f.machineId,
      scope: f.input.sessionId,
      messageId: f.input.userTurnId,
      contentDigest: Buffer.from(turnExecutionDigest({ inputConfig: f.input.inputConfig })!, 'hex'),
      ledgerPosition: record!.ledgerPosition,
      ledgerHead: Result.getOrThrow(Bytes.recordHash(record!.ledgerHead)),
    };
    expect(Result.isSuccess(verifyExecutionIntent(intent, signerP384Key, record!.signature))).toBe(
      true
    );
    // Another machine, message, or ledger claim cannot reuse it.
    for (const altered of [
      { ...intent, targetMachineId: 'other-machine' },
      { ...intent, messageId: 'other-turn' },
      { ...intent, ledgerPosition: intent.ledgerPosition + 1 },
    ])
      expect(
        Result.isFailure(verifyExecutionIntent(altered, signerP384Key, record!.signature))
      ).toBe(true);
    const opened = await Effect.runPromise(f.receiver.openDispatch(f.machineId, original.frameHex));
    expect(opened.e2eeIntent).toBe(original.e2eeIntent);
    expect(opened.args).not.toHaveProperty('e2eeIntent');
    expect(
      await Effect.runPromise(f.native('owner').prepareDispatch(f.machineId, f.input))
    ).toEqual(original);
  });

  it('retains one original for real composer configs with undefined optional fields', async () => {
    const f = fixture();
    const inputConfig = buildSessionTurnInputConfig({
      inputBlocks: [{ type: 'text', text: 'Synthetic composer input' }],
      cliType: 'builtin',
      agentType: 'codex',
    });
    expect(Object.hasOwn(inputConfig, 'modelId')).toBe(true);
    expect(inputConfig.modelId).toBeUndefined();
    const input = { ...f.input, inputConfig };
    const canonical = JSON.parse(JSON.stringify(input));
    const original = await Effect.runPromise(f.sender.prepareDispatch(f.machineId, input));
    const reopened = f.native('owner');
    expect(await Effect.runPromise(reopened.prepareDispatch(f.machineId, canonical))).toEqual(
      original
    );
    expect(await Effect.runPromise(reopened.prepareDispatch(f.machineId, input))).toEqual(original);
    const opened = await Effect.runPromise(f.receiver.openDispatch(f.machineId, original.frameHex));
    expect(opened.args).toStrictEqual(canonical);
    // An edit keeps the message ID and is signed again as its own original.
    const edited = await Effect.runPromise(
      reopened.prepareDispatch(f.machineId, {
        ...input,
        inputConfig: { ...inputConfig, prompt: 'changed composer input' },
      })
    );
    expect(edited.requestId).not.toBe(original.requestId);
    expect(edited.e2eeIntent).not.toBe(original.e2eeIntent);
    expect(await Effect.runPromise(reopened.prepareDispatch(f.machineId, input))).toEqual(original);
  });

  it('accepts ACKs using the same composer JSON representation without replacing stored originals', async () => {
    const f = fixture();
    const input = {
      ...f.input,
      inputConfig: buildSessionTurnInputConfig({
        inputBlocks: [{ type: 'text', text: 'Synthetic composer ACK' }],
        cliType: 'builtin',
        agentType: 'codex',
      }),
    };
    // Seed a JSON wire original to independently exercise response acceptance.
    const original = await Effect.runPromise(
      f.sender.prepareDispatch(f.machineId, JSON.parse(JSON.stringify(input)))
    );
    const opened = await Effect.runPromise(f.receiver.openDispatch(f.machineId, original.frameHex));
    const response = await Effect.runPromise(f.receiver.sealAck(f.machineId, opened, f.ack));
    const responseHex = Buffer.from(response).toString('hex');
    const reopened = f.native('owner');
    expect(
      await Effect.runPromise(reopened.acceptResponse(f.machineId, input, responseHex))
    ).toEqual(f.ack);
    expect(await Effect.runPromise(reopened.prepareDispatch(f.machineId, input))).toEqual(original);
    await expect(
      Effect.runPromise(
        reopened.acceptResponse(
          f.machineId,
          {
            ...input,
            inputConfig: { ...input.inputConfig, prompt: 'conflicting ACK intent' },
          },
          responseHex
        )
      )
    ).rejects.toThrow('e2ee_rpc_original_missing');
    expect(
      await Effect.runPromise(f.sender.acceptResponse(f.machineId, input, responseHex))
    ).toEqual(f.ack);
  });

  it('accepts only the original target-signed ACK and retains its exact bytes across reopen', async () => {
    const f = fixture();
    const original = await Effect.runPromise(f.sender.prepareDispatch(f.machineId, f.input));
    const opened = await Effect.runPromise(f.receiver.openDispatch(f.machineId, original.frameHex));
    const response = await Effect.runPromise(f.receiver.sealAck(f.machineId, opened, f.ack));
    const frameHex = Buffer.from(response).toString('hex');
    expect(
      await Effect.runPromise(f.sender.acceptResponse(f.machineId, f.input, frameHex))
    ).toEqual(f.ack);
    expect(
      await Effect.runPromise(f.native('owner').acceptResponse(f.machineId, f.input, frameHex))
    ).toEqual(f.ack);
    // An otherwise valid member knows the epoch key but cannot impersonate the target machine.
    const impostor = await Effect.runPromise(f.sender.sealAck(f.machineId, opened, f.ack));
    await expect(
      Effect.runPromise(
        f.sender.acceptResponse(f.machineId, f.input, Buffer.from(impostor).toString('hex'))
      )
    ).rejects.toThrow();
    const replacement = await Effect.runPromise(
      f.receiver.sealAck(f.machineId, opened, { ...f.ack, disposition: 'duplicate' })
    );
    await expect(
      Effect.runPromise(
        f.sender.acceptResponse(f.machineId, f.input, Buffer.from(replacement).toString('hex'))
      )
    ).rejects.toThrow();
  });

  it('rejects validly signed replies bound to another request/digest/kind/sequence', async () => {
    const f = fixture();
    const original = await Effect.runPromise(f.sender.prepareDispatch(f.machineId, f.input));
    const opened = await Effect.runPromise(f.receiver.openDispatch(f.machineId, original.frameHex));
    const valid = await Effect.runPromise(f.receiver.sealAck(f.machineId, opened, f.ack));
    const plaintext = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const binding = yield* makeRealtimeContentBinding({
            genesis: f.ledger.context.genesis,
            resource: e2eeRpcResource(f.machineId),
            signer: f.ledger.phone.ledgerSigner,
            ledger: f.ledger.ledger,
            readEpochKey: () =>
              Effect.sync(() =>
                Result.getOrThrow(Bytes.epochKey(copyEpochKeyBytes(f.ledger.secret)))
              ),
          });
          return (yield* binding.openResponse(
            valid,
            Buffer.from(f.ledger.phone.deviceId.toBytes()).toString('hex'),
            0
          )).plaintext;
        })
      )
    );
    const body = decodeE2eeRpcResponseBody(plaintext);
    plaintext.fill(0);
    for (const change of [
      { requestId: new Uint8Array(16).fill(1) },
      { requestDigest: new Uint8Array(32).fill(2) },
      { kind: 'success' as const },
      { sequence: 1 },
    ]) {
      const forged = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const binding = yield* makeRealtimeContentBinding({
              genesis: f.ledger.context.genesis,
              resource: e2eeRpcResource(f.machineId),
              signer: f.ledger.phone.ledgerSigner,
              ledger: f.ledger.ledger,
              readEpochKey: () =>
                Effect.sync(() =>
                  Result.getOrThrow(Bytes.epochKey(copyEpochKeyBytes(f.ledger.secret)))
                ),
            });
            return yield* binding.sealResponse(
              encodeE2eeRpcResponseBody({ ...body, ...change }),
              0
            );
          })
        )
      );
      await expect(
        Effect.runPromise(
          f.sender.acceptResponse(f.machineId, f.input, Buffer.from(forged).toString('hex'))
        )
      ).rejects.toThrow('response_binding');
    }
    body.payload.fill(0);
  });

  it('uses exact UTF-8 machine identities and refuses unsupported targets or oversized inputs', async () => {
    expect(e2eeRpcResource('a')).toBe('rpc:YQ');
    expect(e2eeRpcResource('机器')).toBe('rpc:5py65Zmo');
    expect(e2eeRpcResource('\ufeffa')).not.toBe(e2eeRpcResource('a'));
    expect(e2eeRpcResource('a'.repeat(256)).length).toBe(346);
    for (const id of ['', 'a'.repeat(257), '\ud800']) expect(() => e2eeRpcResource(id)).toThrow();
    const f = fixture();
    await expect(
      Effect.runPromise(f.sender.prepareDispatch('other-machine', f.input))
    ).rejects.toThrow('not_owned');
    await expect(
      Effect.runPromise(
        f.sender.prepareDispatch(f.machineId, {
          ...f.input,
          inputConfig: { prompt: 'a'.repeat(1024 * 1024) },
        })
      )
    ).rejects.toThrow();
    const first = await Effect.runPromise(f.sender.prepareDispatch(f.machineId, f.input));
    await expect(
      Effect.runPromise(f.receiver.openDispatch('other-machine', first.frameHex))
    ).rejects.toThrow();
  });
});

it.each(['member', 'guest'] as const)(
  'reads shared history across machine memberships with retained originals (%s)',
  async (role) => {
    const f = encryptedRpcFixture({ teammate: true });
    fixtures.push(f);
    if (role === 'guest') f.ledger.append([3, new Uint8Array(16).fill(13), 3]);
    const sender = f.native('teammate');
    const input = E2eeFeatureInputSchema.parse({
      requestId: 'ac'.repeat(16),
      request: {
        workspaceId: f.workspaceId,
        machineId: f.machineId,
        method: 'session/history-read' as const,
        params: { sessionId: f.input.sessionId, query: { kind: 'count' as const } },
      },
    });
    const original = await Effect.runPromise(sender.prepareFeature(input));
    const reopened = f.native('teammate');
    expect(await Effect.runPromise(reopened.prepareFeature(input))).toEqual(original);
    const opened = await Effect.runPromise(f.receiver.openFeature(f.machineId, original.frameHex));
    if (!opened) throw new Error('missing shared history request');
    expect(opened.input).toEqual(input);
    const result = {
      ok: true as const,
      result: {
        type: 'session/history-read_response' as const,
        sessionId: SessionIdSchema.parse(f.input.sessionId),
        success: true,
        result: 7,
        historyRevision: 1,
        historyCount: 7,
      },
    };
    const frames = await Effect.runPromise(
      f.receiver.sealFeatureResult(f.machineId, opened, result)
    );
    expect(
      await Effect.runPromise(
        reopened.acceptFeatureResponse(input, Buffer.from(frames[0]!).toString('hex'))
      )
    ).toEqual(result);
    const write = E2eeFeatureInputSchema.parse({
      requestId: 'ae'.repeat(16),
      request: {
        workspaceId: f.workspaceId,
        machineId: f.machineId,
        method: 'session/history-write',
        params: {
          sessionId: f.input.sessionId,
          operation: 'accept_input',
          payload: { entry: { id: 'test-turn', role: 'user', e2eeIntent: 'synthetic' } },
        },
      },
    });
    if (role === 'guest') {
      await expect(Effect.runPromise(sender.prepareFeature(write))).rejects.toThrow();
    } else {
      const prepared = await Effect.runPromise(sender.prepareFeature(write));
      const opened = await Effect.runPromise(
        f.receiver.openFeature(f.machineId, prepared.frameHex)
      );
      if (!opened) throw new Error('Missing encrypted write');
      expect(opened.input).toEqual(write);
      const result = {
        ok: true as const,
        result: {
          type: 'session/history-write_response' as const,
          operation: 'accept_input' as const,
          sessionId: SessionIdSchema.parse(f.input.sessionId),
          success: true,
          historyCount: 1,
          historyRevision: 1,
          historyChange: null,
          result: { status: 'accepted', turnId: 'test-turn', active: true },
        },
      };
      const frames = await Effect.runPromise(
        f.receiver.sealFeatureResult(f.machineId, opened, result)
      );
      expect(
        await Effect.runPromise(
          sender.acceptFeatureResponse(write, Buffer.from(frames[0]!).toString('hex'))
        )
      ).toEqual(result);
    }
    for (const request of [
      { method: 'machine/status' as const, params: { includeDisk: true } },
      { method: 'machine/ping' as const, params: { requestId: 'ping' } },
    ] as const) {
      await expect(
        Effect.runPromise(
          sender.prepareFeature({
            requestId: 'ad'.repeat(16),
            request: {
              workspaceId: f.workspaceId,
              machineId: f.machineId,
              ...request,
            },
          })
        )
      ).rejects.toThrow('e2ee_machine_not_owned');
    }
  }
);

it('refuses remote control for a target without e2eeRemoteControl before signing', async () => {
  const sent: unknown[] = [];
  const call = (method: string, params: unknown, supported: boolean) =>
    callEncryptedReadFeature({
      workspaceId: 'synthetic-workspace',
      machineId: 'fixture-machine',
      method,
      params,
      timeoutMs: 5_000,
      request: async (request) => {
        sent.push(request);
        return { ok: false, error: 'SYNTHETIC' };
      },
      supportsRemoteControl: async () => supported,
    });
  for (const platform of ['ios-simulator', 'android-emulator']) {
    expect(
      await call(
        `${platform}/control`,
        { sessionId: 'synthetic-session', requestedByUserId: 'owner', command: { action: 'list' } },
        false
      )
    ).toMatchObject({ error: { code: 'e2ee_machine_update_required' } });
    expect(sent).toEqual([]);
  }
  const steer = {
    sessionId: 'synthetic-session',
    expectedTurnId: 'assistant-1',
    userTurnId: 'user-2',
    userId: 'account',
    timestamp: '2026-11-13T00:00:00.000Z',
    inputConfig: { prompt: 'SYNTHETIC' },
  };
  expect(await call('session/steer', steer, false)).toEqual({
    result: {
      type: 'session/steer_response',
      sessionId: 'synthetic-session',
      userTurnId: 'user-2',
      applied: false,
      disposition: 'unsupported',
      error: 'This machine cannot receive an encrypted steer.',
    },
  });
  expect(
    await call('session/cancel', { sessionId: 'synthetic-session', turnId: 't' }, false)
  ).toMatchObject({ error: { code: 'e2ee_machine_update_required' } });
  expect(sent).toEqual([]);
  // Reads outside the remote-control set, and capable targets, are sent.
  await call('machine/status', {}, false);
  await call('session/steer', steer, true);
  expect(sent).toHaveLength(2);
});

it('protects feature requests and chunked results with workspace signatures and exact retained originals', async () => {
  const f = fixture();
  const input = {
    requestId: '77'.repeat(16),
    request: {
      workspaceId: f.workspaceId,
      machineId: f.machineId,
      method: 'code-collab/open-text' as const,
      params: { sessionId: f.input.sessionId, path: 'private.ts' },
    },
  };
  const original = await Effect.runPromise(f.sender.prepareFeature(input));
  expect(await Effect.runPromise(f.sender.prepareFeature(input))).toEqual(original);
  const opened = await Effect.runPromise(f.receiver.openFeature(f.machineId, original.frameHex));
  expect(opened?.input).toEqual(input);
  const result = { ok: false as const, error: 'SYNTHETIC_PRIVATE_FILE'.repeat(60_000) };
  const frames = await Effect.runPromise(
    f.receiver.sealFeatureResult(f.machineId, opened!, result)
  );
  expect(frames.length).toBeGreaterThan(1);
  let outcome;
  for (let index = 0; index < frames.length; index++) {
    const frame = frames[index];
    if (!frame) throw new Error('missing response');
    expect(frame.length).toBeLessThanOrEqual(1048576);
    expect(Buffer.from(frame).includes(Buffer.from('SYNTHETIC_PRIVATE_FILE'))).toBe(false);
    outcome = await Effect.runPromise(
      f.sender.acceptFeatureResponse(input, Buffer.from(frame).toString('hex'))
    );
    if (index < frames.length - 1) expect(outcome).toBeNull();
  }
  expect(outcome).toEqual(result);
  await expect(
    Effect.runPromise(
      f.sender.prepareFeature({
        ...input,
        request: {
          ...input.request,
          method: 'file/resolve-local',
        },
      } as never)
    )
  ).rejects.toThrow();
  await expect(
    Effect.runPromise(
      f.sender.prepareFeature({
        ...input,
        request: {
          ...input.request,
          params: { ...input.request.params, path: 'changed.ts' },
        },
      })
    )
  ).rejects.toThrow('intent_conflict');
});

it.each([true, false])('classifies diff reads; refuses Guest saves (guest=%s)', async (guest) => {
  const f = encryptedRpcFixture({ guest });
  fixtures.push(f);
  const requests = [
    {
      method: 'code-collab/open-diff-manifest' as const,
      params: { sessionId: f.input.sessionId, path: 'private.ts' },
    },
    {
      method: 'code-collab/read-blob' as const,
      params: {
        sessionId: f.input.sessionId,
        key: `sha256:${'1'.repeat(64)}`,
        offset: 0,
        length: 3,
      },
    },
  ];
  for (const [index, request] of requests.entries()) {
    const input = {
      requestId: (index + 40).toString(16).padStart(32, '0'),
      request: { workspaceId: f.workspaceId, machineId: f.machineId, ...request },
    };
    const original = await Effect.runPromise(f.sender.prepareFeature(input));
    const opened = await Effect.runPromise(f.receiver.openFeature(f.machineId, original.frameHex));
    expect(opened?.input).toEqual(input);
    if (!opened) throw new Error('Missing diff read.');
    const outcome = {
      ok: true as const,
      result:
        index === 0
          ? { status: 'ok' as const, entries: [], nextCursor: null }
          : {
              offset: 0,
              length: 3,
              totalBytes: 3,
              encoding: 'gzip-base64' as const,
              data: 'UFJJVkFURV9ESUZG',
            },
    };
    const frames = await Effect.runPromise(
      f.receiver.sealFeatureResult(f.machineId, opened, outcome)
    );
    expect(
      await Effect.runPromise(
        f.sender.acceptFeatureResponse(input, Buffer.from(frames[0]!).toString('hex'))
      )
    ).toEqual(outcome);
  }
  if (guest)
    await expect(
      Effect.runPromise(
        f.sender.prepareFeature({
          requestId: 'ab'.repeat(16),
          request: {
            workspaceId: f.workspaceId,
            machineId: f.machineId,
            method: 'code-collab/save-text',
            params: {
              sessionId: f.input.sessionId,
              requestedByUserId: 'guest',
              path: 'private.ts',
              baseDigest: `sha256:${'1'.repeat(64)}`,
              text: { encoding: 'plain', text: 'write', rawBytes: 5 },
            },
          },
        })
      )
    ).rejects.toThrow();
});

it('reassembles a large save from signed chunks and rejects a response from another request', async () => {
  const f = fixture();
  const text = 'SYNTHETIC_LARGE_SAVE_'.repeat(80_000);
  const input = {
    requestId: '66'.repeat(16),
    request: {
      workspaceId: f.workspaceId,
      machineId: f.machineId,
      method: 'code-collab/save-text' as const,
      params: {
        sessionId: f.input.sessionId,
        requestedByUserId: 'owner',
        path: 'private.ts',
        baseDigest: 'sha256:' + '11'.repeat(32),
        text: { encoding: 'plain' as const, text, rawBytes: text.length },
      },
    },
  };
  const original = await Effect.runPromise(f.sender.prepareFeature(input));
  expect(original.frames!.length).toBeGreaterThan(1);
  let opened;
  for (const frame of [...original.frames!].reverse()) {
    opened = await Effect.runPromise(f.receiver.openFeature(f.machineId, frame));
  }
  expect(opened?.input).toEqual(input);
  const frames = await Effect.runPromise(
    f.receiver.sealFeatureResult(f.machineId, opened!, { ok: false, error: 'synthetic outcome' })
  );
  const changed = { ...input, requestId: '88'.repeat(16) };
  await Effect.runPromise(f.sender.prepareFeature(changed));
  await expect(
    Effect.runPromise(
      f.sender.acceptFeatureResponse(changed, Buffer.from(frames[0]!).toString('hex'))
    )
  ).rejects.toThrow('response_binding');
  const reopened = f.native('owner');
  expect(await Effect.runPromise(reopened.prepareFeature(input))).toEqual(original);
  expect(readFileSync(join(f.directory, 'owner.sqlite')).includes(Buffer.from(text))).toBe(false);
});

it.each([-600_000, -300_000, 300_000, 600_000])(
  'round-trips encrypted file/history reads and writes with sender clock offset %i ms',
  async (offset) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = 10_000_000;
    vi.setSystemTime(now);
    const f = fixture();
    try {
      const requests = [
        {
          method: 'file/preview' as const,
          params: { v: 3 as const, sessionId: f.input.sessionId, path: 'private.ts' },
        },
        {
          method: 'code-collab/open-text' as const,
          params: { sessionId: f.input.sessionId, path: 'private.ts' },
        },
        {
          method: 'session/history-read' as const,
          params: { sessionId: f.input.sessionId, query: { kind: 'readMetadata' as const } },
        },
        {
          method: 'code-collab/save-text' as const,
          params: {
            sessionId: f.input.sessionId,
            requestedByUserId: 'owner',
            path: 'private.ts',
            baseDigest: `sha256:${'11'.repeat(32)}`,
            text: { encoding: 'plain' as const, text: 'saved', rawBytes: 5 },
          },
        },
      ];
      for (const [index, request] of requests.entries()) {
        const input = E2eeFeatureInputSchema.parse({
          requestId: (index + 100).toString(16).padStart(32, '0'),
          request: { workspaceId: f.workspaceId, machineId: f.machineId, ...request },
        });
        vi.setSystemTime(now + offset);
        const original = await Effect.runPromise(f.sender.prepareFeature(input));
        vi.setSystemTime(now);
        const opened = await Effect.runPromise(
          f.receiver.openFeature(f.machineId, original.frameHex)
        );
        expect(opened?.input).toEqual(input);
        if (!opened) throw new Error('missing feature request');
        expect(opened.expiresAt).toBeGreaterThan(now);
        const text = { encoding: 'plain' as const, text: 'saved', rawBytes: 5 };
        const file = {
          status: 'ok' as const,
          path: 'private.ts',
          digest: `sha256:${'11'.repeat(32)}`,
        };
        const result = LocalMachineRpcResponseSchema.parse({
          ok: true,
          result:
            request.method === 'session/history-read'
              ? {
                  type: 'session/history-read_response',
                  sessionId: f.input.sessionId,
                  success: true,
                  result: { title: 'Synthetic session' },
                  historyRevision: 1,
                  historyCount: 0,
                }
              : request.method === 'file/preview'
                ? {
                    ...file,
                    v: 3,
                    kind: 'text',
                    content: { ...text, encoding: 'utf8-plain' },
                    sizeBytes: 5,
                  }
                : request.method === 'code-collab/open-text'
                  ? { ...file, text }
                  : { ...file, rawBytes: 5 },
        });
        const frames = await Effect.runPromise(
          f.receiver.sealFeatureResult(f.machineId, opened, result)
        );
        vi.setSystemTime(now + offset);
        expect(
          await Effect.runPromise(
            f.sender.acceptFeatureResponse(input, Buffer.from(frames[0]!).toString('hex'))
          )
        ).toEqual(result);
        expect(await Effect.runPromise(f.sender.prepareFeature(input))).toEqual(original);
      }
    } finally {
      vi.useRealTimers();
    }
  }
);

it('rejects feature deadlines beyond the clock skew budget', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const now = 10_000_000;
  vi.setSystemTime(now + 600_001);
  const f = fixture();
  try {
    const original = await Effect.runPromise(
      f.sender.prepareFeature({
        requestId: '98'.repeat(16),
        request: {
          workspaceId: f.workspaceId,
          machineId: f.machineId,
          method: 'code-collab/open-text',
          params: { sessionId: f.input.sessionId, path: 'private.ts' },
        },
      })
    );
    vi.setSystemTime(now);
    await expect(
      Effect.runPromise(f.receiver.openFeature(f.machineId, original.frameHex))
    ).rejects.toThrow('e2ee_feature_expiry');
  } finally {
    vi.useRealTimers();
  }
});

it('rejects expired feature requests before admitting even a single chunk', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(1000);
  const f = fixture();
  try {
    const original = await Effect.runPromise(
      f.sender.prepareFeature({
        requestId: '99'.repeat(16),
        request: {
          workspaceId: f.workspaceId,
          machineId: f.machineId,
          method: 'code-collab/open-text',
          params: { sessionId: f.input.sessionId, path: 'private.ts' },
        },
      })
    );
    vi.setSystemTime(original.expiresAt);
    await expect(
      Effect.runPromise(f.receiver.openFeature(f.machineId, original.frameHex))
    ).rejects.toThrow('e2ee_feature_expiry');
  } finally {
    vi.useRealTimers();
  }
});

it.each(['ios-simulator', 'android-emulator'] as const)(
  'retains and authenticates %s preview URLs only for the bound session',
  async (platform) => {
    const f = fixture();
    const input = E2eeFeatureInputSchema.parse({
      requestId: 'b'.repeat(32),
      request: {
        workspaceId: f.workspaceId,
        machineId: f.machineId,
        method: `${platform}/control`,
        params: {
          sessionId: f.input.sessionId,
          requestedByUserId: 'owner',
          command: { action: 'status' },
        },
      },
    });
    const prepared = await Effect.runPromise(f.sender.prepareFeature(input));
    const opened = await Effect.runPromise(f.receiver.openFeature(f.machineId, prepared.frameHex));
    if (!opened) throw new Error('missing signed preview request');
    expect(opened.input).toEqual(input);
    const result = LocalMachineRpcResponseSchema.parse({
      ok: true,
      result: {
        type: `${platform}/control_response`,
        sessionId: f.input.sessionId,
        success: true,
        preview: {
          operationId: 'operation',
          ...(platform === 'ios-simulator'
            ? { udid: '00000000-0000-4000-8000-000000000001' }
            : { id: 'Pixel_A' }),
          phase: 'ready',
          transport: 'remote',
          viewerUrl: 'https://preview.example.test/viewer#synthetic',
        },
      },
    });
    await expect(
      Effect.runPromise(
        f.receiver.sealFeatureResult(f.machineId, opened, {
          ok: true,
          result: {
            type: `${platform}/control_response`,
            sessionId: 'foreign-session',
            success: true,
          },
        } as never)
      )
    ).rejects.toThrow();
    const frames = await Effect.runPromise(
      f.receiver.sealFeatureResult(f.machineId, opened, result)
    );
    expect(
      await Effect.runPromise(
        f.sender.acceptFeatureResponse(input, Buffer.from(frames[0]!).toString('hex'))
      )
    ).toEqual(result);
    for (const options of [{ guest: true }, { teammate: true }]) {
      const refused = encryptedRpcFixture(options);
      fixtures.push(refused);
      const sender = options.teammate ? refused.native('teammate') : refused.sender;
      await expect(Effect.runPromise(sender.prepareFeature(input))).rejects.toThrow();
    }
  }
);

describe('cross-epoch RPC original self-healing and revocation preservation', () => {
  it('re-seals stale-epoch dispatch and feature originals on retry after epoch rotation, while rejecting revoked devices', async () => {
    const f = encryptedRpcFixture({ teammate: true });
    fixtures.push(f);
    const epochKeys = new Map<number, Uint8Array>([
      [0, copyEpochKeyBytes(f.ledger.secret)],
      [1, new Uint8Array(32).fill(0x55)],
    ]);
    const makeClient = (who: 'owner' | 'phone', filename: string) =>
      makeE2eeRpcNative({
        workspaceId: f.workspaceId,
        requesterDevice: Buffer.from(f.ledger[who].publicKey.toBytes()).toString('hex'),
        originals: new E2eeRpcOriginals(join(f.directory, `${filename}.sqlite`)),
        ledger: f.ledger.ledger,
        signIntent: () => {
          const current = f.ledger.view();
          return Effect.succeed({
            signerDeviceId: f.ledger[who].deviceId.toBytes(),
            ledgerPosition: current.length - 1,
            ledgerHead: current.head.toBytes(),
            signature: new Uint8Array(96).fill(1),
          });
        },
        binding: (resource) =>
          makeRealtimeContentBinding({
            genesis: f.ledger.context.genesis,
            resource,
            signer: f.ledger[who].ledgerSigner,
            ledger: f.ledger.ledger,
            readEpochKey: (epoch) =>
              Effect.sync(() =>
                Result.getOrThrow(Bytes.epochKey(new Uint8Array(epochKeys.get(epoch)!)))
              ),
          }),
      });

    const sender = makeClient('owner', 'epoch-sender');
    const receiver = makeClient('phone', 'epoch-receiver');
    const featureInput = {
      requestId: '99'.repeat(16),
      request: {
        workspaceId: f.workspaceId,
        machineId: f.machineId,
        method: 'machine/status' as const,
        params: {},
      },
    };

    try {
      const dispatch0 = await Effect.runPromise(sender.prepareDispatch(f.machineId, f.input));
      const opened0 = await Effect.runPromise(
        receiver.openDispatch(f.machineId, dispatch0.frameHex)
      );
      expect(opened0.epoch).toBe(0);
      const feature0 = await Effect.runPromise(sender.prepareFeature(featureInput));

      f.ledger.append([7, 1, new Uint8Array(32).fill(91), new Uint8Array(72).fill(92)]);

      const staleAckResult = await Effect.runPromise(
        Effect.result(receiver.sealAck(f.machineId, opened0, f.ack))
      );
      expect(Result.isFailure(staleAckResult)).toBe(true);
      expect(
        Result.isFailure(staleAckResult) && (staleAckResult.failure as { code?: unknown }).code
      ).toBe('epoch-mismatch');

      const [dispatch1a, dispatch1b] = await Promise.all([
        Effect.runPromise(sender.prepareDispatch(f.machineId, f.input)),
        Effect.runPromise(sender.prepareDispatch(f.machineId, f.input)),
      ]);
      expect(dispatch1a.frameHex).not.toBe(dispatch0.frameHex);
      expect(dispatch1b.frameHex).toBe(dispatch1a.frameHex);

      const opened1 = await Effect.runPromise(
        receiver.openDispatch(f.machineId, dispatch1a.frameHex)
      );
      expect(opened1.epoch).toBe(1);
      const ack1 = await Effect.runPromise(receiver.sealAck(f.machineId, opened1, f.ack));
      expect(
        await Effect.runPromise(
          sender.acceptResponse(f.machineId, f.input, Buffer.from(ack1).toString('hex'))
        )
      ).toEqual(f.ack);

      const feature1 = await Effect.runPromise(sender.prepareFeature(featureInput));
      expect(feature1.frameHex).not.toBe(feature0.frameHex);
      const openedFeature1 = await Effect.runPromise(
        receiver.openFeature(f.machineId, feature1.frameHex)
      );
      expect(openedFeature1?.epoch).toBe(1);

      f.ledger.append([5, f.ledger.phone.deviceId.toBytes()]);
      await expect(
        Effect.runPromise(receiver.prepareDispatch(f.machineId, f.input))
      ).rejects.toThrow('e2ee_device_revoked');
    } finally {
      await Effect.runPromise(sender.close());
      await Effect.runPromise(receiver.close());
    }
  });
});
