import { z } from 'zod';
import i18next from 'i18next';
import {
  isSessionQueueRevision,
  SessionQueueOperationSchema,
  sessionQueueFingerprint,
  HistoryEntryWriteSchema,
  SessionInputBlockSchema,
  parseHistoryWrite,
} from '@lody/shared';
import { encryptedLocalInstance, type E2eeLocalDataIdentity } from './e2ee-local-data';
import type { PendingSessionSend } from './session-pending-sends';

/** User data: a pending input can be the only copy and is not a recoverable cache. */
export const SESSION_INPUT_DATABASE = 'lody-session-inputs-v1';
const INPUTS = 'inputs';
const ORDER = 'order';
export type StoredSessionInput = {
  // V1 readers strip unfamiliar fields. V2 keeps them from reinterpreting a
  // Roost owner operation as an ordinary, unbound request after a rollback.
  version: 1 | 2;
  operationFingerprint?: string;
  accountId: string;
  workspaceId: string;
  id: string;
  sequence: number;
  send: PendingSessionSend;
  state: 'queued' | 'unknown' | 'confirmed' | 'failed';
  canceled: boolean;
  deliveryStarted: boolean;
  error?: string;
};
const readableSend = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  workspaceId: z.string().min(1),
  targetMachineId: z.string().min(1),
  historyBackend: z.enum(['loro', 'roost']),
  owner: z.object({ operationId: z.string().min(1), leaseId: z.string().optional() }).optional(),
  operation: SessionQueueOperationSchema.optional(),
  queueReplace: z.object({ cid: z.string().min(1), paused: z.boolean().optional() }).optional(),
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
});
const sendSchema = readableSend.superRefine((send, ctx) => {
  const op = send.operation;
  const command = op?.command;
  const edit = send.queueReplace && !send.owner && !op;
  const loroCreation = isLegacyLoroCreationSend(send);
  if (edit) {
    if (
      send.delivery.kind !== 'queue' ||
      send.queue?.userTurnId !== send.entry.id ||
      send.id === send.entry.id ||
      isSessionQueueRevision(send.queueReplace?.cid)
    )
      ctx.addIssue({ code: 'custom', message: 'Invalid local queue edit' });
  } else if (op || send.owner || (send.historyBackend !== 'roost' && !loroCreation)) {
    if (
      !op ||
      op.operationId !== send.owner?.operationId ||
      op.userId !== send.entry.userId ||
      op.machineId !== send.targetMachineId ||
      op.sessionId !== send.sessionId ||
      !(command?.action === 'dispatch'
        ? command.inputId === send.entry.id &&
          command.historyBackend === send.historyBackend &&
          (send.delivery.kind === 'guide'
            ? command.expectedTurnId === send.delivery.expectedTurnId
            : send.delivery.kind === 'dispatch' && !command.expectedTurnId)
        : send.delivery.kind === 'queue' &&
          (command?.action === 'enqueue'
            ? command.inputId === send.entry.id && !send.queueReplace
            : command?.action === 'save' &&
              command.revisionId === send.queueReplace?.cid &&
              command.leaseId === send.owner.leaseId &&
              op.operationId === send.id))
    ) {
      ctx.addIssue({ code: 'custom', message: 'Invalid stored Session owner binding' });
    }
  }
  if (
    (send.id !== send.entry.id && !edit && command?.action !== 'save') ||
    send.entry.role !== 'user' ||
    !send.entry.userId?.trim()
  ) {
    ctx.addIssue({ code: 'custom', message: 'Invalid stored input identity' });
  }
});
const recordFields = z.object({
  version: z.union([z.literal(1), z.literal(2)]),
  operationFingerprint: z.string().optional(),
  accountId: z.string().min(1),
  workspaceId: z.string().min(1),
  id: z.string().min(1),
  sequence: z.number().int().positive(),
  send: sendSchema,
  state: z.enum(['queued', 'unknown', 'confirmed', 'failed']),
  canceled: z.boolean(),
  deliveryStarted: z.boolean(),
  error: z.string().optional(),
});
// Only for display. A corrupt wire request must not become a legacy send.
const recoverableBody = recordFields.extend({ send: readableSend.omit({ operation: true }) });
const recordSchema = recordFields.superRefine((row, ctx) => {
  if (
    row.id !== row.send.id ||
    row.workspaceId !== row.send.workspaceId ||
    row.sequence !== row.send.sequence
  ) {
    ctx.addIssue({ code: 'custom', message: 'Invalid stored input scope' });
  }
});
const request = <T>(req: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Input storage request failed'));
  });
const isInvalidStateError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'name' in error &&
  (error as { name?: unknown }).name === 'InvalidStateError';

export function isLegacyLoroCreationSend(send: {
  readonly historyBackend: string;
  readonly creation?: unknown;
  readonly owner?: unknown;
  readonly operation?: unknown;
  readonly delivery: { readonly kind: string };
  readonly queue?: unknown;
  readonly queueReplace?: unknown;
}): boolean {
  return (
    send.historyBackend === 'loro' &&
    Boolean(send.creation) &&
    !send.owner &&
    !send.operation &&
    send.delivery.kind === 'dispatch' &&
    !send.queue &&
    !send.queueReplace
  );
}

export function createSessionInputStorage(
  accountId: string,
  workspaceId: string,
  factory?: IDBFactory,
  identity?: E2eeLocalDataIdentity
) {
  if (identity && (identity.accountId !== accountId || identity.workspaceId !== workspaceId))
    throw new Error('e2ee_local_identity_mismatch');
  const database = identity
    ? `${SESSION_INPUT_DATABASE}:${encryptedLocalInstance(identity)}`
    : SESSION_INPUT_DATABASE;
  const scope = [accountId, workspaceId];
  // The v1 reader rejects its entire workspace if any row has an unknown
  // version. A compound key cannot alias a v1 string, even for a custom
  // workspace ID. Drafts share admission order and erasure while remaining
  // invisible to both older readers' delivery scans.
  const ownedWorkspace = [workspaceId, 2];
  const editWorkspace = [workspaceId, 'edit'];
  const loroCreationWorkspace = [workspaceId, 'loro'];
  const deliveryScopes = [scope, [accountId, ownedWorkspace], [accountId, loroCreationWorkspace]];
  const scopes = [...deliveryScopes, [accountId, editWorkspace]];
  const pack = (row: StoredSessionInput) =>
    row.version === 2
      ? { ...row, workspaceId: ownedWorkspace }
      : row.send.queueReplace
        ? { ...row, workspaceId: editWorkspace }
        : isLegacyLoroCreationSend(row.send)
          ? { ...row, workspaceId: loroCreationWorkspace }
          : row;
  const unpack = (value: unknown): unknown => {
    const row = value as Partial<StoredSessionInput> | null;
    const key = row?.workspaceId;
    if (!Array.isArray(key)) return row;
    // Keep damaged envelopes out of the delivery path.
    if (
      key.length !== 2 ||
      key[0] !== workspaceId ||
      !(
        (key[1] === 2 && row?.version === 2) ||
        (key[1] === 'edit' && row?.version === 1 && row.send?.queueReplace) ||
        (key[1] === 'loro' &&
          row?.version === 1 &&
          Boolean(row.send && isLegacyLoroCreationSend(row.send)))
      )
    )
      return row;
    return { ...row, workspaceId };
  };
  let opening: Promise<IDBDatabase> | undefined;
  let closed = false;
  const open = () => {
    if (closed) return Promise.reject(new Error('Input storage is closed'));
    if (!opening) {
      const currentOpen = new Promise<IDBDatabase>((resolve, reject) => {
        let blocked = false;
        const req = (factory ?? indexedDB).open(database, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(INPUTS)) {
            const rows = db.createObjectStore(INPUTS, {
              keyPath: ['accountId', 'workspaceId', 'id'],
            });
            rows.createIndex('scope', ['accountId', 'workspaceId']);
          }
          if (!db.objectStoreNames.contains(ORDER)) {
            db.createObjectStore(ORDER);
          }
        };
        req.onerror = () => reject(req.error ?? new Error('Input storage could not open'));
        req.onblocked = () => {
          blocked = true;
          reject(new Error('Input storage upgrade is blocked'));
        };
        req.onsuccess = () => {
          const db = req.result;
          if (closed || blocked) {
            db.close();
            reject(new Error('Input storage is closed'));
            return;
          }
          db.onversionchange = () => {
            db.close();
            if (opening === currentOpen) opening = undefined;
          };
          db.onclose = () => {
            if (opening === currentOpen) opening = undefined;
          };
          resolve(db);
        };
      }).catch((error) => {
        if (opening === currentOpen) opening = undefined;
        throw error;
      });
      opening = currentOpen;
    }
    return opening;
  };
  const transact = async <T>(
    mode: IDBTransactionMode,
    fn: (tx: IDBTransaction) => Promise<T>
  ): Promise<T> => {
    let tx!: IDBTransaction;
    let openedForTx: Promise<IDBDatabase> | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (closed) throw new Error('Input storage is closed');
      const currentOpen = open();
      const db = await currentOpen;
      if (closed) throw new Error('Input storage is closed');
      try {
        // A pending input can be the only copy. Wait for disk before acknowledging a write.
        tx = db.transaction(
          [INPUTS, ORDER],
          mode,
          mode === 'readwrite' ? { durability: 'strict' } : undefined
        );
        openedForTx = currentOpen;
        break;
      } catch (error) {
        if (isInvalidStateError(error)) {
          if (opening === currentOpen) opening = undefined;
          try {
            db.close();
          } catch {}
          if (attempt === 0 && !closed) continue;
        }
        throw error;
      }
    }
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('Input storage transaction aborted'));
      tx.onerror = () => {};
    });
    try {
      const result = await fn(tx);
      await done;
      return result;
    } catch (error) {
      if (isInvalidStateError(error) && opening === openedForTx) {
        opening = undefined;
      }
      try {
        tx.abort();
      } catch {}
      await done.catch(() => {});
      throw error;
    }
  };
  const decode = (value: unknown): StoredSessionInput => {
    const parsed = recordSchema.safeParse(value);
    if (
      !parsed.success ||
      parsed.data.accountId !== accountId ||
      parsed.data.workspaceId !== workspaceId ||
      parsed.data.send.workspaceId !== workspaceId ||
      (parsed.data.version === 2) !== !!parsed.data.send.operation ||
      (parsed.data.send.queueReplace &&
        !parsed.data.send.owner &&
        (parsed.data.send.entry.userId !== accountId ||
          parsed.data.state !== 'unknown' ||
          parsed.data.deliveryStarted)) ||
      (parsed.data.send.operation
        ? parsed.data.send.operation.userId !== accountId ||
          parsed.data.operationFingerprint !==
            sessionQueueFingerprint(
              workspaceId,
              parsed.data.send.historyBackend,
              parsed.data.send.operation
            )
        : parsed.data.operationFingerprint !== undefined)
    ) {
      throw new Error('Invalid stored input; recovery stopped without sending it');
    }
    return parsed.data as unknown as StoredSessionInput;
  };
  // Recovery across windows reads the whole scope. A bad row stays in
  // IDB and fences only its own FIFO, without being writable or retryable.
  const projectDamaged = (value: unknown): StoredSessionInput | undefined => {
    const parsed = recoverableBody.safeParse(value);
    if (!parsed.success) return;
    const { data: row } = parsed;
    if (
      row.accountId !== accountId ||
      row.workspaceId !== workspaceId ||
      row.send.workspaceId !== workspaceId ||
      row.send.entry.userId !== accountId ||
      row.send.entry.role !== 'user' ||
      row.id !== row.send.id ||
      row.sequence !== row.send.sequence ||
      !row.send.owner
    )
      return;
    return {
      ...row,
      state: 'failed',
      canceled: false,
      error: i18next.t('sessions.inputStorageUnavailable') ?? 'sessions.inputStorageUnavailable',
    } as unknown as StoredSessionInput;
  };
  const conflict = () => new Error('Stored input identity was reused across protocol versions');
  const find = async (store: IDBObjectStore, id: string) => {
    const rows = await Promise.all(
      scopes.map((prefix) => request<unknown>(store.get([...prefix, id])))
    );
    const index = rows.findIndex((row) => row !== undefined);
    if (index < 0) return;
    if (rows.some((row, i) => i !== index && row !== undefined)) throw conflict();
    return { row: decode(unpack(rows[index])), key: [...scopes[index]!, id] };
  };
  return {
    list: (sessionId?: string, purpose: 'all' | 'delivery' = 'all') =>
      transact('readonly', async (tx) => {
        const index = tx.objectStore(INPUTS).index('scope');
        const selected = purpose === 'delivery' ? deliveryScopes : scopes;
        const values = await Promise.all(
          selected.map((prefix) => request<unknown[]>(index.getAll(prefix)))
        );
        // A downgraded writer cannot see the other range. A reused key
        // puts both copies in doubt, even if their Sessions differ.
        const seen = new Set<string>();
        const collisions = new Set<string>();
        const entries = values.flat().map((stored) => {
          const value = unpack(stored);
          const row = value as { id?: string; send?: { sessionId?: unknown } } | null;
          const id = row?.id;
          if (id) {
            if (seen.has(id)) collisions.add(id);
            seen.add(id);
          }
          return { value, id, session: row?.send?.sessionId };
        });
        const rows: StoredSessionInput[] = [];
        for (const { value, id, session } of entries) {
          if (sessionId !== undefined && session !== sessionId) continue;
          if (id && collisions.has(id)) {
            if (sessionId !== undefined) throw conflict();
            const damaged = projectDamaged(value);
            if (damaged) rows.push(damaged);
            continue;
          }
          try {
            rows.push(decode(value));
          } catch (error) {
            const damaged = projectDamaged(value);
            if (damaged) rows.push(damaged);
            else if (sessionId !== undefined) throw error;
          }
        }
        return rows.sort((a, b) => a.sequence - b.sequence);
      }),
    get: (id: string) =>
      transact('readonly', async (tx) => (await find(tx.objectStore(INPUTS), id))?.row),
    save: (send: PendingSessionSend) =>
      transact('readwrite', async (tx) => {
        const store = tx.objectStore(INPUTS);
        const order = tx.objectStore(ORDER);
        // Read all scopes and the order together. In a busy renderer each
        // additional request after an await can cost a full render.
        const [existing, previous] = await Promise.all([
          find(store, send.id),
          request<unknown>(order.get(scope)),
        ]);
        const clean = (sequence: number) =>
          sendSchema.parse({
            ...send,
            sequence,
            entry: parseHistoryWrite(HistoryEntryWriteSchema, send.entry),
            creation:
              send.creation === undefined ? undefined : JSON.parse(JSON.stringify(send.creation)),
            queue: send.queue === undefined ? undefined : JSON.parse(JSON.stringify(send.queue)),
            attachments: send.attachments.map(({ source: _source, ...attachment }) => attachment),
          });
        if (existing !== undefined) {
          const prior = existing.row;
          if (JSON.stringify(prior.send) !== JSON.stringify(clean(prior.sequence)))
            throw new Error('Stored input identity was reused with different content');
          return prior;
        }
        if (
          previous !== undefined &&
          (typeof previous !== 'number' || !Number.isSafeInteger(previous) || previous < 0)
        )
          throw new Error('Invalid input admission order');
        const sequence = (typeof previous === 'number' ? previous : 0) + 1;
        const row = decode({
          version: send.operation ? 2 : 1,
          accountId,
          workspaceId,
          id: send.id,
          sequence,
          send: clean(sequence),
          ...(send.operation &&
            send.historyBackend && {
              operationFingerprint: sessionQueueFingerprint(
                workspaceId,
                send.historyBackend,
                send.operation
              ),
            }),
          state: send.queueReplace && !send.owner ? 'unknown' : 'queued',
          canceled: false,
          deliveryStarted: false,
        });
        // transact waits for the whole transaction and propagates an abort
        // from either write, including a duplicate input id.
        order.put(sequence, scope);
        store.add(pack(row));
        return row;
      }),
    patch: (
      id: string,
      patch: Partial<
        Pick<StoredSessionInput, 'state' | 'error' | 'canceled' | 'deliveryStarted' | 'send'>
      >
    ) =>
      transact('readwrite', async (tx) => {
        const store = tx.objectStore(INPUTS);
        const existing = await find(store, id);
        if (!existing) return undefined;
        const row = decode({ ...existing.row, ...patch });
        // Earlier v2 drafts share the v1 range. Move them on the next
        // checkpoint atomically, without ever rebuilding the wire request.
        if (row.version === 2 && existing.key[1] === workspaceId)
          await request(store.delete(existing.key));
        await request(store.put(pack(row)));
        return row;
      }),
    /** Terminal authenticated membership removal only, after this workspace stops. */
    removeWorkspace: () =>
      transact('readwrite', async (tx) => {
        const store = tx.objectStore(INPUTS);
        for (const prefix of scopes) {
          const keys = await request(store.index('scope').getAllKeys(prefix));
          for (const key of keys) await request(store.delete(key));
        }
        await request(tx.objectStore(ORDER).delete(scope));
      }),
    remove: (id: string) =>
      transact('readwrite', async (tx) => {
        const store = tx.objectStore(INPUTS);
        const existing = await find(store, id);
        if (existing) await request(store.delete(existing.key));
      }),
    close: async () => {
      closed = true;
      const currentOpen = opening;
      opening = undefined;
      const db = await currentOpen?.catch(() => undefined);
      db?.close();
    },
  };
}
export function isDeliverableStoredSessionInput(
  raw: unknown,
  accountId: string,
  workspaceId: string
): boolean {
  const row = raw as Partial<StoredSessionInput> | null;
  const key = row?.workspaceId;
  let unpacked: unknown = row;
  if (Array.isArray(key)) {
    const isOwnedV2 = key[1] === 2 && row?.version === 2;
    const isLoroCreation =
      key[1] === 'loro' &&
      row?.version === 1 &&
      Boolean(row?.send && isLegacyLoroCreationSend(row.send));
    if (key.length !== 2 || key[0] !== workspaceId || !(isOwnedV2 || isLoroCreation)) {
      return false;
    }
    unpacked = { ...row, workspaceId };
  }
  const parsed = recordSchema.safeParse(unpacked);
  if (
    !parsed.success ||
    parsed.data.accountId !== accountId ||
    parsed.data.workspaceId !== workspaceId ||
    parsed.data.send.workspaceId !== workspaceId ||
    (parsed.data.version === 2) !== !!parsed.data.send.operation
  ) {
    return false;
  }
  if (parsed.data.send.queueReplace && !parsed.data.send.owner) {
    return false;
  }
  if (parsed.data.send.operation) {
    if (
      parsed.data.send.operation.userId !== accountId ||
      parsed.data.operationFingerprint !==
        sessionQueueFingerprint(
          workspaceId,
          parsed.data.send.historyBackend,
          parsed.data.send.operation
        )
    ) {
      return false;
    }
  } else if (parsed.data.operationFingerprint !== undefined) {
    return false;
  }
  return true;
}

export type SessionInputStorage = ReturnType<typeof createSessionInputStorage>;
