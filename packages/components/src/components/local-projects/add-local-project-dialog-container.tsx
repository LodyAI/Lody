import { useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useAtomValue } from 'jotai';
import { toast } from '@/lib/toast';
import {
  type LocalProjectControlResponse,
  type LocalProjectId,
  type MachineId,
} from '@lody/shared';
import { currentWorkspaceIdAtom, userAtom } from '@/atoms';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useEnsureCloudMachineAwake } from '@/hooks/use-ensure-cloud-machine-awake';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useOnlineMachineIds, useRealOnlineMachineIds } from '@/hooks/use-machine-online-status';
import { useIsMobile } from '@/hooks/use-mobile';
import { useOrganization } from '@/hooks/useOrganization';
import { prepareAndWriteLocalProject } from '@/lib/local-project-import';
import { getLocalProjectVisibilityKey } from '@/lib/visible-local-project-index';
import { useOpenSettings } from '@/hooks/use-open-settings';
import {
  AddLocalProjectDialog,
  type AddLocalProjectDialogProps,
  type RemoteDirectoryOpResult,
  type RemoteDirectoryOps,
  type RemoteDirectoryPickerMachine,
} from './add-local-project-dialog';
import { buildAddLocalProjectMachineOptions } from './local-project-machine-options';

function normalizeResponse<T>(
  response: LocalProjectControlResponse | null,
  expectedType: string,
  timeoutMessage: string
): RemoteDirectoryOpResult<T> {
  if (!response) {
    return { ok: false, errorCode: 'timeout', message: timeoutMessage };
  }
  if (!response.ok) {
    return { ok: false, errorCode: response.error, message: response.message };
  }
  if (response.type !== expectedType) {
    return { ok: false, message: `Unexpected response: ${response.type}` };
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
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom);
  const workspaceId =
    runtime?.contentMode === 'e2ee' ? null : (currentWorkspaceId ?? runtime?.workspaceId ?? null);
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
        currentUserId,
        workspaceId,
        ownerNameByUserId,
      }),
    [
      visibleMachines,
      accessByMachineId,
      onlineMachineIds,
      localMachineId,
      currentUserId,
      workspaceId,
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
  const realOnlineMachineIds = useRealOnlineMachineIds();
  const realOnlineMachineIdsRef = useRef(realOnlineMachineIds);
  realOnlineMachineIdsRef.current = realOnlineMachineIds;
  const { openSettings } = useOpenSettings();

  const ops = useMemo<RemoteDirectoryOps>(() => {
    const timeoutMessage = t('localProjects.add.timeout', 'The machine did not respond in time.');
    const ensureReachable = async (machineId: MachineId) => {
      if (!realOnlineMachineIdsRef.current.has(machineId)) {
        await ensureCloudMachineAwake(machineId, { reason: 'send' });
      }
    };
    return {
      listRoots: async (machineId) => {
        await ensureReachable(machineId);
        return normalizeResponse(
          (await runtime?.requestLocalProjectControl(
            { type: 'local-project/list-roots', machineId },
            { timeoutMs: 15_000 }
          )) ?? null,
          'local-project/list-roots',
          timeoutMessage
        );
      },
      browseDir: async (machineId, args) => {
        await ensureReachable(machineId);
        return normalizeResponse(
          (await runtime?.requestLocalProjectControl(
            {
              type: 'local-project/browse-dir',
              machineId,
              workspaceId: runtime?.workspaceId,
              absolutePath: args.absolutePath,
              cursor: args.cursor,
            },
            { timeoutMs: 30_000 }
          )) ?? null,
          'local-project/browse-dir',
          timeoutMessage
        );
      },
      createDirectory: async (machineId, args) => {
        if (!runtime)
          return { ok: false, errorCode: 'daemon_unavailable', message: timeoutMessage };
        await ensureReachable(machineId);
        return normalizeResponse(
          await runtime.requestLocalProjectControl(
            {
              type: 'local-project/create-directory',
              machineId,
              workspaceId: runtime.workspaceId,
              parentPath: args.parentPath,
              name: args.name,
            },
            { timeoutMs: 30_000 }
          ),
          'local-project/create-directory',
          timeoutMessage
        );
      },
      addProject: selectProject
        ? async (machineId, args) => {
            await ensureReachable(machineId);
            return selectProject(machineId, args);
          }
        : async (machineId, args) => {
            if (!runtime) {
              return { ok: false, errorCode: 'timeout', message: timeoutMessage };
            }
            await ensureReachable(machineId);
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
        machines.find((m) => m.id === info.machineId)?.isSharedWorkspaceMachine === true;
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

export function AddLocalProjectDialogContainer({
  open,
  onOpenChange,
  initialMachineId,
  onAdded,
  onLocated,
}: AddLocalProjectDialogContainerProps) {
  const isMobile = useIsMobile();
  const controller = useAddLocalProjectController(onAdded, onLocated);

  return (
    <AddLocalProjectDialog
      open={open}
      onOpenChange={onOpenChange}
      isMobile={isMobile}
      machines={controller.machines}
      machinesLoading={controller.machinesLoading}
      initialMachineId={initialMachineId}
      ops={controller.ops}
      onAdded={controller.onAdded}
      onLocateRegistered={controller.onLocateRegistered}
    />
  );
}
