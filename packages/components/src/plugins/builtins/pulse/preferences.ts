import { usePluginConfig } from '@lody/plugin-sdk/client';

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

export function resolvePulsePreferences(
  values: Readonly<Record<string, unknown>>
): PulsePreferences {
  const defaultRange =
    typeof values.defaultRange === 'string' && VALID_RANGES.has(values.defaultRange)
      ? (values.defaultRange as PulseRange)
      : DEFAULT_PULSE_PREFERENCES.defaultRange;
  const numericLimit = Number(values.sampleLimit) || DEFAULT_PULSE_PREFERENCES.sampleLimit;
  const sampleLimit = VALID_LIMITS.has(numericLimit)
    ? (numericLimit as PulseSampleLimit)
    : DEFAULT_PULSE_PREFERENCES.sampleLimit;
  return {
    defaultRange,
    showSidebarEntry:
      typeof values.showSidebarEntry === 'boolean'
        ? values.showSidebarEntry
        : DEFAULT_PULSE_PREFERENCES.showSidebarEntry,
    showSessionHeaderAction:
      typeof values.showSessionHeaderAction === 'boolean'
        ? values.showSessionHeaderAction
        : DEFAULT_PULSE_PREFERENCES.showSessionHeaderAction,
    sampleLimit,
  };
}

export function usePulsePreferences(): PulsePreferences {
  const { values } = usePluginConfig();
  return resolvePulsePreferences(values);
}
