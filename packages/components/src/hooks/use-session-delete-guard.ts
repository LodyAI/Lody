import { useCallback, useRef, useSyncExternalStore } from 'react';
import { useAtomValue, useStore } from 'jotai';
import { usePlatform, usePlatformWorkspaces } from '@lody/platform/react';
import { useTranslation } from 'react-i18next';
import {
  canPermanentlyDeleteSession,
  getSessionRoomId,
  isLoroRepoDocDeleted,
  isWorkspaceAdminRole,
  type SessionDeletePermissionRecord,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { userAtom } from '@/atoms';
import { currentWorkspaceIdAtom } from '@/atoms/workspace-context';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { SessionManagementDeniedError } from './use-session-management-guard';

export class SessionDeleteDeniedError extends Error {
  readonly code = 'session_delete_denied';
}

export function isSessionDeleteDeniedError(error: unknown): error is SessionDeleteDeniedError {
  return error instanceof SessionDeleteDeniedError;
}

function resolveRuntimeWorkspaceRole(
  platform: ReturnType<typeof usePlatform>,
  runtime: WorkspaceRuntime | null
): string | null {
  if (!runtime || platform.kind === 'local') return null;
  if (runtime.contentMode === 'e2ee') {
    return runtime.protectedMemberRole?.get() ?? null;
  }
  const state = platform.workspaces.state.get();
  if (state.status !== 'ready') return null;
  return state.workspaces.find((workspace) => workspace.id === runtime.workspaceId)?.role ?? null;
}

/**
 * Reactive permanent-delete capability check for UI controls.
 * The write path still enforces `useSessionDeleteGuard` against fresh Repo metadata.
 */
export function useCanPermanentlyDeleteSession() {
  const platform = usePlatform();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const currentUserId = useAtomValue(userAtom)?.id ?? runtime?.accountId ?? null;
  const workspacesState = usePlatformWorkspaces();
  const protectedRoleSource = runtime?.contentMode === 'e2ee' ? runtime.protectedMemberRole : null;
  const subscribeProtectedRole = useCallback(
    (listener: () => void) => protectedRoleSource?.subscribe(listener) ?? (() => undefined),
    [protectedRoleSource]
  );
  const getProtectedRole = useCallback(
    () => protectedRoleSource?.get() ?? null,
    [protectedRoleSource]
  );
  const protectedMemberRole = useSyncExternalStore(
    subscribeProtectedRole,
    getProtectedRole,
    getProtectedRole
  );
  const workspaceRole =
    platform.kind === 'local'
      ? null
      : runtime?.contentMode === 'e2ee'
        ? protectedMemberRole
        : workspacesState.status === 'ready' && runtime
          ? (workspacesState.workspaces.find((ws) => ws.id === runtime.workspaceId)?.role ?? null)
          : null;

  return useCallback(
    (
      session: SessionDeletePermissionRecord,
      parentSession?: SessionDeletePermissionRecord | null,
      options?: { hasMachineAccess?: boolean }
    ): boolean => {
      if (platform.kind === 'local') return true;
      if (isWorkspaceAdminRole(workspaceRole)) return true;
      if (options?.hasMachineAccess === false) return false;
      return canPermanentlyDeleteSession({
        session,
        parentSession,
        currentUserId,
        workspaceRole,
        isLocalOnly: false,
      });
    },
    [currentUserId, platform.kind, workspaceRole]
  );
}

/**
 * Enforces permanent-deletion ownership/admin rights against fresh Repo metadata
 * for every target session (and its governing main conversation for tabs/side chats).
 */
export function useSessionDeleteGuard(
  runtime: WorkspaceRuntime | null,
  assertCanManageSessions: (sessionIds: readonly SessionId[]) => Promise<void>
) {
  const store = useStore();
  const platform = usePlatform();
  const { t } = useTranslation();
  const latest = useRef({ runtime, assertCanManageSessions });
  latest.current = { runtime, assertCanManageSessions };

  return useCallback(
    async (sessionIds: readonly SessionId[]) => {
      if (platform.kind === 'local') return;
      if (!runtime) {
        throw new SessionDeleteDeniedError(
          t(
            'archive.deletePermissionDenied',
            'Only the conversation owner or a workspace admin can permanently delete this conversation.'
          )
        );
      }
      const uniqueIds = [...new Set(sessionIds)];
      if (uniqueIds.length === 0) return;

      const assertScope = () => {
        const userId = store.get(userAtom)?.id;
        const session = platform.identity.session.get();
        if (
          store.get(activeWorkspaceRuntimeAtom) !== runtime ||
          store.get(currentWorkspaceIdAtom) !== runtime.workspaceId ||
          latest.current.runtime !== runtime ||
          !(userId ?? runtime.accountId) ||
          (runtime.accountId && userId && userId !== runtime.accountId) ||
          (platform.kind === 'cloud' &&
            ((session.status === 'unauthenticated' && !session.uncertain) ||
              (session.status === 'authenticated' &&
                session.user.id !== (runtime.accountId ?? userId))))
        ) {
          throw new SessionManagementDeniedError(t('sessions.historyMachineUnavailable'));
        }
      };

      assertScope();
      const initialRole = resolveRuntimeWorkspaceRole(platform, runtime);
      const startedAsAdmin = isWorkspaceAdminRole(initialRole);
      // Verified workspace owners and admins may permanently delete without
      // machine/project editing access; plain members and unknown roles still need it.
      if (!startedAsAdmin) {
        await latest.current.assertCanManageSessions(uniqueIds);
        assertScope();
      }

      const entries =
        uniqueIds.length > 1 && typeof runtime.repo.getDocMetaMany === 'function'
          ? await (async () => {
              const roomIds = uniqueIds.map((id) => getSessionRoomId(id));
              const snapshots = await runtime.repo.getDocMetaMany(roomIds);
              return uniqueIds.map((id, index) => ({
                id,
                entry: snapshots.get(roomIds[index]!),
              }));
            })()
          : await Promise.all(
              uniqueIds.map(async (id) => ({
                id,
                entry: await runtime.repo.getDocMeta(getSessionRoomId(id)),
              }))
            );

      assertScope();

      const metasById = new Map<string, SessionMeta>();
      for (const { id, entry } of entries) {
        if (!entry || isLoroRepoDocDeleted(entry)) {
          throw new SessionDeleteDeniedError(
            t(
              'archive.deletePermissionDenied',
              'Only the conversation owner or a workspace admin can permanently delete this conversation.'
            )
          );
        }
        metasById.set(id, { ...(entry.meta as SessionMeta), id });
      }

      const missingParentIds = new Set<SessionId>();
      for (const meta of metasById.values()) {
        if (meta.parentSessionId && !metasById.has(meta.parentSessionId)) {
          missingParentIds.add(meta.parentSessionId);
        }
      }
      if (missingParentIds.size > 0) {
        const parentEntries = await Promise.all(
          [...missingParentIds].map(async (parentId) => ({
            id: parentId,
            entry: await runtime.repo.getDocMeta(getSessionRoomId(parentId)),
          }))
        );
        assertScope();
        for (const { id, entry } of parentEntries) {
          if (entry && !isLoroRepoDocDeleted(entry)) {
            metasById.set(id, { ...(entry.meta as SessionMeta), id });
          }
        }
      }

      const currentUserId = store.get(userAtom)?.id ?? runtime.accountId ?? null;
      // Re-read live workspace role right before permitting the write so a
      // demoted admin cannot complete an in-flight permanent deletion.
      const workspaceRole = resolveRuntimeWorkspaceRole(platform, runtime);
      if (startedAsAdmin && !isWorkspaceAdminRole(workspaceRole)) {
        await latest.current.assertCanManageSessions(uniqueIds);
        assertScope();
      }
      for (const id of uniqueIds) {
        const meta = metasById.get(id)!;
        const parentMeta = meta.parentSessionId
          ? (metasById.get(meta.parentSessionId) ?? null)
          : null;
        if (
          !canPermanentlyDeleteSession({
            session: meta,
            parentSession: parentMeta,
            currentUserId,
            workspaceRole,
            isLocalOnly: false,
          })
        ) {
          throw new SessionDeleteDeniedError(
            t(
              'archive.deletePermissionDenied',
              'Only the conversation owner or a workspace admin can permanently delete this conversation.'
            )
          );
        }
      }
    },
    [runtime, store, platform, t]
  );
}
