import { usePlatform } from '@lody/platform/react';
import { useMemo, useRef, useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import type { MachineId, SessionMeta, WorkspaceId } from '@lody/shared';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { allActiveSessionsAtom, archivedSessionListAtom, sessionListAtom } from '@/atoms/doc-meta';
import {
  filterSessionsByVisibility,
  isSessionEditableToUser,
  isImportedIntoWorkspace,
  isSessionReadShared,
  type SessionListEntry,
} from '@/lib/session-visibility';
import { useVisibleLocalProjects } from './use-visible-local-projects';
import { useVisibleMachineMetas } from './use-visible-machine-metas';
import { useResolvedWorkspaceScope } from './use-resolved-workspace-scope';
import { useSessionAccess } from './use-session-access';
import type { SessionAccessView } from '@lody/platform';
import { useWorkspaceHistoryAccess } from './use-workspace-history-access';
import { useLegacyWorkspaceQueryStatus } from './use-workspace-feature';
import {
  resolveMachineAccess,
  workspaceSecurityContextFromLegacyStatus,
} from '@/lib/machine-access';

function areSetsEqual<T>(left: ReadonlySet<T>, right: ReadonlySet<T>): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

type VisibleSessionMetasResult = {
  workspaceHistoryReadable: boolean;
  historyOnlySessionIds: ReadonlySet<string>;
  sessions: SessionListEntry[];
  allActiveSessions: SessionMeta[];
  visibleMachineIds: Set<MachineId>;
  openLocalProjectMachineIds: Set<MachineId>;
  visibleLocalProjectKeys: Set<string>;
  isLoading: boolean;
};

type VisibleArchivedSessionMetasResult = {
  workspaceHistoryReadable: boolean;
  historyOnlySessionIds: ReadonlySet<string>;
  archivedSessions: SessionListEntry[];
  visibleMachineIds: Set<MachineId>;
  openLocalProjectMachineIds: Set<MachineId>;
  visibleLocalProjectKeys: Set<string>;
  isLoading: boolean;
};

type WorkspaceVisibilityOptions = {
  workspaceId?: WorkspaceId | null;
  enabled?: boolean;
};

const emptyPrivate = new Set<string>();
/** Discovery is a hint only. SessionHistoryAccessBoundary requires a verified
 * grant before showing history, even to the owner of the target machine. */
function usePrivateReaders(workspace: string | null, account: string | null, hasPrivate: boolean) {
  const host = usePlatform().e2eeWorkspaces?.runtime;
  const [last, setLast] = useState<{ workspace: string; account: string; ids: Set<string> }>();
  useEffect(() => {
    if (!workspace || !account || !host?.privateDirectory || !hasPrivate) return;
    let retired = false;
    const read = () =>
      void host.privateDirectory!(workspace).then(
        ({ member, sessions }) => {
          if (retired) return;
          const ids = new Set(sessions.filter((id) => id.slice(4, 36) !== member));
          setLast((old) =>
            old?.workspace === workspace && old.account === account && areSetsEqual(old.ids, ids)
              ? old
              : { workspace, account, ids }
          );
        },
        () => {}
      );
    read();
    const timer = setInterval(read, 60000);
    return () => {
      retired = true;
      clearInterval(timer);
    };
  }, [host, workspace, account, hasPrivate]);
  return last?.workspace === workspace && last.account === account ? last.ids : emptyPrivate;
}
/** Read grants do not add machine or management authority. */
function useHistoryOnlySessionIds(
  sessions: readonly SessionMeta[],
  machines: ReadonlySet<MachineId>,
  projects: ReadonlySet<string>,
  accountId: string | null,
  readable: boolean,
  ownedMachineIds: ReadonlySet<MachineId>,
  openLocalProjectMachineIds: ReadonlySet<MachineId>,
  readSharedSessions: ReadonlyMap<string, SessionAccessView>,
  sessionsById: ReadonlyMap<string, SessionMeta>,
  workspaceId: string | null,
  privateReaders: ReadonlySet<string>
) {
  const previous = useRef(new Set<string>());
  return useMemo(() => {
    const next = new Set(
      sessions
        .filter((session) =>
          session.id.startsWith('ps1_')
            ? privateReaders.has(session.id)
            : (isSessionReadShared(session, readSharedSessions, sessionsById, accountId) ||
                (!!accountId && session.userId === accountId) ||
                isImportedIntoWorkspace(session, workspaceId, accountId)) &&
              !isSessionEditableToUser(
                session,
                machines,
                projects,
                accountId,
                ownedMachineIds,
                openLocalProjectMachineIds
              )
        )
        .map((session) => session.id)
    );
    if (areSetsEqual(previous.current, next)) return previous.current;
    previous.current = next;
    return next;
  }, [
    privateReaders,
    sessions,
    machines,
    projects,
    accountId,
    workspaceId,
    readable,
    ownedMachineIds,
    openLocalProjectMachineIds,
    readSharedSessions,
    sessionsById,
  ]);
}

export function useVisibleMachineIdSet(options: WorkspaceVisibilityOptions = {}): {
  visibleMachineIds: Set<MachineId>;
  ownedMachineIds: Set<MachineId>;
  openLocalProjectMachineIds: Set<MachineId>;
  isLoading: boolean;
} {
  const scope = useResolvedWorkspaceScope(options);
  const legacyQueryStatus = useLegacyWorkspaceQueryStatus(scope.workspaceId);
  const security = useMemo(
    () =>
      scope.enabled
        ? workspaceSecurityContextFromLegacyStatus(scope.workspaceId, legacyQueryStatus)
        : ({ mode: 'unverified' } as const),
    [scope.enabled, scope.workspaceId, legacyQueryStatus]
  );
  const { accessByMachineId, isLoading } = useVisibleMachineMetas({
    includeMachineFlock: false,
    workspaceId: options.workspaceId,
    enabled: options.enabled,
  });

  // `accessByMachineId` is a fresh Map on every Loro machine-meta tick even
  // when the key set is unchanged. Stabilize the Set reference by content so
  // downstream memos (e.g. filtered session lists) don't re-run on no-op
  // visibility updates.
  const prevRef = useRef<Set<MachineId>>(new Set());
  const visibleMachineIds = useMemo(() => {
    const next = new Set<MachineId>(accessByMachineId.keys());
    const prev = prevRef.current;
    if (areSetsEqual(prev, next)) return prev;
    prevRef.current = next;
    return next;
  }, [accessByMachineId]);

  const accountId = useWorkspaceLocalAccountId();
  const ownedRef = useRef(new Set<MachineId>());
  const ownedMachineIds = useMemo(() => {
    const next = new Set(
      [...accessByMachineId]
        .filter(
          ([, access]) =>
            !!accountId && options.enabled !== false && access.ownerUserId === accountId
        )
        .map(([id]) => id)
    );
    if (areSetsEqual(ownedRef.current, next)) return ownedRef.current;
    ownedRef.current = next;
    return next;
  }, [accessByMachineId, accountId, options.enabled]);

  const openLocalProjectRef = useRef(new Set<MachineId>());
  const openLocalProjectMachineIds = useMemo(() => {
    const next = new Set<MachineId>();
    if (accountId && scope.enabled) {
      for (const [id, access] of accessByMachineId) {
        const resolved = resolveMachineAccess({
          machineId: id,
          machineOwnerUserId: access.ownerUserId,
          currentUserId: accountId,
          security,
          shareEvidence: {
            kind: 'visibility_row',
            access,
            requireRegistered: true,
          },
        });
        if (resolved.kind === 'workspace_cloud_shared') {
          next.add(id);
        }
      }
    }
    if (areSetsEqual(openLocalProjectRef.current, next)) return openLocalProjectRef.current;
    openLocalProjectRef.current = next;
    return next;
  }, [accessByMachineId, accountId, scope.enabled, security]);

  return { visibleMachineIds, ownedMachineIds, openLocalProjectMachineIds, isLoading };
}

export function useVisibleLocalProjectKeySet(options: WorkspaceVisibilityOptions = {}): {
  visibleLocalProjectKeys: Set<string>;
  isLoading: boolean;
} {
  const { accessByProjectKey, isLoading } = useVisibleLocalProjects({
    includeMachineFlock: false,
    workspaceId: options.workspaceId,
    enabled: options.enabled,
  });

  const prevRef = useRef<Set<string>>(new Set());
  const visibleLocalProjectKeys = useMemo(() => {
    const next = new Set<string>(accessByProjectKey.keys());
    const prev = prevRef.current;
    if (areSetsEqual(prev, next)) return prev;
    prevRef.current = next;
    return next;
  }, [accessByProjectKey]);

  return { visibleLocalProjectKeys, isLoading };
}

export function useVisibleSessionMetas(
  options: WorkspaceVisibilityOptions = {}
): VisibleSessionMetasResult {
  const scope = useResolvedWorkspaceScope(options);
  const workspaceHistoryReadable = useWorkspaceHistoryAccess(scope);
  const { views: readSharedSessions, loading: sessionAccessLoading } = useSessionAccess(scope);
  const sessions = useAtomValue(sessionListAtom);
  const allActiveSessions = useAtomValue(allActiveSessionsAtom);
  const {
    visibleMachineIds,
    ownedMachineIds,
    openLocalProjectMachineIds,
    isLoading: machineLoading,
  } = useVisibleMachineIdSet(scope);
  const { visibleLocalProjectKeys, isLoading: localProjectLoading } =
    useVisibleLocalProjectKeySet(scope);
  const sessionsById = useMemo(
    () => new Map(allActiveSessions.map((session) => [session.id, session])),
    [allActiveSessions]
  );
  const enabled = scope.enabled;
  const currentUserIdValue = useWorkspaceLocalAccountId();
  const currentUserId = enabled ? currentUserIdValue : null;
  const isLoading = machineLoading || localProjectLoading || sessionAccessLoading;
  const privateReaders = usePrivateReaders(
    scope.workspaceId,
    currentUserId,
    allActiveSessions.some((s) => s.id.startsWith('ps1_'))
  );
  const historyOnlySessionIds = useHistoryOnlySessionIds(
    allActiveSessions,
    visibleMachineIds,
    visibleLocalProjectKeys,
    currentUserId,
    workspaceHistoryReadable,
    ownedMachineIds,
    openLocalProjectMachineIds,
    readSharedSessions,
    sessionsById,
    scope.workspaceId,
    privateReaders
  );

  const visibleSessions = useMemo(
    () =>
      enabled
        ? filterSessionsByVisibility(
            sessions,
            visibleMachineIds,
            visibleLocalProjectKeys,
            machineLoading,
            currentUserId,
            workspaceHistoryReadable,
            ownedMachineIds,
            readSharedSessions,
            sessionsById,
            scope.workspaceId,
            openLocalProjectMachineIds,
            privateReaders
          )
        : [],
    [
      currentUserId,
      enabled,
      machineLoading,
      sessions,
      visibleLocalProjectKeys,
      visibleMachineIds,
      workspaceHistoryReadable,
      ownedMachineIds,
      openLocalProjectMachineIds,
      readSharedSessions,
      sessionsById,
      scope.workspaceId,
      privateReaders,
    ]
  );
  const visibleAllActiveSessions = useMemo(
    () =>
      enabled
        ? filterSessionsByVisibility(
            allActiveSessions,
            visibleMachineIds,
            visibleLocalProjectKeys,
            machineLoading,
            currentUserId,
            workspaceHistoryReadable,
            ownedMachineIds,
            readSharedSessions,
            sessionsById,
            scope.workspaceId,
            openLocalProjectMachineIds,
            privateReaders
          )
        : [],
    [
      allActiveSessions,
      currentUserId,
      enabled,
      machineLoading,
      visibleLocalProjectKeys,
      visibleMachineIds,
      workspaceHistoryReadable,
      ownedMachineIds,
      openLocalProjectMachineIds,
      readSharedSessions,
      sessionsById,
      scope.workspaceId,
      privateReaders,
    ]
  );

  return {
    workspaceHistoryReadable,
    historyOnlySessionIds,
    sessions: visibleSessions,
    allActiveSessions: visibleAllActiveSessions,
    visibleMachineIds,
    openLocalProjectMachineIds,
    visibleLocalProjectKeys,
    isLoading,
  };
}

export function useVisibleArchivedSessionMetas(
  options: WorkspaceVisibilityOptions = {}
): VisibleArchivedSessionMetasResult {
  const scope = useResolvedWorkspaceScope(options);
  const workspaceHistoryReadable = useWorkspaceHistoryAccess(scope);
  const { views: readSharedSessions, loading: sessionAccessLoading } = useSessionAccess(scope);
  const archivedSessions = useAtomValue(archivedSessionListAtom);
  const {
    visibleMachineIds,
    ownedMachineIds,
    openLocalProjectMachineIds,
    isLoading: machineLoading,
  } = useVisibleMachineIdSet(scope);
  const { visibleLocalProjectKeys, isLoading: localProjectLoading } =
    useVisibleLocalProjectKeySet(scope);
  const sessionsById = useMemo(
    () => new Map(archivedSessions.map((session) => [session.id, session])),
    [archivedSessions]
  );
  const currentUserIdValue = useWorkspaceLocalAccountId();
  const currentUserId = scope.enabled ? currentUserIdValue : null;
  const isLoading = machineLoading || localProjectLoading || sessionAccessLoading;
  const privateReaders = usePrivateReaders(
    scope.workspaceId,
    currentUserId,
    archivedSessions.some((s) => s.id.startsWith('ps1_'))
  );
  const historyOnlySessionIds = useHistoryOnlySessionIds(
    archivedSessions,
    visibleMachineIds,
    visibleLocalProjectKeys,
    currentUserId,
    workspaceHistoryReadable,
    ownedMachineIds,
    openLocalProjectMachineIds,
    readSharedSessions,
    sessionsById,
    scope.workspaceId,
    privateReaders
  );

  const visibleArchivedSessions = useMemo(
    () =>
      scope.enabled
        ? filterSessionsByVisibility(
            archivedSessions,
            visibleMachineIds,
            visibleLocalProjectKeys,
            machineLoading,
            currentUserId,
            workspaceHistoryReadable,
            ownedMachineIds,
            readSharedSessions,
            sessionsById,
            scope.workspaceId,
            openLocalProjectMachineIds,
            privateReaders
          )
        : [],
    [
      archivedSessions,
      currentUserId,
      machineLoading,
      scope.enabled,
      visibleLocalProjectKeys,
      visibleMachineIds,
      workspaceHistoryReadable,
      ownedMachineIds,
      openLocalProjectMachineIds,
      readSharedSessions,
      sessionsById,
      scope.workspaceId,
      privateReaders,
    ]
  );

  return {
    workspaceHistoryReadable,
    historyOnlySessionIds,
    archivedSessions: visibleArchivedSessions,
    visibleMachineIds,
    openLocalProjectMachineIds,
    visibleLocalProjectKeys,
    isLoading,
  };
}

/** Ownership is resolved by the same access rows as sharing management, including its BC fallback. */
export function useMySessionScope(options: WorkspaceVisibilityOptions = {}) {
  const currentUserId = useWorkspaceLocalAccountId();
  const { ownedMachineIds, openLocalProjectMachineIds } = useVisibleMachineIdSet(options);
  return { currentUserId, ownedMachineIds, openLocalProjectMachineIds };
}
