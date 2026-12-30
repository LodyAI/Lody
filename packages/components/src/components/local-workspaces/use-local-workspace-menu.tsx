import { useNavigate } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { FolderOpen, FolderPlus, LogIn, Smartphone } from 'lucide-react';
import { Menu } from '@lody/ui/menu';
import { isLocalWorkspaceId } from '@lody/shared/platform-kind';
import { toast } from '@/lib/toast';
import { readAuthBootstrapSnapshot, readStoredAuthToken } from '@/lib/auth-bootstrap';
import { useAppCapability } from '@/lib/app-platform';
import {
  readCloudWorkspaceSnapshot,
  writeCloudWorkspaceSnapshot,
} from '@/lib/cloud-workspace-snapshot';
import { getIpcServices } from '@/lib/electron-ipc-client';
import type { LoroSidebarWorkspace } from '../loro-sidebar';
import {
  refreshLocalWorkspaces,
  useLocalWorkspaceListing,
} from '../../providers/local-platform-provider';
import { LocalWorkspaceCreateDialog } from './local-workspace-create-dialog';
import { localWorkspaceErrorText } from './local-workspace-error';
import { LocalWorkspaceMoveCard, LocalWorkspacePhoneCard } from './local-workspace-notices';

/**
 * One workspace menu for both kinds. `cloudWorkspaces` is the account's live list in a cloud
 * workspace, and `null` in a local one, which shows the list the account had last.
 */
export function useLocalWorkspaceMenu(input: {
  currentWorkspaceId: string | null;
  cloudWorkspaces: LoroSidebarWorkspace[] | null;
}): {
  enabled: boolean;
  workspaces: LoroSidebarWorkspace[];
  account: string | null;
  menuItems: ReactNode;
  card: ReactNode;
  dialog: ReactNode;
  /** Opens a workspace of the kind this page does not show. False for its own kind. */
  open: (workspaceId: string) => boolean;
} {
  const { currentWorkspaceId, cloudWorkspaces } = input;
  const { t } = useTranslation();
  const navigate = useNavigate();
  const enabled = useAppCapability('localWorkspaces');
  const listing = useLocalWorkspaceListing();
  const [creating, setCreating] = useState(false);
  const isLocal = enabled && cloudWorkspaces === null;
  const signedIn = readStoredAuthToken() !== null;

  useEffect(() => {
    if (!enabled || !cloudWorkspaces?.length) return;
    writeCloudWorkspaceSnapshot(
      cloudWorkspaces.flatMap(({ id, slug, name, encrypted }) =>
        slug ? [{ id, slug, name, encrypted: encrypted === true }] : []
      )
    );
  }, [cloudWorkspaces, enabled]);

  const openSlug = useCallback(
    (slug: string) => {
      void navigate({ to: '/$workspaceName/chat', params: { workspaceName: slug } });
    },
    [navigate]
  );

  const remove = useCallback(
    async (workspaceId: string) => {
      try {
        await getIpcServices()?.localWorkspaces.close({ workspaceId });
        // An open page of this workspace leaves by itself once the list no longer has it.
        await refreshLocalWorkspaces();
      } catch (error) {
        console.error('Failed to remove the local workspace', error);
        toast.error(localWorkspaceErrorText(error, t));
      }
    },
    [t]
  );

  const workspaces = useMemo<LoroSidebarWorkspace[]>(() => {
    if (!enabled) return cloudWorkspaces ?? [];
    const local = (listing ?? []).map((item) => ({
      id: item.workspaceId,
      slug: item.workspaceId,
      name: item.name,
      note:
        item.move !== undefined
          ? t('localWorkspace.menu.moving')
          : item.state === 'open'
            ? t('localWorkspace.menu.thisComputer')
            : t(`localWorkspace.menu.${item.state === 'in-use' ? 'inUse' : item.state}`),
      ...(item.directory && !item.move ? { onRemove: () => void remove(item.workspaceId) } : {}),
    }));
    return [...local, ...(cloudWorkspaces ?? (signedIn ? readCloudWorkspaceSnapshot() : []))];
  }, [cloudWorkspaces, enabled, listing, remove, signedIn, t]);

  const open = useCallback(
    (workspaceId: string) => {
      if (!enabled || (!isLocal && !isLocalWorkspaceId(workspaceId))) return false;
      const target = workspaces.find((item) => item.id === workspaceId);
      if (target?.slug) openSlug(target.slug);
      return true;
    },
    [enabled, isLocal, openSlug, workspaces]
  );

  const openFolder = async () => {
    try {
      const workspace = await getIpcServices()?.localWorkspaces.open();
      if (!workspace) return;
      await refreshLocalWorkspaces();
      openSlug(workspace.workspaceId);
    } catch (error) {
      console.error('Failed to open a workspace folder', error);
      toast.error(localWorkspaceErrorText(error, t));
    }
  };

  const move = () => {
    if (!currentWorkspaceId) return;
    void navigate({
      to: '/workspace/create',
      search: { allowExisting: true, moveFrom: currentWorkspaceId },
    });
  };

  const beingMoved = listing?.some(
    (item) => item.workspaceId === currentWorkspaceId && item.move !== undefined
  );
  const canMove = isLocal && currentWorkspaceId !== null && !beingMoved;

  return {
    enabled,
    workspaces,
    open,
    account: isLocal
      ? ((signedIn ? readAuthBootstrapSnapshot()?.user.email : null) ??
        t('localWorkspace.menu.signedOut'))
      : null,
    menuItems: enabled ? (
      <>
        {canMove ? (
          <Menu.Item icon={Smartphone} onClick={move}>
            {t('localWorkspace.menu.move')}
          </Menu.Item>
        ) : null}
        <Menu.Item icon={FolderPlus} onClick={() => setCreating(true)}>
          {t('localWorkspace.menu.create')}
        </Menu.Item>
        <Menu.Item icon={FolderOpen} onClick={() => void openFolder()}>
          {t('localWorkspace.menu.open')}
        </Menu.Item>
        {isLocal && !signedIn ? (
          <Menu.Item icon={LogIn} onClick={() => void navigate({ to: '/login' })}>
            {t('localWorkspace.menu.signIn')}
          </Menu.Item>
        ) : null}
      </>
    ) : null,
    card: canMove ? (
      <LocalWorkspacePhoneCard onMove={move} />
    ) : enabled && !isLocal && currentWorkspaceId ? (
      <LocalWorkspaceMoveCard key={currentWorkspaceId} workspaceId={currentWorkspaceId} />
    ) : null,
    dialog: enabled ? (
      <LocalWorkspaceCreateDialog open={creating} onOpenChange={setCreating} onCreated={openSlug} />
    ) : null,
  };
}
