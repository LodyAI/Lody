import type { MarkdownTokens } from './markdown-highlighter';

export type MarkdownHighlightRequest = {
  id: number;
  code: string;
  language: string;
  extendedLanguagesEnabled?: boolean;
};
export type MarkdownHighlightResponse =
  | { id: number; tokens: MarkdownTokens }
  | { id: number; error: string };

/** The subset of `Worker` the client uses, so tests can pass a fake. */
export type MarkdownHighlightWorkerLike = {
  postMessage(message: MarkdownHighlightRequest): void;
  onmessage: ((event: MessageEvent<MarkdownHighlightResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  terminate(): void;
};

export type MarkdownHighlightClient = {
  /** Tokens for `code`; identical in-flight requests share one worker round trip. */
  highlight(
    code: string,
    language: string,
    extendedLanguagesEnabled?: boolean,
    blockKey?: string
  ): Promise<MarkdownTokens>;
  /** False once the worker failed; callers then highlight on the main thread. */
  readonly usable: boolean;
  dispose(): void;
};

type QueuedBlockRequest = {
  key: string;
  code: string;
  language: string;
  extendedLanguagesEnabled: boolean;
  resolve: (tokens: MarkdownTokens) => void;
  reject: (error: Error) => void;
};

/**
 * Main-thread side of the markdown highlight worker. A worker crash rejects
 * every pending request and marks the client unusable instead of retrying:
 * the caller falls back to its main-thread highlighter for later blocks.
 */
export function createMarkdownHighlightClient(
  createWorker: () => MarkdownHighlightWorkerLike
): MarkdownHighlightClient {
  const worker = createWorker();
  let nextId = 1;
  let usable = true;
  const pending = new Map<
    number,
    {
      key: string;
      blockKey?: string;
      resolve: (tokens: MarkdownTokens) => void;
      reject: (error: Error) => void;
    }
  >();
  const inFlight = new Map<string, Promise<MarkdownTokens>>();
  // At most one worker job runs per streaming block; newer prefixes overwrite
  // the single queued slot rather than piling up O(N^2) work in the shared worker.
  const activeBlockSlots = new Map<string, { queued?: QueuedBlockRequest }>();

  const failAll = (error: Error) => {
    usable = false;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
    for (const slot of activeBlockSlots.values()) {
      slot.queued?.reject(error);
    }
    activeBlockSlots.clear();
    inFlight.clear();
  };

  const dispatchToWorker = (
    key: string,
    code: string,
    language: string,
    extendedLanguagesEnabled: boolean,
    blockKey: string | undefined,
    resolve: (tokens: MarkdownTokens) => void,
    reject: (error: Error) => void
  ) => {
    const id = nextId++;
    pending.set(id, { key, blockKey, resolve, reject });
    worker.postMessage({ id, code, language, extendedLanguagesEnabled });
  };

  worker.onmessage = (event) => {
    const response = event.data;
    const request = pending.get(response.id);
    if (!request) return;
    pending.delete(response.id);
    inFlight.delete(request.key);
    if (request.blockKey !== undefined) {
      const slot = activeBlockSlots.get(request.blockKey);
      if (slot?.queued) {
        const next = slot.queued;
        slot.queued = undefined;
        const existing = inFlight.get(next.key);
        if (existing) {
          activeBlockSlots.delete(request.blockKey);
          existing.then(next.resolve, next.reject);
        } else {
          const nextPromise = new Promise<MarkdownTokens>((resolve, reject) => {
            dispatchToWorker(
              next.key,
              next.code,
              next.language,
              next.extendedLanguagesEnabled,
              request.blockKey,
              resolve,
              reject
            );
          });
          inFlight.set(next.key, nextPromise);
          nextPromise.then(next.resolve, next.reject);
        }
      } else {
        activeBlockSlots.delete(request.blockKey);
      }
    }
    if ('error' in response) request.reject(new Error(response.error));
    else request.resolve(response.tokens);
  };
  worker.onerror = (event) => {
    failAll(new Error(event.message || 'Markdown highlight worker failed'));
  };

  return {
    get usable() {
      return usable;
    },
    highlight(code, language, extendedLanguagesEnabled = false, blockKey) {
      if (!usable) return Promise.reject(new Error('Markdown highlight worker is unavailable'));
      const key = `${extendedLanguagesEnabled ? 'extended' : 'core'}\0${language}\0${code}`;
      const existing = inFlight.get(key);
      if (existing) return existing;
      const slot = blockKey !== undefined ? activeBlockSlots.get(blockKey) : undefined;
      if (blockKey !== undefined && slot) {
        // Supersede any queued intermediate prefix for the same streaming block.
        // Keep queued per-block promises out of shared `inFlight` so superseding
        // one block never rejects another block requesting the same code text.
        if (slot.queued) {
          slot.queued.reject(new Error('Superseded by newer code prefix'));
        }
        return new Promise<MarkdownTokens>((resolve, reject) => {
          slot.queued = {
            key,
            code,
            language,
            extendedLanguagesEnabled,
            resolve,
            reject,
          };
        });
      }
      if (blockKey !== undefined) {
        activeBlockSlots.set(blockKey, {});
      }
      const promise = new Promise<MarkdownTokens>((resolve, reject) => {
        dispatchToWorker(key, code, language, extendedLanguagesEnabled, blockKey, resolve, reject);
      });
      inFlight.set(key, promise);
      return promise;
    },
    dispose() {
      failAll(new Error('Markdown highlight worker disposed'));
      worker.terminate();
    },
  };
}
