import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useAtomValue } from 'jotai';
import { usePlatform } from '@lody/platform/react';
import { selectAtom } from 'jotai/utils';
import { getSessionRoomId, type SessionId } from '@lody/shared';
import { sessionMetaAtomFamily, sessionMetaCacheSettledAtomFamily } from '@/atoms/doc-meta';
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
  const localOnly = !usePlatform().capabilities.has('teamSharing');
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const routed = useSessionTarget(sessionId);
  const parent = useSessionTarget((routed?.parentSessionId ?? sessionId) as SessionId);
  const root = isContainedSession(routed, parent) ? parent : routed;
  const rootId = root?.id ?? sessionId;
  // Draft/empty tabs belong to the editable root; they have no persisted Meta.
  const tab = parseSessionTabSearch(urlTab);
  const selectedId = (tab.kind === 'session' ? tab.sessionId : sessionId) as SessionId;
  const selected = useSessionTarget(selectedId);
  const selectedSettled = useAtomValue(sessionMetaCacheSettledAtomFamily(selectedId));
  const access = useSessionAccess();
  const {
    visibleMachineIds,
    ownedMachineIds,
    openLocalProjectMachineIds,
    isLoading: machinesLoading,
  } = useVisibleMachineIdSet();
  const { visibleLocalProjectKeys, isLoading: projectsLoading } = useVisibleLocalProjectKeySet();
  const validTab = selectedId === rootId || isContainedSession(selected, root);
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
    [runtime, root?.machineId, selectedId, access.store, attempt]
  );
  useEffect(() => {
    let retired = false;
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
  }, [root?.machineId, access.store, editable, localOnly, checkKey]);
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
