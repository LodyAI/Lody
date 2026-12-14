import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import type { SessionHistoryParsed } from '@lody/shared';
import { useTranslation } from 'react-i18next';
import { LoroSidebar } from '@/components/loro-sidebar';
import type { SidebarUpdatedItem } from '@/components/sidebar-updated-session-list';
import { WorkspaceCard } from '@/components/workspace-frame';
import { useIsMobile } from '@/hooks/use-mobile';
import { SessionConversationStoryHarness } from './SessionConversationPage.stories';

// The public site only receives screenshots. Keep this fork of the full-app
// story on the product side so the real sidebar and message rows own the UI.
const examples = {
  en: {
    workspace: 'Sunday Studio',
    projects: {
      paper: 'sunday/paper',
      mobile: 'sunday/mobile',
      ui: 'sunday/ui',
      api: 'sunday/api',
      notes: 'Personal notes',
      research: 'User research',
    },
    machine: 'Office Mac',
    branch: 'fix/autosave',
    authors: ['Alex Park', 'Maya Chen'],
    sessions: {
      release: 'Run pre-release checks',
      autosave: 'Autosave drafts',
      theme: 'Fix dark mode flash',
      preview: 'Add link previews',
      importNotes: 'Import my old notes',
      undo: 'Keep cursor position on undo',
      layout: 'Try a two-column layout',
      offline: 'Sync reading progress',
      feedback: 'Summarize beta feedback',
      email: 'Rewrite the welcome email',
    },
    tab: 'Offline tests',
    prompt: 'I hit refresh and lost 30 minutes of writing. Can you add autosave?',
    result: [
      '**Drafts now save as you type.** Even offline.',
      '',
      '| Test | Result |',
      '| --- | --- |',
      '| Refresh the page | All 842 words restored |',
      '| Reopen the tab | Cursor back in place |',
      '| Go offline | Saved locally |',
    ],
    followUp: 'Can we show “Saved” next to the title so I know it’s safe to close?',
    files: ['editor/Editor.tsx', 'editor/drafts.ts', 'tests/autosave.test.ts'],
    edit: 'Edit',
    allow: 'Allow once',
    deny: 'Deny',
    question: 'Yes. Should the label change when the draft is only saved on this device?',
    answer: 'Let’s use “Saved offline” and sync as soon as I reconnect.',
    permission: 'I’ll sync the draft when you reconnect, then change the label to **Saved**.',
  },
  zh_CN: {
    workspace: '周末工作室',
    projects: {
      paper: '周末/纸页',
      mobile: '周末/移动端',
      ui: '周末/组件库',
      api: '周末/服务端',
      notes: '个人笔记',
      research: '用户调研',
    },
    machine: '办公电脑',
    branch: '修复/自动保存',
    authors: ['林沐', '陈夏'],
    sessions: {
      release: '跑一遍发版前检查',
      autosave: '草稿自动保存',
      theme: '修复深色模式闪白',
      preview: '给分享链接加上预览',
      importNotes: '导入以前的笔记',
      undo: '撤销时保留光标位置',
      layout: '试试双栏布局',
      offline: '同步阅读进度',
      feedback: '整理内测反馈',
      email: '重写新用户欢迎邮件',
    },
    tab: '离线测试',
    prompt: '刚写了半小时，一刷新页面全没了。能不能边写边保存？',
    result: [
      '**现在会边写边保存了。** 断网时也能保存草稿。',
      '',
      '| 测试场景 | 结果 |',
      '| --- | --- |',
      '| 刷新页面 | 842 个字全部恢复 |',
      '| 关闭再打开标签页 | 光标回到上次编辑的位置 |',
      '| 断开网络 | 继续保存在本机 |',
    ],
    followUp: '能在标题旁边显示「已保存」吗？这样我就敢关掉页面了。',
    files: ['编辑器/正文.tsx', '编辑器/草稿.ts', '测试/自动保存.测试.ts'],
    edit: '编辑',
    allow: '允许一次',
    deny: '拒绝',
    question: '可以。断网时，草稿只保存在这台设备上。要标明还没同步吗？',
    answer: '好，离线时显示「已存到本机」。等网络恢复，再自动同步。',
    permission: '我会在联网后自动同步草稿。等同步成功，再把提示改成**「已保存」**。',
  },
  zh_Hant: {
    workspace: '週末工作室',
    projects: {
      paper: '週末/紙頁',
      mobile: '週末/行動版',
      ui: '週末/元件庫',
      api: '週末/伺服器',
      notes: '個人筆記',
      research: '使用者研究',
    },
    machine: '辦公電腦',
    branch: '修正/自動儲存',
    authors: ['林沐', '陳夏'],
    sessions: {
      release: '執行發版前檢查',
      autosave: '草稿自動儲存',
      theme: '修正深色模式閃白',
      preview: '替分享連結加上預覽',
      importNotes: '匯入以前的筆記',
      undo: '復原時保留游標位置',
      layout: '試試雙欄版面',
      offline: '同步閱讀進度',
      feedback: '整理測試版回饋',
      email: '改寫新用戶歡迎信',
    },
    tab: '離線測試',
    prompt: '剛寫了半小時，重新整理頁面就全沒了。可以邊寫邊存嗎？',
    result: [
      '**現在會邊寫邊存了。** 離線時也能儲存草稿。',
      '',
      '| 測試情境 | 結果 |',
      '| --- | --- |',
      '| 重新整理頁面 | 842 個字全部還原 |',
      '| 關閉再開啟分頁 | 游標回到上次編輯的位置 |',
      '| 中斷網路 | 繼續儲存在本機 |',
    ],
    followUp: '可以在標題旁顯示「已儲存」嗎？這樣我就敢關掉分頁了。',
    files: ['編輯器/內文.tsx', '編輯器/草稿.ts', '測試/自動儲存.測試.ts'],
    edit: '編輯',
    allow: '允許一次',
    deny: '拒絕',
    question: '可以。離線時，草稿只會儲存在這台裝置上。要標示還沒同步嗎？',
    answer: '好，離線時顯示「已存到本機」。等網路恢復，再自動同步。',
    permission: '我會在恢復連線後自動同步草稿。等同步完成，再把提示改成**「已儲存」**。',
  },
} as const;

type Example = (typeof examples)[keyof typeof examples];
const styles = stylex.create({
  window: {
    display: 'flex',
    height: '100dvh',
    overflow: 'hidden',
    backgroundColor: 'hsl(var(--sidebar-background))',
    color: 'hsl(var(--foreground))',
  },
  main: { minWidth: 0, flex: 1, overflow: 'hidden' },
});

const autosavePr = { url: 'https://github.com/sunday/paper/pull/284', status: 'open' } as const;

function sidebarItems(copy: Example, changes: { add: number; del: number }): SidebarUpdatedItem[] {
  const { sessions, projects } = copy;
  const now = Date.now();
  function item(
    key: keyof typeof sessions,
    project: keyof typeof projects,
    index: number
  ): SidebarUpdatedItem {
    const local = project === 'notes' || project === 'research';
    return {
      id: key,
      kind: local ? 'local' : 'github',
      title: sessions[key],
      sectionLabel: projects[project],
      repoFullName: local ? undefined : examples.en.projects[project],
      latestMessageAt: now - index * 60_000,
    };
  }
  return [
    { ...item('release', 'mobile', 0), isPinned: true },
    {
      ...item('autosave', 'paper', 1),
      prUrl: autosavePr.url,
      prStatus: autosavePr.status,
      branchName: copy.branch,
      addedLines: changes.add,
      deletedLines: changes.del,
    },
    {
      ...item('theme', 'ui', 2),
      prUrl: 'https://github.com/sunday/ui/pull/61',
      prStatus: 'open',
      prCiState: 's',
      prReadiness: 'y',
    },
    item('preview', 'api', 3),
    { ...item('importNotes', 'notes', 4), isWaitingPermission: true },
    {
      ...item('undo', 'paper', 5),
      prUrl: 'https://github.com/sunday/paper/pull/282',
      prStatus: 'merged',
    },
    {
      ...item('layout', 'ui', 6),
      prUrl: 'https://github.com/sunday/ui/pull/59',
      prStatus: 'closed',
    },
    {
      ...item('offline', 'mobile', 7),
      prUrl: 'https://github.com/sunday/mobile/pull/128',
      prStatus: 'open',
      prCiState: 'p',
    },
    { ...item('feedback', 'research', 8), hasUnreadMessages: true },
    {
      ...item('email', 'api', 9),
      prUrl: 'https://github.com/sunday/api/pull/92',
      prStatus: 'draft',
    },
  ];
}

function participant(name: string, from: string, to: string) {
  const icon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><linearGradient id="g" x2=".4" y2="1"><stop stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient><rect width="64" height="64" fill="url(#g)"/><text x="32" y="43" fill="white" font-family="sans-serif" font-size="32" font-weight="600" text-anchor="middle">${name[0]}</text></svg>`;
  return { name, image: 'data:image/svg+xml,' + encodeURIComponent(icon) };
}

function sharedDraft(copy: Example, approval: boolean) {
  const [editor, drafts, tests] = copy.files;
  const fileDiff = [
    { filePath: editor, add: 18, del: 4 },
    { filePath: drafts, add: 32, del: 0 },
    { filePath: tests, add: 24, del: 0 },
  ];
  const history: SessionHistoryParsed[] = [
    {
      id: 'lost-draft',
      role: 'user',
      userId: 'writer',
      read: true,
      timestamp: '2026-12-08T02:21:00Z',
      items: [{ type: 'text', text: copy.prompt }],
    },
    {
      id: 'autosave',
      role: 'assistant',
      read: true,
      timestamp: '2026-12-08T02:21:05Z',
      endedAt: Date.parse('2026-12-08T02:22:29Z'),
      finished: true,
      fileDiff,
      items: [
        {
          type: 'tool_call',
          kind: 'edit',
          toolCallId: 'save',
          title: copy.edit + ' ' + editor,
          status: 'completed',
          content: [],
        },
        { type: 'text', text: copy.result.join('\n') },
      ],
    },
    {
      id: 'confirm',
      role: 'user',
      userId: 'reviewer',
      read: true,
      timestamp: '2026-12-08T02:24:00Z',
      items: [{ type: 'text', text: copy.followUp }],
    },
  ];
  if (approval) {
    history.push(
      {
        id: 'offline-question',
        role: 'assistant',
        read: true,
        finished: true,
        timestamp: '2026-12-08T02:24:01Z',
        items: [{ type: 'text', text: copy.question }],
      },
      {
        id: 'offline-answer',
        role: 'user',
        userId: 'writer',
        read: true,
        timestamp: '2026-12-08T02:25:00Z',
        items: [{ type: 'text', text: copy.answer }],
      },
      {
        id: 'indicator',
        role: 'assistant',
        read: true,
        timestamp: '2026-12-08T02:25:04Z',
        items: [
          { type: 'text', text: copy.permission },
          {
            type: 'tool_call',
            toolCallId: 'indicator-edit',
            kind: 'edit',
            status: 'pending',
            locations: [{ path: editor }],
            title: copy.edit + ' ' + editor,
            permissionRequest: {
              requestId: 'indicator-request',
              options: [
                { optionId: 'allow', name: copy.allow, kind: 'allow_once' },
                { optionId: 'deny', name: copy.deny, kind: 'reject_once' },
              ],
            },
          },
        ],
      }
    );
  }
  return {
    history,
    pr: autosavePr,
    authors: {
      writer: participant(copy.authors[0], '#5fbeec', '#3561b6'),
      reviewer: participant(copy.authors[1], '#ffb96d', '#c45254'),
    },
    tabTitle: copy.tab,
    machine: copy.machine,
    changes: fileDiff.reduce(
      (sum, file) => ({ add: sum.add + file.add, del: sum.del + file.del }),
      { add: 0, del: 0 }
    ),
  };
}

function SiteWorkspace({ approval = false }: { approval?: boolean }) {
  const { t, i18n } = useTranslation();
  const copy =
    i18n.language === 'zh_CN'
      ? examples.zh_CN
      : i18n.language === 'zh_Hant'
        ? examples.zh_Hant
        : examples.en;
  const mobile = useIsMobile();
  const draft = sharedDraft(copy, approval);
  const session = (
    <SessionConversationStoryHarness
      state={approval ? 'permission' : 'idle'}
      frame={mobile ? 'mobile' : 'desktop'}
      embedded={!mobile}
      sessionTitle={copy.sessions.autosave}
      repoFullName={copy.projects.paper}
      branchName={copy.branch}
      composerText=""
      composerModelLabel="GPT-5.5"
      composerModeId="read-only"
      sharedExample={draft}
    />
  );
  if (mobile) return session;

  const items = sidebarItems(copy, draft.changes);
  return (
    <div {...stylex.props(styles.window)}>
      <LoroSidebar
        workspaceName={copy.workspace}
        workspaces={[{ id: 'studio', name: copy.workspace, memberCount: 2 }]}
        currentWorkspaceId="studio"
        userEmail="writer@example.com"
        isElectron
        isElectronMacOS
        repoSections={[]}
        chats={[]}
        organizeMode="updated"
        showUpdatedProjectNames
        pinnedItems={items.slice(0, 1)}
        updatedItems={items.slice(1)}
        updatedSelectedItemId="autosave"
        onRequestCollapse={() => {}}
        onSchedulesClicked={() => {}}
        onTodayClicked={() => {}}
        onSettingsClicked={() => {}}
        onOrganizeModeChange={() => {}}
        labels={{
          home: t('sidebar.home', 'Home'),
          schedules: t('schedules.title', 'Schedules'),
          pinned: t('sidebar.pinned', 'Pinned'),
          updated: {
            heading: t('sessions.sidebar.chats', 'Chats'),
            emptyTitle: '',
            emptyDescription: '',
          },
        }}
      />
      <WorkspaceCard>
        <main {...stylex.props(styles.main)}>{session}</main>
      </WorkspaceCard>
    </div>
  );
}

export default {
  title: 'Site/Workspace',
  component: SiteWorkspace,
  parameters: { layout: 'fullscreen' },
  globals: { theme: 'dark' },
} satisfies Meta<typeof SiteWorkspace>;

export const Conversation: StoryObj<typeof SiteWorkspace> = {};
export const Approval: StoryObj<typeof SiteWorkspace> = { args: { approval: true } };
