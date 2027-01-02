import { z } from 'zod';
import { HistoryEntryWriteSchema, SessionInputBlockSchema, type SessionId } from '@lody/shared';
import type { SessionInputAcceptanceResult } from '@lody/shared/session-data';
import { encryptedLocalInstance, type E2eeLocalDataIdentity } from './e2ee-local-data';
import {
  SessionInputNotSentError,
  type createAcceptedSessionInputs,
} from './session-accepted-inputs';
import {
  SESSION_INPUT_DATABASE,
  type SessionInputStorage,
  type StoredSessionInput,
} from './session-input-storage';
import type { PendingSessionSend } from './session-pending-sends';
import type { SessionSendResources } from './session-send-resources';

type InputPorts = Parameters<typeof createAcceptedSessionInputs>[0];

/** Canonical `Receipt` from `lody-app-protocol::next`. */
export type AppServerInputReceipt =
  | 'unknown'
  | 'accepted'
  | 'savedInOrder'
  | 'taken'
  | 'rejected'
  | 'abandoned';

/**
 * Unresolved input metadata reported by the app server on mount or reconnect
 * (`view/read(pendingOperations)` / `nextPending(list)`).
 */
export type AppServerPendingInput = {
  readonly inputId: string;
  readonly sessionId: SessionId;
  readonly state?: 'inFlight' | 'unconfirmed' | StoredSessionInput['state'];
  readonly recordedAtMs?: number;
  readonly error?: string;
  readonly send?: PendingSessionSend;
};

export type MemoryInputEchoStoreOptions = {
  accountId: string;
  workspaceId: string;
  /** Maximum volatile echo rows retained per session. Defaults to 64. */
  maxPerSession?: number;
  /** Lists unresolved server-owned inputs for one session. */
  listPending: (sessionId: SessionId) => Promise<readonly AppServerPendingInput[]>;
  /** Durably stops server-side redelivery when a pending echo is canceled (`input/abandon`). */
  abandonInput?: (sessionId: SessionId, inputId: string) => Promise<void>;
  /** Optional one-time startup hook awaited before the first `list()` completes. */
  beforeFirstList?: () => Promise<void>;
  /** Called only for rows hydrated from legacy IndexedDB when confirmed/canceled/removed. */
  onLegacyRowRemove?: (id: string) => Promise<void>;
  diagnose?: InputPorts['diagnose'];
};

export type MemoryInputEchoStore = SessionInputStorage & {
  /** Hydrates unresolved server-reported items into volatile memory for `sessionId`. */
  hydrate: (sessionId: SessionId) => Promise<StoredSessionInput[]>;
  /**
   * Hydrates one reconciled legacy IndexedDB row into volatile memory.
   * Returns `false` if session capacity was reached and the row was not added.
   */
  hydrateLegacyRow: (
    row: StoredSessionInput,
    options: { markAttempted: boolean; trackLegacy: boolean }
  ) => boolean;
  /** True if `id` originated from legacy IndexedDB and still requires IDB cleanup. */
  isLegacyRow: (id: string) => boolean;
  /** True once `submit` has been invoked for `id` or it was hydrated as unresolved from the server. */
  hasAttemptedSubmit: (id: string) => boolean;
  /** Records that `submit` is about to be invoked for `id`. */
  markSubmitAttempted: (id: string) => void;
  /** Clears an attempt fence only after a proven source-side refusal before send. */
  clearSubmitAttempted: (id: string) => void;
};

export const DEFAULT_MAX_ECHO_ROWS_PER_SESSION = 64;

/** Maps a canonical app-server `Receipt` to `createAcceptedSessionInputs`'s acceptance result. */
export function mapAppServerReceipt(
  inputId: string,
  receipt: AppServerInputReceipt
): SessionInputAcceptanceResult {
  switch (receipt) {
    case 'unknown':
      return { status: 'unobserved' };
    case 'accepted':
    case 'savedInOrder':
    case 'taken':
      return { status: 'accepted', turnId: inputId, active: true };
    case 'rejected':
    case 'abandoned':
      return { status: 'accepted', turnId: inputId, active: false };
  }
}

const mapPendingState = (state: AppServerPendingInput['state']): StoredSessionInput['state'] => {
  switch (state) {
    case 'queued':
    case 'confirmed':
    case 'failed':
      return state;
    case 'unknown':
    case 'inFlight':
    case 'unconfirmed':
    case undefined:
      // Protocol §4.4 / §8.3: unknown/in-flight server items reconcile via receipt lookup first.
      return 'unknown';
  }
};

const stripAttachmentSources = (send: PendingSessionSend, sequence: number): PendingSessionSend =>
  structuredClone({
    ...send,
    sequence,
    attachments: send.attachments.map(({ source: _source, ...attachment }) => attachment),
  });

const cloneRow = (row: StoredSessionInput): StoredSessionInput => structuredClone(row);

/**
 * Volatile in-memory optimistic echo store for App Server mode (Protocol §2.3 & §4.4).
 * Uses zero IndexedDB, `localStorage`, `sessionStorage`, `BroadcastChannel`, or `navigator.locks`,
 * and never persists raw message bodies to browser storage.
 */
export function createMemoryInputEchoStore(
  options: MemoryInputEchoStoreOptions
): MemoryInputEchoStore {
  const maxPerSession = options.maxPerSession ?? DEFAULT_MAX_ECHO_ROWS_PER_SESSION;
  if (!Number.isSafeInteger(maxPerSession) || maxPerSession < 1) {
    throw new Error('maxPerSession must be a positive integer');
  }
  const maxAttemptedIds = Math.max(maxPerSession * 16, 1024);
  const rows = new Map<string, StoredSessionInput>();
  const attemptedIds = new Set<string>();
  const legacyRowIds = new Set<string>();
  let beforeFirstListPromise: Promise<void> | undefined;
  let sequence = 0;
  let closed = false;

  const assertOpen = () => {
    if (closed) throw new Error('Input echo store is closed');
  };

  const ensureBeforeFirstList = async () => {
    if (!options.beforeFirstList) return;
    if (!beforeFirstListPromise) {
      beforeFirstListPromise = options.beforeFirstList().catch(() => {
        // Legacy migration is fail-safe and must not break normal canonical sending.
      });
    }
    await beforeFirstListPromise;
  };

  const reportDiagnose = (
    level: 'warn' | 'info',
    event: 'session_input.stalled' | 'session_input.slow' | 'session_input.resolved',
    details: Parameters<NonNullable<InputPorts['diagnose']>>[2]
  ) => {
    try {
      options.diagnose?.(level, event, details);
    } catch {
      // Diagnostics only.
    }
  };

  const cleanupLegacyRow = async (id: string, sessionId: string) => {
    if (!legacyRowIds.has(id) || !options.onLegacyRowRemove) return;
    try {
      await options.onLegacyRowRemove(id);
      legacyRowIds.delete(id);
    } catch (error) {
      reportDiagnose('warn', 'session_input.stalled', {
        sessionId,
        inputId: id,
        stage: 'lookup',
        error:
          error instanceof Error
            ? `Legacy input delete failed: ${error.message}`
            : 'Legacy input delete failed',
      });
    }
  };

  const sessionRows = (sessionId: SessionId): StoredSessionInput[] =>
    [...rows.values()]
      .filter((row) => row.send.sessionId === sessionId)
      .sort((a, b) => a.sequence - b.sequence);

  const pruneAttempted = () => {
    if (attemptedIds.size < maxAttemptedIds) return;
    for (const id of attemptedIds) {
      if (attemptedIds.size < maxAttemptedIds) break;
      if (!rows.has(id)) attemptedIds.delete(id);
    }
  };

  const markSubmitAttempted = (id: string) => {
    if (attemptedIds.has(id)) return;
    pruneAttempted();
    attemptedIds.add(id);
  };

  const ensureSessionCapacity = (sessionId: SessionId): boolean => {
    const current = sessionRows(sessionId);
    if (current.length < maxPerSession) return true;
    const evictable =
      current.find((row) => row.canceled && !legacyRowIds.has(row.id)) ??
      current.find((row) => row.state === 'confirmed' && !legacyRowIds.has(row.id));
    if (!evictable) return false;
    rows.delete(evictable.id);
    return true;
  };

  const buildPlaceholderSend = (item: AppServerPendingInput, seq: number): PendingSessionSend => {
    const timestamp = new Date(item.recordedAtMs ?? 0).toISOString();
    return {
      id: item.inputId,
      sessionId: item.sessionId,
      workspaceId: options.workspaceId,
      sequence: seq,
      historyBackend: 'roost',
      entry: {
        id: item.inputId,
        role: 'user',
        userId: options.accountId,
        timestamp,
        status: 'pending',
        read: false,
        finished: true,
        fileDiff: [],
        items: [],
      },
      delivery: { kind: 'dispatch' },
      attachments: [],
    };
  };

  const hydrate = async (sessionId: SessionId): Promise<StoredSessionInput[]> => {
    assertOpen();
    const pending = await options.listPending(sessionId);
    assertOpen();
    for (const item of pending) {
      if (item.sessionId !== sessionId) continue;
      const state = mapPendingState(item.state);
      const existing = rows.get(item.inputId);
      if (existing) {
        if (state === 'unknown' || state === 'confirmed') markSubmitAttempted(item.inputId);
        continue;
      }
      if (!ensureSessionCapacity(sessionId)) break;
      const seq = ++sequence;
      const send = item.send
        ? stripAttachmentSources(item.send, seq)
        : buildPlaceholderSend(item, seq);
      const row: StoredSessionInput = {
        version: 1,
        accountId: options.accountId,
        workspaceId: options.workspaceId,
        id: item.inputId,
        sequence: seq,
        send,
        state,
        canceled: false,
        deliveryStarted: false,
        ...(item.error ? { error: item.error } : {}),
      };
      rows.set(row.id, row);
      if (state === 'unknown' || state === 'confirmed') markSubmitAttempted(row.id);
    }
    return sessionRows(sessionId).map(cloneRow);
  };

  const hydrateLegacyRow = (
    input: StoredSessionInput,
    opts: { markAttempted: boolean; trackLegacy: boolean }
  ): boolean => {
    assertOpen();
    const existing = rows.get(input.id);
    if (existing) {
      if (opts.markAttempted) markSubmitAttempted(input.id);
      if (opts.trackLegacy) legacyRowIds.add(input.id);
      return true;
    }
    if (!ensureSessionCapacity(input.send.sessionId)) return false;
    const seq = ++sequence;
    const row: StoredSessionInput = {
      ...cloneRow(input),
      accountId: options.accountId,
      workspaceId: options.workspaceId,
      sequence: seq,
      send: stripAttachmentSources(input.send, seq),
    };
    rows.set(row.id, row);
    if (opts.markAttempted) markSubmitAttempted(row.id);
    if (opts.trackLegacy) legacyRowIds.add(row.id);
    return true;
  };

  return {
    hydrate,
    hydrateLegacyRow,
    isLegacyRow: (id) => legacyRowIds.has(id),
    hasAttemptedSubmit: (id) => attemptedIds.has(id),
    markSubmitAttempted,
    clearSubmitAttempted: (id) => {
      attemptedIds.delete(id);
    },
    list: async (sessionId?: string, purpose: 'all' | 'delivery' = 'all') => {
      assertOpen();
      await ensureBeforeFirstList();
      assertOpen();
      return [...rows.values()]
        .filter(
          (row) =>
            (sessionId === undefined || row.send.sessionId === sessionId) &&
            (purpose !== 'delivery' || row.send.owner !== undefined || !row.send.queueReplace)
        )
        .sort((a, b) => a.sequence - b.sequence)
        .map(cloneRow);
    },
    get: async (id) => {
      assertOpen();
      const row = rows.get(id);
      return row ? cloneRow(row) : undefined;
    },
    save: async (send) => {
      assertOpen();
      const existing = rows.get(send.id);
      if (existing) {
        const candidate = stripAttachmentSources(send, existing.sequence);
        if (JSON.stringify(existing.send) !== JSON.stringify(candidate)) {
          throw new Error('Stored input identity was reused with different content');
        }
        return cloneRow(existing);
      }
      if (!ensureSessionCapacity(send.sessionId)) {
        throw new Error('Volatile input echo store capacity reached for session');
      }
      const seq = ++sequence;
      const row: StoredSessionInput = {
        version: 1,
        accountId: options.accountId,
        workspaceId: options.workspaceId,
        id: send.id,
        sequence: seq,
        send: stripAttachmentSources(send, seq),
        state: 'queued',
        canceled: false,
        deliveryStarted: false,
      };
      rows.set(row.id, row);
      return cloneRow(row);
    },
    patch: async (id, patch) => {
      assertOpen();
      const existing = rows.get(id);
      if (!existing) return undefined;
      if (patch.canceled && !existing.canceled && options.abandonInput) {
        await options.abandonInput(existing.send.sessionId, existing.id);
        assertOpen();
      }
      const current = rows.get(id);
      if (!current) return undefined;
      const next: StoredSessionInput = {
        ...current,
        ...patch,
        ...(patch.send ? { send: stripAttachmentSources(patch.send, current.sequence) } : {}),
      };
      rows.set(id, next);
      if (
        legacyRowIds.has(id) &&
        ((patch.canceled && !existing.canceled) || patch.state === 'confirmed')
      ) {
        await cleanupLegacyRow(id, current.send.sessionId);
      }
      return cloneRow(next);
    },
    removeWorkspace: async () => {
      assertOpen();
      const ids = [...legacyRowIds];
      const sessionById = new Map(ids.map((id) => [id, rows.get(id)?.send.sessionId ?? '']));
      rows.clear();
      attemptedIds.clear();
      for (const id of ids) {
        await cleanupLegacyRow(id, sessionById.get(id) ?? '');
      }
    },
    remove: async (id) => {
      assertOpen();
      const sessionId = rows.get(id)?.send.sessionId ?? '';
      rows.delete(id);
      await cleanupLegacyRow(id, sessionId);
    },
    close: async () => {
      closed = true;
      rows.clear();
      attemptedIds.clear();
      legacyRowIds.clear();
    },
  };
}

export type AppServerInputPortsOptions = {
  resources: Pick<SessionSendResources, 'run'>;
  accountId: string;
  workspaceId: string;
  /** Maximum volatile echo rows retained per session. Defaults to 64. */
  maxPerSession?: number;
  /** Lists unresolved server-owned inputs (`view/read(pendingOperations)` / `nextPending(list)`). */
  listPending: (sessionId: SessionId) => Promise<readonly AppServerPendingInput[]>;
  /** Single atomic server submit RPC (`input/submit`). */
  submit: (send: PendingSessionSend, signal: AbortSignal) => Promise<AppServerInputReceipt>;
  /** Point query receipt lookup (`view/read(PointQuery::InputReceipt)`). */
  lookupReceipt: (
    sessionId: SessionId,
    inputId: string,
    signal: AbortSignal
  ) => Promise<AppServerInputReceipt>;
  /** Durably stops server-side redelivery (`input/abandon`). */
  abandonInput: (sessionId: SessionId, inputId: string) => Promise<void>;
  /** Resumes only missing safe retry steps on the server without re-submitting (`input/retry`). */
  retryInput?: (
    sessionId: SessionId,
    inputId: string,
    signal: AbortSignal
  ) => Promise<AppServerInputReceipt>;
  /** True once the input is visible in the authoritative conversation view. */
  isVisible: (
    sessionId: SessionId,
    inputId: string,
    delivery: PendingSessionSend['delivery'],
    signal: AbortSignal
  ) => Promise<boolean>;
  /** Optional one-time startup hook awaited before the first `storage.list()` completes. */
  beforeFirstList?: (storage: MemoryInputEchoStore) => Promise<void>;
  /** Called only for rows hydrated from legacy IndexedDB when confirmed/canceled/removed. */
  onLegacyRowRemove?: (id: string) => Promise<void>;
  unknownMessage?: () => string;
  confirmed?: (send: PendingSessionSend) => void;
  changed?: () => void;
  diagnose?: InputPorts['diagnose'];
  paused?: boolean;
};

export type AppServerInputPorts = InputPorts & {
  storage: MemoryInputEchoStore;
  retryInput?: (
    sessionId: SessionId,
    inputId: string,
    signal: AbortSignal
  ) => Promise<AppServerInputReceipt>;
};

/**
 * Builds `InputPorts` for `createAcceptedSessionInputs` in App Server mode.
 * The Rust app server owns durable acceptance, E2EE signing, admission serialization,
 * and dispatch; this adapter keeps only volatile in-memory echoes and never
 * auto-resubmits when `lookupReceipt` returns `'unknown'` (Protocol §2.3, §4.4, §8.3).
 */
export function createAppServerInputPorts(
  options: AppServerInputPortsOptions
): AppServerInputPorts {
  let storageRef: MemoryInputEchoStore | undefined;
  const storage = createMemoryInputEchoStore({
    accountId: options.accountId,
    workspaceId: options.workspaceId,
    maxPerSession: options.maxPerSession,
    listPending: options.listPending,
    abandonInput: options.abandonInput,
    beforeFirstList: options.beforeFirstList
      ? () => options.beforeFirstList!(storageRef!)
      : undefined,
    onLegacyRowRemove: options.onLegacyRowRemove,
    diagnose: options.diagnose,
  });
  storageRef = storage;

  return {
    resources: options.resources,
    storage,
    ...(options.retryInput ? { retryInput: options.retryInput } : {}),
    paused: options.paused,
    lock: async <T>(
      _sessionId: SessionId,
      signal: AbortSignal,
      work: () => Promise<T>
    ): Promise<T> => {
      if (signal.aborted) throw new DOMException('Input wait canceled', 'AbortError');
      return work();
    },
    write: async (send, signal) => {
      if (storage.hasAttemptedSubmit(send.id)) {
        return { status: 'unobserved', dispatchHandled: true };
      }
      storage.markSubmitAttempted(send.id);
      let receipt: AppServerInputReceipt;
      try {
        receipt = await options.submit(send, signal);
      } catch (error) {
        if (error instanceof SessionInputNotSentError) {
          storage.clearSubmitAttempted(send.id);
        }
        throw error;
      }
      return {
        ...mapAppServerReceipt(send.id, receipt),
        dispatchHandled: true,
      };
    },
    lookup: async (send, signal) => {
      const receipt = await options.lookupReceipt(send.sessionId, send.id, signal);
      return mapAppServerReceipt(send.id, receipt);
    },
    deliver: async () => undefined,
    confirmed: options.confirmed,
    visible: (send, signal) => options.isVisible(send.sessionId, send.id, send.delivery, signal),
    unknownMessage:
      options.unknownMessage ?? (() => 'Original send has no confirmed server outcome'),
    changed: options.changed,
    diagnose: options.diagnose,
  };
}

const LEGACY_INPUTS_STORE = 'inputs';
const LEGACY_SCOPE_INDEX = 'scope';

const legacySendSchema = z
  .object({
    id: z.string().min(1),
    sessionId: z.string().min(1),
    workspaceId: z.string().min(1),
    targetMachineId: z.string().min(1),
    historyBackend: z.literal('roost'),
    entry: HistoryEntryWriteSchema,
    creation: z.record(z.string(), z.json()).optional(),
    queue: z.record(z.string(), z.json()).optional(),
    delivery: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('history') }),
      z.object({ kind: z.literal('dispatch'), interruptTurnId: z.string().min(1).optional() }),
      z.object({ kind: z.literal('queue') }),
      z.object({ kind: z.literal('guide'), expectedTurnId: z.string().min(1) }),
    ]),
    attachments: z.array(
      z.object({
        id: z.string().min(1),
        kind: z.enum(['image', 'file']),
        name: z.string(),
        mimeType: z.string(),
        lastModified: z.number().finite(),
        ready: SessionInputBlockSchema,
      })
    ),
    sequence: z.number().int().positive(),
  })
  .superRefine((send, ctx) => {
    if (send.id !== send.entry.id || send.entry.role !== 'user' || !send.entry.userId?.trim()) {
      ctx.addIssue({ code: 'custom', message: 'Invalid stored input identity' });
    }
  });

export const legacyRecordSchema = z
  .object({
    version: z.literal(1),
    accountId: z.string().min(1),
    workspaceId: z.string().min(1),
    id: z.string().min(1),
    sequence: z.number().int().positive(),
    send: legacySendSchema,
    state: z.enum(['queued', 'unknown', 'confirmed', 'failed']),
    canceled: z.boolean(),
    deliveryStarted: z.boolean(),
    error: z.string().optional(),
  })
  .superRefine((row, ctx) => {
    if (
      row.id !== row.send.id ||
      row.workspaceId !== row.send.workspaceId ||
      row.sequence !== row.send.sequence
    ) {
      ctx.addIssue({ code: 'custom', message: 'Invalid stored input scope' });
    }
  });

export function resolveLegacySessionInputDatabase(
  accountId: string,
  workspaceId: string,
  localIdentity?: E2eeLocalDataIdentity
): string {
  if (
    localIdentity &&
    (localIdentity.accountId !== accountId || localIdentity.workspaceId !== workspaceId)
  ) {
    throw new Error('e2ee_local_identity_mismatch');
  }
  return localIdentity
    ? `${SESSION_INPUT_DATABASE}:${encryptedLocalInstance(localIdentity)}`
    : SESSION_INPUT_DATABASE;
}

const idbRequest = <T>(req: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Legacy input storage request failed'));
  });

async function legacyDatabaseExists(
  factory: IDBFactory,
  dbName: string
): Promise<boolean | undefined> {
  if (typeof factory.databases !== 'function') return undefined;
  try {
    const list = await factory.databases();
    return list.some((entry) => entry.name === dbName);
  } catch {
    return undefined;
  }
}

async function openExistingLegacyDatabase(
  factory: IDBFactory,
  dbName: string
): Promise<IDBDatabase | null> {
  const exists = await legacyDatabaseExists(factory, dbName);
  if (exists === false) return null;
  return new Promise<IDBDatabase | null>((resolve, reject) => {
    let didNotExist = false;
    let settled = false;
    const req = factory.open(dbName);
    req.onupgradeneeded = () => {
      // Avoid creating an empty legacy database when probing without `databases()`.
      didNotExist = true;
      try {
        req.transaction?.abort();
      } catch {
        // Ignore abort errors on initial upgrade teardown.
      }
    };
    req.onerror = () => {
      if (settled) return;
      settled = true;
      if (didNotExist) {
        resolve(null);
        return;
      }
      reject(req.error ?? new Error('Legacy input storage could not open'));
    };
    req.onblocked = () => {
      if (settled) return;
      settled = true;
      reject(new Error('Legacy input storage open is blocked'));
    };
    req.onsuccess = () => {
      const db = req.result;
      if (settled || didNotExist) {
        try {
          db.close();
        } catch {
          // Ignore close errors.
        }
        if (!settled) {
          settled = true;
          resolve(null);
        }
        return;
      }
      db.onversionchange = () => {
        try {
          db.close();
        } catch {
          // Ignore close errors.
        }
      };
      settled = true;
      resolve(db);
    };
  });
}

async function readLegacyRows(
  factory: IDBFactory,
  dbName: string,
  accountId: string,
  workspaceId: string
): Promise<unknown[] | null> {
  const db = await openExistingLegacyDatabase(factory, dbName);
  if (!db) return null;
  try {
    if (!db.objectStoreNames.contains(LEGACY_INPUTS_STORE)) return [];
    const tx = db.transaction([LEGACY_INPUTS_STORE], 'readonly');
    const store = tx.objectStore(LEGACY_INPUTS_STORE);
    if (!store.indexNames.contains(LEGACY_SCOPE_INDEX)) {
      throw new Error('Legacy input storage is missing scope index');
    }
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('Legacy input read aborted'));
      tx.onerror = () => {};
    });
    const raw = await idbRequest<unknown[]>(
      store.index(LEGACY_SCOPE_INDEX).getAll([accountId, workspaceId])
    );
    await done;
    return raw;
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close errors.
    }
  }
}

export async function deleteLegacySessionInputRow(
  accountId: string,
  workspaceId: string,
  id: string,
  idbFactory?: IDBFactory,
  localIdentity?: E2eeLocalDataIdentity
): Promise<void> {
  const factory = idbFactory ?? (typeof indexedDB !== 'undefined' ? indexedDB : undefined);
  if (!factory) return;
  const dbName = resolveLegacySessionInputDatabase(accountId, workspaceId, localIdentity);
  const db = await openExistingLegacyDatabase(factory, dbName);
  if (!db) return;
  try {
    if (!db.objectStoreNames.contains(LEGACY_INPUTS_STORE)) return;
    const tx = db.transaction([LEGACY_INPUTS_STORE], 'readwrite', { durability: 'strict' });
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('Legacy input delete aborted'));
      tx.onerror = () => {};
    });
    await idbRequest(tx.objectStore(LEGACY_INPUTS_STORE).delete([accountId, workspaceId, id]));
    await done;
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close errors.
    }
  }
}

export type DrainLegacySessionInputsOptions = {
  accountId: string;
  workspaceId: string;
  localIdentity?: E2eeLocalDataIdentity;
  /** Injected IDBFactory for testing; defaults to global `indexedDB` when available. */
  idbFactory?: IDBFactory;
  /** Destination volatile echo store. */
  storage: MemoryInputEchoStore;
  /** Point query receipt lookup (`view/read(PointQuery::InputReceipt)`). */
  lookupReceipt: (
    sessionId: SessionId,
    inputId: string,
    signal: AbortSignal
  ) => Promise<AppServerInputReceipt>;
  /** True once the input is visible in the authoritative conversation view. */
  isVisible: (
    sessionId: SessionId,
    inputId: string,
    delivery: PendingSessionSend['delivery'],
    signal: AbortSignal
  ) => Promise<boolean>;
  unknownMessage?: () => string;
  diagnose?: InputPorts['diagnose'];
  signal?: AbortSignal;
};

export type DrainLegacySessionInputsResult = {
  inspected: number;
  removedIds: string[];
  confirmedIds: string[];
  unknownIds: string[];
  queuedIds: string[];
  failedIds: string[];
  invalidCount: number;
  databaseAbsent: boolean;
  failed: boolean;
};

/**
 * One-time, fail-safe reconciliation of legacy IndexedDB (`lody-session-inputs-v1`)
 * rows into the canonical App Server volatile echo store.
 *
 * - Zero-cost when the database does not exist or has 0 rows for the scope.
 * - Never auto-resubmits rows with `'unknown'` state or `deliveryStarted === true`
 *   when `lookupReceipt` returns `'unknown'` (Protocol §4.4 / §8.3).
 * - Never deletes a `queued` or `failed` legacy row before the server accepts it
 *   or the user explicitly cancels/removes it.
 */
export async function drainLegacySessionInputs(
  options: DrainLegacySessionInputsOptions
): Promise<DrainLegacySessionInputsResult> {
  const dbName = resolveLegacySessionInputDatabase(
    options.accountId,
    options.workspaceId,
    options.localIdentity
  );
  const result: DrainLegacySessionInputsResult = {
    inspected: 0,
    removedIds: [],
    confirmedIds: [],
    unknownIds: [],
    queuedIds: [],
    failedIds: [],
    invalidCount: 0,
    databaseAbsent: false,
    failed: false,
  };
  const factory = options.idbFactory ?? (typeof indexedDB !== 'undefined' ? indexedDB : undefined);
  if (!factory) {
    result.databaseAbsent = true;
    return result;
  }
  const signal = options.signal ?? new AbortController().signal;
  const unknownMessage =
    options.unknownMessage ?? (() => 'Original send has no confirmed server outcome');
  const reportDiagnose = (
    level: 'warn' | 'info',
    event: 'session_input.stalled' | 'session_input.slow' | 'session_input.resolved',
    details: Parameters<NonNullable<InputPorts['diagnose']>>[2]
  ) => {
    try {
      options.diagnose?.(level, event, details);
    } catch {
      // Diagnostics only.
    }
  };

  let rawRows: unknown[] | null;
  try {
    rawRows = await readLegacyRows(factory, dbName, options.accountId, options.workspaceId);
  } catch (error) {
    result.failed = true;
    reportDiagnose('warn', 'session_input.stalled', {
      sessionId: '',
      stage: 'lookup',
      error:
        error instanceof Error
          ? `Legacy input storage open failed: ${error.message}`
          : 'Legacy input storage open failed',
    });
    return result;
  }
  if (rawRows === null) {
    result.databaseAbsent = true;
    return result;
  }
  if (rawRows.length === 0 || signal.aborted) {
    return result;
  }

  const decodedRows: StoredSessionInput[] = [];
  for (const raw of rawRows) {
    const parsed = legacyRecordSchema.safeParse(raw);
    if (
      !parsed.success ||
      parsed.data.accountId !== options.accountId ||
      parsed.data.workspaceId !== options.workspaceId
    ) {
      result.invalidCount += 1;
      const meta =
        raw && typeof raw === 'object' ? (raw as { id?: unknown; send?: unknown }) : undefined;
      const inputId = typeof meta?.id === 'string' ? meta.id : undefined;
      const sendMeta =
        meta?.send && typeof meta.send === 'object'
          ? (meta.send as { sessionId?: unknown })
          : undefined;
      const sessionId = typeof sendMeta?.sessionId === 'string' ? sendMeta.sessionId : '';
      reportDiagnose('warn', 'session_input.stalled', {
        sessionId,
        ...(inputId ? { inputId } : {}),
        stage: 'lookup',
        error: 'Legacy input row failed validation; skipped without sending',
      });
      continue;
    }
    decodedRows.push(parsed.data as unknown as StoredSessionInput);
  }

  decodedRows.sort((a, b) => a.sequence - b.sequence);
  result.inspected = decodedRows.length;

  const removeRow = async (id: string, sessionId: string): Promise<boolean> => {
    try {
      await deleteLegacySessionInputRow(
        options.accountId,
        options.workspaceId,
        id,
        factory,
        options.localIdentity
      );
      result.removedIds.push(id);
      return true;
    } catch (error) {
      reportDiagnose('warn', 'session_input.stalled', {
        sessionId,
        inputId: id,
        stage: 'lookup',
        error:
          error instanceof Error
            ? `Legacy input delete failed: ${error.message}`
            : 'Legacy input delete failed',
      });
      return false;
    }
  };

  const reportCapacity = (row: StoredSessionInput) => {
    reportDiagnose('warn', 'session_input.stalled', {
      sessionId: row.send.sessionId,
      inputId: row.id,
      state: row.state,
      stage: 'lookup',
      error: 'Volatile input echo store capacity reached; legacy row retained in IndexedDB',
    });
  };

  for (const row of decodedRows) {
    if (signal.aborted) break;

    if (row.canceled) {
      await removeRow(row.id, row.send.sessionId);
      continue;
    }

    if (row.state === 'confirmed') {
      let visible = false;
      try {
        visible = await options.isVisible(row.send.sessionId, row.id, row.send.delivery, signal);
      } catch (error) {
        if (signal.aborted) break;
        reportDiagnose('warn', 'session_input.stalled', {
          sessionId: row.send.sessionId,
          inputId: row.id,
          state: 'confirmed',
          stage: 'visible',
          error: error instanceof Error ? error.message : 'Legacy input visibility check failed',
        });
      }
      if (signal.aborted) break;
      if (visible) {
        await removeRow(row.id, row.send.sessionId);
        continue;
      }
      let receipt: AppServerInputReceipt | undefined;
      try {
        receipt = await options.lookupReceipt(row.send.sessionId, row.id, signal);
      } catch (error) {
        if (signal.aborted) break;
        reportDiagnose('warn', 'session_input.stalled', {
          sessionId: row.send.sessionId,
          inputId: row.id,
          state: 'confirmed',
          stage: 'lookup',
          error: error instanceof Error ? error.message : 'Legacy input receipt lookup failed',
        });
      }
      if (signal.aborted) break;
      if (receipt === 'rejected' || receipt === 'abandoned') {
        await removeRow(row.id, row.send.sessionId);
        continue;
      }
      if (receipt === 'accepted' || receipt === 'savedInOrder' || receipt === 'taken') {
        const deleted = await removeRow(row.id, row.send.sessionId);
        if (
          options.storage.hydrateLegacyRow(
            { ...row, state: 'confirmed', error: undefined },
            { markAttempted: true, trackLegacy: !deleted }
          )
        ) {
          result.confirmedIds.push(row.id);
        } else {
          reportCapacity(row);
        }
        continue;
      }
      if (
        options.storage.hydrateLegacyRow(
          { ...row, state: 'unknown', error: row.error ?? unknownMessage() },
          { markAttempted: true, trackLegacy: true }
        )
      ) {
        result.unknownIds.push(row.id);
      } else {
        reportCapacity(row);
      }
      continue;
    }

    if (row.state === 'unknown' || row.deliveryStarted || row.state === 'queued') {
      let receipt: AppServerInputReceipt | undefined;
      try {
        receipt = await options.lookupReceipt(row.send.sessionId, row.id, signal);
      } catch (error) {
        if (signal.aborted) break;
        reportDiagnose('warn', 'session_input.stalled', {
          sessionId: row.send.sessionId,
          inputId: row.id,
          state: row.state,
          stage: 'lookup',
          error: error instanceof Error ? error.message : 'Legacy input receipt lookup failed',
        });
      }
      if (signal.aborted) break;
      if (receipt === 'accepted' || receipt === 'savedInOrder' || receipt === 'taken') {
        const deleted = await removeRow(row.id, row.send.sessionId);
        let visible = false;
        try {
          visible = await options.isVisible(row.send.sessionId, row.id, row.send.delivery, signal);
        } catch {
          // Server already durably owns this input; visibility is best-effort.
        }
        if (signal.aborted) break;
        if (!visible) {
          if (
            options.storage.hydrateLegacyRow(
              { ...row, state: 'confirmed', error: undefined },
              { markAttempted: true, trackLegacy: !deleted }
            )
          ) {
            result.confirmedIds.push(row.id);
          } else {
            reportCapacity(row);
          }
        }
        continue;
      }
      if (receipt === 'rejected' || receipt === 'abandoned') {
        await removeRow(row.id, row.send.sessionId);
        continue;
      }
      if (receipt === 'unknown' && row.state === 'queued' && !row.deliveryStarted) {
        if (
          options.storage.hydrateLegacyRow(
            { ...row, state: 'queued', error: undefined },
            { markAttempted: false, trackLegacy: true }
          )
        ) {
          result.queuedIds.push(row.id);
        } else {
          reportCapacity(row);
        }
        continue;
      }
      if (
        options.storage.hydrateLegacyRow(
          { ...row, state: 'unknown', error: row.error ?? unknownMessage() },
          { markAttempted: true, trackLegacy: true }
        )
      ) {
        result.unknownIds.push(row.id);
      } else {
        reportCapacity(row);
      }
      continue;
    }

    if (
      options.storage.hydrateLegacyRow(
        { ...row, state: 'failed' },
        { markAttempted: false, trackLegacy: true }
      )
    ) {
      result.failedIds.push(row.id);
    } else {
      reportCapacity(row);
    }
  }

  return result;
}
