import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { atom, useAtom, useAtomValue, useStore } from 'jotai';
import { useTranslation } from 'react-i18next';
import { getServerNow, type MachineId, type MachinePairingStatus } from '@lody/shared';
import { useCloudAction, useCloudMutation, useCloudQuery, usePlatform } from '@lody/platform/react';
import { activeWorkspaceRuntimeAtom, authTokenAtom } from '@/atoms/runtime';
import { requestMachinePairingDialogAtom, rustDaemonDeveloperGateAtom } from '@/atoms/settings';
import { useResolvedWorkspaceScope } from '@/hooks/use-resolved-workspace-scope';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { useOrganization } from '@/hooks/useOrganization';
import { useLegacyWorkspaceQueryStatus } from '@/hooks/use-workspace-feature';
import { useWorkspaceCloudMachines } from '@/hooks/use-workspace-cloud-machines';
import { useAppCapability } from '@/lib/app-platform';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { createMachinePairing } from '@/lib/cli-api-key';
import { buildDaemonInstallCommands } from '@/lib/daemon-installation';
import { selectWorkspaceCloudMachines } from '@/lib/cloud-machines';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { canManageAllMachines } from '@/lib/machine-deletion';
import { shouldShowSessionSharing } from '@/lib/session-sharing';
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

type ObservedMachinePairing = {
  requestId: string;
  status: MachinePairingStatus;
  machineId?: string;
  machineName?: string;
};

/** One account's pairing in one workspace, shared by every "Add machine" entry. */
type MachinePairingScopeState = {
  request: MachinePairingRequest | null;
  observed: ObservedMachinePairing | null;
  creating: boolean;
  createError: string | null;
  createAttempt: number;
  dialogOpen: boolean;
  defaultTab: PairingMethod | undefined;
  e2eeDialogOpen: boolean;
  /** The registered request whose success the user has already seen. */
  acknowledgedRequestId: string | null;
  /** Bumped per cloud machine created from the dialog's Cloud tab. */
  provisionedCloudMachine: { seq: number; lodyMachineId: string } | null;
};

const EMPTY_SCOPE_STATE: MachinePairingScopeState = {
  request: null,
  observed: null,
  creating: false,
  createError: null,
  createAttempt: 0,
  dialogOpen: false,
  defaultTab: undefined,
  e2eeDialogOpen: false,
  acknowledgedRequestId: null,
  provisionedCloudMachine: null,
};

/**
 * Pairing requests by `account:workspace`. Owned above chat landing and the
 * Settings modal so either surface can open, resume or close the same request;
 * a key never reads another workspace's request.
 */
export const machinePairingStatesAtom = atom<Record<string, MachinePairingScopeState>>({});

const updateScopeAtom = atom(
  null,
  (
    get,
    set,
    key: string,
    update: (state: MachinePairingScopeState) => Partial<MachinePairingScopeState>
  ) => {
    const states = get(machinePairingStatesAtom);
    const current = states[key] ?? EMPTY_SCOPE_STATE;
    set(machinePairingStatesAtom, { ...states, [key]: { ...current, ...update(current) } });
  }
);

function resolveStatus(state: MachinePairingScopeState | undefined): MachinePairingStatus | null {
  if (!state?.request) return null;
  return state.observed?.requestId === state.request.requestId ? state.observed.status : 'pending';
}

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

function useMachinePairingScope() {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const isE2eeWorkspace = runtime?.contentMode === 'e2ee';
  const protectedMemberRoleSource = isE2eeWorkspace ? runtime?.protectedMemberRole : undefined;
  const subscribeProtectedRole = useCallback(
    (listener: () => void) => protectedMemberRoleSource?.subscribe(listener) ?? (() => undefined),
    [protectedMemberRoleSource]
  );
  const getProtectedRole = useCallback(
    () => protectedMemberRoleSource?.get() ?? null,
    [protectedMemberRoleSource]
  );
  const protectedMemberRole = useSyncExternalStore(
    subscribeProtectedRole,
    getProtectedRole,
    getProtectedRole
  );
  const nativeE2ee = usePlatform().e2eeWorkspaces?.runtime;
  const remoteMachinesAvailable = useAppCapability('remoteMachines');
  const { workspaceId } = useResolvedWorkspaceScope();
  const accountId = useWorkspaceLocalAccountId();
  const key = workspaceId ? `${accountId ?? ''}:${workspaceId}` : null;
  const isE2eeGuest = isE2eeWorkspace && protectedMemberRole === 'guest';
  const e2eeRuntime =
    isE2eeWorkspace && !isE2eeGuest && workspaceId && hasE2eeRemoteMachinePairing(nativeE2ee)
      ? nativeE2ee
      : null;
  const unavailableReason: MachinePairingUnavailableReason | null = isE2eeWorkspace
    ? e2eeRuntime
      ? null
      : 'e2ee_unsupported'
    : remoteMachinesAvailable
      ? null
      : 'local_only';
  return {
    key,
    workspaceId,
    accountId,
    isE2eeWorkspace,
    isE2eeGuest,
    e2eeRuntime,
    unavailableReason,
  };
}

function useStartMachinePairingRequest() {
  const store = useStore();
  const authToken = useAtomValue(authTokenAtom);
  return useCallback(
    async (key: string, workspaceId: string, defaultTab?: PairingMethod) => {
      const update = (
        patch: (state: MachinePairingScopeState) => Partial<MachinePairingScopeState>
      ) => store.set(updateScopeAtom, key, patch);
      const attempt = (store.get(machinePairingStatesAtom)[key]?.createAttempt ?? 0) + 1;
      update(() => ({
        dialogOpen: true,
        defaultTab,
        creating: true,
        createError: null,
        createAttempt: attempt,
        request: null,
        observed: null,
      }));
      if (!authToken) {
        update(() => ({ creating: false, createError: 'missing_context' }));
        return;
      }
      let result: Awaited<ReturnType<typeof createMachinePairing>>;
      try {
        result = await createMachinePairing({ sessionToken: authToken, workspaceId });
      } catch (error) {
        result = { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      if (store.get(machinePairingStatesAtom)[key]?.createAttempt !== attempt) return;
      if (!result.ok) {
        const error = result.error;
        update(() => ({ creating: false, createError: error }));
        return;
      }
      const { request, token } = result.value;
      update(() => ({
        creating: false,
        request: {
          requestId: request.id,
          ...buildDaemonInstallCommands({
            auth: token,
            rustDaemon: store.get(rustDaemonDeveloperGateAtom),
          }),
          expiresAt: request.expiresAt,
        },
      }));
    },
    [authToken, store]
  );
}

export type MachinePairingEntry = {
  /** `null` when "Add machine" can open the connection dialog here. */
  unavailableReason: MachinePairingUnavailableReason | null;
  open: (defaultTab?: PairingMethod) => void;
  requestId: string | null;
  status: MachinePairingStatus | null;
  pairedMachineId: MachineId | undefined;
  provisionedCloudMachine: { seq: number; lodyMachineId: string } | null;
};

/**
 * An "Add machine" entry point (new-chat machine menu, Settings → Machines).
 * The request and its dialog belong to `MachinePairingHost`.
 */
export function useMachinePairingEntry(): MachinePairingEntry {
  const store = useStore();
  const { key, workspaceId, isE2eeWorkspace, e2eeRuntime, unavailableReason } =
    useMachinePairingScope();
  const states = useAtomValue(machinePairingStatesAtom);
  const state = key ? states[key] : undefined;
  const startRequest = useStartMachinePairingRequest();

  const open = useCallback(
    (defaultTab?: PairingMethod) => {
      if (!key || !workspaceId) return;
      if (isE2eeWorkspace) {
        if (e2eeRuntime) store.set(updateScopeAtom, key, () => ({ e2eeDialogOpen: true }));
        return;
      }
      const current = store.get(machinePairingStatesAtom)[key];
      if (
        current?.request &&
        canResumeMachinePairing(resolveStatus(current), current.request.expiresAt, getServerNow())
      ) {
        store.set(updateScopeAtom, key, () => ({ dialogOpen: true, defaultTab }));
        return;
      }
      void startRequest(key, workspaceId, defaultTab);
    },
    [e2eeRuntime, isE2eeWorkspace, key, startRequest, store, workspaceId]
  );

  const status = resolveStatus(state);
  return {
    unavailableReason,
    open,
    requestId: state?.request?.requestId ?? null,
    status,
    pairedMachineId:
      status === 'registered' ? (state?.observed?.machineId as MachineId | undefined) : undefined,
    provisionedCloudMachine: state?.provisionedCloudMachine ?? null,
  };
}

/**
 * Selects the machine a pairing request registered, once, in a surface that
 * was open while it connected. A request that had already registered when the
 * surface mounted belongs to an earlier choice: re-selecting it would override
 * whatever the user picked since and drop that draft's project.
 */
export function usePairedMachineAutoSelect(
  entry: Pick<MachinePairingEntry, 'requestId' | 'status' | 'pairedMachineId'>,
  isSelectable: (machineId: MachineId) => boolean,
  select: (machineId: MachineId) => void
): void {
  const { requestId, status, pairedMachineId } = entry;
  const handledRequestIdRef = useRef(status === 'registered' ? requestId : null);
  useEffect(() => {
    if (
      !requestId ||
      !pairedMachineId ||
      status !== 'registered' ||
      handledRequestIdRef.current === requestId ||
      !isSelectable(pairedMachineId)
    )
      return;
    handledRequestIdRef.current = requestId;
    select(pairedMachineId);
  }, [isSelectable, pairedMachineId, requestId, select, status]);
}

/**
 * Workspace-singleton owner of the Connect machine flow, mounted once in
 * `AuthenticatedWorkspaceContent`: it watches the open request, raises the
 * connected toast after the dialog is closed, and renders the dialog. It is a
 * leaf, so request changes never re-render layout.
 */
export function MachinePairingHost() {
  const { t } = useTranslation();
  const { openSettings } = useOpenSettings();
  const { key, workspaceId, accountId, isE2eeWorkspace, isE2eeGuest, e2eeRuntime } =
    useMachinePairingScope();
  const [states, setStates] = useAtom(machinePairingStatesAtom);
  const state = (key ? states[key] : undefined) ?? EMPTY_SCOPE_STATE;
  const update = useCallback(
    (patch: (state: MachinePairingScopeState) => Partial<MachinePairingScopeState>) => {
      if (!key) return;
      setStates((all) => {
        const current = all[key] ?? EMPTY_SCOPE_STATE;
        return { ...all, [key]: { ...current, ...patch(current) } };
      });
    },
    [key, setStates]
  );
  const startRequest = useStartMachinePairingRequest();
  const entry = useMachinePairingEntry();
  const { activeOrganization } = useOrganization();
  const legacyQueriesEnabled = useLegacyWorkspaceQueryStatus(workspaceId) === 'allowed';
  const showPrivateByDefaultHint =
    legacyQueriesEnabled &&
    shouldShowSessionSharing({
      workspaceId,
      activeWorkspaceId: activeOrganization?.id ?? null,
      memberCount: activeOrganization?.members.length ?? null,
    });

  const request = state.request;
  const observed = useCloudQuery(
    cloudOperations.machinePairing.getRequest,
    !isE2eeWorkspace && request ? { requestId: request.requestId } : 'skip'
  );
  const cancelRequest = useCloudMutation(cloudOperations.machinePairing.cancelRequest);
  const status = resolveStatus(state);
  const pairedMachineId =
    state.observed?.requestId === request?.requestId ? state.observed?.machineId : undefined;

  useEffect(() => {
    if (!request || observed === undefined) return;
    const next: ObservedMachinePairing =
      observed === null
        ? { requestId: request.requestId, status: 'expired' }
        : {
            requestId: request.requestId,
            status: observed.status,
            machineId: observed.machineId,
            machineName: observed.machineName,
          };
    const previous = state.observed;
    if (
      previous?.requestId === next.requestId &&
      previous.status === next.status &&
      previous.machineId === next.machineId &&
      previous.machineName === next.machineName
    )
      return;
    update(() => ({ observed: next }));
  }, [observed, request, state.observed, update]);

  // A dialog left open in one workspace stays closed when that workspace returns.
  const previousKeyRef = useRef(key);
  useEffect(() => {
    const previousKey = previousKeyRef.current;
    previousKeyRef.current = key;
    if (!previousKey || previousKey === key) return;
    setStates((all) =>
      all[previousKey]
        ? {
            ...all,
            [previousKey]: { ...all[previousKey], dialogOpen: false, e2eeDialogOpen: false },
          }
        : all
    );
  }, [key, setStates]);

  const [requestDialog, setRequestDialog] = useAtom(requestMachinePairingDialogAtom);
  const openEntry = entry.open;
  useEffect(() => {
    if (!requestDialog) return;
    setRequestDialog(false);
    openEntry(typeof requestDialog === 'object' ? requestDialog.defaultTab : undefined);
  }, [openEntry, requestDialog, setRequestDialog]);

  const registeredRequestId = status === 'registered' ? (request?.requestId ?? null) : null;
  useEffect(() => {
    if (
      !registeredRequestId ||
      state.dialogOpen ||
      state.acknowledgedRequestId === registeredRequestId
    )
      return;
    update(() => ({ acknowledgedRequestId: registeredRequestId }));
    toast.success(
      t('machinePairing.connectedToast', '{{machine}} connected successfully.', {
        machine: state.observed?.machineName ?? t('chat.machineSelector.placeholder', 'Machine'),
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
              onClick: () =>
                openSettings('machines', { machineId: pairedMachineId as MachineId | undefined }),
            }
          : undefined,
      }
    );
  }, [
    openSettings,
    pairedMachineId,
    registeredRequestId,
    showPrivateByDefaultHint,
    state.acknowledgedRequestId,
    state.dialogOpen,
    state.observed?.machineName,
    t,
    update,
  ]);

  const { machines: cloudMachines } = useWorkspaceCloudMachines();
  const { access: cloudMachineWorkspaceAccess } = useCloudMachineCreateEntry({
    enabled: state.dialogOpen,
  });
  const startProvisionCloudMachine = useCloudAction(cloudOperations.cloudMachines.startProvision);
  const removeCloudMachine = useCloudAction(cloudOperations.cloudMachines.remove);

  if (!key || !workspaceId) return null;
  if (isE2eeWorkspace) {
    return e2eeRuntime && !isE2eeGuest ? (
      <E2eeRemoteMachinePairingDialog
        key={workspaceId}
        open={state.e2eeDialogOpen}
        onOpenChange={(open) => update(() => ({ e2eeDialogOpen: open }))}
        workspaceId={workspaceId}
        runtime={e2eeRuntime}
      />
    ) : null;
  }
  // Mounted only while open: the dialog ticks its expiry clock every second.
  if (!state.dialogOpen) return null;
  return (
    <MachinePairingDialog
      open
      onOpenChange={(open) =>
        update((current) => ({
          dialogOpen: open,
          ...(open
            ? {}
            : {
                defaultTab: undefined,
                // Closing the connected view is the user having seen it.
                acknowledgedRequestId:
                  resolveStatus(current) === 'registered'
                    ? (current.request?.requestId ?? null)
                    : current.acknowledgedRequestId,
              }),
        }))
      }
      defaultTab={state.defaultTab}
      requestId={request?.requestId ?? null}
      status={status}
      machineId={pairedMachineId}
      machineName={state.observed?.machineName}
      command={status === 'pending' ? (request?.command ?? null) : null}
      windowsCommand={status === 'pending' ? (request?.windowsCommand ?? null) : null}
      expiresAt={request?.expiresAt ?? null}
      creating={state.creating}
      createError={state.createError}
      onRetry={() => void startRequest(key, workspaceId, state.defaultTab)}
      onCancelRequest={async () => {
        if (!request) return;
        await cancelRequest({ requestId: request.requestId });
      }}
      onConfigureAgents={() =>
        openSettings('agents', { machineId: pairedMachineId as MachineId | undefined })
      }
      cloudMachineProvision={
        cloudMachineWorkspaceAccess
          ? {
              access: cloudMachineWorkspaceAccess,
              cloudMachines,
              onProvision: async ({ displayName, shape }) => {
                const result = await startProvisionCloudMachine({
                  workspaceId,
                  displayName,
                  shape,
                });
                update((current) => ({
                  provisionedCloudMachine: {
                    seq: (current.provisionedCloudMachine?.seq ?? 0) + 1,
                    lodyMachineId: result.machine.lodyMachineId,
                  },
                }));
                if (request) {
                  void cancelRequest({ requestId: request.requestId }).catch(() => {});
                }
                return result.machine;
              },
              onRemove: canManageAllMachines(accountId, activeOrganization?.members ?? [])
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
}
