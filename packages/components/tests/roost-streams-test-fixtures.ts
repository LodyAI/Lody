import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { Identity, IndexedDbStorage, Store } from '@loro-dev/roost';
import { ExplicitSync, logicalWorkScope } from '@loro-dev/roost/sync';
import { LodyHistory } from '@loro-dev/roost/lody-history';
import { encodeUvarU64 } from '@loro-dev/streams-client';
import { getLoroSessionHistoryStreamId, type SessionId, type WorkspaceId } from '@lody/shared';

const encoder = new TextEncoder();

export function streamOffset(bytes: number): string {
  return String(bytes).padStart(20, '0');
}

export function backwardHistoryPage(
  messages: readonly Uint8Array[],
  opts?: {
    prevOffset?: number;
    endOffset?: number;
    atStart?: boolean;
    atRetainedStart?: boolean;
  }
): Response {
  const chunks: Uint8Array[] = [Uint8Array.of(1)];
  let totalBytes = 0;
  for (const message of messages) {
    const length = encodeUvarU64(BigInt(message.byteLength));
    chunks.push(Uint8Array.of(0), length, message);
    totalBytes += message.byteLength;
  }
  const bodyLen = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const body = new Uint8Array(bodyLen);
  let pos = 0;
  for (const chunk of chunks) {
    body.set(chunk, pos);
    pos += chunk.byteLength;
  }
  const prevOffset = opts?.prevOffset ?? 0;
  const endOffset = opts?.endOffset ?? prevOffset + totalBytes;
  const atStart = opts?.atStart ?? true;
  const atRetainedStart = opts?.atRetainedStart ?? atStart;
  return new Response(body, {
    headers: {
      'content-type': 'application/vnd.loro-streams.frames',
      'stream-prev-offset': streamOffset(prevOffset),
      'stream-end-offset': streamOffset(endOffset),
      'stream-at-start': atStart ? 'true' : 'false',
      'stream-at-retained-start': atRetainedStart ? 'true' : 'false',
    },
  });
}

export function sseControlStream(
  nextOffset: string,
  signal?: AbortSignal | null,
  onRegister?: (handle: {
    close: () => void;
    push: (body: Uint8Array, updatedOffset: string) => void;
  }) => void,
  initialBodies: readonly Uint8Array[] = []
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {}
      };
      const push = (body: Uint8Array, updatedOffset: string) => {
        if (closed) return;
        try {
          controller.enqueue(
            encoder.encode(
              `event: data\ndata: ${Buffer.from(body).toString('base64')}\n\nevent: control\ndata: ${JSON.stringify({ streamNextOffset: updatedOffset, upToDate: true })}\n\n`
            )
          );
        } catch {}
      };
      onRegister?.({ close, push });
      for (const body of initialBodies) {
        controller.enqueue(
          encoder.encode(`event: data\ndata: ${Buffer.from(body).toString('base64')}\n\n`)
        );
      }
      controller.enqueue(
        encoder.encode(
          `event: control\ndata: ${JSON.stringify({ streamNextOffset: nextOffset, upToDate: true })}\n\n`
        )
      );
      if (signal?.aborted) {
        close();
        return;
      }
      signal?.addEventListener('abort', close, { once: true });
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream',
      'stream-sse-data-encoding': 'base64',
    },
  });
}

export function createFakeLockManager() {
  const queues = new Map<
    string,
    Array<{
      grant: () => void;
      signal?: AbortSignal;
      onAbort?: () => void;
    }>
  >();
  const active = new Set<string>();

  const pump = (name: string) => {
    if (active.has(name)) return;
    const queue = queues.get(name);
    while (queue && queue.length > 0) {
      const next = queue.shift()!;
      if (next.signal?.aborted) continue;
      if (next.onAbort) next.signal?.removeEventListener('abort', next.onAbort);
      active.add(name);
      next.grant();
      return;
    }
    if (queue && queue.length === 0) queues.delete(name);
  };

  return {
    request<T>(
      name: string,
      optionsOrCallback:
        | { signal?: AbortSignal }
        | ((lock: { name: string; mode: 'exclusive' }) => Promise<T> | T),
      maybeCallback?: (lock: { name: string; mode: 'exclusive' }) => Promise<T> | T
    ): Promise<T> {
      const options = typeof optionsOrCallback === 'function' ? undefined : optionsOrCallback;
      const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback!;
      const signal = options?.signal;
      if (signal?.aborted) {
        return Promise.reject(new DOMException('The lock request was aborted.', 'AbortError'));
      }
      return new Promise<T>((resolve, reject) => {
        const run = () => {
          Promise.resolve()
            .then(() => callback({ name, mode: 'exclusive' }))
            .then(
              (result) => {
                active.delete(name);
                pump(name);
                resolve(result);
              },
              (error) => {
                active.delete(name);
                pump(name);
                reject(error);
              }
            );
        };
        if (!active.has(name)) {
          active.add(name);
          run();
          return;
        }
        let queue = queues.get(name);
        if (!queue) {
          queue = [];
          queues.set(name, queue);
        }
        const entry: { grant: () => void; signal?: AbortSignal; onAbort?: () => void } = {
          grant: run,
          signal,
        };
        if (signal) {
          entry.onAbort = () => {
            const idx = queue!.indexOf(entry);
            if (idx >= 0) queue!.splice(idx, 1);
            reject(new DOMException('The lock request was aborted.', 'AbortError'));
          };
          signal.addEventListener('abort', entry.onAbort, { once: true });
        }
        queue.push(entry);
      });
    },
  };
}

export async function createRoostFrameProducer(
  workspaceId: WorkspaceId,
  sessionId: SessionId,
  writerSeedByte: number,
  options?: {
    readonly dbName?: string;
    readonly isolatedIdb?: boolean;
    readonly initialClockMs?: bigint;
  }
) {
  const prevIdb = globalThis.indexedDB;
  const prevRange = globalThis.IDBKeyRange;
  const idb = options?.isolatedIdb === false ? prevIdb : new IDBFactory();
  if (options?.isolatedIdb !== false) {
    Object.assign(globalThis, { indexedDB: idb, IDBKeyRange });
  }
  let clock = options?.initialClockMs ?? 1_700_000_000_000n;
  const storage = await IndexedDbStorage.open(
    options?.dbName ?? `writer-${writerSeedByte}-${sessionId}`
  );
  const store = new Store(storage, () => true, {
    clock: () => {
      clock += 10n;
      return clock;
    },
    randomBytes: () => globalThis.crypto.getRandomValues(new Uint8Array(16)),
  });
  const explicitSync = new ExplicitSync(storage);
  const physicalStreamId = getLoroSessionHistoryStreamId(workspaceId, sessionId);
  const stream = store.stream(physicalStreamId);
  const identity = Identity.fromLegacySeed(new Uint8Array(32).fill(writerSeedByte));
  const history = new LodyHistory(stream, identity);
  const scope = logicalWorkScope(new Uint8Array(16).fill(writerSeedByte), physicalStreamId);

  const runWithIdb = async <T>(work: () => Promise<T>): Promise<T> => {
    if (options?.isolatedIdb === false) return work();
    const savedIdb = globalThis.indexedDB;
    const savedRange = globalThis.IDBKeyRange;
    Object.assign(globalThis, { indexedDB: idb, IDBKeyRange });
    try {
      return await work();
    } finally {
      Object.assign(globalThis, { indexedDB: savedIdb, IDBKeyRange: savedRange });
    }
  };

  const pullChunk = (): Promise<Uint8Array[]> =>
    runWithIdb(async () => {
      const items: Uint8Array[] = [];
      for (;;) {
        const batch = await explicitSync.pullPendingBatch(stream, scope, {
          maxBytes: 1024 * 1024,
          partial: true,
        });
        if (!batch || batch.items.length === 0) break;
        items.push(...batch.items);
        await explicitSync.confirmPendingBatch(scope, batch.receipt);
      }
      return items;
    });

  if (options?.isolatedIdb !== false) {
    Object.assign(globalThis, { indexedDB: prevIdb, IDBKeyRange: prevRange });
  }

  return {
    idb,
    history,
    pullChunk,
    runWithIdb,
    async close(): Promise<void> {
      await runWithIdb(async () => {
        await store.close().catch(() => {});
        await storage.close().catch(() => {});
      });
    },
  };
}
