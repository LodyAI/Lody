export const PULSE_PREFERENCES_STORAGE_KEY = 'lody:plugin:pulse:v1';

export type PulseRange = '24h' | '7d' | '30d' | 'all';
export type PulseSampleLimit = 25 | 50 | 100;

export interface PulsePreferences {
  readonly defaultRange: PulseRange;
  readonly showSidebarEntry: boolean;
  readonly showSessionHeaderAction: boolean;
  readonly sampleLimit: PulseSampleLimit;
}

export const DEFAULT_PULSE_PREFERENCES: PulsePreferences = Object.freeze({
  defaultRange: '7d',
  showSidebarEntry: true,
  showSessionHeaderAction: true,
  sampleLimit: 50,
});

const VALID_RANGES: ReadonlySet<string> = new Set<PulseRange>(['24h', '7d', '30d', 'all']);
const VALID_LIMITS: ReadonlySet<number> = new Set<PulseSampleLimit>([25, 50, 100]);

let cachedPreferences: PulsePreferences | null = null;
const listeners = new Set<() => void>();

function parseStoredPreferences(raw: string | null): PulsePreferences {
  if (!raw) return DEFAULT_PULSE_PREFERENCES;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') return DEFAULT_PULSE_PREFERENCES;
    return Object.freeze({
      defaultRange:
        typeof parsed.defaultRange === 'string' && VALID_RANGES.has(parsed.defaultRange)
          ? (parsed.defaultRange as PulseRange)
          : DEFAULT_PULSE_PREFERENCES.defaultRange,
      showSidebarEntry:
        typeof parsed.showSidebarEntry === 'boolean'
          ? parsed.showSidebarEntry
          : DEFAULT_PULSE_PREFERENCES.showSidebarEntry,
      showSessionHeaderAction:
        typeof parsed.showSessionHeaderAction === 'boolean'
          ? parsed.showSessionHeaderAction
          : DEFAULT_PULSE_PREFERENCES.showSessionHeaderAction,
      sampleLimit:
        typeof parsed.sampleLimit === 'number' && VALID_LIMITS.has(parsed.sampleLimit)
          ? (parsed.sampleLimit as PulseSampleLimit)
          : DEFAULT_PULSE_PREFERENCES.sampleLimit,
    });
  } catch {
    return DEFAULT_PULSE_PREFERENCES;
  }
}

export function readPulsePreferences(): PulsePreferences {
  if (cachedPreferences) return cachedPreferences;
  try {
    const raw =
      typeof localStorage !== 'undefined'
        ? localStorage.getItem(PULSE_PREFERENCES_STORAGE_KEY)
        : null;
    cachedPreferences = parseStoredPreferences(raw);
  } catch {
    cachedPreferences = DEFAULT_PULSE_PREFERENCES;
  }
  return cachedPreferences;
}

export function writePulsePreferences(patch: Partial<PulsePreferences>): PulsePreferences {
  const current = readPulsePreferences();
  const next: PulsePreferences = Object.freeze({
    defaultRange: patch.defaultRange ?? current.defaultRange,
    showSidebarEntry: patch.showSidebarEntry ?? current.showSidebarEntry,
    showSessionHeaderAction: patch.showSessionHeaderAction ?? current.showSessionHeaderAction,
    sampleLimit: patch.sampleLimit ?? current.sampleLimit,
  });
  cachedPreferences = next;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PULSE_PREFERENCES_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    void 0;
  }
  listeners.forEach((fn) => fn());
  return next;
}

export function resetPulsePreferencesCache(): void {
  cachedPreferences = null;
  listeners.forEach((fn) => fn());
}

export function subscribePulsePreferences(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
