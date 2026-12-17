import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { ContentError, inspectContentFrame } from '@lody/e2ee-core/protocol';
import type { CloudE2eePort } from '@lody/platform';
import { leaseE2eeIdentity } from '@lody/shared/node/e2ee-identity';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { CloudE2eeDeviceRevoked, CloudE2eeMemberRemoved } from '../cloud-e2ee-errors';
import { makeCliE2eeCustody } from './custody';
import { openCliE2eeWorkspaceLegacy, retainCliE2eeWorkspaceBinding } from './workspace-legacy';
import { execute, hex, noKeyring, page, setup } from '../../../tests/e2ee-runtime-helpers';
import {
  LEDGER_LOOKAHEAD_EPOCHS,
  RECEIVE_KEY_COOLDOWN_MS,
  makeContentLedgerCatchUp,
  type ContentKeyPendingState,
} from './content-ledger-catch-up';

const updateContext = {
  protocol: 'loro-streams-crdt-payload-protection',
  version: 2,
  kind: 'update_batch',
} as const;

const signerDeviceId = new Uint8Array(
  generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)
);

function makeWireFrame(epoch: number) {
  // v1 content wire layout:
  // [0]: version=1, [1..4]: uint32 BE epoch, [5..6]: docEpoch=0,
  // [7..38]: 32-byte signer deviceId, [39..62]: 24-byte nonce,
  // [63..78]: 16-byte AEAD tag/ciphertext, [79..174]: 96-byte P-384 signature.
  const buf = new Uint8Array(175);
  buf[0] = 1;
  new DataView(buf.buffer).setUint32(1, epoch, false);
  buf.set(signerDeviceId, 7);
  buf.fill(0x22, 39, 63);
  buf.fill(0x33, 63, 79);
  buf.fill(0x44, 79, 175);
  return {
    context: updateContext,
    sealed: buf,
    header: new Uint8Array(),
    additionalData: new Uint8Array(),
  };
}

function classifyLag(
  currentEpoch: () => number,
  hasKey: (epoch: number) => boolean
): (epoch: number, unknownAuthority: boolean) => Promise<ContentKeyPendingState> {
  return async (epoch, unknownAuthority) => {
    const current = currentEpoch();
    if (
      epoch <= current + LEDGER_LOOKAHEAD_EPOCHS &&
      (epoch > current || (epoch === current && unknownAuthority))
    ) {
      return 'pending';
    }
    if (unknownAuthority || epoch > current) return false;
    return hasKey(epoch) ? 'installed' : 'pending';
  };
}

describe('CLI content ledger catch-up (skew-convex-slow parity)', () => {
  it('catches up bounded-lookahead epochs and unknown current-epoch authors via Effect.runPromise, then succeeds on retry', async () => {
    const sample = makeWireFrame(3);
    expect(inspectContentFrame(sample.sealed, 'doc-update')._tag).toBe('Success');

    let verifiedEpoch = 0;
    let deviceAdmitted = false;
    let targetEpochOnRefresh = 0;
    let catchUps = 0;

    const guard = makeContentLedgerCatchUp({
      isClosed: () => false,
      keyPending: classifyLag(
        () => verifiedEpoch,
        (e) => e <= verifiedEpoch
      ),
      catchUp: async () => {
        catchUps++;
        verifiedEpoch = targetEpochOnRefresh;
        deviceAdmitted = true;
      },
      cooldownMs: 0,
    });

    // 1. Newly admitted peer writes at epoch 0 before Convex ledger arrives (`unauthorized` via Effect.runPromise).
    const res0 = await guard.openWithCatchUp('loro', makeWireFrame(0), () =>
      Effect.runPromise(
        deviceAdmitted
          ? Effect.succeed('decrypted-epoch-0')
          : Effect.fail(new ContentError({ code: 'unauthorized' }))
      )
    );
    expect(res0).toBe('decrypted-epoch-0');
    expect(catchUps).toBe(1);

    // 2. Rotated peer writes at epoch 4 (at +4 lookahead boundary of verifiedEpoch=0) before ledger arrives.
    targetEpochOnRefresh = 4;
    const res4 = await guard.openWithCatchUp('loro', makeWireFrame(4), () =>
      Effect.runPromise(
        verifiedEpoch >= 4
          ? Effect.succeed('decrypted-epoch-4')
          : Effect.fail(new ContentError({ code: 'unauthorized' }))
      )
    );
    expect(res4).toBe('decrypted-epoch-4');
    expect(catchUps).toBe(2);
  });

  it('rejects far-future epochs (> current + 4) and non-authority errors without refreshing', async () => {
    let catchUps = 0;
    const guard = makeContentLedgerCatchUp({
      isClosed: () => false,
      keyPending: classifyLag(
        () => 1,
        () => true
      ),
      catchUp: async () => {
        catchUps++;
      },
      cooldownMs: 0,
    });

    // Epoch 6 is 5 ahead of verified epoch 1 -> rejected without network catch-up.
    await expect(
      guard.openWithCatchUp('loro', makeWireFrame(6), () =>
        Effect.runPromise(Effect.fail(new ContentError({ code: 'unauthorized' })))
      )
    ).rejects.toMatchObject({ code: 'unauthorized' });

    // Epoch 999_999 forged frame -> 0 catchUps.
    await expect(
      guard.openWithCatchUp('loro', makeWireFrame(999_999), () =>
        Effect.runPromise(Effect.fail(new ContentError({ code: 'unauthorized' })))
      )
    ).rejects.toMatchObject({ code: 'unauthorized' });

    // Signature/ciphertext corruption at current epoch -> 0 catchUps.
    await expect(
      guard.openWithCatchUp('loro', makeWireFrame(1), () =>
        Effect.runPromise(Effect.fail(new ContentError({ code: 'invalid-signature' })))
      )
    ).rejects.toMatchObject({ code: 'invalid-signature' });

    expect(catchUps).toBe(0);
  });

  it('spaces concurrent and rapid pending receptions to at most one refresh per 3s interval', async () => {
    vi.useFakeTimers();
    try {
      let caughtUp = false;
      const catchUp = vi.fn(async () => {});

      const guard = makeContentLedgerCatchUp({
        isClosed: () => false,
        keyPending: async () => 'pending',
        catchUp,
      });

      const attempt = () =>
        guard.openWithCatchUp('loro', makeWireFrame(1), async () => {
          if (!caughtUp) throw new ContentError({ code: 'missing-read-key' });
          return 'ok';
        });

      // First read triggers immediate catchUp #1, still missing key -> rejects.
      await expect(attempt()).rejects.toMatchObject({ code: 'missing-read-key' });
      expect(catchUp).toHaveBeenCalledTimes(1);

      // Three concurrent reads inside the 3s cooldown share a single spaced reception.
      const batch = [attempt(), attempt(), attempt()];
      await vi.advanceTimersByTimeAsync(RECEIVE_KEY_COOLDOWN_MS - 1);
      expect(catchUp).toHaveBeenCalledTimes(1);

      caughtUp = true;
      await vi.advanceTimersByTimeAsync(1);
      expect(await Promise.all(batch)).toEqual(['ok', 'ok', 'ok']);
      expect(catchUp).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries immediately without catchUp when key is already installed, and aborts wait on close', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      let catchUps = 0;
      const guard = makeContentLedgerCatchUp({
        isClosed: () => false,
        keyPending: async () => (calls === 1 ? 'installed' : 'pending'),
        catchUp: async () => {
          catchUps++;
        },
      });

      // 1. Key installed between initial failure and keyPending check -> immediate retry, 0 catchUps.
      const res = await guard.openWithCatchUp('loro', makeWireFrame(0), async () => {
        if (++calls === 1) throw new ContentError({ code: 'missing-read-key' });
        return 'fast-retry';
      });
      expect(res).toBe('fast-retry');
      expect(catchUps).toBe(0);

      // 2. Prime cooldown, then start another pending read and close() mid-cooldown.
      await expect(
        guard.openWithCatchUp('loro', makeWireFrame(1), async () => {
          throw new ContentError({ code: 'missing-read-key' });
        })
      ).rejects.toMatchObject({ code: 'missing-read-key' });
      expect(catchUps).toBe(1);

      const waiting = guard.openWithCatchUp('loro', makeWireFrame(1), async () => {
        throw new ContentError({ code: 'missing-read-key' });
      });
      const expectedAbort = expect(waiting).rejects.toThrow('e2ee_closed');
      await vi.advanceTimersByTimeAsync(10);
      guard.close();
      await expectedAbort;
      expect(catchUps).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('supports roost-update ledger catch-up and rejects snapshot frames on roost rooms fail-closed', async () => {
    const sample = makeWireFrame(2);
    expect(inspectContentFrame(sample.sealed, 'roost-update')._tag).toBe('Success');

    let verifiedEpoch = 0;
    let catchUps = 0;
    const guard = makeContentLedgerCatchUp({
      isClosed: () => false,
      keyPending: classifyLag(
        () => verifiedEpoch,
        (e) => e <= verifiedEpoch
      ),
      catchUp: async () => {
        catchUps++;
        verifiedEpoch = 2;
      },
      cooldownMs: 0,
    });

    const opened = await guard.openWithCatchUp('roost', sample, () =>
      Effect.runPromise(
        verifiedEpoch >= 2
          ? Effect.succeed('roost-epoch-2')
          : Effect.fail(new ContentError({ code: 'unauthorized' }))
      )
    );
    expect(opened).toBe('roost-epoch-2');
    expect(catchUps).toBe(1);

    const snapshotRequest = {
      ...sample,
      context: {
        protocol: 'loro-streams-crdt-payload-protection' as const,
        version: 2 as const,
        kind: 'snapshot' as const,
      },
    };
    await expect(
      guard.openWithCatchUp('roost', snapshotRequest, () =>
        Effect.runPromise(Effect.fail(new ContentError({ code: 'unauthorized' })))
      )
    ).rejects.toMatchObject({ code: 'unauthorized' });
    expect(catchUps).toBe(1);
  });

  it('keeps leaseE2eeIdentity held and skips roost wipe when onRemoved throws during removal or revocation', async () => {
    for (const kind of ['device-revoked', 'member-removed'] as const) {
      const directory = await mkdtemp(join(tmpdir(), `cli-e2ee-hold-lease-${kind}-`));
      vi.stubEnv('LODY_DATA_DIR', join(directory, 'profile'));
      const accountId = `hold-lease-${kind}`;
      const root = join(
        getLodyDataDir(),
        'e2ee',
        createHash('sha256').update(accountId).digest('hex'),
        'workspace'
      );
      let host: Awaited<ReturnType<typeof openCliE2eeWorkspaceLegacy>> | undefined;
      try {
        const fixture = await execute(setup(directory, 2, join(root, 'custody')));
        const binding = {
          workspaceId: 'workspace',
          genesisHash: hex(fixture.genesis.toBytes()),
          genesisRecordHex: hex(fixture.genesisRecord),
        };
        await retainCliE2eeWorkspaceBinding(accountId, binding);
        const key = await execute(
          Effect.gen(function* () {
            const custody = yield* makeCliE2eeCustody({
              directory: join(root, 'custody'),
              keyring: noKeyring,
            });
            return hex((yield* custody.openDevice(fixture.genesis)).publicKey.toBytes());
          })
        );
        await writeFile(
          join(root, 'activation.json'),
          JSON.stringify({ genesisHash: binding.genesisHash, signingPublicKey: key })
        );
        let revoked = false;
        const drainFailure = new Error(`unconfirmed-roost-drain-${kind}`);
        host = await openCliE2eeWorkspaceLegacy({
          accountId,
          ...binding,
          keyring: noKeyring,
          onUnavailable: () => {},
          onRemoved: async () => {
            throw drainFailure;
          },
          cloud: {
            getHistory: async () => {
              if (revoked) throw new Error('unauthorized');
              return page(fixture.records);
            },
            getContentToken: async () => {
              if (revoked) {
                throw kind === 'member-removed'
                  ? new CloudE2eeMemberRemoved()
                  : new CloudE2eeDeviceRevoked();
              }
              return {
                token: 'tok',
                expiresIn: 900,
                expiresAt: Date.now() + 900_000,
                gatewayBaseUrl: 'https://synthetic.invalid',
                bucketId: 'lody-ec',
              };
            },
            mailboxCall: async (method: string) => {
              if (method === 'fetch') return { items: [], next: null };
              throw new Error('unavailable');
            },
          } as unknown as CloudE2eePort,
        });
        await host.refresh();
        const connectionListeners = new Set<(state: string) => void>();
        let keyringInstalls = 0;
        let activeConnectionListeners = 0;
        const fakeClient = {
          createRoom: async () => {},
          flockBatch: async () => {},
          beginFlockChangesSubscription: () => ({
            handle: { release: async () => {} },
            ready: Promise.resolve(),
          }),
          registerAuthProvider: async () => {},
          configureRemote: async () => {},
          removeRemote: async () => {},
          dropNamespace: async () => {},
          setSnapshotPolicy: async () => {},
          setLiveTransport: async () => {},
          getRemoteStatus: async () => [],
          subscribeRemoteStatus: async () => ({ unsubscribe: async () => {} }),
          keyringConfigure: async () => {
            keyringInstalls += 1;
          },
          keyringAdmitDevices: async () => {},
          keyringInstallEpoch: async () => {},
          keyringSetSealEpoch: async () => {},
          keyringSetDeviceSigner: async () => {},
          keyringHoldSealing: async () => {},
          keyringReleaseSealing: async () => {},
          keyringRemoveSigner: async () => {},
          onConnectionStateChange: (listener: (state: string) => void) => {
            connectionListeners.add(listener);
            activeConnectionListeners += 1;
            return () => {
              if (connectionListeners.delete(listener)) activeConnectionListeners -= 1;
            };
          },
        };
        await host.attachNativeEngine(fakeClient as never, join(directory, 'native-engine'));
        const installsBeforeRemoval = keyringInstalls;
        expect(activeConnectionListeners).toBeGreaterThan(0);

        const roostFile = join(host.repositoryDirectory, 'roost', 'history.sqlite3');
        await mkdir(join(host.repositoryDirectory, 'roost'), { recursive: true });
        await writeFile(roostFile, 'synthetic-roost');

        revoked = true;
        await host.refresh();
        await expect(host.removalCleanup()).rejects.toBe(drainFailure);
        expect(host.isExecutionOpen()).toBe(false);
        expect(activeConnectionListeners).toBe(0);
        for (const listener of connectionListeners) listener('connected');
        await Promise.resolve();
        expect(keyringInstalls).toBe(installsBeforeRemoval);
        expect((await stat(roostFile)).isFile()).toBe(true);
        const receiptName = kind === 'device-revoked' ? 'revoked-device.json' : 'removed.json';
        expect(JSON.parse(await readFile(join(root, receiptName), 'utf8'))).toMatchObject({
          genesisHash: binding.genesisHash,
          signingPublicKey: key,
        });
        await expect(
          Effect.runPromise(Effect.scoped(leaseE2eeIdentity(root, true)))
        ).rejects.toThrow();

        await host.close();
        host = undefined;
        await Effect.runPromise(Effect.scoped(leaseE2eeIdentity(root, true)));
      } finally {
        await host?.close().catch(() => undefined);
        vi.unstubAllEnvs();
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  it('fires subscribeEpochReady when receiveKeys installs a missing key and when epochTransition advances to a new epoch', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cli-e2ee-epoch-ready-'));
    vi.stubEnv('LODY_DATA_DIR', join(directory, 'profile'));
    const accountId = 'epoch-ready-account';
    const root = join(
      getLodyDataDir(),
      'e2ee',
      createHash('sha256').update(accountId).digest('hex'),
      'workspace'
    );
    let host: Awaited<ReturnType<typeof openCliE2eeWorkspaceLegacy>> | undefined;
    try {
      const fixture = await execute(setup(directory, 2, join(root, 'custody'), true, true));
      const binding = {
        workspaceId: 'workspace',
        genesisHash: hex(fixture.genesis.toBytes()),
        genesisRecordHex: hex(fixture.genesisRecord),
      };
      await retainCliE2eeWorkspaceBinding(accountId, binding);
      const device = await execute(
        Effect.gen(function* () {
          const custody = yield* makeCliE2eeCustody({
            directory: join(root, 'custody'),
            keyring: noKeyring,
          });
          const opened = yield* custody.openDevice(fixture.genesis);
          return {
            transportKey: hex(opened.publicKey.toBytes()),
            deviceId: hex(opened.ledgerSigner.deviceId),
          };
        })
      );
      await writeFile(
        join(root, 'activation.json'),
        JSON.stringify({
          genesisHash: binding.genesisHash,
          signingPublicKey: device.transportKey,
        })
      );
      const epoch1Envelope = fixture.stagedGroup!.envelopes.find(
        (envelope) => envelope.recipient === device.deviceId
      )!.frame;
      let activeRecords = fixture.records;
      let mailboxItems: Array<{ sender: string; frameHex: string }> = [];
      host = await openCliE2eeWorkspaceLegacy({
        accountId,
        ...binding,
        keyring: noKeyring,
        onUnavailable: () => {},
        cloud: {
          getHistory: async () => page(activeRecords),
          getContentToken: async () => ({
            token: 'tok',
            expiresIn: 900,
            expiresAt: Date.now() + 900_000,
            gatewayBaseUrl: 'https://synthetic.invalid',
            bucketId: 'lody-ec',
          }),
          mailboxCall: async (method: string, input?: { slot?: Record<string, unknown> }) => {
            if (method === 'fetch') return { items: mailboxItems, next: null };
            if (method === 'status') {
              return { ...(input?.slot ?? {}), revision: 0, status: 'EnvelopeStored' };
            }
            if (method === 'report') return null;
            throw new Error(`unexpected mailbox method ${method}`);
          },
        } as unknown as CloudE2eePort,
      });
      await host.settleRefresh();
      let readyEvents = 0;
      const unsubscribe = host.subscribeEpochReady(() => {
        readyEvents += 1;
      });
      await host.refresh();
      expect(readyEvents).toBe(0);

      mailboxItems = [{ sender: fixture.senderDeviceId, frameHex: hex(fixture.frame) }];
      await host.refresh();
      expect((await host.status()).hasCurrentKey).toBe(true);
      expect(readyEvents).toBe(1);

      mailboxItems = [];
      await host.refresh();
      expect(readyEvents).toBe(1);

      activeRecords = [...fixture.records, ...fixture.rotationSuffix];
      await host.refresh();
      expect((await host.status()).epochPhase).toBe('waiting-key');
      expect(readyEvents).toBe(1);

      mailboxItems = [{ sender: fixture.senderDeviceId, frameHex: hex(epoch1Envelope) }];
      await host.refresh();
      expect(await host.status()).toMatchObject({
        epoch: 1,
        hasCurrentKey: true,
        epochPhase: 'ready',
      });
      expect(readyEvents).toBe(2);

      unsubscribe();
      await host.close();
      host = undefined;
    } finally {
      await host?.close().catch(() => undefined);
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('wipes native namespace and retires writer on member-removed and device-revoked even after detachNativeEngine()', async () => {
    for (const kind of [
      'member-removed',
      'device-revoked',
      'device-revoked-unconfigured',
    ] as const) {
      const directory = await mkdtemp(join(tmpdir(), `cli-e2ee-detached-wipe-${kind}-`));
      vi.stubEnv('LODY_DATA_DIR', join(directory, 'profile'));
      const accountId = `detached-wipe-account-${kind}`;
      const root = join(
        getLodyDataDir(),
        'e2ee',
        createHash('sha256').update(accountId).digest('hex'),
        `ws-detached-wipe-${kind}`
      );
      let host: Awaited<ReturnType<typeof openCliE2eeWorkspaceLegacy>> | undefined;
      try {
        const fixture = await execute(setup(directory, 2, join(root, 'custody')));
        const binding = {
          workspaceId: `ws-detached-wipe-${kind}`,
          genesisHash: hex(fixture.genesis.toBytes()),
          genesisRecordHex: hex(fixture.genesisRecord),
        };
        await retainCliE2eeWorkspaceBinding(accountId, binding);
        const key = await execute(
          Effect.gen(function* () {
            const custody = yield* makeCliE2eeCustody({
              directory: join(root, 'custody'),
              keyring: noKeyring,
            });
            return hex((yield* custody.openDevice(fixture.genesis)).publicKey.toBytes());
          })
        );
        await writeFile(
          join(root, 'activation.json'),
          JSON.stringify({ genesisHash: binding.genesisHash, signingPublicKey: key })
        );
        let revoked = false;
        host = await openCliE2eeWorkspaceLegacy({
          accountId,
          ...binding,
          keyring: noKeyring,
          onUnavailable: () => {},
          onRemoved: async () => {},
          cloud: {
            getHistory: async () => {
              if (revoked) throw new Error('unauthorized');
              return page(fixture.records);
            },
            getContentToken: async () => {
              if (revoked) {
                throw kind === 'member-removed'
                  ? new CloudE2eeMemberRemoved()
                  : new CloudE2eeDeviceRevoked();
              }
              return {
                token: 'tok',
                expiresIn: 900,
                expiresAt: Date.now() + 900_000,
                gatewayBaseUrl: 'https://synthetic.invalid',
                bucketId: 'lody-ec',
              };
            },
            mailboxCall: async (method: string) => {
              if (method === 'fetch') return { items: [], next: null };
              throw new Error('unavailable');
            },
          } as unknown as CloudE2eePort,
        });
        await host.refresh();

        let dropCount = 0;
        let retireCount = 0;
        let keyringInstalls = 0;
        const nativeDir = join(directory, 'native-engine');
        const fakeClient = {
          connectionState: 'connected',
          createRoom: async () => {},
          flockBatch: async () => {},
          beginFlockChangesSubscription: () => ({
            handle: { release: async () => {} },
            ready: Promise.resolve(),
          }),
          registerAuthProvider: async () => {},
          configureRemote: async () => {},
          removeRemote: async () => {},
          dropNamespace: async () => {
            dropCount += 1;
          },
          setSnapshotPolicy: async () => {},
          setLiveTransport: async () => {},
          getRemoteStatus: async () => [],
          subscribeRemoteStatus: async () => ({ unsubscribe: async () => {} }),
          keyringConfigure: async () => {
            keyringInstalls += 1;
          },
          keyringAdmitDevices: async () => {},
          keyringInstallEpoch: async () => {},
          keyringSetSealEpoch: async () => {},
          keyringSetDeviceSigner: async () => {},
          keyringHoldSealing: async () => {
            if (kind === 'device-revoked-unconfigured') {
              throw Object.assign(new Error('unconfigured namespace'), {
                name: 'RepoRpcError',
                code: 'protection_blocked',
              });
            }
          },
          keyringReleaseSealing: async () => {},
          keyringRemoveSigner: async () => {
            retireCount += 1;
          },
          onConnectionStateChange: () => () => {},
        };

        await host.attachNativeEngine(fakeClient as never, nativeDir);
        const installsBeforeDetach = keyringInstalls;
        host.detachNativeEngine();

        // Subsequent background refresh on the deferred legacy run must NOT touch the detached handle.
        await host.refresh();
        expect(keyringInstalls).toBe(installsBeforeDetach);

        // Triggering removal / revocation after detach MUST still wipe the native namespace
        // (and treat unconfigured-namespace protection_blocked during detached retireWriter as already retired).
        revoked = true;
        await host.refresh();
        await host.removalCleanup();
        expect(dropCount).toBe(1);
        if (kind === 'device-revoked') {
          expect(retireCount).toBeGreaterThanOrEqual(1);
        }
        host = undefined;
      } finally {
        await host?.close().catch(() => undefined);
        vi.unstubAllEnvs();
        await rm(directory, { recursive: true, force: true });
      }
    }
  });
});
