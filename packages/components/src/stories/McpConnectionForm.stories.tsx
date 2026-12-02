import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import {
  OFFICIAL_MCP_TEMPLATES,
  createMcpServerFromOfficialTemplate,
  type McpServerId,
  type WorkspaceMcpServerMeta,
} from '@lody/shared';
import { McpConnectionForm } from '@/components/settings/mcp-connection-form';
import { McpAuthenticationView } from '@/components/settings/mcp-authentication-view';
import { settingsCatalog } from '@/components/settings/surface';
import { useTranslation } from 'react-i18next';
const formPreview = stylex.create({ fill: { minHeight: 0, flex: '1' } });
const storyLayout = stylex.create({
  stack: {
    'margin-inline': 'auto',
    display: 'flex',
    height: '620px',
    width: '620px',
    'flex-direction': 'column',
    gap: 'calc(var(--spacing) * 4)',
    overflow: 'hidden',
    'border-radius': 'var(--radius-lg)',
    'border-style': 'solid',
    'border-width': '1px',
    'background-color': 'hsl(var(--background) / 1)',
    padding: 'calc(var(--spacing) * 4)',
  },
});

const stdioEntry: WorkspaceMcpServerMeta = {
  id: 'stdio-files' as WorkspaceMcpServerMeta['id'],
  name: 'Workspace files',
  description: 'Expose project files to the agent.',
  transport: 'stdio',
  connection: {
    transport: 'stdio',
    command: '/usr/local/bin/mcp-files',
    args: ['--root', '${PROJECT_ROOT}'],
    env: { LOG_LEVEL: 'info' },
    envPassthrough: ['PROJECT_ROOT'],
  },
  enabledByDefault: true,
  createdAt: 1,
  updatedAt: 1,
};

const httpEntry: WorkspaceMcpServerMeta = {
  id: 'http-search' as WorkspaceMcpServerMeta['id'],
  name: 'Search',
  transport: 'http',
  connection: {
    transport: 'http',
    url: 'https://mcp.example.com/mcp',
    bearerToken: '${SEARCH_TOKEN}',
  },
  createdAt: 1,
  updatedAt: 1,
};

const meta = {
  title: 'Settings/McpConnectionForm',
  component: McpConnectionForm,
  args: { onSubmit: () => undefined, onCancel: () => undefined, xstyle: formPreview.fill },
  decorators: [
    // Mirrors the settings dialog that hosts the form: a fixed-height panel the
    // form's own scroll body and sticky footer size themselves against. The
    // panel pads its content; the form has no padding of its own.
    (Story) => (
      <div {...stylex.props(storyLayout.stack)}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof McpConnectionForm>;

export default meta;
type Story = StoryObj<typeof meta>;

export const StdioEmpty: Story = {};
export const StdioConfigured: Story = { args: { initialEntry: stdioEntry } };
export const HttpEmpty: Story = {
  args: { initialEntry: { ...httpEntry, name: '', connection: undefined } },
};
export const HttpWithEnvironmentToken: Story = { args: { initialEntry: httpEntry } };
export const SaveFailedLocally: Story = {
  args: {
    initialEntry: stdioEntry,
    error:
      'Saved on this device, but the workspace has not synced yet (offline). Keep this editor open and retry when the connection recovers.',
  },
};

const official = (id: string) => {
  const template = OFFICIAL_MCP_TEMPLATES.find((candidate) => candidate.id === id);
  if (!template) throw new Error(`Unknown official MCP template ${id}`);
  return createMcpServerFromOfficialTemplate(template, {
    id: `story-${id}` as McpServerId,
    now: 1,
  });
};

/** Adding an OAuth service from its card: prefilled, signed in only after saving. */
export const OfficialOAuthAdd: Story = {
  args: {
    initialEntry: official('linear'),
    access: 'oauth',
    hideDescription: true,
    advancedCredentials: true,
    authentication: () => <SaveFirstHint />,
  },
};
/** The same service after saving: the editor stays open on its sign-in section. */
export const OfficialOAuthSaved: Story = {
  args: {
    initialEntry: official('linear'),
    access: 'oauth',
    hideDescription: true,
    advancedCredentials: true,
    authentication: () => (
      <McpAuthenticationView
        status={{
          type: 'mcp/authentication',
          status: 'required',
          hasCredentials: false,
          reason: 'oauth_required',
        }}
        client={{ id: '', secret: '' }}
        onClientChange={() => undefined}
        onAction={() => undefined}
      />
    ),
  },
};
/** A token service: the bearer field takes a token kept on this machine, or a `${VAR}`. */
export const OfficialTokenAdd: Story = {
  args: {
    initialEntry: official('github'),
    access: 'token',
    hideDescription: true,
    advancedCredentials: true,
    tokenHint:
      'Enter a personal access token as the bearer token to keep it only on this machine, or enter ${GITHUB_PERSONAL_ACCESS_TOKEN} to read it from each machine’s environment.',
  },
};

function SaveFirstHint() {
  const { t } = useTranslation();
  return (
    <p {...stylex.props(settingsCatalog.blockHint)}>{t('settings.mcp.official.hint.oauth')}</p>
  );
}
