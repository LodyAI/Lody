import { useCallback, useEffect, useState } from 'react';
import { useAtomValue, useStore } from 'jotai';
import { useTranslation } from 'react-i18next';
import {
  buildStatusViewLayout,
  getServerNow,
  type PinSection,
  type SessionId,
  type StatusViewLayoutInput,
} from '@lody/shared';
import { docMetaCacheReadyAtom, sessionMetaCacheAtom } from '@/atoms/doc-meta';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { pinSectionsHiddenAtom } from '@/atoms/sidebar-state';
import { pinSectionKey } from '@/components/pinned-rows-dnd';
import { useLatestRef } from '@/hooks/use-latest-ref';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useStatusViewWritable } from '@/hooks/use-status-view-writable';
import { pinnedDropBeforeId, statusViewSessionsFromMetas } from '@/lib/status-view-state';
import { acquireWorkspaceCatalog, peekWorkspaceCatalog } from '@/lib/workspace-catalog-room';
import { getCanonicalWorkspaceDataTransport } from '../providers/canonical-app-server-registry';
import { isLoroRepoDocDeleted, type SessionMeta } from '@lody/shared';

const EMPTY_PIN_SECTIONS: readonly PinSection[] = Object.freeze([]);

/**
 * Subscribe to the workspace's pin sections only when `enabled` and the runtime
 * supports Flock documents (avoiding catalog room retries on partial test mocks).
 */
export function useOptionalWorkspacePinSections(enabled: boolean): readonly PinSection[] {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const canSubscribe =
    enabled &&
    Boolean(
      runtime &&
      (getCanonicalWorkspaceDataTransport(runtime.workspaceId)?.watchWorkspaceCatalog ||
        typeof runtime.repo?.openFlockDoc === 'function')
    );
  const [state, setState] = useState<{
    runtime: WorkspaceRuntime | null;
    pinSections: readonly PinSection[];
  }>(() => ({
    runtime: canSubscribe ? runtime : null,
    pinSections: canSubscribe
      ? (peekWorkspaceCatalog(runtime)?.pinSections ?? EMPTY_PIN_SECTIONS)
      : EMPTY_PIN_SECTIONS,
  }));

  useEffect(() => {
    if (!canSubscribe || !runtime) {
      setState((prev) =>
        prev.runtime === null && prev.pinSections === EMPTY_PIN_SECTIONS
          ? prev
          : { runtime: null, pinSections: EMPTY_PIN_SECTIONS }
      );
      return undefined;
    }
    const lease = acquireWorkspaceCatalog(runtime, (snapshot) =>
      setState({ runtime, pinSections: snapshot.pinSections })
    );
    setState((prev) =>
      prev.runtime === runtime && prev.pinSections === lease.snapshot.pinSections
        ? prev
        : { runtime, pinSections: lease.snapshot.pinSections }
    );
    return lease.release;
  }, [canSubscribe, runtime]);

  if (!canSubscribe || !runtime) return EMPTY_PIN_SECTIONS;
  return state.runtime === runtime
    ? state.pinSections
    : (peekWorkspaceCatalog(runtime)?.pinSections ?? EMPTY_PIN_SECTIONS);
}

/**
 * Move conversations to pin sections (or create a new section and move into it)
 * outside the sidebar, e.g. from the conversation header or mobile action sheet.
 */
export function useWorkspacePinSectionActions(options?: {
  enabled?: boolean;
  workspaceRole?: string | null;
}) {
  const enabled = options?.enabled ?? true;
  const store = useStore();
  const { t } = useTranslation();
  const pinSections = useOptionalWorkspacePinSections(enabled);
  const pinSectionsRef = useLatestRef(pinSections);
  const statusViewWritable = useStatusViewWritable(options?.workspaceRole);
  const { runStatusViewCommand } = useSessionActions();

  const buildState = useCallback(async (): Promise<StatusViewLayoutInput> => {
    const nowMs = getServerNow();
    const cachedByRoom = store.get(sessionMetaCacheAtom);
    const mergedById = new Map<string, SessionMeta>();
    for (const meta of Object.values(cachedByRoom)) {
      if (meta?.id) mergedById.set(meta.id, meta);
    }
    const runtime = store.get(activeWorkspaceRuntimeAtom);
    if (
      !store.get(docMetaCacheReadyAtom) &&
      runtime?.repo &&
      typeof runtime.repo.listDoc === 'function'
    ) {
      const docs = await runtime.repo.listDoc();
      for (const entry of docs) {
        if (isLoroRepoDocDeleted(entry) || !entry.docId.startsWith('session-')) continue;
        const meta = entry.meta as SessionMeta | undefined;
        const id = meta?.id ?? entry.docId.slice('session-'.length);
        if (id && meta && !mergedById.has(id)) {
          mergedById.set(id, { ...meta, id: id as SessionId });
        }
      }
    }
    const metas = [...mergedById.values()].filter(
      (meta) => meta.isArchived !== true && !meta.parentSessionId
    );
    return {
      sessions: statusViewSessionsFromMetas(metas),
      sections: [...pinSectionsRef.current],
      sectionsLoaded: true,
      canManageSections: statusViewWritable,
      nowMs,
    };
  }, [pinSectionsRef, statusViewWritable, store]);

  const unhideSection = useCallback(
    (sectionId: string | null) => {
      const key = pinSectionKey(sectionId);
      const hidden = store.get(pinSectionsHiddenAtom);
      if (!hidden[key]) return;
      const { [key]: _removed, ...rest } = hidden;
      store.set(pinSectionsHiddenAtom, rest);
    },
    [store]
  );

  const moveToSection = useCallback(
    async (sessionId: SessionId, sectionId: string | null) => {
      unhideSection(sectionId);
      const state = await buildState();
      const layout = buildStatusViewLayout(state);
      const beforeId = pinnedDropBeforeId(layout, sectionId, sessionId, 0);
      const writes = await runStatusViewCommand(
        { type: 'move', sessionId, to: { area: 'pinned', sectionId }, beforeId },
        state
      );
      if (writes.length === 0) {
        throw new Error(t('sidebar.status.moveRefused'));
      }
    },
    [buildState, runStatusViewCommand, t, unhideSection]
  );

  const createSectionAndMove = useCallback(
    async (sessionId: SessionId, name: string) => {
      const state = await buildState();
      const writes = await runStatusViewCommand(
        { type: 'createSection', sectionId: crypto.randomUUID(), name },
        state
      );
      const created = writes.find((write) => write.type === 'putSection')?.section;
      if (!created) return;
      const nextState: StatusViewLayoutInput = {
        ...state,
        sections: [...state.sections.filter((section) => section.id !== created.id), created],
      };
      const moveWrites = await runStatusViewCommand(
        { type: 'move', sessionId, to: { area: 'pinned', sectionId: created.id }, beforeId: null },
        nextState
      );
      if (moveWrites.length === 0) {
        throw new Error(t('sidebar.status.moveRefused'));
      }
    },
    [buildState, runStatusViewCommand, t]
  );

  return {
    pinSections,
    canManageSections: statusViewWritable,
    moveToSection,
    createSectionAndMove,
  };
}
