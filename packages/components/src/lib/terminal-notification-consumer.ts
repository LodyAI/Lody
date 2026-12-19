import type { SessionId } from '@lody/shared';
import { terminalNotificationSchema, type TerminalNotification } from '@lody/shared/notifications';

export type TerminalNotificationIndexEntry = {
  readonly id: SessionId;
  readonly notificationId?: string;
};

/**
 * Minimal session-doc store surface required to wait for a terminal notification
 * projection. Structurally matches `SessionDocStore` without pulling CRDT/runtime
 * modules into the boot chunk.
 */
export type TerminalNotificationStore = {
  acquireSync: () => () => void;
  waitUntilSynced: (signal?: AbortSignal) => Promise<void>;
  getState: () => { readonly notification?: unknown };
  subscribe: (listener: (state: { readonly notification?: unknown }) => void) => () => void;
};

export const TERMINAL_NOTIFICATION_MAX_AGE_MS = 60_000;
/**
 * Negative-age tolerance for cross-process clock skew. CLI and Electron each
 * calibrate `/api/time` independently while local IPC delivery can be sub-10ms;
 * tolerating small negative skew prevents silent drops without admitting
 * corrupted far-future timestamps.
 */
export const TERMINAL_NOTIFICATION_MAX_FUTURE_SKEW_MS = 5_000;
export const TERMINAL_NOTIFICATION_READ_TIMEOUT_MS = 10_000;
const MAX_CONCURRENT_READS = 4;

function hasNotificationId(value: unknown, expectedId: string): boolean {
  return (
    typeof value === 'object' && value !== null && (value as { id?: unknown }).id === expectedId
  );
}

/**
 * Reads the terminal notification projection for `expectedId` from a session
 * control store. Because DocMeta (`notificationId`) and the session control doc
 * sync on independent rooms, an already-synced store can briefly hold stale or
 * absent state when DocMeta arrives: hold a sync lease and wait event-driven on
 * `subscribe` until the matching projection lands or `signal` aborts.
 */
async function readProjectionFromStore(
  store: TerminalNotificationStore,
  expectedId: string,
  signal: AbortSignal
): Promise<unknown> {
  signal.throwIfAborted();
  const initial = store.getState().notification;
  if (hasNotificationId(initial, expectedId)) {
    return initial;
  }

  const releaseSync = store.acquireSync();
  try {
    await store.waitUntilSynced(signal);
    if (signal.aborted) {
      return undefined;
    }

    const afterSync = store.getState().notification;
    if (hasNotificationId(afterSync, expectedId)) {
      return afterSync;
    }

    return await new Promise<unknown>((resolve) => {
      let settled = false;
      let unsubscribe: (() => void) | undefined;
      const finish = (value: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        unsubscribe?.();
        resolve(value);
      };
      const onAbort = () => finish(store.getState().notification);

      const unsub = store.subscribe((state) => {
        if (hasNotificationId(state.notification, expectedId)) {
          finish(state.notification);
        }
      });
      if (settled) {
        unsub();
        return;
      }
      unsubscribe = unsub;
      signal.addEventListener('abort', onAbort, { once: true });

      const latest = store.getState().notification;
      if (hasNotificationId(latest, expectedId) || signal.aborted) {
        finish(latest);
      }
    });
  } finally {
    releaseSync();
  }
}

/**
 * Consumes desktop terminal notification activations from the session DocMeta
 * index (`SessionMeta.notificationId`).
 *
 * Invariants:
 * - Initial rows, restores, and reconnect baselines never replay alerts.
 * - At most 4 concurrent store reads run at once; overload is dropped, not queued.
 * - Each activation waits event-driven on the session store up to
 *   `TERMINAL_NOTIFICATION_READ_TIMEOUT_MS`, holding a sync lease only while waiting.
 * - Superseding a session's `notificationId`, removing the session, or calling
 *   `dispose()` immediately aborts any in-flight wait and releases its lease/listener.
 * - Projections must match `expectedId`, `recipientId`, schema, and freshness
 *   (`-TERMINAL_NOTIFICATION_MAX_FUTURE_SKEW_MS <= age <= TERMINAL_NOTIFICATION_MAX_AGE_MS`).
 */
export function createTerminalNotificationConsumer(ports: {
  readonly recipientId: string;
  readonly now: () => number;
  readonly withStore: <T>(
    sessionId: SessionId,
    fn: (store: TerminalNotificationStore) => Promise<T>
  ) => Promise<T>;
  readonly show: (sessionId: SessionId, notification: TerminalNotification) => Promise<void>;
  readonly onError: (error: unknown) => void;
}) {
  let previous = new Map<SessionId, string | undefined>();
  const lifetime = new AbortController();
  let initialized = false;
  const activeReads = new Map<SessionId, { notificationId: string; controller: AbortController }>();

  return {
    async observe(entries: readonly TerminalNotificationIndexEntry[]): Promise<void> {
      if (lifetime.signal.aborted) return;
      const next = new Map(entries.map((entry) => [entry.id, entry.notificationId]));

      // Abort any in-flight read whose session vanished or moved to a newer notificationId.
      for (const [sessionId, active] of activeReads) {
        if (next.get(sessionId) !== active.notificationId) {
          active.controller.abort();
          activeReads.delete(sessionId);
        }
      }

      const changes = initialized
        ? entries.filter(
            (entry) =>
              previous.has(entry.id) &&
              entry.notificationId &&
              previous.get(entry.id) !== entry.notificationId
          )
        : [];
      previous = next;
      initialized = true;

      for (let offset = 0; offset < changes.length; offset += MAX_CONCURRENT_READS) {
        await Promise.all(
          changes.slice(offset, offset + MAX_CONCURRENT_READS).map(async (entry) => {
            const expectedId = entry.notificationId;
            if (!expectedId) return;
            const existing = activeReads.get(entry.id);
            if (
              lifetime.signal.aborted ||
              existing?.notificationId === expectedId ||
              activeReads.size >= MAX_CONCURRENT_READS
            ) {
              return;
            }
            const attemptController = new AbortController();
            const timeoutId = setTimeout(
              () => attemptController.abort(),
              TERMINAL_NOTIFICATION_READ_TIMEOUT_MS
            );
            const signal = AbortSignal.any([lifetime.signal, attemptController.signal]);
            const active = { notificationId: expectedId, controller: attemptController };
            activeReads.set(entry.id, active);
            try {
              const raw = await ports.withStore(entry.id, (store) =>
                readProjectionFromStore(store, expectedId, signal)
              );
              const parsed = terminalNotificationSchema.safeParse(raw);
              if (!parsed.success || signal.aborted || previous.get(entry.id) !== expectedId) {
                return;
              }
              const fact = parsed.data;
              const age = ports.now() - fact.createdAt;
              if (
                fact.id !== expectedId ||
                fact.recipientId !== ports.recipientId ||
                age < -TERMINAL_NOTIFICATION_MAX_FUTURE_SKEW_MS ||
                age > TERMINAL_NOTIFICATION_MAX_AGE_MS
              ) {
                return;
              }
              await ports.show(entry.id, fact);
            } catch (error) {
              if (!signal.aborted) ports.onError(error);
            } finally {
              clearTimeout(timeoutId);
              if (activeReads.get(entry.id) === active) {
                activeReads.delete(entry.id);
              }
            }
          })
        );
      }
    },
    dispose(): void {
      lifetime.abort();
      for (const active of activeReads.values()) {
        active.controller.abort();
      }
      activeReads.clear();
      previous.clear();
    },
  };
}
