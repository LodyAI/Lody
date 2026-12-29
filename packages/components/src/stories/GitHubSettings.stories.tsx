import { GitHubInstallationNotice } from '@/components/settings/github-installation-notice';
import type { Meta, StoryObj } from '@storybook/react';
import { useState, type ComponentProps } from 'react';
import * as stylex from '@stylexjs/stylex';
import { settingsFlat } from '@/components/settings/material.stylex';
import { GitHubSettingsView } from '@/components/settings/github-settings-view';
import type { SettingsWorkspaceRepoWithStatus } from '@/components/settings/settings-data-cache';

/* Settings > Projects > GitHub connection, as the desktop overlay's right pane draws it: inside the
   `data-settings-surface` scope and the pane's flat material (`settingsFlat`).
   `boxed` drops the flat theme, to see the card the mobile screens keep. */

const sceneStyles = stylex.create({
  frame: {
    minHeight: '100vh',
    backgroundColor: 'hsl(var(--background) / 1)',
    paddingBlock: 'calc(var(--spacing) * 6)',
  },
});

const repo = (
  repoFullName: string,
  enabled: boolean,
  isPrivate = false
): SettingsWorkspaceRepoWithStatus => ({
  repoFullName,
  name: repoFullName.split('/')[1] ?? repoFullName,
  repositoryId: repoFullName.length,
  private: isPrivate,
  enabled,
});

const fewRepos = [
  repo('loro-dev/loro', true),
  repo('loro-dev/lody', true, true),
  repo('loro-dev/crdt-richtext', false),
  repo('LodyAI/acp-extension-core', true),
  repo('zxch3n/dotfiles', false, true),
];

const manyRepos = [
  ...fewRepos,
  repo('loro-dev/loro-prosemirror', false),
  repo('loro-dev/loro-codemirror', true),
  repo('loro-dev/loro-website', false),
  repo('LodyAI/lody-cloud', true, true),
  repo('LodyAI/acp-extension-kimi', false),
  repo('LodyAI/design-tokens', false, true),
  repo('zxch3n/blog', false),
];

type ViewProps = ComponentProps<typeof GitHubSettingsView>;

function Harness({ boxed = false, ...props }: Partial<ViewProps> & { boxed?: boolean }) {
  const [repos, setRepos] = useState(props.repos ?? fewRepos);
  const [identityEnabled, setIdentityEnabled] = useState(props.identity?.enabled ?? true);
  return (
    <div
      data-settings-surface=""
      {...stylex.props(!boxed && settingsFlat, sceneStyles.frame)}
      style={{ width: 860, paddingInline: 24 }}
    >
      <GitHubSettingsView
        canManage
        workspaceReady
        connecting={false}
        onConnect={() => {}}
        reposLoading={false}
        {...props}
        identity={{
          authorizationState: 'authorized',
          githubAccountId: '1',
          profile: { login: 'zxch3n', name: 'Zixuan Chen' },
          onAuthorize: () => {},
          ...props.identity,
          enabled: identityEnabled,
          onToggle: setIdentityEnabled,
        }}
        repos={repos}
        onToggleRepo={(name, enabled) =>
          setRepos((current) =>
            current.map((entry) => (entry.repoFullName === name ? { ...entry, enabled } : entry))
          )
        }
      />
    </div>
  );
}

const meta = {
  title: 'Settings/GitHubSettings',
  component: Harness,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof Harness>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Admin: Story = {};

export const ManyRepositories: Story = { args: { repos: manyRepos } };

export const Member: Story = { args: { canManage: false } };

export const AuthorizationNeeded: Story = {
  args: {
    identity: {
      enabled: true,
      authorizationState: 'missing',
      onToggle: () => {},
      onAuthorize: () => {},
    },
  },
};

export const IdentityOff: Story = {
  args: {
    identity: {
      enabled: false,
      authorizationState: 'missing',
      onToggle: () => {},
      onAuthorize: () => {},
    },
  },
};

export const NotInstalled: Story = { args: { repos: [] } };

export const Loading: Story = { args: { repos: [], reposLoading: true } };

export const InstallationNeedsPersonalAuthorization: Story = {
  render: () => (
    <Harness
      repos={[]}
      identity={{
        enabled: false,
        authorizationState: 'missing',
        onToggle: () => {},
        onAuthorize: () => {},
      }}
      installationNotice={
        <GitHubInstallationNotice needsAuthorization authorized={false} onAuthorize={() => {}} />
      }
    />
  ),
};
