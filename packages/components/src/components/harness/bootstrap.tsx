import * as stylex from '@stylexjs/stylex';
import { parts } from './parts';
import { useState, type ReactNode } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui';
import { machineSupportsProviderSetupProtocol, type AgentConfigId } from '@lody/shared';
import {
  getAllAgentConfigAtom,
  getAllProviderSetupsAtom,
  cmdCreateProviderSetupAtom,
  cmdRetryProviderSetupAtom,
  deleteProviderSetupAtom,
} from '@/atoms/agents';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { ProviderSetupRow } from '../settings/provider-setup-row';
import { useHarnessMachine } from './sorbet';

export function HarnessBootstrap({ children }: { children: ReactNode }) {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const { machineId } = useHarnessMachine();
  return <BootstrapTarget key={`${runtime?.workspaceId}:${machineId}`}>{children}</BootstrapTarget>;
}

function BootstrapTarget({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const { machine, machineId, isLoading } = useHarnessMachine();
  const configs = useAtomValue(getAllAgentConfigAtom);
  const setups = useAtomValue(getAllProviderSetupsAtom);
  const create = useSetAtom(cmdCreateProviderSetupAtom);
  const retry = useSetAtom(cmdRetryProviderSetupAtom);
  const remove = useSetAtom(deleteProviderSetupAtom);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (isLoading) return null;
  if (!machineId) return children;
  if (
    configs.some(
      (config) =>
        config.machineId === machineId &&
        config.cliType === 'builtin' &&
        config.agentType === 'sorbet'
    )
  )
    return children;
  const setup = setups.find(
    (task) =>
      task.machineId === machineId &&
      task.config.cliType === 'builtin' &&
      task.config.agentType === 'sorbet'
  );
  if (setup)
    return (
      <div {...stylex.props(parts.panel)}>
        {failed && (
          <p role="alert" {...stylex.props(parts.error)}>
            {t('harness.bootstrap.failed', 'Could not complete setup action. Try again.')}
          </p>
        )}
        <div {...stylex.props(parts.list)}>
          <ProviderSetupRow
            compact
            setup={setup}
            machine={machine}
            onRetry={async (task) => {
              try {
                await retry(task.id);
                setFailed(false);
              } catch {
                setFailed(true);
              }
            }}
            onDelete={async (task) => {
              try {
                await remove(task.id);
                setFailed(false);
              } catch {
                setFailed(true);
              }
            }}
          />
        </div>
      </div>
    );
  const supported = machineSupportsProviderSetupProtocol(machine);
  return (
    <div {...stylex.props(parts.panel)}>
      <p {...stylex.props(parts.rowHint)}>
        {t(
          'harness.bootstrap.description',
          'Set up Lody Agent on this machine to connect a model provider.'
        )}
      </p>
      {!supported && (
        <p {...stylex.props(parts.rowHint)}>
          {t('harness.bootstrap.unsupported', 'Update Lody on this machine to set up Lody Agent.')}
        </p>
      )}
      {failed && (
        <p role="alert" {...stylex.props(parts.error)}>
          {t('harness.bootstrap.failed', 'Could not complete setup action. Try again.')}
        </p>
      )}
      <Button
        disabled={busy || !supported || !runtime}
        onClick={async () => {
          setBusy(true);
          setFailed(false);
          try {
            await create({
              id: crypto.randomUUID() as AgentConfigId,
              machineId,
              name: 'Lody Agent',
              description: undefined,
              cliType: 'builtin',
              agentType: 'sorbet',
              env: {},
            });
          } catch {
            setFailed(true);
          } finally {
            setBusy(false);
          }
        }}
      >
        {t('harness.bootstrap.start', 'Set up Lody Agent')}
      </Button>
    </div>
  );
}
