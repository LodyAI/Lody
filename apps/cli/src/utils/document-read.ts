import { AsyncLocalStorage } from 'node:async_hooks';

const activeRead = new AsyncLocalStorage<DocumentReadDeadline>();
export const DOCUMENT_SYNC_LIMIT_MS = 240_000;

export class DocumentReadDeadline {
  private readonly controller = new AbortController();
  private idle?: NodeJS.Timeout;
  private hard?: NodeJS.Timeout;
  private readonly offsets = new Map<string, number>();
  private finished = false;

  constructor(
    readonly streamId: string,
    private readonly idleMs: number,
    private readonly message: string,
    private readonly limitMs = Math.max(DOCUMENT_SYNC_LIMIT_MS, idleMs)
  ) {}

  private readonly expire = () => {
    clearTimeout(this.hard);
    clearTimeout(this.idle);
    this.controller.abort(new Error(this.message));
  };

  start<T>(run: (signal: AbortSignal) => Promise<T>) {
    this.hard = setTimeout(this.expire, this.limitMs);
    this.resume();
    const raw = activeRead
      .run(this, async () => run(this.controller.signal))
      .finally(() => {
        this.finished = true;
        clearTimeout(this.hard);
        clearTimeout(this.idle);
      });
    const expired = new Promise<never>((_, reject) => {
      const { signal } = this.controller;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    return { raw, wait: Promise.race([raw, expired]) };
  }

  static waitingForOwner() {
    const read = activeRead.getStore();
    clearTimeout(read?.idle);
    return () => read?.resume();
  }

  private resume() {
    if (!this.finished && !this.controller.signal.aborted) {
      this.idle = setTimeout(this.expire, this.idleMs);
    }
  }

  static fetch(input: string, init: RequestInit = {}) {
    const read = activeRead.getStore();
    if (!read || (init.method ?? 'GET') !== 'GET') return globalThis.fetch(input, init);
    const url = new URL(input);
    const path = url.pathname.replace(/\/bootstrap$/, '');
    if (url.searchParams.has('live') || !path.endsWith('/' + encodeURIComponent(read.streamId)))
      return globalThis.fetch(input, init);

    read.controller.signal.throwIfAborted();
    if (read.finished) return globalThis.fetch(input, init);
    const signal = init.signal
      ? AbortSignal.any([init.signal, read.controller.signal])
      : read.controller.signal;
    signal.throwIfAborted();
    const key = url.pathname + ':' + (url.searchParams.get('offset') ?? '');
    return globalThis.fetch(input, { ...init, signal }).then((response) => {
      if (!response.ok || !response.body) return response;
      let received = 0;
      const body = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            received += chunk.byteLength;
            // A retry replaying the same prefix is not new progress.
            if (!read.finished && !signal.aborted && received > (read.offsets.get(key) ?? 0)) {
              read.offsets.set(key, received);
              read.idle?.refresh();
            }
            controller.enqueue(chunk);
          },
        }),
        { signal }
      );
      return new Response(body, response);
    });
  }
}
