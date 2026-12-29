import type { InboxFilter, InboxItem, InboxSourceRegistration, InboxSummary } from './types';

/** How long a newly arrived urgent Inbox item stays expanded in the Peek pill. */
export const INBOX_PEEK_DURATION_MS = 7000;

/**
 * Pure projection over registered Inbox sources:
 * 1. Filters out coarse items whose `dedupeKey` is superseded by a mounted rich source.
 * 2. Deduplicates items sharing an `id` or `dedupeKey`, preferring higher `priority`.
 * 3. Sorts `'action'` before `'notice'`; within `'action'`, current-context items
 *    float first; then newest timestamp first with stable `id` tie-breaking.
 */
export function resolveInboxItems(registrations: readonly InboxSourceRegistration[]): InboxItem[] {
  const replacedKeys = new Set<string>();
  for (const reg of registrations) {
    if (!reg.replacesDedupeKeys) continue;
    for (const key of reg.replacesDedupeKeys) {
      replacedKeys.add(key);
    }
  }

  const byId = new Map<string, InboxItem>();
  const byDedupeKey = new Map<string, InboxItem>();

  for (const reg of registrations) {
    const ownReplaced = reg.replacesDedupeKeys ? new Set(reg.replacesDedupeKeys) : null;
    for (const item of reg.items) {
      if (item.dedupeKey && replacedKeys.has(item.dedupeKey) && !ownReplaced?.has(item.dedupeKey)) {
        continue;
      }

      const priority = item.priority ?? 0;
      const existingById = byId.get(item.id);
      if (existingById && (existingById.priority ?? 0) > priority) {
        continue;
      }

      if (item.dedupeKey) {
        const existingByKey = byDedupeKey.get(item.dedupeKey);
        if (existingByKey) {
          const existingPriority = existingByKey.priority ?? 0;
          if (existingPriority > priority) continue;
          if (existingPriority === priority && existingByKey.timestamp >= item.timestamp) continue;
          byId.delete(existingByKey.id);
        }
        byDedupeKey.set(item.dedupeKey, item);
      }

      byId.set(item.id, item);
    }
  }

  const resolved = Array.from(byId.values());
  resolved.sort(compareInboxItems);
  return resolved;
}

export function compareInboxItems(a: InboxItem, b: InboxItem): number {
  if (a.urgency !== b.urgency) {
    return a.urgency === 'action' ? -1 : 1;
  }
  if (a.urgency === 'action') {
    const aCtx = a.isCurrentContext ? 1 : 0;
    const bCtx = b.isCurrentContext ? 1 : 0;
    if (aCtx !== bCtx) return bCtx - aCtx;
  }
  if (a.timestamp !== b.timestamp) {
    return b.timestamp - a.timestamp;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function summarizeInboxItems(items: readonly InboxItem[]): InboxSummary {
  const actionItems: InboxItem[] = [];
  const noticeItems: InboxItem[] = [];
  const countsByCategory: Record<string, number> = {};

  for (const item of items) {
    if (item.urgency === 'action') actionItems.push(item);
    else noticeItems.push(item);
    countsByCategory[item.category] = (countsByCategory[item.category] ?? 0) + 1;
  }

  return {
    actionItems,
    noticeItems,
    actionCount: actionItems.length,
    noticeCount: noticeItems.length,
    totalCount: items.length,
    countsByCategory,
  };
}

export function filterInboxItems(
  items: readonly InboxItem[],
  filter: InboxFilter
): readonly InboxItem[] {
  if (filter === 'all') return items;
  if (filter === 'action') return items.filter((item) => item.urgency === 'action');
  return items.filter((item) => item.category === filter);
}

export interface InboxStoreSnapshot {
  readonly items: readonly InboxItem[];
  readonly readySourceIds: ReadonlySet<string>;
}

const EMPTY_SNAPSHOT: InboxStoreSnapshot = {
  items: [],
  readySourceIds: new Set(),
};

/**
 * Lightweight external store holding live source registrations for one InboxProvider.
 * Uses reference-cached snapshots for safe `useSyncExternalStore` integration.
 */
export class InboxSourceStore {
  private readonly sources = new Map<string, InboxSourceRegistration>();
  private readonly listeners = new Set<() => void>();
  private snapshot: InboxStoreSnapshot = EMPTY_SNAPSHOT;

  setSource(registration: InboxSourceRegistration): void {
    const prev = this.sources.get(registration.sourceId);
    if (
      prev &&
      (prev.items === registration.items ||
        (prev.items.length === 0 && registration.items.length === 0)) &&
      (prev.ready ?? true) === (registration.ready ?? true) &&
      sameStringArrays(prev.replacesDedupeKeys, registration.replacesDedupeKeys)
    ) {
      return;
    }
    this.sources.set(registration.sourceId, registration);
    this.recompute();
  }

  removeSource(sourceId: string): void {
    if (!this.sources.delete(sourceId)) return;
    this.recompute();
  }

  getSnapshot = (): InboxStoreSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private recompute(): void {
    const registrations = Array.from(this.sources.values());
    const readySourceIds = new Set<string>();
    for (const reg of registrations) {
      if (reg.ready !== false) {
        readySourceIds.add(reg.sourceId);
      }
    }
    this.snapshot = {
      items: resolveInboxItems(registrations),
      readySourceIds,
    };
    for (const listener of this.listeners) {
      listener();
    }
  }
}

function sameStringArrays(a?: readonly string[], b?: readonly string[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}
