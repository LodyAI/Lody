import { useCallback, useRef, useState, type ReactNode } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { AgentConfigMeta, MachineViewMeta, OwnerAgentConfigView } from '@lody/shared';
import { cmdReviewMachineAgentAtom } from '@/atoms/agents';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import {
  agentsLiveOnMachine,
  loadMachineAgentForEdit,
  machineAgentErrorMessage,
  readMachineAgentView,
} from '@/lib/machine-agent-control';
import { toast } from '@/lib/toast';
import type { AgentConfigDialogMode } from './agent-config-dialog';
import { MachineAgentReviewDialog } from './machine-agent-review-dialog';

/**
 * Opens an Agent for editing. When its machine owns it, the displayed row lacks the command and
 * keys, so the edit starts from the machine's copy; an Agent waiting for review opens that first.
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
      if (!runtime || !agentsLiveOnMachine(runtime)) {
        onOpen(machine, { kind: 'edit', config });
        return;
      }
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
          reviewConfig({ config: review.config, revision: review.view.revision, decision })
        }
      />
    ) : null,
  };
}
