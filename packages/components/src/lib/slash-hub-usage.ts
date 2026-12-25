import { z } from 'zod';

/**
 * Device-local "how often and how recently did I pick this" memory for the
 * desktop Slash Command Hub. Typed `/` searches rank an item the user keeps
 * choosing above unused items of the same match strength, so a saved Prompt
 * is not crowded out by built-in actions with similar names.
 *
 * Each entry is an exponentially decayed counter: one pick adds 1, and the
 * total halves every `SLASH_HUB_USAGE_HALF_LIFE_MS`. That folds frequency and
 * recency into one number without storing a pick history. This is a
 * preference, not a server-derived cache, so `clear-local-cache.ts` keeps it.
 */
export const SLASH_HUB_USAGE_STORAGE_KEY = 'lody:slashHubUsage';
export const SLASH_HUB_USAGE_HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000;
/** A score below this (one pick roughly seven half-lives ago) no longer ranks and is dropped. */
const MIN_SCORE = 0.01;
const MAX_ENTRIES = 200;

const usageEntrySchema = z.object({
  score: z.number().finite().nonnegative(),
  /** When `score` was last brought up to date; it decays from here. */
  at: z.number().finite(),
});
const usageRecordsSchema = z.record(z.string(), usageEntrySchema);

export type SlashHubUsageEntry = z.infer<typeof usageEntrySchema>;
export type SlashHubUsageRecords = Readonly<Record<string, SlashHubUsageEntry>>;
/** Decayed scores at one instant, keyed by `getSlashHubUsageKey`. */
export type SlashHubUsageScores = ReadonlyMap<string, number>;

/**
 * Root search lists a sub-scope value as `val:<id>`; picking it there or
 * inside its scope is the same choice.
 */
export function getSlashHubUsageKey(itemId: string): string {
  return itemId.startsWith('val:') ? itemId.slice('val:'.length) : itemId;
}

function decayedScore(entry: SlashHubUsageEntry, now: number): number {
  const age = Math.max(0, now - entry.at);
  return entry.score * 2 ** (-age / SLASH_HUB_USAGE_HALF_LIFE_MS);
}

export function computeSlashHubUsageScores(
  records: SlashHubUsageRecords,
  now: number
): SlashHubUsageScores {
  const scores = new Map<string, number>();
  for (const [key, entry] of Object.entries(records)) {
    const score = decayedScore(entry, now);
    if (score >= MIN_SCORE) scores.set(key, score);
  }
  return scores;
}

/** Adds one pick of `itemId` at `now`, dropping faded and excess entries. Pure. */
export function addSlashHubUsage(
  records: SlashHubUsageRecords,
  itemId: string,
  now: number
): Record<string, SlashHubUsageEntry> {
  const key = getSlashHubUsageKey(itemId);
  const live: Array<[string, SlashHubUsageEntry]> = [];
  for (const [entryKey, entry] of Object.entries(records)) {
    if (entryKey === key) continue;
    const score = decayedScore(entry, now);
    if (score >= MIN_SCORE) live.push([entryKey, { score, at: now }]);
  }
  const previous = records[key];
  live.push([key, { score: (previous ? decayedScore(previous, now) : 0) + 1, at: now }]);
  live.sort((a, b) => b[1].score - a[1].score);
  return Object.fromEntries(live.slice(0, MAX_ENTRIES));
}

export function readSlashHubUsage(): SlashHubUsageRecords {
  try {
    const raw = localStorage.getItem(SLASH_HUB_USAGE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = usageRecordsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : {};
  } catch {
    // Unreadable storage ranks as if nothing was used.
    return {};
  }
}

export function recordSlashHubUsage(itemId: string, now: number): void {
  try {
    localStorage.setItem(
      SLASH_HUB_USAGE_STORAGE_KEY,
      JSON.stringify(addSlashHubUsage(readSlashHubUsage(), itemId, now))
    );
  } catch {
    // A full or blocked store only loses ranking, never the pick itself.
  }
}
