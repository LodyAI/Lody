import type { SlashHubScope } from './slash-hub-trigger';

export const WHATS_NEW_STORAGE_KEY = 'lody:slash-hub:whats-new-seen-version';
export const WHATS_NEW_CURRENT_VERSION = '2026-12-slash-hub-v3';
export const WHATS_NEW_DWELL_MS = 1500;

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
      'See 5-hour and Weekly remaining quota right in the composer footer and hover any Agent for reset countdowns.',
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
      'Compare live load and available agent quota across machines and Roles before starting a run.',
    ctaScope: 'role',
    ctaLabelKey: 'slashHub.whatsNew.items.machineMetrics.cta',
    defaultCtaLabel: 'Browse Roles',
  },
];

function resolveStorage(storage?: Pick<Storage, 'getItem' | 'setItem'> | null) {
  if (storage !== undefined) return storage;
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readWhatsNewSeenVersion(
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
): string | null {
  const store = resolveStorage(storage);
  if (!store) return null;
  try {
    return store.getItem(WHATS_NEW_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function isWhatsNewUnread(
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null,
  currentVersion: string = WHATS_NEW_CURRENT_VERSION
): boolean {
  return readWhatsNewSeenVersion(storage) !== currentVersion;
}

export function markWhatsNewSeen(
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null,
  version: string = WHATS_NEW_CURRENT_VERSION
): void {
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.setItem(WHATS_NEW_STORAGE_KEY, version);
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}
