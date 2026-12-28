import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import { fn } from 'storybook/test';
import { OnboardingCeremony } from '@/components/onboarding';

const storyLayout = stylex.create({
  frame: {
    position: 'relative',
    minHeight: '720px',
    width: '100%',
    backgroundColor: '#f4f7f8',
  },
});

const silentAudio = {
  start: () => undefined,
  setEnergy: () => undefined,
  setLayers: () => undefined,
};

const meta = {
  title: 'Onboarding/OnboardingCeremony',
  component: OnboardingCeremony,
  parameters: {
    layout: 'fullscreen',
  },
  tags: ['autodocs'],
  args: {
    playing: true,
    audio: silentAudio,
    onFinish: fn(),
  },
  decorators: [
    (Story) => (
      <div {...stylex.props(storyLayout.frame)}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof OnboardingCeremony>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Interactive: Story = {};

export const Paused: Story = {
  args: {
    playing: false,
  },
};
