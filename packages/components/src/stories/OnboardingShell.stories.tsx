import { useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import { Button } from '@lody/ui/button';
import { OnboardingBackdrop, OnboardingShell } from '@/components/onboarding';
import {
  OnboardingBackButton,
  OnboardingNextButton,
  OnboardingShellHost,
} from '@/components/onboarding/onboarding-shell';
import {
  getDesktopOnboardingSteps,
  OnboardingStepsProvider,
  type OnboardingStepKey,
} from '@/components/onboarding/onboarding-steps';
const storyLayoutStyles = stylex.create({
  canvas: {
    borderRadius: 'var(--radius-md)',
    borderStyle: 'dashed',
    borderWidth: '1px',
    borderColor: 'color-mix(in oklab, hsl(var(--border) / 1) 60%, transparent)',
    padding: 'calc(var(--spacing) * 8)',
    textAlign: 'center',
    fontSize: 'var(--text-sm)',
    lineHeight: 'var(--text-sm--line-height)',
    color: 'hsl(var(--muted-foreground) / 1)',
  },
});

const storyLayout = stylex.create({
  frame: {
    position: 'relative',
    'min-height': '640px',
    width: '100%',
  },
  row: {
    position: 'relative',
    'z-index': '10',
    display: 'flex',
    'min-height': '640px',
    'align-items': 'center',
    'justify-content': 'center',
    padding: 'calc(var(--spacing) * 8)',
  },
});

/**
 * Wraps the shell in the same backdrop the overlay uses so stories preview
 * the production look-and-feel rather than the bare card.
 */
function OnboardingShellPreviewWrapper({ children }: { children: React.ReactNode }) {
  return (
    <div {...stylex.props(storyLayout.frame)}>
      <OnboardingBackdrop />
      <div {...stylex.props(storyLayout.row)}>{children}</div>
    </div>
  );
}

const meta = {
  title: 'Onboarding/OnboardingShell',
  component: OnboardingShell,
  parameters: {
    layout: 'fullscreen',
  },
  tags: ['autodocs'],
  decorators: [
    (Story) => (
      <OnboardingShellPreviewWrapper>
        <Story />
      </OnboardingShellPreviewWrapper>
    ),
  ],
} satisfies Meta<typeof OnboardingShell>;

export default meta;
type Story = StoryObj<typeof meta>;

export const NarrowSingleAction: Story = {
  args: {
    stepKey: 'language',
    title: 'Choose your language',
    description: 'You can switch this anytime from settings.',
    primaryAction: <Button size="large">Next</Button>,
    children: <div {...stylex.props(storyLayoutStyles.canvas)}>Body slot</div>,
  },
};

export const WideWithBackAndNext: Story = {
  args: {
    stepKey: 'providers',
    size: 'wide',
    title: 'Connect a coding agent',
    description: 'Test at least one provider so we know your credentials work.',
    secondaryAction: (
      <Button variant="ghost" size="large">
        Back
      </Button>
    ),
    primaryAction: <Button size="large">Next</Button>,
    children: <div {...stylex.props(storyLayoutStyles.canvas)}>Body slot — wide</div>,
  },
};

export const ProjectsStep: Story = {
  args: {
    stepKey: 'projects',
    size: 'wide',
    title: 'Pick a project to start with',
    description: 'Add at least one project so Lody knows where to work.',
    secondaryAction: (
      <Button variant="ghost" size="large">
        Back
      </Button>
    ),
    primaryAction: <Button size="large">Next</Button>,
    children: <div {...stylex.props(storyLayoutStyles.canvas)}>Body slot</div>,
  },
};

const INTERACTIVE_STEPS = getDesktopOnboardingSteps({
  cloudAccount: true,
  multiWorkspace: true,
  localWorkspaces: true,
  soleWorkspace: false,
});
const SETUP_STEPS: readonly OnboardingStepKey[] = INTERACTIVE_STEPS.filter(
  (step) => step !== 'ceremony'
);

function InteractiveProgressFlow() {
  const [index, setIndex] = useState(0);
  const stepKey = SETUP_STEPS[index] ?? 'login';
  const isFirst = index === 0;
  const isLast = index === SETUP_STEPS.length - 1;

  return (
    <OnboardingStepsProvider steps={INTERACTIVE_STEPS}>
      <OnboardingShellHost>
        <OnboardingShell
          stepKey={stepKey}
          title={`Step: ${stepKey}`}
          description="Use Back and Next to verify segmented step progress and direction-aware motion."
          secondaryAction={
            isFirst ? undefined : (
              <OnboardingBackButton onClick={() => setIndex((i) => Math.max(0, i - 1))} />
            )
          }
          primaryAction={
            <OnboardingNextButton
              finish={isLast}
              onClick={() => setIndex((i) => (isLast ? 0 : i + 1))}
            />
          }
        >
          <div {...stylex.props(storyLayoutStyles.canvas)}>Active step: {stepKey}</div>
        </OnboardingShell>
      </OnboardingShellHost>
    </OnboardingStepsProvider>
  );
}

export const InteractiveStepTransitions: Story = {
  args: {
    stepKey: 'login',
    title: 'Step: login',
    children: null,
  },
  render: () => <InteractiveProgressFlow />,
};
