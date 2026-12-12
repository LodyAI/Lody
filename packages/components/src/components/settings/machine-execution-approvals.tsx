import { useCallback, useEffect, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { useAtomValue } from 'jotai';
import type { ExecutionApprovals, MachineId } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { controlMachineAgents, machineAgentErrorMessage } from '@/lib/machine-agent-control';

const styles = stylex.create({
  list: { listStyle: 'none', margin: 0, padding: 0, display: 'grid', rowGap: space[3] },
  item: { display: 'grid', rowGap: space[1], fontSize: text.footnoteSize },
  code: { margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontFamily: 'monospace' },
  muted: { color: colors.secondaryLabel },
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
    <section data-testid="machine-execution-approvals">
      <h3>{t('settings.agent.approvals.title', 'Commands waiting for your approval')}</h3>
      <p {...stylex.props(styles.muted)}>
        {t(
          'settings.agent.approvals.description',
          'This machine runs shared commands and scripts only after you approve their exact content. A change needs a new approval.'
        )}
      </p>
      <ul {...stylex.props(styles.list)}>
        {state.awaiting.map((item) => (
          <li key={item.hash} {...stylex.props(styles.item)}>
            <strong>
              {item.id} · {item.kind}
            </strong>
            {item.command ? (
              <pre {...stylex.props(styles.code)}>
                {[item.command, ...(item.args ?? [])].join(' ')}
              </pre>
            ) : null}
            {item.envNames?.length ? (
              <span {...stylex.props(styles.muted)}>
                {t('settings.agent.approvals.env', 'Environment variables: {{names}}', {
                  names: item.envNames.join(', '),
                })}
              </span>
            ) : null}
            {Object.entries(item.scripts ?? {}).map(([shell, script]) => (
              <pre key={shell} {...stylex.props(styles.code)}>
                {`${shell}:\n${script}`}
              </pre>
            ))}
            <Button size="small" onClick={() => void decide('approve', item.hash)}>
              {t('settings.agent.approvals.approve', 'Approve')}
            </Button>
          </li>
        ))}
        {state.approved.map((item) => (
          <li key={item.hash} {...stylex.props(styles.item)}>
            <span>
              {item.id} · {t('settings.agent.approvals.approved', 'Approved')}
            </span>
            <Button size="small" variant="ghost" onClick={() => void decide('revoke', item.hash)}>
              {t('settings.agent.approvals.revoke', 'Revoke')}
            </Button>
          </li>
        ))}
      </ul>
      {error ? <p role="alert">{error}</p> : null}
    </section>
  );
}
