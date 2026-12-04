import type { SessionHistory, SessionId } from '@lody/shared';
import { indexRowFromEntry } from './index-row';
import type {
  ConversationRange,
  ConversationView,
  ConversationViewChange,
  ConversationViewListener,
} from './types';

export type CreateForkPreviewConversationViewOptions = {
  sourceView: ConversationView;
  targetSessionId: SessionId;
  sourceSessionId: SessionId;
  sourceTurnId: string;
  sourceTitle: string;
  createdAt?: string;
};

const RESOLVED_RANGE: ConversationRange = {
  ready: Promise.resolve(),
  release: () => {},
};

export function createForkPreviewConversationView(
  options: CreateForkPreviewConversationViewOptions
): ConversationView | null {
  const { sourceView, targetSessionId, sourceSessionId, sourceTurnId, sourceTitle } = options;
  const initialEndIndex = sourceView.indexOf(sourceTurnId);
  if (initialEndIndex < 0) return null;

  const originTurnId = `session-fork-origin:${targetSessionId}`;
  const originTurn: SessionHistory = {
    id: originTurnId,
    timestamp: options.createdAt ?? new Date().toISOString(),
    role: 'system',
    fileDiff: [],
    finished: true,
    read: true,
    items: [
      {
        type: 'system_notice',
        name: 'session_fork_origin',
        meta: { sourceSessionId, sourceTurnId, sourceTitle },
      },
    ],
  };
  const originRow = indexRowFromEntry(originTurn);

  const listeners = new Set<ConversationViewListener>();
  let endIndex = initialEndIndex;
  let version = 0;
  let structureVersion = 0;
  let disposed = false;

  const sliceLength = () => endIndex + 1;
  const totalCount = () => endIndex + 2;

  const emit = (change: ConversationViewChange) => {
    version += 1;
    if (change.kind === 'structure') structureVersion += 1;
    for (const listener of listeners) listener(change);
  };

  const unsubscribe = sourceView.subscribe((change) => {
    if (disposed) return;
    if (change.kind === 'structure') {
      const nextEnd = sourceView.indexOf(sourceTurnId);
      if (nextEnd < 0) {
        const clamped =
          sourceView.turnCount === 0 ? -1 : Math.min(endIndex, sourceView.turnCount - 1);
        if (clamped !== endIndex) {
          endIndex = clamped;
          emit({ kind: 'structure', from: 0, to: totalCount() });
        }
        return;
      }
      const prevEnd = endIndex;
      endIndex = nextEnd;
      if (nextEnd === prevEnd && change.from > prevEnd) {
        return;
      }
      emit({
        kind: 'structure',
        from: Math.min(change.from, totalCount()),
        to: totalCount(),
      });
      return;
    }

    const withinSlice = (id: string) => {
      const idx = sourceView.indexOf(id);
      return idx >= 0 && idx <= endIndex;
    };
    const hadIds = change.ids.length > 0;
    const hadIndexIds = (change.indexIds?.length ?? 0) > 0;
    const filteredIds = change.ids.filter(withinSlice);
    const filteredIndexIds = change.indexIds?.filter(withinSlice);
    if (
      (hadIds || hadIndexIds) &&
      filteredIds.length === 0 &&
      (!filteredIndexIds || filteredIndexIds.length === 0)
    ) {
      return;
    }
    emit({
      kind: 'changed',
      ids: filteredIds,
      ...(filteredIndexIds && filteredIndexIds.length > 0 ? { indexIds: filteredIndexIds } : {}),
    });
  });

  const view: ConversationView = {
    sessionId: targetSessionId,
    get turnCount() {
      return totalCount();
    },
    get version() {
      return version;
    },
    get structureVersion() {
      return structureVersion;
    },
    get lastUpdateAt() {
      return null;
    },
    ready: sourceView.ready,
    get hasMoreOlder() {
      return sourceView.hasMoreOlder;
    },
    get directoryReady() {
      return sourceView.directoryReady;
    },
    get loadedFrom() {
      return sourceView.loadedFrom;
    },
    index(i) {
      if (i < 0 || i >= totalCount()) return undefined;
      if (i === sliceLength()) return originRow;
      return sourceView.index(i);
    },
    indexOf(turnId) {
      if (turnId === originTurnId) return sliceLength();
      const idx = sourceView.indexOf(turnId);
      return idx >= 0 && idx <= endIndex ? idx : -1;
    },
    async readAll() {
      const all = await sourceView.readAll();
      const idx = all.findIndex((entry) => entry.id === sourceTurnId);
      const prefix = idx >= 0 ? all.slice(0, idx + 1) : all.slice(0, sliceLength());
      return [...prefix, originTurn];
    },
    async readMetadata() {
      const all = await sourceView.readMetadata();
      const idx = all.findIndex((entry) => entry.id === sourceTurnId);
      const prefix = idx >= 0 ? all.slice(0, idx + 1) : all.slice(0, sliceLength());
      return [...prefix, originTurn];
    },
    turn(i) {
      if (i < 0 || i >= totalCount()) return undefined;
      if (i === sliceLength()) return originTurn;
      return sourceView.turn(i);
    },
    isHydrated(i) {
      if (i < 0 || i >= totalCount()) return false;
      if (i === sliceLength()) return true;
      return sourceView.isHydrated(i);
    },
    acquireRange(from, to) {
      const clampedFrom = Math.max(0, from);
      const clampedTo = Math.min(to, sliceLength());
      if (clampedFrom >= clampedTo) return RESOLVED_RANGE;
      return sourceView.acquireRange(clampedFrom, clampedTo);
    },
    readDetached: sourceView.readDetached
      ? async (positions, readOptions) => {
          const originPos = sliceLength();
          const sourcePositions = positions.filter((pos) => pos >= 0 && pos < originPos);
          const wantsOrigin = positions.includes(originPos);
          const result =
            sourcePositions.length > 0
              ? await sourceView.readDetached!(sourcePositions, readOptions)
              : { bodies: new Map<string, SessionHistory>(), stale: false };
          if (!wantsOrigin) return result;
          const merged = new Map(result.bodies);
          merged.set(originTurnId, originTurn);
          return { bodies: merged, stale: result.stale };
        }
      : undefined,
    loadOlder: sourceView.loadOlder ? () => sourceView.loadOlder!() : undefined,
    acquireDirectory: sourceView.acquireDirectory
      ? (throughTurnId) =>
          sourceView.acquireDirectory!(
            throughTurnId === originTurnId ? sourceTurnId : throughTurnId
          )
      : undefined,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      listeners.clear();
    },
  };

  return view;
}
