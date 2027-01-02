import { z } from 'zod';
import { HistoryEntryWriteSchema, SessionInputBlockSchema, parseHistoryWrite } from '@lody/shared';
import { encryptedLocalInstance, type E2eeLocalDataIdentity } from './e2ee-local-data';
import type { SessionInputStorage, StoredSessionInput } from './session-input-storage';
import type { PendingSessionSend } from './session-pending-sends';

/** Durable outbox for plaintext cloud canonical Roost sends (including raw attachment bytes). */
export const CLOUD_CANONICAL_INPUT_DATABASE = 'lody-cloud-canonical-inputs-v1';
const INPUTS = 'inputs';
const ORDER = 'order';

const TRANSIENT_CANONICAL_CODES = new Set<string>([
  'busy',
  'closed',
  'timeout',
  'unconfirmed',
  'rateLimited',
  'catchingUp',
  'stale',
]);

const EXPLICIT_REFUSAL_CODES = new Set<string>([
  'unauthorized',
  'forbidden',
  'invalidRequest',
  'unsupported',
  'notFound',
  'rejected',
]);

const readCanonicalErrorCode = (error: unknown): string | undefined => {
  if (!error || typeof error !== 'object') return undefined;
  const record = error as { code?: unknown; data?: unknown };
  const dataCode =
    record.data && typeof record.data === 'object'
      ? (record.data as { code?: unknown }).code
      : undefined;
  if (typeof record.code === 'string') return record.code;
  if (typeof record.code === 'number') {
    switch (record.code) {
      case -32001:
        return 'busy';
      case -32002:
        return 'forbidden';
      case -32003:
        return 'timeout';
      case -32004:
        return typeof dataCode === 'string' ? dataCode : 'stale';
      case -32005:
        return dataCode === 'unsupported' || dataCode === 'catchingUp' ? dataCode : 'unconfirmed';
      case -32006:
        return 'unauthorized';
      case -32008:
        return 'notFound';
      case -32601:
        return 'unsupported';
      case -32600:
      case -32602:
        return 'invalidRequest';
      default:
        return typeof dataCode === 'string' ? dataCode : undefined;
    }
  }
  return typeof dataCode === 'string' ? dataCode : undefined;
};

/**
 * Distinguishes transient transport/offline/billing-unavailable errors (safe to
 * retry with the same `inputId` after receipt lookup) from explicit refusals
 * (plan disallowed, unauthorized, invalid request) that must stop immediately.
 */
export function isTransientCanonicalSendError(error: unknown): boolean {
  const code = readCanonicalErrorCode(error);
  if (code !== undefined) {
    if (TRANSIENT_CANONICAL_CODES.has(code)) return true;
    if (EXPLICIT_REFUSAL_CODES.has(code)) return false;
  }
  if (error instanceof DOMException && error.name === 'AbortError') return false;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /failed to fetch|networkerror|network request failed|econnrefused|econnreset|socket hang up|offline|entitlement unavailable|temporarily unavailable|cloud_visibility_unavailable/i.test(
    message
  );
}

/** True when the server explicitly refused the send (must stop auto-retry and show the reason). */
export function isExplicitCanonicalRefusal(error: unknown): boolean {
  const code = readCanonicalErrorCode(error);
  return code !== undefined && EXPLICIT_REFUSAL_CODES.has(code);
}

/**
 * A conversation whose first message never landed does not exist yet, and the
 * server answers point reads about it exactly as it answers a denied one.
 */
export function isMissingOrDeniedSession(error: unknown): boolean {
  const code = readCanonicalErrorCode(error);
  return code === 'unauthorized' || code === 'forbidden' || code === 'notFound';
}

type StoredAttachmentBlob = {
  readonly id: string;
  readonly kind: 'image' | 'file';
  readonly name: string;
  readonly mimeType: string;
  readonly lastModified: number;
  readonly bytes: ArrayBuffer;
};

type CloudStoredRecord = StoredSessionInput & {
  readonly attachmentBlobs?: readonly StoredAttachmentBlob[];
};

const attachmentMetaSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['image', 'file']),
  name: z.string(),
  mimeType: z.string(),
  lastModified: z.number().finite(),
  ready: SessionInputBlockSchema.optional(),
});

const sendSchema = z
  .object({
    id: z.string().min(1),
    sessionId: z.string().min(1),
    workspaceId: z.string().min(1),
    targetMachineId: z.string().min(1).optional(),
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
    attachments: z.array(attachmentMetaSchema),
    sequence: z.number().int().positive(),
  })
  .superRefine((send, ctx) => {
    if (send.id !== send.entry.id || send.entry.role !== 'user' || !send.entry.userId?.trim()) {
      ctx.addIssue({ code: 'custom', message: 'Invalid stored cloud input identity' });
    }
  });

const recordSchema = z
  .object({
    version: z.literal(1),
    accountId: z.string().min(1),
    workspaceId: z.string().min(1),
    id: z.string().min(1),
    sequence: z.number().int().positive(),
    send: sendSchema,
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
      ctx.addIssue({ code: 'custom', message: 'Invalid stored cloud input scope' });
    }
  });

const request = <T>(req: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Cloud input storage request failed'));
  });

const isInvalidStateError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'name' in error &&
  (error as { name?: unknown }).name === 'InvalidStateError';

const reconstructSource = (blob: StoredAttachmentBlob): Blob => {
  if (typeof File === 'function') {
    return new File([blob.bytes], blob.name, {
      type: blob.mimeType,
      lastModified: blob.lastModified,
    });
  }
  return new Blob([blob.bytes], { type: blob.mimeType });
};

const readAttachmentBlobs = async (send: PendingSessionSend): Promise<StoredAttachmentBlob[]> => {
  const out: StoredAttachmentBlob[] = [];
  for (const attachment of send.attachments) {
    if (!attachment.source) continue;
    const raw = await attachment.source.arrayBuffer();
    out.push({
      id: attachment.id,
      kind: attachment.kind,
      name: attachment.name,
      mimeType: attachment.mimeType,
      lastModified: attachment.lastModified,
      bytes: raw,
    });
  }
  return out;
};

const validateAttachmentBlobs = (raw: unknown): StoredAttachmentBlob[] => {
  if (!Array.isArray(raw)) return [];
  const out: StoredAttachmentBlob[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Partial<StoredAttachmentBlob>;
    if (
      typeof rec.id !== 'string' ||
      (rec.kind !== 'image' && rec.kind !== 'file') ||
      typeof rec.name !== 'string' ||
      typeof rec.mimeType !== 'string' ||
      typeof rec.lastModified !== 'number' ||
      !Number.isFinite(rec.lastModified)
    ) {
      continue;
    }
    if (rec.bytes instanceof ArrayBuffer) {
      out.push(rec as StoredAttachmentBlob);
    } else if (ArrayBuffer.isView(rec.bytes)) {
      const view = rec.bytes as ArrayBufferView;
      const copy = new Uint8Array(view.byteLength);
      copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
      out.push({ ...rec, bytes: copy.buffer } as StoredAttachmentBlob);
    }
  }
  return out;
};

/**
 * Durable IndexedDB-backed outbox for plaintext cloud canonical Roost sends.
 * Persists message content and raw attachment bytes with `durability: 'strict'`
 * before any RPC leaves the renderer, so `SIGKILL` before acceptance never
 * loses the user's input or attachments.
 */
export function createCloudCanonicalInputStorage(
  accountId: string,
  workspaceId: string,
  factory?: IDBFactory,
  identity?: E2eeLocalDataIdentity
): SessionInputStorage {
  if (identity && (identity.accountId !== accountId || identity.workspaceId !== workspaceId)) {
    throw new Error('e2ee_local_identity_mismatch');
  }
  const database = identity
    ? `${CLOUD_CANONICAL_INPUT_DATABASE}:${encryptedLocalInstance(identity)}`
    : CLOUD_CANONICAL_INPUT_DATABASE;
  const scope = [accountId, workspaceId];
  let opening: Promise<IDBDatabase> | undefined;
  let closed = false;

  const open = () => {
    if (closed) return Promise.reject(new Error('Cloud input storage is closed'));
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
        req.onerror = () => reject(req.error ?? new Error('Cloud input storage could not open'));
        req.onblocked = () => {
          blocked = true;
          reject(new Error('Cloud input storage upgrade is blocked'));
        };
        req.onsuccess = () => {
          const db = req.result;
          if (closed || blocked) {
            db.close();
            reject(new Error('Cloud input storage is closed'));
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
      if (closed) throw new Error('Cloud input storage is closed');
      const currentOpen = open();
      const db = await currentOpen;
      if (closed) throw new Error('Cloud input storage is closed');
      try {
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
      tx.onabort = () => reject(tx.error ?? new Error('Cloud input storage transaction aborted'));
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
      parsed.data.workspaceId !== workspaceId
    ) {
      throw new Error('Invalid stored cloud input; recovery stopped without sending it');
    }
    const rawBlobs = (value as { attachmentBlobs?: unknown }).attachmentBlobs;
    const blobsById = new Map(
      validateAttachmentBlobs(rawBlobs).map((blob) => [blob.id, reconstructSource(blob)])
    );
    const send = parsed.data.send as unknown as PendingSessionSend;
    const hydratedSend: PendingSessionSend =
      blobsById.size > 0
        ? {
            ...send,
            attachments: send.attachments.map((att) => {
              const source = blobsById.get(att.id);
              return source ? { ...att, source } : att;
            }),
          }
        : send;
    return {
      version: 1,
      accountId: parsed.data.accountId,
      workspaceId: parsed.data.workspaceId,
      id: parsed.data.id,
      sequence: parsed.data.sequence,
      send: hydratedSend,
      state: parsed.data.state,
      canceled: parsed.data.canceled,
      deliveryStarted: parsed.data.deliveryStarted,
      ...(parsed.data.error !== undefined ? { error: parsed.data.error } : {}),
    };
  };

  const key = (id: string) => [...scope, id];

  return {
    list: (sessionId?: string, purpose: 'all' | 'delivery' = 'all') =>
      transact('readonly', async (tx) =>
        (await request<unknown[]>(tx.objectStore(INPUTS).index('scope').getAll(scope)))
          .map(decode)
          .filter(
            (row) =>
              (sessionId === undefined || row.send.sessionId === sessionId) &&
              (purpose !== 'delivery' || row.send.owner !== undefined || !row.send.queueReplace)
          )
          .sort((a, b) => a.sequence - b.sequence)
      ),
    get: (id: string) =>
      transact('readonly', async (tx) => {
        const value: unknown = await request(tx.objectStore(INPUTS).get(key(id)));
        return value === undefined ? undefined : decode(value);
      }),
    save: async (send: PendingSessionSend) => {
      // Read Blob bytes before opening the IndexedDB transaction (auto-commit hazard).
      const attachmentBlobs = await readAttachmentBlobs(send);
      return transact('readwrite', async (tx) => {
        const store = tx.objectStore(INPUTS);
        const order = tx.objectStore(ORDER);
        const [existing, previous] = await Promise.all([
          request<unknown>(store.get(key(send.id))),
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
          const prior = decode(existing);
          const stripSources = (s: PendingSessionSend) => ({
            ...s,
            attachments: s.attachments.map(({ source: _source, ...att }) => att),
          });
          if (JSON.stringify(stripSources(prior.send)) !== JSON.stringify(clean(prior.sequence))) {
            throw new Error('Stored cloud input identity was reused with different content');
          }
          return prior;
        }
        const sequence = typeof previous === 'number' && previous >= 0 ? previous + 1 : 1;
        const record: CloudStoredRecord = {
          version: 1,
          accountId,
          workspaceId,
          id: send.id,
          sequence,
          send: clean(sequence) as unknown as PendingSessionSend,
          state: 'queued',
          canceled: false,
          deliveryStarted: false,
          ...(attachmentBlobs.length > 0 ? { attachmentBlobs } : {}),
        };
        await Promise.all([request(store.put(record)), request(order.put(sequence, scope))]);
        return decode(record);
      });
    },
    patch: (id: string, patch) =>
      transact('readwrite', async (tx) => {
        const store = tx.objectStore(INPUTS);
        const existing: unknown = await request(store.get(key(id)));
        if (existing === undefined) return undefined;
        const currentRaw = existing as CloudStoredRecord;
        const current = decode(existing);
        const mergedSend = patch.send
          ? (sendSchema.parse({
              ...patch.send,
              sequence: current.sequence,
              entry: parseHistoryWrite(HistoryEntryWriteSchema, patch.send.entry),
              creation:
                patch.send.creation === undefined
                  ? undefined
                  : JSON.parse(JSON.stringify(patch.send.creation)),
              queue:
                patch.send.queue === undefined
                  ? undefined
                  : JSON.parse(JSON.stringify(patch.send.queue)),
              attachments: patch.send.attachments.map(
                ({ source: _source, ...attachment }) => attachment
              ),
            }) as unknown as PendingSessionSend)
          : currentRaw.send;
        const nextState = patch.state ?? current.state;
        const nextCanceled = patch.canceled ?? current.canceled;
        const dropBlobs = nextState === 'confirmed' || nextCanceled;
        const next: CloudStoredRecord = {
          version: 1,
          accountId,
          workspaceId,
          id: current.id,
          sequence: current.sequence,
          send: mergedSend,
          state: nextState,
          canceled: nextCanceled,
          deliveryStarted: patch.deliveryStarted ?? current.deliveryStarted,
          ...(patch.error !== undefined ? { error: patch.error } : {}),
          ...(!dropBlobs && currentRaw.attachmentBlobs?.length
            ? { attachmentBlobs: currentRaw.attachmentBlobs }
            : {}),
        };
        await request(store.put(next));
        return decode(next);
      }),
    remove: (id: string) =>
      transact('readwrite', async (tx) => {
        await request(tx.objectStore(INPUTS).delete(key(id)));
      }),
    removeWorkspace: () =>
      transact('readwrite', async (tx) => {
        const store = tx.objectStore(INPUTS);
        const rows = await request<unknown[]>(store.index('scope').getAll(scope));
        for (const row of rows) {
          const id = (row as { id?: unknown }).id;
          if (typeof id === 'string') {
            await request(store.delete(key(id)));
          }
        }
        await request(tx.objectStore(ORDER).delete(scope));
      }),
    close: async () => {
      closed = true;
      const pending = opening;
      opening = undefined;
      if (pending) {
        const db = await pending.catch(() => undefined);
        db?.close();
      }
    },
  };
}
