import type { Meta, StoryObj } from '@storybook/react';
import { fn } from 'storybook/test';
import { E2eeGetAppLink } from '@/components/e2ee/e2ee-get-app-link';
import { E2eeSavedCreationRequests } from '@/components/e2ee/e2ee-saved-creation-requests';
import { CreateWorkspacePage } from '@/components/pages/create-workspace-page';
import { E2eeWorkspaceCreationOption } from '@/components/pages/e2ee-workspace-creation-option';

const meta = {
  title: 'Pages/EncryptedWorkspaceCreation',
  component: CreateWorkspacePage,
  parameters: { layout: 'fullscreen' },
  args: {
    workspaceName: 'Acme',
    workspaceSlug: 'acme',
    slugAvailable: true,
    hasExistingWorkspaces: true,
    onWorkspaceNameChange: fn(),
    onWorkspaceSlugChange: fn(),
    onResetWorkspaceSlug: fn(),
    onSubmit: fn(),
  },
} satisfies Meta<typeof CreateWorkspacePage>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Available: Story = {
  args: {
    creationOptions: (
      <E2eeWorkspaceCreationOption
        selected
        supported
        disabled={false}
        paidRequired={false}
        onChange={fn()}
      />
    ),
  },
};
export const UnsupportedHost: Story = {
  args: {
    creationOptions: (
      <E2eeWorkspaceCreationOption
        selected={false}
        supported={false}
        disabled={false}
        paidRequired={false}
        onChange={fn()}
      />
    ),
    belowSubmit: <E2eeGetAppLink />,
  },
};
/** Someone without a workspace, where encrypted ones can be created. */
export const FirstWorkspace: Story = {
  args: {
    workspaceName: '',
    workspaceSlug: '',
    slugAvailable: false,
    hasExistingWorkspaces: false,
    onSwitchAccount: fn(),
    creationOptions: (
      <E2eeWorkspaceCreationOption
        selected={false}
        supported
        disabled={false}
        paidRequired={false}
        onChange={fn()}
      />
    ),
  },
};
export const Creating: Story = {
  args: {
    creating: true,
    creatingLabel: 'Creating Acme…',
    creationOptions: (
      <E2eeWorkspaceCreationOption
        selected
        supported
        disabled
        paidRequired={false}
        onChange={fn()}
      />
    ),
  },
};
export const PendingRequests: Story = {
  args: {
    ...Available.args,
    onBackToWorkspace: fn(),
    savedRequests: (
      <E2eeSavedCreationRequests
        lists={{
          active: [
            { accountId: 'story-lin', requestId: 'story-request', name: 'Studio', slug: 'studio' },
          ],
          archived: [],
        }}
        busy={false}
        canResumeOrDelete
        onResume={fn()}
        onArchive={fn()}
        onDelete={fn()}
      />
    ),
  },
};
