import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { getServerNow, type MachineId, type MachinePairingStatus } from '@lody/shared';
import type { CloudMachineSummary } from '@lody/cloud-api';
import { useCloudAction, useCloudMutation, useCloudQuery, usePlatform } from '@lody/platform/react';
import { activeWorkspaceRuntimeAtom, authTokenAtom } from '@/atoms/runtime';
import { useResolvedWorkspaceScope } from '@/hooks/use-resolved-workspace-scope';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { useOrganization } from '@/hooks/useOrganization';
import { useMySessionScope } from '@/hooks/use-visible-session-metas';
import { useWorkspaceCloudMachines } from '@/hooks/use-workspace-cloud-machines';
import { useAppCapability } from '@/lib/app-platform';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { createMachinePairing } from '@/lib/cli-api-key';
import { buildDaemonInstallCommands } from '@/lib/daemon-installation';
import { selectWorkspaceCloudMachines } from '@/lib/cloud-machines';
import { canManageAllMachines } from '@/lib/machine-deletion';
import { toast } from '@/lib/toast';
import { useCloudMachineCreateEntry } from '@/components/settings/cloud-machine-create-dialog';
import {
  E2eeRemoteMachinePairingDialog,
  hasE2eeRemoteMachinePairing,
} from '@/components/pages/e2ee-remote-machine-pairing';
import { MachinePairingDialog, type PairingMethod } from './machine-pairing-dialog';

type MachinePairingRequest = {
  requestId: string;
  command: string;
  windowsCommand: string;
  expiresAt: number;
};

/** Why this surface cannot start a machine connection; `null` when it can. */
export type MachinePairingUnavailableReason = 'local_only' | 'e2ee_unsupported';

/**
 * A pending or claimed request still has a machine on the other end of its
 * command, so "Add machine" reopens it. A finished one (registered, expired or
 * cancelled) is spent: reopening it would show the previous machine's result
 * instead of a fresh one-time command for the next machine.
 */
export function canResumeMachinePairing(
  status: MachinePairingStatus | null,
  expiresAt: number | null,
  now: number
): boolean {
  if (status === 'claimed') return true;
  return status === 'pending' && (expiresAt === null || expiresAt > now);
}

export type MachinePairingFlow = {
  /** `null` when "Add machine" can open the connection dialog here. */
  unavailableReason: MachinePairingUnavailableReason | null;
  open: (defaultTab?: PairingMethod) => void;
  /** Render once; it is the Connect machine dialog for this workspace mode. */
  dialog: ReactNode;
  requestId: string | null;
  status: MachinePairingStatus | null;
  pairedMachineId: MachineId | undefined;
};

/**
 * The one "Connect a machine" flow shared by the new-chat machine menu and
 * Settings → Machines: one-time pairing request, live status, cancel, the
 * connected toast, and the encrypted-workspace pairing dialog.
 */
export function useMachinePairingFlow({
  showPrivateByDefaultHint,
  onCloudMachineProvisioned,
}: {
  showPrivateByDefaultHint: boolean;
  /** Called after a cloud machine is created from the Cloud tab. */
  onCloudMachineProvisioned?: (machine: CloudMachineSummary) => void;
}): MachinePairingFlow {
  const { t } = useTranslation();
  const { openSettings } = useOpenSettings();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const isE2eeWorkspace = runtime?.contentMode === 'e2ee';
  const nativeE2ee = usePlatform().e2eeWorkspaces?.runtime;
  const remoteMachinesAvailable = useAppCapability('remoteMachines');
  const authToken = useAtomValue(authTokenAtom);
  const { workspaceId } = useResolvedWorkspaceScope();
  const { activeOrganization } = useOrganization();
  const { currentUserId: myAccountId } = useMySessionScope();

  const [dialogOpen, setDialogOpen] = useState(false);
  const [defaultTab, setDefaultTab] = useState<PairingMethod | undefined>(undefined);
  const [e2eeDialogOpen, setE2eeDialogOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [pairing, setPairing] = useState<MachinePairingRequest | null>(null);
  const successNotifiedRef = useRef<string | null>(null);
  const createAttemptRef = useRef(0);

  const { machines: cloudMachines } = useWorkspaceCloudMachines();
  const { access: cloudMachineWorkspaceAccess } = useCloudMachineCreateEntry({
    enabled: dialogOpen,
  });
  const startProvisionCloudMachine = useCloudAction(cloudOperations.cloudMachines.startProvision);
  const removeCloudMachine = useCloudAction(cloudOperations.cloudMachines.remove);
  const observed = useCloudQuery(
    cloudOperations.machinePairing.getRequest,
    !isE2eeWorkspace && pairing ? { requestId: pairing.requestId } : 'skip'
  );
  const cancelRequest = useCloudMutation(cloudOperations.machinePairing.cancelRequest);
  const status: MachinePairingStatus | null =
    observed === null ? 'expired' : (observed?.status ?? (pairing ? 'pending' : null));
  const pairedMachineId = observed?.machineId as MachineId | undefined;

  const e2eeRuntime =
    isE2eeWorkspace && workspaceId && hasE2eeRemoteMachinePairing(nativeE2ee) ? nativeE2ee : null;
  const unavailableReason: MachinePairingUnavailableReason | null = isE2eeWorkspace
    ? e2eeRuntime
      ? null
      : 'e2ee_unsupported'
    : remoteMachinesAvailable
      ? null
      : 'local_only';

  useEffect(() => {
    setE2eeDialogOpen(false);
  }, [workspaceId, isE2eeWorkspace]);

  const createNew = useCallback(async () => {
    if (isE2eeWorkspace) return;
    const attempt = ++createAttemptRef.current;
    setDialogOpen(true);
    setCreating(true);
    setCreateError(null);
    setPairing(null);
    successNotifiedRef.current = null;
    if (!authToken || !workspaceId) {
      setCreating(false);
      setCreateError('missing_context');
      return;
    }
    let result: Awaited<ReturnType<typeof createMachinePairing>>;
    try {
      result = await createMachinePairing({ sessionToken: authToken, workspaceId });
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (attempt !== createAttemptRef.current) return;
    setCreating(false);
    if (!result.ok) {
      setCreateError(result.error);
      return;
    }
    setPairing({
      requestId: result.value.request.id,
      ...buildDaemonInstallCommands({ auth: result.value.token }),
      expiresAt: result.value.request.expiresAt,
    });
  }, [authToken, isE2eeWorkspace, workspaceId]);

  const open = useCallback(
    (requestedTab?: PairingMethod) => {
      if (isE2eeWorkspace) {
        if (e2eeRuntime) setE2eeDialogOpen(true);
        return;
      }
      setDefaultTab(requestedTab);
      if (pairing && canResumeMachinePairing(status, pairing.expiresAt, getServerNow())) {
        setDialogOpen(true);
        return;
      }
      void createNew();
    },
    [createNew, e2eeRuntime, isE2eeWorkspace, pairing, status]
  );

  useEffect(() => {
    if (observed?.status !== 'registered' || dialogOpen || successNotifiedRef.current === observed.id)
      return;
    successNotifiedRef.current = observed.id;
    toast.success(
      t('machinePairing.connectedToast', '{{machine}} connected successfully.', {
        machine: observed.machineName ?? t('chat.machineSelector.placeholder', 'Machine'),
      }),
      {
        description: showPrivateByDefaultHint
          ? t(
              'machinePairing.privateByDefault',
              'This machine is private by default. Share it from device settings when teammates should be able to use it.'
            )
          : undefined,
        action: showPrivateByDefaultHint
          ? {
              label: t('machinePairing.openDeviceSettings', 'Open device settings'),
              onClick: () => openSettings('machines', { machineId: pairedMachineId }),
            }
          : undefined,
      }
    );
  }, [dialogOpen, observed, openSettings, pairedMachineId, showPrivateByDefaultHint, t]);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      setDialogOpen(nextOpen);
      if (nextOpen) return;
      setDefaultTab(undefined);
      if (pairing && (status === 'registered' || status === 'cancelled' || status === 'expired')) {
        setPairing(null);
      }
    },
    [pairing, status]
  );

  const dialog = isE2eeWorkspace ? (
    e2eeRuntime && workspaceId ? (
      <E2eeRemoteMachinePairingDialog
        key={workspaceId}
        open={e2eeDialogOpen}
        onOpenChange={setE2eeDialogOpen}
        workspaceId={workspaceId}
        runtime={e2eeRuntime}
      />
    ) : null
  ) : (
    <MachinePairingDialog
      open={dialogOpen}
      onOpenChange={handleOpenChange}
      defaultTab={defaultTab}
      requestId={pairing?.requestId ?? null}
      status={status}
      machineId={pairedMachineId}
      machineName={observed?.machineName}
      command={status === 'pending' ? (pairing?.command ?? null) : null}
      windowsCommand={status === 'pending' ? (pairing?.windowsCommand ?? null) : null}
      expiresAt={pairing?.expiresAt ?? null}
      creating={creating}
      createError={createError}
      onRetry={() => void createNew()}
      onCancelRequest={async () => {
        if (!pairing) return;
        await cancelRequest({ requestId: pairing.requestId });
      }}
      onConfigureAgents={() => openSettings('agents', { machineId: pairedMachineId })}
      cloudMachineProvision={
        workspaceId && cloudMachineWorkspaceAccess
          ? {
              access: cloudMachineWorkspaceAccess,
              cloudMachines,
              onProvision: async ({ displayName, shape }) => {
                const result = await startProvisionCloudMachine({
                  workspaceId,
                  displayName,
                  shape,
                });
                onCloudMachineProvisioned?.(result.machine);
                if (pairing) {
                  void cancelRequest({ requestId: pairing.requestId }).catch(() => {});
                }
                return result.machine;
              },
              onRemove: canManageAllMachines(myAccountId, activeOrganization?.members ?? [])
                ? async (lodyMachineId) => {
                    await removeCloudMachine({ workspaceId, lodyMachineId });
                  }
                : undefined,
              onOpenMachineSettings: (targetMachineId) => {
                const selectedCloud = selectWorkspaceCloudMachines(cloudMachines);
                const fallbackId =
                  targetMachineId ??
                  selectedCloud.primaryProvisioning?.lodyMachineId ??
                  selectedCloud.primaryReady?.lodyMachineId ??
                  selectedCloud.primaryFailed?.lodyMachineId;
                openSettings(
                  'machines',
                  fallbackId ? { machineId: fallbackId as MachineId } : undefined
                );
              },
              onConfigureAgents: (newMachineId) => {
                openSettings('agents', { machineId: newMachineId as MachineId });
              },
            }
          : null
      }
    />
  );

  return {
    unavailableReason,
    open,
    dialog,
    requestId: pairing?.requestId ?? null,
    status: pairing ? status : null,
    pairedMachineId,
  };
}
