import { useCallback, useMemo, useRef } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { MachineId } from '@lody/shared';
import { localHomeDirAtom, localMachineIdAtom } from '@/atoms/local-probe';
import { useEnableLocalAgent, useLocalAgentOffMachineId } from '@/hooks/use-enable-local-agent';
import { isElectronRenderer } from '@/lib/electron';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { LOCAL_AGENT_DISABLED_ERROR_CODE } from '@/lib/local-agent-enable';
import { toast } from '@/lib/toast';
import {
  isSameBrowsePath,
  type RemoteDirectoryOps,
  type RemoteDirectoryPickerArgs,
} from './use-remote-directory-picker';

export type SystemFolderPicker = {
  /** This computer's machine: the one the operating system's dialog can browse. */
  machineId: MachineId;
  /** Opens the dialog and adds what the user chooses. Failures are reported in a toast. */
  open: (defaultPath?: string | null) => void;
};

/**
 * The operating system's own folder dialog (Finder, File Explorer), for this
 * computer on the desktop app. Null everywhere else, where a machine can only be
 * browsed through its daemon.
 */
export function useSystemFolderPicker({
  addProject,
  onAdded,
  onLocateRegistered,
}: {
  addProject: RemoteDirectoryOps['addProject'];
  onAdded: RemoteDirectoryPickerArgs['onAdded'];
  onLocateRegistered?: RemoteDirectoryPickerArgs['onLocateRegistered'];
}): SystemFolderPicker | null {
  const { t } = useTranslation();
  const localMachineId = useAtomValue(localMachineIdAtom);
  const localAgentOffMachineId = useLocalAgentOffMachineId();
  const homeDir = useAtomValue(localHomeDirAtom);
  const { offer: offerLocalAgent } = useEnableLocalAgent();
  const machineId = isElectronRenderer() ? (localMachineId ?? localAgentOffMachineId) : null;

  // The dialog outlives the render that opened it, and adding outlives the dialog.
  const latest = useRef({ addProject, onAdded, onLocateRegistered });
  latest.current = { addProject, onAdded, onLocateRegistered };
  const choosing = useRef(false);

  const add = useCallback(async (targetMachineId: MachineId, rootPath: string) => {
    const result = await latest.current.addProject(targetMachineId, { rootPath });
    if (!result.ok) {
      toast.error(result.message);
      return;
    }
    const project = result.value;
    if (project.status === 'existing') {
      latest.current.onLocateRegistered?.(targetMachineId, project.localProjectId);
      return;
    }
    latest.current.onAdded({
      machineId: targetMachineId,
      localProjectId: project.localProjectId,
      name: project.name,
      rootPath: project.rootPath,
    });
  }, []);

  const choose = useCallback(
    async (defaultPath?: string | null) => {
      const localProjects = getIpcServices()?.localProjects;
      if (!localProjects || choosing.current) return;
      choosing.current = true;
      let selection: Awaited<ReturnType<typeof localProjects.selectDirectory>>;
      try {
        selection = await localProjects.selectDirectory(defaultPath ? { defaultPath } : undefined);
      } finally {
        choosing.current = false;
      }
      if (!selection) return;
      const { rootPath } = selection;
      if ('errorCode' in selection) {
        if (selection.errorCode !== LOCAL_AGENT_DISABLED_ERROR_CODE) {
          toast.error(selection.message);
          return;
        }
        offerLocalAgent({
          title: t('localAgent.disabled.addFolderTitle', "Couldn't add the folder"),
          retry: (id) => add(id, rootPath),
        });
        return;
      }
      const chosenMachineId = selection.machineId as MachineId;
      // The dialog starts in the home folder, where confirming without choosing
      // anything returns the home folder itself. Take it only when asked again.
      const sep = rootPath.includes('\\') ? '\\' : '/';
      if (homeDir && isSameBrowsePath(rootPath, homeDir, sep)) {
        toast.warning(
          t(
            'localProjects.add.systemHomeFolderWarning',
            'That is your home folder. An agent working there can reach all of your files.'
          ),
          {
            duration: 0,
            action: {
              label: t('localProjects.add.addHomeFolderAnyway', 'Add home folder anyway'),
              onClick: () => {
                toast.dismiss(HOME_FOLDER_TOAST_ID);
                void add(chosenMachineId, rootPath).catch(reportFailure);
              },
            },
            id: HOME_FOLDER_TOAST_ID,
          }
        );
        return;
      }
      await add(chosenMachineId, rootPath);
    },
    [add, homeDir, offerLocalAgent, t]
  );

  return useMemo(
    () =>
      machineId
        ? {
            machineId,
            open: (defaultPath) => void choose(defaultPath).catch(reportFailure),
          }
        : null,
    [choose, machineId]
  );
}

const HOME_FOLDER_TOAST_ID = 'local-project-home-folder';

function reportFailure(error: unknown): void {
  toast.error(error instanceof Error ? error.message : String(error));
}
