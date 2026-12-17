import type { CodeCollabDiffBlobKey } from '@lody/shared';

export type DiffBlobSource =
  | { readonly kind: 'disk'; readonly absolutePath: string }
  | { readonly kind: 'git'; readonly repository: string; readonly oid: string }
  | {
      readonly kind: 'turn';
      readonly path: string;
      readonly turnId?: string;
      readonly side: 'old' | 'new';
      readonly hash: string;
    };

export type DiffBlobHandle = {
  readonly ownerSessionId: string;
  readonly workspaceRoot: string;
  readonly rawBytes: number;
  readonly source: DiffBlobSource;
};

/** Bounded, passive tables owned and cleared by CodeCollabV2Service. No timers or I/O. */
export class DiffBlobRegistry {
  private readonly handles = new Map<string, { handle: DiffBlobHandle; at: number }>();
  private readonly buffers = new Map<string, { bytes: Buffer; at: number }>();
  private bufferBytes = 0;
  /** Per-session insertion-ordered handle IDs for O(1) per-session cap eviction. */
  private readonly handleIdsBySession = new Map<string, Set<string>>();

  constructor(private readonly now: () => number) {}

  issue(sessionId: string, key: CodeCollabDiffBlobKey, handle: DiffBlobHandle): void {
    const id = this.id(sessionId, key);
    let sessionIds = this.handleIdsBySession.get(sessionId);
    if (!sessionIds) {
      sessionIds = new Set();
      this.handleIdsBySession.set(sessionId, sessionIds);
    }
    sessionIds.delete(id);
    sessionIds.add(id);
    this.handles.delete(id);
    this.handles.set(id, { handle, at: this.now() });
    while (sessionIds.size > 8192) {
      const oldest = sessionIds.values().next().value;
      if (oldest === undefined) break;
      this.drop(oldest);
    }
    while (this.handles.size > 65536) {
      const oldest = this.handles.keys().next().value;
      if (oldest === undefined) break;
      this.drop(oldest);
    }
  }

  get(sessionId: string, key: CodeCollabDiffBlobKey): DiffBlobHandle | undefined {
    const id = this.id(sessionId, key);
    const entry = this.handles.get(id);
    if (!entry) return undefined;
    if (this.now() - entry.at >= 600_000) {
      this.drop(id);
      return undefined;
    }
    this.handles.delete(id);
    this.handles.set(id, { ...entry, at: this.now() });
    const sessionIds = this.handleIdsBySession.get(sessionId);
    if (sessionIds) {
      sessionIds.delete(id);
      sessionIds.add(id);
    }
    return entry.handle;
  }

  getBuffer(sessionId: string, key: CodeCollabDiffBlobKey): Buffer | undefined {
    const id = this.id(sessionId, key);
    const entry = this.buffers.get(id);
    if (!entry) return undefined;
    this.buffers.delete(id);
    this.bufferBytes -= entry.bytes.length;
    if (this.now() - entry.at >= 60_000) return undefined;
    this.buffers.set(id, { ...entry, at: this.now() });
    this.bufferBytes += entry.bytes.length;
    return entry.bytes;
  }

  putBuffer(sessionId: string, key: CodeCollabDiffBlobKey, bytes: Buffer): void {
    const nowMs = this.now();
    // Sweep expired oldest entries so idle multi-MB buffers do not linger in heap.
    for (const [existingId, existingEntry] of this.buffers) {
      if (nowMs - existingEntry.at < 60_000) break;
      this.buffers.delete(existingId);
      this.bufferBytes -= existingEntry.bytes.length;
    }
    const id = this.id(sessionId, key);
    const old = this.buffers.get(id);
    if (old) this.bufferBytes -= old.bytes.length;
    this.buffers.delete(id);
    this.buffers.set(id, { bytes, at: nowMs });
    this.bufferBytes += bytes.length;
    while (this.bufferBytes > 64 * 1024 * 1024 || this.buffers.size > 8192) {
      const oldest = this.buffers.entries().next().value;
      if (!oldest) break;
      this.buffers.delete(oldest[0]);
      this.bufferBytes -= oldest[1].bytes.length;
    }
  }

  clear(): void {
    this.handles.clear();
    this.buffers.clear();
    this.handleIdsBySession.clear();
    this.bufferBytes = 0;
  }
  private drop(id: string): void {
    if (this.handles.delete(id)) {
      const owner = id.slice(0, id.lastIndexOf('\0'));
      const sessionIds = this.handleIdsBySession.get(owner);
      if (sessionIds) {
        sessionIds.delete(id);
        if (sessionIds.size === 0) this.handleIdsBySession.delete(owner);
      }
    }
  }
  private id(sessionId: string, key: string): string {
    return `${sessionId}\0${key}`;
  }
}
