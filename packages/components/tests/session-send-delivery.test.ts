import { afterEach, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import {
  RoostCloudHistoryRequestError,
  getSessionRoomId,
  type MachineId,
  type SessionHistory,
  type SessionId,
} from '@lody/shared';
import {
  activateUserTurn,
  dispatchUserTurn,
  e2eeSendErrorKey,
  prepareSignedIntent,
  steerUserTurn,
  writeUserTurn,
  type SessionSendRuntime,
} from '../src/lib/session-send-delivery';
import { SessionInputNotSentError } from '../src/lib/session-accepted-inputs';
import { createEncryptedDispatchLegacy } from '../src/providers/encrypted-dispatch-legacy';

afterEach(() => {
  vi.restoreAllMocks();
});

function makeRuntime(prepareError: unknown): SessionSendRuntime {
  return {
    contentMode: 'e2ee',
    repo: {
      getDocMeta: async () => ({
        meta: { id: 'sess-1', machineId: 'machine-1' },
      }),
    },
    writer: {} as SessionSendRuntime['writer'],
    sendResources: {} as SessionSendRuntime['sendResources'],
    requestSessionDispatchTurn: async () => null,
    requestSessionSteer: async () => null,
    prepareEncryptedDispatch: async () => {
      throw prepareError;
    },
  } as unknown as SessionSendRuntime;
}

describe('prepareSignedIntent error classification', () => {
  it.each([
    { code: 'epoch-mismatch' },
    { code: 'e2ee_epoch_mismatch' },
    { code: 'stale-epoch' },
    new Error('e2ee_epoch_mismatch'),
  ])('maps transient epoch mismatch %j to e2eeNotReady instead of e2eeRevoked', async (err) => {
    const spy = vi.spyOn(i18next, 't').mockImplementation((key) => String(key));
    const runtime = makeRuntime(err);
    await expect(
      prepareSignedIntent(runtime, 'sess-1' as SessionId, {
        id: 'turn-1',
        userId: 'user-1',
        timestamp: '2026-11-26T00:00:00.000Z',
        machineId: 'machine-1' as MachineId,
        inputConfig: {
          cliType: 'builtin',
          agentType: 'codex',
          inputBlocks: [{ type: 'text', text: 'hello' }],
        },
      })
    ).rejects.toEqual(new SessionInputNotSentError('sessions.sendError.e2eeNotReady'));
    expect(spy).toHaveBeenCalledWith('sessions.sendError.e2eeNotReady');
    expect(getSessionRoomId('sess-1' as SessionId)).toBeTruthy();
  });

  it.each([
    { code: 'sealing-held' },
    { code: 'sealing_held' },
    { code: 'e2ee_sealing_held' },
    new Error('e2ee_sealing_held'),
    new Error('e2ee_sealing_held:epoch=1'),
    { code: 'key-pending' },
    new Error("Error invoking remote method 'e2ee.openContent': Error: e2ee_key-pending"),
    { code: 'keys-unavailable' },
    { code: 'key_unavailable' },
    { code: 'key-update-required' },
    new Error("Error invoking remote method 'e2ee.seal': Error: e2ee_key-update-required"),
    'e2ee_sealing_held',
  ])('maps key-wait / sealing-held failure %j to e2eeSealingHeld', async (err) => {
    const spy = vi.spyOn(i18next, 't').mockImplementation((key) => String(key));
    expect(e2eeSendErrorKey(err)).toBe('sessions.sendError.e2eeSealingHeld');
    const runtime = makeRuntime(err);
    await expect(
      prepareSignedIntent(runtime, 'sess-1' as SessionId, {
        id: 'turn-1',
        userId: 'user-1',
        timestamp: '2026-11-26T00:00:00.000Z',
        machineId: 'machine-1' as MachineId,
        inputConfig: {
          cliType: 'builtin',
          agentType: 'codex',
          inputBlocks: [{ type: 'text', text: 'hello' }],
        },
      })
    ).rejects.toEqual(new SessionInputNotSentError('sessions.sendError.e2eeSealingHeld'));
    expect(spy).toHaveBeenCalledWith('sessions.sendError.e2eeSealingHeld');
  });

  it('maps sealing-held thrown from writeUserTurn writer to SessionInputNotSentError', async () => {
    vi.spyOn(i18next, 't').mockImplementation((key) => String(key));
    const runtime = {
      contentMode: 'e2ee',
      repo: { getDocMeta: async () => ({ meta: { id: 'sess-1', machineId: 'machine-1' } }) },
      writer: {
        appendSessionTurn: async () => {
          throw new Error('e2ee_sealing_held');
        },
      },
      sendResources: {
        withSessionStore: async (_id: SessionId, fn: (store: unknown) => unknown) =>
          fn({
            getState: () => ({ humanInputReceipts: { 'turn-1': { userId: 'user-1' } } }),
          }),
      },
      requestSessionDispatchTurn: async () => null,
      requestSessionSteer: async () => null,
      prepareEncryptedDispatch: async () => ({ original: { e2eeIntent: 'sig-1' } }),
    } as unknown as SessionSendRuntime;
    await expect(
      writeUserTurn(runtime, {
        sessionId: 'sess-1' as SessionId,
        delivery: { kind: 'history' },
        entry: {
          id: 'turn-1',
          userId: 'user-1',
          timestamp: '2026-11-26T00:00:00.000Z',
          inputConfig: {
            cliType: 'builtin',
            agentType: 'codex',
            inputBlocks: [{ type: 'text', text: 'hello' }],
          },
        } as SessionHistory,
      })
    ).rejects.toEqual(new SessionInputNotSentError('sessions.sendError.e2eeSealingHeld'));
  });

  it.each([
    { code: 'unauthorized' },
    { code: 'e2ee_device_revoked' },
    { code: 'e2ee_member_removed' },
    { code: 'revoked' },
  ])('continues mapping genuine revocation/auth failure %j to e2eeRevoked', async (err) => {
    vi.spyOn(i18next, 't').mockImplementation((key) => String(key));
    const runtime = makeRuntime(err);
    await expect(
      prepareSignedIntent(runtime, 'sess-1' as SessionId, {
        id: 'turn-1',
        userId: 'user-1',
        timestamp: '2026-11-26T00:00:00.000Z',
        machineId: 'machine-1' as MachineId,
        inputConfig: {
          cliType: 'builtin',
          agentType: 'codex',
          inputBlocks: [{ type: 'text', text: 'hello' }],
        },
      })
    ).rejects.toEqual(new SessionInputNotSentError('sessions.sendError.e2eeRevoked'));
  });
});

describe('a host halted after upgrade-required asks to update Lody instead of a generic send error', () => {
  it.each([
    ['portable host', Object.assign(new Error('PersonalHostError'), { code: 'upgrade-required' })],
    [
      'desktop host',
      new Error(
        "Error invoking remote method 'e2ee.prepareDispatch': Error: e2ee_upgrade-required"
      ),
    ],
  ])('%s', async (_host, halt) => {
    vi.spyOn(i18next, 't').mockImplementation((key) => String(key));
    const dispatcher = createEncryptedDispatchLegacy({
      workspaceId: 'workspace-halted',
      prepare: async () => {
        throw halt;
      },
      accept: async () => ({}) as never,
      client: async () => {
        throw new Error('no Streams client is needed');
      },
    });
    try {
      const runtime = {
        ...makeRuntime(null),
        prepareEncryptedDispatch: dispatcher.prepare,
      } as unknown as SessionSendRuntime;
      await expect(
        prepareSignedIntent(runtime, 'sess-1' as SessionId, {
          id: 'turn-1',
          userId: 'user-1',
          timestamp: '2026-11-26T00:00:00.000Z',
          machineId: 'machine-1' as MachineId,
          inputConfig: {
            cliType: 'builtin',
            agentType: 'codex',
            inputBlocks: [{ type: 'text', text: 'hello' }],
          },
        })
      ).rejects.toEqual(new SessionInputNotSentError('sessions.sendError.e2eeUpgradeRequired'));
    } finally {
      await dispatcher.close();
    }
  });
});

describe('M4 Roost activation, upload-ACK gated dispatch, and steer semantics', () => {
  const userTurn = (id: string): SessionHistory => ({
    id,
    role: 'user',
    userId: 'user-1',
    timestamp: '2026-11-26T00:00:00.000Z',
    status: 'pending',
    items: [{ type: 'text', text: id }],
    inputConfig: {
      cliType: 'builtin',
      agentType: 'codex',
      inputBlocks: [{ type: 'text', text: id }],
    },
  });

  function makeRoostRuntime(options: {
    latestUserMsgId?: string;
    historyBackend?: 'roost' | 'loro';
    turn?: SessionHistory;
    compareTurnOrder?: (left: string, right: string) => Promise<number | null>;
    dispatchResponse?: { accepted: boolean; disposition?: string } | null;
    steerResponse?: { applied: boolean; disposition?: string } | null;
    unreachable?: boolean;
  }) {
    const upserts: Array<{ roomId: string; patch: Record<string, unknown> }> = [];
    const dispatchCalls: Array<{ machineId: MachineId; args: Record<string, unknown> }> = [];
    const steerCalls: Array<{ machineId: MachineId; args: Record<string, unknown> }> = [];
    const historyActions: Array<Record<string, unknown>> = [];
    let countCalls = 0;
    const state: { humanInputReceipts?: Record<string, { userId: string }> } = {};

    const store = {
      getState: () => state,
      setState: (fn: (draft: typeof state) => void) => fn(state),
      waitUntilSynced: async () => {},
      sessionData: {
        history: {
          count: async () => {
            countCalls += 1;
            return 0;
          },
          readDirectory: async () => [],
          readTurn: async (turnId: string) =>
            options.turn && options.turn.id === turnId
              ? { state: 'ready' as const, turn: options.turn }
              : { state: 'missing' as const },
          ...(options.compareTurnOrder ? { compareTurnOrder: options.compareTurnOrder } : {}),
        },
        commands: {
          applyHistoryAction: async (action: Record<string, unknown>) => {
            historyActions.push(action);
            return { matched: true };
          },
        },
      },
    };

    const runtime: SessionSendRuntime = {
      repo: {
        getDocMeta: async () => ({
          meta: {
            id: 'sess-roost',
            machineId: 'machine-1',
            historyBackend: options.historyBackend ?? 'roost',
            ...(options.latestUserMsgId ? { latestUserMsgId: options.latestUserMsgId } : {}),
          },
        }),
      },
      writer: {
        upsertDocMeta: async (roomId: string, patch: Record<string, unknown>) => {
          upserts.push({ roomId, patch });
        },
      } as unknown as SessionSendRuntime['writer'],
      sendResources: {
        withSessionStore: async (_sessionId: SessionId, fn: (s: typeof store) => unknown) =>
          fn(store),
      } as unknown as SessionSendRuntime['sendResources'],
      requestSessionDispatchTurn: async (machineId: MachineId, args: Record<string, unknown>) => {
        dispatchCalls.push({ machineId, args });
        return options.dispatchResponse ?? { accepted: true };
      },
      requestSessionSteer: async (machineId: MachineId, args: Record<string, unknown>) => {
        steerCalls.push({ machineId, args });
        return options.steerResponse ?? { applied: true };
      },
      ...(options.unreachable ? { isMachineRpcUnreachable: () => true } : {}),
    } as unknown as SessionSendRuntime;

    return {
      runtime,
      upserts,
      dispatchCalls,
      steerCalls,
      historyActions,
      get countCalls() {
        return countCalls;
      },
    };
  }

  it('activateUserTurn uses compareTurnOrder without calling count() and never regresses watermark', async () => {
    const later = makeRoostRuntime({
      latestUserMsgId: 'u-2',
      compareTurnOrder: async () => 1,
    });
    await activateUserTurn(later.runtime, 'sess-roost' as SessionId, 'u-1');
    expect(later.upserts).toEqual([]);
    expect(later.countCalls).toBe(0);

    const earlier = makeRoostRuntime({
      latestUserMsgId: 'u-1',
      compareTurnOrder: async () => -1,
    });
    await activateUserTurn(earlier.runtime, 'sess-roost' as SessionId, 'u-2');
    expect(earlier.upserts).toEqual([
      { roomId: getSessionRoomId('sess-roost' as SessionId), patch: { latestUserMsgId: 'u-2' } },
    ]);
    expect(earlier.countCalls).toBe(0);

    // Absent watermark in partial replica (`null`) allows the new turn to advance the watermark.
    const absent = makeRoostRuntime({
      latestUserMsgId: 'u-old-evicted',
      compareTurnOrder: async () => null,
    });
    await activateUserTurn(absent.runtime, 'sess-roost' as SessionId, 'u-new');
    expect(absent.upserts).toEqual([
      { roomId: getSessionRoomId('sess-roost' as SessionId), patch: { latestUserMsgId: 'u-new' } },
    ]);

    const presentWatermark = makeRoostRuntime({
      latestUserMsgId: 'u-2',
      turn: userTurn('u-2'),
      compareTurnOrder: async () => null,
    });
    await activateUserTurn(presentWatermark.runtime, 'sess-roost' as SessionId, 'u-1-missing');
    expect(presentWatermark.upserts).toEqual([]);

    let readDirectoryCalls = 0;
    const loro = makeRoostRuntime({
      latestUserMsgId: 'u-deleted-old',
      historyBackend: 'loro',
    });
    const origWithStore = loro.runtime.sendResources.withSessionStore;
    loro.runtime.sendResources.withSessionStore = (async (
      _id: SessionId,
      fn: (s: unknown) => unknown
    ) =>
      origWithStore(_id, (s: unknown) => {
        const store = s as {
          sessionData: {
            history: {
              count: () => Promise<number>;
              readDirectory: (
                from: number,
                to: number
              ) => Promise<Array<{ turnId: string; position: number }>>;
            };
          };
        };
        store.sessionData.history.count = async () => 200;
        store.sessionData.history.readDirectory = async (from: number, to: number) => {
          readDirectoryCalls += 1;
          return Array.from({ length: to - from }, (_, i) => ({
            turnId: from + i === 199 ? 'u-new-tail' : `t-${from + i}`,
            position: from + i,
          }));
        };
        return fn(store);
      })) as typeof loro.runtime.sendResources.withSessionStore;
    await activateUserTurn(loro.runtime, 'sess-roost' as SessionId, 'u-new-tail');
    expect(readDirectoryCalls).toBe(1);
    expect(loro.upserts).toEqual([
      {
        roomId: getSessionRoomId('sess-roost' as SessionId),
        patch: { latestUserMsgId: 'u-new-tail' },
      },
    ]);
  });

  it('activates private turns without sending their prompt through either dispatch accelerator', async () => {
    const turn = userTurn('private-input');
    const h = makeRoostRuntime({ turn });
    const prepare = vi.fn();
    const runtime = {
      ...h.runtime,
      contentMode: 'e2ee' as const,
      prepareEncryptedDispatch: prepare,
    };
    await dispatchUserTurn(runtime, 'ps1_reserved' as SessionId, turn.id, {
      entry: turn,
      machineId: 'machine-1' as MachineId,
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(h.dispatchCalls).toEqual([]);
    expect(h.upserts).toContainEqual({
      roomId: 'session-ps1_reserved',
      patch: { latestUserMsgId: turn.id },
    });
  });

  it('dispatchUserTurn gates Roost fast-path RPC on waitForUploadAck while always advancing latestUserMsgId', async () => {
    const turn = userTurn('u-roost-1');

    const acked = makeRoostRuntime({
      turn,
      compareTurnOrder: async () => -1,
      dispatchResponse: { accepted: true },
    });
    let onAcceptedCalled = false;
    await dispatchUserTurn(acked.runtime, 'sess-roost' as SessionId, turn.id, {
      waitForUploadAck: async () => true,
      onAccepted: () => {
        onAcceptedCalled = true;
      },
    });
    expect(acked.dispatchCalls).toHaveLength(1);
    expect(onAcceptedCalled).toBe(true);
    expect(acked.upserts).toEqual([
      {
        roomId: getSessionRoomId('sess-roost' as SessionId),
        patch: { latestUserMsgId: turn.id },
      },
    ]);

    const timedOut = makeRoostRuntime({
      turn,
      compareTurnOrder: async () => -1,
    });
    await dispatchUserTurn(timedOut.runtime, 'sess-roost' as SessionId, turn.id, {
      waitForUploadAck: async () => false,
    });
    expect(timedOut.dispatchCalls).toHaveLength(0);
    expect(timedOut.upserts).toEqual([
      {
        roomId: getSessionRoomId('sess-roost' as SessionId),
        patch: { latestUserMsgId: turn.id },
      },
    ]);
  });

  it('steerUserTurn on Roost never rewrites status from browser and never auto-promotes to follow-up', async () => {
    const turn = { ...userTurn('u-guide-1'), status: 'pending_apply' as const };

    const applied = makeRoostRuntime({
      turn,
      historyBackend: 'roost',
      steerResponse: { applied: true },
    });
    let onAppliedCalled = false;
    expect(
      await steerUserTurn(applied.runtime, 'sess-roost' as SessionId, 'a-running', turn.id, {
        onApplied: () => {
          onAppliedCalled = true;
        },
      })
    ).toBe(true);
    expect(onAppliedCalled).toBe(true);
    expect(applied.steerCalls).toHaveLength(1);
    expect(applied.historyActions).toEqual([]);

    const rejected = makeRoostRuntime({
      turn,
      historyBackend: 'roost',
      steerResponse: { applied: false, disposition: 'no-active-turn' },
    });
    expect(
      await steerUserTurn(rejected.runtime, 'sess-roost' as SessionId, 'a-running', turn.id)
    ).toBe(false);
    expect(rejected.historyActions).toEqual([]);
    expect(rejected.dispatchCalls).toEqual([]);

    const unreachable = makeRoostRuntime({
      turn,
      historyBackend: 'roost',
      unreachable: true,
    });
    expect(
      await steerUserTurn(unreachable.runtime, 'sess-roost' as SessionId, 'a-running', turn.id)
    ).toBe(false);
    expect(unreachable.steerCalls).toEqual([]);
    expect(unreachable.historyActions).toEqual([]);
    expect(unreachable.dispatchCalls).toEqual([]);

    const missingInReader = makeRoostRuntime({
      turn: undefined,
      historyBackend: 'roost',
      steerResponse: { applied: true },
    });
    expect(
      await steerUserTurn(
        missingInReader.runtime,
        'sess-roost' as SessionId,
        'a-running',
        turn.id,
        {
          entry: turn,
        }
      )
    ).toBe(true);
    expect(missingInReader.steerCalls).toHaveLength(1);
  });

  it('dispatchUserTurn and steerUserTurn propagate RoostCloudHistoryRequestError, abort cleanly, and steer never blocks RPC on upload ack', async () => {
    const turn = userTurn('u-roost-blocked');
    const blocked = makeRoostRuntime({
      turn,
      compareTurnOrder: async () => -1,
    });
    await expect(
      dispatchUserTurn(blocked.runtime, 'sess-roost' as SessionId, turn.id, {
        waitForUploadAck: async () => {
          throw new RoostCloudHistoryRequestError(403);
        },
      })
    ).rejects.toBeInstanceOf(RoostCloudHistoryRequestError);
    expect(blocked.dispatchCalls).toHaveLength(0);
    expect(blocked.upserts).toEqual([]);

    const abortController = new AbortController();
    const aborted = makeRoostRuntime({
      turn,
      compareTurnOrder: async () => -1,
    });
    await expect(
      dispatchUserTurn(aborted.runtime, 'sess-roost' as SessionId, turn.id, {
        signal: abortController.signal,
        waitForUploadAck: async () => {
          abortController.abort();
          return false;
        },
      })
    ).rejects.toThrow();
    expect(aborted.dispatchCalls).toHaveLength(0);
    expect(aborted.upserts).toEqual([]);

    let ackSignalAborted = false;
    const neverSettlingUpload = new Promise<boolean>(() => {});
    const appliedSteer = makeRoostRuntime({
      turn: { ...turn, status: 'pending_apply' },
      historyBackend: 'roost',
      steerResponse: { applied: true },
    });
    expect(
      await steerUserTurn(appliedSteer.runtime, 'sess-roost' as SessionId, 'a-running', turn.id, {
        waitForUploadAck: (_timeoutMs, signal) => {
          signal?.addEventListener('abort', () => {
            ackSignalAborted = true;
          });
          return neverSettlingUpload;
        },
      })
    ).toBe(true);
    expect(appliedSteer.steerCalls).toHaveLength(1);
    expect(ackSignalAborted).toBe(true);

    const unappliedBlockedSteer = makeRoostRuntime({
      turn: { ...turn, status: 'pending_apply' },
      historyBackend: 'roost',
      steerResponse: { applied: false },
    });
    await expect(
      steerUserTurn(
        unappliedBlockedSteer.runtime,
        'sess-roost' as SessionId,
        'a-running',
        turn.id,
        {
          waitForUploadAck: async () => {
            throw new RoostCloudHistoryRequestError(403);
          },
        }
      )
    ).rejects.toBeInstanceOf(RoostCloudHistoryRequestError);
    expect(unappliedBlockedSteer.steerCalls).toHaveLength(1);
  });
});
