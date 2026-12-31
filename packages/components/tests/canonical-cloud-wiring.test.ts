// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
  CanonicalCloudRpcError,
  setCanonicalCloudTransport,
  type CanonicalAdmissionDecideParams,
  type CanonicalCloudTransport,
} from '../src/providers/canonical-cloud-registry';
import {
  auditLedgerViaCanonical,
  compareLedgerViaCanonical,
  reconnectWorkspaceViaCanonical,
  rejectMemberJoinViaCanonical,
  retryAuthViaCanonical,
  selectWorkspaceViaCanonical,
  tryCanonicalCloudOperation,
} from '../src/providers/cloud-platform-provider';

const GENESIS_HEX = 'ab'.repeat(32);

function makeTransport(overrides: Partial<CanonicalCloudTransport> = {}): CanonicalCloudTransport {
  const unsupported = async (): Promise<never> => {
    throw new CanonicalCloudRpcError('unsupported', 'not supported', { rpcCode: -32005 });
  };
  return {
    authStart: unsupported,
    authCancel: unsupported,
    authRetry: unsupported,
    authSignOut: unsupported,
    workspaceSelect: unsupported,
    workspaceCreate: unsupported,
    workspaceReconnect: unsupported,
    pairingStart: unsupported,
    admissionDecide: unsupported,
    machineResolveConflicts: unsupported,
    ledgerAudit: unsupported,
    ledgerCompare: unsupported,
    ...overrides,
  };
}

describe('canonical cloud wiring helpers', () => {
  afterEach(() => {
    setCanonicalCloudTransport(null);
  });

  it('calls fallback directly when no canonical transport is registered', async () => {
    let fallbackCalls = 0;
    const result = await tryCanonicalCloudOperation(
      async () => {
        throw new Error('should not be called');
      },
      async () => {
        fallbackCalls += 1;
        return 'legacy-result';
      }
    );
    expect(result).toBe('legacy-result');
    expect(fallbackCalls).toBe(1);
  });

  it('falls back only for explicit unsupported errors and never for unconfirmed/catchingUp -32005', async () => {
    const unsupportedErrors: unknown[] = [
      new CanonicalCloudRpcError('unsupported', 'unsupported'),
      new CanonicalCloudRpcError('unsupported', 'method not found', { rpcCode: -32601 }),
      { code: -32601, message: 'Method not found' },
      { code: -32005, message: 'Capability unavailable' },
      { code: -32005, data: { code: 'unsupported' } },
    ];

    for (const err of unsupportedErrors) {
      let fallbackCalls = 0;
      setCanonicalCloudTransport(
        makeTransport({
          workspaceSelect: async () => {
            throw err;
          },
        })
      );
      const result = await selectWorkspaceViaCanonical({ workspaceId: 'ws-1' }, async () => {
        fallbackCalls += 1;
        return 'fallback-ok';
      });
      expect(result).toBe('fallback-ok');
      expect(fallbackCalls).toBe(1);
    }

    const nonUnsupportedErrors: unknown[] = [
      new CanonicalCloudRpcError('unauthorized', 'denied', { rpcCode: -32001 }),
      new CanonicalCloudRpcError('stale', 'stale version', { rpcCode: -32009 }),
      new CanonicalCloudRpcError('invalidRequest', 'bad params', { rpcCode: -32602 }),
      new CanonicalCloudRpcError('unconfirmed', 'timeout', { rpcCode: -32005 }),
      new CanonicalCloudRpcError('catchingUp', 'syncing', { rpcCode: -32005 }),
      new CanonicalCloudRpcError('closed', 'disposed'),
      new CanonicalCloudRpcError('busy', 'busy'),
    ];

    for (const err of nonUnsupportedErrors) {
      let fallbackCalls = 0;
      setCanonicalCloudTransport(
        makeTransport({
          workspaceSelect: async () => {
            throw err;
          },
        })
      );
      await expect(
        selectWorkspaceViaCanonical({ workspaceId: 'ws-1' }, async () => {
          fallbackCalls += 1;
          return 'must-not-run';
        })
      ).rejects.toBe(err);
      expect(fallbackCalls).toBe(0);
    }
  });

  it('rejectMemberJoinViaCanonical routes pinned rejections through admission/decide and validates reply', async () => {
    const received: CanonicalAdmissionDecideParams[] = [];
    setCanonicalCloudTransport(
      makeTransport({
        admissionDecide: async (params) => {
          received.push(params);
          return {
            workspaceId: params.workspaceId,
            requestId: params.requestId,
            decision: 'reject',
            admitted: false,
            keyDelivery: 'notApplicable',
          };
        },
      })
    );

    let fallbackCalls = 0;
    const ok = await rejectMemberJoinViaCanonical(
      {
        workspaceId: 'ws-e2ee',
        requestId: 'req-42',
        deviceId: 'dev-7',
        observedKeyPackageVersion: 'kp-v3',
      },
      async () => {
        fallbackCalls += 1;
        return { state: 'rejected' };
      }
    );
    expect(ok).toEqual({ state: 'rejected' });
    expect(fallbackCalls).toBe(0);
    expect(received).toEqual([
      {
        workspaceId: 'ws-e2ee',
        requestId: 'req-42',
        deviceId: 'dev-7',
        observedKeyPackageVersion: 'kp-v3',
        decision: 'reject',
      },
    ]);

    // Missing or whitespace-only pinning fields go straight to fallback without fabricating IDs.
    const unpinned = await rejectMemberJoinViaCanonical(
      { workspaceId: 'ws-e2ee', requestId: 'req-43', deviceId: '   ' },
      async () => {
        fallbackCalls += 1;
        return { state: 'rejected' };
      }
    );
    expect(unpinned).toEqual({ state: 'rejected' });
    expect(fallbackCalls).toBe(1);
    expect(received).toHaveLength(1);

    // Mismatched or admitted canonical reply fails closed without falling back to legacy.
    setCanonicalCloudTransport(
      makeTransport({
        admissionDecide: async (params) => ({
          workspaceId: params.workspaceId,
          requestId: params.requestId,
          decision: 'reject',
          admitted: true,
          keyDelivery: 'notApplicable',
        }),
      })
    );
    await expect(
      rejectMemberJoinViaCanonical(
        {
          workspaceId: 'ws-e2ee',
          requestId: 'req-44',
          deviceId: 'dev-7',
          observedKeyPackageVersion: 'kp-v3',
        },
        async () => {
          fallbackCalls += 1;
          return { state: 'rejected' };
        }
      )
    ).rejects.toThrow('e2ee_admission_reject_unconfirmed');
    expect(fallbackCalls).toBe(1);
  });

  it('rejectMemberJoinViaCanonical falls back on unsupported and propagates unauthorized/stale/invalidRequest', async () => {
    setCanonicalCloudTransport(
      makeTransport({
        admissionDecide: async () => {
          throw new CanonicalCloudRpcError('unsupported', 'disabled', { rpcCode: -32005 });
        },
      })
    );
    let fallbackCalls = 0;
    expect(
      await rejectMemberJoinViaCanonical(
        {
          workspaceId: 'ws-e2ee',
          requestId: 'req-1',
          deviceId: 'dev-1',
          observedKeyPackageVersion: 'kp-1',
        },
        async () => {
          fallbackCalls += 1;
          return { state: 'rejected' };
        }
      )
    ).toEqual({ state: 'rejected' });
    expect(fallbackCalls).toBe(1);

    for (const code of ['unauthorized', 'stale', 'invalidRequest'] as const) {
      setCanonicalCloudTransport(
        makeTransport({
          admissionDecide: async () => {
            throw new CanonicalCloudRpcError(code, `err-${code}`);
          },
        })
      );
      await expect(
        rejectMemberJoinViaCanonical(
          {
            workspaceId: 'ws-e2ee',
            requestId: 'req-2',
            deviceId: 'dev-1',
            observedKeyPackageVersion: 'kp-1',
          },
          async () => {
            fallbackCalls += 1;
            return { state: 'rejected' };
          }
        )
      ).rejects.toMatchObject({ code });
      expect(fallbackCalls).toBe(1);
    }
  });

  it('wires workspaceReconnect, authRetry, ledgerAudit, and ledgerCompare with fail-closed fallback', async () => {
    setCanonicalCloudTransport(
      makeTransport({
        workspaceReconnect: async ({ workspaceId }) => ({
          workspaceId,
          result: 'joined',
          reason: 'alreadyConnecting',
        }),
        authRetry: async () => ({
          accountState: 'verified',
          cloudState: 'connected',
          directoryState: 'ready',
          verifiedAtMs: 1234,
        }),
        ledgerAudit: async ({ workspaceId }) => ({
          workspaceId,
          status: 'complete',
          verifiedPosition: 4,
          recordCount: 5,
          hasGaps: false,
          gapPositions: [],
          genesisHash: GENESIS_HEX,
        }),
        ledgerCompare: async ({ workspaceId, leftPosition, rightPosition }) => ({
          workspaceId,
          relationship: 'olderWithProvenPrefix',
          provenPrefixPosition: leftPosition,
          leftPosition,
          rightPosition,
        }),
      })
    );

    let fallbackCalls = 0;
    const legacy = async () => {
      fallbackCalls += 1;
      return 'legacy';
    };

    expect(await reconnectWorkspaceViaCanonical({ workspaceId: 'ws-1' }, legacy)).toEqual({
      workspaceId: 'ws-1',
      result: 'joined',
      reason: 'alreadyConnecting',
    });
    expect(await retryAuthViaCanonical({ accountGeneration: 2 }, legacy)).toEqual({
      accountState: 'verified',
      cloudState: 'connected',
      directoryState: 'ready',
      verifiedAtMs: 1234,
    });
    expect(
      await auditLedgerViaCanonical(
        { workspaceId: 'ws-1', scope: 'fromGenesis', expectedGenesisHash: GENESIS_HEX },
        legacy
      )
    ).toEqual({
      workspaceId: 'ws-1',
      status: 'complete',
      verifiedPosition: 4,
      recordCount: 5,
      hasGaps: false,
      gapPositions: [],
      genesisHash: GENESIS_HEX,
    });
    expect(
      await compareLedgerViaCanonical(
        { workspaceId: 'ws-1', leftPosition: 2, rightPosition: 4 },
        legacy
      )
    ).toEqual({
      workspaceId: 'ws-1',
      relationship: 'olderWithProvenPrefix',
      provenPrefixPosition: 2,
      leftPosition: 2,
      rightPosition: 4,
    });
    expect(fallbackCalls).toBe(0);

    // Unsupported falls back on each seam.
    setCanonicalCloudTransport(makeTransport());
    expect(await reconnectWorkspaceViaCanonical({ workspaceId: 'ws-1' }, legacy)).toBe('legacy');
    expect(await retryAuthViaCanonical(undefined, legacy)).toBe('legacy');
    expect(await auditLedgerViaCanonical({ workspaceId: 'ws-1' }, legacy)).toBe('legacy');
    expect(
      await compareLedgerViaCanonical(
        { workspaceId: 'ws-1', leftPosition: 1, rightPosition: 2 },
        legacy
      )
    ).toBe('legacy');
    expect(fallbackCalls).toBe(4);

    // Non-unsupported propagates without calling legacy.
    setCanonicalCloudTransport(
      makeTransport({
        workspaceReconnect: async () => {
          throw new CanonicalCloudRpcError('unauthorized', 'denied');
        },
        authRetry: async () => {
          throw new CanonicalCloudRpcError('stale', 'stale');
        },
        ledgerAudit: async () => {
          throw new CanonicalCloudRpcError('invalidRequest', 'bad');
        },
        ledgerCompare: async () => {
          throw new CanonicalCloudRpcError('stale', 'mismatch');
        },
      })
    );
    await expect(
      reconnectWorkspaceViaCanonical({ workspaceId: 'ws-1' }, legacy)
    ).rejects.toMatchObject({
      code: 'unauthorized',
    });
    await expect(retryAuthViaCanonical(undefined, legacy)).rejects.toMatchObject({
      code: 'stale',
    });
    await expect(auditLedgerViaCanonical({ workspaceId: 'ws-1' }, legacy)).rejects.toMatchObject({
      code: 'invalidRequest',
    });
    await expect(
      compareLedgerViaCanonical({ workspaceId: 'ws-1', leftPosition: 1, rightPosition: 2 }, legacy)
    ).rejects.toMatchObject({ code: 'stale' });
    expect(fallbackCalls).toBe(4);
  });
});
