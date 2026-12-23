import type { SessionId, WorkspaceId } from '@lody/shared';
import { LRUCache } from '@/lib/lru-cache';

const MAX_SCROLL_ENTRIES = 64;
const MAX_UNSAVED_DRAFT_ENTRIES = 32;

type ScrollEntry = {
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly filePath: string;
  readonly scrollTop: number;
};

export type UnsavedFileDraftEntry = {
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly filePath: string;
  readonly baseText: string;
  readonly text: string;
};

const scrollTopByKey = new LRUCache<string, ScrollEntry>(MAX_SCROLL_ENTRIES);
const unsavedDraftByKey = new LRUCache<string, UnsavedFileDraftEntry>(MAX_UNSAVED_DRAFT_ENTRIES);

/**
 * Monotonic invalidation epoch bumped on every destructive clear.
 * Unmount cleanups compare against their captured mount epoch so a passive
 * React unmount after explicit discard, workspace exit, or session revocation
 * can never resurrect a cleared draft or scroll position.
 */
let invalidationEpoch = 0;

function keyOf(sessionId: SessionId, normalizedPath: string): string {
  return `${sessionId}::${normalizedPath}`;
}

export function getFileViewerViewStateEpoch(): number {
  return invalidationEpoch;
}

export function saveFileViewerScrollTop(
  workspaceId: WorkspaceId,
  sessionId: SessionId,
  normalizedPath: string,
  scrollTop: number,
  expectedEpoch?: number
): void {
  if (!Number.isFinite(scrollTop) || scrollTop < 0) return;
  if (expectedEpoch !== undefined && expectedEpoch !== invalidationEpoch) return;
  scrollTopByKey.set(keyOf(sessionId, normalizedPath), {
    workspaceId,
    sessionId,
    filePath: normalizedPath,
    scrollTop,
  });
}

export function readFileViewerScrollTop(
  workspaceId: WorkspaceId,
  sessionId: SessionId,
  normalizedPath: string
): number | undefined {
  const entry = scrollTopByKey.get(keyOf(sessionId, normalizedPath));
  if (!entry || entry.workspaceId !== workspaceId) return undefined;
  return entry.scrollTop;
}

export function clearFileViewerScrollTop(sessionId: SessionId, normalizedPath: string): void {
  invalidationEpoch += 1;
  scrollTopByKey.delete(keyOf(sessionId, normalizedPath));
}

export function saveFileViewerUnsavedDraft(
  entry: UnsavedFileDraftEntry,
  expectedEpoch?: number
): void {
  if (expectedEpoch !== undefined && expectedEpoch !== invalidationEpoch) return;
  unsavedDraftByKey.set(keyOf(entry.sessionId, entry.filePath), entry);
}

export function peekFileViewerUnsavedDraft(
  workspaceId: WorkspaceId,
  sessionId: SessionId,
  normalizedPath: string,
  currentBaseText?: string
): string | null {
  const entry = unsavedDraftByKey.get(keyOf(sessionId, normalizedPath));
  if (!entry || entry.workspaceId !== workspaceId) return null;
  if (currentBaseText !== undefined && entry.baseText !== currentBaseText) return null;
  return entry.text;
}

export function clearFileViewerUnsavedDraft(sessionId: SessionId, normalizedPath: string): void {
  invalidationEpoch += 1;
  unsavedDraftByKey.delete(keyOf(sessionId, normalizedPath));
}

export function clearFileViewerViewStateForSession(sessionId: SessionId): void {
  invalidationEpoch += 1;
  for (const key of [...scrollTopByKey.keys()]) {
    if (scrollTopByKey.get(key)?.sessionId === sessionId) scrollTopByKey.delete(key);
  }
  for (const key of [...unsavedDraftByKey.keys()]) {
    if (unsavedDraftByKey.get(key)?.sessionId === sessionId) unsavedDraftByKey.delete(key);
  }
}

export function clearFileViewerViewStateOutsideWorkspace(workspaceId: WorkspaceId | null): void {
  invalidationEpoch += 1;
  for (const key of [...scrollTopByKey.keys()]) {
    if (workspaceId === null || scrollTopByKey.get(key)?.workspaceId !== workspaceId) {
      scrollTopByKey.delete(key);
    }
  }
  for (const key of [...unsavedDraftByKey.keys()]) {
    if (workspaceId === null || unsavedDraftByKey.get(key)?.workspaceId !== workspaceId) {
      unsavedDraftByKey.delete(key);
    }
  }
}

export function __resetFileViewerViewStateCacheForTests(): void {
  invalidationEpoch = 0;
  scrollTopByKey.clear();
  unsavedDraftByKey.clear();
}
