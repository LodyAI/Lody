import { notifyE2eeLedgerChanged } from '../../../providers/e2ee-runtime-notifications';
import { useEffect, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { useNavigate } from '@tanstack/react-router';
import { usePlatformWorkspaces } from '@lody/platform/react';
import {
  currentWorkspaceSlugAtom,
  settingsDialogOpenAtom,
  type EncryptionSettingsSection,
} from '@/atoms';
import { workspaceContentModeAtom } from '@/atoms/workspace-content-mode';
import { getMachineMetaMapAtom } from '@/atoms/machines';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { usePageFailure } from '@/hooks/use-page-failure';
import { getIpcServices } from '@/lib/electron-ipc-client';
import {
  E2eeDevicesPanel,
  E2eeEncryptionStatus,
  E2eeSecurityPanel,
  errorCard,
} from './security-panel';
import { useKeyReplacement } from './key-replacement';
import { useE2eeDeviceNotes } from '@/hooks/use-e2ee-device-notes';
import { useLocalDeviceLabel, useMemberJoinAttention, useSecurityState } from './security-state';
import { AccountSettingsComponent, type EncryptedMembersContext } from '../account-setting';
import { E2eeWorkspaceConsole } from '@/components/pages/e2ee-workspace-console';
import { E2eeConsoleSection, type E2eeConsoleTab } from '@/components/pages/e2ee-console-section';

type SecurityScope = ReturnType<typeof useSecurityState>;

/** Key and device actions over native state. A failure stays with the part of the page
 * whose action failed. */
function useSecurityActions(scope: SecurityScope) {
  const { t } = useTranslation();
  const reportFailure = usePageFailure();
  const [acting, setActing] = useState(false);
  const [failure, setFailure] = useState<{ at: 'key' | 'devices'; error: unknown }>();
  const joinRequests = useMemberJoinAttention(
    scope.native,
    scope.workspaceId,
    scope.accountId,
    !!scope.state.data?.mayRotate
  );
  const replacement = useKeyReplacement(
    scope.accountId,
    scope.workspaceId,
    !!(scope.state.data?.rotationRequired || scope.state.data?.updatePending)
  );
  const busy = acting || replacement.running;
  const thenRefetch = async (work: () => Promise<unknown>) => {
    let succeeded = false;
    try {
      await work();
      succeeded = true;
    } finally {
      await scope.state.refetch();
      if (succeeded && scope.accountId && scope.workspaceId)
        notifyE2eeLedgerChanged(scope.accountId, scope.workspaceId);
    }
  };
  const perform = async (at: 'key' | 'devices', work: () => Promise<unknown>) => {
    if (busy) return;
    setActing(true);
    setFailure(undefined);
    replacement.dismissFailure();
    try {
      await thenRefetch(work);
    } catch (cause) {
      const error = cause ?? 'e2ee_management_retry';
      const { kind } = errorCard(error);
      reportFailure(
        () => setFailure({ at, error }),
        t(`e2ee.security.error.${kind}.title`),
        t(`e2ee.security.error.${kind}.body`)
      );
    } finally {
      setActing(false);
    }
  };
  const retry = (at: 'key' | 'devices') => () => {
    void perform(at, async () => {
      if (scope.workspaceId) await scope.native?.refresh(scope.workspaceId);
    });
  };
  return {
    joinRequests,
    perform,
    trackReplacement: replacement.track,
    keyPanel: {
      state: scope.state.data,
      busy,
      error:
        failure?.at === 'key' ? failure.error : (replacement.failure?.error ?? scope.state.error),
      joinRequests,
      onRetry: retry('key'),
      onUpdate: () => {
        if (busy) return;
        setFailure(undefined);
        void replacement.run(() =>
          thenRefetch(async () => {
            if (!scope.native?.updateKeys) throw new Error('e2ee_management_unauthorized');
            await scope.native.updateKeys(scope.workspaceId!);
          })
        );
      },
    },
    devicesPanel: {
      state: scope.state.data,
      busy,
      error: failure?.at === 'devices' ? failure.error : undefined,
      onRetry: retry('devices'),
    },
  };
}

function GeneralSettings({ scope }: { scope: SecurityScope }) {
  const { openSettings } = useOpenSettings();
  const { keyPanel } = useSecurityActions(scope);
  return (
    <AccountSettingsComponent
      surface="workspace"
      onOpenMembers={() => openSettings('people')}
      workspaceSecuritySlot={
        <E2eeSecurityPanel
          {...keyPanel}
          {...(scope.workspaceId
            ? {
                onOpen: (target) =>
                  target === 'members'
                    ? openSettings('people')
                    : openSettings(
                        'encryption',
                        target === 'devices' ? { encryptionSection: 'devices' } : undefined
                      ),
              }
            : {})}
        />
      }
    />
  );
}

/** What both ledger pages of Settings hand to their console. */
function useConsoleHost(workspaceId: string) {
  const navigate = useNavigate();
  const { openSettings } = useOpenSettings();
  const setSettingsOpen = useSetAtom(settingsDialogOpenAtom);
  // The proxy is new on every call; keep one.
  const [updater] = useState(() => getIpcServices()?.updater);
  const authorizeDevice = () => {
    setSettingsOpen(false);
    void navigate({
      to: '/workspace/e2ee/$workspaceId',
      params: { workspaceId },
      search: { blocked: true },
    });
  };
  const openSection = (tab: E2eeConsoleTab) =>
    tab === 'devices'
      ? authorizeDevice
      : tab === 'members'
        ? () => openSettings('people')
        : () =>
            openSettings('encryption', tab === 'overview' ? undefined : { encryptionSection: tab });
  return {
    authorizeDevice,
    console: {
      workspaceId,
      openSection,
      ...(updater ? { onCheckForUpdates: () => void updater.checkForUpdates() } : {}),
    },
  };
}

function MembersConsole({
  workspaceId,
  accountList,
  ...teamBilling
}: EncryptedMembersContext & { workspaceId: string }) {
  const host = useConsoleHost(workspaceId);
  return (
    <E2eeWorkspaceConsole
      {...host.console}
      presentation="members"
      membersFallback={accountList}
      teamBilling={teamBilling}
    />
  );
}

function EncryptionSettings({
  scope,
  workspaceId,
  section,
}: {
  scope: SecurityScope;
  workspaceId: string;
  section?: EncryptionSettingsSection | null;
}) {
  const navigate = useNavigate();
  const { openSettings } = useOpenSettings();
  const workspaces = usePlatformWorkspaces();
  const { keyPanel, devicesPanel, perform, trackReplacement } = useSecurityActions(scope);
  const host = useConsoleHost(workspaceId);
  // Display names only; the verified ledger still decides which machine rows exist.
  const machines = useAtomValue(getMachineMetaMapAtom);
  const notes = useE2eeDeviceNotes(workspaceId);
  const localLabel = useLocalDeviceLabel();
  const { native, state } = scope;
  const workspaceName =
    workspaces.status === 'ready'
      ? workspaces.workspaces.find((workspace) => workspace.id === workspaceId)?.name
      : undefined;
  return (
    <E2eeWorkspaceConsole
      {...host.console}
      presentation="encryption"
      {...(section ? { initialTab: section } : {})}
      ledgerDevices={
        state.data?.devices ?? (state.error || !native?.managementState ? null : undefined)
      }
      onOpenOtherWorkspace={(otherId) => {
        const slug =
          workspaces.status === 'ready'
            ? workspaces.workspaces.find((workspace) => workspace.id === otherId)?.slug
            : undefined;
        void navigate(
          slug
            ? {
                to: '/$workspaceName/settings/encryption',
                params: { workspaceName: slug },
                search: { section: 'recovery' },
              }
            : {
                to: '/workspace/e2ee/$workspaceId',
                params: { workspaceId: otherId },
                search: { tab: 'recovery' },
              }
        );
      }}
      sections={
        <>
          <E2eeConsoleSection tab="overview">
            <E2eeEncryptionStatus
              {...keyPanel}
              onReview={() => openSettings('people')}
              onAuthorize={host.authorizeDevice}
            />
          </E2eeConsoleSection>
          <E2eeConsoleSection tab="devices">
            <E2eeDevicesPanel
              {...devicesPanel}
              directory={scope.directory}
              notes={notes}
              localLabel={localLabel}
              machines={machines}
              workspaceId={workspaceId}
              workspaceName={workspaceName}
              onOpenRecovery={host.console.openSection('recovery')}
              onAuthorize={host.authorizeDevice}
              onRevoke={(key, confirmation) =>
                perform('devices', async () => {
                  if (!native?.revokeDevice) throw new Error('e2ee_management_unauthorized');
                  await native.revokeDevice(workspaceId, key, confirmation);
                })
              }
              {...(native?.revokeDeviceAndRotate
                ? {
                    onRevokeAndRotate: (key: string) =>
                      perform('devices', () =>
                        trackReplacement(() => native.revokeDeviceAndRotate!(workspaceId, key))
                      ),
                  }
                : {})}
            />
          </E2eeConsoleSection>
        </>
      }
    />
  );
}

/** Workspace General (`workspace`), Members (`members`) and Encryption (`encryption`). An
 * encrypted workspace keeps the ordinary General page (name, icon, danger zone); its
 * members and keys are read from the verified ledger. */
export function WorkspaceSettings({
  surface = 'workspace',
  section,
}: {
  surface?: 'workspace' | 'members' | 'encryption';
  section?: EncryptionSettingsSection | null;
}) {
  const scope = useSecurityState();
  const { workspaceId } = scope;
  const navigate = useNavigate();
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const mode = useAtomValue(workspaceContentModeAtom);
  const targetSlug = workspaceSlug || mode?.workspaceSlug || null;
  // Redirect once admission confirms the routed workspace is not encrypted.
  const redirectPlaintext =
    surface === 'encryption' &&
    !scope.encrypted &&
    mode !== null &&
    mode.descriptor !== null &&
    Boolean(targetSlug) &&
    (!workspaceSlug || mode.workspaceSlug === workspaceSlug);
  useEffect(() => {
    if (!redirectPlaintext || !targetSlug) return;
    void navigate({
      to: '/$workspaceName/settings/workspace',
      params: { workspaceName: targetSlug },
      replace: true,
    });
  }, [redirectPlaintext, targetSlug, navigate]);
  // Keyed by account and workspace: a reader or failure never carries over to another one.
  const key = `${scope.accountId}:${workspaceId}`;
  if (surface === 'encryption') {
    if (scope.encrypted && workspaceId)
      return (
        <EncryptionSettings key={key} scope={scope} workspaceId={workspaceId} section={section} />
      );
    return redirectPlaintext ? <AccountSettingsComponent surface="workspace" /> : null;
  }
  if (!scope.encrypted) return <AccountSettingsComponent surface={surface} />;
  if (surface === 'workspace') return <GeneralSettings key={key} scope={scope} />;
  return (
    <AccountSettingsComponent
      key={key}
      surface="members"
      {...(workspaceId
        ? {
            encryptedMembers: (context) => (
              <MembersConsole {...context} workspaceId={workspaceId} />
            ),
          }
        : {})}
    />
  );
}
