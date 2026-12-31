import type { SessionId } from '@lody/shared';
import type { SessionInputAcceptanceResult } from '@lody/shared/session-data';
import {
  SessionInputNotSentError,
  type createAcceptedSessionInputs,
} from './session-accepted-inputs';
import type { SessionInputStorage, StoredSessionInput } from './session-input-storage';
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
};

export type MemoryInputEchoStore = SessionInputStorage & {
  /** Hydrates unresolved server-reported items into volatile memory for `sessionId`. */
  hydrate: (sessionId: SessionId) => Promise<StoredSessionInput[]>;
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
  let sequence = 0;
  let closed = false;

  const assertOpen = () => {
    if (closed) throw new Error('Input echo store is closed');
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
      current.find((row) => row.canceled) ?? current.find((row) => row.state === 'confirmed');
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

  return {
    hydrate,
    hasAttemptedSubmit: (id) => attemptedIds.has(id),
    markSubmitAttempted,
    clearSubmitAttempted: (id) => {
      attemptedIds.delete(id);
    },
    list: async () => {
      assertOpen();
      return [...rows.values()].sort((a, b) => a.sequence - b.sequence).map(cloneRow);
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
      return cloneRow(next);
    },
    removeWorkspace: async () => {
      assertOpen();
      rows.clear();
      attemptedIds.clear();
    },
    remove: async (id) => {
      assertOpen();
      rows.delete(id);
    },
    close: async () => {
      closed = true;
      rows.clear();
      attemptedIds.clear();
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
  /** True once the input is visible in the authoritative conversation view. */
  isVisible: (
    sessionId: SessionId,
    inputId: string,
    delivery: PendingSessionSend['delivery'],
    signal: AbortSignal
  ) => Promise<boolean>;
  unknownMessage?: () => string;
  confirmed?: (send: PendingSessionSend) => void;
  changed?: () => void;
  diagnose?: InputPorts['diagnose'];
  paused?: boolean;
};

export type AppServerInputPorts = InputPorts & {
  storage: MemoryInputEchoStore;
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
  const storage = createMemoryInputEchoStore({
    accountId: options.accountId,
    workspaceId: options.workspaceId,
    maxPerSession: options.maxPerSession,
    listPending: options.listPending,
    abandonInput: options.abandonInput,
  });

  return {
    resources: options.resources,
    storage,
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
