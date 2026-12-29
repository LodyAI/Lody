import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { Flock } from '@loro-dev/flock-wasm';
import { LoroDoc, LoroMap } from 'loro-crdt';
import { Identity, IndexedDbStorage, Store, StoreError } from '@loro-dev/roost';
import { LodyHistory, fromApplicationJson } from '@loro-dev/roost/lody-history';
import { ExplicitSync, logicalWorkScope } from '@loro-dev/roost/sync';
import {
  getLoroSessionHistoryStreamId,
  type PermissionOutcome,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import { LEGACY_BACKLOG_DONE, isPermanentReplayRefusal } from '@lody/shared/native-legacy-backlog';
import {
  NativeLegacyBacklogBeginSchema,
  NativeMetaLegacyCheckSchema,
} from '@lody/shared/native-workspace-meta-ipc';
import type { SessionTurn, SessionTurnRead } from '@lody/shared/session-data';
import { encryptedLocalInstance } from '../src/lib/e2ee-local-data';
import { encryptedRoostReplicaDbName } from '../src/lib/roost-replica/db-names';
import { computeRemoteId, roostReplicaDbName } from '../src/lib/roost-replica/storage';

type SettledOutcome = 'written' | 'refused' | 'skipped';

type DeferredWaiter = {
  readonly promise: Promise<boolean>;
  readonly resolve: (value: boolean) => void;
};

function createDeferredWaiter(): DeferredWaiter {
  let resolve!: (value: boolean) => void;
  const promise = new Promise<boolean>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

function createMemoryLocalStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

function createInMemoryStorage(input?: {
  readonly meta?: Flock;
  readonly docs?: ReadonlyMap<string, LoroDoc>;
}) {
  const docs = new Map(input?.docs ?? []);
  return {
    loadMeta: async () => input?.meta,
    loadDoc: async (docId: string) => docs.get(docId),
    inventory: async () => ({
      docIds: [...docs.keys()],
      flockDocIds: [],
    }),
  };
}

class FakeMainHarness {
  readonly begins: Array<{
    readonly workspaceId: string;
    readonly source: string;
    readonly restart?: boolean;
  }> = [];
  readonly settledBySource = new Map<string, Map<string, SettledOutcome>>();
  readonly activeClaims = new Map<string, number>();
  readonly roostTurns = new Map<string, Map<string, SessionTurn>>();
  readonly roostReplaceHistory: Array<{
    readonly sessionId: string;
    readonly turnId: string;
    readonly turn: SessionTurn;
  }> = [];
  readonly roostAcceptHistory: Array<{ readonly sessionId: string; readonly turn: SessionTurn }> =
    [];
  readonly roostPermissionHistory: Array<{
    readonly sessionId: string;
    readonly requestId: string;
    readonly outcome: PermissionOutcome;
    readonly turnId?: string;
  }> = [];
  readonly mqByDocId = new Map<string, unknown[]>();
  readonly appliedPatches: Array<{ readonly docId: string; readonly ops: unknown[] }> = [];
  readonly committedMeta: unknown[] = [];
  readonly timeline: string[] = [];

  duringBegin?: (input: {
    readonly workspaceId: string;
    readonly source: string;
    readonly restart?: boolean;
  }) => void | Promise<void>;
  onSettleLegacyBacklog?: (input: {
    readonly workspaceId: string;
    readonly source: string;
    readonly key: string;
    readonly outcome: SettledOutcome;
  }) => Promise<void>;
  onReadDocPath?: (docId: string, path: readonly (string | number)[]) => Promise<void>;
  onSessionVersion?: (docId: string) => Promise<{
    readonly pulled: boolean;
    readonly version: Readonly<Record<string, number>>;
    readonly deleted?: boolean;
  }>;
  onRoostSupported?: () => Promise<boolean>;
  onRoostSync?: (sessionId: string) => Promise<boolean>;
  onRoostReadTurns?: (
    sessionId: string,
    turnIds: readonly string[]
  ) => Promise<readonly SessionTurnRead[]>;
  onRoostAcceptUserTurn?: (sessionId: string, entry: SessionTurn) => Promise<void>;
  onRoostReplaceTurn?: (sessionId: string, turnId: string, turn: SessionTurn) => Promise<void>;
  onRoostRespondPermission?: (
    sessionId: string,
    requestId: string,
    outcome: PermissionOutcome,
    turnId?: string
  ) => Promise<boolean>;
  onWaitForRemote?: (timeoutMs: number) => Promise<boolean>;

  private nextClaimId = 1;
  private activeCallerClaimId = 0;

  private claimKey(workspaceId: string, source: string): string {
    return `${workspaceId}\0${source}`;
  }

  private getSettledMap(workspaceId: string, source: string): Map<string, SettledOutcome> {
    const key = this.claimKey(workspaceId, source);
    let settled = this.settledBySource.get(key);
    if (!settled) {
      settled = new Map();
      this.settledBySource.set(key, settled);
    }
    return settled;
  }

  seedSettled(workspaceId: string, source: string, keys: readonly string[]): void {
    const map = this.getSettledMap(workspaceId, source);
    for (const key of keys) map.set(key, 'written');
  }

  seedRoostTurn(sessionId: string, turn: SessionTurn): void {
    let turns = this.roostTurns.get(sessionId);
    if (!turns) {
      turns = new Map();
      this.roostTurns.set(sessionId, turns);
    }
    turns.set(turn.id, structuredClone(turn));
  }

  roostSourcesForWorkspace(workspaceId: string): string[] {
    const prefix = `${workspaceId}\0renderer:roost.`;
    return [...this.settledBySource.keys()]
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(`${workspaceId}\0`.length));
  }

  readonly api = {
    beginLegacyBacklog: async (input: {
      workspaceId: string;
      source: string;
      restart?: boolean;
    }) => {
      NativeLegacyBacklogBeginSchema.parse(input);
      this.begins.push({ ...input });
      await this.duringBegin?.(input);
      const key = this.claimKey(input.workspaceId, input.source);
      if (this.activeClaims.has(key)) return null;
      const claimId = (this.nextClaimId += 1);
      this.activeClaims.set(key, claimId);
      this.activeCallerClaimId = claimId;
      const settled = this.getSettledMap(input.workspaceId, input.source);
      if (input.restart) settled.clear();
      return [...settled.keys()];
    },
    settleLegacyBacklog: async (input: {
      workspaceId: string;
      source: string;
      key: string;
      outcome: SettledOutcome;
    }) => {
      const claimKey = this.claimKey(input.workspaceId, input.source);
      if (!this.activeClaims.has(claimKey)) throw new Error('native_backlog_claim_missing');
      await this.onSettleLegacyBacklog?.(input);
      this.getSettledMap(input.workspaceId, input.source).set(input.key, input.outcome);
    },
    endLegacyBacklog: async (input: { workspaceId: string; source: string }) => {
      const claimKey = this.claimKey(input.workspaceId, input.source);
      if (this.activeClaims.has(claimKey) && this.activeCallerClaimId >= 0) {
        this.activeClaims.delete(claimKey);
      }
    },
    waitForContentRemote: async (input: { workspaceId: string; timeoutMs: number }) => {
      if (this.onWaitForRemote) return await this.onWaitForRemote(input.timeoutMs);
      return input.timeoutMs > 1;
    },
    sessionVersion: async (input: { workspaceId: string; docId: string }) => {
      this.timeline.push(`sessionVersion:${input.docId}`);
      if (this.onSessionVersion) return await this.onSessionVersion(input.docId);
      return { pulled: true, version: {} };
    },
    readDocListFields: async () => ({
      len: 0,
      start: 0,
      rows: [],
      roomTxId: 1,
    }),
    readDocPath: async (input: {
      workspaceId: string;
      docId: string;
      path: readonly (string | number)[];
    }) => {
      await this.onReadDocPath?.(input.docId, input.path);
      if (input.path[0] === 'mq') {
        return { value: [...(this.mqByDocId.get(input.docId) ?? [])], roomTxId: 1 };
      }
      if (input.path[0] === 'humanInputReceipts') {
        return { value: {}, roomTxId: 1 };
      }
      return { value: undefined, roomTxId: 1 };
    },
    applyDocPatch: async (input: { workspaceId: string; docId: string; ops: unknown[] }) => {
      this.timeline.push(`applyDocPatch:${input.docId}`);
      this.appliedPatches.push({ docId: input.docId, ops: input.ops });
      for (const rawOp of input.ops) {
        const op = rawOp as { op?: string; path?: unknown[]; items?: unknown[] };
        if (op.op === 'arr_splice' && op.path?.[0] === 'mq' && Array.isArray(op.items)) {
          const current = this.mqByDocId.get(input.docId) ?? [];
          current.push(...op.items);
          this.mqByDocId.set(input.docId, current);
        }
      }
      return { roomTxId: 2 };
    },
    commitFlockDoc: async () => {},
    commitDoc: async () => {},
    roostSupported: async () => {
      if (this.onRoostSupported) return await this.onRoostSupported();
      return true;
    },
    roostSync: async (input: { workspaceId: string; sessionId: string }) => {
      this.timeline.push(`roostSync:${input.sessionId}`);
      if (this.onRoostSync) return await this.onRoostSync(input.sessionId);
      return true;
    },
    roostReadTurns: async (input: {
      workspaceId: string;
      sessionId: string;
      turnIds: readonly string[];
    }) => {
      this.timeline.push(`roostReadTurns:${input.sessionId}:${input.turnIds.join(',')}`);
      if (this.onRoostReadTurns) return await this.onRoostReadTurns(input.sessionId, input.turnIds);
      const turns = this.roostTurns.get(input.sessionId);
      return input.turnIds.map((id): SessionTurnRead => {
        const found = turns?.get(id);
        return found ? { state: 'ready', turn: structuredClone(found) } : { state: 'missing' };
      });
    },
    roostAcceptUserTurn: async (input: {
      workspaceId: string;
      sessionId: string;
      entry: Record<string, unknown>;
    }) => {
      const turn = input.entry as unknown as SessionTurn;
      this.timeline.push(`roostAcceptUserTurn:${input.sessionId}:${turn.id}`);
      if (this.onRoostAcceptUserTurn) await this.onRoostAcceptUserTurn(input.sessionId, turn);
      this.roostAcceptHistory.push({ sessionId: input.sessionId, turn: structuredClone(turn) });
      this.seedRoostTurn(input.sessionId, turn);
      return { turnId: turn.id, active: true };
    },
    roostReplaceTurn: async (input: {
      workspaceId: string;
      sessionId: string;
      turnId: string;
      turn: Record<string, unknown>;
    }) => {
      const turn = input.turn as unknown as SessionTurn;
      this.timeline.push(`roostReplaceTurn:${input.sessionId}:${input.turnId}`);
      if (this.onRoostReplaceTurn)
        await this.onRoostReplaceTurn(input.sessionId, input.turnId, turn);
      this.roostReplaceHistory.push({
        sessionId: input.sessionId,
        turnId: input.turnId,
        turn: structuredClone(turn),
      });
      this.seedRoostTurn(input.sessionId, turn);
    },
    roostRespondPermission: async (input: {
      workspaceId: string;
      sessionId: string;
      requestId: string;
      outcome: Record<string, unknown>;
      turnId?: string;
    }) => {
      const outcome = input.outcome as unknown as PermissionOutcome;
      this.timeline.push(`roostRespondPermission:${input.sessionId}:${input.requestId}`);
      if (this.onRoostRespondPermission) {
        return await this.onRoostRespondPermission(
          input.sessionId,
          input.requestId,
          outcome,
          input.turnId
        );
      }
      this.roostPermissionHistory.push({
        sessionId: input.sessionId,
        requestId: input.requestId,
        outcome: structuredClone(outcome),
        ...(input.turnId ? { turnId: input.turnId } : {}),
      });
      return true;
    },
  };
}

let activeHarness = new FakeMainHarness();

vi.mock('@/lib/electron-ipc-client', () => ({
  getIpcServices: () => ({ nativeWorkspaceMeta: activeHarness.api }),
  onIpcEvent: () => () => {},
}));

const {
  clearLegacyRoostUse,
  formatRendererRoostSource,
  formatRendererSource,
  markLegacyReplicaUse,
  markLegacyRoostUse,
  readLegacyRoostUse,
  replayRendererLegacyBacklog,
} = await import('../src/providers/native-workspace-meta');
const { LEGACY_ROOST_BACKLOG_DONE, isPermanentRoostReplayRefusal } =
  await import('../src/providers/native-roost-legacy-backlog');

async function seedLegacyRoostDatabase(input: {
  readonly dbName: string;
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly bucketId: string;
  readonly write: (ctx: {
    readonly history: LodyHistory;
    readonly confirmPending: () => Promise<void>;
  }) => Promise<void>;
}): Promise<void> {
  const storage = await IndexedDbStorage.open(input.dbName);
  const store = new Store(storage, () => true, {
    clock: () => BigInt(Date.now()),
    randomBytes: () => globalThis.crypto.getRandomValues(new Uint8Array(16)),
  });
  try {
    const physicalStreamId = getLoroSessionHistoryStreamId(input.workspaceId, input.sessionId);
    const stream = store.stream(physicalStreamId);
    const identity = Identity.fromLegacySeed(new Uint8Array(32).fill(7));
    const history = new LodyHistory(stream, identity);
    const explicitSync = new ExplicitSync(storage);
    const remoteId = await computeRemoteId(input.bucketId, physicalStreamId);
    const scope = logicalWorkScope(remoteId, physicalStreamId);
    await input.write({
      history,
      confirmPending: async () => {
        for (;;) {
          const batch = await explicitSync.pullPendingBatch(stream, scope, { partial: true });
          if (!batch) break;
          await explicitSync.confirmPendingBatch(scope, batch.receipt);
        }
      },
    });
  } finally {
    await store.close();
    await storage.close();
  }
}

function makeUserTurn(id: string, text: string, extra?: Record<string, unknown>): SessionTurn {
  return {
    id,
    role: 'user',
    timestamp: '2026-12-10T00:00:00.000Z',
    items: [{ type: 'text', text }],
    ...extra,
  } as unknown as SessionTurn;
}

function makeAssistantPermissionTurn(id: string, requestId: string): SessionTurn {
  return {
    id,
    role: 'assistant',
    timestamp: '2026-12-10T00:00:01.000Z',
    items: [
      {
        type: 'tool_call',
        toolCallId: `tool-${requestId}`,
        title: 'Run shell',
        permissionRequest: {
          requestId,
          toolCall: { toolCallId: `tool-${requestId}`, title: 'Run shell' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        },
      },
    ],
  } as unknown as SessionTurn;
}

function makeRoleProposalTurn(id: string, outcome?: 'saved' | 'dismissed'): SessionTurn {
  return {
    id,
    role: 'system',
    timestamp: '2026-12-10T00:00:02.000Z',
    items: [
      {
        type: 'system_notice',
        name: 'agent_role_proposal',
        meta: {
          proposalId: 'prop-role-1',
          requesterUserId: 'user-1',
          command: {
            action: 'create',
            machineId: 'machine-1',
            agentConfigId: 'agent-1',
            name: 'Reviewer',
            description: 'Reviews diffs',
            promptPrefix: 'Review carefully.',
          },
          ...(outcome ? { outcome } : {}),
        },
      },
    ],
  } as unknown as SessionTurn;
}

function makeScheduleProposalTurn(
  id: string,
  outcome?: 'created' | 'dismissed',
  scheduleId?: string
): SessionTurn {
  return {
    id,
    role: 'system',
    timestamp: '2026-12-10T00:00:03.000Z',
    items: [
      {
        type: 'system_notice',
        name: 'schedule_proposal',
        meta: {
          proposalId: 'prop-sched-1',
          title: 'Daily digest',
          prompt: 'Summarize PRs',
          rule: { kind: 'manual' },
          ...(outcome ? { outcome } : {}),
          ...(scheduleId ? { scheduleId } : {}),
        },
      },
    ],
  } as unknown as SessionTurn;
}

function createLoroDocWithQueuedInput(queuedId: string, userTurnId: string): LoroDoc {
  const doc = new LoroDoc();
  const mq = doc.getList('mq');
  const item = mq.insertContainer(0, new LoroMap());
  item.set('id', queuedId);
  item.set('userTurnId', userTurnId);
  item.set('text', 'queued body');
  doc.commit();
  return doc;
}

function createEmptyReplayMeta(commit?: (command: unknown) => Promise<unknown>) {
  return {
    commit: async (command: unknown) => {
      activeHarness.timeline.push(
        `commitMeta:${String((command as { kind?: string; docId?: string }).kind)}:${String((command as { docId?: string }).docId ?? '')}`
      );
      activeHarness.committedMeta.push(command);
      if (commit) return await commit(command);
      return { outcome: 'committed', revision: 1 };
    },
  } as never;
}

describe('the desktop replay of legacy Loro and shared browser Roost IndexedDB backlogs', () => {
  const originalIndexedDB = globalThis.indexedDB;
  const originalIDBKeyRange = globalThis.IDBKeyRange;
  const originalLocalStorage = globalThis.localStorage;

  beforeEach(() => {
    activeHarness = new FakeMainHarness();
    Object.defineProperty(globalThis, 'indexedDB', {
      value: new IDBFactory(),
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'IDBKeyRange', {
      value: IDBKeyRange,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryLocalStorage(),
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, 'indexedDB', {
      value: originalIndexedDB,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'IDBKeyRange', {
      value: originalIDBKeyRange,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'localStorage', {
      value: originalLocalStorage,
      configurable: true,
      writable: true,
    });
  });

  const replayEmptyLoro = () =>
    replayRendererLegacyBacklog({
      workspaceId: 'ws',
      replicaName: 'lody-loro-repo-db-ws',
      bucketId: () => 'bucket',
      gatewayOrigins: [],
      storage: createInMemoryStorage() as never,
      docCursors: { load: async () => null, save: async () => {} },
      meta: createEmptyReplayMeta(),
      signal: new AbortController().signal,
    });

  it('restarts from scratch once after a legacy use, then trusts its progress again', async () => {
    markLegacyReplicaUse('lody-loro-repo-db-ws');
    await replayEmptyLoro();
    expect(activeHarness.begins).toEqual([
      { workspaceId: 'ws', source: expect.any(String), restart: true },
    ]);

    await replayEmptyLoro();
    expect(activeHarness.begins[1]).toEqual({ workspaceId: 'ws', source: expect.any(String) });
  });

  it('keeps the mark when another window uses the replica on the legacy path meanwhile', async () => {
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 1));
    markLegacyReplicaUse('lody-loro-repo-db-ws');
    activeHarness.duringBegin = () => markLegacyReplicaUse('lody-loro-repo-db-ws');
    await replayEmptyLoro();

    activeHarness.duringBegin = undefined;
    await replayEmptyLoro();
    expect(activeHarness.begins.map((each) => each.restart)).toEqual([true, true]);
  });

  it('formatRendererSource and formatRendererRoostSource encode valid non-colliding RendererSource ids', async () => {
    const rendererSourceRe = /^renderer:[\w.-]{1,128}$/;
    expect(formatRendererSource('lody-loro-repo-db-ws')).toBe('renderer:lody-loro-repo-db-ws');
    const exact128 = 'a'.repeat(128);
    expect(formatRendererSource(exact128)).toBe(`renderer:${exact128}`);
    const over128 = 'a'.repeat(129);
    const formattedOver128 = formatRendererSource(over128);
    expect(formattedOver128).toMatch(rendererSourceRe);
    expect(formattedOver128).toHaveLength('renderer:'.length + 125);

    const workspaceId = 'ws_0196f8e2-7c90-7a11-b3d4-e5f6a7b8c9d0' as WorkspaceId;
    const genesisHash = '1a2b3c4d'.repeat(8);
    const signingPublicKey = '9f8e7d6c'.repeat(8);
    const sharedPrefix = `lody-loro-repo-db-${workspaceId}-e2ee-${genesisHash}-${signingPublicKey}`;
    const primaryDbName = `${sharedPrefix}-window-primary-0001`;
    const auxiliaryDbName = `${sharedPrefix}-window-auxiliary-0002`;
    expect(primaryDbName.length).toBeGreaterThan(200);
    expect(auxiliaryDbName.length).toBeGreaterThan(200);

    const primarySource = formatRendererSource(primaryDbName);
    const auxiliarySource = formatRendererSource(auxiliaryDbName);
    expect(primarySource).toMatch(rendererSourceRe);
    expect(auxiliarySource).toMatch(rendererSourceRe);
    expect(primarySource).not.toBe(auxiliarySource);
    expect(NativeMetaLegacyCheckSchema.parse({ workspaceId: 'ws', source: primarySource })).toEqual(
      { workspaceId: 'ws', source: primarySource }
    );

    const plaintextRoostDb = roostReplicaDbName('acct-1', workspaceId);
    const encryptedRoostDb = encryptedRoostReplicaDbName(
      encryptedLocalInstance({
        accountId: 'acct-1',
        workspaceId,
        genesisHash,
        signingPublicKey,
      })
    );
    const plaintextRoostSource = formatRendererRoostSource(plaintextRoostDb);
    const encryptedRoostSource = formatRendererRoostSource(encryptedRoostDb);
    expect(plaintextRoostSource).toMatch(rendererSourceRe);
    expect(encryptedRoostSource).toMatch(rendererSourceRe);
    expect(plaintextRoostSource).toHaveLength('renderer:'.length + 70);
    expect(encryptedRoostSource).toHaveLength('renderer:'.length + 70);
    expect(plaintextRoostSource).not.toBe(encryptedRoostSource);
    expect(
      NativeLegacyBacklogBeginSchema.parse({ workspaceId, source: encryptedRoostSource })
    ).toEqual({ workspaceId, source: encryptedRoostSource });
  });

  it.each(['plaintext', 'encrypted'] as const)(
    'replays auxiliary-window offline Roost user turns and permission responses after cross-window toggle-back (%s)',
    async (mode) => {
      const workspaceId = `ws-toggle-${mode}` as WorkspaceId;
      const sessionId = 's-toggle' as SessionId;
      const bucketId = mode === 'encrypted' ? 'lody-ec-bucket' : 'lody-streams';
      const roostDbName =
        mode === 'encrypted'
          ? encryptedRoostReplicaDbName(
              encryptedLocalInstance({
                accountId: 'user-1',
                workspaceId,
                genesisHash: '1a2b3c4d'.repeat(8),
                signingPublicKey: '9f8e7d6c'.repeat(8),
              })
            )
          : roostReplicaDbName('user-1', workspaceId);
      const roostSource = formatRendererRoostSource(roostDbName);

      await replayRendererLegacyBacklog({
        workspaceId,
        replicaName: `lody-loro-repo-db-${workspaceId}:primary`,
        roostDbName,
        bucketId: () => bucketId,
        gatewayOrigins: [],
        storage: createInMemoryStorage() as never,
        docCursors: { load: async () => null, save: async () => {} },
        meta: createEmptyReplayMeta(),
        signal: new AbortController().signal,
      });
      expect(
        activeHarness.settledBySource
          .get(`${workspaceId}\0${roostSource}`)
          ?.has(LEGACY_ROOST_BACKLOG_DONE)
      ).toBe(true);

      markLegacyRoostUse(roostDbName);
      expect(readLegacyRoostUse(roostDbName)).not.toBeNull();
      const assistantTurn = makeAssistantPermissionTurn('a-1', 'req-1');
      activeHarness.seedRoostTurn(sessionId, assistantTurn);
      await seedLegacyRoostDatabase({
        dbName: roostDbName,
        workspaceId,
        sessionId,
        bucketId,
        write: async ({ history, confirmPending }) => {
          await history.accept(
            {
              kind: 'message',
              businessId: 'u-confirmed',
              segmentId: 'primary',
              parents: [],
              content: fromApplicationJson(makeUserTurn('u-confirmed', 'already synced')),
            },
            { seal: true }
          );
          await confirmPending();

          await history.accept(
            {
              kind: 'message',
              businessId: 'u-offline-aux',
              segmentId: 'primary',
              parents: [],
              content: fromApplicationJson(makeUserTurn('u-offline-aux', 'written in aux window')),
            },
            { seal: true }
          );
          await history.respondPermission({
            requestId: 'req-1',
            assistantBusinessId: 'a-1',
            outcome: fromApplicationJson({ outcome: 'selected', optionId: 'allow' }),
            parents: [],
          });
        },
      });

      const replay = await replayRendererLegacyBacklog({
        workspaceId,
        replicaName: `lody-loro-repo-db-${workspaceId}:primary`,
        roostDbName,
        bucketId: () => bucketId,
        gatewayOrigins: [],
        storage: createInMemoryStorage() as never,
        docCursors: { load: async () => null, save: async () => {} },
        meta: createEmptyReplayMeta(),
        signal: new AbortController().signal,
      });

      expect(replay?.deferred).toEqual([]);
      expect(replay?.refused).toEqual([]);
      expect(replay?.written).toBe(2);
      expect(activeHarness.roostAcceptHistory.map((item) => item.turn.id)).toEqual([
        'u-offline-aux',
      ]);
      expect(activeHarness.roostPermissionHistory).toEqual([
        {
          sessionId,
          requestId: 'req-1',
          outcome: { outcome: 'selected', optionId: 'allow' },
          turnId: 'a-1',
        },
      ]);
      expect(readLegacyRoostUse(roostDbName)).toBeNull();
      const roostBegins = activeHarness.begins.filter((each) => each.source === roostSource);
      expect(roostBegins.map((each) => each.restart)).toEqual([undefined, true]);
    }
  );

  it('serializes concurrent primary and auxiliary windows on one shared roostSource with zero duplicate replaceTurn and fixed key cardinality', async () => {
    const workspaceId = 'ws-concurrent' as WorkspaceId;
    const sessionId = 's-concurrent' as SessionId;
    const bucketId = 'lody-streams';
    const roostDbName = roostReplicaDbName('user-1', workspaceId);
    const roostSource = formatRendererRoostSource(roostDbName);

    const existingUserTurn = makeUserTurn('u-edit', 'hello', { status: 'pending' });
    activeHarness.seedRoostTurn(sessionId, existingUserTurn);
    await seedLegacyRoostDatabase({
      dbName: roostDbName,
      workspaceId,
      sessionId,
      bucketId,
      write: async ({ history }) => {
        const primary = await history.accept(
          {
            kind: 'message',
            businessId: 'u-edit',
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(existingUserTurn),
          },
          { seal: true }
        );
        await history.acceptState({
          businessId: 'u-edit',
          primaryTurnId: primary.turnId,
          suffix: 'state-1',
          content: fromApplicationJson(makeUserTurn('u-edit', 'hello', { status: 'handled' })),
          parents: [],
          seal: true,
        });
      },
    });

    const enteredReplace = createDeferredWaiter();
    const releaseReplace = createDeferredWaiter();
    const auxRetrySignal = createDeferredWaiter();
    let inFlightReplace = 0;
    let maxConcurrentReplace = 0;
    activeHarness.onRoostReplaceTurn = async () => {
      inFlightReplace += 1;
      maxConcurrentReplace = Math.max(maxConcurrentReplace, inFlightReplace);
      enteredReplace.resolve(true);
      await releaseReplace.promise;
      inFlightReplace -= 1;
    };
    activeHarness.onWaitForRemote = async (timeoutMs) => {
      if (timeoutMs <= 1) return false;
      return await auxRetrySignal.promise;
    };

    const auxRounds: Array<readonly string[]> = [];
    const auxSessionDocId = `session-${sessionId}`;
    const auxLoroDoc = createLoroDocWithQueuedInput('q-concurrent', 'u-edit');
    const primaryPromise = replayRendererLegacyBacklog({
      workspaceId,
      replicaName: `lody-loro-repo-db-${workspaceId}:primary`,
      roostDbName,
      bucketId: () => bucketId,
      gatewayOrigins: [],
      storage: createInMemoryStorage() as never,
      docCursors: { load: async () => null, save: async () => {} },
      meta: createEmptyReplayMeta(),
      signal: new AbortController().signal,
    });

    await enteredReplace.promise;

    const auxPromise = replayRendererLegacyBacklog({
      workspaceId,
      replicaName: `lody-loro-repo-db-${workspaceId}:aux-1`,
      roostDbName,
      bucketId: () => bucketId,
      gatewayOrigins: [],
      storage: createInMemoryStorage({
        docs: new Map([[auxSessionDocId, auxLoroDoc]]),
      }) as never,
      docCursors: { load: async () => null, save: async () => {} },
      meta: createEmptyReplayMeta(),
      signal: new AbortController().signal,
      onRound: (round) => {
        auxRounds.push([...round.deferred]);
      },
    });

    await vi.waitFor(() => {
      expect(auxRounds).toEqual([['roost-lock', `session:${auxSessionDocId}`]]);
    });
    expect(activeHarness.activeClaims.has(`${workspaceId}\0${roostSource}`)).toBe(true);
    expect(activeHarness.appliedPatches).toEqual([]);

    releaseReplace.resolve(true);
    await primaryPromise;
    auxRetrySignal.resolve(true);
    const auxFinal = await auxPromise;

    expect(auxFinal?.deferred).toEqual([]);
    expect(maxConcurrentReplace).toBe(1);
    expect(activeHarness.roostReplaceHistory).toHaveLength(1);
    expect(activeHarness.roostReplaceHistory[0]?.turn).toMatchObject({ status: 'handled' });
    expect(activeHarness.appliedPatches).toEqual([]);

    for (let i = 2; i <= 10; i += 1) {
      await replayRendererLegacyBacklog({
        workspaceId,
        replicaName: `lody-loro-repo-db-${workspaceId}:aux-${i}`,
        roostDbName,
        bucketId: () => bucketId,
        gatewayOrigins: [],
        storage: createInMemoryStorage() as never,
        docCursors: { load: async () => null, save: async () => {} },
        meta: createEmptyReplayMeta(),
        signal: new AbortController().signal,
      });
    }
    expect(activeHarness.roostSourcesForWorkspace(workspaceId)).toEqual([roostSource]);
    expect(activeHarness.roostReplaceHistory).toHaveLength(1);
  });

  it('collapses multiple unconfirmed state updates to the latest across retries and refuses to overwrite resolved remote proposals', async () => {
    const workspaceId = 'ws-state-dedupe' as WorkspaceId;
    const sessionId = 's-state' as SessionId;
    const bucketId = 'lody-streams';
    const roostDbName = roostReplicaDbName('user-1', workspaceId);

    const baseUserTurn = makeUserTurn('u-multi', 'draft', { status: 'pending' });
    const olderState = makeUserTurn('u-multi', 'draft', { status: 'processing', read: false });
    const newerState = makeUserTurn('u-multi', 'draft', { status: 'handled', read: true });
    const remoteSavedRoleProposal = makeRoleProposalTurn('sys-role', 'saved');
    const staleOfflineRoleProposal = makeRoleProposalTurn('sys-role', 'dismissed');
    const remoteCreatedScheduleProposal = makeScheduleProposalTurn(
      'sys-sched',
      'created',
      'sched-remote-1'
    );
    const staleOfflineScheduleProposal = makeScheduleProposalTurn('sys-sched', 'dismissed');

    activeHarness.seedRoostTurn(sessionId, baseUserTurn);
    activeHarness.seedRoostTurn(sessionId, remoteSavedRoleProposal);
    activeHarness.seedRoostTurn(sessionId, remoteCreatedScheduleProposal);

    await seedLegacyRoostDatabase({
      dbName: roostDbName,
      workspaceId,
      sessionId,
      bucketId,
      write: async ({ history, confirmPending }) => {
        const userPrimary = await history.accept(
          {
            kind: 'message',
            businessId: 'u-multi',
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(baseUserTurn),
          },
          { seal: true }
        );
        const rolePrimary = await history.accept(
          {
            kind: 'message',
            businessId: 'sys-role',
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(makeRoleProposalTurn('sys-role')),
          },
          { seal: true }
        );
        const schedPrimary = await history.accept(
          {
            kind: 'message',
            businessId: 'sys-sched',
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(makeScheduleProposalTurn('sys-sched')),
          },
          { seal: true }
        );
        await confirmPending();

        await history.acceptState({
          businessId: 'u-multi',
          primaryTurnId: userPrimary.turnId,
          suffix: 'older',
          content: fromApplicationJson(olderState),
          parents: [],
          seal: true,
        });
        await history.acceptState({
          businessId: 'u-multi',
          primaryTurnId: userPrimary.turnId,
          suffix: 'newer',
          content: fromApplicationJson(newerState),
          parents: [],
          seal: true,
        });
        await history.acceptState({
          businessId: 'sys-role',
          primaryTurnId: rolePrimary.turnId,
          suffix: 'stale-dismiss',
          content: fromApplicationJson(staleOfflineRoleProposal),
          parents: [],
          seal: true,
        });
        await history.acceptState({
          businessId: 'sys-sched',
          primaryTurnId: schedPrimary.turnId,
          suffix: 'stale-sched-dismiss',
          content: fromApplicationJson(staleOfflineScheduleProposal),
          parents: [],
          seal: true,
        });
      },
    });

    let replaceAttempts = 0;
    activeHarness.onRoostReplaceTurn = async () => {
      replaceAttempts += 1;
      if (replaceAttempts === 1) throw new Error('ENGINE_STARTING');
    };
    activeHarness.onWaitForRemote = async (timeoutMs) => timeoutMs > 1;

    const rounds: Array<{ readonly written: number; readonly deferred: readonly string[] }> = [];
    const final = await replayRendererLegacyBacklog({
      workspaceId,
      replicaName: `lody-loro-repo-db-${workspaceId}:primary`,
      roostDbName,
      bucketId: () => bucketId,
      gatewayOrigins: [],
      storage: createInMemoryStorage() as never,
      docCursors: { load: async () => null, save: async () => {} },
      meta: createEmptyReplayMeta(),
      signal: new AbortController().signal,
      onRound: (round) => rounds.push({ written: round.written, deferred: [...round.deferred] }),
    });

    expect(rounds).toHaveLength(2);
    expect(rounds[0]?.deferred).toHaveLength(1);
    expect(final?.deferred).toEqual([]);
    expect(final?.refused).toEqual([]);
    expect(activeHarness.roostReplaceHistory).toHaveLength(1);
    expect(activeHarness.roostReplaceHistory[0]?.turnId).toBe('u-multi');
    expect(activeHarness.roostReplaceHistory[0]?.turn).toMatchObject({
      status: 'handled',
      read: true,
    });
    expect(activeHarness.roostTurns.get(sessionId)?.get('sys-role')).toEqual(
      remoteSavedRoleProposal
    );
    expect(activeHarness.roostTurns.get(sessionId)?.get('sys-sched')).toEqual(
      remoteCreatedScheduleProposal
    );
  });

  it('defers dependent state updates when the primary user turn defers in the same round', async () => {
    const workspaceId = 'ws-primary-defer' as WorkspaceId;
    const sessionId = 's-primary-defer' as SessionId;
    const bucketId = 'lody-streams';
    const roostDbName = roostReplicaDbName('user-1', workspaceId);
    const initialTurn = makeUserTurn('u-dep', 'hello', { status: 'pending' });
    const updatedTurn = makeUserTurn('u-dep', 'hello', { status: 'handled', read: true });

    await seedLegacyRoostDatabase({
      dbName: roostDbName,
      workspaceId,
      sessionId,
      bucketId,
      write: async ({ history }) => {
        const primary = await history.accept(
          {
            kind: 'message',
            businessId: 'u-dep',
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(initialTurn),
          },
          { seal: true }
        );
        await history.acceptState({
          businessId: 'u-dep',
          primaryTurnId: primary.turnId,
          suffix: 'state-after-primary',
          content: fromApplicationJson(updatedTurn),
          parents: [],
          seal: true,
        });
      },
    });

    let acceptAttempts = 0;
    activeHarness.onRoostAcceptUserTurn = async () => {
      acceptAttempts += 1;
      if (acceptAttempts === 1) throw new Error('ENGINE_STARTING');
    };
    activeHarness.onWaitForRemote = async (timeoutMs) => timeoutMs > 1;

    const rounds: Array<readonly string[]> = [];
    const final = await replayRendererLegacyBacklog({
      workspaceId,
      replicaName: `lody-loro-repo-db-${workspaceId}:primary`,
      roostDbName,
      bucketId: () => bucketId,
      gatewayOrigins: [],
      storage: createInMemoryStorage() as never,
      docCursors: { load: async () => null, save: async () => {} },
      meta: createEmptyReplayMeta(),
      signal: new AbortController().signal,
      onRound: (round) => rounds.push([...round.deferred]),
    });

    expect(rounds).toHaveLength(2);
    expect(rounds[0]).toHaveLength(2);
    expect(final?.deferred).toEqual([]);
    expect(activeHarness.roostAcceptHistory.map((item) => item.turn.id)).toEqual(['u-dep']);
    expect(activeHarness.roostReplaceHistory).toHaveLength(1);
    expect(activeHarness.roostReplaceHistory[0]?.turn).toMatchObject({
      status: 'handled',
      read: true,
    });
  });

  it('defers queued Loro inputs when hasTurn hits transient scope, read-denied, or meta-unpulled errors and succeeds on retry', async () => {
    const workspaceId = 'ws-has-turn' as WorkspaceId;
    const sessionId = 's-queue' as SessionId;
    const docId = `session-${sessionId}`;
    const doc = createLoroDocWithQueuedInput('q-1', 'u-queued-1');

    let syncCalls = 0;
    let readCalls = 0;
    activeHarness.onRoostSync = async () => {
      syncCalls += 1;
      if (syncCalls === 1) throw new Error('native_meta_scope_denied');
      if (syncCalls === 3) throw new Error('native_roost_meta_unpulled');
      return true;
    };
    activeHarness.onRoostReadTurns = async (_sid, turnIds) => {
      readCalls += 1;
      if (readCalls === 1) throw new Error('native_doc_read_denied');
      return turnIds.map(() => ({ state: 'missing' as const }));
    };
    activeHarness.onWaitForRemote = async (timeoutMs) => timeoutMs > 1;

    const rounds: Array<{
      readonly written: number;
      readonly refused: readonly { key: string; reason: string }[];
      readonly deferred: readonly string[];
    }> = [];
    const final = await replayRendererLegacyBacklog({
      workspaceId,
      replicaName: `lody-loro-repo-db-${workspaceId}:primary`,
      roostDbName: roostReplicaDbName('user-1', workspaceId),
      bucketId: () => 'lody-streams',
      gatewayOrigins: [],
      storage: createInMemoryStorage({ docs: new Map([[docId, doc]]) }) as never,
      docCursors: { load: async () => null, save: async () => {} },
      meta: createEmptyReplayMeta(),
      signal: new AbortController().signal,
      onRound: (round) =>
        rounds.push({
          written: round.written,
          refused: [...round.refused],
          deferred: [...round.deferred],
        }),
    });

    expect(rounds).toHaveLength(4);
    for (const earlier of rounds.slice(0, 3)) {
      expect(earlier.refused).toEqual([]);
      expect(earlier.deferred).toEqual([`queued:${docId}:q-1`]);
    }
    expect(final?.refused).toEqual([]);
    expect(final?.deferred).toEqual([]);
    expect(final?.written).toBe(1);
    expect(activeHarness.mqByDocId.get(docId)).toEqual([
      { id: 'q-1', userTurnId: 'u-queued-1', text: 'queued body' },
    ]);
  });

  it('defers Roost sessions on native_roost_meta_unpulled and deferredMetaDocs, refusing only confirmed deleted or mismatched sessions', async () => {
    const workspaceId = 'ws-unpulled' as WorkspaceId;
    const bucketId = 'lody-streams';
    const roostDbName = roostReplicaDbName('user-1', workspaceId);

    for (const [sid, turnId] of [
      ['s-unpulled', 'u-unpulled'],
      ['s-deleted', 'u-deleted'],
      ['s-loro', 'u-loro'],
      ['s-meta-deferred', 'u-meta-deferred'],
    ] as const) {
      await seedLegacyRoostDatabase({
        dbName: roostDbName,
        workspaceId,
        sessionId: sid as SessionId,
        bucketId,
        write: async ({ history }) => {
          await history.accept(
            {
              kind: 'message',
              businessId: turnId,
              segmentId: 'primary',
              parents: [],
              content: fromApplicationJson(makeUserTurn(turnId, `text-${sid}`)),
            },
            { seal: true }
          );
        },
      });
    }

    const metaFlock = new Flock();
    metaFlock.put(['e', 'session-s-meta-deferred'], true);

    let metaCommitCalls = 0;
    let unpulledSyncCalls = 0;
    const sMetaSessionVersionCalls: number[] = [];
    activeHarness.onSessionVersion = async (docId) => {
      if (docId === 'session-s-meta-deferred') sMetaSessionVersionCalls.push(metaCommitCalls);
      if (docId === 'session-s-deleted') return { pulled: true, version: {}, deleted: true };
      return { pulled: true, version: { '1': 1 } };
    };
    activeHarness.onRoostSync = async (sid) => {
      if (sid === 's-unpulled') {
        unpulledSyncCalls += 1;
        if (unpulledSyncCalls === 1) throw new Error('native_roost_meta_unpulled');
      }
      if (sid === 's-loro') throw new Error('native_roost_session_mismatch');
      return true;
    };
    activeHarness.onWaitForRemote = async (timeoutMs) => timeoutMs > 1;

    const rounds: Array<{
      readonly refused: readonly { key: string; reason: string }[];
      readonly deferred: readonly string[];
    }> = [];
    const final = await replayRendererLegacyBacklog({
      workspaceId,
      replicaName: `lody-loro-repo-db-${workspaceId}:primary`,
      roostDbName,
      bucketId: () => bucketId,
      gatewayOrigins: [],
      storage: createInMemoryStorage({ meta: metaFlock }) as never,
      docCursors: { load: async () => null, save: async () => {} },
      meta: createEmptyReplayMeta(async () => {
        metaCommitCalls += 1;
        if (metaCommitCalls === 1) throw new Error('ENGINE_STARTING');
        return { outcome: 'committed', revision: metaCommitCalls };
      }),
      signal: new AbortController().signal,
      onRound: (round) =>
        rounds.push({ refused: [...round.refused], deferred: [...round.deferred] }),
    });

    expect(rounds).toHaveLength(2);
    expect(rounds[0]?.deferred).toEqual([
      'meta:session-s-meta-deferred',
      'roost-session:s-meta-deferred',
      'roost-session:s-unpulled',
    ]);
    expect(rounds[0]?.refused).toEqual([
      { key: 'roost-session:s-deleted', reason: 'session_deleted' },
      { key: 'roost-session:s-loro', reason: 'native_roost_session_mismatch' },
    ]);
    expect(sMetaSessionVersionCalls).toEqual([2]);
    expect(final?.deferred).toEqual([]);
    expect(activeHarness.roostAcceptHistory.map((item) => item.turn.id).sort()).toEqual([
      'u-meta-deferred',
      'u-unpulled',
    ]);
  });

  it('executes Meta -> Roost -> Loro mq in order so Phase 3 hasTurn immediately skips q-1 on round 1', async () => {
    const workspaceId = 'ws-order' as WorkspaceId;
    const sessionId = 's-order' as SessionId;
    const docId = `session-${sessionId}`;
    const bucketId = 'lody-streams';
    const roostDbName = roostReplicaDbName('user-1', workspaceId);

    const metaFlock = new Flock();
    metaFlock.put(['e', docId], true);
    metaFlock.put(['m', docId, 'title'], 'Order test');

    const loroDoc = createLoroDocWithQueuedInput('q-1', 'u-1');

    await seedLegacyRoostDatabase({
      dbName: roostDbName,
      workspaceId,
      sessionId,
      bucketId,
      write: async ({ history }) => {
        await history.accept(
          {
            kind: 'message',
            businessId: 'u-1',
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(makeUserTurn('u-1', 'crash recovery turn')),
          },
          { seal: true }
        );
      },
    });

    const rounds: number[] = [];
    const final = await replayRendererLegacyBacklog({
      workspaceId,
      replicaName: `lody-loro-repo-db-${workspaceId}:primary`,
      roostDbName,
      bucketId: () => bucketId,
      gatewayOrigins: [],
      storage: createInMemoryStorage({
        meta: metaFlock,
        docs: new Map([[docId, loroDoc]]),
      }) as never,
      docCursors: { load: async () => null, save: async () => {} },
      meta: createEmptyReplayMeta(),
      signal: new AbortController().signal,
      onRound: (round) => rounds.push(round.written),
    });

    expect(rounds).toHaveLength(1);
    expect(final?.deferred).toEqual([]);
    expect(final?.refused).toEqual([]);
    expect(activeHarness.roostAcceptHistory.map((item) => item.turn.id)).toEqual(['u-1']);
    expect(activeHarness.appliedPatches).toEqual([]);
    expect(activeHarness.mqByDocId.get(docId)).toBeUndefined();

    const metaIdx = activeHarness.timeline.findIndex((entry) =>
      entry.startsWith(`commitMeta:ensure-doc:${docId}`)
    );
    const roostWriteIdx = activeHarness.timeline.indexOf(`roostAcceptUserTurn:${sessionId}:u-1`);
    const hasTurnReadIdx = activeHarness.timeline.indexOf(`roostReadTurns:${sessionId}:u-1`);
    expect(metaIdx).toBeGreaterThanOrEqual(0);
    expect(roostWriteIdx).toBeGreaterThan(metaIdx);
    expect(hasTurnReadIdx).toBeGreaterThan(roostWriteIdx);
  });

  it('replays shared Roost IDB once when upgrading from PR-E3 where Loro source already holds replica-done', async () => {
    const workspaceId = 'ws-upgrade' as WorkspaceId;
    const sessionId = 's-upgrade' as SessionId;
    const bucketId = 'lody-streams';
    const replicaName = `lody-loro-repo-db-${workspaceId}:primary`;
    const loroSource = formatRendererSource(replicaName);
    const roostDbName = roostReplicaDbName('user-1', workspaceId);
    const roostSource = formatRendererRoostSource(roostDbName);

    activeHarness.seedSettled(workspaceId, loroSource, [LEGACY_BACKLOG_DONE]);

    await seedLegacyRoostDatabase({
      dbName: roostDbName,
      workspaceId,
      sessionId,
      bucketId,
      write: async ({ history }) => {
        await history.accept(
          {
            kind: 'message',
            businessId: 'u-upgrade-1',
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(makeUserTurn('u-upgrade-1', 'pre-E4 offline turn')),
          },
          { seal: true }
        );
      },
    });

    const first = await replayRendererLegacyBacklog({
      workspaceId,
      replicaName,
      roostDbName,
      bucketId: () => bucketId,
      gatewayOrigins: [],
      storage: createInMemoryStorage() as never,
      docCursors: { load: async () => null, save: async () => {} },
      meta: createEmptyReplayMeta(),
      signal: new AbortController().signal,
    });
    expect(first?.written).toBe(1);
    expect(first?.deferred).toEqual([]);
    expect(activeHarness.roostAcceptHistory.map((item) => item.turn.id)).toEqual(['u-upgrade-1']);
    expect(
      activeHarness.settledBySource
        .get(`${workspaceId}\0${roostSource}`)
        ?.has(LEGACY_ROOST_BACKLOG_DONE)
    ).toBe(true);

    const second = await replayRendererLegacyBacklog({
      workspaceId,
      replicaName,
      roostDbName,
      bucketId: () => bucketId,
      gatewayOrigins: [],
      storage: createInMemoryStorage() as never,
      docCursors: { load: async () => null, save: async () => {} },
      meta: createEmptyReplayMeta(),
      signal: new AbortController().signal,
    });
    expect(second?.written).toBe(0);
    expect(activeHarness.roostAcceptHistory).toHaveLength(1);
  });

  it('keeps replay error classification fail-closed across Loro and Roost transient vs permanent errors', () => {
    for (const transient of [
      new Error('native_roost_pull_incomplete'),
      new Error('native_roost_meta_unpulled'),
      new Error('e2ee_upgrade_required'),
      new Error('native_access_lost'),
      new Error('ENGINE_STARTING'),
    ]) {
      expect(isPermanentReplayRefusal(transient)).toBe(false);
      expect(isPermanentRoostReplayRefusal(transient)).toBe(false);
    }

    for (const roostTransient of [
      new Error('native_meta_scope_denied'),
      new Error('native_meta_view_denied'),
      new Error('native_doc_read_denied'),
      new Error('native_roost_closed'),
      new Error('native_roost_unsupported'),
      new StoreError('closed', 'closed'),
      new Error('ECONNRESET'),
    ]) {
      expect(isPermanentRoostReplayRefusal(roostTransient)).toBe(false);
    }

    for (const roostPermanent of [
      new StoreError('invalid', 'bad turn'),
      new StoreError('unauthorized', 'forbidden'),
      new StoreError('conflict', 'duplicate'),
      new StoreError('sealed', 'already sealed'),
      new Error('native_doc_write_denied'),
      new Error('native_roost_session_mismatch'),
      new Error('invalid_roost_payload'),
    ]) {
      expect(isPermanentRoostReplayRefusal(roostPermanent)).toBe(true);
    }

    markLegacyRoostUse('db-clear-check');
    const token = readLegacyRoostUse('db-clear-check');
    expect(token).not.toBeNull();
    clearLegacyRoostUse('db-clear-check', 'wrong-token');
    expect(readLegacyRoostUse('db-clear-check')).toBe(token);
    clearLegacyRoostUse('db-clear-check', token!);
    expect(readLegacyRoostUse('db-clear-check')).toBeNull();
  });

  it('preserves settled progress across windows after T0 restart and catches concurrent T1 writes without stranding any session', async () => {
    const workspaceId = 'ws-multi-t0-t1' as WorkspaceId;
    const s1 = 's1' as SessionId;
    const s2 = 's2' as SessionId;
    const bucketId = 'lody-streams';
    const roostDbName = roostReplicaDbName('user-1', workspaceId);
    const roostSource = formatRendererRoostSource(roostDbName);

    const s2Base = makeUserTurn('u2', 'base', { status: 'pending' });
    activeHarness.seedRoostTurn(s2, s2Base);
    await seedLegacyRoostDatabase({
      dbName: roostDbName,
      workspaceId,
      sessionId: s1,
      bucketId,
      write: async ({ history }) => {
        await history.accept(
          {
            kind: 'message',
            businessId: 'u1',
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(makeUserTurn('u1', 'offline in s1')),
          },
          { seal: true }
        );
      },
    });
    await seedLegacyRoostDatabase({
      dbName: roostDbName,
      workspaceId,
      sessionId: s2,
      bucketId,
      write: async ({ history, confirmPending }) => {
        const primary = await history.accept(
          {
            kind: 'message',
            businessId: 'u2',
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(s2Base),
          },
          { seal: true }
        );
        await confirmPending();
        await history.acceptState({
          businessId: 'u2',
          primaryTurnId: primary.turnId,
          suffix: 'u2-state-1',
          content: fromApplicationJson(makeUserTurn('u2', 'base', { status: 'handled' })),
          parents: [],
          seal: true,
        });
      },
    });

    markLegacyRoostUse(roostDbName);
    let s1SyncAttempts = 0;
    const w1Abort = new AbortController();
    activeHarness.onRoostSync = async (sid) => {
      if (sid === s1) {
        s1SyncAttempts += 1;
        if (s1SyncAttempts === 1) throw new Error('ENGINE_STARTING');
      }
      return true;
    };
    activeHarness.onWaitForRemote = async (timeoutMs) => {
      if (timeoutMs > 1) w1Abort.abort();
      return false;
    };

    const w1Rounds: Array<readonly string[]> = [];
    await replayRendererLegacyBacklog({
      workspaceId,
      replicaName: `lody-loro-repo-db-${workspaceId}:w1`,
      roostDbName,
      bucketId: () => bucketId,
      gatewayOrigins: [],
      storage: createInMemoryStorage() as never,
      docCursors: { load: async () => null, save: async () => {} },
      meta: createEmptyReplayMeta(),
      signal: w1Abort.signal,
      onRound: (round) => w1Rounds.push([...round.deferred]),
    });

    expect(w1Rounds).toEqual([['roost-session:s1']]);
    expect(readLegacyRoostUse(roostDbName)).toBeNull();
    expect(
      activeHarness.settledBySource.get(`${workspaceId}\0${roostSource}`)?.has('roost-session:s2')
    ).toBe(true);
    expect(
      activeHarness.settledBySource
        .get(`${workspaceId}\0${roostSource}`)
        ?.has(LEGACY_ROOST_BACKLOG_DONE)
    ).toBe(false);
    expect(activeHarness.roostReplaceHistory).toHaveLength(1);

    let injectedConcurrentT1 = false;
    activeHarness.onRoostAcceptUserTurn = async (sid, turn) => {
      if (sid === s1 && turn.id === 'u1' && !injectedConcurrentT1) {
        injectedConcurrentT1 = true;
        markLegacyRoostUse(roostDbName);
        await seedLegacyRoostDatabase({
          dbName: roostDbName,
          workspaceId,
          sessionId: s2,
          bucketId,
          write: async ({ history }) => {
            await history.accept(
              {
                kind: 'message',
                businessId: 'u2-new',
                segmentId: 'primary',
                parents: [],
                content: fromApplicationJson(makeUserTurn('u2-new', 'written during T1')),
              },
              { seal: true }
            );
          },
        });
      }
    };
    activeHarness.onWaitForRemote = async (timeoutMs) => timeoutMs > 1;

    const w2Rounds: Array<readonly string[]> = [];
    const w2Final = await replayRendererLegacyBacklog({
      workspaceId,
      replicaName: `lody-loro-repo-db-${workspaceId}:w2`,
      roostDbName,
      bucketId: () => bucketId,
      gatewayOrigins: [],
      storage: createInMemoryStorage() as never,
      docCursors: { load: async () => null, save: async () => {} },
      meta: createEmptyReplayMeta(),
      signal: new AbortController().signal,
      onRound: (round) => w2Rounds.push([...round.deferred]),
    });

    expect(w2Rounds).toEqual([['roost-restart'], []]);
    expect(w2Final?.deferred).toEqual([]);
    expect(readLegacyRoostUse(roostDbName)).toBeNull();
    expect(activeHarness.roostReplaceHistory).toHaveLength(1);
    expect(activeHarness.roostAcceptHistory.map((item) => item.turn.id)).toEqual([
      'u1',
      'u1',
      'u2-new',
    ]);
    expect(activeHarness.roostTurns.get(s1)?.get('u1')).toBeDefined();
    expect(activeHarness.roostTurns.get(s2)?.get('u2-new')).toBeDefined();
    expect(
      activeHarness.settledBySource
        .get(`${workspaceId}\0${roostSource}`)
        ?.has(LEGACY_ROOST_BACKLOG_DONE)
    ).toBe(true);
    const roostBegins = activeHarness.begins.filter((each) => each.source === roostSource);
    expect(roostBegins.map((each) => each.restart)).toEqual([true, undefined, true]);
  });

  it('does not starve unrelated Loro sessions when roostSupported is false and settles Roost done when zero unconfirmed turns exist', async () => {
    const workspaceConfirmed = 'ws-unsupported-confirmed' as WorkspaceId;
    const confirmedRoostDb = roostReplicaDbName('user-1', workspaceConfirmed);
    const confirmedRoostSource = formatRendererRoostSource(confirmedRoostDb);
    const loroDocConfirmed = createLoroDocWithQueuedInput('q-loro-1', 'u-loro-1');
    await seedLegacyRoostDatabase({
      dbName: confirmedRoostDb,
      workspaceId: workspaceConfirmed,
      sessionId: 's-confirmed' as SessionId,
      bucketId: 'lody-streams',
      write: async ({ history, confirmPending }) => {
        await history.accept(
          {
            kind: 'message',
            businessId: 'u-already-confirmed',
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(makeUserTurn('u-already-confirmed', 'synced')),
          },
          { seal: true }
        );
        await confirmPending();
      },
    });

    let supportedCalls = 0;
    activeHarness.onRoostSupported = async () => {
      supportedCalls += 1;
      return false;
    };

    const confirmedReplay = await replayRendererLegacyBacklog({
      workspaceId: workspaceConfirmed,
      replicaName: `lody-loro-repo-db-${workspaceConfirmed}:primary`,
      roostDbName: confirmedRoostDb,
      bucketId: () => 'lody-streams',
      gatewayOrigins: [],
      storage: createInMemoryStorage({
        docs: new Map([['session-s-loro', loroDocConfirmed]]),
      }) as never,
      docCursors: { load: async () => null, save: async () => {} },
      meta: createEmptyReplayMeta(),
      signal: new AbortController().signal,
    });

    expect(confirmedReplay?.deferred).toEqual([]);
    expect(confirmedReplay?.written).toBe(1);
    expect(activeHarness.mqByDocId.get('session-s-loro')).toEqual([
      { id: 'q-loro-1', userTurnId: 'u-loro-1', text: 'queued body' },
    ]);
    expect(
      activeHarness.settledBySource
        .get(`${workspaceConfirmed}\0${confirmedRoostSource}`)
        ?.has(LEGACY_ROOST_BACKLOG_DONE)
    ).toBe(true);
    expect(supportedCalls).toBe(1);

    const workspaceMixed = 'ws-unsupported-mixed' as WorkspaceId;
    const mixedRoostDb = roostReplicaDbName('user-1', workspaceMixed);
    await seedLegacyRoostDatabase({
      dbName: mixedRoostDb,
      workspaceId: workspaceMixed,
      sessionId: 's-roost-pending' as SessionId,
      bucketId: 'lody-streams',
      write: async ({ history }) => {
        await history.accept(
          {
            kind: 'message',
            businessId: 'u-roost-pending',
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(makeUserTurn('u-roost-pending', 'offline')),
          },
          { seal: true }
        );
      },
    });

    const mixedAbort = new AbortController();
    let mixedSupportedAttempts = 0;
    activeHarness.onRoostSupported = async () => {
      mixedSupportedAttempts += 1;
      if (mixedSupportedAttempts === 1) throw new Error('ENGINE_STARTING');
      return false;
    };
    activeHarness.onWaitForRemote = async (timeoutMs) => {
      if (timeoutMs <= 1) return false;
      if (mixedSupportedAttempts >= 2) {
        mixedAbort.abort();
        return false;
      }
      return true;
    };

    const mixedRounds: Array<readonly string[]> = [];
    await replayRendererLegacyBacklog({
      workspaceId: workspaceMixed,
      replicaName: `lody-loro-repo-db-${workspaceMixed}:primary`,
      roostDbName: mixedRoostDb,
      bucketId: () => 'lody-streams',
      gatewayOrigins: [],
      storage: createInMemoryStorage({
        docs: new Map([
          ['session-s-roost-pending', createLoroDocWithQueuedInput('q-roost', 'u-roost-pending')],
          ['session-s-pure-loro', createLoroDocWithQueuedInput('q-pure', 'u-pure')],
        ]),
      }) as never,
      docCursors: { load: async () => null, save: async () => {} },
      meta: createEmptyReplayMeta(),
      signal: mixedAbort.signal,
      onRound: (round) => mixedRounds.push([...round.deferred]),
    });

    expect(mixedRounds[0]).toEqual([
      `roost-unsupported:${workspaceMixed}`,
      'session:session-s-roost-pending',
      'session:session-s-pure-loro',
    ]);
    expect(mixedRounds[1]).toEqual([
      'roost-session:s-roost-pending',
      'session:session-s-roost-pending',
    ]);
    expect(activeHarness.mqByDocId.get('session-s-pure-loro')).toEqual([
      { id: 'q-pure', userTurnId: 'u-pure', text: 'queued body' },
    ]);
    expect(activeHarness.mqByDocId.get('session-s-roost-pending')).toBeUndefined();
  });

  it('aborts cleanly mid-Phase-2, releasing claims and IDB without touching later sessions or settling done', async () => {
    const workspaceId = 'ws-abort-mid' as WorkspaceId;
    const s1 = 's-abort-1' as SessionId;
    const s2 = 's-abort-2' as SessionId;
    const bucketId = 'lody-streams';
    const replicaName = `lody-loro-repo-db-${workspaceId}:primary`;
    const loroSource = formatRendererSource(replicaName);
    const roostDbName = roostReplicaDbName('user-1', workspaceId);
    const roostSource = formatRendererRoostSource(roostDbName);

    for (const [sid, turnId] of [
      [s1, 'u-a1'],
      [s2, 'u-a2'],
    ] as const) {
      await seedLegacyRoostDatabase({
        dbName: roostDbName,
        workspaceId,
        sessionId: sid,
        bucketId,
        write: async ({ history }) => {
          await history.accept(
            {
              kind: 'message',
              businessId: turnId,
              segmentId: 'primary',
              parents: [],
              content: fromApplicationJson(makeUserTurn(turnId, `body-${turnId}`)),
            },
            { seal: true }
          );
        },
      });
    }

    const controller = new AbortController();
    activeHarness.onRoostAcceptUserTurn = async (sid) => {
      if (sid === s1) controller.abort();
    };

    const aborted = await replayRendererLegacyBacklog({
      workspaceId,
      replicaName,
      roostDbName,
      bucketId: () => bucketId,
      gatewayOrigins: [],
      storage: createInMemoryStorage({
        docs: new Map([[`session-${s2}`, createLoroDocWithQueuedInput('q-a2', 'u-a2')]]),
      }) as never,
      docCursors: { load: async () => null, save: async () => {} },
      meta: createEmptyReplayMeta(),
      signal: controller.signal,
    });

    expect(aborted).toBeUndefined();
    expect(activeHarness.activeClaims.size).toBe(0);
    expect(activeHarness.timeline).not.toContain(`sessionVersion:session-${s2}`);
    expect(activeHarness.timeline).not.toContain(`roostSync:${s2}`);
    expect(activeHarness.appliedPatches).toEqual([]);
    expect(
      activeHarness.settledBySource
        .get(`${workspaceId}\0${roostSource}`)
        ?.has(LEGACY_ROOST_BACKLOG_DONE)
    ).toBe(false);
    expect(
      activeHarness.settledBySource.get(`${workspaceId}\0${loroSource}`)?.has(LEGACY_BACKLOG_DONE)
    ).toBe(false);

    activeHarness.onRoostAcceptUserTurn = undefined;
    const resumed = await replayRendererLegacyBacklog({
      workspaceId,
      replicaName,
      roostDbName,
      bucketId: () => bucketId,
      gatewayOrigins: [],
      storage: createInMemoryStorage({
        docs: new Map([[`session-${s2}`, createLoroDocWithQueuedInput('q-a2', 'u-a2')]]),
      }) as never,
      docCursors: { load: async () => null, save: async () => {} },
      meta: createEmptyReplayMeta(),
      signal: new AbortController().signal,
    });

    expect(resumed?.deferred).toEqual([]);
    expect(activeHarness.roostAcceptHistory.map((item) => item.turn.id)).toEqual([
      'u-a1',
      'u-a1',
      'u-a2',
    ]);
    expect(activeHarness.appliedPatches).toEqual([]);
    expect(
      activeHarness.settledBySource
        .get(`${workspaceId}\0${roostSource}`)
        ?.has(LEGACY_ROOST_BACKLOG_DONE)
    ).toBe(true);
    expect(
      activeHarness.settledBySource.get(`${workspaceId}\0${loroSource}`)?.has(LEGACY_BACKLOG_DONE)
    ).toBe(true);
  });

  it('catches T1 arriving during beginLegacyBacklog on an already roost-replica-done source before Phase 3 runs', async () => {
    const workspaceId = 'ws-t1-during-begin' as WorkspaceId;
    const sessionId = 's-race' as SessionId;
    const docId = `session-${sessionId}`;
    const bucketId = 'lody-streams';
    const roostDbName = roostReplicaDbName('user-1', workspaceId);
    const roostSource = formatRendererRoostSource(roostDbName);

    activeHarness.seedSettled(workspaceId, roostSource, [LEGACY_ROOST_BACKLOG_DONE]);
    let injected = false;
    activeHarness.duringBegin = async (input) => {
      if (input.source === roostSource && !input.restart && !injected) {
        injected = true;
        markLegacyRoostUse(roostDbName);
        await seedLegacyRoostDatabase({
          dbName: roostDbName,
          workspaceId,
          sessionId,
          bucketId,
          write: async ({ history }) => {
            await history.accept(
              {
                kind: 'message',
                businessId: 'u-race-t1',
                segmentId: 'primary',
                parents: [],
                content: fromApplicationJson(makeUserTurn('u-race-t1', 'raced during begin')),
              },
              { seal: true }
            );
          },
        });
      }
    };
    activeHarness.onWaitForRemote = async (timeoutMs) => timeoutMs > 1;

    const rounds: Array<readonly string[]> = [];
    const final = await replayRendererLegacyBacklog({
      workspaceId,
      replicaName: `lody-loro-repo-db-${workspaceId}:primary`,
      roostDbName,
      bucketId: () => bucketId,
      gatewayOrigins: [],
      storage: createInMemoryStorage({
        docs: new Map([[docId, createLoroDocWithQueuedInput('q-race', 'u-race-t1')]]),
      }) as never,
      docCursors: { load: async () => null, save: async () => {} },
      meta: createEmptyReplayMeta(),
      signal: new AbortController().signal,
      onRound: (round) => rounds.push([...round.deferred]),
    });

    expect(rounds).toEqual([['roost-restart', `session:${docId}`], []]);
    expect(final?.deferred).toEqual([]);
    expect(activeHarness.roostAcceptHistory.map((item) => item.turn.id)).toEqual(['u-race-t1']);
    expect(activeHarness.appliedPatches).toEqual([]);
    expect(activeHarness.mqByDocId.get(docId)).toBeUndefined();
    expect(readLegacyRoostUse(roostDbName)).toBeNull();
    expect(
      activeHarness.settledBySource
        .get(`${workspaceId}\0${roostSource}`)
        ?.has(LEGACY_ROOST_BACKLOG_DONE)
    ).toBe(true);
  });

  it('performs zero post-abort mutating or settle IPC writes when signal aborts mid-readTurns or mid-readPathAt', async () => {
    const wsRoost = 'ws-abort-read-turns' as WorkspaceId;
    const sRoost = 's-mid-read' as SessionId;
    const roostDbName = roostReplicaDbName('user-1', wsRoost);
    const baseUser = makeUserTurn('u-mid', 'hello', { status: 'pending' });
    const nextUser = makeUserTurn('u-mid', 'hello', { status: 'handled' });
    const assistant = makeAssistantPermissionTurn('a-mid', 'req-mid');
    activeHarness.seedRoostTurn(sRoost, baseUser);
    activeHarness.seedRoostTurn(sRoost, assistant);
    await seedLegacyRoostDatabase({
      dbName: roostDbName,
      workspaceId: wsRoost,
      sessionId: sRoost,
      bucketId: 'lody-streams',
      write: async ({ history, confirmPending }) => {
        const primary = await history.accept(
          {
            kind: 'message',
            businessId: 'u-mid',
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(baseUser),
          },
          { seal: true }
        );
        await confirmPending();
        await history.acceptState({
          businessId: 'u-mid',
          primaryTurnId: primary.turnId,
          suffix: 'mid-state',
          content: fromApplicationJson(nextUser),
          parents: [],
          seal: true,
        });
        await history.respondPermission({
          requestId: 'req-mid',
          assistantBusinessId: 'a-mid',
          outcome: fromApplicationJson({ outcome: 'selected', optionId: 'allow' }),
          parents: [],
        });
      },
    });

    const roostAbort = new AbortController();
    const postAbortSettles: string[] = [];
    activeHarness.onSettleLegacyBacklog = async (input) => {
      if (roostAbort.signal.aborted) postAbortSettles.push(input.key);
    };
    activeHarness.onRoostReadTurns = async (_sid, turnIds) => {
      roostAbort.abort();
      return turnIds.map((id) => ({
        state: 'ready' as const,
        turn: structuredClone(id === 'a-mid' ? assistant : baseUser),
      }));
    };

    const abortedRoost = await replayRendererLegacyBacklog({
      workspaceId: wsRoost,
      replicaName: `lody-loro-repo-db-${wsRoost}:primary`,
      roostDbName,
      bucketId: () => 'lody-streams',
      gatewayOrigins: [],
      storage: createInMemoryStorage() as never,
      docCursors: { load: async () => null, save: async () => {} },
      meta: createEmptyReplayMeta(),
      signal: roostAbort.signal,
    });

    expect(abortedRoost).toBeUndefined();
    expect(activeHarness.roostReplaceHistory).toEqual([]);
    expect(activeHarness.roostPermissionHistory).toEqual([]);
    expect(postAbortSettles).toEqual([]);
    expect(activeHarness.activeClaims.size).toBe(0);

    const wsLoro = 'ws-abort-read-path' as WorkspaceId;
    const docId = 'session-s-loro-mid';
    const loroAbort = new AbortController();
    const loroPostAbortSettles: string[] = [];
    activeHarness.onRoostReadTurns = undefined;
    activeHarness.onSettleLegacyBacklog = async (input) => {
      if (loroAbort.signal.aborted) loroPostAbortSettles.push(input.key);
    };
    activeHarness.onReadDocPath = async (targetDocId, path) => {
      if (targetDocId === docId && path[0] === 'mq') {
        loroAbort.abort();
      }
    };

    const abortedLoro = await replayRendererLegacyBacklog({
      workspaceId: wsLoro,
      replicaName: `lody-loro-repo-db-${wsLoro}:primary`,
      roostDbName: roostReplicaDbName('user-1', wsLoro),
      bucketId: () => 'lody-streams',
      gatewayOrigins: [],
      storage: createInMemoryStorage({
        docs: new Map([[docId, createLoroDocWithQueuedInput('q-mid', 'u-missing')]]),
      }) as never,
      docCursors: { load: async () => null, save: async () => {} },
      meta: createEmptyReplayMeta(),
      signal: loroAbort.signal,
    });

    expect(abortedLoro).toBeUndefined();
    expect(activeHarness.appliedPatches).toEqual([]);
    expect(loroPostAbortSettles).toEqual([]);
    expect(activeHarness.activeClaims.size).toBe(0);
  });

  it('defers and retries cleanly when settling LEGACY_ROOST_BACKLOG_DONE fails transiently', async () => {
    const workspaceId = 'ws-settle-done-retry' as WorkspaceId;
    const sessionId = 's-settle' as SessionId;
    const docId = `session-${sessionId}`;
    const roostDbName = roostReplicaDbName('user-1', workspaceId);
    const roostSource = formatRendererRoostSource(roostDbName);

    await seedLegacyRoostDatabase({
      dbName: roostDbName,
      workspaceId,
      sessionId,
      bucketId: 'lody-streams',
      write: async ({ history }) => {
        await history.accept(
          {
            kind: 'message',
            businessId: 'u-settle-1',
            segmentId: 'primary',
            parents: [],
            content: fromApplicationJson(makeUserTurn('u-settle-1', 'turn before done settle')),
          },
          { seal: true }
        );
      },
    });

    let doneSettleAttempts = 0;
    activeHarness.onSettleLegacyBacklog = async (input) => {
      if (input.source === roostSource && input.key === LEGACY_ROOST_BACKLOG_DONE) {
        doneSettleAttempts += 1;
        if (doneSettleAttempts === 1) throw new Error('ENGINE_STARTING');
      }
    };
    activeHarness.onWaitForRemote = async (timeoutMs) => timeoutMs > 1;

    const rounds: Array<readonly string[]> = [];
    const final = await replayRendererLegacyBacklog({
      workspaceId,
      replicaName: `lody-loro-repo-db-${workspaceId}:primary`,
      roostDbName,
      bucketId: () => 'lody-streams',
      gatewayOrigins: [],
      storage: createInMemoryStorage({
        docs: new Map([[docId, createLoroDocWithQueuedInput('q-settle', 'u-settle-other')]]),
      }) as never,
      docCursors: { load: async () => null, save: async () => {} },
      meta: createEmptyReplayMeta(),
      signal: new AbortController().signal,
      onRound: (round) => rounds.push([...round.deferred]),
    });

    expect(rounds).toEqual([['roost-restart', `session:${docId}`], []]);
    expect(doneSettleAttempts).toBe(2);
    expect(final?.deferred).toEqual([]);
    expect(activeHarness.roostAcceptHistory.map((item) => item.turn.id)).toEqual(['u-settle-1']);
    expect(activeHarness.mqByDocId.get(docId)).toEqual([
      { id: 'q-settle', userTurnId: 'u-settle-other', text: 'queued body' },
    ]);
    expect(
      activeHarness.settledBySource
        .get(`${workspaceId}\0${roostSource}`)
        ?.has(LEGACY_ROOST_BACKLOG_DONE)
    ).toBe(true);
  });
});
