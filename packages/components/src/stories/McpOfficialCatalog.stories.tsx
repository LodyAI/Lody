import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import {
  OFFICIAL_MCP_TEMPLATES,
  createMcpServerFromOfficialTemplate,
  type McpServerId,
  type OfficialMcpTemplateId,
} from '@lody/shared';
import {
  OfficialMcpCatalog,
  type OfficialMcpCardModel,
  type OfficialMcpLocalState,
  type OfficialMcpMachineState,
} from '@/components/settings/mcp-official-catalog';

const storyLayout = stylex.create({
  frame: { marginInline: 'auto', maxWidth: '880px', padding: '16px' },
});

const template = (id: OfficialMcpTemplateId) => {
  const found = OFFICIAL_MCP_TEMPLATES.find((candidate) => candidate.id === id);
  if (!found) throw new Error(`Unknown template ${id}`);
  return found;
};
const added = (
  id: OfficialMcpTemplateId,
  local: OfficialMcpLocalState,
  machines: OfficialMcpMachineState[],
  enabledByDefault = false
): OfficialMcpCardModel => ({
  template: template(id),
  entry: createMcpServerFromOfficialTemplate(template(id), {
    id: `story-${id}` as McpServerId,
    now: 1,
    enabledByDefault,
  }),
  local,
  machines,
});
const laptop = (state: OfficialMcpMachineState['state'], toolCount?: number) => ({
  id: 'laptop',
  name: 'Laptop',
  local: true,
  state,
  ...(toolCount !== undefined ? { toolCount } : {}),
});
const server = (state: OfficialMcpMachineState['state']) => ({
  id: 'server',
  name: 'Build server',
  state,
});

const cards: OfficialMcpCardModel[] = OFFICIAL_MCP_TEMPLATES.map((entry) => {
  switch (entry.id) {
    case 'context7':
      return added(
        'context7',
        { kind: 'ready', toolCount: 2 },
        [laptop('ready', 2), server('ready')],
        true
      );
    case 'linear':
      return added('linear', { kind: 'ready', toolCount: 23 }, [
        laptop('ready', 23),
        server('authorization_required'),
        { id: 'studio', name: 'Studio Mac', state: 'ready', toolCount: 23 },
        { id: 'devbox', name: 'Devbox', state: 'unknown' },
        { id: 'ci', name: 'CI runner', state: 'unavailable' },
      ]);
    case 'notion':
      return added('notion', { kind: 'authorization_required' }, [
        laptop('authorization_required'),
        server('unknown'),
      ]);
    case 'github':
      return added('github', { kind: 'authorization_required' }, [laptop('unknown')]);
    case 'playwright':
      return added('playwright', { kind: 'failed' }, [laptop('unavailable')]);
    case 'sentry':
      return added('sentry', { kind: 'waiting' }, [laptop('unknown')]);
    case 'deepwiki':
      return added('deepwiki', { kind: 'unchecked' }, []);
    default:
      return { template: entry, local: { kind: 'unchecked' }, machines: [] };
  }
});

const meta = {
  title: 'Settings/McpOfficialCatalog',
  component: OfficialMcpCatalog,
  args: {
    cards,
    onAdd: () => undefined,
    onConfigure: () => undefined,
    onAuthorize: () => undefined,
    onCheck: () => undefined,
    onToggleDefault: () => undefined,
    onRemove: () => undefined,
  },
  decorators: [
    (Story) => (
      <div {...stylex.props(storyLayout.frame)}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof OfficialMcpCatalog>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Every state a card can show: not added, ready, partly ready, sign-in, token, failed, waiting. */
export const AllStates: Story = {};
export const NothingAdded: Story = {
  args: {
    cards: OFFICIAL_MCP_TEMPLATES.map((entry) => ({
      template: entry,
      local: { kind: 'unchecked' as const },
      machines: [],
    })),
  },
};
