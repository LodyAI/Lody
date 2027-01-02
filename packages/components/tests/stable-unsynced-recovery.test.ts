import { describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import {
  SESSION_INPUT_DATABASE,
  createSessionInputStorage,
} from '../src/lib/session-input-storage';
import {
  buildRecoveryExportJson,
  computeRecoveryFingerprint,
  formatRecoveryItemsAsText,
  mergeStableUnsyncedSources,
  readStablePendingInputsReadOnly,
  type StableUnsyncedServerReport,
} from '../src/lib/stable-unsynced-recovery';

const WS = 'ws_cloud_test_01';
const OTHER_WS = 'ws_cloud_other';
const ACCOUNT_A = 'user_alice';
const ACCOUNT_B = 'user_bob';

function makeSend(
  id: string,
  sessionId: string,
  userId: string,
  text: string,
  options?: {
    workspaceId?: string;
    timestamp?: number;
    historyBackend?: 'loro' | 'roost';
    withOperation?: boolean;
  }
) {
  const workspaceId = options?.workspaceId ?? WS;
  const backend = options?.historyBackend ?? 'roost';
  const base = {
    id,
    sessionId,
    workspaceId,
    targetMachineId: 'mach_1',
    historyBackend: backend,
    entry: {
      id,
      role: 'user' as const,
      userId,
      timestamp: new Date(options?.timestamp ?? 1_700_000_000_000).toISOString(),
      items: [{ type: 'text' as const, text }],
    },
    delivery: backend === 'roost' ? { kind: 'dispatch' as const } : { kind: 'dispatch' as const },
    attachments: [],
    sequence: 1,
  };
  if (options?.withOperation || backend === 'loro') {
    const operationId = `dispatch:${id}`;
    return {
      ...base,
      owner: { operationId },
      operation: {
        operationId,
        userId,
        machineId: 'mach_1',
        sessionId,
        command: {
          action: 'dispatch' as const,
          inputId: id,
          historyBackend: backend,
          body: {
            task: text,
            acpSessionConfig: { prompt: text },
          },
        },
      },
    };
  }
  return base;
}

async function seedPendingInput(
  factory: IDBFactory,
  accountId: string,
  workspaceId: string,
  send: ReturnType<typeof makeSend>,
  patch?: {
    state?: 'queued' | 'unknown' | 'confirmed' | 'failed';
    canceled?: boolean;
    deliveryStarted?: boolean;
  }
) {
  const storage = createSessionInputStorage(accountId, workspaceId, factory);
  try {
    await storage.save(send as Parameters<typeof storage.save>[0]);
    if (patch) {
      await storage.patch(send.id, patch);
    }
  } finally {
    await storage.close();
  }
}

describe('readStablePendingInputsReadOnly', () => {
  it('returns absent without creating the IndexedDB database when missing', async () => {
    const factory = new IDBFactory();
    const result = await readStablePendingInputsReadOnly({
      accountId: ACCOUNT_A,
      workspaceId: WS,
      idbFactory: factory,
    });
    expect(result.status).toBe('absent');
    expect(result.items).toEqual([]);
    const dbs = await factory.databases();
    expect(dbs.some((db) => db.name === SESSION_INPUT_DATABASE)).toBe(false);
  });

  it('classifies synced/confirmed, canceled, queued, failed, and uncertain inputs accurately', async () => {
    const factory = new IDBFactory();
    await seedPendingInput(
      factory,
      ACCOUNT_A,
      WS,
      makeSend('i_confirmed', 's1', ACCOUNT_A, 'already delivered'),
      { state: 'confirmed', deliveryStarted: true }
    );
    await seedPendingInput(
      factory,
      ACCOUNT_A,
      WS,
      makeSend('i_canceled', 's1', ACCOUNT_A, 'canceled by user'),
      { state: 'queued', canceled: true }
    );
    await seedPendingInput(
      factory,
      ACCOUNT_A,
      WS,
      makeSend('i_queued', 's1', ACCOUNT_A, 'still queued offline', {
        timestamp: 1_700_000_001_000,
      }),
      { state: 'queued', deliveryStarted: false }
    );
    await seedPendingInput(
      factory,
      ACCOUNT_A,
      WS,
      makeSend('i_unknown', 's2', ACCOUNT_A, 'maybe executed', { timestamp: 1_700_000_002_000 }),
      { state: 'unknown', deliveryStarted: false }
    );
    await seedPendingInput(
      factory,
      ACCOUNT_A,
      WS,
      makeSend('i_started', 's2', ACCOUNT_A, 'started before crash', {
        timestamp: 1_700_000_003_000,
      }),
      { state: 'failed', deliveryStarted: true }
    );
    await seedPendingInput(
      factory,
      ACCOUNT_A,
      WS,
      makeSend('i_v2', 's3', ACCOUNT_A, 'v2 owned queued message', {
        timestamp: 1_700_000_004_000,
        withOperation: true,
      }),
      { state: 'queued', deliveryStarted: false }
    );
    // Other account & other workspace must never appear.
    await seedPendingInput(
      factory,
      ACCOUNT_B,
      WS,
      makeSend('i_bob', 's4', ACCOUNT_B, 'bob secret input')
    );
    await seedPendingInput(
      factory,
      ACCOUNT_A,
      OTHER_WS,
      makeSend('i_other_ws', 's5', ACCOUNT_A, 'other workspace input', { workspaceId: OTHER_WS })
    );

    const result = await readStablePendingInputsReadOnly({
      accountId: ACCOUNT_A,
      workspaceId: WS,
      idbFactory: factory,
    });

    expect(result.status).toBe('found');
    expect(result.items.map((item) => [item.entryId, item.syncState, item.text])).toEqual([
      ['i_unknown', 'uncertain_execution', 'maybe executed'],
      ['i_started', 'uncertain_execution', 'started before crash'],
      ['i_v2', 'may_auto_send', 'v2 owned queued message'],
    ]);
  });

  it('excludes Next-owned queued rows by owner mode using app-server-input-owner rules', async () => {
    const factory = new IDBFactory();
    await seedPendingInput(
      factory,
      ACCOUNT_A,
      WS,
      makeSend('i_v1_roost_queued', 's1', ACCOUNT_A, 'legacy drain will send', {
        timestamp: 1_700_000_001_000,
      }),
      { state: 'queued', deliveryStarted: false }
    );
    await seedPendingInput(
      factory,
      ACCOUNT_A,
      WS,
      makeSend('i_v2_queued', 's2', ACCOUNT_A, 'v2 hybrid owner will send', {
        timestamp: 1_700_000_002_000,
        withOperation: true,
      }),
      { state: 'queued', deliveryStarted: false }
    );
    await seedPendingInput(
      factory,
      ACCOUNT_A,
      WS,
      makeSend('i_v1_failed', 's3', ACCOUNT_A, 'failed requires manual retry', {
        timestamp: 1_700_000_003_000,
      }),
      { state: 'failed', deliveryStarted: false }
    );
    await seedPendingInput(
      factory,
      ACCOUNT_A,
      WS,
      makeSend('i_v1_unknown', 's4', ACCOUNT_A, 'unknown never auto resent', {
        timestamp: 1_700_000_004_000,
      }),
      { state: 'unknown', deliveryStarted: false }
    );

    const cloudHybrid = await readStablePendingInputsReadOnly({
      accountId: ACCOUNT_A,
      workspaceId: WS,
      idbFactory: factory,
      ownerMode: 'cloud_hybrid',
    });
    expect(cloudHybrid.items.map((item) => [item.entryId, item.syncState])).toEqual([
      ['i_v1_failed', 'unsynced'],
      ['i_v1_unknown', 'uncertain_execution'],
    ]);

    const localCanonical = await readStablePendingInputsReadOnly({
      accountId: ACCOUNT_A,
      workspaceId: WS,
      idbFactory: factory,
      ownerMode: 'local_canonical',
    });
    expect(localCanonical.items.map((item) => [item.entryId, item.syncState])).toEqual([
      ['i_v2_queued', 'unsynced'],
      ['i_v1_failed', 'unsynced'],
      ['i_v1_unknown', 'uncertain_execution'],
    ]);
  });

  it('hides banner completely when both stable DBs are absent or when only source errors exist', () => {
    const absentServer: StableUnsyncedServerReport = {
      workspaceId: WS,
      accountId: ACCOUNT_A,
      sources: {
        loro: {
          status: 'absent',
          items: [],
          skippedOtherAccount: 0,
          skippedUnverifiedAccount: 0,
          warnings: [],
        },
        roost: {
          status: 'absent',
          items: [],
          skippedOtherAccount: 0,
          skippedUnverifiedAccount: 0,
          warnings: [],
        },
      },
    };
    const nextPending = {
      status: 'found' as const,
      items: [
        {
          source: 'pending_input' as const,
          sessionId: 's_next',
          entryId: 'next_1',
          role: 'user',
          timestampMs: 1_700_000_005_000,
          text: 'next own offline queued message',
          syncState: 'uncertain_execution' as const,
        },
      ],
      skippedOtherAccount: 0,
      skippedUnverifiedAccount: 0,
      warnings: [],
    };
    const nextReplica = {
      status: 'found' as const,
      items: [
        {
          source: 'roost' as const,
          sessionId: 's_next',
          entryId: 'rep_1',
          role: 'user',
          timestampMs: 1_700_000_005_000,
          text: 'next own roost replica turn',
          syncState: 'may_auto_send' as const,
        },
      ],
      skippedOtherAccount: 0,
      skippedUnverifiedAccount: 0,
      warnings: [],
    };

    const mergedAbsent = mergeStableUnsyncedSources(absentServer, nextPending, nextReplica);
    expect(mergedAbsent.shouldShow).toBe(false);
    expect(mergedAbsent.items).toEqual([]);

    const errorOnlyServer: StableUnsyncedServerReport = {
      workspaceId: WS,
      accountId: ACCOUNT_A,
      sources: {
        loro: {
          status: 'clean',
          items: [],
          skippedOtherAccount: 0,
          skippedUnverifiedAccount: 0,
          warnings: [],
        },
        roost: {
          status: 'error',
          items: [],
          skippedOtherAccount: 0,
          skippedUnverifiedAccount: 0,
          warnings: [],
          error: { code: 'corrupt', detail: 'bad header' },
        },
      },
    };
    const mergedErrorOnly = mergeStableUnsyncedSources(errorOnlyServer, {
      status: 'absent',
      items: [],
      skippedOtherAccount: 0,
      skippedUnverifiedAccount: 0,
      warnings: [],
    });
    expect(mergedErrorOnly.shouldShow).toBe(false);
    expect(mergedErrorOnly.sourceErrors).toHaveLength(1);
  });

  it('isolates corrupt rows without losing valid rows in the same scope', async () => {
    const factory = new IDBFactory();
    await seedPendingInput(
      factory,
      ACCOUNT_A,
      WS,
      makeSend('i_good', 's1', ACCOUNT_A, 'valid pending message'),
      { state: 'unknown', deliveryStarted: false }
    );
    // Inject a corrupt record into the same scope.
    await new Promise<void>((resolve, reject) => {
      const req = factory.open(SESSION_INPUT_DATABASE, 1);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(['inputs'], 'readwrite');
        tx.objectStore('inputs').put({
          accountId: ACCOUNT_A,
          workspaceId: WS,
          id: 'i_corrupt',
          version: 1,
          sequence: 99,
          send: 'not-an-object',
        });
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });

    const result = await readStablePendingInputsReadOnly({
      accountId: ACCOUNT_A,
      workspaceId: WS,
      idbFactory: factory,
    });

    expect(result.status).toBe('found');
    expect(result.items.map((i) => i.entryId)).toEqual(['i_good']);
    expect(result.warnings.some((w) => w.code === 'corrupt_row')).toBe(true);
  });

  it('merges server and IndexedDB sources, formats copy/export, and computes stable fingerprints', () => {
    const server: StableUnsyncedServerReport = {
      workspaceId: WS,
      accountId: ACCOUNT_A,
      sources: {
        loro: {
          status: 'found',
          items: [
            {
              source: 'loro',
              sessionId: 's1',
              sessionTitle: 'Alpha',
              entryId: 'l1',
              role: 'user',
              timestampMs: 1_700_000_001_000,
              text: 'loro draft',
              syncState: 'unsynced',
            },
          ],
          skippedOtherAccount: 1,
          skippedUnverifiedAccount: 0,
          warnings: [],
        },
        roost: {
          status: 'error',
          items: [],
          skippedOtherAccount: 0,
          skippedUnverifiedAccount: 0,
          warnings: [],
          error: { code: 'corrupt', detail: 'bad sqlite header' },
        },
      },
    };
    const merged = mergeStableUnsyncedSources(server, {
      status: 'found',
      items: [
        {
          source: 'pending_input',
          sessionId: 's2',
          entryId: 'p1',
          role: 'user',
          timestampMs: 1_700_000_002_000,
          text: 'uncertain input',
          syncState: 'uncertain_execution',
        },
      ],
      skippedOtherAccount: 0,
      skippedUnverifiedAccount: 0,
      warnings: [],
    });

    expect(merged.shouldShow).toBe(true);
    expect(merged.items).toHaveLength(2);
    expect(merged.sourceErrors).toEqual([
      { source: 'roost', code: 'corrupt', detail: 'bad sqlite header' },
    ]);

    const text = formatRecoveryItemsAsText(merged.items);
    expect(text).toContain('Alpha');
    expect(text).toContain('loro draft');
    expect(text).toContain('uncertain input');
    expect(text).toContain('uncertain_execution');

    const exported = JSON.parse(buildRecoveryExportJson(merged)) as {
      workspaceId: string;
      accountId: string;
      items: unknown[];
      sourceErrors: unknown[];
    };
    expect(exported.workspaceId).toBe(WS);
    expect(exported.accountId).toBe(ACCOUNT_A);
    expect(exported.items).toHaveLength(2);
    expect(exported.sourceErrors).toHaveLength(1);

    const fp1 = computeRecoveryFingerprint(merged);
    const fp2 = computeRecoveryFingerprint({
      ...merged,
      items: [...merged.items].reverse(),
    });
    expect(fp1).toBe(fp2);
  });
});
