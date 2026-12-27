import type { Meta, StoryObj } from '@storybook/react';
import {
  AGENT_ROLE_VERSION,
  MEMORY_PROVIDERS,
  type AgentConfigId,
  type AgentRole,
  type AgentRoleId,
  type MachineId,
} from '@lody/shared';
import {
  MemoryAssociationList,
  MemoryConfiguredList,
  MemoryEmptyState,
  MemoryLoadingCard,
} from '@/components/settings/memory-setting';
import type { MemoryListItem } from '@/components/settings/memory-provider-model';

const assignedRole = (id: string, name: string, emoji: string): AgentRole => ({
  v: AGENT_ROLE_VERSION,
  id: id as AgentRoleId,
  ownerUserId: 'user-1',
  visibility: 'workspace',
  name,
  emoji,
  machineId: 'machine' as MachineId,
  agentConfigId: 'config-1' as AgentConfigId,
  runConfig: {},
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
});

const lodyRole = assignedRole('lody', 'Lody', '🐳');
const pauliRole = assignedRole('pauli', 'Pauli', '🐕');

const meta = {
  title: 'Settings/MemoryCatalog',
  component: MemoryAssociationList,
  args: {
    entries: [
      {
        machineId: 'machine',
        providerId: 'nowledge-mem',
        memoryId: 'reviewer',
        name: 'Code reviewer',
        description: 'Architecture decisions and lessons from code reviews.',
      },
      {
        machineId: 'machine',
        providerId: 'nowledge-mem',
        memoryId: 'designer',
        name: 'Product designer',
        description: 'Product language, interaction patterns and design decisions.',
      },
    ],
    inventory: {
      type: 'machine/memory',
      status: 'ready',
      memories: [
        {
          id: 'reviewer',
          name: 'Code reviewer',
          description: 'Architecture decisions and lessons from code reviews.',
        },
        {
          id: 'designer',
          name: 'Product designer',
          description: 'Product language, interaction patterns and design decisions.',
        },
      ],
    },
    onEdit: () => {},
    onRemove: () => {},
  },
} satisfies Meta<typeof MemoryAssociationList>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Linked: Story = {};
/**
 * A long description must not push the "linked" cluster down or wrap it: both
 * rows keep the label and avatar together, level with the name.
 */
export const AssignedRoles: Story = {
  args: {
    entries: [
      {
        machineId: 'machine',
        providerId: 'nowledge-mem',
        memoryId: 'reviewer',
        name: 'Lody',
        description:
          'Works across the public Lody repositories: it records architectural decisions, assumptions and design notes, follows up on issues, and helps maintain the code with less effort. This description is intentionally long enough to wrap several times in the story.',
      },
      {
        machineId: 'machine',
        providerId: 'nowledge-mem',
        memoryId: 'designer',
        name: 'Pauli',
        description: 'Just a small dog.',
      },
    ],
    // Without an inventory the rows show these saved snapshots, long text included.
    inventory: undefined,
    getAssignedRoles: (entry) => (entry.memoryId === 'reviewer' ? [lodyRole] : [pauliRole]),
  },
};
export const Missing: Story = {
  args: {
    inventory: {
      type: 'machine/memory',
      status: 'ready',
      memories: [{ id: 'designer', name: 'Product designer' }],
    },
  },
};
export const Offline: Story = { args: { inventory: undefined } };
export const Empty: Story = { args: { entries: [] } };

const unifiedItems: MemoryListItem[] = [
  {
    kind: 'global',
    key: 'everme:global',
    provider: MEMORY_PROVIDERS[1],
    name: 'EverMe',
    account: 'leon@lody.ai',
    ready: true,
    stage: { kind: 'ready' },
    connectedAgents: [
      { agentType: 'codex', cliType: 'builtin', displayName: 'Codex', integration: 'hook' },
      { agentType: 'claude', cliType: 'builtin', displayName: 'Claude Code', integration: 'hook' },
      { agentType: 'kimi', cliType: 'builtin', displayName: 'Kimi Code', integration: 'mcp' },
    ],
  },
  {
    kind: 'global',
    key: 'powercontext:global',
    provider: MEMORY_PROVIDERS[2],
    name: 'PowerContext',
    ready: true,
    stage: { kind: 'ready' },
    connectedAgents: [
      { agentType: 'claude', cliType: 'builtin', displayName: 'Claude Code', integration: 'hook' },
      {
        agentType: 'pi',
        cliType: 'builtin',
        displayName: 'Pi',
        integration: 'hook',
        notice: 'select_extension',
      },
    ],
  },
  {
    kind: 'role',
    key: 'nowledge-mem:lody',
    provider: MEMORY_PROVIDERS[0],
    association: {
      machineId: 'machine',
      providerId: 'nowledge-mem',
      memoryId: 'lody',
      name: 'Lody助手',
      description: '跨仓库记录架构决策与设计上下文。',
    },
    name: 'Lody助手',
    description: '跨仓库记录架构决策与设计上下文。',
    missing: false,
    assignedRoles: [lodyRole],
  },
  {
    kind: 'role',
    key: 'nowledge-mem:reviewer',
    provider: MEMORY_PROVIDERS[0],
    association: {
      machineId: 'machine',
      providerId: 'nowledge-mem',
      memoryId: 'reviewer',
      name: 'Code Reviewer',
      description: 'Architecture decisions and lessons from code reviews.',
    },
    name: 'Code Reviewer',
    description: 'Architecture decisions and lessons from code reviews.',
    missing: false,
    assignedRoles: [],
  },
];

export const UnifiedConfiguredList: Story = {
  render: () => (
    <div style={{ padding: 24, maxWidth: 820 }}>
      <MemoryConfiguredList
        machineId={'machine' as MachineId}
        items={unifiedItems}
        onManageGlobal={() => {}}
        onEditRole={() => {}}
        onRemoveRole={() => {}}
        onAssociateRole={() => {}}
      />
    </div>
  ),
};

export const PageEmptyState: Story = {
  render: () => (
    <div style={{ padding: 24, maxWidth: 820 }}>
      <MemoryEmptyState onSelectProvider={() => {}} onAdd={() => {}} />
    </div>
  ),
};

export const ProbingLoading: Story = {
  render: () => (
    <div style={{ padding: 24, maxWidth: 820 }}>
      <MemoryLoadingCard />
    </div>
  ),
};
