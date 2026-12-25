import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import {
  OFFICIAL_MCP_TEMPLATES,
  createMcpServerFromOfficialTemplate,
  type McpServerId,
  type WorkspaceMcpServerMeta,
} from '@lody/shared';
import { Tooltip } from '@lody/ui/tooltip';
import { OfficialMcpGallery } from '@/components/settings/mcp-official-catalog';
import type { McpLocalState, McpMachineState } from '@/components/settings/mcp-row-state';
import { McpServerRow } from '@/components/settings/mcp-setting';
import { settingsRecordsCard } from '@/components/settings/compact-layout';
import { settingsSurface as surface } from '@/components/settings/surface';

const storyLayout = stylex.create({
  dialog: { marginInline: 'auto', maxWidth: '812px', padding: '16px' },
  page: { marginInline: 'auto', maxWidth: '728px', padding: '16px' },
});

const template = (id: string) => {
  const found = OFFICIAL_MCP_TEMPLATES.find((candidate) => candidate.id === id);
  if (!found) throw new Error(`Unknown template ${id}`);
  return found;
};
const entry = (id: string, enabledByDefault = false): WorkspaceMcpServerMeta =>
  createMcpServerFromOfficialTemplate(template(id), {
    id: `story-${id}` as McpServerId,
    now: 1,
    enabledByDefault,
  });

/** The add dialog's Integrations tab: three services per row, two already added. */
export const Gallery: StoryObj = {
  render: () => (
    <div {...stylex.props(storyLayout.dialog)}>
      <OfficialMcpGallery
        templates={OFFICIAL_MCP_TEMPLATES}
        added={
          new Map([
            ['context7', entry('context7')],
            ['linear', entry('linear')],
          ])
        }
        onAdd={() => undefined}
        onOpen={() => undefined}
      />
    </div>
  ),
};

const laptop = (state: McpMachineState['state'], toolCount?: number) => ({
  id: 'laptop',
  name: 'Laptop',
  local: true,
  state,
  ...(toolCount !== undefined ? { toolCount } : {}),
});
const server = (state: McpMachineState['state']) => ({
  id: 'server',
  name: 'Build server',
  state,
});
const rows: Array<{
  id: string;
  local: McpLocalState;
  machines: McpMachineState[];
  enabledByDefault?: boolean;
}> = [
  {
    id: 'context7',
    local: { kind: 'ready', toolCount: 2 },
    machines: [laptop('available', 2), server('available')],
    enabledByDefault: true,
  },
  {
    id: 'linear',
    local: {
      kind: 'ready',
      toolCount: 6,
      tools: [
        {
          name: 'list_issues',
          description: 'List issues in the workspace, filtered by team, state or assignee.',
        },
        { name: 'get_issue', description: 'Read one issue with its comments and attachments.' },
        {
          name: 'create_issue',
          description: 'Create an issue in a team, optionally with labels and a project.',
        },
        {
          name: 'update_issue',
          description: 'Change an issue’s state, assignee, priority or description.',
        },
        { name: 'list_projects', description: 'List projects and their progress.' },
        { name: 'search_documentation', description: 'Search Linear’s product documentation.' },
      ],
    },
    machines: [laptop('available', 6), server('needs_sign_in')],
  },
  {
    id: 'notion',
    local: { kind: 'authorization_required' },
    machines: [laptop('needs_sign_in'), server('offline')],
  },
  { id: 'github', local: { kind: 'authorization_required' }, machines: [laptop('unchecked')] },
  { id: 'sentry', local: { kind: 'waiting' }, machines: [laptop('unchecked')] },
  { id: 'playwright', local: { kind: 'failed' }, machines: [laptop('connection_failed')] },
  { id: 'deepwiki', local: { kind: 'unchecked' }, machines: [] },
];
const custom: WorkspaceMcpServerMeta = {
  id: 'files' as McpServerId,
  name: 'Workspace files',
  description: 'Expose project files to the agent.',
  transport: 'stdio',
  connection: { transport: 'stdio', command: '/usr/local/bin/mcp-files' },
  createdAt: 1,
  updatedAt: 1,
};

/** Settings → MCP: one list; official entries carry their logo, state and machines. */
export const SettingsList: StoryObj = {
  render: () => (
    <Tooltip.Provider delay={200}>
      <div {...stylex.props(storyLayout.page)}>
        <div {...stylex.props(settingsRecordsCard)}>
          {rows.map((row, index) => (
            <div key={row.id} {...stylex.props(surface.line, index > 0 && surface.lineRuled)}>
              <McpServerRow
                server={entry(row.id, row.enabledByDefault)}
                template={template(row.id)}
                local={row.local}
                machines={row.machines}
                onCheck={() => undefined}
                onEdit={() => undefined}
                onToggleDefault={() => undefined}
                onRemove={() => undefined}
              />
            </div>
          ))}
          <div {...stylex.props(surface.line, surface.lineRuled)}>
            <McpServerRow
              server={custom}
              local={{ kind: 'ready', toolCount: 3 }}
              machines={[laptop('available', 3)]}
              onCheck={() => undefined}
              onEdit={() => undefined}
              onToggleDefault={() => undefined}
              onRemove={() => undefined}
            />
          </div>
        </div>
      </div>
    </Tooltip.Provider>
  ),
};

const meta = { title: 'Settings/McpOfficialCatalog' } satisfies Meta;
export default meta;
