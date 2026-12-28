import { hasPendingUserTurnActivation, type SessionId, type SessionMeta } from '@lody/shared';
import { formatErrorWithCauses } from '../utils/format-error';
import {
  hasSettledSessionTurn,
  type ObservedSession,
  type SessionObserveEvent,
  type SessionObserver,
} from './session-observe';

export type WorkspaceObservedSession = {
  observer: Pick<SessionObserver, 'current' | 'refresh' | 'flush'>;
  close(): Promise<void>;
};

const MAX_CONCURRENT_OPENS = 2;
const MAX_RETRY_MS = 300_000;

function retryDelay(initialMs: number, failures: number, retryAfterMs: number) {
  return Math.min(MAX_RETRY_MS, Math.max(initialMs * 2 ** failures, retryAfterMs));
}

// The CLI formatter already unpacks RepoSyncError reports, causes and AggregateErrors.
function roomFailure(error: unknown) {
  const { status, code, retryAfterMs } = (error ?? {}) as {
    status?: number;
    code?: string;
    retryAfterMs?: number;
  };
  return {
    rateLimited:
      status === 429 ||
      code === 'rate_limited' ||
      /rate_limited|space egress rate limited|(?:status["']?[:= ]+|HTTP )429\b/i.test(
        formatErrorWithCauses(error)
      ),
    retryAfterMs:
      typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) ? retryAfterMs : 0,
  };
}

const activityKey = (meta: SessionMeta) =>
  JSON.stringify([meta.latestUserMsgId, meta.processingUserMsgId, meta.status?.type]);

const needsHistory = (meta: SessionMeta) =>
  hasPendingUserTurnActivation(meta) ||
  Boolean(meta.processingUserMsgId) ||
  ['running', 'initializing', 'requestPermission'].includes(meta.status?.type ?? '');

export function projectSessionCatalog(meta: SessionMeta): ObservedSession {
  return {
    sessionId: meta.id as SessionId,
    machineId: meta.machineId,
    ...(meta.title ? { title: meta.title } : {}),
    archived: meta.isArchived === true,
    state: 'unknown',
    source: 'metadata',
    freshness: 'synced',
    activeTurns: [],
  };
}

/** One catalog watch feeds bounded room opens; historical idle rooms stay unopened. */
export class WorkspaceSessionObserver {
  private readonly catalog = new Map<SessionId, SessionMeta>();
  private readonly snapshots = new Map<SessionId, ObservedSession>();
  private readonly active = new Map<SessionId, WorkspaceObservedSession>();
  private readonly opening = new Map<SessionId, Promise<void>>();
  private readonly candidates = new Set<SessionId>();
  private readonly admitted = new Map<SessionId, string>();
  private readonly dirty = new Map<SessionId, 'refresh' | 'remove'>();
  private readonly retries = new Map<SessionId, { failures: number; at: number }>();
  private readonly closing = new Map<SessionId, Promise<void>>();
  private rateLimitStreak = 0;
  private cooldownUntilMs = 0;
  private wakeup?: ReturnType<typeof setTimeout>;
  private initialized = false;
  private rescan = false;
  private closed = false;
  private running: Promise<void> | undefined;

  constructor(
    private readonly options: {
      listMetas(): Promise<SessionMeta[]>;
      readMeta(id: SessionId): Promise<SessionMeta | null>;
      open(
        id: SessionId,
        emit: (event: SessionObserveEvent) => Promise<void>,
        onError: (error: unknown) => void
      ): Promise<WorkspaceObservedSession | undefined>;
      emit(event: SessionObserveEvent): Promise<void>;
      onError(error: unknown): void;
      onSessionError?: (
        id: SessionId,
        error: unknown,
        info?: { rateLimited: boolean; retryInMs: number }
      ) => void;
      follow: boolean;
    }
  ) {}

  get current(): ObservedSession[] {
    return [...this.snapshots.values()];
  }

  refresh(id?: SessionId): void {
    if (this.closed) return;
    if (id) {
      if (this.dirty.get(id) !== 'remove') this.dirty.set(id, 'refresh');
    } else this.rescan = true;
    if (this.initialized) this.run();
  }

  private fail = (error: unknown): void => {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.wakeup);
    this.options.onError(error);
  };

  private retry(id: SessionId, error: unknown): void {
    const meta = this.catalog.get(id);
    if (this.closed || !meta || meta.isArchived) return;
    const { rateLimited, retryAfterMs } = roomFailure(error);
    const failures = this.retries.get(id)?.failures ?? 0;
    const now = Date.now();
    if (rateLimited) {
      this.cooldownUntilMs = Math.max(
        this.cooldownUntilMs,
        now + retryDelay(15_000, this.rateLimitStreak++, retryAfterMs)
      );
    }
    const at = Math.max(
      this.cooldownUntilMs,
      now + retryDelay(rateLimited ? 15_000 : 5_000, failures, retryAfterMs)
    );
    this.retries.set(id, { failures: failures + 1, at });
    // The turn may finish during backoff. Only history can confirm its outcome.
    this.candidates.add(id);
    this.options.onSessionError?.(id, error, { rateLimited, retryInMs: at - now });

    const current = this.snapshots.get(id);
    if (current?.source === 'persisted' && current.freshness !== 'unavailable') {
      const session = { ...current, freshness: 'unavailable' as const };
      this.snapshots.set(id, session);
      void this.options.emit({ type: 'session.changed', sessionId: id, session }).catch(this.fail);
    }
  }

  private roomFailed(id: SessionId, error: unknown): void {
    if (this.closed || !this.active.has(id)) return;
    this.retry(id, error);
    // Close outside the child callback. Only this room waits for its old reader.
    const closing = this.release(id).finally(() => {
      this.closing.delete(id);
      this.openCandidates();
    });
    this.closing.set(id, closing);
  }

  private async flushRoom(id: SessionId, handle: WorkspaceObservedSession) {
    try {
      await handle.observer.flush();
    } catch (error) {
      // SessionObserver also reports the same failure through onError.
      if (this.active.get(id) === handle) this.roomFailed(id, error);
    }
  }

  async start(): Promise<void> {
    for (const meta of await this.options.listMetas())
      await this.reconcile(meta.id as SessionId, meta, true);
    this.initialized = true;
    // The watch was installed before listing. Re-read identities that changed
    // during the asynchronous enumeration before reporting catalog readiness.
    this.run();
    await this.flushCatalog();
    if (!this.closed) await this.options.emit({ type: 'ready' });
    this.openCandidates();
  }

  async flushCatalog(): Promise<void> {
    while (this.running) await this.running;
  }

  async flush(): Promise<void> {
    await this.flushCatalog();
    while (this.opening.size > 0) {
      await Promise.all(this.opening.values());
      await this.flushCatalog();
    }
    for (const [id, handle] of this.active) await this.flushRoom(id, handle);
    await this.flushCatalog();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.candidates.clear();
    clearTimeout(this.wakeup);
    await this.running;
    await Promise.all([...this.opening.values(), ...this.closing.values()]);
    await Promise.all([...this.active.values()].map((handle) => handle.close()));
    this.active.clear();
  }

  private run(): void {
    if (this.running || this.closed) return;
    this.running = (async () => {
      while ((this.dirty.size || this.rescan) && !this.closed) {
        if (this.rescan) {
          this.rescan = false;
          for (const meta of await this.options.listMetas()) this.refresh(meta.id as SessionId);
          // Recheck known identities too: absence from a partial listing is not deletion.
          for (const id of this.catalog.keys()) this.refresh(id);
        }
        const changes = [...this.dirty];
        this.dirty.clear();
        for (const [id, change] of changes) {
          if (this.closed) break;
          if (change === 'remove') {
            await this.remove(id);
            continue;
          }
          const meta = await this.options.readMeta(id);
          if (this.closed) break;
          await this.reconcile(id, meta, false);
          const handle = this.active.get(id);
          if (!handle) continue;
          await this.flushRoom(id, handle);
          if (this.active.get(id) !== handle) continue;
          const session = handle.observer.current;
          if (
            meta &&
            ((session?.state === 'idle' &&
              session.freshness === 'synced' &&
              hasSettledSessionTurn(meta, session.latestTurn)) ||
              (meta.isArchived === true && session?.state === 'idle'))
          ) {
            this.admitted.set(id, activityKey(meta));
            await this.release(id);
          }
        }
      }
    })()
      .catch(this.fail)
      .finally(() => {
        this.running = undefined;
        if (!this.closed && (this.dirty.size || this.rescan)) this.run();
        this.openCandidates();
      });
  }

  private async release(id: SessionId): Promise<void> {
    const handle = this.active.get(id);
    this.active.delete(id);
    try {
      await handle?.close();
    } catch (error) {
      this.options.onSessionError?.(id, error);
    }
  }

  private async remove(id: SessionId): Promise<void> {
    const existed = this.catalog.delete(id);
    this.snapshots.delete(id);
    this.admitted.delete(id);
    this.candidates.delete(id);
    this.retries.delete(id);
    await this.release(id);
    if (existed) await this.options.emit({ type: 'session.removed', sessionId: id });
  }

  private async reconcile(
    id: SessionId,
    meta: SessionMeta | null,
    initial: boolean
  ): Promise<void> {
    if (meta === null) {
      await this.remove(id);
      return;
    }
    const previous = this.catalog.get(id);
    this.catalog.set(id, { ...meta });
    const active = this.active.get(id);
    if (active) active.observer.refresh();
    else if (!this.opening.has(id)) {
      const snapshot = projectSessionCatalog(meta);
      const current = this.snapshots.get(id);
      // Retired sessions keep their last durable result; catalog edits only
      // update the title/archive fields, never replace that result with idle.
      const next =
        current?.source === 'persisted'
          ? {
              ...current,
              machineId: snapshot.machineId,
              title: snapshot.title,
              archived: snapshot.archived,
            }
          : snapshot;
      if (JSON.stringify(current) !== JSON.stringify(next)) {
        this.snapshots.set(id, next);
        await this.options.emit({
          type: initial || !previous ? 'snapshot' : 'session.changed',
          sessionId: id,
          session: next,
        });
      }
    }
    if (meta.isArchived === true) {
      this.candidates.delete(id);
      this.retries.delete(id);
      return;
    }
    if (
      this.options.follow &&
      !active &&
      this.admitted.get(id) !== activityKey(meta) &&
      (needsHistory(meta) ||
        (!initial && (!previous || previous.latestUserMsgId !== meta.latestUserMsgId)))
    ) {
      this.candidates.add(id);
    }
  }

  private openCandidates(): void {
    if (!this.initialized || this.closed || !this.options.follow) return;
    clearTimeout(this.wakeup);
    // One timer wakes the queue for the earliest eligible room. Busy slots wake it on release.
    const now = Date.now();
    let next = Infinity;
    for (const id of this.candidates) {
      if (this.opening.size >= MAX_CONCURRENT_OPENS) break;
      if (this.closing.has(id)) continue;
      const at = Math.max(this.cooldownUntilMs, this.retries.get(id)?.at ?? 0);
      if (at > now) {
        next = Math.min(next, at);
        continue;
      }
      this.candidates.delete(id);
      const meta = this.catalog.get(id);
      if (!meta || meta.isArchived || this.active.has(id) || this.opening.has(id)) continue;
      this.admitted.set(id, activityKey(meta));
      const opening = this.options
        .open(
          id,
          async (event) => {
            if (this.closed) return;
            if (event.type === 'snapshot' || event.type === 'session.changed') {
              this.snapshots.set(id, event.session);
            }
            if (event.type === 'session.removed') {
              // Queue cleanup: close() waits for this child's emit callback to finish.
              this.dirty.set(id, 'remove');
              this.run();
              return;
            }
            this.refresh(id);
            await this.options.emit(event).catch(this.fail);
          },
          (error) => this.roomFailed(id, error)
        )
        .then(async (handle) => {
          if (!handle) return;
          const latest = this.catalog.get(id);
          if (this.closed || !latest || latest.isArchived) {
            await handle.close();
            return;
          }
          this.rateLimitStreak = 0;
          this.retries.delete(id);
          this.active.set(id, handle);
          this.refresh(id);
        })
        .catch((error: unknown) => this.retry(id, error))
        .finally(() => {
          this.opening.delete(id);
          this.openCandidates();
        });
      this.opening.set(id, opening);
    }
    if (next < Infinity) {
      this.wakeup = setTimeout(() => this.openCandidates(), Math.max(1, next - Date.now()));
      this.wakeup.unref?.();
    }
  }
}
