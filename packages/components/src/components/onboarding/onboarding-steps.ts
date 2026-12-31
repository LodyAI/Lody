import { createContext, createElement, useContext, type ReactNode } from 'react';
import type { WorkspaceSummary, WorkspacesState } from '@lody/platform';

const ALL_ONBOARDING_STEPS = [
  'ceremony',
  'login',
  'language',
  'theme',
  'appearance',
  'workspace',
  'invite',
  'providers',
  'projects',
  'firstTask',
  'summary',
] as const;

export type OnboardingStepKey = (typeof ALL_ONBOARDING_STEPS)[number];

export function getDesktopOnboardingSteps(input: {
  cloudAccount: boolean;
  multiWorkspace: boolean;
  /** Offers signing in, or starting without an account. */
  localWorkspaces: boolean;
  /** The account has exactly one enterable workspace, so there is nothing to choose. */
  soleWorkspace: boolean;
}): readonly OnboardingStepKey[] {
  return [
    'ceremony',
    ...(input.cloudAccount || input.localWorkspaces ? (['login'] as const) : []),
    ...(input.multiWorkspace && !input.soleWorkspace ? (['workspace'] as const) : []),
    'providers',
    'projects',
    'firstTask',
  ];
}

/** A possibly encrypted workspace still needs the Workspace step, which verifies its mode. */
export function resolveSoleOnboardingWorkspace(
  state: WorkspacesState,
  mayBeEncrypted: (workspace: WorkspaceSummary) => boolean
): { id: string; slug: string; active: boolean } | null {
  if (state.status !== 'ready' || state.incomplete || state.workspaces.length !== 1) return null;
  const [workspace] = state.workspaces;
  if (!workspace?.slug || mayBeEncrypted(workspace)) return null;
  return {
    id: workspace.id,
    slug: workspace.slug,
    active: workspace.id === state.activeWorkspaceId,
  };
}

const DEFAULT_DESKTOP_STEPS = getDesktopOnboardingSteps({
  cloudAccount: true,
  multiWorkspace: true,
  localWorkspaces: true,
  soleWorkspace: false,
});

const OnboardingStepsContext = createContext<readonly OnboardingStepKey[] | null>(null);

export function OnboardingStepsProvider({
  steps,
  children,
}: {
  steps: readonly OnboardingStepKey[];
  children: ReactNode;
}) {
  return createElement(OnboardingStepsContext.Provider, { value: steps }, children);
}

export function getOnboardingStepOrderIndex(step: OnboardingStepKey): number {
  return ALL_ONBOARDING_STEPS.indexOf(step);
}

export function useOnboardingStepPosition(step: OnboardingStepKey): {
  current: number;
  total: number;
} {
  const providedSteps = useContext(OnboardingStepsContext);
  if (step === 'ceremony') {
    return { current: 1, total: 1 };
  }
  const setupSteps = (providedSteps ?? DEFAULT_DESKTOP_STEPS).filter(
    (candidate) => candidate !== 'ceremony'
  );
  const resolvedStep =
    step === 'summary' && !setupSteps.includes('summary') && setupSteps.includes('firstTask')
      ? 'firstTask'
      : step;
  const index = setupSteps.indexOf(resolvedStep);
  if (index === -1) {
    return { current: 1, total: 1 };
  }
  return {
    current: index + 1,
    total: setupSteps.length,
  };
}
