import { appendUnmountedSessionDraft } from '../lib/session-composer-drafts';
import type { SessionId } from '@lody/shared';
import { pluginLandingDraftAtom } from './workspace-drafts';
import type { LodyClient, DraftItem } from '@lody/plugin-sdk/client';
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
import type { InstallationKey } from './client-host';
import { useContext } from 'react';
import {
  getActiveWorkspaceClientPlugins,
  WorkspaceClientPluginsContext,
  type WorkspaceClientPlugins,
} from './client-host-provider';

export class DraftComposerRegistry {
  private readonly composers = new Map<string, (item: DraftItem) => void>();
  private owner: object | null = null;

  bindOwner(owner: object): void {
    this.owner = owner;
  }

  hasOwner(): boolean {
    return this.owner !== null;
  }

  isEmpty(): boolean {
    return this.composers.size === 0;
  }

  register(sessionId: string, append: (item: DraftItem) => void, onEmpty?: () => void): () => void {
    this.composers.set(sessionId, append);
    return () => {
      if (this.composers.get(sessionId) === append) {
        this.composers.delete(sessionId);
        if (this.composers.size === 0) onEmpty?.();
      }
    };
  }

  get(sessionId: string): ((item: DraftItem) => void) | undefined {
    return this.composers.get(sessionId);
  }

  dispose(): void {
    this.composers.clear();
    this.owner = null;
  }
}

const registries = new Map<string, DraftComposerRegistry>();

export function acquireWorkspaceDraftComposerRegistry(
  workspaceId: string,
  owner: object
): DraftComposerRegistry {
  const existing = registries.get(workspaceId);
  if (existing && !existing.hasOwner()) {
    existing.bindOwner(owner);
    return existing;
  }
  const registry = new DraftComposerRegistry();
  registry.bindOwner(owner);
  registries.set(workspaceId, registry);
  return registry;
}

export function releaseWorkspaceDraftComposerRegistry(
  workspaceId: string,
  registry: DraftComposerRegistry
): void {
  if (registries.get(workspaceId) === registry) {
    registries.delete(workspaceId);
  }
  registry.dispose();
}

export function getWorkspaceDraftComposerRegistry(workspaceId: string): DraftComposerRegistry {
  let registry = registries.get(workspaceId);
  if (!registry) {
    registry = new DraftComposerRegistry();
    registries.set(workspaceId, registry);
  }
  return registry;
}

export function peekWorkspaceDraftComposerRegistry(
  workspaceId: string
): DraftComposerRegistry | undefined {
  return registries.get(workspaceId);
}

export function registerPluginDraftComposer(
  workspaceId: string,
  sessionId: string,
  append: (item: DraftItem) => void
) {
  const registry = getWorkspaceDraftComposerRegistry(workspaceId);
  return registry.register(sessionId, append, () => {
    if (!registry.hasOwner() && registry.isEmpty() && registries.get(workspaceId) === registry) {
      registries.delete(workspaceId);
    }
  });
}

export function appendPluginSessionDraft(
  workspaceId: string,
  signal: AbortSignal,
  owner: WorkspaceClientPlugins | null | undefined,
  ref: SessionRef,
  item: DraftItem
): void {
  signal.throwIfAborted();
  if (ref.workspaceId !== workspaceId) {
    throw Error('Session target unavailable');
  }
  const resolvedOwner = owner ?? getActiveWorkspaceClientPlugins(workspaceId);
  if (resolvedOwner?.hasVisibleNavigationScope()) {
    const visible = resolvedOwner.getVisibleSession(ref.sessionId);
    if (!visible || visible.machineId !== ref.machineId) {
      throw Error('Session target unavailable');
    }
  }
  const append = peekWorkspaceDraftComposerRegistry(workspaceId)?.get(ref.sessionId);
  if (append) append(item);
  else appendUnmountedSessionDraft(workspaceId, ref.sessionId as SessionId, item);
}

export function useWorkspaceNavigation(
  workspaceId: string,
  machineId: string,
  signal: AbortSignal,
  sourceKey?: InstallationKey['sourceKey'],
  explicitOwner?: WorkspaceClientPlugins | null
) {
  const router = useRouter(),
    store = useStore(),
    isMobile = useIsMobile(),
    contextOwner = useContext(WorkspaceClientPluginsContext);

  function resolveOwner(): WorkspaceClientPlugins | undefined {
    if (explicitOwner && explicitOwner.workspaceId === workspaceId) return explicitOwner;
    if (contextOwner && contextOwner.workspaceId === workspaceId) return contextOwner;
    return getActiveWorkspaceClientPlugins(workspaceId);
  }

  function check(ref: SessionRef) {
    signal.throwIfAborted();
    const owner = resolveOwner();
    const visibleSession = owner?.getVisibleSession(ref.sessionId);
    if (
      workspaceId !== ref.workspaceId ||
      store.get(currentWorkspaceIdAtom) !== workspaceId ||
      !visibleSession ||
      visibleSession.machineId !== ref.machineId
    )
      throw Error('Session target unavailable');
    return visibleSession;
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
      const visibleSession = check(ref);
      const slug = store.get(currentWorkspaceSlugAtom);
      if (!slug) throw Error('Workspace route unavailable');
      const parent = visibleSession.parentSessionId;
      void router.navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: slug, sessionId: parent ?? ref.sessionId },
        search: parent ? { tab: ref.sessionId } : {},
      });
    },
    openDraft(...[target, draft]: Parameters<LodyClient['drafts']['open']>) {
      signal.throwIfAborted();
      const slug = store.get(currentWorkspaceSlugAtom);
      const owner = resolveOwner();
      const machineAllowed =
        sourceKey === 'workspace'
          ? Boolean(owner?.hasVisibleMachine(target.machineId))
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
      appendPluginSessionDraft(workspaceId, signal, resolveOwner(), ref, item);
    },
  };
}
