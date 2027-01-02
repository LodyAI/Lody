import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAtomValue } from 'jotai';
import { toast } from '@/lib/toast';
import {
  type LocalProjectControlRequest,
  type LocalProjectControlResponse,
  type LocalProjectId,
  type MachineId,
} from '@lody/shared';
import { currentWorkspaceIdAtom, userAtom } from '@/atoms';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useEnsureCloudMachineAwake } from '@/hooks/use-ensure-cloud-machine-awake';
import { useWorkspaceSecurityContext } from '@/hooks/use-machine-access';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useOnlineMachineIds } from '@/hooks/use-machine-online-status';
import { useIsMobile } from '@/hooks/use-mobile';
import { useOrganization } from '@/hooks/useOrganization';
import { prepareAndWriteLocalProject } from '@/lib/local-project-import';
import { getLocalProjectVisibilityKey } from '@/lib/visible-local-project-index';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { useLocalAgentOffMachineId } from '@/hooks/use-enable-local-agent';
import {
  AddLocalProjectDialog,
  type AddLocalProjectDialogProps,
  type RemoteDirectoryOpResult,
  type RemoteDirectoryOps,
  type RemoteDirectoryPickerMachine,
} from './add-local-project-dialog';
import { buildAddLocalProjectMachineOptions } from './local-project-machine-options';
import { canAddProjectsToPickerMachine } from './use-remote-directory-picker';
import { useSystemFolderPicker } from './use-system-folder-picker';

function normalizeResponse<T>(
  response: LocalProjectControlResponse | null,
  expectedType: string,
  messages: { timeout: string; unexpected: string }
): RemoteDirectoryOpResult<T> {
  if (!response) {
    return { ok: false, errorCode: 'timeout', message: messages.timeout };
  }
  if (!response.ok) {
    return { ok: false, errorCode: response.error, message: response.message };
  }
  if (response.type !== expectedType) {
    console.warn(`Unexpected local project response: ${response.type} (expected ${expectedType})`);
    return { ok: false, message: messages.unexpected };
  }
  // Result shape is validated on the wire by the RPC client's zod schema and is
  // discriminated by `type`, so the cast is safe at this boundary.
  return { ok: true, value: response.result as T };
}

/**
 * Workspace-visible machines annotated with whether the current user may add
 * folders to them. Ownership is a UI-only control today: teammate rows remain
 * visible for context, but the picker never sends browse or add RPCs for them.
 * Workspace Machine RPC does not authenticate a caller-supplied user id, so
 * this guard must not be described as defense-in-depth. Exported on its own so
 * surfaces that need the addable set without the picker's RPC wiring (the
 * Projects settings page) resolve it through the same rule as the dialog.
 */
export function useAddLocalProjectMachines(): {
  machines: RemoteDirectoryPickerMachine[];
  machinesLoading: boolean;
} {
  const currentUserId = useAtomValue(userAtom)?.id ?? null;
  const localMachineId = useAtomValue(localMachineIdAtom);
  const localAgentOffMachineId = useLocalAgentOffMachineId();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom);
  const security = useWorkspaceSecurityContext(currentWorkspaceId ?? runtime?.workspaceId);
  const { activeOrganization } = useOrganization();
  const { machines: visibleMachines, accessByMachineId } = useVisibleMachineMetas();
  const onlineMachineIds = useOnlineMachineIds();
  const ownerNameByUserId = useMemo(() => {
    const names = new Map<string, string>();
    for (const member of activeOrganization?.members ?? []) {
      names.set(member.userId, member.user?.name || member.user?.email || member.userId);
    }
    return names;
  }, [activeOrganization?.members]);

  const machines = useMemo<RemoteDirectoryPickerMachine[]>(
    () =>
      buildAddLocalProjectMachineOptions({
        visibleMachines,
        accessByMachineId,
        onlineMachineIds,
        localMachineId,
        localAgentOffMachineId,
        currentUserId,
        security,
        ownerNameByUserId,
      }),
    [
      visibleMachines,
      accessByMachineId,
      onlineMachineIds,
      localMachineId,
      localAgentOffMachineId,
      currentUserId,
      security,
      ownerNameByUserId,
    ]
  );

  return { machines, machinesLoading: currentUserId === null };
}

/**
 * Pairs the addable machine list with the RPC-backed directory operations for
 * the picker. Kept as a hook so the pure `AddLocalProjectDialog` stays
 * Storybook-friendly with injected fakes.
 */
export function useAddLocalProjectController(
  onProjectAdded?: AddLocalProjectDialogProps['onAdded'],
  onProjectLocated?: (info: { machineId: MachineId; localProjectId: LocalProjectId }) => void,
  selectProject?: RemoteDirectoryOps['addProject']
) {
  const { t } = useTranslation();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const { activeOrganization } = useOrganization();
  const { machines, machinesLoading } = useAddLocalProjectMachines();
  const ensureCloudMachineAwake = useEnsureCloudMachineAwake();
  const { openSettings } = useOpenSettings();

  const ops = useMemo<RemoteDirectoryOps>(() => {
    const timeoutMessage = t('localProjects.add.timeout', 'The machine did not respond in time.');
    const unexpectedMessage = t(
      'localProjects.add.unexpectedResponse',
      'The machine sent an unexpected response. Update Lody on that machine and try again.'
    );
    const requestControl = async <T,>(
      buildRequest: (activeRuntime: NonNullable<typeof runtime>) => LocalProjectControlRequest,
      expectedType: LocalProjectControlResponse['type'],
      options: { timeoutMs: number; missingRuntimeErrorCode: 'timeout' | 'daemon_unavailable' }
    ): Promise<RemoteDirectoryOpResult<T>> => {
      if (!runtime) {
        return { ok: false, errorCode: options.missingRuntimeErrorCode, message: timeoutMessage };
      }
      const request = buildRequest(runtime);
      await ensureCloudMachineAwake(request.machineId, { reason: 'send', skipIfRealOnline: true });
      return normalizeResponse<T>(
        await runtime.requestLocalProjectControl(request, { timeoutMs: options.timeoutMs }),
        expectedType,
        { timeout: timeoutMessage, unexpected: unexpectedMessage }
      );
    };
    return {
      listRoots: (machineId) =>
        requestControl(
          () => ({ type: 'local-project/list-roots', machineId }),
          'local-project/list-roots',
          { timeoutMs: 15_000, missingRuntimeErrorCode: 'timeout' }
        ),
      browseDir: (machineId, args) =>
        requestControl(
          (activeRuntime) => ({
            type: 'local-project/browse-dir',
            machineId,
            workspaceId: activeRuntime.workspaceId,
            absolutePath: args.absolutePath,
            cursor: args.cursor,
          }),
          'local-project/browse-dir',
          { timeoutMs: 30_000, missingRuntimeErrorCode: 'timeout' }
        ),
      createDirectory: (machineId, args) =>
        requestControl(
          (activeRuntime) => ({
            type: 'local-project/create-directory',
            machineId,
            workspaceId: activeRuntime.workspaceId,
            parentPath: args.parentPath,
            name: args.name,
          }),
          'local-project/create-directory',
          { timeoutMs: 30_000, missingRuntimeErrorCode: 'daemon_unavailable' }
        ),
      addProject: selectProject
        ? async (machineId, args) => {
            await ensureCloudMachineAwake(machineId, { reason: 'send', skipIfRealOnline: true });
            return selectProject(machineId, args);
          }
        : async (machineId, args) => {
            if (!runtime) {
              return { ok: false, errorCode: 'timeout', message: timeoutMessage };
            }
            await ensureCloudMachineAwake(machineId, { reason: 'send', skipIfRealOnline: true });
            try {
              return {
                ok: true,
                value: await prepareAndWriteLocalProject({
                  runtime,
                  machineId,
                  rootPath: args.rootPath,
                  timeoutMessage,
                }),
              };
            } catch (error) {
              return { ok: false, message: error instanceof Error ? error.message : String(error) };
            }
          },
    };
  }, [ensureCloudMachineAwake, runtime, t, selectProject]);

  const onAdded = useCallback<AddLocalProjectDialogProps['onAdded']>(
    (info) => {
      const sharedWorkspace = (activeOrganization?.members.length ?? 0) > 1;
      const isSharedCloudMachine =
        machines.find((m) => m.id === info.machineId)?.ownership.kind === 'workspace_cloud';
      toast.success(t('localProjects.add.addedToast', 'Added “{{name}}”', { name: info.name }), {
        description: sharedWorkspace
          ? isSharedCloudMachine
            ? t(
                'localProjects.add.sharedByDefaultOnCloudMachine',
                'Available to all workspace members on this cloud machine.'
              )
            : t(
                'localProjects.add.privateByDefault',
                'This project is private by default. Open project settings when you are ready to share it with the team.'
              )
          : undefined,
        action:
          sharedWorkspace && !isSharedCloudMachine
            ? {
                label: t('localProjects.add.openProjectSettings', 'Open project settings'),
                onClick: () =>
                  openSettings('projects', {
                    machineId: info.machineId,
                    projectKey: getLocalProjectVisibilityKey(info.machineId, info.localProjectId),
                  }),
              }
            : undefined,
      });
      onProjectAdded?.(info);
    },
    [activeOrganization?.members.length, machines, onProjectAdded, openSettings, t]
  );

  const onLocateRegistered = useCallback<
    NonNullable<AddLocalProjectDialogProps['onLocateRegistered']>
  >(
    (machineId, localProjectId) => {
      toast.info(
        t('localProjects.add.alreadyAdded', 'This folder is already a project in this workspace.')
      );
      onProjectLocated?.({ machineId, localProjectId });
    },
    [onProjectLocated, t]
  );

  return {
    machines,
    machinesLoading,
    ops,
    onAdded,
    onLocateRegistered,
  };
}

export interface AddLocalProjectDialogContainerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialMachineId?: MachineId | null;
  onAdded?: AddLocalProjectDialogProps['onAdded'];
  onLocated?: (info: { machineId: MachineId; localProjectId: LocalProjectId }) => void;
}

/**
 * Where adding a folder starts: in the operating system's own dialog when the
 * folder can only be on this computer, in the picker otherwise.
 */
export function resolveAddFolderRoute({
  machines,
  initialMachineId,
  systemMachineId,
}: {
  machines: readonly RemoteDirectoryPickerMachine[];
  initialMachineId?: MachineId | null;
  systemMachineId: MachineId | null;
}): 'system' | 'dialog' {
  if (!systemMachineId) return 'dialog';
  if (initialMachineId) return initialMachineId === systemMachineId ? 'system' : 'dialog';
  const addable = machines.filter((machine) => canAddProjectsToPickerMachine(machine));
  return addable.length === 1 && addable[0]?.id === systemMachineId ? 'system' : 'dialog';
}

export function AddLocalProjectDialogContainer({
  open,
  onOpenChange,
  initialMachineId,
  onAdded,
  onLocated,
}: AddLocalProjectDialogContainerProps) {
  const isMobile = useIsMobile();
  const controller = useAddLocalProjectController(onAdded, onLocated);
  const { machines, machinesLoading } = controller;
  const systemPicker = useSystemFolderPicker({
    addProject: controller.ops.addProject,
    onAdded: controller.onAdded,
    onLocateRegistered: controller.onLocateRegistered,
  });

  // Settled once per opening, when the machines are known, so a machine that
  // comes online later never swaps one dialog for the other.
  const [route, setRoute] = useState<'system' | 'dialog' | null>(null);
  if (!open && route !== null) setRoute(null);
  if (open && route === null && !machinesLoading) {
    setRoute(
      resolveAddFolderRoute({
        machines,
        initialMachineId,
        systemMachineId: systemPicker?.machineId ?? null,
      })
    );
  }
  useEffect(() => {
    if (route !== 'system') return;
    onOpenChange(false);
    systemPicker?.open();
    // Only the routing decision opens the dialog; `open` ignores a repeat.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [route]);

  return (
    <AddLocalProjectDialog
      open={open && route !== 'system'}
      onOpenChange={onOpenChange}
      isMobile={isMobile}
      machines={machines}
      machinesLoading={machinesLoading}
      initialMachineId={initialMachineId}
      systemPicker={systemPicker}
      ops={controller.ops}
      onAdded={controller.onAdded}
      onLocateRegistered={controller.onLocateRegistered}
    />
  );
}
