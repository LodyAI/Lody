import type { Meta, StoryObj } from '@storybook/react';
import { useState } from 'react';
import { fn } from 'storybook/test';
import { SessionFileQuickOpen } from '@/components/sessions/session-file-quick-open';
import { createFakeSessionFileProvider } from '@/lib/session-file-provider';

const SAMPLE_PATHS = [
  'package.json',
  'README.md',
  'packages/components/src/components/sessions/pr-tab-view.tsx',
  'packages/components/src/components/sessions/pr-changes-view.tsx',
  'packages/components/src/components/sessions/pr-merge-button.tsx',
  'packages/components/src/components/sessions/pr-tab-container.tsx',
  'packages/components/src/components/sessions/session-pr-links.tsx',
  'packages/components/src/components/sessions/session-file-quick-open.tsx',
  'packages/components/src/components/sessions/session-file-pdf-preview.tsx',
  'packages/components/src/components/sessions/session-file-csv-preview.tsx',
  'packages/components/src/components/sessions/session-file-xlsx-renderer.tsx',
  'packages/components/src/components/sessions/session-file-docx-renderer.tsx',
  'packages/components/src/components/sessions/session-file-pptx-renderer.tsx',
  'packages/components/src/components/sessions/session-file-image-preview.tsx',
  'packages/components/src/components/sessions/session-file-media-preview.tsx',
  'packages/components/src/components/sessions/session-file-binary-preview.tsx',
  'packages/components/src/components/sessions/session-file-error-state.tsx',
  'packages/components/src/components/sessions/session-monaco-text-viewer.tsx',
  'packages/components/src/components/sessions/session-shiki-text-viewer.tsx',
  'packages/components/src/components/sessions/paged-file-viewer.tsx',
  'packages/components/src/components/sessions/nested/deeply/structured/module/with-an-extraordinarily-long-component-filename.tsx',
];

const meta = {
  title: 'Sessions/SessionFileQuickOpen',
  component: SessionFileQuickOpen,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof SessionFileQuickOpen>;

export default meta;
type Story = StoryObj<typeof meta>;

const SAMPLE_PROVIDER = createFakeSessionFileProvider({
  sourceState: 'live-collaborative',
  files: SAMPLE_PATHS.map((path, index) => ({
    fileId: `f:${index}`,
    path,
    kind: 'text',
    sourceState: 'live-collaborative',
    readonly: index % 5 === 0,
  })),
});

function QuickOpenHarness({
  fallbackPaths = SAMPLE_PATHS,
  providerPending = false,
  providerMessage,
  useProvider = false,
}: {
  fallbackPaths?: readonly string[];
  providerPending?: boolean;
  providerMessage?: string;
  useProvider?: boolean;
}) {
  const [open, setOpen] = useState(true);
  return (
    <div style={{ minHeight: '100vh', padding: '24px' }}>
      <SessionFileQuickOpen
        open={open}
        onOpenChange={setOpen}
        provider={useProvider ? SAMPLE_PROVIDER : null}
        providerPending={providerPending}
        providerMessage={providerMessage}
        fallbackPaths={fallbackPaths}
        onOpenFile={fn()}
      />
    </div>
  );
}

export const Default: Story = {
  args: { open: true, onOpenChange: fn(), onOpenFile: fn() },
  render: () => <QuickOpenHarness useProvider />,
};

export const Connecting: Story = {
  args: { open: true, onOpenChange: fn(), onOpenFile: fn() },
  render: () => <QuickOpenHarness providerPending />,
};

export const NoIndex: Story = {
  args: { open: true, onOpenChange: fn(), onOpenFile: fn() },
  render: () => <QuickOpenHarness fallbackPaths={[]} />,
};
