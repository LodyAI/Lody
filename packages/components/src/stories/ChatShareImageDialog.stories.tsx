import type { Meta, StoryObj } from '@storybook/react';
import { useState, type ComponentProps } from 'react';
import { createLocalPlatformProvider, createStaticStore } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import type { ConversationMessage, SessionMeta } from '@lody/shared';
import { ChatShareImageDialog } from '@/components/sessions/chat-share-image-dialog';
import { ForceMobileLayoutProvider } from '@/hooks/use-mobile';
import { PlaintextCopyConfirmationView } from '@/hooks/use-plaintext-copy';
import type { ShareCardImageRequest } from '@/lib/share-card-images';

/**
 * `usePlaintextCopy` inside the dialog reads the platform; stories render
 * outside the app's AppInitializer, so provide the settled local platform.
 */
const storyPlatform = createLocalPlatformProvider({
  session: createStaticStore({ status: 'unauthenticated' }),
  workspaces: createStaticStore({ status: 'ready', workspaces: [], activeWorkspaceId: null }),
});

const meta = {
  title: 'Sessions/ChatShareImageDialog',
  component: ChatShareImageDialog,
  parameters: {
    layout: 'fullscreen',
  },
  tags: ['autodocs'],
  decorators: [
    (Story) => (
      <PlatformContext.Provider value={storyPlatform}>
        <Story />
      </PlatformContext.Provider>
    ),
  ],
} satisfies Meta<typeof ChatShareImageDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

export const DecryptedCopyConfirmation: Story = {
  args: { open: true, onOpenChange: () => {}, session: null, messages: [] },
  render: () => <PlaintextCopyConfirmationView open onAnswer={() => {}} />,
};

// Synthetic fixtures only — never real transcripts.
const multiTurnMessages: ConversationMessage[] = [
  {
    id: 'share-user-1',
    role: 'user',
    text: '帮我看一下这个 React 组件为什么在输入框里每敲一个字都会重新渲染整个列表？',
  },
  {
    id: 'share-assistant-1',
    role: 'assistant',
    modelName: 'Sonnet 4.5',
    text: [
      '问题在于 `onChange` 里直接调用了 `setItems(filter(items))`，每次按键都会生成一个新数组，导致整个 `<List>` 重新渲染。',
      '',
      '两个改法：',
      '',
      '1. 用 `useMemo` 缓存过滤结果，只在 `query` 或原始数据变化时重算；',
      '2. 把列表行抽成 `memo` 组件，行 props 不变就跳过重渲染。',
    ].join('\n'),
  },
  {
    id: 'share-user-2',
    role: 'user',
    text: '改成 useMemo 的话具体怎么写？',
  },
  {
    id: 'share-assistant-2',
    role: 'assistant',
    modelName: 'Sonnet 4.5',
    text: [
      '把过滤逻辑移出事件回调，变成派生状态：',
      '',
      '```tsx',
      'const [query, setQuery] = useState("");',
      '',
      'const visibleItems = useMemo(',
      '  () => items.filter((item) => item.name.includes(query)),',
      '  [items, query],',
      ');',
      '```',
      '',
      '这样 `input` 受控更新只改 `query`，过滤在渲染期按需重算，`List` 拿到的引用在数据没变时保持稳定。',
    ].join('\n'),
  },
];

const demoSession = {
  id: 'session-share-demo',
  machineId: 'machine-local',
  userId: 'user-local',
  createdAt: '2026-09-07T21:38:00.000Z',
  contextWindowUsage: { size: 200_000, used: 12_400 },
  title: '渲染性能排查',
  cliType: 'builtin',
  agentType: 'claude',
} as SessionMeta;

function DialogHarness(args: ComponentProps<typeof ChatShareImageDialog>) {
  const [open, setOpen] = useState(args.open);
  return <ChatShareImageDialog {...args} open={open} onOpenChange={setOpen} />;
}

const renderDialog: Story['render'] = (args) => <DialogHarness {...args} />;

export const Default: Story = {
  args: {
    open: true,
    onOpenChange: () => {},
    session: demoSession,
    messages: multiTurnMessages,
  },
  render: renderDialog,
};

export const NoSession: Story = {
  args: {
    open: true,
    onOpenChange: () => {},
    session: null,
    messages: multiTurnMessages,
  },
  render: renderDialog,
};

export const CustomRuntime: Story = {
  ...Default,
  args: {
    ...Default.args,
    session: { ...demoSession, cliType: 'custom', agentType: 'synthetic-custom-runtime' },
    agentName: 'Local Coding Agent',
  },
};

/** The chat-sized card inside the desktop shell; the handset surface is a drawer. */
export const ChatDestination: Story = {
  ...Default,
  args: { ...Default.args, initialDestination: 'chat' },
};

/**
 * The handset surface: the same preview, controls and actions carried by a
 * bottom drawer instead of the dialog. `ForceMobileLayoutProvider` makes the
 * component's own `useIsMobile` pick the drawer branch; `mobile1` keeps the
 * canvas phone-sized.
 */
export const MobileDrawer: Story = {
  ...Default,
  parameters: { viewport: { defaultViewport: 'mobile1' } },
  render: (args) => (
    <ForceMobileLayoutProvider force>
      <DialogHarness {...args} />
    </ForceMobileLayoutProvider>
  ),
};

/**
 * Synthetic screenshot fixtures — drawn at story time, never real captures.
 * The injected resolver stands in for the session image cache: it hands back
 * the same labelled gradient panels the card stories use, so the whole
 * resolve → render → export chain is reviewable offline.
 */
function fixtureImage(label: string, width: number, height: number, hue: number): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue},70%,88%)"/><stop offset="1" stop-color="hsl(${hue + 40},65%,72%)"/></linearGradient></defs><rect width="${width}" height="${height}" fill="url(#g)"/><text x="${width / 2}" y="${height / 2}" text-anchor="middle" font-family="sans-serif" font-size="${Math.min(width, height) * 0.08}" fill="rgba(20,30,40,0.75)">${label}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

const syntheticResolver = (request: ShareCardImageRequest): Promise<string | null> => {
  const { width, height } = request.image;
  return Promise.resolve(
    fixtureImage(
      request.image.fileName?.replace(/\.[a-z]+$/i, '') ?? request.image.imageId,
      width ?? 1200,
      height ?? 800,
      (request.image.sizeBytes % 300) + 20
    )
  );
};

const imagePayload = (imageId: string, width: number, height: number) => ({
  imageId,
  mimeType: 'image/png',
  sizeBytes: 240_000 + width * height,
  width,
  height,
  fileName: `${imageId}.png`,
});

const screenshotMessages: ConversationMessage[] = [
  {
    id: 'share-shot-user-1',
    role: 'user',
    text: '帮我看下这个报错，截图在这里。',
    images: [imagePayload('fixture-error', 1280, 720)],
  },
  {
    id: 'share-shot-assistant-1',
    role: 'assistant',
    modelName: 'Sonnet 4.5',
    text: '这是渲染阶段的状态更新冲突。把过滤移进 `useMemo` 即可，改法见下面的对比。',
  },
  {
    id: 'share-shot-user-2',
    role: 'user',
    text: '改完之后又多了这个警告：',
    images: [imagePayload('fixture-warning', 900, 1600), imagePayload('fixture-tree', 1440, 900)],
  },
];

/**
 * Screenshots resolve through the injected synthetic resolver and render at
 * the card's content width. One tall and one wide screenshot under the second
 * prompt shows the stacked, natural-aspect layout.
 */
export const WithScreenshots: Story = {
  args: {
    ...Default.args,
    messages: screenshotMessages,
    imageResolver: syntheticResolver,
  },
  render: renderDialog,
};

/**
 * The height-budget path: nine very tall screenshots against the 6000px
 * display-height budget at the chat card's content width. Each estimates to
 * ~960px of display height, so only the first six fit; the rest are hidden
 * without a placeholder, exactly as a failed load would be.
 */
export const ManyScreenshotsBudget: Story = {
  args: {
    ...Default.args,
    initialDestination: 'chat',
    messages: [
      {
        id: 'budget-user',
        role: 'user',
        text: '这是连续九张截图，看看预算怎么裁剪：',
        images: Array.from({ length: 9 }, (_, index) =>
          imagePayload(`fixture-tall-${index}`, 800, 2400)
        ),
      },
    ],
    imageResolver: syntheticResolver,
  },
  render: renderDialog,
};
