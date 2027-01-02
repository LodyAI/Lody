import type { Meta, StoryObj } from '@storybook/react';
import { fn } from 'storybook/test';
import { E2eeSavedCreationRequests } from '@/components/e2ee/e2ee-saved-creation-requests';
import { CreateWorkspacePage } from '@/components/pages/create-workspace-page';
import { E2eeWorkspaceCreationOption } from '@/components/pages/e2ee-workspace-creation-option';

const meta = {
  title: 'Pages/EncryptedWorkspaceCreation',
  component: CreateWorkspacePage,
  parameters: { layout: 'fullscreen' },
  args: {
    workspaceName: 'Synthetic',
    workspaceSlug: 'synthetic',
    slugAvailable: true,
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
export const StandardSelected: Story = {
  args: {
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
  },
};
const studio = {
  accountId: 'story-lin',
  requestId: 'story-request',
  name: 'Studio',
  slug: 'studio',
};
const savedActions = {
  canResume: true,
  canDelete: true,
  onResume: fn(),
  onArchive: fn(),
  onDelete: fn(),
};
export const PendingRequests: Story = {
  args: {
    ...Available.args,
    onBackToWorkspace: fn(),
    savedRequests: (
      <E2eeSavedCreationRequests
        {...savedActions}
        lists={{ active: [studio], archived: [] }}
        busy={false}
      />
    ),
  },
};
export const PendingRequestDeleting: Story = {
  args: {
    ...Available.args,
    onBackToWorkspace: fn(),
    creating: true,
    savedRequests: (
      <E2eeSavedCreationRequests
        {...savedActions}
        lists={{ active: [studio], archived: [] }}
        busy
        deletingRequestId={studio.requestId}
      />
    ),
  },
};
/** The account is not confirmed yet, or this host cannot continue it. */
export const PendingRequestNotResumable: Story = {
  args: {
    ...Available.args,
    onBackToWorkspace: fn(),
    savedRequests: (
      <E2eeSavedCreationRequests
        {...savedActions}
        canResume={false}
        canDelete={false}
        lists={{ active: [studio], archived: [] }}
        busy={false}
      />
    ),
  },
};
export const ArchivedRequests: Story = {
  args: {
    ...Available.args,
    onBackToWorkspace: fn(),
    savedRequests: (
      <E2eeSavedCreationRequests
        {...savedActions}
        lists={{ active: [], archived: [studio] }}
        busy={false}
      />
    ),
  },
};
