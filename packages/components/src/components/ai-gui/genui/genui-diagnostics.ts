/**
 * Bounded, deduplicated render feedback for ` ```genui ` fences.
 *
 * A settled surface that reports diagnostics is queued once per
 * (surface key, fence body, diagnostics signature). The queue formats a short
 * host note for the next user turn's execution prompt so the model that wrote
 * the fence can repair it. Streaming frames never report: the fence is only
 * failed once it is committed.
 */
import type { GenuiDiagnostic } from '@lody/genui';

export interface GenuiSurfaceReport {
  /** Stable identity of the rendered fence, e.g. `genui@<offset>`. */
  readonly surfaceKey: string;
  /** The fence body the model wrote. */
  readonly code: string;
  readonly diagnostics: readonly GenuiDiagnostic[];
}

export interface GenuiDiagnosticFingerprintStore {
  has(fingerprint: string): boolean;
  add(fingerprint: string): void;
}

export interface GenuiDiagnosticsQueueOptions {
  fingerprintStore?: GenuiDiagnosticFingerprintStore;
  /** Distinct failed surfaces surfaced in one note. Extra failures are counted, not listed. */
  maxSurfaces?: number;
  /** Diagnostics listed per surface. */
  maxDiagnosticsPerSurface?: number;
  maxMessageChars?: number;
  maxExcerptChars?: number;
  /** Hard ceiling for the whole note text. */
  maxPromptChars?: number;
  /** Fingerprints remembered by the default in-memory store. */
  maxFingerprints?: number;
}

export interface GenuiDiagnosticsQueue {
  /** Records a settled failure. Returns true only for a newly observed failure. */
  record(report: GenuiSurfaceReport): boolean;
  readonly pendingSurfaces: number;
  /** The host note for the next turn, or null when nothing failed. */
  formatNote(): string | null;
  /** Drops the pending failures; called once the turn carrying them is accepted. */
  clear(): void;
}

const DEFAULT_MAX_SURFACES = 4;
const DEFAULT_MAX_DIAGNOSTICS_PER_SURFACE = 3;
const DEFAULT_MAX_MESSAGE_CHARS = 200;
const DEFAULT_MAX_EXCERPT_CHARS = 280;
const DEFAULT_MAX_PROMPT_CHARS = 1600;
const DEFAULT_MAX_FINGERPRINTS = 64;

const NOTE_HEADER = 'Lody render feedback (host-generated, not from the user)';

interface QueuedSurface {
  readonly surfaceKey: string;
  readonly excerpt: string;
  readonly diagnostics: readonly GenuiDiagnostic[];
}

/** FNV-1a over UTF-16 code units: cheap, stable, only used as a dedupe token. */
const hashText = (value: string): string => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${(hash >>> 0).toString(16)}:${value.length}`;
};

const truncate = (value: string, maxChars: number): string => {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
};

const excerptOf = (code: string, maxChars: number): string =>
  truncate(
    code
      .split('\n')
      .map((line) => line.trimEnd())
      .filter((line) => line.trim().length > 0)
      .join('\n')
      .trim(),
    maxChars
  );

const signatureOf = (diagnostics: readonly GenuiDiagnostic[]): string =>
  diagnostics.map((diagnostic) => `${diagnostic.phase}:${diagnostic.message}`).join('\n');

function createMemoryFingerprintStore(maxFingerprints: number): GenuiDiagnosticFingerprintStore {
  const order: string[] = [];
  const seen = new Set<string>();
  return {
    has: (fingerprint) => seen.has(fingerprint),
    add: (fingerprint) => {
      if (seen.has(fingerprint)) return;
      seen.add(fingerprint);
      order.push(fingerprint);
      while (order.length > maxFingerprints) {
        const oldest = order.shift();
        if (oldest !== undefined) seen.delete(oldest);
      }
    },
  };
}

export function createGenuiDiagnosticsQueue(
  options: GenuiDiagnosticsQueueOptions = {}
): GenuiDiagnosticsQueue {
  const maxSurfaces = options.maxSurfaces ?? DEFAULT_MAX_SURFACES;
  const maxDiagnostics = options.maxDiagnosticsPerSurface ?? DEFAULT_MAX_DIAGNOSTICS_PER_SURFACE;
  const maxMessageChars = options.maxMessageChars ?? DEFAULT_MAX_MESSAGE_CHARS;
  const maxExcerptChars = options.maxExcerptChars ?? DEFAULT_MAX_EXCERPT_CHARS;
  const maxPromptChars = options.maxPromptChars ?? DEFAULT_MAX_PROMPT_CHARS;
  const fingerprints =
    options.fingerprintStore ??
    createMemoryFingerprintStore(options.maxFingerprints ?? DEFAULT_MAX_FINGERPRINTS);

  let queued: QueuedSurface[] = [];
  let omitted = 0;

  return {
    record(report) {
      const diagnostics: GenuiDiagnostic[] = [];
      const messages = new Set<string>();
      for (const diagnostic of report.diagnostics) {
        const message = diagnostic.message.trim();
        if (!message) continue;
        const key = `${diagnostic.phase}:${message}`;
        if (messages.has(key)) continue;
        messages.add(key);
        diagnostics.push({ phase: diagnostic.phase, message: truncate(message, maxMessageChars) });
        if (diagnostics.length >= maxDiagnostics) break;
      }
      if (diagnostics.length === 0) return false;
      const fingerprint = `${report.surfaceKey}\u0000${hashText(report.code)}\u0000${hashText(signatureOf(diagnostics))}`;
      if (fingerprints.has(fingerprint)) return false;
      fingerprints.add(fingerprint);
      if (queued.length >= maxSurfaces) {
        omitted += 1;
        return true;
      }
      queued = [
        ...queued,
        {
          surfaceKey: report.surfaceKey,
          excerpt: excerptOf(report.code, maxExcerptChars),
          diagnostics,
        },
      ];
      return true;
    },

    get pendingSurfaces() {
      return queued.length;
    },

    formatNote() {
      if (queued.length === 0 && omitted === 0) return null;
      const count = queued.length + omitted;
      const lines: string[] = [
        `${NOTE_HEADER}: ${count === 1 ? 'a `genui` fence in your previous reply failed to render' : `${count} \`genui\` fences in your previous reply failed to render`}.`,
      ];
      queued.forEach((surface, index) => {
        lines.push('');
        if (queued.length > 1) lines.push(`(${index + 1}) \`${surface.surfaceKey}\``);
        else lines.push(`Fence \`${surface.surfaceKey}\``);
        if (surface.excerpt) {
          lines.push('Source:');
          lines.push(...surface.excerpt.split('\n').map((line) => `  ${line}`));
        }
        for (const diagnostic of surface.diagnostics) {
          lines.push(`- ${diagnostic.phase}: ${diagnostic.message}`);
        }
      });
      if (omitted > 0) {
        lines.push('');
        lines.push(`(${omitted} more failed fence${omitted === 1 ? '' : 's'} omitted.)`);
      }
      return truncate(lines.join('\n'), maxPromptChars);
    },

    clear() {
      queued = [];
      omitted = 0;
    },
  };
}

/** Appends the host note to the execution prompt; authored input blocks never see it. */
export const appendGenuiDiagnosticsNote = (prompt: string, note: string | null): string => {
  if (!note) return prompt;
  const trimmed = prompt.trim();
  return trimmed ? `${trimmed}\n\n---\n${note}` : note;
};

export interface GenuiFingerprintStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Fingerprints persisted per session so a reloaded history does not keep
 * re-reporting fences the model already answered. Storage failures (private
 * mode, full quota) fall back to the in-memory set.
 */
export function createStoredGenuiFingerprintStore(
  storageKey: string,
  options: { storage?: GenuiFingerprintStorage | null; maxFingerprints?: number } = {}
): GenuiDiagnosticFingerprintStore {
  const maxFingerprints = options.maxFingerprints ?? DEFAULT_MAX_FINGERPRINTS;
  const storage = options.storage ?? (typeof localStorage === 'undefined' ? null : localStorage);
  const memory = createMemoryFingerprintStore(Number.POSITIVE_INFINITY);
  const order: string[] = [];
  try {
    const raw = storage?.getItem(storageKey);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        if (typeof entry === 'string' && entry.length > 0 && order.length < maxFingerprints) {
          order.push(entry);
          memory.add(entry);
        }
      }
    }
  } catch {
    // Unreadable storage behaves like an empty set.
  }
  const persist = () => {
    try {
      storage?.setItem(storageKey, JSON.stringify(order));
    } catch {
      // Persistence is best-effort dedupe; memory still covers this page.
    }
  };
  return {
    has: (fingerprint) => memory.has(fingerprint),
    add: (fingerprint) => {
      memory.add(fingerprint);
      order.push(fingerprint);
      while (order.length > maxFingerprints) order.shift();
      persist();
    },
  };
}
