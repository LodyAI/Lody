import type {
  AnnotationDocumentState,
  AnnotationMark,
  AnnotationPin,
  AnnotationSnapshot,
  AnnotationTool,
  EraserSizeLevel,
} from './types';
import { createEmptyDocumentState, DEFAULT_ANNOTATION_COLOR } from './types';
import { renumberPins } from './geometry';

const STORAGE_PREFIX = 'lody:unified-annotation:v1:';
const TOOL_PREF_KEY = `${STORAGE_PREFIX}last-tool`;
const COLOR_PREF_KEY = `${STORAGE_PREFIX}last-color`;
const ERASER_PREF_KEY = `${STORAGE_PREFIX}eraser-size`;
const MAX_HISTORY = 80;

const memoryStore = new Map<string, AnnotationDocumentState>();
const listeners = new Map<string, Set<() => void>>();

function getSessionStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

function getLocalStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function notify(surfaceKey: string) {
  const subs = listeners.get(surfaceKey);
  if (!subs) return;
  for (const fn of subs) fn();
}

function persistState(surfaceKey: string, state: AnnotationDocumentState) {
  const storage = getSessionStorage();
  if (!storage) return;
  const key = `${STORAGE_PREFIX}draft:${surfaceKey}`;
  try {
    if (state.marks.length === 0 && state.pins.length === 0) {
      storage.removeItem(key);
      return;
    }
    storage.setItem(
      key,
      JSON.stringify({
        marks: state.marks,
        pins: state.pins,
        revision: state.revision,
        lastExportedRevision: state.lastExportedRevision,
      })
    );
  } catch {
    // Quota or private browsing: keep in-memory draft intact.
  }
}

function hydrateState(surfaceKey: string): AnnotationDocumentState {
  const existing = memoryStore.get(surfaceKey);
  if (existing) return existing;

  const storage = getSessionStorage();
  if (storage) {
    try {
      const raw = storage.getItem(`${STORAGE_PREFIX}draft:${surfaceKey}`);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<AnnotationDocumentState>;
        if (Array.isArray(parsed.marks) && Array.isArray(parsed.pins)) {
          const hydrated: AnnotationDocumentState = {
            marks: parsed.marks as AnnotationMark[],
            pins: renumberPins(parsed.pins as AnnotationPin[]),
            revision: typeof parsed.revision === 'number' ? parsed.revision : 1,
            lastExportedRevision:
              typeof parsed.lastExportedRevision === 'number' ? parsed.lastExportedRevision : 0,
            past: [],
            future: [],
          };
          memoryStore.set(surfaceKey, hydrated);
          return hydrated;
        }
      }
    } catch {
      // Ignore corrupt sessionStorage entries.
    }
  }

  const empty = createEmptyDocumentState();
  memoryStore.set(surfaceKey, empty);
  return empty;
}

export function getAnnotationDraft(surfaceKey: string): AnnotationDocumentState {
  return hydrateState(surfaceKey);
}

export function subscribeAnnotationDraft(surfaceKey: string, listener: () => void): () => void {
  let set = listeners.get(surfaceKey);
  if (!set) {
    set = new Set();
    listeners.set(surfaceKey, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(surfaceKey);
  };
}

export function commitAnnotationMutation(
  surfaceKey: string,
  updater: (current: AnnotationSnapshot) => AnnotationSnapshot
): AnnotationDocumentState {
  const current = hydrateState(surfaceKey);
  const nextSnapshot = updater({ marks: current.marks, pins: current.pins });
  if (nextSnapshot.marks === current.marks && nextSnapshot.pins === current.pins) {
    return current;
  }
  const nextPast = [
    ...current.past.slice(-(MAX_HISTORY - 1)),
    { marks: current.marks, pins: current.pins },
  ];
  const nextState: AnnotationDocumentState = {
    marks: nextSnapshot.marks,
    pins: renumberPins(nextSnapshot.pins),
    revision: current.revision + 1,
    lastExportedRevision: current.lastExportedRevision,
    past: nextPast,
    future: [],
  };
  memoryStore.set(surfaceKey, nextState);
  persistState(surfaceKey, nextState);
  notify(surfaceKey);
  return nextState;
}

/**
 * Updates live marks without pushing onto the undo stack (used during continuous
 * drag/resize/erase gestures after an initial snapshot push, or when syncing).
 */
export function replaceAnnotationLiveSnapshot(
  surfaceKey: string,
  snapshot: AnnotationSnapshot,
  bumpRevision = true
): AnnotationDocumentState {
  const current = hydrateState(surfaceKey);
  const nextState: AnnotationDocumentState = {
    ...current,
    marks: snapshot.marks,
    pins: renumberPins(snapshot.pins),
    revision: bumpRevision ? current.revision + 1 : current.revision,
  };
  memoryStore.set(surfaceKey, nextState);
  persistState(surfaceKey, nextState);
  notify(surfaceKey);
  return nextState;
}

export function undoAnnotationDraft(surfaceKey: string): AnnotationDocumentState {
  const current = hydrateState(surfaceKey);
  if (current.past.length === 0) return current;
  const previous = current.past[current.past.length - 1]!;
  const nextState: AnnotationDocumentState = {
    marks: previous.marks,
    pins: renumberPins(previous.pins),
    revision: current.revision + 1,
    lastExportedRevision: current.lastExportedRevision,
    past: current.past.slice(0, -1),
    future: [
      { marks: current.marks, pins: current.pins },
      ...current.future.slice(0, MAX_HISTORY - 1),
    ],
  };
  memoryStore.set(surfaceKey, nextState);
  persistState(surfaceKey, nextState);
  notify(surfaceKey);
  return nextState;
}

export function redoAnnotationDraft(surfaceKey: string): AnnotationDocumentState {
  const current = hydrateState(surfaceKey);
  if (current.future.length === 0) return current;
  const next = current.future[0]!;
  const nextState: AnnotationDocumentState = {
    marks: next.marks,
    pins: renumberPins(next.pins),
    revision: current.revision + 1,
    lastExportedRevision: current.lastExportedRevision,
    past: [...current.past.slice(-(MAX_HISTORY - 1)), { marks: current.marks, pins: current.pins }],
    future: current.future.slice(1),
  };
  memoryStore.set(surfaceKey, nextState);
  persistState(surfaceKey, nextState);
  notify(surfaceKey);
  return nextState;
}

export function clearAnnotationDraft(surfaceKey: string): AnnotationDocumentState {
  const current = hydrateState(surfaceKey);
  if (current.marks.length === 0 && current.pins.length === 0) return current;
  return commitAnnotationMutation(surfaceKey, () => ({ marks: [], pins: [] }));
}

export function markAnnotationDraftExported(surfaceKey: string): AnnotationDocumentState {
  const current = hydrateState(surfaceKey);
  const nextState: AnnotationDocumentState = {
    ...current,
    lastExportedRevision: current.revision,
  };
  memoryStore.set(surfaceKey, nextState);
  persistState(surfaceKey, nextState);
  notify(surfaceKey);
  return nextState;
}

export function resetAnnotationDraftHard(surfaceKey: string): void {
  const empty = createEmptyDocumentState();
  memoryStore.set(surfaceKey, empty);
  persistState(surfaceKey, empty);
  notify(surfaceKey);
}

export function hasUnsentAnnotationChanges(state: AnnotationDocumentState): boolean {
  const hasContent = state.marks.length > 0 || state.pins.length > 0;
  return hasContent && state.revision !== state.lastExportedRevision;
}

const VALID_TOOLS = new Set<AnnotationTool>([
  'comment',
  'select',
  'pen',
  'highlight',
  'arrow',
  'line',
  'rectangle',
  'ellipse',
  'text',
  'cover',
  'eraser',
]);

export function readPreferredAnnotationTool(): AnnotationTool {
  const raw = getLocalStorage()?.getItem(TOOL_PREF_KEY);
  if (raw && VALID_TOOLS.has(raw as AnnotationTool)) {
    return raw as AnnotationTool;
  }
  return 'comment';
}

export function savePreferredAnnotationTool(tool: AnnotationTool): void {
  try {
    getLocalStorage()?.setItem(TOOL_PREF_KEY, tool);
  } catch {}
}

export function readPreferredAnnotationColor(): string {
  const raw = getLocalStorage()?.getItem(COLOR_PREF_KEY);
  return raw && /^#[0-9a-fA-F]{3,8}$/.test(raw) ? raw : DEFAULT_ANNOTATION_COLOR;
}

export function savePreferredAnnotationColor(color: string): void {
  try {
    getLocalStorage()?.setItem(COLOR_PREF_KEY, color);
  } catch {}
}

export function readPreferredEraserSize(): EraserSizeLevel {
  const raw = Number(getLocalStorage()?.getItem(ERASER_PREF_KEY));
  if (raw === 1 || raw === 2 || raw === 3 || raw === 4 || raw === 5) return raw;
  return 2;
}

export function savePreferredEraserSize(size: EraserSizeLevel): void {
  try {
    getLocalStorage()?.setItem(ERASER_PREF_KEY, String(size));
  } catch {}
}
