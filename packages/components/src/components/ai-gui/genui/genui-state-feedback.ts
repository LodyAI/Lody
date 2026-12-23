/**
 * Bounded, change-deduplicated interactive state reporting for ` ```genui `
 * surfaces. Only state slots the user actually interacted with are recorded,
 * and each surface's dirty snapshot is appended to the next user turn's
 * execution prompt once per distinct state change — never repeated verbatim
 * across unchanged turns, and never mutating authored user input blocks.
 */

export interface GenuiSurfaceStateReport {
  /** Stable identity of the rendered surface, e.g. `msg-1/genui@128`. */
  readonly surfaceKey: string;
  /** Only slots modified through user interaction on this surface. */
  readonly state: Record<string, unknown>;
}

export interface GenuiStateTrackerOptions {
  /** Distinct surfaces included in one note. Extra surfaces are counted, not listed. */
  maxSurfaces?: number;
  /** Maximum keys serialized per surface. */
  maxKeysPerSurface?: number;
  /** Maximum string length per serialized value. */
  maxValueChars?: number;
  /** Hard ceiling for the whole note text. */
  maxPromptChars?: number;
}

export interface GenuiStateTracker {
  /** Records a surface's current dirty state snapshot. */
  record(report: GenuiSurfaceStateReport): void;
  /** Formats pending (unsent) dirty state changes for the next turn, or null. */
  formatNote(): string | null;
  /** Marks currently pending snapshots as delivered once the turn is accepted. */
  markSent(): void;
  /** Clears all tracked surface state. */
  clear(): void;
}

const DEFAULT_MAX_SURFACES = 4;
const DEFAULT_MAX_KEYS_PER_SURFACE = 16;
const DEFAULT_MAX_VALUE_CHARS = 120;
const DEFAULT_MAX_PROMPT_CHARS = 1200;

const NOTE_HEADER = 'Lody interactive UI state (user-adjusted, host-generated)';

const truncate = (value: string, maxChars: number): string => {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
};

function sanitizeValue(value: unknown, maxValueChars: number, depth = 0): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return truncate(value, maxValueChars);
  if (depth >= 2) return '…';
  if (Array.isArray(value)) {
    const items = value.slice(0, 8).map((item) => sanitizeValue(item, maxValueChars, depth + 1));
    if (value.length > 8) items.push(`…(+${value.length - 8})`);
    return items;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).slice(0, 8);
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      if (typeof v === 'function' || v === undefined) continue;
      out[k] = sanitizeValue(v, maxValueChars, depth + 1);
    }
    return out;
  }
  return undefined;
}

function serializeDirtyState(
  raw: Record<string, unknown>,
  maxKeys: number,
  maxValueChars: number
): string | null {
  const entries = Object.entries(raw).filter(
    ([, value]) => value !== undefined && typeof value !== 'function'
  );
  if (entries.length === 0) return null;
  const bounded: Record<string, unknown> = {};
  for (const [key, value] of entries.slice(0, maxKeys)) {
    const clean = sanitizeValue(value, maxValueChars);
    if (clean !== undefined) bounded[key] = clean;
  }
  if (Object.keys(bounded).length === 0) return null;
  try {
    return JSON.stringify(bounded);
  } catch {
    return null;
  }
}

export function createGenuiStateTracker(
  options: GenuiStateTrackerOptions = {}
): GenuiStateTracker {
  const maxSurfaces = options.maxSurfaces ?? DEFAULT_MAX_SURFACES;
  const maxKeys = options.maxKeysPerSurface ?? DEFAULT_MAX_KEYS_PER_SURFACE;
  const maxValueChars = options.maxValueChars ?? DEFAULT_MAX_VALUE_CHARS;
  const maxPromptChars = options.maxPromptChars ?? DEFAULT_MAX_PROMPT_CHARS;

  const latest = new Map<string, string>();
  const sent = new Map<string, string>();

  const pendingEntries = (): [string, string][] => {
    const out: [string, string][] = [];
    for (const [key, serialized] of latest) {
      if (sent.get(key) !== serialized) {
        out.push([key, serialized]);
      }
    }
    return out;
  };

  return {
    record(report) {
      const serialized = serializeDirtyState(report.state, maxKeys, maxValueChars);
      if (!serialized) return;
      // Keep most recently updated surfaces at the tail for recency ordering.
      latest.delete(report.surfaceKey);
      latest.set(report.surfaceKey, serialized);
      while (latest.size > 64) {
        const oldest = latest.keys().next().value;
        if (oldest === undefined) break;
        latest.delete(oldest);
        sent.delete(oldest);
      }
    },

    formatNote() {
      const pending = pendingEntries();
      if (pending.length === 0) return null;
      // Prefer the most recently interacted surfaces when capping.
      const selected = pending.slice(-maxSurfaces);
      const omitted = pending.length - selected.length;
      const lines = [`${NOTE_HEADER}:`];
      for (const [surfaceKey, serialized] of selected) {
        lines.push(`- \`${surfaceKey}\`: ${serialized}`);
      }
      if (omitted > 0) {
        lines.push(`(${omitted} more adjusted surface${omitted === 1 ? '' : 's'} omitted.)`);
      }
      return truncate(lines.join('\n'), maxPromptChars);
    },

    markSent() {
      for (const [key, serialized] of latest) {
        sent.set(key, serialized);
      }
    },

    clear() {
      latest.clear();
      sent.clear();
    },
  };
}

/** Appends the user-adjusted state note to the execution prompt; authored input blocks never see it. */
export const appendGenuiStateNote = (prompt: string, note: string | null): string => {
  if (!note) return prompt;
  const trimmed = prompt.trim();
  return trimmed ? `${trimmed}\n\n---\n${note}` : note;
};
