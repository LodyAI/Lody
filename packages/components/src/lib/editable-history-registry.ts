export type EditableHistorySnapshot = {
  readonly active: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
};

export interface EditableHistoryOwner {
  readonly element: HTMLElement;
  canUndo(): boolean;
  canRedo(): boolean;
  isComposing(): boolean;
  undo(): boolean;
  redo(): boolean;
}

const INACTIVE_SNAPSHOT: EditableHistorySnapshot = {
  active: false,
  canUndo: false,
  canRedo: false,
};

const owners = new Set<EditableHistoryOwner>();
const listeners = new Set<(snapshot: EditableHistorySnapshot) => void>();
let lastNotified: EditableHistorySnapshot = INACTIVE_SNAPSHOT;
let windowListenersAttached = false;

function isSameSnapshot(a: EditableHistorySnapshot, b: EditableHistorySnapshot): boolean {
  return a.active === b.active && a.canUndo === b.canUndo && a.canRedo === b.canRedo;
}

/**
 * Resolve the deepest registered custom editor containing `doc.activeElement`.
 * Returns null when focus sits in a native `<input>`, `<textarea>`, or outside
 * any registered editor.
 */
export function getFocusedEditableHistoryOwner(
  doc: Document | undefined = typeof document === 'undefined' ? undefined : document
): EditableHistoryOwner | null {
  const active = doc?.activeElement;
  if (!(active instanceof Node)) return null;
  let match: EditableHistoryOwner | null = null;
  for (const owner of owners) {
    if (!owner.element.isConnected || !owner.element.contains(active)) continue;
    if (!match || match.element.contains(owner.element)) {
      match = owner;
    }
  }
  return match;
}

export function getFocusedEditableHistorySnapshot(
  doc?: Document
): EditableHistorySnapshot {
  const owner = getFocusedEditableHistoryOwner(doc);
  if (!owner) return INACTIVE_SNAPSHOT;
  return {
    active: true,
    canUndo: owner.canUndo(),
    canRedo: owner.canRedo(),
  };
}

/**
 * Route an external Undo/Redo action (such as an Electron Edit menu or context
 * menu click) to the focused custom editor. Returns `true` when a custom editor
 * owns focus (and is not mid-IME composition), signaling the host NOT to run
 * Chromium's native `webContents.undo()`/`redo()` fallback.
 */
export function runFocusedEditableHistory(
  direction: 'undo' | 'redo',
  doc?: Document
): boolean {
  const owner = getFocusedEditableHistoryOwner(doc);
  if (!owner || owner.isComposing()) return false;
  if (direction === 'undo') {
    owner.undo();
  } else {
    owner.redo();
  }
  notifyEditableHistoryChange();
  return true;
}

export function notifyEditableHistoryChange(): void {
  const next = getFocusedEditableHistorySnapshot();
  if (isSameSnapshot(lastNotified, next)) return;
  lastNotified = next;
  for (const listener of listeners) {
    listener(next);
  }
}

function handleFocusTransition(): void {
  notifyEditableHistoryChange();
}

function syncWindowListeners(): void {
  if (typeof window === 'undefined') return;
  const shouldAttach = listeners.size > 0;
  if (shouldAttach && !windowListenersAttached) {
    window.addEventListener('focusin', handleFocusTransition, true);
    window.addEventListener('focusout', handleFocusTransition, true);
    windowListenersAttached = true;
  } else if (!shouldAttach && windowListenersAttached) {
    window.removeEventListener('focusin', handleFocusTransition, true);
    window.removeEventListener('focusout', handleFocusTransition, true);
    windowListenersAttached = false;
  }
}

export function registerEditableHistoryOwner(owner: EditableHistoryOwner): () => void {
  owners.add(owner);
  notifyEditableHistoryChange();
  return () => {
    owners.delete(owner);
    notifyEditableHistoryChange();
  };
}

export function subscribeEditableHistorySnapshot(
  listener: (snapshot: EditableHistorySnapshot) => void
): () => void {
  listeners.add(listener);
  syncWindowListeners();
  const current = getFocusedEditableHistorySnapshot();
  lastNotified = current;
  listener(current);
  return () => {
    listeners.delete(listener);
    syncWindowListeners();
  };
}
