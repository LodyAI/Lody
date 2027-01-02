import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import type {
  BotCollabRequestDoc,
  BotWorkItemDoc,
  MachineId,
  SessionId,
  SessionMeta,
  SessionStatus,
} from '@lody/shared';
import { createLocalPlatformProvider, createStaticStore } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import type { ComponentProps } from 'react';
import { fn, userEvent } from 'storybook/test';
import { BotTaskBoardView } from '@/components/bot/bot-task-board';
import {
  buildBotTaskBoard,
  type BotTaskConversationContext,
} from '@/components/bot/bot-task-board-model';
import { buildChildSessionsByParent } from '@/components/sessions/session-list-rows';

const styles = stylex.create({
  panel: { height: '100vh', maxWidth: 820 },
  narrow: { width: 340 },
});

const coordinatorId = 'bot-coordinator' as SessionId;
const NOW = Date.now();
const minutesAgo = (minutes: number) => NOW - minutes * 60_000;

const session = (id: string, minutes: number, overrides: Partial<SessionMeta>): SessionMeta =>
  ({
    id: id as SessionId,
    machineId: 'machine-1' as MachineId,
    userId: 'user-1',
    createdAt: new Date(minutesAgo(minutes + 60)).toISOString(),
    lastMessageAt: minutesAgo(minutes),
    lastReadAt: NOW,
    cliType: 'builtin',
    agentType: 'claude',
    openedBySessionId: coordinatorId,
    project: { kind: 'github', repoFullName: 'acme/web' },
    ...overrides,
  }) as SessionMeta;

const workItem = (
  id: string,
  minutes: number,
  overrides: Partial<BotWorkItemDoc>
): BotWorkItemDoc =>
  ({
    id,
    createdAt: minutesAgo(minutes + 60),
    updatedAt: minutesAgo(minutes),
    ...overrides,
  }) as BotWorkItemDoc;

const sessions: SessionMeta[] = [
  session(coordinatorId, 0, { openedBySessionId: undefined, bot: { version: 1 } }),
  session('work-1', 1, {
    title: '排查用户直聊 Worker 后主 Bot 重复派发和打扰',
    branchName: 'session/268d1bb1',
  }),
  session('work-2', 5, { title: '排查官网收录报告大量重定向', branchName: 'session/f311b64d' }),
  session('work-3', 8, {
    title: '核对发消息事件变更与日活口径',
    branchName: 'investigate-dau-event-definition',
  }),
  session('review-a', 1380, {
    workItemId: 'wi-review',
    workItemRole: 'feedback',
    title: '核实开发团队查看全部反馈的入口',
    branchName: 'feedback-view-guide',
  }),
  session('review-b', 43, {
    workItemId: 'wi-review',
    workItemRole: 'fork',
    title: '反馈排查：Fork to New Session 是否仅支持 worktree',
    branchName: 'investigate-fork-session-support',
    diffStats: { allChange: { add: 1, del: 1 } },
    pullRequests: [
      { url: 'https://github.com/acme/web/pull/5216', number: 5216, status: 'merged' },
    ],
  } as unknown as Partial<SessionMeta>),
  session('review-c', 95, { title: '修复深色模式下的对比度', branchName: 'fix-dark-contrast' }),
  session('done-1', 300, {
    title: '补齐图片上传链路',
    isArchived: true,
    botTaskAcceptedAt: minutesAgo(200),
  }),
  session('done-2', 420, {
    title: '整理发布说明',
    isArchived: true,
    botTaskAcceptedAt: minutesAgo(400),
  }),
];

const workItems: Record<string, BotWorkItemDoc> = {
  'wi-review': workItem('wi-review', 43, {
    title: '用户反馈清单与第 12–14 条排查',
    stage: 'review',
    progressNote: '#5216 同步最新 main 后完整 CI 通过，无冲突，待合并决定。',
    mode: 'direct',
    externalRefs: [{ kind: 'issue', label: 'Issue #42', uri: 'https://example.com/issues/42' }],
  } as Partial<BotWorkItemDoc>),
  'wi-proposed': workItem('wi-proposed', 12, {
    title: '给导出功能补充 CSV 编码选项',
    stage: 'proposed',
  }),
  'wi-blocked': workItem('wi-blocked', 3, {
    title: '告警分诊：支付回调偶发超时',
    stage: 'blocked',
    pendingAction:
      '回调在高峰期有 0.4% 超时，可以先把超时放宽到 10 秒止血，再单独排查慢查询。是否同意先放宽？',
    contextSessionId: 'trigger-context' as SessionId,
  }),
};

const liveStatuses = new Map<string, SessionStatus>(
  ['work-1', 'work-2', 'work-3'].map((id) => [id, { type: 'running' } as SessionStatus])
);

const taskContextByKey = new Map<string, BotTaskConversationContext>(
  [...sessions.map((item) => item.id as string), ...Object.keys(workItems)].map((key) => [
    key,
    { turnId: `turn-${key}` },
  ])
);

const buildBoard = (items: Record<string, BotWorkItemDoc>) =>
  buildBotTaskBoard({
    sessions,
    childSessionsByParent: buildChildSessionsByParent(sessions),
    coordinatorSessionId: coordinatorId,
    sessionScope: { kind: 'owner_only', ownerUserId: 'user-1' },
    liveSessionStatuses: liveStatuses,
    sendStates: {},
    workItems: items,
  });

const collabBase = {
  v: 1,
  toBotId: 'bot-2',
  toBotName: 'Alex Bot',
  toOwnerUserId: 'user-2',
  fromUserId: 'user-1',
  fromSessionId: coordinatorId,
};
const collabRequests = [
  {
    request: {
      ...collabBase,
      id: 'collab-1',
      prompt: '帮忙确认结算页文案的最终版本，下午要合入。',
      status: 'pending',
      createdAt: minutesAgo(6),
      updatedAt: minutesAgo(6),
    } as unknown as BotCollabRequestDoc,
    direction: 'outgoing',
    targetOwnerName: 'Alex',
    targetAvatarUrl: null,
    visibleStatus: 'pending',
  },
  {
    request: {
      ...collabBase,
      id: 'collab-2',
      prompt: '发布窗口调整到下午四点。',
      status: 'running',
      createdAt: minutesAgo(20),
      updatedAt: minutesAgo(20),
    } as unknown as BotCollabRequestDoc,
    direction: 'outgoing',
    targetOwnerName: 'Sam',
    targetAvatarUrl: null,
    visibleStatus: 'running',
  },
] satisfies ComponentProps<typeof BotTaskBoardView>['outgoingCollabRequests'];

const storyPlatform = createLocalPlatformProvider({
  session: createStaticStore({ status: 'unauthenticated' }),
  workspaces: createStaticStore({ status: 'ready', workspaces: [], activeWorkspaceId: null }),
});

const { 'wi-review': reviewItem } = workItems;

const meta = {
  title: 'Bot/TaskBoard',
  component: BotTaskBoardView,
  parameters: { layout: 'fullscreen' },
  args: {
    board: buildBoard({ 'wi-review': reviewItem! }),
    taskContextByKey,
    getSessionHref: (id) => `/ws/sessions/${id}`,
    onOpenSession: fn(),
    onOpenPr: fn(),
    onJumpToMessage: fn(),
    onAcceptTasks: fn(),
    onCompleteStandalone: fn(),
    onIgnoreTask: fn(),
    onRestoreTask: fn(),
    onSendCoordinatorPrompt: fn(),
    onPrefillCoordinatorPrompt: fn(),
    hideTitle: true,
  },
  decorators: [
    (Story) => (
      <PlatformContext.Provider value={storyPlatform}>
        <Story />
      </PlatformContext.Provider>
    ),
  ],
  render: (args) => (
    <div {...stylex.props(styles.panel)}>
      <BotTaskBoardView {...args} />
    </div>
  ),
} satisfies Meta<typeof BotTaskBoardView>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

/** Every section at once; collapsed rows stay the same height throughout. */
export const AllSections: Story = {
  args: {
    board: buildBoard(workItems),
    outgoingCollabRequests: collabRequests,
    onCancelCollabRequest: fn(),
    onConfirmCollabItems: fn(),
    onJumpToCollabRequest: fn(),
  },
};

export const Narrow: Story = {
  args: AllSections.args,
  render: (args) => (
    <div {...stylex.props(styles.panel, styles.narrow)}>
      <BotTaskBoardView {...args} />
    </div>
  ),
};

export const DetailsExpanded: Story = {
  play: async ({ canvasElement }) => {
    const card = canvasElement.querySelector<HTMLElement>('[data-project-task-card="wi-review"]')!;
    await userEvent.click(card.querySelector('[data-bot-task-board-details]')!);
  },
};

export const Empty: Story = {
  args: {
    board: { needsYou: [], working: [], review: [], accepted: [], ignored: [] },
    taskContextByKey: null,
  },
};

const openedBy = (opener: string) => ({ openedBySessionId: opener as SessionId });
const treeSessions: SessionMeta[] = [
  sessions[0]!,
  session('tree-worker', 14, { title: '设计 PR #5549 两处展示回归修复' }),
  session('tree-review', 6, { ...openedBy('tree-worker'), title: '审核 Lody PR #5549' }),
  session('tree-probe', 2, { ...openedBy('tree-review'), title: '复现长路径提示词被截断' }),
  session('tree-failed', 9, {
    ...openedBy('tree-review'),
    title: '在 Windows 上复现',
    lastHandledUserMsgId: 'turn-1',
    lastFailedUserMsgId: 'turn-1',
    lastReadAt: minutesAgo(30),
  } as Partial<SessionMeta>),
  session('tree-elsewhere', 11, {
    ...openedBy('tree-worker'),
    project: { kind: 'github', repoFullName: 'acme/docs', branch: 'main' },
    title: '对话 PR 链接显示状态并截图验证',
  }),
  session('tree-asked', 25, { title: '接入并验证 Google Analytics 4 官方 MCP' }),
  session('tree-asking', 4, { ...openedBy('tree-asked'), title: '安装 MCP 并申请授权' }),
  session('tree-calm', 50, { title: '核查 iOS #530 子对话独立后仍显示在父对话下' }),
  session('tree-calm-child', 70, { ...openedBy('tree-calm'), title: '补充回归测试' }),
  session('tree-detached', 90, {
    ...openedBy('tree-calm'),
    title: '已独立的子对话',
    parentConversationId: null,
    lastReadAt: minutesAgo(100),
  }),
  session('tree-done', 300, {
    title: '补齐图片上传链路',
    isArchived: true,
    botTaskAcceptedAt: minutesAgo(200),
  }),
  session('tree-done-child', 320, {
    ...openedBy('tree-done'),
    title: '核对上传失败提示',
    isArchived: true,
    botTaskAcceptedAt: minutesAgo(200),
  }),
];
const treeBoard = buildBotTaskBoard({
  sessions: treeSessions,
  childSessionsByParent: buildChildSessionsByParent(treeSessions),
  coordinatorSessionId: coordinatorId,
  hostedSessionIds: new Set(treeSessions.map((item) => item.id)),
  sessionScope: { kind: 'owner_only', ownerUserId: 'user-1' },
  liveSessionStatuses: new Map<string, SessionStatus>([
    ['tree-probe', { type: 'running' } as SessionStatus],
    ['tree-asking', { type: 'requestPermission' } as SessionStatus],
  ]),
  sendStates: {},
});

const pullRequest = (number: number, overrides: Record<string, unknown> = {}) => ({
  url: `https://github.com/acme/web/pull/${number}`,
  number,
  status: 'merged',
  ...overrides,
});
const reviewSessions: SessionMeta[] = [
  sessions[0]!,
  session('plain-merged', 60, {
    title: '升级图表依赖到最新版本',
    pullRequests: [pullRequest(101)],
  } as unknown as Partial<SessionMeta>),
  session('plain-failing', 62, {
    title: '修复日历在窄屏上的换行',
    pullRequests: [pullRequest(102, { status: 'open', ci: 'f' })],
  } as unknown as Partial<SessionMeta>),
  session('one-child', 840, { title: '梳理订单导出流程' }),
  session('one-child-a', 960, {
    ...openedBy('one-child'),
    title: '核对导出字段说明',
  }),
  session('many', 842, { title: '接入 Acme 天气数据源' }),
  session('many-a', 843, {
    ...openedBy('many'),
    title: 'Add the weather widget to the dashboard header',
    pullRequests: [pullRequest(103)],
  } as unknown as Partial<SessionMeta>),
  session('many-b', 1080, {
    ...openedBy('many'),
    project: { kind: 'github', repoFullName: 'acme/docs', branch: 'main' },
    title: '更新天气组件的使用文档',
    pullRequests: [pullRequest(104)],
  } as unknown as Partial<SessionMeta>),
  session('many-c', 1082, { ...openedBy('many'), title: '整理天气图标素材' }),
  session('plain-note', 1100, { title: '报表增加货币显示切换' }),
  session('plain-prs', 1140, {
    title: '拆分设置页的三个表单',
    pullRequests: [1, 2, 3].map((n) =>
      pullRequest(110 + n, { status: 'open', ci: 's', merge: 'c' })
    ),
  } as unknown as Partial<SessionMeta>),
  session('plain', 2880, { title: '检查空状态文案' }),
];

/** Finished tasks with and without sub-tasks, pull requests and a source message share one layout. */
export const ReviewMixed: Story = {
  args: {
    board: buildBotTaskBoard({
      sessions: reviewSessions,
      childSessionsByParent: buildChildSessionsByParent(reviewSessions),
      coordinatorSessionId: coordinatorId,
      hostedSessionIds: new Set(reviewSessions.map((item) => item.id)),
      sessionScope: { kind: 'owner_only', ownerUserId: 'user-1' },
      liveSessionStatuses: new Map(),
      sendStates: {},
    }),
    taskContextByKey: new Map([
      [
        'plain-note',
        {
          turnId: 'turn-plain-note',
          latestText: '货币切换已实现，支持 GBP、EUR、CNY 等币种，切换后图表同步更新。',
        },
      ],
    ]),
  },
};

export const ReviewMixedNarrow: Story = { args: ReviewMixed.args, render: Narrow.render };

/** What a Worker opened stands under it, each with its own session status and acceptance. */
export const WorkerTree: Story = {
  args: {
    board: treeBoard,
    taskContextByKey: new Map([['tree-worker', { turnId: 'turn-tree-worker' }]]),
  },
};

/** A folded Worker carries the most urgent status it hides. */
export const WorkerTreeFolded: Story = {
  args: { board: treeBoard },
  play: async ({ canvasElement }) => {
    for (const id of ['tree-worker', 'tree-asked']) {
      const card = canvasElement.querySelector<HTMLElement>(`[data-project-task-card="${id}"]`)!;
      const toggle = card.querySelector('[data-bot-task-tree-toggle][aria-expanded="true"]');
      if (toggle) await userEvent.click(toggle);
    }
  },
};

export const WorkerTreeNarrow: Story = { args: { board: treeBoard }, render: Narrow.render };
