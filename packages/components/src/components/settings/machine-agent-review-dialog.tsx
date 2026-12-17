import { useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { formatCustomAcpCommandLine, type OwnerAgentConfigView } from '@lody/shared';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { machineAgentErrorMessage } from '@/lib/machine-agent-control';
import { Dialog } from '@/ui/dialog';
import { FormMessage } from './form-primitives';
import { labelForAgent } from './provider-row';

const styles = stylex.create({
  facts: {
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr)',
    columnGap: space[4],
    rowGap: space[2],
    margin: 0,
    fontSize: text.footnoteSize,
  },
  fact: { display: 'contents' },
  term: { color: colors.secondaryLabel },
  value: { margin: 0, minWidth: 0, overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' },
});

export type MachineAgentReviewDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  machineName: string;
  view: OwnerAgentConfigView;
  /** Must reject on failure; the dialog stays open and says why. */
  onDecide: (decision: 'keep' | 'remove') => Promise<void>;
};

/**
 * One question about an Agent that was saved in the workspace before its machine stored
 * Agents itself: it shows everything that Agent would run before the owner keeps it.
 */
export function MachineAgentReviewDialog({
  open,
  onOpenChange,
  machineName,
  view,
  onDecide,
}: MachineAgentReviewDialogProps) {
  const { t } = useTranslation();
  const [pending, setPending] = useState<'keep' | 'remove' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const decide = async (decision: 'keep' | 'remove') => {
    setPending(decision);
    setError(null);
    try {
      await onDecide(decision);
      onOpenChange(false);
    } catch (failure) {
      setError(
        machineAgentErrorMessage(failure, t) ??
          t('agents.updateConfigError', 'Failed to update configuration')
      );
    } finally {
      setPending(null);
    }
  };
  const overrides = Object.entries(view.runtimeOverrides ?? {});
  const env = Object.entries(view.env);
  const facts: Array<[string, string]> = [
    [
      t('settings.agent.machineOwned.review.type', 'Type'),
      labelForAgent(view.cliType, view.agentType),
    ],
    ...(view.customAcp
      ? [
          [
            t('settings.agent.machineOwned.review.command', 'Command'),
            formatCustomAcpCommandLine(view.customAcp),
          ] as [string, string],
        ]
      : []),
    ...(overrides.length > 0
      ? [
          [
            t('settings.agent.machineOwned.review.runtime', 'Runtime settings'),
            overrides
              .map(([name, value]) =>
                typeof value === 'string'
                  ? `${name}: ${value}`
                  : `${name}: ${JSON.stringify(value)}`
              )
              .join('\n'),
          ] as [string, string],
        ]
      : []),
    ...(view.codexAuth?.mode === 'api-key'
      ? [
          [
            t('settings.agent.machineOwned.review.endpoint', 'API endpoint'),
            view.codexAuth.baseUrl,
          ] as [string, string],
        ]
      : []),
    ...(view.magpieGatewayUrl
      ? [
          [t('settings.agent.machineOwned.review.gateway', 'Gateway'), view.magpieGatewayUrl] as [
            string,
            string,
          ],
        ]
      : []),
    ...(env.length > 0
      ? [
          [
            t('settings.agent.machineOwned.review.env', 'Environment variables'),
            env
              .map(([name, { value }]) =>
                value === undefined
                  ? t('settings.agent.machineOwned.review.hiddenValue', '{{name}} (value hidden)', {
                      name,
                    })
                  : `${name}=${value}`
              )
              .join('\n'),
          ] as [string, string],
        ]
      : []),
    ...(view.prompt
      ? [
          [t('settings.agent.machineOwned.review.prompt', 'Instructions'), view.prompt] as [
            string,
            string,
          ],
        ]
      : []),
  ];
  return (
    <Dialog.Root open={open} onOpenChange={(next) => (pending ? undefined : onOpenChange(next))}>
      <Dialog.Content data-testid="machine-agent-review">
        <Dialog.Title>
          {t('settings.agent.machineOwned.review.title', 'Review {{name}}', { name: view.name })}
        </Dialog.Title>
        <Dialog.Description>
          {t('settings.agent.machineOwned.review.description', {
            machine: machineName,
            defaultValue:
              'Agents are now stored on {{machine}} instead of in the workspace. Check that these are your settings. The Agent does not run until you keep it.',
          })}
        </Dialog.Description>
        <dl {...stylex.props(styles.facts)}>
          {facts.map(([term, value]) => (
            <div key={term} {...stylex.props(styles.fact)}>
              <dt {...stylex.props(styles.term)}>{term}</dt>
              <dd {...stylex.props(styles.value)}>{value}</dd>
            </div>
          ))}
        </dl>
        {env.some(([, { value }]) => value === undefined) ? (
          <FormMessage tone="warning">
            {t(
              'settings.agent.machineOwned.review.replaceKeys',
              'Its keys were saved in the workspace before, and older copies may remain there. Create new keys at your provider, enter them here after keeping the Agent, and revoke the old ones.'
            )}
          </FormMessage>
        ) : null}
        {error ? <FormMessage tone="error">{error}</FormMessage> : null}
        <Dialog.Footer>
          <Button variant="secondary" disabled={!!pending} onClick={() => void decide('remove')}>
            {pending === 'remove' ? <Spinner size="small" /> : null}
            {t('settings.agent.machineOwned.review.remove', 'Remove')}
          </Button>
          <Button disabled={!!pending} onClick={() => void decide('keep')}>
            {pending === 'keep' ? <Spinner size="small" /> : null}
            {t('settings.agent.machineOwned.review.keep', 'Keep')}
          </Button>
        </Dialog.Footer>
      </Dialog.Content>
    </Dialog.Root>
  );
}
