import {
  createTodayAssetId,
  TodayAssetError,
  type TodayAssetId,
  type TodayImageRef,
  type TodayNodeId,
} from '@lody/shared';
import type { TodayPageStore } from '@/lib/today/today-page-store';
import type {
  PreparedTodayImage,
  TodayImageEnvironment,
  TodayImageStoreOptions,
} from '../today-image-assets';

/**
 * Images on their way into a Today page (.agents/docs/today-rich-nodes.md §4).
 * An upload lives only here, never in the page, until its bytes are stored:
 * collaborators never see a half-stored image. Each shows a local preview where
 * the image will go, with its phase; a batch (one paste, drop or pick) is
 * written as one undo step once all of its images are stored or failed. A
 * failed image stays here with Retry (same asset id) and Remove.
 */

export type TodayUploadPhase = 'preparing' | 'uploading' | 'stored' | 'failed';

export type TodayPendingUpload = Readonly<{
  id: string;
  /** The node the image fills (when empty) or follows; `null` = the page's end. */
  anchor: TodayNodeId | null;
  /** A blob URL of the picked file, shown until the stored image replaces it. */
  previewUrl: string;
  /** The prepared image's size, once known. */
  width?: number;
  height?: number;
  phase: TodayUploadPhase;
  /** 0–1 while uploading. */
  progress: number;
  /** Why it failed; only `unavailable` (network, service) is worth a retry. */
  failure?: TodayAssetError['reason'];
}>;

type Batch = { store: TodayPageStore; anchor: TodayNodeId | null; entries: Entry[] };

type Entry = {
  view: TodayPendingUpload;
  store: TodayPageStore;
  file: Blob;
  assetId: TodayAssetId;
  prepared?: PreparedTodayImage;
  ref?: TodayImageRef;
  batch: Batch;
  abort: AbortController;
  /** Workspace-scoped digest of the picked bytes, for reuse by a second paste. */
  digest?: Promise<string | null>;
};

const NONE: readonly TodayPendingUpload[] = [];

export type TodayImageUploadsDeps = {
  env(): TodayImageEnvironment | null;
  prepare(file: Blob): Promise<PreparedTodayImage>;
  store(
    env: TodayImageEnvironment,
    prepared: PreparedTodayImage,
    options: TodayImageStoreOptions
  ): Promise<TodayImageRef>;
  /** Write a batch's stored refs as one undo step (the first fills an empty anchor). */
  commit(store: TodayPageStore, anchor: TodayNodeId | null, refs: TodayImageRef[]): void;
  onError(error: unknown): void;
  /** How long "Stored ✓" shows before the image is written; 0 writes at once. */
  storedHoldMs(): number;
};

export class TodayImageUploads {
  private entries: Entry[] = [];
  private listeners = new Set<() => void>();
  private lists = new Map<string, readonly TodayPendingUpload[]>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  /** Refs already stored this session, by workspace and the picked bytes' digest. */
  private storedByDigest = new Map<string, TodayImageRef>();
  private seq = 0;
  private disposed = false;

  constructor(private readonly deps: TodayImageUploadsDeps) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** The uploads shown at `anchor` on `store`'s page (a stable array until they change). */
  list(store: TodayPageStore, anchor: TodayNodeId | null): readonly TodayPendingUpload[] {
    const key = `${store.date}\u0000${anchor ?? ''}`;
    const cached = this.lists.get(key);
    if (cached) return cached;
    const views = this.entries
      .filter((entry) => entry.store === store && entry.view.anchor === anchor)
      .map((entry) => entry.view);
    const list = views.length ? views : NONE;
    this.lists.set(key, list);
    return list;
  }

  /** Every upload not yet written, failed ones included: leaving would lose them. */
  get count(): number {
    return this.entries.length;
  }

  /** Whether an upload is anchored on one of `nodeIds` (or the page end, with `null`). */
  hasPendingAt(store: TodayPageStore, nodeIds: ReadonlySet<TodayNodeId | null>): boolean {
    return this.entries.some(
      (entry) =>
        entry.store === store && entry.view.phase !== 'failed' && nodeIds.has(entry.view.anchor)
    );
  }

  /** Start one batch; resolves once it is written or every image in it failed. */
  start(store: TodayPageStore, anchor: TodayNodeId | null, files: readonly Blob[]): Promise<void> {
    if (files.length === 0 || this.disposed) return Promise.resolve();
    const batch: Batch = { store, anchor, entries: [] };
    for (const file of files) {
      const entry: Entry = {
        view: {
          id: `upload-${++this.seq}`,
          anchor,
          previewUrl: previewUrlOf(file),
          phase: 'preparing',
          progress: 0,
        },
        store,
        file,
        assetId: createTodayAssetId(),
        batch,
        abort: new AbortController(),
      };
      batch.entries.push(entry);
      this.entries.push(entry);
    }
    this.changed();
    return Promise.all(batch.entries.map((entry) => this.run(entry))).then(() => undefined);
  }

  /** Try a failed image again under the same asset id; it is then written on its own. */
  retry(id: string): Promise<void> {
    const entry = this.entries.find((candidate) => candidate.view.id === id);
    if (!entry || entry.view.phase !== 'failed') return Promise.resolve();
    entry.batch = { store: entry.store, anchor: entry.view.anchor, entries: [entry] };
    entry.abort = new AbortController();
    return this.run(entry);
  }

  /** Drop an upload; a running one is cancelled and never written. */
  remove(id: string) {
    const entry = this.entries.find((candidate) => candidate.view.id === id);
    if (!entry) return;
    entry.abort.abort();
    this.drop([entry]);
    // A batch waiting only on this one can now be written.
    this.settle(entry.batch);
  }

  dispose() {
    this.disposed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const entry of this.entries) entry.abort.abort();
    this.drop([...this.entries]);
    this.listeners.clear();
  }

  private async run(entry: Entry): Promise<void> {
    const { signal } = entry.abort;
    const env = this.deps.env();
    try {
      if (!env) throw new TodayAssetError('unavailable');
      if (!entry.prepared) {
        this.update(entry, { phase: 'preparing', progress: 0, failure: undefined });
        entry.digest ??= digestOf(env.workspaceId, entry.file);
        const prepared = await this.deps.prepare(entry.file);
        if (signal.aborted) return;
        entry.prepared = prepared;
      }
      const reused = await entry.digest;
      const known = reused ? this.storedByDigest.get(reused) : undefined;
      if (signal.aborted) return;
      if (known) {
        entry.ref = known;
      } else {
        const prepared = entry.prepared;
        this.update(entry, {
          phase: 'uploading',
          progress: 0,
          failure: undefined,
          width: prepared.width,
          height: prepared.height,
        });
        const ref = await this.deps.store(env, prepared, {
          assetId: entry.assetId,
          signal,
          onProgress: (fraction) => {
            // Whole percents only: a re-render per progress event is wasted.
            const progress = Math.floor(Math.min(1, Math.max(0, fraction)) * 100) / 100;
            if (!signal.aborted && progress !== entry.view.progress)
              this.update(entry, { progress });
          },
        });
        if (signal.aborted) return;
        entry.ref = ref;
        if (reused) this.storedByDigest.set(reused, ref);
      }
      this.update(entry, { phase: 'stored', progress: 1 });
    } catch (error) {
      if (signal.aborted) return;
      this.update(entry, {
        phase: 'failed',
        failure: error instanceof TodayAssetError ? error.reason : 'unavailable',
      });
      this.deps.onError(error);
    }
    await this.settle(entry.batch);
  }

  /** Write a batch once none of its images is still on its way. */
  private settle(batch: Batch): Promise<void> {
    const live = batch.entries.filter((entry) => this.entries.includes(entry));
    if (live.some((entry) => entry.view.phase === 'preparing' || entry.view.phase === 'uploading'))
      return Promise.resolve();
    const stored = live.filter((entry) => entry.view.phase === 'stored' && entry.ref);
    // Failed images stay, each written alone if retried.
    for (const entry of live)
      if (entry.view.phase === 'failed') entry.batch = { ...batch, entries: [entry] };
    batch.entries = stored;
    if (stored.length === 0) return Promise.resolve();
    const write = () => {
      const current = stored.filter((entry) => this.entries.includes(entry));
      if (current.length === 0) return;
      this.drop(current, () =>
        this.deps.commit(
          batch.store,
          batch.anchor,
          current.map((entry) => entry.ref!)
        )
      );
    };
    const hold = this.deps.storedHoldMs();
    if (hold <= 0) {
      write();
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        write();
        resolve();
      }, hold);
      this.timers.add(timer);
    });
  }

  /** Forget entries; `during` runs before listeners hear of it, so the page and the previews change together. */
  private drop(entries: Entry[], during?: () => void) {
    this.entries = this.entries.filter((entry) => !entries.includes(entry));
    during?.();
    for (const entry of entries)
      if (entry.view.previewUrl) URL.revokeObjectURL(entry.view.previewUrl);
    this.changed();
  }

  private update(entry: Entry, patch: Partial<TodayPendingUpload>) {
    entry.view = { ...entry.view, ...patch };
    this.changed();
  }

  private changed() {
    this.lists.clear();
    for (const listener of this.listeners) listener();
  }
}

async function digestOf(workspaceId: string, file: Blob): Promise<string | null> {
  try {
    const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    const hex = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0'));
    return `${workspaceId}:${hex.join('')}`;
  } catch {
    return null;
  }
}

/** jsdom has no blob URLs; a missing preview only leaves the box empty. */
const previewUrlOf = (file: Blob) =>
  typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : '';
