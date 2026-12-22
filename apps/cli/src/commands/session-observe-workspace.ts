import { hasPendingUserTurnActivation, type SessionId, type SessionMeta } from '@lody/shared';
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
const DEFAULT_RETRY_INITIAL_MS = 5_000;
const DEFAULT_RATE_LIMIT_INITIAL_MS = 15_000;
const DEFAULT_RETRY_MAX_MS = 300_000;

export class ObserveSinkError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'ObserveSinkError';
  }
}

type FailureClassification = {
  rateLimited: boolean;
  retryAfterMs?: number;
};

function inspectFailureNode(value: unknown, seen: Set<unknown>): FailureClassification {
  if (value === null || value === undefined || seen.has(value)) {
    return { rateLimited: false };
  }
  if (typeof value === 'string') {
    const lower = value.toLowerCase();
    return {
      rateLimited:
        lower.includes('rate_limited') ||
        lower.includes('status 429') ||
        lower.includes('"status":429') ||
        lower.includes('space egress rate limited'),
    };
  }
  if (typeof value !== 'object') {
    return { rateLimited: false };
  }
  seen.add(value);
  const record = value as Record<string, unknown>;
  let rateLimited =
    record.status === 429 ||
    record.code === 'rate_limited' ||
    record.originalCode === 'rate_limited' ||
    record.streamsCode === 'rate_limited';
  let retryAfterMs =
    typeof record.retryAfterMs === 'number' &&
    Number.isFinite(record.retryAfterMs) &&
    record.retryAfterMs > 0
      ? record.retryAfterMs
      : undefined;

  if (typeof record.message === 'string') {
    const msgCheck = inspectFailureNode(record.message, seen);
    rateLimited = rateLimited || msgCheck.rateLimited;
  }

  for (const key of ['streamsContext', 'cause', 'error', 'report'] as const) {
    if (record[key] !== undefined) {
      const nested = inspectFailureNode(record[key], seen);
      rateLimited = rateLimited || nested.rateLimited;
      retryAfterMs = retryAfterMs ?? nested.retryAfterMs;
    }
  }

  for (const arrayKey of ['errors', 'transports', 'failures'] as const) {
    const items = record[arrayKey];
    if (Array.isArray(items)) {
      for (const item of items) {
        const nested = inspectFailureNode(item, seen);
        rateLimited = rateLimited || nested.rateLimited;
        retryAfterMs = retryAfterMs ?? nested.retryAfterMs;
      }
    }
  }

  return { rateLimited, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
}

export function classifyObserveRoomError(error: unknown): FailureClassification {
  return inspectFailureNode(error, new Set());
}

const activityKey = (meta: SessionMeta) =>
  JSON.stringify([meta.latestUserMsgId, meta.processingUserMsgId, meta.status?.type]);

const needsHistory = (meta: SessionMeta) =>
  meta.isArchived !== true &&
  (hasPendingUserTurnActivation(meta) ||
    Boolean(meta.processingUserMsgId) ||
    ['running', 'initializing', 'requestPermission'].includes(meta.status?.type ?? ''));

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
  private readonly retryAttempts = new Map<SessionId, number>();
  private readonly retryTimers = new Map<SessionId, ReturnType<typeof setTimeout>>();
  private rateLimitStreak = 0;
  private cooldownUntilMs = 0;
  private cooldownTimer: ReturnType<typeof setTimeout> | undefined;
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
        emit: (event: SessionObserveEvent) => Promise<void>
      ): Promise<WorkspaceObservedSession | undefined>;
      emit(event: SessionObserveEvent): Promise<void>;
      onError(error: unknown): void;
      onSessionError?: (
        id: SessionId,
        error: unknown,
        info: { rateLimited: boolean; retryInMs: number }
      ) => void;
      now?: () => number;
      retryPolicy?: {
        initialMs?: number;
        rateLimitInitialMs?: number;
        maxMs?: number;
      };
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

  /**
   * Isolate an error raised by an active per-session observer (e.g. a Streams
   * 429 during reconnect recovery) instead of aborting the whole workspace
   * observer. Sink/output failures remain fatal.
   */
  handleActiveSessionError(id: SessionId, error: unknown): void {
    if (this.closed) return;
    if (error instanceof ObserveSinkError) {
      this.closed = true;
      this.clearTimers();
      this.options.onError(error.cause ?? error);
      return;
    }
    this.admitted.delete(id);
    const retryInMs = this.scheduleSessionRetry(id, error);
    const { rateLimited } = classifyObserveRoomError(error);
    this.options.onSessionError?.(id, error, { rateLimited, retryInMs });
    void this.release(id).catch(() => {});
    const current = this.snapshots.get(id);
    if (current?.source === 'persisted' && current.freshness !== 'unavailable') {
      const degraded: ObservedSession = { ...current, freshness: 'unavailable' };
      this.snapshots.set(id, degraded);
      void this.options
        .emit({ type: 'session.changed', sessionId: id, session: degraded })
        .catch((emitError: unknown) => {
          if (this.closed) return;
          this.closed = true;
          this.clearTimers();
          this.options.onError(
            emitError instanceof ObserveSinkError ? (emitError.cause ?? emitError) : emitError
          );
        });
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
    for (const handle of this.active.values()) await handle.observer.flush();
    await this.flushCatalog();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.candidates.clear();
    this.clearTimers();
    await this.running;
    await Promise.all(this.opening.values());
    await Promise.all([...this.active.values()].map((handle) => handle.close()));
    this.active.clear();
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private clearTimers(): void {
    if (this.cooldownTimer !== undefined) {
      clearTimeout(this.cooldownTimer);
      this.cooldownTimer = undefined;
    }
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
  }

  private clearSessionRetry(id: SessionId): void {
    const timer = this.retryTimers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.retryTimers.delete(id);
    }
    this.retryAttempts.delete(id);
  }

  private scheduleCooldown(delayMs: number): void {
    if (this.closed) return;
    const target = this.now() + delayMs;
    if (target <= this.cooldownUntilMs && this.cooldownTimer !== undefined) return;
    this.cooldownUntilMs = target;
    if (this.cooldownTimer !== undefined) clearTimeout(this.cooldownTimer);
    const waitMs = Math.max(1, target - this.now());
    const timer = setTimeout(() => {
      this.cooldownTimer = undefined;
      if (this.closed) return;
      this.openCandidates();
    }, waitMs);
    timer.unref?.();
    this.cooldownTimer = timer;
  }

  private scheduleSessionRetry(id: SessionId, error: unknown): number {
    const { rateLimited, retryAfterMs } = classifyObserveRoomError(error);
    const attempt = (this.retryAttempts.get(id) ?? 0) + 1;
    this.retryAttempts.set(id, attempt);
    const baseMs = rateLimited
      ? (this.options.retryPolicy?.rateLimitInitialMs ?? DEFAULT_RATE_LIMIT_INITIAL_MS)
      : (this.options.retryPolicy?.initialMs ?? DEFAULT_RETRY_INITIAL_MS);
    const maxMs = this.options.retryPolicy?.maxMs ?? DEFAULT_RETRY_MAX_MS;
    const exponentialMs = Math.min(maxMs, baseMs * 2 ** Math.min(attempt - 1, 6));
    const retryInMs = Math.min(maxMs, Math.max(exponentialMs, retryAfterMs ?? 0));

    if (rateLimited) {
      this.rateLimitStreak = Math.min(this.rateLimitStreak + 1, 6);
      const sharedBaseMs =
        this.options.retryPolicy?.rateLimitInitialMs ?? DEFAULT_RATE_LIMIT_INITIAL_MS;
      const sharedDelayMs = Math.min(
        maxMs,
        Math.max(sharedBaseMs * 2 ** (this.rateLimitStreak - 1), retryAfterMs ?? 0)
      );
      this.scheduleCooldown(sharedDelayMs);
    }

    const existing = this.retryTimers.get(id);
    if (existing !== undefined) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.retryTimers.delete(id);
      if (this.closed) return;
      const meta = this.catalog.get(id);
      if (!meta || meta.isArchived === true || this.active.has(id) || this.opening.has(id)) return;
      if (!needsHistory(meta)) return;
      this.candidates.add(id);
      this.openCandidates();
    }, retryInMs);
    timer.unref?.();
    this.retryTimers.set(id, timer);
    return retryInMs;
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
          await handle?.observer.flush();
          const session = handle?.observer.current;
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
      .catch((error: unknown) => {
        this.closed = true;
        this.clearTimers();
        this.options.onError(error instanceof ObserveSinkError ? (error.cause ?? error) : error);
      })
      .finally(() => {
        this.running = undefined;
        if (!this.closed && (this.dirty.size || this.rescan)) this.run();
        this.openCandidates();
      });
  }

  private async release(id: SessionId): Promise<void> {
    const handle = this.active.get(id);
    this.active.delete(id);
    await handle?.close();
  }

  private async remove(id: SessionId): Promise<void> {
    const existed = this.catalog.delete(id);
    this.snapshots.delete(id);
    this.admitted.delete(id);
    this.candidates.delete(id);
    this.clearSessionRetry(id);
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
      this.clearSessionRetry(id);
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
    if (this.cooldownUntilMs > this.now()) return;
    for (const id of this.candidates) {
      if (this.opening.size >= MAX_CONCURRENT_OPENS) break;
      if (this.cooldownUntilMs > this.now()) break;
      this.candidates.delete(id);
      const meta = this.catalog.get(id);
      if (
        !meta ||
        meta.isArchived === true ||
        this.active.has(id) ||
        this.opening.has(id) ||
        this.retryTimers.has(id)
      )
        continue;
      this.admitted.set(id, activityKey(meta));
      const opening = this.options
        .open(id, async (event) => {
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
          await this.options.emit(event);
        })
        .then(async (handle) => {
          if (!handle) return;
          if (this.closed || !this.catalog.has(id)) {
            await handle.close();
            return;
          }
          this.rateLimitStreak = 0;
          this.clearSessionRetry(id);
          this.active.set(id, handle);
          this.refresh(id);
        })
        .catch((error: unknown) => {
          if (this.closed) return;
          if (error instanceof ObserveSinkError) {
            this.closed = true;
            this.clearTimers();
            this.options.onError(error.cause ?? error);
            return;
          }
          this.admitted.delete(id);
          const retryInMs = this.scheduleSessionRetry(id, error);
          const { rateLimited } = classifyObserveRoomError(error);
          this.options.onSessionError?.(id, error, { rateLimited, retryInMs });
        })
        .finally(() => {
          this.opening.delete(id);
          this.openCandidates();
        });
      this.opening.set(id, opening);
    }
  }
}
