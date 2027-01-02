import type { Meta, StoryObj } from '@storybook/react';
import { fn } from 'storybook/test';

import { CreateWorkspacePage } from '@/components/pages/create-workspace-page';
import { ForceMobileLayoutProvider } from '@/hooks/use-mobile';
import referrerAvatar from './site-workspace/cat.webp';

const storyAvatarUrl = () =>
  typeof window === 'undefined'
    ? 'https://example.com/avatar.png'
    : new URL(referrerAvatar, window.location.href).href;

const meta = {
  title: 'Pages/CreateWorkspacePage',
  component: CreateWorkspacePage,
  parameters: {
    layout: 'fullscreen',
  },
  tags: ['autodocs'],
  args: {
    workspaceName: '',
    workspaceSlug: '',
    slugAvailable: false,
    canResetSlug: false,
    hasExistingWorkspaces: true,
    onWorkspaceNameChange: fn(),
    onWorkspaceSlugChange: fn(),
    onResetWorkspaceSlug: fn(),
    onSubmit: fn(),
  },
} satisfies Meta<typeof CreateWorkspacePage>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Empty: Story = {};

/** Someone who expected to find a workspace here. */
export const NotInAnyWorkspace: Story = {
  args: {
    hasExistingWorkspaces: false,
    slugErrorType: 'required',
    onSwitchAccount: fn(),
  },
};

export const NotInAnyWorkspaceOnPhone: Story = {
  args: NotInAnyWorkspace.args,
  render: (args) => (
    <ForceMobileLayoutProvider force>
      <CreateWorkspacePage {...args} />
    </ForceMobileLayoutProvider>
  ),
};

export const Ready: Story = {
  args: {
    workspaceName: 'Lody',
    workspaceSlug: 'lody',
    slugAvailable: true,
  },
};

export const LongName: Story = {
  args: {
    workspaceName: 'International Research and Development Cooperative of Northern Provinces',
    workspaceSlug: 'international-research-and-development-cooperative',
    slugAvailable: true,
  },
};

export const WithBackButton: Story = {
  args: {
    workspaceName: 'Lody',
    workspaceSlug: 'lody',
    slugAvailable: true,
    onBackToWorkspace: fn(),
  },
};

export const CheckingSlug: Story = {
  args: {
    workspaceName: 'Lody',
    workspaceSlug: 'lody',
    slugChecking: true,
  },
};

export const SlugError: Story = {
  args: {
    workspaceName: 'Lody',
    workspaceSlug: 'lody',
    slugErrorType: 'unavailable',
    canResetSlug: true,
  },
};

export const CreateError: Story = {
  args: {
    workspaceName: 'Lody',
    workspaceSlug: 'lody',
    slugAvailable: true,
    error: 'Unable to find a workspace to open. Please try again or contact support.',
  },
};

export const Creating: Story = {
  args: {
    workspaceName: 'Lody',
    workspaceSlug: 'lody',
    slugAvailable: true,
    creating: true,
  },
};

export const PlusRequired: Story = {
  args: {
    workspaceName: 'New paid workspace',
    workspaceSlug: 'new-paid-workspace',
    slugAvailable: true,
    paidRequired: true,
    billingInterval: 'year',
    pricing: { monthlyAmountCents: 1000, yearlyAmountCents: 9600 },
    onBillingIntervalChange: fn(),
  },
};

export const PlusRequiredWithReferral: Story = {
  args: {
    workspaceName: 'New paid workspace',
    workspaceSlug: 'new-paid-workspace',
    slugAvailable: true,
    paidRequired: true,
    billingInterval: 'year',
    pricing: { monthlyAmountCents: 1000, yearlyAmountCents: 9600 },
    referralOffer: {
      kind: 'eligible',
      referrer: {
        avatarUrl: storyAvatarUrl(),
        maskedEmail: 'a***@lody.ai',
      },
      onRemove: fn(),
    },
    onBillingIntervalChange: fn(),
  },
};

export const PlusRequiredWithSelfReferral: Story = {
  args: {
    workspaceName: 'New paid workspace',
    workspaceSlug: 'new-paid-workspace',
    slugAvailable: true,
    paidRequired: true,
    billingInterval: 'year',
    pricing: { monthlyAmountCents: 1000, yearlyAmountCents: 9600 },
    referralOffer: {
      kind: 'status',
      bound: false,
      status: 'self',
      onRemove: fn(),
    },
    onBillingIntervalChange: fn(),
  },
};

/* Pricing query still loading — interval options render without price lines. */
export const PlusRequiredPricingLoading: Story = {
  args: {
    workspaceName: 'New paid workspace',
    workspaceSlug: 'new-paid-workspace',
    slugAvailable: true,
    paidRequired: true,
    billingInterval: 'year',
    pricing: null,
    onBillingIntervalChange: fn(),
  },
};
