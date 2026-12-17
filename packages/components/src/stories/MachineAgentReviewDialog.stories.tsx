import type { Meta, StoryObj } from '@storybook/react';
import type { OwnerAgentConfigView } from '@lody/shared';
import { within, userEvent } from 'storybook/test';
import { MachineAgentReviewDialog } from '@/components/settings/machine-agent-review-dialog';
import { MachineAgentError } from '@/lib/machine-agent-control';

const custom: OwnerAgentConfigView = {
  id: 'story-agent',
  machineId: 'story-machine',
  name: 'Release helper',
  cliType: 'custom',
  agentType: 'custom-story',
  customAcp: { command: 'npx', args: ['-y', 'example-acp-agent', '--profile', 'release'] },
  env: {
    EXAMPLE_API_KEY: { set: true },
    EXAMPLE_BASE_URL: { set: true, value: 'https://api.example.com/v1' },
  },
  revision: 3,
};

const meta = {
  title: 'Settings/MachineAgentReviewDialog',
  component: MachineAgentReviewDialog,
  parameters: { layout: 'centered' },
  args: {
    open: true,
    onOpenChange: () => {},
    machineName: 'Studio Mac',
    view: custom,
    onDecide: async () => {},
  },
} satisfies Meta<typeof MachineAgentReviewDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A custom command with a stored key: the owner is asked to replace the key. */
export const CustomCommand: Story = {};

/** A builtin with its own runtime path and no key needs no key warning. */
export const BuiltinRuntimePath: Story = {
  args: {
    view: {
      ...custom,
      name: 'Codex',
      cliType: 'builtin',
      agentType: 'codex',
      customAcp: undefined,
      runtimeOverrides: { codexPath: '/opt/example/bin/codex' },
      env: {},
    },
  },
};

/** The machine did not answer; the decision can be tried again. */
export const Failed: Story = {
  args: {
    onDecide: async () => {
      throw new MachineAgentError('unavailable', 'timeout');
    },
  },
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body);
    await userEvent.click(await body.findByRole('button', { name: 'Keep' }));
  },
};

export const Mobile: Story = { parameters: { viewport: { defaultViewport: 'mobile1' } } };
