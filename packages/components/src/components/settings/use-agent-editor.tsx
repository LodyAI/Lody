import { useCallback, useRef, useState, type ReactNode } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { AgentConfigMeta, MachineViewMeta, OwnerAgentConfigView } from '@lody/shared';
import { cmdReviewMachineAgentAtom } from '@/atoms/agents';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import {
  loadMachineAgentForEdit,
  machineAgentErrorMessage,
  readMachineAgentView,
} from '@/lib/machine-agent-control';
import { runConfirmedAction } from '@/lib/run-confirmed-action';
import { toast } from '@/lib/toast';
import type { AgentConfigDialogMode } from './agent-config-dialog';
import { MachineAgentReviewDialog } from './machine-agent-review-dialog';

/**
 * Opens an Agent for editing. The displayed row lacks the command and keys, so the edit starts
 * from the machine's copy; an Agent waiting for review opens that first.
 */
export function useAgentEditor(
  onOpen: (machine: MachineViewMeta, mode: AgentConfigDialogMode) => void
): {
  openEditor: (machine: MachineViewMeta, config: AgentConfigMeta) => Promise<void>;
  reviewDialog: ReactNode;
} {
  const { t } = useTranslation();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const reviewConfig = useSetAtom(cmdReviewMachineAgentAtom);
  const [review, setReview] = useState<{
    machine: MachineViewMeta;
    config: AgentConfigMeta;
    view: OwnerAgentConfigView;
  } | null>(null);
  const requestRef = useRef(0);

  const openEditor = useCallback(
    async (machine: MachineViewMeta, config: AgentConfigMeta) => {
      const request = ++requestRef.current;
      if (!runtime) return;
      try {
        if (config.needsReview) {
          const view = await readMachineAgentView(runtime, config, 'pendingReview');
          if (request === requestRef.current) setReview({ machine, config, view });
          return;
        }
        const loaded = await loadMachineAgentForEdit(runtime, config);
        if (request === requestRef.current) onOpen(machine, { kind: 'edit', ...loaded });
      } catch (error) {
        if (request !== requestRef.current) return;
        toast.error(
          t('settings.agent.machineOwned.openFailed', 'Could not open {{name}}', {
            name: config.name,
          }),
          { description: machineAgentErrorMessage(error, t) }
        );
      }
    },
    [onOpen, runtime, t]
  );

  return {
    openEditor,
    reviewDialog: review ? (
      <MachineAgentReviewDialog
        open
        onOpenChange={(open) => {
          if (!open) setReview(null);
        }}
        machineName={review.machine.name || review.machine.id}
        view={review.view}
        onDecide={(decision) =>
          void runConfirmedAction(
            t,
            async () => {
              try {
                await reviewConfig({
                  config: review.config,
                  revision: review.view.revision,
                  decision,
                });
              } catch (error) {
                throw new Error(machineAgentErrorMessage(error, t) ?? t('common.tryAgain'));
              }
            },
            {
              pendingTitle: t('common.saving'),
              failureTitle: t('common.saveNamedFailed', { name: review.view.name }),
            }
          )
        }
      />
    ) : null,
  };
}
