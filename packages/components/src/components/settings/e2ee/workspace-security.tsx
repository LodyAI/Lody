import { notifyE2eeLedgerChanged } from '../../../providers/e2ee-runtime-notifications';
import { useState, type ReactNode } from 'react';
import { useAtomValue } from 'jotai';
import { getMachineMetaMapAtom } from '@/atoms/machines';
import { Dialog } from '@lody/ui/dialog';
import { useWorkspaceRecoveryReady } from './recovery-vault-section';
import { useE2eeRecoverySection } from './recovery-host';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { E2eeAttentionRows, E2eeDevicesPanel, E2eeSecurityPanel } from './security-panel';
import { useE2eeDeviceNotes } from '@/hooks/use-e2ee-device-notes';
import { useLocalDeviceLabel, useMemberJoinAttention, useSecurityState } from './security-state';
import { AccountSettingsComponent } from '../account-setting';
import { CompactSection } from '../compact-layout';
import { E2eeWorkspaceConsole } from '@/components/pages/e2ee-workspace-console';
import { E2eeConsoleSection, type E2eeConsoleTab } from '@/components/pages/e2ee-console-section';

function SecuritySettings({
  scope,
  consoleTab,
  setConsoleTab,
  addDevice,
  children,
}: {
  scope: ReturnType<typeof useSecurityState>;
  /** Places the entry panel inside the page; the console dialog stays mounted here. */
  children: (panel: ReactNode) => ReactNode;
  /** The console owns its own control reader; it exists only while open. */
  consoleTab: E2eeConsoleTab | null;
  setConsoleTab: (tab: E2eeConsoleTab | null, addDevice?: boolean) => void;
  /** Opened through "Add device": the pairing code is shown at once. */
  addDevice: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const recoveryReady = useWorkspaceRecoveryReady(
    consoleTab === null ? undefined : scope.workspaceId,
    scope.accountId
  );
  // The proxy is new on every call; keep one.
  const [updater] = useState(() => getIpcServices()?.updater);
  const RecoverySection = useE2eeRecoverySection();
  // Display names only; the verified ledger still decides which machine rows exist.
  const machines = useAtomValue(getMachineMetaMapAtom);
  const notes = useE2eeDeviceNotes(consoleTab === null ? null : scope.workspaceId);
  const localLabel = useLocalDeviceLabel();
  const joinRequests = useMemberJoinAttention(
    scope.native,
    scope.workspaceId,
    scope.accountId,
    !!scope.state.data?.mayRotate
  );
  const perform = async (work: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    let succeeded = false;
    try {
      await work();
      succeeded = true;
    } catch (cause) {
      setError(cause ?? 'e2ee_management_retry');
    } finally {
      try {
        await scope.state.refetch();
        if (succeeded && scope.accountId && scope.workspaceId)
          notifyE2eeLedgerChanged(scope.accountId, scope.workspaceId);
      } finally {
        setBusy(false);
      }
    }
  };
  const panelState = {
    state: scope.state.data,
    busy,
    error: error ?? scope.state.error,
  };
  const retry = () => {
    void perform(async () => {
      if (scope.workspaceId) await scope.native?.refresh(scope.workspaceId);
    });
  };
  const update = () => {
    void perform(async () => {
      if (!scope.native?.updateKeys) throw new Error('e2ee_management_unauthorized');
      await scope.native.updateKeys(scope.workspaceId!);
    });
  };
  return (
    <>
      {children(
        <E2eeSecurityPanel
          {...panelState}
          joinRequests={joinRequests}
          onOpenConsole={
            scope.workspaceId
              ? (tab) => setConsoleTab(tab ?? 'overview', tab === 'devices')
              : undefined
          }
          onRetry={retry}
          onUpdate={update}
        />
      )}
      {scope.workspaceId && (
        <Dialog.Root
          open={consoleTab !== null}
          onOpenChange={(open) => {
            if (!open) setConsoleTab(null);
          }}
        >
          <Dialog.Content
            data-testid="e2ee-console-dialog"
            width={1000}
            closeButton={false}
            style={{ height: 'min(760px, calc(100dvh - 64px))', padding: 0 }}
          >
            {consoleTab !== null && (
              <E2eeWorkspaceConsole
                workspaceId={scope.workspaceId}
                presentation="modal"
                initialTab={consoleTab}
                showPairingCode={addDevice}
                onClose={() => setConsoleTab(null)}
                {...(recoveryReady === undefined ? {} : { recoveryReady })}
                {...(updater ? { onCheckForUpdates: () => void updater.checkForUpdates() } : {})}
                sections={
                  <>
                    {(panelState.state?.rotationRequired ||
                      panelState.state?.updatePending ||
                      joinRequests) && (
                      <E2eeConsoleSection tab="overview">
                        <CompactSection>
                          <E2eeAttentionRows
                            {...panelState}
                            joinRequests={joinRequests}
                            onUpdate={update}
                          />
                        </CompactSection>
                      </E2eeConsoleSection>
                    )}
                    <E2eeConsoleSection tab="devices">
                      <E2eeDevicesPanel
                        {...panelState}
                        directory={scope.directory}
                        notes={notes}
                        localLabel={localLabel}
                        machines={machines}
                        onRetry={retry}
                        onUpdate={update}
                        onRevoke={(key, confirmation) =>
                          perform(async () => {
                            if (!scope.native?.revokeDevice)
                              throw new Error('e2ee_management_unauthorized');
                            await scope.native.revokeDevice(scope.workspaceId!, key, confirmation);
                          })
                        }
                        {...(scope.native?.revokeDeviceAndRotate
                          ? {
                              onRevokeAndRotate: (key: string) =>
                                perform(() =>
                                  scope.native!.revokeDeviceAndRotate!(scope.workspaceId!, key)
                                ),
                            }
                          : {})}
                      />
                    </E2eeConsoleSection>
                    {RecoverySection && (
                      <E2eeConsoleSection tab="recovery">
                        {/* Remount per account: no plan, failure, retry or dialog state crosses accounts. */}
                        <RecoverySection key={scope.accountId ?? ''} accountId={scope.accountId} />
                      </E2eeConsoleSection>
                    )}
                  </>
                }
              />
            )}
          </Dialog.Content>
        </Dialog.Root>
      )}
    </>
  );
}

/** Workspace General (`workspace`) or Members (`members`); both keep the encryption console. */
export function WorkspaceSettings({
  surface = 'workspace',
}: {
  surface?: 'workspace' | 'members';
}) {
  const scope = useSecurityState();
  const key = `${scope.accountId}:${scope.workspaceId}`;
  // Keyed by account and workspace: an open console never carries over to another one.
  const [open, setOpen] = useState<{
    key: string;
    tab: E2eeConsoleTab;
    addDevice: boolean;
  } | null>(null);
  const consoleTab = open?.key === key ? open.tab : null;
  const setConsoleTab = (tab: E2eeConsoleTab | null, addDevice = false) =>
    setOpen(tab ? { key, tab, addDevice } : null);
  // An encrypted workspace keeps the ordinary General page (name, icon, members,
  // danger zone). Encryption management lives in the console the entry card opens.
  return scope.encrypted ? (
    <SecuritySettings
      key={key}
      scope={scope}
      consoleTab={consoleTab}
      setConsoleTab={setConsoleTab}
      addDevice={open?.key === key && open.addDevice}
    >
      {(panel) => (
        <AccountSettingsComponent
          surface={surface}
          encryptedTeamManagement={false}
          onOpenEncryptionConsole={scope.workspaceId ? () => setConsoleTab('members') : undefined}
          workspaceSecuritySlot={panel}
        />
      )}
    </SecuritySettings>
  ) : (
    <AccountSettingsComponent surface={surface} />
  );
}
