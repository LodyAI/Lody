import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import type { McpServerId, WorkspaceMcpServerMeta } from '@lody/shared';
import { Tooltip } from '@lody/ui/tooltip';
import { McpServerRow } from '@/components/settings/mcp-setting';
const storyLayout = stylex.create({
  frame: {
    'margin-inline': 'auto',
    width: '640px',
    padding: 'calc(var(--spacing) * 4)',
  },
});

const base: WorkspaceMcpServerMeta = {
  id: 'files' as McpServerId,
  name: 'Workspace files',
  transport: 'stdio',
  connection: {
    transport: 'stdio',
    command: '/usr/local/bin/mcp-files',
    args: ['--root', '${PROJECT_ROOT}'],
  },
  createdAt: 1,
  updatedAt: 1,
};

const meta = {
  title: 'Settings/McpServerRow',
  component: McpServerRow,
  args: {
    server: base,
    local: { kind: 'unchecked' },
    machines: [],
    onCheck: () => undefined,
    onEdit: () => undefined,
    onToggleDefault: () => undefined,
    onRemove: () => undefined,
  },
  decorators: [
    (Story) => (
      <Tooltip.Provider delay={200}>
        <div {...stylex.props(storyLayout.frame)}>
          <Story />
        </div>
      </Tooltip.Provider>
    ),
  ],
} satisfies Meta<typeof McpServerRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Stdio: Story = {};
export const SelectedByDefault: Story = {
  args: { server: { ...base, enabledByDefault: true } },
};
export const WithDescription: Story = {
  args: { server: { ...base, description: 'Expose project files to the agent.' } },
};
export const Http: Story = {
  args: {
    server: {
      ...base,
      id: 'search' as McpServerId,
      name: 'Search',
      transport: 'http',
      connection: { transport: 'http', url: 'https://mcp.example.com/mcp' },
    },
  },
};
export const AuthorizationRequired: Story = {
  args: {
    ...Http.args,
    local: { kind: 'authorization_required' },
    machines: [{ id: 'laptop', name: 'Laptop', local: true, state: 'authorization_required' }],
  },
};
export const WithoutConnection: Story = {
  args: {
    server: {
      ...base,
      id: 'draft' as McpServerId,
      name: 'Not configured yet',
      connection: undefined,
    },
    local: { kind: 'unavailable' },
  },
};

const tools = [
  { name: 'read_file', description: 'Read a project file.' },
  { name: 'list_directory', description: 'List files in a directory.' },
  { name: 'search_files' },
];
export const Connected: Story = {
  args: {
    local: { kind: 'ready', toolCount: tools.length, tools },
    machines: [
      { id: 'laptop', name: 'Laptop', local: true, state: 'ready', toolCount: tools.length },
      { id: 'server', name: 'Build server', state: 'ready', toolCount: tools.length },
    ],
  },
};
export const Connecting: Story = { args: { local: { kind: 'checking' } } };
export const ConnectionFailed: Story = { args: { local: { kind: 'failed' } } };
export const NoTools: Story = { args: { local: { kind: 'ready', toolCount: 0, tools: [] } } };
export const ManyTools: Story = {
  args: {
    local: {
      kind: 'ready',
      toolCount: 24,
      tools: Array.from({ length: 24 }, (_, i) => ({ name: `workspace_project_tool_${i}` })),
    },
  },
};
