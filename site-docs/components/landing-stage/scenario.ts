/**
 * Synthetic workspace the landing stage renders: members, sidebar groups, the
 * Check Landing board, and the parent / Engineer / Reviewer conversations.
 * Scenario prose exists in English and Simplified Chinese; other locales use
 * the English scenario with localized app chrome (`chrome-copy.ts`).
 */

import type { SiteLocale } from '@site/src/site-pages/shared';

export type StageAgent = 'codex' | 'claude-code' | 'gemini' | 'kimi';
export type StageRowStatus = 'running' | 'attention' | 'unread' | 'idle' | 'pr-open' | 'pr-merged';

export type StageMember = { id: string; name: string; initials: string; hue: number };

export const STAGE_MEMBERS: Record<string, StageMember> = {
  leon: { id: 'leon', name: 'Leon', initials: 'LE', hue: 212 },
  zixuan: { id: 'zixuan', name: 'Zixuan', initials: 'ZX', hue: 152 },
  wibus: { id: 'wibus', name: 'Wibus', initials: 'WB', hue: 28 },
};

export type StageRole = { emoji: string; name: string };

export type StageRow = {
  id: string;
  title: string;
  subtitle: string;
  owner: string;
  status: StageRowStatus;
  agent: StageAgent;
  role?: StageRole;
  pr?: number;
  children?: StageRow[];
};

export type StageGroup = {
  id: 'section' | 'focus' | 'pullRequest' | 'merged' | 'settled' | 'later';
  /** Custom sections carry their own name; status groups use app chrome. */
  label?: string;
  rows: StageRow[];
  /** Collapsed groups show a count instead of rows. */
  collapsedCount?: number;
};

export type StageToolCall = { kind: 'read' | 'edit' | 'run'; label: string };

export type StageBlock =
  | { type: 'text'; text: string }
  | { type: 'tools'; calls: StageToolCall[] }
  | {
      type: 'children';
      rows: { id: string; title: string; done: boolean; role: StageRole; agent: StageAgent }[];
    }
  | { type: 'files'; files: { name: string; dir: string; add: number; del: number }[] }
  | { type: 'review'; file: string; line: number; body: string; resolved: boolean };

export type StageMessage =
  | { id: string; role: 'user'; author: string; text: string }
  | {
      id: string;
      role: 'agent';
      agent: StageAgent;
      agentRole?: StageRole;
      blocks: StageBlock[];
      workedFor?: string;
    };

export type StageSession = {
  id: string;
  title: string;
  agent: StageAgent;
  role?: StageRole;
  status: StageRowStatus;
  messages: StageMessage[];
};

export type StageHomeItem = { id: string; title: string; meta: string; sessionId?: string };

export type StagePr = {
  repo: string;
  number: number;
  title: string;
  status: 'open' | 'merged';
  additions: number;
  deletions: number;
  files: number;
};

export type StageScenario = {
  repo: string;
  branch: string;
  machine: string;
  sections: StageGroup[];
  sessions: Record<string, StageSession>;
  parentId: string;
  childIds: string[];
  home: {
    attention: StageHomeItem[];
    attentionTotal: number;
    running: StageHomeItem[];
    runningTotal: number;
    next: { id: string; title: string; pr: number; ready: boolean; sessionId?: string }[];
    unreadTotal: number;
    lines: number;
    usage: { label: string; percent: number; resets: string }[];
    agents: { agent: StageAgent; percent: number }[];
  };
  prs: StagePr[];
  composerPlaceholder: string;
  newSection: string;
  customizeSections: string;
  terminalLines: string[];
  shareMembers: { member: string; role: 'owner' | 'member' }[];
};

const ENGINEER = { en: { emoji: '🛠️', name: 'Engineer' }, zh: { emoji: '🛠️', name: '工程师' } };
const REVIEWER = { en: { emoji: '🔍', name: 'Reviewer' }, zh: { emoji: '🔍', name: '审查员' } };

function scenario(lang: 'en' | 'zh'): StageScenario {
  const zh = lang === 'zh';
  const engineer = ENGINEER[lang];
  const reviewer = REVIEWER[lang];
  const t = (en: string, cn: string) => (zh ? cn : en);
  const repo = 'LodyAI/Lody';

  const parentTitle = t('Ship share-with-team v2', '上线团队共享 v2');
  const engTitle = t('Implement the share sheet', '实现共享面板');
  const revTitle = t('Review the share sheet diff', '审查共享面板的改动');

  const children: StageRow[] = [
    {
      id: 'share-eng',
      title: engTitle,
      subtitle: repo,
      owner: 'leon',
      status: 'idle',
      agent: 'codex',
      role: engineer,
    },
    {
      id: 'share-rev',
      title: revTitle,
      subtitle: repo,
      owner: 'leon',
      status: 'attention',
      agent: 'claude-code',
      role: reviewer,
    },
  ];

  const sections: StageGroup[] = [
    {
      id: 'section',
      label: t('Release 0.118', '0.118 发布'),
      rows: [
        {
          id: 'r-notes',
          title: t('Draft the 0.118 release notes', '起草 0.118 发布说明'),
          subtitle: repo,
          owner: 'zixuan',
          status: 'unread',
          agent: 'claude-code',
        },
      ],
    },
    {
      id: 'focus',
      rows: [
        {
          id: 'share',
          title: parentTitle,
          subtitle: repo,
          owner: 'leon',
          status: 'running',
          agent: 'codex',
          children,
        },
        {
          id: 'f-flaky',
          title: t('Fix the flaky portal selection test', '修复不稳定的弹层选择测试'),
          subtitle: repo,
          owner: 'zixuan',
          status: 'running',
          agent: 'codex',
        },
        {
          id: 'f-docs',
          title: t('Explain the E2EE recovery flow', '梳理 E2EE 恢复流程'),
          subtitle: 'LodyAI/lody-docs',
          owner: 'wibus',
          status: 'attention',
          agent: 'gemini',
        },
      ],
    },
    {
      id: 'pullRequest',
      rows: [
        {
          id: 'p-clip',
          title: t('Stop the sidebar clipping highlights', '修复侧边栏高亮被裁切'),
          subtitle: repo,
          owner: 'leon',
          status: 'pr-open',
          agent: 'codex',
          pr: 3594,
        },
        {
          id: 'p-kbd',
          title: t('Mobile ACP provider keyboard', '移动端 ACP 键盘适配'),
          subtitle: repo,
          owner: 'wibus',
          status: 'pr-open',
          agent: 'kimi',
          pr: 3588,
        },
      ],
    },
    {
      id: 'merged',
      rows: [
        {
          id: 'm-usage',
          title: t('Usage by member breakdown', '按成员统计用量'),
          subtitle: repo,
          owner: 'zixuan',
          status: 'pr-merged',
          agent: 'claude-code',
          pr: 3571,
        },
      ],
    },
    { id: 'settled', rows: [], collapsedCount: 12 },
    { id: 'later', rows: [], collapsedCount: 3 },
  ];

  const sessions: Record<string, StageSession> = {
    share: {
      id: 'share',
      title: parentTitle,
      agent: 'codex',
      status: 'running',
      messages: [
        {
          id: 'p1',
          role: 'user',
          author: 'leon',
          text: t(
            'Ship share-with-team v2. Have the Engineer implement it, then the Reviewer check the diff before we open the PRs.',
            '上线团队共享 v2。让工程师先实现，再让审查员检查改动，然后再开 PR。'
          ),
        },
        {
          id: 'p2',
          role: 'agent',
          agent: 'codex',
          blocks: [
            {
              type: 'text',
              text: t(
                'I split this into two child sessions, each running an Agent Role:',
                '我把它拆成了两个子会话，分别由不同的 Agent Role 执行：'
              ),
            },
            {
              type: 'children',
              rows: [
                { id: 'share-eng', title: engTitle, done: true, role: engineer, agent: 'codex' },
                {
                  id: 'share-rev',
                  title: revTitle,
                  done: false,
                  role: reviewer,
                  agent: 'claude-code',
                },
              ],
            },
            {
              type: 'text',
              text: t(
                'The Engineer finished; the Reviewer asked for one change (debounce the copy-link toast) and the Engineer fixed it. Both PRs are linked to this session.',
                '工程师已经完成；审查员要求改一处（复制链接的提示需要防抖），工程师已修复。两个 PR 都已关联到这个会话。'
              ),
            },
            {
              type: 'files',
              files: [
                {
                  name: 'session-share-sheet.tsx',
                  dir: 'packages/components/src/sharing',
                  add: 86,
                  del: 21,
                },
                { name: 'share-toast.ts', dir: 'packages/components/src/sharing', add: 18, del: 6 },
                { name: 'session-sharing.ts', dir: 'packages/shared/src', add: 17, del: 5 },
                { name: 'sharing.mdx', dir: 'content/docs/en', add: 7, del: 2 },
              ],
            },
          ],
          workedFor: '12m 40s',
        },
        {
          id: 'p3',
          role: 'user',
          author: 'zixuan',
          text: t(
            '@Reviewer can you also check the share sheet on narrow windows?',
            '@审查员 也帮忙看下窄窗口下的共享面板？'
          ),
        },
        {
          id: 'p4',
          role: 'agent',
          agent: 'claude-code',
          agentRole: reviewer,
          blocks: [
            {
              type: 'text',
              text: t(
                'Checked at 360px: the member list wraps and the copy button stays reachable. Approved.',
                '在 360px 宽度下检查过：成员列表会换行，复制按钮仍可点击。已批准。'
              ),
            },
          ],
          workedFor: '1m 12s',
        },
      ],
    },
    'share-eng': {
      id: 'share-eng',
      title: engTitle,
      agent: 'codex',
      role: engineer,
      status: 'idle',
      messages: [
        {
          id: 'e1',
          role: 'user',
          author: 'leon',
          text: t(
            'Implement share sheet v2: team toggle, member list, public link. Keep the existing sharing API.',
            '实现共享面板 v2：团队开关、成员列表、公开链接，沿用现有的共享 API。'
          ),
        },
        {
          id: 'e2',
          role: 'agent',
          agent: 'codex',
          agentRole: engineer,
          blocks: [
            {
              type: 'tools',
              calls: [
                { kind: 'read', label: 'packages/components/src/sharing/session-share-sheet.tsx' },
                { kind: 'edit', label: 'session-share-sheet.tsx  +86 −21' },
                { kind: 'edit', label: 'share-toast.ts  +18 −6' },
                { kind: 'run', label: 'pnpm --filter @lody/components test sharing' },
              ],
            },
            {
              type: 'text',
              text: t(
                'Done. The sheet now shows the team toggle and members; tests pass. Fixed the toast debounce the Reviewer flagged.',
                '完成。面板现在包含团队开关和成员列表，测试通过；也修复了审查员指出的提示防抖问题。'
              ),
            },
          ],
          workedFor: '9m 05s',
        },
      ],
    },
    'share-rev': {
      id: 'share-rev',
      title: revTitle,
      agent: 'claude-code',
      role: reviewer,
      status: 'attention',
      messages: [
        {
          id: 'v1',
          role: 'user',
          author: 'leon',
          text: t('Review the Engineer’s share sheet diff.', '审查工程师提交的共享面板改动。'),
        },
        {
          id: 'v2',
          role: 'agent',
          agent: 'claude-code',
          agentRole: reviewer,
          blocks: [
            { type: 'text', text: t('One issue, now resolved:', '发现一个问题，已解决：') },
            {
              type: 'review',
              file: 'share-toast.ts',
              line: 42,
              body: t(
                'Copying the link twice stacks two toasts. Debounce it to one.',
                '连续复制两次链接会叠出两个提示，请做防抖。'
              ),
              resolved: true,
            },
            {
              type: 'text',
              text: t(
                'Everything else looks good. Approve both PRs?',
                '其他都没问题。要批准这两个 PR 吗？'
              ),
            },
          ],
          workedFor: '3m 18s',
        },
      ],
    },
  };

  return {
    repo,
    branch: 'feat/share-v2',
    machine: 'Studio Mac',
    sections,
    sessions,
    parentId: 'share',
    childIds: ['share-eng', 'share-rev'],
    home: {
      attention: [
        { id: 'h-a1', title: revTitle, meta: '', sessionId: 'share-rev' },
        { id: 'h-a2', title: t('Explain the E2EE recovery flow', '梳理 E2EE 恢复流程'), meta: '' },
        { id: 'h-a3', title: t('Approve the migration plan', '批准迁移方案'), meta: '' },
      ],
      attentionTotal: 7,
      running: [
        { id: 'h-r1', title: parentTitle, meta: '1m', sessionId: 'share' },
        {
          id: 'h-r2',
          title: t('Fix the flaky portal selection test', '修复不稳定的弹层选择测试'),
          meta: '4m',
        },
        { id: 'h-r3', title: t('Index the local project files', '索引本地项目文件'), meta: '9m' },
      ],
      runningTotal: 5,
      next: [
        { id: 'h-n1', title: parentTitle, pr: 3601, ready: true, sessionId: 'share' },
        {
          id: 'h-n2',
          title: t('Stop the sidebar clipping highlights', '修复侧边栏高亮被裁切'),
          pr: 3594,
          ready: true,
        },
        {
          id: 'h-n3',
          title: t('Mobile ACP provider keyboard', '移动端 ACP 键盘适配'),
          pr: 3588,
          ready: false,
        },
      ],
      unreadTotal: 4,
      lines: 4126,
      usage: [
        {
          label: t('5 hours', '5 小时'),
          percent: 38,
          resets: t('Resets in about 3 hours', '约 3 小时后重置'),
        },
        { label: t('Weekly', '每周'), percent: 21, resets: t('Resets in 4 days', '4 天后重置') },
      ],
      agents: [
        { agent: 'codex', percent: 44 },
        { agent: 'claude-code', percent: 36 },
        { agent: 'gemini', percent: 12 },
        { agent: 'kimi', percent: 8 },
      ],
    },
    prs: [
      {
        repo,
        number: 3601,
        title: t('Share-with-team v2', '团队共享 v2'),
        status: 'open',
        additions: 121,
        deletions: 32,
        files: 3,
      },
      {
        repo: 'LodyAI/lody-docs',
        number: 212,
        title: t('Document share sheet v2', '补充共享面板 v2 文档'),
        status: 'open',
        additions: 7,
        deletions: 2,
        files: 1,
      },
    ],
    composerPlaceholder: t('Message the agent…', '给 Agent 发消息…'),
    newSection: t('New section…', '新建分组…'),
    customizeSections: t('Customize sections', '自定义分组'),
    terminalLines: [
      '$ pnpm --filter @lody/components test sharing',
      ' ✓ session-share-sheet.test.tsx (14)',
      ' ✓ share-toast.test.ts (6)',
      ' Test Files  2 passed (2)',
    ],
    shareMembers: [
      { member: 'leon', role: 'owner' },
      { member: 'zixuan', role: 'member' },
      { member: 'wibus', role: 'member' },
    ],
  };
}

const EN = scenario('en');
const ZH = scenario('zh');

export function stageScenario(locale: SiteLocale): StageScenario {
  return locale === 'zh' ? ZH : EN;
}
