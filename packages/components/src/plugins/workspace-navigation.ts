import { appendUnmountedSessionDraft } from '../lib/session-composer-drafts';
import type { MachineId, SessionId } from '@lody/shared';
import { pluginLandingDraftAtom } from './workspace-drafts';
import type { LodyClient } from '@lody/plugin-sdk/client';
import { useRouter } from '@tanstack/react-router';
import { useStore } from 'jotai';
import type { SessionRef } from '@lody/plugin-sdk';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '../atoms/workspace-context';
import {
  settingsActiveTabAtom,
  settingsContextAtom,
  settingsDialogOpenAtom,
  settingsPluginTargetAtom,
} from '../atoms/settings';
import { preloadSettings } from '../components/settings/settings-code';
import { useIsMobile } from '../hooks/use-mobile';
import {
  useVisibleArchivedSessionMetas,
  useVisibleSessionMetas,
} from '../hooks/use-visible-session-metas';
import type { InstallationKey } from './client-host';
import { useLayoutEffect, useRef } from 'react';
import type { DraftItem } from '@lody/plugin-sdk/client';

const composers = new Map<string, (item: DraftItem) => void>();
export function registerPluginDraftComposer(
  workspaceId: string,
  sessionId: string,
  append: (item: DraftItem) => void
) {
  const key = JSON.stringify([workspaceId, sessionId]);
  composers.set(key, append);
  return () => {
    if (composers.get(key) === append) composers.delete(key);
  };
}
export function useWorkspaceNavigation(
  workspaceId: string,
  machineId: string,
  signal: AbortSignal,
  sourceKey?: InstallationKey['sourceKey']
) {
  const router = useRouter(),
    store = useStore(),
    isMobile = useIsMobile();
  const { allActiveSessions: sessions, visibleMachineIds } = useVisibleSessionMetas();
  const { archivedSessions } = useVisibleArchivedSessionMetas();
  const visible = useRef<
    readonly { id: string; machineId: string; parentSessionId?: string }[]
  >([...sessions, ...archivedSessions]);
  const machines = useRef(visibleMachineIds);
  useLayoutEffect(() => {
    visible.current = [...sessions, ...archivedSessions];
    machines.current = visibleMachineIds;
    return () => {
      visible.current = [];
      machines.current = new Set();
    };
  }, [archivedSessions, sessions, visibleMachineIds]);
  function check(ref: SessionRef) {
    signal.throwIfAborted();
    if (
      workspaceId !== ref.workspaceId ||
      store.get(currentWorkspaceIdAtom) !== workspaceId ||
      !visible.current.some((s) => s.id === ref.sessionId && s.machineId === ref.machineId)
    )
      throw Error('Session target unavailable');
  }
  return {
    openSettings(pluginId: string, page?: string) {
      signal.throwIfAborted();
      const workspaceName = store.get(currentWorkspaceSlugAtom);
      if (!workspaceName || store.get(currentWorkspaceIdAtom) !== workspaceId)
        throw Error('Workspace unavailable');
      if (!isMobile) {
        store.set(settingsContextAtom, {
          machineId: null,
          projectKey: null,
          machineOwnerUserId: null,
          encryptionSection: null,
        });
        void preloadSettings('plugins').catch(() => {});
        store.set(settingsPluginTargetAtom, { pluginId, page });
        store.set(settingsActiveTabAtom, 'plugins');
        store.set(settingsDialogOpenAtom, true);
        return;
      }
      void router.navigate({
        to: '/$workspaceName/settings/plugins/$pluginId',
        params: { workspaceName, pluginId },
        search: { page, from: router.state.location.href },
      });
    },
    openSession(ref: SessionRef) {
      check(ref);
      const slug = store.get(currentWorkspaceSlugAtom);
      if (!slug) throw Error('Workspace route unavailable');
      const parent = visible.current.find((s) => s.id === ref.sessionId)?.parentSessionId;
      void router.navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: slug, sessionId: parent ?? ref.sessionId },
        search: parent ? { tab: ref.sessionId } : {},
      });
    },
    openDraft(...[target, draft]: Parameters<LodyClient['drafts']['open']>) {
      signal.throwIfAborted();
      const slug = store.get(currentWorkspaceSlugAtom);
      const machineAllowed =
        sourceKey === 'workspace'
          ? machines.current.has(target.machineId as MachineId)
          : target.machineId === machineId;
      if (
        !slug ||
        workspaceId !== target.workspaceId ||
        !machineAllowed ||
        store.get(currentWorkspaceIdAtom) !== workspaceId
      )
        throw Error('Draft target unavailable');
      store.set(pluginLandingDraftAtom, structuredClone({ target, draft }));
      void router.navigate({ to: '/$workspaceName/chat', params: { workspaceName: slug } });
    },
    appendDraft(ref: SessionRef, item: DraftItem) {
      check(ref);
      const append = composers.get(JSON.stringify([workspaceId, ref.sessionId]));
      if (append) append(item);
      else appendUnmountedSessionDraft(workspaceId, ref.sessionId as SessionId, item);
    },
  };
}
