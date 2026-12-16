import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import { formatMessageQuote, type MessageTextSpan } from '@lody/shared';
import { ChatShareCard, type ChatShareCardMessage } from '@/components/share-card/chat-share-card';
import { AgentIcon } from '@/components/icons/agent-icon';

const sceneStyles = stylex.create({
  agentIcon: { width: 'calc(var(--spacing) * 5)', height: 'calc(var(--spacing) * 5)' },
});

const meta = {
  title: 'Sessions/ChatShareCard',
  component: ChatShareCard,
  parameters: {
    layout: 'centered',
  },
  argTypes: {
    destination: {
      control: 'inline-radio',
      options: ['chat', 'post'],
      description: "The card's own size: `chat` is 360pt, `post` is 560pt.",
    },
    mat: {
      control: { type: 'range', min: 0, max: 96, step: 4 },
      description:
        'Ground showing around the card, in px. Below 12 the sign-off moves into the caption; ignored entirely when `backdrop` is `none`.',
    },
    theme: {
      control: 'inline-radio',
      options: ['light', 'dark'],
      description: 'The palette the card is printed in, independent of the app theme.',
    },
    backdrop: {
      control: 'inline-radio',
      options: ['none', 'lody', 'welcome', 'aurora', 'ocean', 'sunset'],
      description:
        'The ground the card is printed on; part of the exported image. `none` prints the card alone and moves the sign-off into the caption.',
    },
  },
  tags: ['autodocs'],
} satisfies Meta<typeof ChatShareCard>;

export default meta;
type Story = StoryObj<typeof meta>;

const demoMeta = {
  name: 'Claude Code',
  params: ['Sonnet 4.5', '~12.4K tokens'],
  date: '2026-09-07 21:38',
  icon: <AgentIcon cliType="builtin" agentType="claude" {...stylex.props(sceneStyles.agentIcon)} />,
};

// Synthetic fixtures only — never real transcripts.
const multiTurnMessages: ChatShareCardMessage[] = [
  {
    id: 'share-user-1',
    role: 'user',
    text: '帮我看一下这个 React 组件为什么在输入框里每敲一个字都会重新渲染整个列表？',
  },
  {
    id: 'share-assistant-1',
    role: 'assistant',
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
      '',
      'return (',
      '  <>',
      '    <input value={query} onChange={(e) => setQuery(e.target.value)} />',
      '    <List items={visibleItems} />',
      '  </>',
      ');',
      '```',
      '',
      '这样 `input` 受控更新只改 `query`，过滤在渲染期按需重算，`List` 拿到的引用在数据没变时保持稳定。',
    ].join('\n'),
  },
];

export const PostLight: Story = {
  args: {
    title: '渲染性能排查',
    messages: multiTurnMessages,
    destination: 'post',
    mat: 56,
    theme: 'light',
    backdrop: 'lody',
    meta: demoMeta,
  },
};

export const PostDark: Story = {
  args: { ...PostLight.args, theme: 'dark' },
};

export const MarkdownPalette: Story = {
  args: {
    ...PostLight.args,
    title: '分享图片主题验收',
    messages: [
      { id: 'palette-user', role: 'user', text: '请确认分享图片中的正文和代码都清晰可读。' },
      {
        id: 'palette-assistant',
        role: 'assistant',
        text: [
          '## 主题与阅读',
          '正文、**强调文字**、`行内代码`和[链接](https://lody.ai)使用所选图片主题。',
          '',
          '> 引用文字也应清晰可读。',
          '',
          '1. 浅色卡片使用深色文字。',
          '2. 深色卡片使用浅色文字。',
          '',
          '| 项目 | 结果 |',
          '| --- | --- |',
          '| 预览与导出 | 同一主题 |',
          '',
          '```ts',
          'const theme = "light";',
          '// 图片主题独立于应用主题',
          'console.log(theme);',
          '```',
        ].join('\n'),
      },
    ],
  },
};

export const ChatLight: Story = {
  args: { ...PostLight.args, destination: 'chat', mat: 16 },
};

export const ChatDark: Story = {
  args: { ...PostLight.args, destination: 'chat', mat: 16, theme: 'dark' },
};

/** The slider's tight end: no mat to sign on, so `lody.ai` drops into the caption. */
export const FlushMat: Story = {
  args: { ...PostLight.args, mat: 0 },
};

/** The slider's loose end. */
export const WideMat: Story = {
  args: { ...PostLight.args, mat: 96 },
};

/** The only light ground in the set: the sign-off has to ink the other way. */
export const WelcomeBackdrop: Story = {
  args: { ...PostLight.args, backdrop: 'welcome' },
};

export const WelcomeBackdropDarkCard: Story = {
  args: { ...PostLight.args, backdrop: 'welcome', theme: 'dark' },
};

export const SunsetBackdrop: Story = {
  args: { ...PostLight.args, backdrop: 'sunset', theme: 'dark' },
};

/** No mat: the card is the whole image, and `lody.ai` moves into the caption. */
export const NoBackdrop: Story = {
  args: { ...PostLight.args, backdrop: 'none' },
};

export const NoBackdropDarkCard: Story = {
  args: { ...PostLight.args, backdrop: 'none', theme: 'dark' },
};

export const Untitled: Story = {
  args: {
    messages: [
      {
        id: 'share-single-user',
        role: 'user',
        text: '用一句话解释什么是闭包。',
      },
      {
        id: 'share-single-assistant',
        role: 'assistant',
        text: '闭包是函数连同它定义时所在作用域的变量一起被打包保存的机制，因此函数即使离开了定义它的作用域，仍然能访问当时的变量。',
      },
    ],
    destination: 'chat',
    mat: 16,
    theme: 'light',
    backdrop: 'welcome',
    meta: demoMeta,
  },
};

// One very long signature line: an image has no horizontal scrollbar, so the
// card must wrap it rather than clip it.
const codeHeavyMessages: ChatShareCardMessage[] = [
  {
    id: 'share-code-user',
    role: 'user',
    text: '这个并发请求helper帮我review一下，顺便看看有没有更稳的写法。',
  },
  {
    id: 'share-code-assistant',
    role: 'assistant',
    text: [
      '整体思路没问题，补两点：并发上限和单请求超时。改后的版本：',
      '',
      '```ts',
      'async function mapWithConcurrency<T, R>(items: T[], limit: number, task: (item: T, index: number) => Promise<R>, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<R[]> {',
      '  const results: R[] = new Array(items.length);',
      '  let cursor = 0;',
      '  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {',
      '    while (cursor < items.length) {',
      '      if (options?.signal?.aborted) throw new DOMException("Aborted", "AbortError");',
      '      const index = cursor++;',
      '      results[index] = await withTimeout(task(items[index], index), options?.timeoutMs ?? 10_000);',
      '    }',
      '  });',
      '  await Promise.all(workers);',
      '  return results;',
      '}',
      '```',
    ].join('\n'),
  },
];

// A fenced `diff` renders through `MarkdownDiffBlock`, whose `pre` sets
// `width: max-content` so a wide patch can scroll inside the app. Nothing else
// in this file exercises that path, which is how a clipped diff block reached
// review.
const diffMessages: ChatShareCardMessage[] = [
  {
    id: 'share-diff-user',
    role: 'user',
    text: '你改了哪几行？',
  },
  {
    id: 'share-diff-assistant',
    role: 'assistant',
    text: [
      '就两处，一处是签名，一处是调用点：',
      '',
      '```diff',
      '-export async function exportShareImage(element: HTMLElement, title: string | undefined, fallback: string): Promise<void> {',
      '+export async function exportShareImage(element: HTMLElement, title: string | undefined, fallback: string): Promise<{ saved: boolean }> {',
      '   const blob = await captureShareImage(element);',
      '-    return;',
      '+    return { saved: result.saved === true };',
      '   }',
      '```',
    ].join('\n'),
  },
];

export const DiffBlock: Story = {
  args: {
    title: '导出契约',
    messages: diffMessages,
    destination: 'post',
    mat: 56,
    theme: 'light',
    backdrop: 'lody',
    meta: demoMeta,
  },
};

export const DiffBlockChat: Story = {
  args: { ...DiffBlock.args, destination: 'chat', mat: 16 },
};

export const LongCodeLines: Story = {
  args: {
    title: '并发 helper review',
    messages: codeHeavyMessages,
    destination: 'post',
    mat: 56,
    theme: 'dark',
    backdrop: 'lody',
    meta: demoMeta,
  },
};

/**
 * Synthetic screenshot fixtures — drawn at render time, never real captures.
 * Each one is a labelled gradient panel at a given aspect so the card's image
 * layout (full content width, natural aspect, stacked with a small gap) is
 * reviewable at both card sizes.
 */
function fixtureImage(label: string, width: number, height: number, hue: number): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue},70%,88%)"/><stop offset="1" stop-color="hsl(${hue + 40},65%,72%)"/></linearGradient></defs><rect width="${width}" height="${height}" fill="url(#g)"/><rect x="${width * 0.06}" y="${height * 0.08}" width="${width * 0.88}" height="${height * 0.1}" rx="${height * 0.02}" fill="rgba(255,255,255,0.65)"/><rect x="${width * 0.06}" y="${height * 0.24}" width="${width * 0.6}" height="${height * 0.06}" rx="${height * 0.015}" fill="rgba(255,255,255,0.45)"/><text x="${width / 2}" y="${height / 2}" text-anchor="middle" font-family="sans-serif" font-size="${Math.min(width, height) * 0.08}" fill="rgba(20,30,40,0.75)">${label}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

const screenshotMessages: ChatShareCardMessage[] = [
  {
    id: 'share-shot-user-1',
    role: 'user',
    text: '帮我看下这个报错，截图在这里。',
    images: [
      {
        key: 'share-shot-user-1:0:fixture-a',
        src: fixtureImage('报错截图', 1280, 720, 200),
        width: 1280,
        height: 720,
      },
    ],
  },
  {
    id: 'share-shot-assistant-1',
    role: 'assistant',
    text: [
      '这是渲染阶段的状态更新冲突。从你的截图看，`List` 在每次按键时都拿到了新数组引用。',
      '',
      '把过滤移进 `useMemo` 即可，改法见下面的对比。',
    ].join('\n'),
  },
  {
    id: 'share-shot-user-2',
    role: 'user',
    text: '改完之后又多了这个警告：',
    images: [
      {
        key: 'share-shot-user-2:0:fixture-b',
        src: fixtureImage('控制台警告', 900, 1600, 30),
        width: 900,
        height: 1600,
      },
      {
        key: 'share-shot-user-2:1:fixture-c',
        src: fixtureImage('组件树快照', 1440, 900, 150),
        width: 1440,
        height: 900,
      },
    ],
  },
];

/** One screenshot under a prompt, and a tall pair under the next one. */
export const AttachedScreenshots: Story = {
  args: {
    title: '报错排查',
    messages: screenshotMessages,
    destination: 'post',
    mat: 56,
    theme: 'light',
    backdrop: 'lody',
    meta: demoMeta,
  },
};

export const AttachedScreenshotsChat: Story = {
  args: { ...AttachedScreenshots.args, destination: 'chat', mat: 16 },
};

export const AttachedScreenshotsDark: Story = {
  args: { ...AttachedScreenshots.args, theme: 'dark' },
};

/** An image-only turn: the screenshot is the whole message. */
export const ImageOnlyTurn: Story = {
  args: {
    title: '截图',
    messages: [
      {
        id: 'share-shot-only-user',
        role: 'user',
        text: '',
        images: [
          {
            key: 'share-shot-only-user:0:fixture-d',
            src: fixtureImage('纯图片消息', 1200, 800, 260),
            width: 1200,
            height: 800,
          },
        ],
      },
    ],
    destination: 'chat',
    mat: 16,
    theme: 'light',
    backdrop: 'welcome',
    meta: demoMeta,
  },
};

const quotedPromptSnapshot = [
  '两个改法：',
  '',
  '1. 用 `useMemo` 缓存过滤结果，只在 `query` 变化时重算；',
  '2. 把列表行抽成 `memo` 组件，避免无关重渲染。',
].join('\n');
const formattedQuotedBlock = formatMessageQuote(quotedPromptSnapshot);
const roleExpandedText = '[Agent Role: Reviewer (agentRoleId: role-reviewer)]';
const quotedPromptText = `${formattedQuotedBlock}\n\n这里如果加上 ${roleExpandedText} 来检查 @src/components/List.tsx 会有额外开销吗？`;
const quotedRoleStart = quotedPromptText.indexOf(roleExpandedText);
const quotedFileStart = quotedPromptText.indexOf('@src/components/List.tsx');
const quotedPromptSpans: MessageTextSpan[] = [
  {
    start: 0,
    end: formattedQuotedBlock.length,
    kind: 'message_quote',
    label: '[两个改法： 1. 用 useMemo 缓存过滤结果...]',
    target: 'story-quote-1',
    quoteVersion: 1,
  },
  {
    start: quotedRoleStart,
    end: quotedRoleStart + roleExpandedText.length,
    kind: 'agent_role',
    label: '@Reviewer',
    target: 'role-reviewer',
    mark: '🔍',
  },
  {
    start: quotedFileStart,
    end: quotedFileStart + '@src/components/List.tsx'.length,
    kind: 'file',
    label: '@src/components/List.tsx',
    target: 'src/components/List.tsx',
  },
];

const quotedMessages: ChatShareCardMessage[] = [
  multiTurnMessages[1]!,
  {
    id: 'share-user-quoted',
    role: 'user',
    text: quotedPromptText,
    spans: quotedPromptSpans,
  },
  multiTurnMessages[3]!,
];

export const QuotedAndMentions: Story = {
  args: {
    title: '引用与 Mention 导出预览',
    messages: quotedMessages,
    destination: 'post',
    mat: 56,
    theme: 'light',
    backdrop: 'lody',
    meta: demoMeta,
  },
};

export const QuotedAndMentionsDark: Story = {
  args: { ...QuotedAndMentions.args, theme: 'dark' },
};
