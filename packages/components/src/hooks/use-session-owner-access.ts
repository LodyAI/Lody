import { useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { getSessionOwnerAccessReason, type SessionMachineRecord } from '@/lib/session-visibility';
import { useVisibleLocalProjects } from './use-visible-local-projects';
import { useVisibleMachineIdSet } from './use-visible-session-metas';

/** Both menus and the write path use the current machine/project access projection. */
export function useSessionOwnerAccess() {
  const { t } = useTranslation();
  const index = useVisibleLocalProjects({ includeMachineFlock: false, includeMemberOnly: true });
  const { openLocalProjectMachineIds } = useVisibleMachineIdSet();
  const latest = useRef({ index, openLocalProjectMachineIds });
  latest.current = { index, openLocalProjectMachineIds };
  return useCallback(
    (session: SessionMachineRecord, userId: string): string | null => {
      const {
        index: { accessByMachineId, accessByProjectKey },
        openLocalProjectMachineIds: openMachines,
      } = latest.current;
      const reason = getSessionOwnerAccessReason(
        session,
        userId,
        accessByMachineId,
        accessByProjectKey,
        openMachines
      );
      switch (reason) {
        case 'machineUnavailable':
          return t('sessions.owner.machineUnavailable', 'Machine access unavailable');
        case 'machineNotShared':
          return t('sessions.owner.machineNotShared', 'Machine is not shared');
        case 'projectNotShared':
          return t('sessions.owner.projectNotShared', 'Local project is not shared');
        default:
          return null;
      }
    },
    [t, index, openLocalProjectMachineIds]
  );
}
