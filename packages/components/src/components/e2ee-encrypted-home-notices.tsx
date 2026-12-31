import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePlatform } from '@lody/platform/react';
import type { WorkspaceRuntime } from '@/atoms/runtime';
import { useE2eeManagementState } from '@/hooks/use-e2ee-management-state';
import { useIsMobile } from '@/hooks/use-mobile';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { useProtectedMemberRole } from '@/hooks/use-protected-member-role';
import { useSmoothPanelHeight } from '@/hooks/use-smooth-panel-height';
import { useWorkspaceName } from '@/hooks/use-workspace-name';
import { phoneToasts } from '@/lib/phone-toasts';
import { toastManager } from '@/lib/toast';
import { Dialog } from '@/ui/dialog';
import { E2eeDeviceRequestNotice } from './e2ee-device-request-notice';
import { E2eeJoinRequestNotice } from './e2ee-join-request-notice';
import { E2eeLocalAgentOffer } from './e2ee-local-agent-offer';
import { E2eeNewDeviceNotice } from './e2ee-new-device-notice';
import { E2eeRecoverySetup } from './e2ee-recovery-setup';
import { E2eeSetupCard } from './e2ee-setup-card';
import { E2eeUnopenedWorkspaceNotice } from './e2ee-unopened-workspace-notice';
import { useIsMoveTarget } from './local-workspaces/local-workspace-notices';
import { useE2eeDeviceRequests } from './pages/e2ee-device-requests';
import { PhoneToastViewport } from './phone-toast-viewport';

/** `E2eeHomeNotices` in an open encrypted workspace. Key it by account and workspace. */
export function E2eeEncryptedHomeNotices({
  runtime: { workspaceId, protectedMemberRole },
  accountId,
  nothingRuns,
}: {
  runtime: Pick<WorkspaceRuntime, 'workspaceId' | 'protectedMemberRole'>;
  accountId: string;
  nothingRuns: boolean;
}) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const hasInbox = useE2eeDeviceRequests() !== null;
  const { openSettings } = useOpenSettings();
  const port = usePlatform().e2eeWorkspaces;
  const workspaceName = useWorkspaceName(workspaceId);
  const isMoveTarget = useIsMoveTarget(workspaceId);
  const state = useE2eeManagementState(port?.runtime, accountId, workspaceId);
  const role = useProtectedMemberRole(protectedMemberRole);
  const smoothPanel = useSmoothPanelHeight();
  const [settingUpRecovery, setSettingUpRecovery] = useState(false);
  const devices = state && state.devices;
  // The dialog below lives outside the notices: one that arrives meanwhile must not close
  // what the person is in the middle of.
  return (
    <>
      <E2eeLocalAgentOffer askNow={isMoveTarget} needed={nothingRuns}>
        {(agents, agentsOn) => (
          <E2eeNewDeviceNotice
            workspaceId={workspaceId}
            accountId={accountId}
            workspaceName={workspaceName}
            devices={devices}
            memberProfiles={port?.memberProfiles}
            onReview={() => openSettings('encryption', { encryptionSection: 'devices' })}
          >
            <E2eeDeviceRequestNotice>
              <E2eeJoinRequestNotice workspaceId={workspaceId} accountId={accountId}>
                <E2eeUnopenedWorkspaceNotice>
                  <E2eeSetupCard
                    workspaceId={workspaceId}
                    workspaceName={workspaceName}
                    accountId={accountId}
                    devices={devices}
                    role={role}
                    agents={agents}
                    agentsOn={agentsOn}
                    agentsNeeded={isMoveTarget || nothingRuns}
                    onSetUpRecovery={() => setSettingUpRecovery(true)}
                  />
                </E2eeUnopenedWorkspaceNotice>
              </E2eeJoinRequestNotice>
            </E2eeDeviceRequestNotice>
          </E2eeNewDeviceNotice>
        )}
      </E2eeLocalAgentOffer>
      <Dialog.Root open={settingUpRecovery} onOpenChange={setSettingUpRecovery}>
        <Dialog.Content ref={smoothPanel} width={440}>
          <E2eeRecoverySetup
            dialog
            workspaceId={workspaceId}
            workspaceName={workspaceName}
            accountId={accountId}
            onDone={() => {
              setSettingUpRecovery(false);
              (isMobile ? phoneToasts : toastManager).add({
                title: t('e2ee.setup.recoverySaved'),
                type: 'success',
              });
            }}
            onSkip={() => setSettingUpRecovery(false)}
          />
        </Dialog.Content>
      </Dialog.Root>
      {/* The device inbox around the app mounts it for both. */}
      {!hasInbox && <PhoneToastViewport />}
    </>
  );
}
