import type { SessionId } from '@lody/shared';
import { terminalNotificationSchema, type TerminalNotification } from '@lody/shared/notifications';

type Entry = { id: SessionId; notificationId?: string };

export const TERMINAL_NOTIFICATION_MAX_AGE_MS = 60_000;
/**
 * Negative-age tolerance for cross-process clock skew. CLI and Electron each
 * calibrate `/api/time` independently while local IPC delivery can be sub-10ms;
 * tolerating small negative skew prevents silent drops without admitting
 * corrupted far-future timestamps.
 */
export const TERMINAL_NOTIFICATION_MAX_FUTURE_SKEW_MS = 5_000;
export const TERMINAL_NOTIFICATION_READ_TIMEOUT_MS = 10_000;
const TERMINAL_NOTIFICATION_RETRY_DELAYS_MS = [150, 400, 1_000, 2_000] as const;
const MAX_CONCURRENT_READS = 4;

function isMatchingNotificationCandidate(value: unknown, expectedId: string): boolean {
  return (
    typeof value === 'object' && value !== null && (value as { id?: unknown }).id === expectedId
  );
}

function waitForDelayOrAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Watches only changes observed during this consumer's lifetime. Initial rows,
 * restores and reconnect baselines never replay alerts. No history enumeration.
 */
export function createTerminalNotificationConsumer(ports: {
  recipientId: string;
  now: () => number;
  read: (sessionId: SessionId, notificationId: string, signal: AbortSignal) => Promise<unknown>;
  show: (sessionId: SessionId, notification: TerminalNotification) => Promise<void>;
  onError: (error: unknown) => void;
  readTimeoutMs?: number;
  retryDelaysMs?: readonly number[];
  maxAgeMs?: number;
  maxFutureSkewMs?: number;
}) {
  const readTimeoutMs = ports.readTimeoutMs ?? TERMINAL_NOTIFICATION_READ_TIMEOUT_MS;
  const retryDelaysMs = ports.retryDelaysMs ?? TERMINAL_NOTIFICATION_RETRY_DELAYS_MS;
  const maxAgeMs = ports.maxAgeMs ?? TERMINAL_NOTIFICATION_MAX_AGE_MS;
  const maxFutureSkewMs = ports.maxFutureSkewMs ?? TERMINAL_NOTIFICATION_MAX_FUTURE_SKEW_MS;

  let previous = new Map<SessionId, string | undefined>();
  const lifetime = new AbortController();
  let initialized = false;
  const activeReads = new Map<SessionId, { notificationId: string; controller: AbortController }>();

  return {
    async observe(entries: readonly Entry[]): Promise<void> {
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
      // At most four active reads across observations. Overload is dropped, not queued.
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
            const timeoutId = setTimeout(() => attemptController.abort(), readTimeoutMs);
            const signal = AbortSignal.any([lifetime.signal, attemptController.signal]);
            const active = { notificationId: expectedId, controller: attemptController };
            activeReads.set(entry.id, active);
            try {
              let raw: unknown;
              for (let attempt = 0; ; attempt++) {
                raw = await ports.read(entry.id, expectedId, signal);
                if (signal.aborted || previous.get(entry.id) !== expectedId) {
                  return;
                }
                if (isMatchingNotificationCandidate(raw, expectedId)) {
                  break;
                }
                // Cross-document sync race: DocMeta (`notificationId`) can arrive
                // before the independent session control doc finishes syncing.
                const retryDelayMs = retryDelaysMs[attempt];
                if (retryDelayMs === undefined) {
                  return;
                }
                const waited = await waitForDelayOrAbort(retryDelayMs, signal);
                if (!waited || previous.get(entry.id) !== expectedId) {
                  return;
                }
              }

              const parsed = terminalNotificationSchema.safeParse(raw);
              if (!parsed.success || signal.aborted || previous.get(entry.id) !== expectedId) {
                return;
              }
              const fact = parsed.data;
              const age = ports.now() - fact.createdAt;
              if (
                fact.id !== expectedId ||
                fact.recipientId !== ports.recipientId ||
                age < -maxFutureSkewMs ||
                age > maxAgeMs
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
