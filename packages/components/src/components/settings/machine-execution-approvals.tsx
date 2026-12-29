import { useCallback, useEffect, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { useAtomValue } from 'jotai';
import type { ExecutionApprovals, MachineId } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { controlMachineAgents, machineAgentErrorMessage } from '@/lib/machine-agent-control';
import { CompactRow, CompactSection } from './compact-layout';
import { FormMessage } from './form-primitives';
import { settingsType as type } from './type.stylex';

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    minWidth: 0,
  },
  awaitingRow: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    paddingInline: space[4],
    paddingBlock: space[3],
    minWidth: 0,
  },
  awaitingHeader: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    minWidth: 0,
  },
  itemTitle: {
    margin: 0,
    minWidth: 0,
    fontSize: text.bodySize,
    fontWeight: type.headingWeight,
    lineHeight: text.bodyLeading,
    color: colors.label,
    overflowWrap: 'anywhere',
  },
  codeWell: {
    margin: 0,
    paddingInline: space[3],
    paddingBlock: space[2],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
    boxShadow: shadow.inset,
    fontFamily: 'var(--font-mono, ui-monospace, monospace)',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.label,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  },
  envMeta: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
  },
});

/** What this machine would run from shared storage, shown to its owner to approve or revoke. */
export function MachineExecutionApprovals({ machineId }: { machineId: MachineId }) {
  const { t } = useTranslation();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const [state, setState] = useState<ExecutionApprovals | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    if (!runtime || runtime.contentMode !== 'e2ee') {
      setState(null);
      return;
    }
    try {
      const { approvals } = await controlMachineAgents(runtime, machineId, { action: 'approvals' });
      setState(approvals ?? { awaiting: [], approved: [] });
    } catch {
      setState(null);
    }
  }, [runtime, machineId]);
  useEffect(() => {
    void load();
  }, [load]);
  const decide = async (action: 'approve' | 'revoke', hash: string) => {
    if (!runtime) return;
    setError(null);
    try {
      await controlMachineAgents(runtime, machineId, {
        action,
        operationId: crypto.randomUUID(),
        hash,
      });
      await load();
    } catch (failure) {
      setError(machineAgentErrorMessage(failure, t) ?? t('agents.updateConfigError', 'Failed'));
    }
  };
  if (!state || (state.awaiting.length === 0 && state.approved.length === 0)) return null;
  return (
    <div data-testid="machine-execution-approvals" {...stylex.props(styles.root)}>
      <CompactSection
        boxed
        title={t('settings.agent.approvals.title', 'Commands waiting for your approval')}
        description={t(
          'settings.agent.approvals.description',
          'This machine runs shared commands and scripts only after you approve their exact content. A change needs a new approval.'
        )}
      >
        {state.awaiting.map((item) => (
          <div key={item.hash} {...stylex.props(styles.awaitingRow)}>
            <div {...stylex.props(styles.awaitingHeader)}>
              <p {...stylex.props(styles.itemTitle)}>
                {item.id} · {item.kind}
              </p>
              <Button size="small" onClick={() => void decide('approve', item.hash)}>
                {t('settings.agent.approvals.approve', 'Approve')}
              </Button>
            </div>
            {item.command ? (
              <pre data-text-selectable="" {...stylex.props(styles.codeWell)}>
                {[item.command, ...(item.args ?? [])].join(' ')}
              </pre>
            ) : null}
            {item.envNames?.length ? (
              <p {...stylex.props(styles.envMeta)}>
                {t('settings.agent.approvals.env', 'Environment variables: {{names}}', {
                  names: item.envNames.join(', '),
                })}
              </p>
            ) : null}
            {Object.entries(item.scripts ?? {}).map(([shell, script]) => (
              <pre key={shell} data-text-selectable="" {...stylex.props(styles.codeWell)}>
                {`${shell}:\n${script}`}
              </pre>
            ))}
          </div>
        ))}
        {state.approved.map((item) => (
          <CompactRow
            key={item.hash}
            label={item.id}
            helper={t('settings.agent.approvals.approved', 'Approved')}
          >
            <Button size="small" variant="ghost" onClick={() => void decide('revoke', item.hash)}>
              {t('settings.agent.approvals.revoke', 'Revoke')}
            </Button>
          </CompactRow>
        ))}
      </CompactSection>
      {error ? <FormMessage tone="error">{error}</FormMessage> : null}
    </div>
  );
}
