/**
 * Pure main-process tracking for custom JS editors (e.g., Lexical composer)
 * whose undo/redo stack lives outside Chromium's native `UndoStack`.
 *
 * Kept free of `electron` runtime imports so it stays testable under `node --test`.
 */

export type EditableHistorySnapshot = {
  readonly active: boolean
  readonly canUndo: boolean
  readonly canRedo: boolean
}

export type EditableHistoryTargetLike = {
  once(event: 'destroyed', listener: () => void): unknown
  on(event: 'render-process-gone', listener: () => void): unknown
  on(
    event: 'did-start-navigation',
    listener: (_event: unknown, _url: string, isInPlace: boolean, isMainFrame: boolean) => void
  ): unknown
}

export function parseEditableHistorySnapshot(payload: unknown): EditableHistorySnapshot | null {
  if (!payload || typeof payload !== 'object') return null
  const candidate = payload as Partial<EditableHistorySnapshot>
  if (
    typeof candidate.active !== 'boolean' ||
    typeof candidate.canUndo !== 'boolean' ||
    typeof candidate.canRedo !== 'boolean'
  ) {
    return null
  }
  return {
    active: candidate.active,
    canUndo: candidate.canUndo,
    canRedo: candidate.canRedo
  }
}

export function createEditableHistoryStore<
  T extends EditableHistoryTargetLike = EditableHistoryTargetLike
>() {
  const snapshots = new WeakMap<T, EditableHistorySnapshot>()
  const observed = new WeakSet<T>()

  const clear = (target: T): void => {
    snapshots.delete(target)
  }

  return {
    set(target: T, snapshot: EditableHistorySnapshot): void {
      if (!snapshot.active) {
        snapshots.delete(target)
        return
      }
      snapshots.set(target, snapshot)
      if (!observed.has(target)) {
        observed.add(target)
        target.once('destroyed', () => clear(target))
        target.on('render-process-gone', () => clear(target))
        target.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
          if (isMainFrame && !isInPlace) clear(target)
        })
      }
    },

    get(target: T | null | undefined): EditableHistorySnapshot | undefined {
      return target ? snapshots.get(target) : undefined
    },

    clear
  }
}

export const editableHistoryStore = createEditableHistoryStore()
