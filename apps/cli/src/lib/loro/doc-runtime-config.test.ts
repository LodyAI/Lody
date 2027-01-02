import inputEvents from '../../../../../packages/shared/src/session-input-vectors.json';
import { updateTestHistory } from '../../../tests/history-port-fixture';
import { describe, expect, it, vi } from 'vitest';
import {
  getMachineMonitorObserverKey,
  getServerNow,
  getSessionRoomId,
  parseMachineMonitorStates,
  resolveSessionAcpRuntimeConfig,
  SessionStatusFactory,
  statusViewUnread,
  type MachineId,
  type MachineMonitorObserverState,
  type MachineMonitorSnapshot,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import { EphemeralStore, LoroDoc, LoroList, LoroMap, type Value } from 'loro-crdt';
import type { LoroRepo } from 'loro-repo';
import type { Logger } from '@/utils/logger';
import { SessionDocument } from './doc';
import { CliMachineMonitorRuntime } from './machine-monitor';
import { composeTestSessionDoc } from '../../../tests/session-doc-fixture';

const historyEntry = (id: string, role: 'user' | 'assistant') => ({
  id,
  timestamp: '2026-08-29T00:00:00.000Z',
  role,
  fileDiff: [],
});

const createDocument = () => {
  const doc = new SessionDocument(
    {} as LoroRepo,
    'session-runtime-config' as SessionId,
    async () => {},
    {
      debug: vi.fn(),
      trace: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    } as unknown as Logger
  );
  // Compose the production storage entry and seed the initial user turn
  // through the shared writer, matching how `init()` sees a persisted doc.
  composeTestSessionDoc(doc, { history: [historyEntry('turn-1', 'user')] });
  return doc;
};

describe('SessionDocument versioned input', () => {
  it('observes queue and ownership updates without admitting a host revision on the legacy queue', async () => {
    const session = createDocument();
    const doc = session.handle!.doc;
    const { queued, receipt } = inputEvents;
    const { operationId, inputId, revisionId } = receipt;
    const offer = { machineId: queued.machineId, userId: queued.userId };
    doc.getMap('inputQueueOffers').set(inputId, offer);
    doc.getList('inputQueue').push(queued);
    doc.getMap('inputQueueHeads').set(inputId, operationId);
    doc.getMap('inputQueueClaims').set(revisionId, operationId);
    doc.commit();
    expect(session.hasOwnedInput(inputId)).toBe(true);
    expect(await session.peekReadyMessageQueue()).toBeNull();
    expect(await session.getDocState()).toMatchObject({
      inputQueue: [queued],
      inputQueueHeads: { [inputId]: operationId },
      inputQueueOffers: { [inputId]: offer },
      inputQueueClaims: { [revisionId]: operationId },
    });
    for (const event of inputEvents.events) {
      const decisions = doc.getMap('inputQueueReceipts');
      if (event.missingReceipt) decisions.delete(operationId);
      else
        decisions.set(operationId, {
          ...receipt,
          ...(event.destinationId && { destinationId: event.destinationId }),
          ...(event.state && { state: event.state }),
          ...(event.outcome && { outcome: event.outcome }),
          ...(event.delivery && {
            delivery: { historyFingerprint: inputEvents.historyFingerprint, ...event.delivery },
          }),
        });
      doc.commit();
      const state = await session.getDocState();
      expect(state?.inputQueueReceipts?.[operationId], event.name).toEqual(
        decisions.get(operationId)
      );
      expect(await session.getMessageQueue(), event.name).toEqual([]);
    }
  });
});

describe('SessionDocument ACP runtime config', () => {
  it('keeps commands within one runtime across turns, clears them, and replaces the runtime', async () => {
    const doc = createDocument();
    await doc.applyAcpRuntimeConfigPatch('turn-1', {
      acpSessionId: 'acp-1' as never,
      availableCommands: [{ name: 'review-a', description: 'Review A' }],
    });
    expect(
      await doc.applyAcpRuntimeConfigPatch('turn-1', {
        acpSessionId: 'acp-1' as never,
        availableCommands: [{ name: 'review-a', description: 'Review A' }],
      })
    ).toBe(false);
    await updateTestHistory(doc, (history) => [...history, historyEntry('turn-2', 'user')]);
    await doc.applyAcpRuntimeConfigPatch('turn-2', {
      acpSessionId: 'acp-1' as never,
      modelId: 'model-b',
    });
    expect(doc.mirror?.getState().acpRuntimeConfig?.availableCommands).toEqual([
      { name: 'review-a', description: 'Review A' },
    ]);
    expect(
      await doc.applyAcpRuntimeConfigPatch('turn-1', {
        acpSessionId: 'acp-1' as never,
        availableCommands: [{ name: 'stale' }],
      })
    ).toBe(false);
    await doc.applyAcpRuntimeConfigPatch('turn-2', {
      acpSessionId: 'acp-1' as never,
      availableCommands: [],
    });
    expect(doc.mirror?.getState().acpRuntimeConfig?.availableCommands).toEqual([]);
    expect(
      await doc.applyAcpRuntimeConfigPatch('turn-2', {
        acpSessionId: 'acp-1' as never,
        availableCommands: [],
      })
    ).toBe(false);
    await doc.applyAcpRuntimeConfigPatch('turn-2', {
      acpSessionId: 'acp-2' as never,
      availableCommands: [{ name: 'review-b' }],
    });
    expect(doc.mirror?.getState().acpRuntimeConfig?.availableCommands).toEqual([
      { name: 'review-b' },
    ]);
    await doc.applyAcpRuntimeConfigPatch('turn-2', { acpSessionId: 'acp-3' as never });
    expect(doc.mirror?.getState().acpRuntimeConfig?.availableCommands).toBeUndefined();
  });

  it('applies out-of-turn commands only to the snapshot of the same runtime', async () => {
    const doc = createDocument();
    const commands = (name: string) => ({
      acpSessionId: 'acp-1' as never,
      availableCommands: [{ name }],
    });
    // Before any run-config snapshot exists the next turn's capture carries the list.
    expect(await doc.applyAcpRuntimeConfigPatchToCurrentSnapshot(commands('early'))).toBe(false);
    expect(doc.mirror?.getState().acpRuntimeConfig?.availableCommands).toBeUndefined();

    await doc.applyAcpRuntimeConfigPatch('turn-1', {
      acpSessionId: 'acp-1' as never,
      modelId: 'm',
    });
    expect(await doc.applyAcpRuntimeConfigPatchToCurrentSnapshot(commands('goal'))).toBe(true);
    expect(doc.mirror?.getState().acpRuntimeConfig).toMatchObject({
      basedOnUserTurnId: 'turn-1',
      modelId: 'm',
      availableCommands: [{ name: 'goal' }],
    });

    expect(
      await doc.applyAcpRuntimeConfigPatchToCurrentSnapshot({
        acpSessionId: 'acp-old' as never,
        availableCommands: [{ name: 'stale' }],
      })
    ).toBe(false);
    // A newer user turn whose run config has not been captured yet is not overwritten.
    await updateTestHistory(doc, (history) => [...history, historyEntry('turn-2', 'user')]);
    expect(await doc.applyAcpRuntimeConfigPatchToCurrentSnapshot(commands('late'))).toBe(false);
    expect(doc.mirror?.getState().acpRuntimeConfig?.availableCommands).toEqual([{ name: 'goal' }]);
  });

  it('never persists sensitive option ids even when a caller passes them directly', async () => {
    const doc = createDocument();

    expect(
      await doc.applyAcpRuntimeConfigPatch('turn-1', {
        acpSessionId: 'acp-sensitive' as never,
        configOptionValues: {
          api_token: 'secret-value',
          credential: 'also-secret',
          reasoning_effort: 'high',
        },
      })
    ).toBe(true);
    expect(doc.mirror?.getState().acpRuntimeConfig).toEqual({
      acpSessionId: 'acp-sensitive',
      basedOnUserTurnId: 'turn-1',
      revision: 1,
      configOptionValues: { reasoning_effort: 'high' },
    });
  });
});

describe('SessionDocument status metadata', () => {
  const createLogger = (): Logger =>
    ({
      debug: vi.fn(),
      trace: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }) as unknown as Logger;

  const createSessionDocument = (
    repo: Partial<LoroRepo>,
    unloadDocRoom: (docId: string) => Promise<void> = async () => {},
    loroDoc?: LoroDoc
  ): SessionDocument => {
    const doc = new SessionDocument(
      repo as LoroRepo,
      'session-status-1' as SessionId,
      unloadDocRoom,
      createLogger()
    );
    composeTestSessionDoc(doc, loroDoc ? { doc: loroDoc } : undefined);
    return doc;
  };

  it('rolls child activity up to the parent session without marking the parent tab unread', async () => {
    const parentSessionId = 'parent-session-1' as SessionId;
    const childRoomId = getSessionRoomId('session-status-1' as SessionId);
    const parentRoomId = getSessionRoomId(parentSessionId);
    const metas: Record<string, Record<string, unknown>> = {
      [childRoomId]: { parentSessionId },
      [parentRoomId]: { lastMessageAt: 1_000, lastReadAt: 1_000 },
    };
    const doc = createSessionDocument({
      getDocMeta: vi.fn(async (roomId: string) => ({ meta: metas[roomId] ?? {} })),
      upsertDocMeta: vi.fn(async (roomId: string, patch: Record<string, unknown>) => {
        metas[roomId] = { ...metas[roomId], ...patch };
      }),
    });

    await doc.setLastMessageAt(2_000);

    // Each tab owns its unread state; surfaces aggregate tabs themselves.
    expect(metas[childRoomId]).toEqual({ parentSessionId, lastMessageAt: 2_000 });
    expect(metas[parentRoomId]).toEqual({
      lastMessageAt: 2_000,
      lastReadAt: 1_000,
      unreadMessageAt: 1_000,
    });
    expect(statusViewUnread(metas[parentRoomId], 2_000)).toBe(false);
  });

  it('does not move parent lastMessageAt backwards', async () => {
    const parentSessionId = 'parent-session-1' as SessionId;
    const childRoomId = getSessionRoomId('session-status-1' as SessionId);
    const parentRoomId = getSessionRoomId(parentSessionId);
    const upsertDocMeta = vi.fn(async () => {});
    const doc = createSessionDocument({
      getDocMeta: vi.fn(async (roomId: string) => {
        if (roomId === childRoomId) {
          return { meta: { parentSessionId } };
        }
        if (roomId === parentRoomId) {
          return { meta: { lastMessageAt: 3_000 } };
        }
        return { meta: {} };
      }),
      upsertDocMeta,
    });

    await doc.setLastMessageAt(2_000);

    expect(upsertDocMeta).toHaveBeenCalledWith(doc.roomId, {
      lastMessageAt: 2_000,
    });
    expect(upsertDocMeta).not.toHaveBeenCalledWith(parentRoomId, expect.anything());
  });

  it('snapshots prior unreadMessageAt on quiet turns and restores unread on later user turns', async () => {
    const childRoomId = getSessionRoomId('session-status-1' as SessionId);
    let storedMeta: Record<string, unknown> = { lastMessageAt: 1_000 };
    const upsertDocMeta = vi.fn(async (_roomId: string, patch: Record<string, unknown>) => {
      storedMeta = { ...storedMeta, ...patch };
    });
    const doc = createSessionDocument({
      getDocMeta: vi.fn(async (roomId: string) =>
        roomId === childRoomId ? { meta: storedMeta } : { meta: {} }
      ),
      upsertDocMeta,
    });

    await doc.setLastMessageAt(2_000, { alertUser: false });
    expect(storedMeta).toEqual({ lastMessageAt: 2_000, unreadMessageAt: 1_000 });

    await doc.setLastMessageAt(3_000, { alertUser: false });
    expect(storedMeta).toEqual({ lastMessageAt: 3_000, unreadMessageAt: 1_000 });

    await doc.setLastMessageAt(4_000, { alertUser: true });
    expect(storedMeta).toEqual({ lastMessageAt: 4_000, unreadMessageAt: 4_000 });

    await doc.setLastMessageAt(2_500, { alertUser: true });
    expect(storedMeta).toEqual({ lastMessageAt: 4_000, unreadMessageAt: 4_000 });

    // Atomic settleIfLatest keeps settledAt monotonic and never clobbers newer snoozes or activity.
    storedMeta = { lastMessageAt: 4_000, settledAt: 5_000, snoozedUntil: 4_500 };
    await doc.setLastMessageAt(4_600, { alertUser: false, settleIfLatest: true });
    expect(storedMeta).toEqual({
      lastMessageAt: 4_600,
      unreadMessageAt: 4_000,
      settledAt: 5_000,
      snoozedUntil: undefined,
    });

    storedMeta = { lastMessageAt: 4_600, snoozedUntil: 9_000 };
    await doc.setLastMessageAt(5_000, { alertUser: false, settleIfLatest: true });
    expect(storedMeta).toEqual({
      lastMessageAt: 5_000,
      unreadMessageAt: 4_600,
      snoozedUntil: 9_000,
    });
  });

  it('resets initializing status to idle during destroy without publishing presence', async () => {
    const upsertDocMeta = vi.fn(async () => {});
    const unloadDoc = vi.fn(async () => {});
    const unloadDocRoom = vi.fn(async () => {});
    const doc = createSessionDocument(
      {
        getDocMeta: vi.fn(async () => ({
          meta: {
            machineId: 'machine-1',
            status: SessionStatusFactory.initializing(),
          },
        })),
        unloadDoc,
        upsertDocMeta,
      },
      unloadDocRoom
    );

    await doc.destroy();

    expect(upsertDocMeta).toHaveBeenCalledWith(
      doc.roomId,
      expect.objectContaining({
        status: SessionStatusFactory.idle(),
      })
    );
    expect(unloadDocRoom).toHaveBeenCalledWith(doc.roomId);
    expect(unloadDoc).not.toHaveBeenCalled();
  });
});

describe('SessionDocument.appendUserTurn', () => {
  it('opens old malformed notices without sanitizing stored history', () => {
    const loro = new LoroDoc();
    const row = loro.getList('history').pushContainer(new LoroMap());
    row.set('id', 'legacy');
    row.set('role', 'assistant');
    row.set('timestamp', 'synthetic');
    const notice = row.setContainer('items', new LoroList()).pushContainer(new LoroMap());
    notice.set('type', 'system_notice');
    notice.set('name', 'future_notice');
    notice.set('meta', 42);
    loro.commit();
    const version = loro.version().toJSON();
    const history = loro.getList('history').toJSON();
    const doc = new SessionDocument(
      {} as LoroRepo,
      'session-append-1' as SessionId,
      async () => {},
      {
        debug: vi.fn(),
        trace: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      } as unknown as Logger
    );
    composeTestSessionDoc(doc, { doc: loro });
    expect(loro.version().toJSON()).toEqual(version);
    expect(loro.getList('history').toJSON()).toEqual(history);
    doc.mirror?.dispose();
  });

  it('commits switched agent metadata and honors AbortSignal on commit and clear', async () => {
    const upsertDocMeta = vi.fn(async () => {});
    const getDocMeta = vi.fn(async () => ({ meta: { id: 'session-runtime-config' } }));
    const doc = new SessionDocument(
      { getDocMeta, upsertDocMeta } as unknown as LoroRepo,
      'session-runtime-config' as SessionId,
      async () => {},
      {
        debug: vi.fn(),
        trace: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      } as unknown as Logger
    );
    composeTestSessionDoc(doc, {
      history: [historyEntry('turn-1', 'user')],
    });
    await doc.applyAcpRuntimeConfigPatch('turn-1', {
      acpSessionId: 'acp-old' as never,
      modelId: 'model-old',
    });

    const aborted = new AbortController();
    aborted.abort();
    await doc.commitAgentSwitch(
      {
        agentConfigId: 'cfg-new' as never,
        cliType: 'builtin',
        agentType: 'claude',
        acpSessionId: 'acp-new' as never,
      },
      aborted.signal
    );
    await doc.clearAcpRuntimeConfig('acp-new' as never, aborted.signal);
    expect(upsertDocMeta).not.toHaveBeenCalled();
    expect(doc.mirror?.getState().acpRuntimeConfig?.modelId).toBe('model-old');

    await doc.commitAgentSwitch({
      agentConfigId: 'cfg-new' as never,
      cliType: 'builtin',
      agentType: 'claude',
      acpSessionId: 'acp-new' as never,
      pendingAgentSwitchHandover: {
        triggerUserTurnId: 'turn-2',
        acpSessionId: 'acp-new' as never,
        stage: 'committed',
      },
    });
    expect(upsertDocMeta).toHaveBeenCalledWith(
      getSessionRoomId('session-runtime-config' as SessionId),
      expect.objectContaining({
        agentConfigId: 'cfg-new',
        acpSessionId: 'acp-new',
        pendingAcpFork: undefined,
      })
    );
    await doc.clearAcpRuntimeConfig('acp-old' as never);
    expect(doc.mirror?.getState().acpRuntimeConfig?.modelId).toBe('model-old');

    await doc.clearAcpRuntimeConfig('acp-new' as never);
    expect(doc.mirror?.getState().acpRuntimeConfig?.acpSessionId).toBeUndefined();
    expect(doc.mirror?.getState().acpRuntimeConfig?.modelId).toBeUndefined();
    expect(doc.mirror?.getState().acpRuntimeConfig?.availableCommands).toBeUndefined();
    expect(
      resolveSessionAcpRuntimeConfig(
        [historyEntry('turn-1', 'user')],
        [],
        doc.mirror?.getState().acpRuntimeConfig
      )
    ).toBeNull();

    expect(
      await doc.applyAcpRuntimeConfigPatch('turn-1', {
        acpSessionId: 'acp-new' as never,
        modelId: 'model-new',
      })
    ).toBe(true);
    expect(doc.mirror?.getState().acpRuntimeConfig).toEqual({
      acpSessionId: 'acp-new',
      basedOnUserTurnId: 'turn-1',
      modelId: 'model-new',
      revision: 1,
    });
    doc.mirror?.dispose();
  });
});

describe('CliMachineMonitorRuntime local data plane', () => {
  const MACHINE_ID = 'machine-1' as MachineId;

  function snapshot(): MachineMonitorSnapshot {
    const resource = {
      memoryBytes: 1,
      cpuCores: 0,
      cpuPercentOfMachine: 0,
      processCount: 1,
      memoryKind: 'rss' as const,
      quality: 'exact-process' as const,
    };
    return {
      kind: 'snapshot',
      protocolVersion: 1,
      machineId: MACHINE_ID,
      instanceId: 'instance-1',
      updatedAtMs: 1,
      sampleWindowMs: 1,
      platform: 'linux',
      cpuLogicalCores: 1,
      effectiveMemoryBytes: 1,
      availableMemoryBytes: 1,
      sessionAccounting: 'process-tree',
      cliControlPlane: resource,
      sessionsAggregate: resource,
      sessions: [],
      sessionsTruncated: false,
      warnings: [],
    };
  }

  it('samples for a local observer without attaching cloud Streams', async () => {
    const runtime = new CliMachineMonitorRuntime({
      workspaceId: 'workspace-1' as WorkspaceId,
      logger: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      } as never,
    });
    const sample = vi.fn(async () => snapshot());
    runtime.configure(MACHINE_ID, sample);
    const observerStore = new EphemeralStore(30_000);
    const nowMs = getServerNow();
    const state: MachineMonitorObserverState = {
      kind: 'observer',
      protocolVersion: 1,
      machineId: MACHINE_ID,
      observerId: 'local-renderer',
      updatedAtMs: nowMs,
      expiresAtMs: nowMs + 30_000,
      forceSampleAtMs: null,
    };
    observerStore.set(
      getMachineMonitorObserverKey(MACHINE_ID, state.observerId),
      state as unknown as Value
    );

    runtime.applyLocalState(observerStore.encodeAll());
    await vi.waitFor(() => expect(sample).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => {
      const copy = new EphemeralStore(30_000);
      copy.apply(runtime.encodeLocalState());
      const states = parseMachineMonitorStates(copy.getAllStates());
      copy.destroy();
      expect(Object.values(states)).toContainEqual(snapshot());
    });

    observerStore.destroy();
    await runtime.stop();
  });
});
