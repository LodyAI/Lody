import { describe, expect, it } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { Effect, Result } from 'effect';
import { LoroDoc, LoroMap } from 'loro-crdt';
import {
  Bytes,
  decodeCbor,
  executionIntentBytes,
  makeDeviceKeySigner,
  signExecutionIntent,
} from '@lody/e2ee-core/protocol';
import { deriveXWingPublicKey } from '../../../packages/e2ee-core/src/internal/crypto/xwing';
import { E2EE_INTENT_KIND, encodeE2eeIntentRecord, turnExecutionDigest } from '@lody/shared';
import { makeVerifiedExecutionIntent } from '../src/lib/e2ee/execution-intent-verification';

const genesis = Result.getOrThrow(Bytes.genesisHash(new Uint8Array(32).fill(0x11)));
const ledgerHead = Result.getOrThrow(Bytes.recordHash(new Uint8Array(32).fill(0x22)));
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const makeDevice = async (seedByte: number) => {
  const { publicKey } = generateKeyPairSync('ed25519');
  const raw = new Uint8Array(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
  const signer = await Effect.runPromise(
    Effect.scoped(
      makeDeviceKeySigner({
        signatureSeed: new Uint8Array(32).fill(seedByte),
        encryptionPublicKey: deriveXWingPublicKey(new Uint8Array(32).fill(seedByte + 1))!,
        transportPublicKey: raw,
      })
    )
  );
  // Keep a live signer for the duration of the test file.
  const opened = await Effect.runPromise(
    Effect.gen(function* () {
      const { openDeviceKeySigner } = yield* Effect.promise(
        () => import('../../../packages/e2ee-core/src/internal/crypto/device-signer')
      );
      return yield* openDeviceKeySigner({
        signatureSeed: new Uint8Array(32).fill(seedByte),
        encryptionPublicKey: deriveXWingPublicKey(new Uint8Array(32).fill(seedByte + 1))!,
        transportPublicKey: raw,
      });
    })
  );
  void signer;
  return {
    publicKey: Result.getOrThrow(Bytes.signingPublicKey(raw)),
    deviceId: opened.signer.deviceId,
    ledgerSigner: opened.signer,
  };
};
const [machine, member, outsider] = await Promise.all([
  makeDevice(11),
  makeDevice(22),
  makeDevice(33),
]);
const config = { prompt: 'Synthetic member input', cliType: 'builtin', agentType: 'codex' };
const intent = {
  workspaceId: 'workspace',
  sessionId: 'session',
  userTurnId: 'turn',
  inputConfig: config,
};

const signRow = async (
  signer: Awaited<ReturnType<typeof makeDevice>>,
  overrides: { targetMachineId?: string; inputConfig?: unknown; ledgerPosition?: number } = {}
) => {
  const ledgerPosition = overrides.ledgerPosition ?? 3;
  return encodeE2eeIntentRecord({
    kind: E2EE_INTENT_KIND.memberInput,
    signerDeviceId: signer.deviceId,
    ledgerPosition,
    ledgerHead: ledgerHead.toBytes(),
    signature: await Effect.runPromise(
      signExecutionIntent({
        kind: E2EE_INTENT_KIND.memberInput,
        genesis,
        workspaceId: 'workspace',
        targetMachineId: overrides.targetMachineId ?? 'machine',
        scope: 'session',
        messageId: 'turn',
        contentDigest: Buffer.from(
          turnExecutionDigest({ inputConfig: overrides.inputConfig ?? config })!,
          'hex'
        ),
        ledgerPosition,
        ledgerHead,
        signer: signer.ledgerSigner,
      })
    ),
  });
};

const documentWith = (row: Record<string, unknown>) => {
  const doc = new LoroDoc();
  const map = doc.getList('history').insertContainer(0, new LoroMap());
  for (const [key, value] of Object.entries({
    id: 'turn',
    role: 'user',
    inputConfig: config,
    ...row,
  }))
    map.set(key, value);
  doc.commit();
  return doc;
};

const verifier = (options: { members?: boolean; refresh?: 'ok' | 'down' } = {}) => {
  let refreshed = 0;
  const devices = new Map([
    [
      hex(machine.deviceId),
      {
        machineId: 'machine',
        keyBundle: machine.ledgerSigner.keyBundle,
        membershipId: { toBytes: () => Uint8Array.of(1) },
      },
    ],
    [
      hex(member.deviceId),
      {
        keyBundle: member.ledgerSigner.keyBundle,
        membershipId: { toBytes: () => Uint8Array.of(2) },
      },
    ],
  ]);
  const members = new Map([
    ...[['01', { userId: { toBytes: () => new Uint8Array(32).fill(0xaa) } }] as const],
    ...(options.members === false
      ? []
      : [['02', { userId: { toBytes: () => new Uint8Array(32).fill(0xcc) } }] as const]),
  ]);
  const resolve = makeVerifiedExecutionIntent({
    workspaceId: 'workspace',
    genesis,
    selfDevice: hex(machine.publicKey.toBytes()),
    isClosed: () => false,
    readIncoming: () => Effect.succeed(undefined),
    openDispatch: () => Effect.die('no realtime request'),
    ledger: () =>
      Effect.succeed({
        inspectState: () => ({
          devices,
          members,
        }),
      }),
    refreshLedger: Effect.suspend(() => {
      refreshed += 1;
      return options.refresh === 'down' ? Effect.fail(new Error('unavailable')) : Effect.void;
    }),
  });
  return { resolve, refreshed: () => refreshed };
};

describe('encrypted execution intent verification', () => {
  it('runs a turn as the device that signed it, even from a snapshot', async () => {
    const doc = documentWith({ e2eeIntent: await signRow(member), userId: 'display-only' });
    const snapshot = new LoroDoc();
    snapshot.import(doc.export({ mode: 'snapshot' }));
    for (const source of [doc, snapshot])
      expect(await Effect.runPromise(verifier().resolve(intent, source))).toEqual({
        requesterDevice: hex(member.publicKey.toBytes()),
        requesterCryptoUserId: 'cc'.repeat(32),
      });
  });

  it('checks a Roost user row and derivation origin against the current ledger', async () => {
    const row = {
      id: 'turn',
      role: 'user',
      e2eeIntent: await signRow(member),
      inputConfig: config,
    };
    const source = { readUserTurn: async (id: string) => (id === row.id ? row : undefined) };
    const check = (inputConfig: unknown, origin = false) =>
      Effect.runPromise(verifier().resolve({ ...intent, inputConfig }, source, { origin }));
    expect(await check(config)).toMatchObject({ requesterDevice: hex(member.publicKey.toBytes()) });
    expect(await check(undefined, true)).toMatchObject({
      requesterDevice: hex(member.publicKey.toBytes()),
    });
    expect(await check({ ...config, prompt: 'altered' })).toMatchObject({
      reason: 'e2ee_signature_invalid',
    });
    expect(
      await Effect.runPromise(verifier({ members: false }).resolve(intent, source))
    ).toMatchObject({ reason: 'e2ee_sender_not_authorized' });
    expect(
      await Effect.runPromise(
        verifier().resolve(intent, {
          readUserTurn: async () => ({ ...row, e2eeIntent: undefined }),
        })
      )
    ).toMatchObject({ reason: 'e2ee_signature_missing' });
  });

  it('refuses a missing, altered or misdirected signature with its own reason', async () => {
    const { resolve } = verifier();
    expect(await Effect.runPromise(resolve(intent, documentWith({})))).toEqual({
      state: 'refused',
      reason: 'e2ee_signature_missing',
    });
    const signed = documentWith({ e2eeIntent: await signRow(member) });
    expect(
      await Effect.runPromise(
        resolve({ ...intent, inputConfig: { ...config, modelId: 'other' } }, signed)
      )
    ).toEqual({ state: 'refused', reason: 'e2ee_signature_invalid' });
    const elsewhere = documentWith({
      e2eeIntent: await signRow(member, { targetMachineId: 'other' }),
    });
    expect(await Effect.runPromise(resolve(intent, elsewhere))).toEqual({
      state: 'refused',
      reason: 'e2ee_signature_invalid',
    });
  });

  it('refuses a signer outside the ledger only after a confirmed read, and waits otherwise', async () => {
    const doc = documentWith({ e2eeIntent: await signRow(outsider) });
    const confirmed = verifier();
    expect(await Effect.runPromise(confirmed.resolve(intent, doc))).toEqual({
      state: 'refused',
      reason: 'e2ee_sender_not_authorized',
    });
    expect(confirmed.refreshed()).toBe(1);
    const down = verifier({ refresh: 'down' });
    expect(await Effect.runPromise(down.resolve(intent, doc))).toEqual({
      state: 'pending-evidence',
    });
    const removed = verifier({ members: false });
    expect(
      await Effect.runPromise(
        removed.resolve(intent, documentWith({ e2eeIntent: await signRow(member) }))
      )
    ).toEqual({ state: 'refused', reason: 'e2ee_sender_not_authorized' });
  });

  it('refuses a derived input that this machine did not sign', async () => {
    const doc = documentWith({
      e2eeIntent: await signRow(member),
      derivedFrom: { sessionId: 'origin', userTurnId: 'origin-turn' },
    });
    expect(await Effect.runPromise(verifier().resolve(intent, doc))).toEqual({
      state: 'refused',
      reason: 'e2ee_signature_invalid',
    });
  });

  it('refuses conflicting ledger claims, continues on unknown claims, persists canonical signed-body evidence without plaintext, and requires execution authority before checking claims', async () => {
    const doc = documentWith({ e2eeIntent: await signRow(member, { ledgerPosition: 5 }) });
    let capturedEvidence: Uint8Array | undefined;
    let checkCalls = 0;
    const withClaim = (
      result:
        | { status: 'match' }
        | { status: 'unknown'; reason: 'behind' | 'before-anchor' | 'pending-verification' }
        | { status: 'conflict'; ownerMembership: boolean; halted: boolean },
      authorizeResult: { _tag: 'Authorized' } | { _tag: 'Denied'; reason: string } = {
        _tag: 'Authorized',
      }
    ) =>
      makeVerifiedExecutionIntent({
        workspaceId: 'workspace',
        genesis,
        selfDevice: hex(machine.publicKey.toBytes()),
        isClosed: () => false,
        readIncoming: () => Effect.succeed(null),
        openDispatch: () => Effect.fail(new Error('unexpected')),
        ledger: () =>
          Effect.succeed({
            inspectState: () => ({
              devices: new Map([
                [
                  hex(machine.deviceId),
                  {
                    machineId: 'machine',
                    keyBundle: machine.ledgerSigner.keyBundle,
                    membershipId: { toBytes: () => Uint8Array.of(1) },
                  },
                ],
                [
                  hex(member.deviceId),
                  {
                    keyBundle: member.ledgerSigner.keyBundle,
                    membershipId: { toBytes: () => Uint8Array.of(2) },
                  },
                ],
              ]),
              members: new Map([
                ['01', { userId: { toBytes: () => Uint8Array.of(10) } }],
                ['02', { userId: { toBytes: () => Uint8Array.of(20) } }],
              ]),
            }),
          }),
        refreshLedger: Effect.void,
        authorizeExecution: () => Effect.succeed(authorizeResult),
        checkLedgerClaim: (input) => {
          checkCalls += 1;
          capturedEvidence = input.evidence;
          return Effect.succeed(result);
        },
      });

    expect(
      await Effect.runPromise(
        withClaim({ status: 'conflict', ownerMembership: true, halted: true })(intent, doc)
      )
    ).toEqual({ state: 'refused', reason: 'e2ee_fork_halted' });

    const decodedEvidence = Result.getOrThrow(decodeCbor(capturedEvidence!));
    expect(Array.isArray(decodedEvidence) && decodedEvidence.length === 2).toBe(true);
    const expectedBody = Result.getOrThrow(
      executionIntentBytes({
        kind: E2EE_INTENT_KIND.memberInput,
        genesis,
        workspaceId: 'workspace',
        targetMachineId: 'machine',
        scope: 'session',
        messageId: 'turn',
        contentDigest: Buffer.from(turnExecutionDigest({ inputConfig: config })!, 'hex'),
        ledgerPosition: 5,
        ledgerHead,
      })
    );
    expect(Buffer.from((decodedEvidence as Uint8Array[])[0]!).equals(expectedBody)).toBe(true);
    expect((decodedEvidence as Uint8Array[])[1]!.byteLength).toBe(96);
    expect(Buffer.from(capturedEvidence!).toString('utf8')).not.toContain('Synthetic member input');

    expect(
      await Effect.runPromise(
        withClaim({ status: 'conflict', ownerMembership: false, halted: false })(intent, doc)
      )
    ).toEqual({ state: 'refused', reason: 'e2ee_ledger_fork_conflict' });

    expect(
      await Effect.runPromise(withClaim({ status: 'unknown', reason: 'behind' })(intent, doc))
    ).toEqual({
      requesterDevice: hex(member.publicKey.toBytes()),
      requesterCryptoUserId: '14',
    });

    expect(
      await Effect.runPromise(
        withClaim({ status: 'unknown', reason: 'before-anchor' })(intent, doc)
      )
    ).toEqual({
      requesterDevice: hex(member.publicKey.toBytes()),
      requesterCryptoUserId: '14',
    });

    checkCalls = 0;
    expect(
      await Effect.runPromise(
        withClaim(
          { status: 'conflict', ownerMembership: true, halted: true },
          { _tag: 'Denied', reason: 'not-authorized' }
        )(intent, doc)
      )
    ).toEqual({
      state: 'refused',
      reason: 'e2ee_sender_not_authorized',
    });
    expect(checkCalls).toBe(0);

    expect(
      await Effect.runPromise(
        withClaim(
          { status: 'conflict', ownerMembership: true, halted: true },
          { _tag: 'Denied', reason: 'unavailable' }
        )(intent, doc)
      )
    ).toEqual({
      state: 'pending-evidence',
    });
    expect(checkCalls).toBe(0);
  });
});
