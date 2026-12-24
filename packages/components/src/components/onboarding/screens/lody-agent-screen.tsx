import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAtomValue } from 'jotai';
import * as stylex from '@stylexjs/stylex';
import { ArrowRight, CheckCircle2 } from 'lucide-react';
import { Button } from '@lody/ui/button';
import { Badge } from '@lody/ui/badge';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import type { MachineId, MachineViewMeta } from '@lody/shared';
import type { DesktopOnboardingProviderSelection } from '@/atoms/onboarding';
import { getAllProviderSetupsAtom } from '@/atoms/agents';
import { localMachineIdAtom, localProbeAttemptedAtom } from '@/atoms/local-probe';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useMachineFlockAgentConfigsForMachineIds } from '@/hooks/use-machine-flock-agent-configs';
import { AgentIcon } from '@/components/icons/agent-icon';
import { ModelSelect, ProvidersPanel } from '@/components/harness/panels';
import {
  SorbetBridge,
  SorbetContextRelay,
  useSorbetContextSnapshot,
  useSorbetState,
  useSorbetTarget,
} from '@/components/harness/sorbet';
import { useDeviceCapabilities } from '@/components/harness/device-capabilities';
import { useSessionDefaults } from '@/components/harness/session-defaults';
import { harness, storeMirrored } from '@/components/harness/store';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { withClassName } from '@/lib/stylex';
import { toast } from '@/lib/toast';
import { OnboardingBackButton, OnboardingNextButton, OnboardingShell } from '../onboarding-shell';
import type { TourConfigurationState } from '../tour/tour-app';
import { ProvidersScreen } from './providers-screen';
import { onboardingSurface as surface } from './surface';

const LOCAL_MACHINE_WAIT_TIMEOUT_MS = 15_000;

export type OnboardingAgentSetupMode = 'lody-agent' | 'other-agents';

const styles = stylex.create({
  providersScroll: {
    maxHeight: 'min(48vh, 420px)',
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    marginInline: '-4px',
    paddingInline: '4px',
    paddingBlock: '4px',
  },
  readyHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    paddingInline: space[3],
    paddingBlock: '10px',
  },
  readyLead: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
  },
  modelRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    paddingInline: space[3],
    paddingBlock: '10px',
    boxShadow: `inset 0 1px 0 ${colors.separator}`,
  },
  modelControl: {
    flexShrink: 0,
    maxWidth: '210px',
  },
  switchRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingTop: space[1],
  },
  switchHint: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
});

export interface LodyAgentOnboardingScreenProps {
  initialMode?: OnboardingAgentSetupMode;
  onBack: () => void;
  onSkip: () => void;
  onNext: (selection: DesktopOnboardingProviderSelection) => void;
}

/**
 * Primary desktop onboarding step for Agent setup.
 *
 * Lody Agent (`@sorbetai/acp`) ships bundled inside Lody, so new users connect
 * a model provider directly here without downloading an external ACP runtime
 * or leaving onboarding for Settings. Third-party ACP agents remain one click
 * away and download on demand only when chosen.
 */
export function LodyAgentOnboardingScreen({
  initialMode = 'lody-agent',
  onBack,
  onSkip,
  onNext,
}: LodyAgentOnboardingScreenProps) {
  const [mode, setMode] = useState<OnboardingAgentSetupMode>(initialMode);
  const { t } = useTranslation();
  const localMachineId = useAtomValue(localMachineIdAtom);
  const localProbeAttempted = useAtomValue(localProbeAttemptedAtom);
  const { machines } = useVisibleMachineMetas();
  const localMachineIds = useMemo(
    () => (localMachineId === null ? [] : [localMachineId]),
    [localMachineId]
  );
  useMachineFlockAgentConfigsForMachineIds(localMachineIds);

  const localMachine: MachineViewMeta | undefined = useMemo(
    () => (localMachineId === null ? undefined : machines.get(localMachineId)),
    [localMachineId, machines]
  );

  // Silent single CLI restart fallback if the local daemon takes too long to
  // join the workspace during desktop onboarding.
  useEffect(() => {
    if (mode !== 'lody-agent' || localMachine || !localProbeAttempted) return undefined;
    let cancelled = false;
    let secondTimeoutId: number | null = null;
    const firstTimeoutId = window.setTimeout(() => {
      if (cancelled) return;
      const services = getIpcServices();
      const restart = services ? services.cli.restart.bind(services.cli) : undefined;
      if (!restart) {
        console.error(
          '[onboarding] Local agent restart is unavailable while waiting for Lody Agent setup'
        );
        return;
      }
      void restart().catch((error) => {
        console.error('[onboarding] Failed to restart local agent during onboarding:', error);
      });
      secondTimeoutId = window.setTimeout(() => {
        if (cancelled) return;
        console.error('[onboarding] Local agent did not connect within timeout during onboarding');
        toast.error(
          t(
            'onboarding.providers.localAgentUnreachable',
            'Could not reach the local agent. Please restart Lody and try again.'
          )
        );
      }, LOCAL_MACHINE_WAIT_TIMEOUT_MS);
    }, LOCAL_MACHINE_WAIT_TIMEOUT_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(firstTimeoutId);
      if (secondTimeoutId !== null) window.clearTimeout(secondTimeoutId);
    };
  }, [localMachine, localProbeAttempted, mode, t]);

  if (mode === 'other-agents') {
    return (
      <ProvidersScreen
        onBack={onBack}
        onSkip={onSkip}
        onNext={onNext}
        onUseLodyAgent={() => setMode('lody-agent')}
      />
    );
  }

  return (
    <SorbetBridge machineId={localMachineId}>
      <LodyAgentOnboardingSurface
        localMachineId={localMachineId}
        noLocalMachine={!localMachine}
        onBack={onBack}
        onSkip={onSkip}
        onNext={onNext}
        onUseOtherAgents={() => setMode('other-agents')}
      />
    </SorbetBridge>
  );
}

function LodyAgentOnboardingSurface({
  localMachineId,
  noLocalMachine,
  onBack,
  onSkip,
  onNext,
  onUseOtherAgents,
}: {
  localMachineId: MachineId | null;
  noLocalMachine: boolean;
  onBack: () => void;
  onSkip: () => void;
  onNext: (selection: DesktopOnboardingProviderSelection) => void;
  onUseOtherAgents: () => void;
}) {
  const { t } = useTranslation();
  const sorbetSnapshot = useSorbetContextSnapshot();
  const sorbet = useSorbetState();
  const publishedTarget = useSorbetTarget();
  const capabilities = useDeviceCapabilities();
  const defaults = useSessionDefaults();
  const setups = useAtomValue(getAllProviderSetupsAtom);

  const pendingSetup = useMemo(
    () =>
      setups.find(
        (task) =>
          localMachineId !== null &&
          task.machineId === localMachineId &&
          task.config.cliType === 'builtin' &&
          task.config.agentType === 'sorbet'
      ),
    [localMachineId, setups]
  );

  const connectedCount = Object.keys(sorbet.credentials).length;
  const connected = connectedCount > 0;
  const answered = sorbet.status === 'ready' || storeMirrored(sorbet);
  const canProceed = !noLocalMachine && Boolean(publishedTarget) && connected && answered;

  const previewAgentStatus: TourConfigurationState['agentStatus'] = noLocalMachine
    ? 'missing'
    : canProceed
      ? 'ready'
      : pendingSetup?.status === 'failed'
        ? 'failed'
        : pendingSetup?.status === 'awaiting-auth'
          ? 'awaiting-auth'
          : pendingSetup
            ? 'preparing'
            : 'missing';

  const handleNext = useCallback(() => {
    if (!publishedTarget || !canProceed) return;
    if (localMachineId) {
      harness.finish(localMachineId);
    }
    onNext({
      kind: 'agentConfig',
      agentConfigId: publishedTarget.configId,
      agentName: publishedTarget.config.name,
    });
  }, [canProceed, localMachineId, onNext, publishedTarget]);

  const defaultModelLabel = t('onboarding.lodyAgent.defaultModel', 'Default model');

  return (
    <OnboardingShell
      stepKey="providers"
      size="wide"
      title={t('onboarding.lodyAgent.title', 'Set up Lody Agent')}
      description={t(
        'onboarding.lodyAgent.description',
        'Built in and ready locally. Sign in to a model provider, paste an API key, or add a custom endpoint.'
      )}
      previewIdentity={{
        agentName: publishedTarget?.config.name ?? 'Lody Agent',
        agentType: 'sorbet',
        agentCliType: 'builtin',
      }}
      previewState={{
        agentStatus: previewAgentStatus,
        runConfigAgents: [{ cliType: 'builtin', agentType: 'sorbet' }],
      }}
      secondaryAction={<OnboardingBackButton onClick={onBack} />}
      primaryAction={
        <div {...stylex.props(surface.actions)}>
          <Button variant="ghost" size="large" onClick={onSkip}>
            {t('onboarding.providers.skip', 'Skip for now')}
          </Button>
          <OnboardingNextButton onClick={handleNext} disabled={!canProceed} />
        </div>
      }
    >
      <SorbetContextRelay snapshot={sorbetSnapshot}>
        <div {...stylex.props(surface.stack)}>
          {noLocalMachine ? (
            <div {...stylex.props(surface.message, surface.messageInline, surface.messageNeutral)}>
              <Spinner size="small" />
              {t('onboarding.providers.waitingMachine', 'Waiting for the local agent to connect…')}
            </div>
          ) : (
            <>
              {connected ? (
                <div {...stylex.props(surface.card)}>
                  <div {...stylex.props(styles.readyHeader)}>
                    <div {...stylex.props(styles.readyLead)}>
                      <AgentIcon
                        cliType="builtin"
                        agentType="sorbet"
                        className={stylex.props(surface.icon20).className}
                      />
                      <span {...stylex.props(surface.textColumn)}>
                        <span {...stylex.props(surface.title)}>
                          {publishedTarget?.config.name ?? 'Lody Agent'}
                        </span>
                        <span {...stylex.props(surface.detail)}>
                          {connectedCount === 1
                            ? t('onboarding.lodyAgent.connectedOne', '1 provider connected')
                            : t(
                                'onboarding.lodyAgent.connectedMany',
                                '{{count}} providers connected',
                                {
                                  count: connectedCount,
                                }
                              )}
                        </span>
                      </span>
                    </div>
                    <Badge
                      tone="success"
                      icon={<CheckCircle2 {...stylex.props(surface.iconFill)} />}
                    >
                      {t('onboarding.lodyAgent.ready', 'Ready')}
                    </Badge>
                  </div>

                  {capabilities.models.length > 0 ? (
                    <div {...stylex.props(styles.modelRow)}>
                      <span {...stylex.props(surface.textColumn)}>
                        <span {...stylex.props(surface.title)}>{defaultModelLabel}</span>
                        <span {...stylex.props(surface.detail)}>
                          {t(
                            'onboarding.lodyAgent.defaultModelHint',
                            'Auto-selected; you can change it anytime.'
                          )}
                        </span>
                      </span>
                      <div {...stylex.props(styles.modelControl)}>
                        <ModelSelect
                          label={defaultModelLabel}
                          value={defaults.values.mainModel ?? ''}
                          placeholder={t('onboarding.lodyAgent.defaultModelAuto', 'Automatic')}
                          disabled={!defaults.available}
                          onChange={(id) => {
                            if (id !== null) void defaults.set('mainModel', id);
                          }}
                        />
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}

              <div {...withClassName(stylex.props(styles.providersScroll), 'scrollbar-pro')}>
                <ProvidersPanel compact />
              </div>
            </>
          )}

          <div {...stylex.props(styles.switchRow)}>
            <p {...stylex.props(styles.switchHint)}>
              {t(
                'onboarding.lodyAgent.otherAgentsHint',
                'Prefer Claude Code, Codex, or another ACP agent?'
              )}
            </p>
            <Button type="button" variant="ghost" size="small" onClick={onUseOtherAgents}>
              {t('onboarding.lodyAgent.useOtherAgents', 'Use another agent')}
              <ArrowRight {...stylex.props(surface.icon14)} />
            </Button>
          </div>
        </div>
      </SorbetContextRelay>
    </OnboardingShell>
  );
}
