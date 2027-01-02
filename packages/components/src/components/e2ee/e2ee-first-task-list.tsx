import { useTranslation } from 'react-i18next';
import type { MachineId } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { E2eeSetupList } from './e2ee-setup-list';
import { E2eeSetupRow } from './e2ee-setup-row';

/** What is left on the way to the first task, once a machine is in the workspace. The phone's
 * Home shows it until a chat exists. */
export function E2eeFirstTaskList({
  machines,
  presenceSynced,
  agents,
  hasProject,
  onChooseAgent,
  onAddProject,
  onNewChat,
}: {
  /** At least one, and those that are online first. */
  machines: readonly { id: MachineId; name: string; isOnline: boolean }[];
  /** Until then, a machine that is not online may still be. */
  presenceSynced: boolean;
  agents: readonly { machineId: MachineId }[];
  hasProject: boolean;
  onChooseAgent: () => void;
  onAddProject: () => void;
  onNewChat: () => void;
}) {
  const { t } = useTranslation();
  const online = machines.filter((machine) => machine.isOnline);
  // Every step needs a machine that answers. The title then says how to get one.
  const offline = presenceSynced && online.length === 0;
  const hasAgent = agents.some(({ machineId }) =>
    (online.length > 0 ? online : machines).some(({ id }) => id === machineId)
  );
  return (
    <E2eeSetupList
      testId="e2ee-first-task"
      title={
        online.length > 1
          ? t('e2ee.firstTask.titleMany')
          : t(
              offline
                ? 'e2ee.firstTask.offline'
                : online.length === 1
                  ? 'e2ee.firstTask.title'
                  : 'e2ee.firstTask.connecting',
              { machine: machines[0]?.name }
            )
      }
    >
      <E2eeSetupRow
        title={t('e2ee.firstTask.agent')}
        done={hasAgent}
        action={
          !offline && (
            <Button
              size="small"
              variant="secondary"
              data-testid="e2ee-first-task-agent"
              onClick={onChooseAgent}
            >
              {t('e2ee.firstTask.choose')}
            </Button>
          )
        }
      />
      <E2eeSetupRow
        title={t('e2ee.firstTask.project')}
        done={hasProject}
        action={
          !offline && (
            <Button
              size="small"
              variant="ghost"
              data-testid="e2ee-first-task-project"
              onClick={onAddProject}
            >
              {t('e2ee.firstTask.add')}
            </Button>
          )
        }
      />
      {hasAgent && !offline && (
        <E2eeSetupRow
          title={t('e2ee.firstTask.send')}
          action={
            <Button
              size="small"
              variant="primary"
              data-testid="e2ee-first-task-chat"
              onClick={onNewChat}
            >
              {t('chat.mobileHome.newChatAriaLabel')}
            </Button>
          }
        />
      )}
    </E2eeSetupList>
  );
}
