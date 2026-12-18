import type { SlashHubScope } from './slash-hub-trigger';

export const WHATS_NEW_STORAGE_KEY = 'lody:slash-hub:whats-new-seen-version';
export const WHATS_NEW_CURRENT_BATCH_ID = '2026-12-18-slash-hub-v4';
export const WHATS_NEW_CURRENT_VERSION = WHATS_NEW_CURRENT_BATCH_ID;
export const WHATS_NEW_CURRENT_DATE = '2026-12-18';

export type SlashHubWhatsNewEntry = {
  id: string;
  titleKey: string;
  defaultTitle: string;
  descriptionKey: string;
  defaultDescription: string;
  ctaScope?: SlashHubScope;
  ctaLabelKey?: string;
  defaultCtaLabel?: string;
};

export type SlashHubWhatsNewBatch = {
  id: string;
  publishedDate: string;
  entries: readonly SlashHubWhatsNewEntry[];
};

export const SLASH_HUB_WHATS_NEW_ENTRIES: readonly SlashHubWhatsNewEntry[] = [
  {
    id: 'slash-config-hub',
    titleKey: 'slashHub.whatsNew.items.configHub.title',
    defaultTitle: 'Slash Configuration Hub',
    descriptionKey: 'slashHub.whatsNew.items.configHub.desc',
    defaultDescription:
      'Type / anywhere or press ⌘/ to switch Role, Agent, Model, Reasoning, Machine, Project, and MCP without leaving the keyboard.',
    ctaScope: 'model',
    ctaLabelKey: 'slashHub.whatsNew.items.configHub.cta',
    defaultCtaLabel: 'Try Model',
  },
  {
    id: 'live-quota-rings',
    titleKey: 'slashHub.whatsNew.items.liveQuota.title',
    defaultTitle: '5h & Weekly Quota Rings',
    descriptionKey: 'slashHub.whatsNew.items.liveQuota.desc',
    defaultDescription:
      'See 5-hour and Weekly quota usage right in the composer footer and hover any Agent for reset countdowns.',
    ctaScope: 'usage',
    ctaLabelKey: 'slashHub.whatsNew.items.liveQuota.cta',
    defaultCtaLabel: 'View Usage',
  },
  {
    id: 'machine-metrics',
    titleKey: 'slashHub.whatsNew.items.machineMetrics.title',
    defaultTitle: 'Live Machine CPU, RAM & Disk',
    descriptionKey: 'slashHub.whatsNew.items.machineMetrics.desc',
    defaultDescription:
      'Compare live load and agent quota usage across machines and Roles before starting a run.',
    ctaScope: 'role',
    ctaLabelKey: 'slashHub.whatsNew.items.machineMetrics.cta',
    defaultCtaLabel: 'Browse Roles',
  },
];

export const WHATS_NEW_CURRENT_BATCH: SlashHubWhatsNewBatch = {
  id: WHATS_NEW_CURRENT_BATCH_ID,
  publishedDate: WHATS_NEW_CURRENT_DATE,
  entries: SLASH_HUB_WHATS_NEW_ENTRIES,
};

function resolveStorage(storage?: Pick<Storage, 'getItem' | 'setItem'> | null) {
  if (storage !== undefined) return storage;
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readSeenWhatsNewBatchIds(
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
): string[] {
  const store = resolveStorage(storage);
  if (!store) return [];
  try {
    const raw = store.getItem(WHATS_NEW_STORAGE_KEY);
    if (!raw) return [];
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0);
      }
      return [];
    }
    return [trimmed];
  } catch {
    return [];
  }
}

export function readWhatsNewSeenVersion(
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
): string | null {
  const ids = readSeenWhatsNewBatchIds(storage);
  return ids.length > 0 ? ids[ids.length - 1]! : null;
}

export function isWhatsNewUnread(
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null,
  batchId: string = WHATS_NEW_CURRENT_BATCH_ID
): boolean {
  return !readSeenWhatsNewBatchIds(storage).includes(batchId);
}

export function markWhatsNewSeen(
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null,
  batchId: string = WHATS_NEW_CURRENT_BATCH_ID
): void {
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    const existing = readSeenWhatsNewBatchIds(storage);
    if (existing.includes(batchId)) return;
    const next = [...existing, batchId];
    store.setItem(WHATS_NEW_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}
