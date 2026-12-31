import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useAtomValue, useStore } from 'jotai';
import { usePlatform } from '@lody/platform/react';
import { selectAtom } from 'jotai/utils';
import { getSessionRoomId, type SessionId } from '@lody/shared';
import {
  ensureSessionMetaLoaded,
  sessionMetaAtomFamily,
  sessionMetaCacheSettledAtomFamily,
} from '@/atoms/doc-meta';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import {
  useVisibleLocalProjectKeySet,
  useVisibleMachineIdSet,
} from '@/hooks/use-visible-session-metas';
import { useSessionAccess } from '@/hooks/use-session-access';
import {
  isSessionMachineAvailable,
  isSessionReadShared,
  isContainedSession,
} from '@/lib/session-visibility';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { jsonValueEqual } from '@/lib/json-value-equal';
import { parseSessionTabSearch } from '@/lib/session-tab-url';
import { SessionHistoryReader } from './session-history-reader';
import {
  SessionAccessReadFailed,
  SessionAccessUnavailable,
  SessionAccessWait,
} from './session-access-states';

function useSessionTarget(sessionId: SessionId) {
  return useAtomValue(
    useMemo(
      () =>
        selectAtom(
          sessionMetaAtomFamily(getSessionRoomId(sessionId)),
          (meta) =>
            meta
              ? {
                  id: sessionId,
                  machineId: meta.machineId,
                  userId: meta.userId,
                  project: meta.project,
                  parentSessionId: meta.parentSessionId,
                  childSessionPlacement: meta.childSessionPlacement,
                }
              : null,
          jsonValueEqual
        ),
      [sessionId]
    )
  );
}

/** Read-only targets never mount composers, machine catalogs, controls or RPC viewers. */
export function SessionHistoryAccessBoundary({
  sessionId,
  urlTab,
  onMobileBack,
  onMobilePresented,
  children,
}: {
  sessionId: SessionId;
  urlTab?: string;
  onMobileBack?: () => void;
  onMobilePresented?: (sessionId: string) => void;
  children: ReactNode;
}) {
  const accountId = useWorkspaceLocalAccountId();
  const platform = usePlatform();
  const localOnly = !platform.capabilities.has('teamSharing');
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const store = useStore();
  const routed = useSessionTarget(sessionId);
  const parent = useSessionTarget((routed?.parentSessionId ?? sessionId) as SessionId);
  const root = isContainedSession(routed, parent) ? parent : routed;
  const rootId = root?.id ?? sessionId;
  // Draft/empty tabs belong to the editable root; they have no persisted Meta.
  const tab = parseSessionTabSearch(urlTab);
  const selectedId = (tab.kind === 'session' ? tab.sessionId : sessionId) as SessionId;
  const selected = useSessionTarget(selectedId);
  const selectedSettled = useAtomValue(sessionMetaCacheSettledAtomFamily(selectedId));

  // Hydrate opened/routed session metadata on demand in lean canonical mode
  // where `buildDocMetaCache` skips bulk `session-*` scanning.
  useEffect(() => {
    if (!runtime) return;
    const ac = new AbortController();
    const ids = new Set<SessionId>([sessionId, selectedId]);
    if (routed?.parentSessionId) ids.add(routed.parentSessionId as SessionId);
    for (const id of ids) {
      void ensureSessionMetaLoaded(store, runtime, id, ac.signal).catch(() => undefined);
    }
    return () => ac.abort();
  }, [runtime, store, sessionId, selectedId, routed?.parentSessionId]);
  const access = useSessionAccess();
  const {
    visibleMachineIds,
    ownedMachineIds,
    openLocalProjectMachineIds,
    isLoading: machinesLoading,
  } = useVisibleMachineIdSet();
  const { visibleLocalProjectKeys, isLoading: projectsLoading } = useVisibleLocalProjectKeySet();
  const validTab = selectedId === rootId || isContainedSession(selected, root);
  const reserved = [sessionId, rootId, selectedId].some((id) => id.startsWith('ps1_'));
  const privateHost = platform.e2eeWorkspaces?.runtime;
  const [role, setRole] = useState<{ key: object; value: 'owner' | 'reader' | 'unavailable' }>();
  const rootEditable =
    !!root &&
    (ownedMachineIds.has(root.machineId) ||
      isSessionMachineAvailable(
        root,
        visibleMachineIds,
        visibleLocalProjectKeys,
        openLocalProjectMachineIds
      ));
  const missingSelectedTab = selectedId !== rootId && !selected && selectedSettled;
  const editable =
    rootEditable &&
    (selectedId === rootId ||
      missingSelectedTab ||
      (validTab &&
        !!selected &&
        (ownedMachineIds.has(selected.machineId) ||
          isSessionMachineAvailable(
            selected,
            visibleMachineIds,
            visibleLocalProjectKeys,
            openLocalProjectMachineIds
          ))));
  const [checked, setChecked] = useState<object | null>(null);
  // A check whose read failed: "not shared" would then be a guess, so the reader is told
  // the check failed and may retry, which starts a new check.
  const [failed, setFailed] = useState<object | null>(null);
  const [attempt, setAttempt] = useState(0);
  // Opening a deep link always authenticates this machine's latest policy as a fallback
  // for missed version notifications. The old policy cannot admit the first read.
  const checkKey = useMemo(
    () => ({}),
    [
      runtime,
      root?.machineId,
      sessionId,
      rootId,
      selectedId,
      access.store,
      attempt,
      privateHost,
      accountId,
    ]
  );
  // A deep link can keep a private stream open without mounting the sidebar.
  // Refresh in the background, independently of role checks and writes.
  useEffect(() => {
    if (
      !reserved ||
      runtime?.contentMode !== 'e2ee' ||
      !accountId ||
      !privateHost?.privateDirectory
    )
      return;
    const refresh = () => void privateHost.privateDirectory!(runtime.workspaceId).catch(() => {});
    refresh();
    const timer = setInterval(refresh, 60_000);
    return () => clearInterval(timer);
  }, [reserved, runtime, accountId, privateHost]);

  useEffect(() => {
    let retired = false;
    if (reserved) {
      if (
        !privateHost?.privateRole ||
        !accountId ||
        runtime?.contentMode !== 'e2ee' ||
        rootId !== sessionId ||
        selectedId !== sessionId
      ) {
        setRole({ key: checkKey, value: 'unavailable' });
        return;
      }
      void privateHost.privateRole(runtime.workspaceId, sessionId).then(
        (value) => {
          if (!retired) setRole({ key: checkKey, value });
        },
        () => {
          if (!retired) setRole({ key: checkKey, value: 'unavailable' });
        }
      );
      return () => {
        retired = true;
      };
    }
    if (localOnly || editable) {
      return;
    }
    if (!root?.machineId || !access.store) {
      setChecked(checkKey);
      return;
    }
    void access.store.read(root.machineId).then(
      () => {
        if (!retired) setChecked(checkKey);
      },
      (error: unknown) => {
        if (retired) return;
        // A newer read of the same machine took over; it publishes its own result.
        if (!(error instanceof Error && error.message === 'session_access_superseded'))
          setFailed(checkKey);
        setChecked(checkKey);
      }
    );
    return () => {
      retired = true;
    };
  }, [
    root?.machineId,
    access.store,
    editable,
    localOnly,
    checkKey,
    reserved,
    runtime,
    privateHost,
    rootId,
    selectedId,
    sessionId,
    accountId,
  ]);
  if (reserved) {
    if (role?.key !== checkKey) return <SessionAccessWait />;
    if (role.value === 'unavailable')
      return <SessionAccessReadFailed onRetry={() => setAttempt((n) => n + 1)} />;
    if (role.value === 'reader' || (!editable && !localOnly && root))
      return (
        <SessionHistoryReader
          key={sessionId}
          rootSessionId={sessionId}
          sessionId={sessionId}
          onMobileBack={onMobileBack}
          onMobilePresented={onMobilePresented}
        />
      );
    return children;
  }
  if (editable || localOnly) return children;
  // Without a machine policy to read, the effect only records the check; waiting for
  // it would paint one loading frame.
  const policyRead = !!root?.machineId && !!access.store;
  if (
    machinesLoading ||
    projectsLoading ||
    access.loading ||
    (!!root && !root.machineId) ||
    (policyRead && checked !== checkKey) ||
    (selectedId !== rootId && !selected && !selectedSettled)
  )
    return <SessionAccessWait />;
  // The detail subtree handles absent metadata, workspace transitions and local-only sessions.
  if (!root) return children;
  const readable =
    (isSessionReadShared(root, access.views, undefined, accountId) ||
      (!!accountId && root.userId === accountId)) &&
    (selectedId === rootId ||
      missingSelectedTab ||
      (validTab && !!selected && selected.machineId === root.machineId));
  if (!readable)
    return failed === checkKey ? (
      <SessionAccessReadFailed onRetry={() => setAttempt((n) => n + 1)} />
    ) : (
      <SessionAccessUnavailable />
    );
  const readerSessionId = validTab ? selectedId : rootId;
  return (
    <SessionHistoryReader
      key={`${runtime?.workspaceId}:${runtime?.accountId}:${rootId}`}
      rootSessionId={rootId}
      sessionId={readerSessionId}
      onMobileBack={onMobileBack}
      onMobilePresented={onMobilePresented}
    />
  );
}
