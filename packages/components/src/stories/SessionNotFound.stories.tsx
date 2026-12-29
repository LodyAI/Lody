import { useState, type ReactNode } from 'react';
import { cn } from '@lody/views/lib/cn';
import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import { createStore, Provider } from 'jotai';
import { zenLayoutModeAtom } from '@/atoms/layout-state';
import { SessionNotFound } from '@/components/sessions/session-not-found';
import { fn } from 'storybook/test';

function CollapsedSidebarStoryProvider({ children }: { children: ReactNode }) {
  const [store] = useState(() => {
    const next = createStore();
    // Use the in-memory zen override so viewing this story does not persist
    // `lody-sidebar-collapsed` into localStorage and affect sibling stories.
    next.set(zenLayoutModeAtom, true);
    return next;
  });
  return <Provider store={store}>{children}</Provider>;
}
const storyLayout = stylex.create({
  frame: {
    height: '100vh',
  },
  frame2: {
    height: '100vh',
    'background-color': 'hsl(var(--background) / 1)',
  },
});

/**
 * SessionNotFound component is displayed when a session cannot be found.
 * It provides a friendly message and navigation back to the sessions list.
 */
const meta = {
  title: 'Components/SessionNotFound',
  component: SessionNotFound,
  parameters: {
    layout: 'fullscreen',
  },
  tags: ['autodocs'],
  argTypes: {
    onBack: {
      description: 'Callback when the back button is clicked',
      action: 'back clicked',
    },
  },
  decorators: [
    (Story) => (
      <div {...stylex.props(storyLayout.frame)}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof SessionNotFound>;

export default meta;
type Story = StoryObj<typeof meta>;

/**
 * Default state - shows the session not found message
 * with a back button to return to the sessions list.
 */
export const Default: Story = {
  args: {
    onBack: fn(),
  },
};

/**
 * Collapsed sidebar state - preserves the top shell header with Toggle Sidebar
 * and history navigation controls so the user is never trapped in a dead end.
 */
export const CollapsedSidebar: Story = {
  args: {
    onBack: fn(),
  },
  decorators: [
    (Story) => (
      <CollapsedSidebarStoryProvider>
        <Story />
      </CollapsedSidebarStoryProvider>
    ),
  ],
};

/**
 * Dark mode variant
 */
export const DarkMode: Story = {
  args: {
    onBack: fn(),
  },
  decorators: [
    (Story) => (
      <div className={cn(stylex.props(storyLayout.frame2).className, 'dark')}>
        <Story />
      </div>
    ),
  ],
};

/**
 * Mobile viewport
 */
export const Mobile: Story = {
  args: {
    onBack: fn(),
  },
  parameters: {
    viewport: {
      defaultViewport: 'mobile1',
    },
  },
};

/**
 * Tablet viewport
 */
export const Tablet: Story = {
  args: {
    onBack: fn(),
  },
  parameters: {
    viewport: {
      defaultViewport: 'tablet',
    },
  },
};
