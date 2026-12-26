import type { PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';

export const PDF_DOCUMENT_CACHE_TTL_MS = 30_000;
export const PDF_DOCUMENT_CACHE_MAX_IDLE = 2;

/** A loaded document plus the lifecycle hooks the cache needs to own it. */
export interface PdfDocumentResource {
  readonly document: PDFDocumentProxy;
  /** Replaces the callback that receives failures after loading settles. */
  setErrorHandler(handler: ((error: unknown) => void) | null): void;
  dispose(): void | Promise<void>;
}

/** A viewer's claim on a document. Release it when that viewer unmounts. */
export interface PdfDocumentLease {
  readonly document: PDFDocumentProxy;
  setErrorHandler(handler: ((error: unknown) => void) | null): void;
  release(): void;
}

interface PdfDocumentCacheOptions {
  readonly ttlMs?: number;
  readonly maxIdleEntries?: number;
}

interface LeaseRecord {
  readonly document: PDFDocumentProxy;
  errorHandler: ((error: unknown) => void) | null;
  released: boolean;
  setErrorHandler(handler: ((error: unknown) => void) | null): void;
  release(): void;
}

interface CacheEntry {
  readonly key: string;
  readonly resource: PdfDocumentResource;
  readonly leases: Set<LeaseRecord>;
  readonly cached: boolean;
  invalid: boolean;
  disposed: boolean;
  idleSequence: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Keeps a small number of recently closed local PDF documents warm so reopening
 * a side-panel file reuses its parsed document and Worker. Active documents stay
 * owned by their viewers; idle entries expire after `ttlMs` or when another idle
 * document needs their slot. Range failures invalidate the entry instead of
 * serving a broken document again.
 */
export class PdfDocumentCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly ttlMs: number;
  private readonly maxIdleEntries: number;
  private idleSequence = 0;

  constructor(options: PdfDocumentCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? PDF_DOCUMENT_CACHE_TTL_MS;
    this.maxIdleEntries = options.maxIdleEntries ?? PDF_DOCUMENT_CACHE_MAX_IDLE;
  }

  acquire(key: string): PdfDocumentLease | undefined {
    const entry = this.entries.get(key);
    if (!entry || entry.disposed || entry.invalid) return undefined;
    this.cancelIdleTimer(entry);
    return this.addLease(entry);
  }

  register(key: string, resource: PdfDocumentResource): PdfDocumentLease {
    const existing = this.entries.get(key);
    if (existing && !existing.disposed && existing.resource === resource) {
      this.cancelIdleTimer(existing);
      return this.addLease(existing);
    }
    if (existing && !existing.disposed && existing.leases.size > 0) {
      // Do not displace a document another preview is still using. The
      // duplicate load stays owned by its own viewer and is not cached.
      return this.addLease(this.createEntry(key, resource, false));
    }
    if (existing) void this.disposeEntry(existing);
    const entry = this.createEntry(key, resource, true);
    this.entries.set(key, entry);
    return this.addLease(entry);
  }

  /** Releases every cached entry. Active leases become unusable. */
  async dispose(): Promise<void> {
    await Promise.all([...this.entries.values()].map((entry) => this.disposeEntry(entry)));
  }

  private createEntry(key: string, resource: PdfDocumentResource, cached: boolean): CacheEntry {
    const entry: CacheEntry = {
      key,
      resource,
      leases: new Set(),
      cached,
      invalid: false,
      disposed: false,
      idleSequence: 0,
      idleTimer: null,
    };
    resource.setErrorHandler((error) => this.handleResourceError(entry, error));
    return entry;
  }

  private addLease(entry: CacheEntry): PdfDocumentLease {
    const lease: LeaseRecord = {
      document: entry.resource.document,
      errorHandler: null,
      released: false,
      setErrorHandler: (handler) => {
        if (!lease.released) lease.errorHandler = handler;
      },
      release: () => this.releaseLease(entry, lease),
    };
    entry.leases.add(lease);
    return lease;
  }

  private releaseLease(entry: CacheEntry, lease: LeaseRecord): void {
    if (lease.released) return;
    lease.released = true;
    lease.errorHandler = null;
    entry.leases.delete(lease);
    if (entry.disposed || entry.leases.size > 0) return;
    if (!entry.cached || entry.invalid) {
      void this.disposeEntry(entry);
      return;
    }
    entry.idleSequence = ++this.idleSequence;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      void this.disposeEntry(entry);
    }, this.ttlMs);
    this.trimIdleEntries();
  }

  private trimIdleEntries(): void {
    const idle = [...this.entries.values()].filter(
      (entry) => !entry.disposed && !entry.invalid && entry.leases.size === 0
    );
    if (idle.length <= this.maxIdleEntries) return;
    idle.sort((left, right) => left.idleSequence - right.idleSequence);
    for (const entry of idle.slice(0, idle.length - this.maxIdleEntries)) {
      void this.disposeEntry(entry);
    }
  }

  private handleResourceError(entry: CacheEntry, error: unknown): void {
    if (entry.disposed) return;
    if (!entry.invalid) {
      entry.invalid = true;
      this.cancelIdleTimer(entry);
      if (entry.cached && this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
      if (entry.leases.size === 0) {
        void this.disposeEntry(entry);
        return;
      }
    }
    for (const lease of [...entry.leases]) lease.errorHandler?.(error);
  }

  private disposeEntry(entry: CacheEntry): Promise<void> {
    if (entry.disposed) return Promise.resolve();
    entry.disposed = true;
    entry.invalid = true;
    this.cancelIdleTimer(entry);
    if (entry.cached && this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    entry.resource.setErrorHandler(null);
    try {
      return Promise.resolve(entry.resource.dispose()).catch(() => {});
    } catch {
      // Disposal is best-effort; the entry is no longer reachable from the cache.
      return Promise.resolve();
    }
  }

  private cancelIdleTimer(entry: CacheEntry): void {
    if (entry.idleTimer === null) return;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
}

export const pdfDocumentCache = new PdfDocumentCache();
