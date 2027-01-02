import { MotionConfig } from 'framer-motion';
import { useCallback, useEffect, useMemo, useRef, type ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import {
  usePlatformCapability,
  usePlatformSession,
  usePlatformWorkspaces,
} from '@lody/platform/react';
import type { AgentConfigMeta, MachineId, ProviderSetupTask, WorkspaceId } from '@lody/shared';
import {
  desktopOnboardingDraftAtom,
  desktopOnboardingPhaseAtom,
  type DesktopOnboardingProviderSelection,
  type DesktopOnboardingResumePhase,
} from '@/atoms/onboarding';
import {
  cmdRetryProviderSetupAtom,
  getAllAgentConfigAtom,
  getAllProviderSetupsAtom,
} from '@/atoms/agents';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { currentWorkspaceIdAtom, setWorkspaceContextAtom } from '@/atoms/workspace-context';
import { isListedEncryptedWorkspace } from '@/components/e2ee/encrypted-workspace-mark';
import { lodyAgentSpotlightEnabledAtom, lodyAgentSpotlightSeenAtom } from '@/atoms/settings';
import { useMachineFlockAgentConfigsForMachineIds } from '@/hooks/use-machine-flock-agent-configs';
import { signInRequestStore } from '@/lib/app-composition';
import { StartChoiceScreen } from './screens/start-choice-screen';
import {
  getDesktopOnboardingSteps,
  OnboardingStepsProvider,
  resolveSoleOnboardingWorkspace,
} from './onboarding-steps';
import { OnboardingCeremony } from './ceremony/ceremony';
import { useOnboardingAudio } from './ceremony/use-onboarding-audio';
import { OnboardingShellHost } from './onboarding-shell';
import { LoginScreen } from './screens/login-screen';
import { hasLocalEncryptedEvidence, WorkspaceScreen } from './screens/workspace-screen';
import { ProvidersScreen } from './screens/providers-screen';
import { ProjectsScreen } from './screens/projects-screen';
import { FirstTaskScreen } from './screens/first-task-screen';
import { SummaryScreen } from './screens/summary-screen';
import {
  useOnboardingAnalytics,
  type DesktopOnboardingTraceProperties,
} from './onboarding-analytics';
import { WindowDragStrip } from '@/ui/window-drag-region';

const styles = stylex.create({
  dragStrip: { zIndex: 30 },
  overlay: {
    position: 'fixed',
    inset: 'calc(var(--spacing) * 0)',
    zIndex: 40,
    overflow: 'hidden',
    backgroundColor: '#f7f5f2',
    color: 'var(--color-slate-950)',
  },
  screen: { position: 'absolute', inset: 'calc(var(--spacing) * 0)', zIndex: 10 },
});

export type DesktopOnboardingCompletion = {
  sessionId?: string;
  workspaceSlug?: string;
  entryPoint?: 'first_task' | 'first_task_skip' | 'lody_agent_setup' | 'summary';
  sourceStep?: DesktopOnboardingResumePhase;
  sourceStepDurationMs?: number | null;
  openSettings?: {
    tab: 'lody-agent';
    machineId?: MachineId;
  };
};

export function resolveDesktopOnboardingSummaryAgent(
  provider: DesktopOnboardingProviderSelection | null,
  providerSetups: readonly ProviderSetupTask[],
  agentConfigs: readonly AgentConfigMeta[]
): {
  state: 'ready' | 'preparing' | 'failed' | 'missing';
  name: string | undefined;
} {
  if (provider?.kind === 'agentConfig') {
    const publishedConfig = agentConfigs.find((config) => config.id === provider.agentConfigId);
    return publishedConfig
      ? { state: 'ready', name: publishedConfig.name }
      : { state: 'missing', name: provider.agentName };
  }
  if (provider?.kind === 'lodyAgentSetup') {
    const publishedSorbet = agentConfigs.find(
      (config) =>
        config.cliType === 'builtin' &&
        config.agentType === 'sorbet' &&
        (!provider.machineId || config.machineId === provider.machineId)
    );
    if (publishedSorbet) return { state: 'ready', name: publishedSorbet.name };
    const pendingSorbet = providerSetups.find(
      (setup) =>
        setup.config.cliType === 'builtin' &&
        setup.config.agentType === 'sorbet' &&
        (!provider.machineId || setup.machineId === provider.machineId)
    );
    if (pendingSorbet) {
      return {
        state: pendingSorbet.status === 'failed' ? 'failed' : 'preparing',
        name: provider.agentName,
      };
    }
    return { state: 'preparing', name: provider.agentName };
  }
  if (provider?.kind !== 'providerSetup') return { state: 'missing', name: undefined };

  const publishedConfig = agentConfigs.find((config) => config.id === provider.providerSetupId);
  if (publishedConfig) return { state: 'ready', name: publishedConfig.name };
  const setup = providerSetups.find((candidate) => candidate.id === provider.providerSetupId);
  if (!setup) return { state: 'missing', name: provider.agentName };
  return {
    state: setup.status === 'failed' ? 'failed' : 'preparing',
    name: provider.agentName,
  };
}

export function resolveDesktopOnboardingPhase(
  phase: DesktopOnboardingResumePhase | null,
  input: {
    cloudAccount: boolean;
    multiWorkspace: boolean;
    localWorkspaces: boolean;
    hasAgent: boolean;
    hasProject: boolean;
  }
): DesktopOnboardingResumePhase {
  if (!phase) return 'ceremony';
  if (phase === 'login' && !input.cloudAccount && !input.localWorkspaces) return 'providers';
  if (phase === 'workspace' && !input.multiWorkspace) return 'providers';
  if (phase === 'firstTask' && (!input.hasAgent || !input.hasProject)) return 'projects';
  return phase;
}

export function OnboardingOverlay({
  onCompleted,
}: {
  /** Resolves to whether product navigation succeeded; native persistence never gates it. */
  onCompleted: (completion: DesktopOnboardingCompletion) => Promise<boolean>;
}) {
  const cloudAccount = usePlatformCapability('cloudAccount');
  const multiWorkspace = usePlatformCapability('multiWorkspace');
  const localWorkspaces = usePlatformCapability('localWorkspaces');
  const hasLoginStep = cloudAccount || localWorkspaces;
  const session = usePlatformSession();
  const accountId = session.status === 'authenticated' ? session.user.id : null;
  const workspaceState = usePlatformWorkspaces();
  const soleWorkspace = useMemo(
    () =>
      multiWorkspace
        ? resolveSoleOnboardingWorkspace(
            workspaceState,
            (workspace) =>
              isListedEncryptedWorkspace(workspace) ||
              accountId === null ||
              hasLocalEncryptedEvidence(accountId, workspace.id)
          )
        : null,
    [accountId, multiWorkspace, workspaceState]
  );
  // Only an already active workspace is entered without the step; otherwise the step activates it.
  const enteredSoleWorkspace = soleWorkspace?.active ? soleWorkspace : null;
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom);
  const setWorkspaceContext = useSetAtom(setWorkspaceContextAtom);
  const [persistedPhase, setPersistedPhase] = useAtom(desktopOnboardingPhaseAtom);
  const [draft, setDraft] = useAtom(desktopOnboardingDraftAtom);
  const onboardingAudio = useOnboardingAudio();
  const analytics = useOnboardingAnalytics();
  const { stop: stopOnboardingAudio } = onboardingAudio;
  const audioHandoffStoppedRef = useRef(false);
  const providerSetupTraceRef = useRef<string | null>(null);

  const steps = useMemo(
    () =>
      getDesktopOnboardingSteps({
        cloudAccount,
        multiWorkspace,
        localWorkspaces,
        soleWorkspace: enteredSoleWorkspace !== null && persistedPhase !== 'workspace',
      }),
    [cloudAccount, enteredSoleWorkspace, localWorkspaces, multiWorkspace, persistedPhase]
  );
  const phase = resolveDesktopOnboardingPhase(persistedPhase, {
    cloudAccount,
    multiWorkspace,
    localWorkspaces,
    hasAgent: draft.provider?.kind === 'agentConfig',
    hasProject: draft.project !== null,
  });
  const visibleSteps = useMemo(
    () =>
      phase === 'summary' ||
      draft.provider?.kind === 'providerSetup' ||
      draft.provider?.kind === 'lodyAgentSetup'
        ? steps.map((step) => (step === 'firstTask' ? 'summary' : step))
        : steps,
    [draft.provider?.kind, phase, steps]
  );
  const stepStartedAtRef = useRef(analytics.now());
  const flowStartedCapturedRef = useRef(false);
  const viewedPhaseRef = useRef<DesktopOnboardingResumePhase | null>(null);
  const captureStepExit = useCallback(
    (
      action: 'continue' | 'back' | 'skip' | 'authenticated' | 'complete',
      nextStep: DesktopOnboardingResumePhase | 'product',
      properties?: DesktopOnboardingTraceProperties
    ) => {
      analytics.capture('onboarding/step_exited', {
        step: phase,
        next_step: nextStep,
        action,
        duration_ms: analytics.durationSince(stepStartedAtRef.current),
        ...properties,
      });
    },
    [analytics, phase]
  );
  const advanceTo = useCallback(
    (
      next: DesktopOnboardingResumePhase,
      action: 'continue' | 'back' | 'skip' | 'authenticated' = 'continue',
      properties?: DesktopOnboardingTraceProperties
    ) => {
      captureStepExit(action, next, properties);
      setPersistedPhase(next);
    },
    [captureStepExit, setPersistedPhase]
  );
  // A signed-in account would only flash the login step, which advances itself.
  const visitsLogin = hasLoginStep && !(cloudAccount && session.status === 'authenticated');
  const workspaceStepAhead = multiWorkspace && enteredSoleWorkspace === null;
  const goAfterCeremony = useCallback(
    () =>
      advanceTo(visitsLogin ? 'login' : workspaceStepAhead ? 'workspace' : 'providers', 'continue'),
    [advanceTo, visitsLogin, workspaceStepAhead]
  );
  const goAfterLogin = useCallback(
    () => advanceTo(workspaceStepAhead ? 'workspace' : 'providers', 'authenticated'),
    [advanceTo, workspaceStepAhead]
  );
  const startWithoutAccount = useCallback(() => {
    advanceTo('providers', 'skip');
    signInRequestStore.set('none');
  }, [advanceTo]);
  const goBeforeProviders = useCallback(
    () =>
      advanceTo(
        multiWorkspace && soleWorkspace === null ? 'workspace' : visitsLogin ? 'login' : 'ceremony',
        'back'
      ),
    [advanceTo, multiWorkspace, soleWorkspace, visitsLogin]
  );
  // The onboarding route publishes no workspace context, and a reload loses it. Mounted
  // steps stay mounted while it is restored; the Workspace step commits its own choice.
  const soleContextMissing =
    enteredSoleWorkspace !== null &&
    phase !== 'ceremony' &&
    phase !== 'login' &&
    phase !== 'workspace' &&
    currentWorkspaceId !== enteredSoleWorkspace.id;
  useEffect(() => {
    if (!soleContextMissing || enteredSoleWorkspace === null) return;
    setWorkspaceContext({
      slug: enteredSoleWorkspace.slug,
      workspaceId: enteredSoleWorkspace.id as WorkspaceId,
    });
  }, [enteredSoleWorkspace, setWorkspaceContext, soleContextMissing]);

  // The summary must tell the truth about a pending setup: a failed task is
  // not "still progressing", and a deleted one is no longer pending at all.
  // A successful setup is REPLACED by a published AgentConfig under the same
  // id, so the config check must come first or success reads as "missing".
  const providerSetups = useAtomValue(getAllProviderSetupsAtom);
  const agentConfigs = useAtomValue(getAllAgentConfigAtom);
  const retryProviderSetup = useSetAtom(cmdRetryProviderSetupAtom);
  const lodyAgentSpotlightEnabled = useAtomValue(lodyAgentSpotlightEnabledAtom);
  const setLodyAgentSpotlightSeen = useSetAtom(lodyAgentSpotlightSeenAtom);
  const selectedSetupId =
    draft.provider?.kind === 'providerSetup' ? draft.provider.providerSetupId : null;
  const localMachineId = useAtomValue(localMachineIdAtom);
  const selectedSetupMachineIds = useMemo(
    () => (selectedSetupId !== null && localMachineId !== null ? [localMachineId] : []),
    [localMachineId, selectedSetupId]
  );
  useMachineFlockAgentConfigsForMachineIds(selectedSetupMachineIds);
  const summaryAgent = resolveDesktopOnboardingSummaryAgent(
    draft.provider,
    providerSetups,
    agentConfigs
  );
  const failedProviderSetup =
    selectedSetupId === null
      ? undefined
      : providerSetups.find((setup) => setup.id === selectedSetupId && setup.status === 'failed');

  useEffect(() => {
    if (!flowStartedCapturedRef.current) {
      flowStartedCapturedRef.current = true;
      analytics.capture(
        persistedPhase === null ? 'onboarding/flow_started' : 'onboarding/flow_resumed',
        {
          initial_step: phase,
          resumed: persistedPhase !== null,
          cloud_account: cloudAccount,
          multi_workspace: multiWorkspace,
        }
      );
    }
    if (viewedPhaseRef.current === phase) return;
    viewedPhaseRef.current = phase;
    stepStartedAtRef.current = analytics.now();
    const stepIndex = visibleSteps.indexOf(phase);
    analytics.capture('onboarding/step_viewed', {
      step: phase,
      step_index: stepIndex === -1 ? null : stepIndex + 1,
      step_count: visibleSteps.length,
      provider_selection_kind: draft.provider?.kind ?? 'none',
      project_kind: draft.project?.kind ?? 'none',
      agent_state: phase === 'summary' ? summaryAgent.state : undefined,
    });
  }, [
    analytics,
    cloudAccount,
    draft.project?.kind,
    draft.provider?.kind,
    multiWorkspace,
    persistedPhase,
    phase,
    summaryAgent.state,
    visibleSteps,
  ]);

  useEffect(() => {
    if (selectedSetupId === null) {
      providerSetupTraceRef.current = null;
      return;
    }
    const traceKey = `${selectedSetupId}:${summaryAgent.state}:${failedProviderSetup?.attempt ?? 0}`;
    if (providerSetupTraceRef.current === traceKey) return;
    providerSetupTraceRef.current = traceKey;
    if (summaryAgent.state === 'preparing') {
      analytics.capture('onboarding/operation_started', {
        step: phase,
        operation: 'agent_setup',
        attempt: failedProviderSetup?.attempt ?? null,
      });
      return;
    }
    if (summaryAgent.state === 'ready') {
      analytics.capture('onboarding/operation_succeeded', {
        step: phase,
        operation: 'agent_setup',
      });
      return;
    }
    if (failedProviderSetup) {
      console.error('[onboarding] Agent setup failed:', {
        id: failedProviderSetup.id,
        machineId: failedProviderSetup.machineId,
        agentName: failedProviderSetup.config.name,
        failureCode: failedProviderSetup.failureCode,
        attempt: failedProviderSetup.attempt,
      });
      analytics.capture('onboarding/operation_failed', {
        step: phase,
        operation: 'agent_setup',
        failure_code: failedProviderSetup.failureCode ?? 'agent_setup_failed',
        attempt: failedProviderSetup.attempt,
        retryable: true,
      });
      return;
    }
    analytics.capture('onboarding/operation_failed', {
      step: phase,
      operation: 'agent_setup',
      failure_code: 'agent_setup_missing',
      retryable: false,
    });
  }, [analytics, failedProviderSetup, phase, selectedSetupId, summaryAgent.state]);

  const completeOnboarding = useCallback(
    async (
      entryPoint: NonNullable<DesktopOnboardingCompletion['entryPoint']>,
      extra?: Pick<DesktopOnboardingCompletion, 'openSettings'>
    ) => {
      if (lodyAgentSpotlightEnabled || entryPoint === 'lody_agent_setup') {
        setLodyAgentSpotlightSeen(true);
      }
      return onCompleted({
        entryPoint,
        sourceStep: phase,
        sourceStepDurationMs: analytics.durationSince(stepStartedAtRef.current),
        ...extra,
      });
    },
    [analytics, lodyAgentSpotlightEnabled, onCompleted, phase, setLodyAgentSpotlightSeen]
  );

  useEffect(() => {
    if (phase === 'ceremony') {
      audioHandoffStoppedRef.current = false;
      return undefined;
    }
    if (audioHandoffStoppedRef.current) return undefined;
    audioHandoffStoppedRef.current = true;
    stopOnboardingAudio(3.2);
    return undefined;
  }, [phase, stopOnboardingAudio]);

  const screens: Record<DesktopOnboardingResumePhase, ReactNode> = {
    ceremony: (
      <OnboardingCeremony
        key="ceremony"
        audio={onboardingAudio}
        playing
        onFinish={goAfterCeremony}
      />
    ),
    login: cloudAccount ? (
      <LoginScreen
        key="login"
        onBack={() => {
          // Back to the choice, which the local tree shows.
          if (localWorkspaces) signInRequestStore.set('none');
          else advanceTo('ceremony', 'back');
        }}
        onNext={goAfterLogin}
        onUseLocally={localWorkspaces ? startWithoutAccount : undefined}
      />
    ) : (
      <StartChoiceScreen
        key="start"
        onBack={() => advanceTo('ceremony', 'back')}
        onSignIn={() => signInRequestStore.set('requested')}
        onUseLocally={startWithoutAccount}
      />
    ),
    workspace: (
      <WorkspaceScreen
        key="workspace"
        onBack={() => advanceTo(cloudAccount && visitsLogin ? 'login' : 'ceremony', 'back')}
        onNext={() => advanceTo('providers')}
        autoConfirmWorkspaceId={soleWorkspace?.id ?? null}
      />
    ),
    providers: (
      <ProvidersScreen
        key="providers"
        onBack={goBeforeProviders}
        onSkip={() => {
          setDraft({ provider: null, project: null });
          advanceTo('summary', 'skip', { provider_selection_kind: 'none' });
        }}
        onNext={(provider) => {
          setDraft({ provider, project: null });
          advanceTo('projects', 'continue', { provider_selection_kind: provider.kind });
        }}
        onSetupLodyAgent={(machineId) => {
          setLodyAgentSpotlightSeen(true);
          if (draft.project === null) {
            setDraft({
              provider: { kind: 'lodyAgentSetup', machineId, agentName: 'Lody Agent' },
              project: null,
            });
            advanceTo('projects', 'continue', { provider_selection_kind: 'lodyAgentSetup' });
            return;
          }
          void completeOnboarding('lody_agent_setup', {
            openSettings: { tab: 'lody-agent', machineId },
          });
        }}
      />
    ),
    projects: (
      <ProjectsScreen
        key="projects"
        onBack={() => advanceTo('providers', 'back')}
        onSkip={() => {
          setDraft((previous) => ({ ...previous, project: null }));
          if (draft.provider?.kind === 'lodyAgentSetup') {
            void completeOnboarding('lody_agent_setup', {
              openSettings: { tab: 'lody-agent', machineId: draft.provider.machineId },
            });
            return;
          }
          advanceTo('summary', 'skip', { project_kind: 'none' });
        }}
        onComplete={(project) => {
          setDraft((previous) => ({ ...previous, project }));
          if (draft.provider?.kind === 'lodyAgentSetup') {
            void completeOnboarding('lody_agent_setup', {
              openSettings: { tab: 'lody-agent', machineId: draft.provider.machineId },
            });
            return;
          }
          advanceTo(
            project.kind === 'local' && draft.provider?.kind === 'agentConfig'
              ? 'firstTask'
              : 'summary',
            'continue',
            { project_kind: project.kind }
          );
        }}
      />
    ),
    firstTask:
      draft.provider?.kind === 'agentConfig' && draft.project ? (
        <FirstTaskScreen
          key="firstTask"
          agentConfigId={draft.provider.agentConfigId}
          project={draft.project}
          onBack={() => advanceTo('projects', 'back')}
          onAgentConfigChange={(config) => {
            setDraft((previous) => ({
              ...previous,
              provider: {
                kind: 'agentConfig',
                agentConfigId: config.id,
                agentName: config.name,
              },
            }));
          }}
          onSkip={() => {
            void completeOnboarding('first_task_skip');
          }}
          onContinue={() => {
            return completeOnboarding('first_task');
          }}
        />
      ) : null,
    summary: (
      <SummaryScreen
        key="summary"
        agentState={summaryAgent.state}
        agentName={summaryAgent.name}
        agentFailureCode={failedProviderSetup?.failureCode}
        projectName={draft.project?.name}
        onRetryAgent={
          failedProviderSetup ? () => retryProviderSetup(failedProviderSetup.id) : undefined
        }
        onBack={() => advanceTo(draft.project ? 'projects' : 'providers', 'back')}
        onComplete={() => {
          void completeOnboarding('summary');
        }}
      />
    ),
  };

  return (
    <MotionConfig reducedMotion="user">
      <OnboardingStepsProvider steps={visibleSteps}>
        <div {...stylex.props(styles.overlay)}>
          <WindowDragStrip xstyle={styles.dragStrip} />
          {phase === 'ceremony' ? (
            <div {...stylex.props(styles.screen)}>{screens[phase]}</div>
          ) : (
            <div {...stylex.props(styles.screen)}>
              <OnboardingShellHost>{screens[phase]}</OnboardingShellHost>
            </div>
          )}
        </div>
      </OnboardingStepsProvider>
    </MotionConfig>
  );
}
