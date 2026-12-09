import type { ShowcaseLocale } from '@site/lib/landing-showcase';

export type TodaySessionStatus = 'waiting' | 'running' | 'unread' | 'later' | 'done' | 'idle';

export type TodayReplicaMemberId = 'me' | 'maya' | 'alex';

export type TodayReplicaMember = {
  id: TodayReplicaMemberId;
  name: string;
  handle: string;
  initials: string;
  tone: 'indigo' | 'teal' | 'amber';
};

export type TodayReplicaSession = {
  id: string;
  title: string;
  status: TodaySessionStatus;
  countdown?: string;
  agent: string;
  refLabel: string;
  diffAdd: number;
  diffDel: number;
  summary: string;
};

export type TodayInlinePart =
  | { kind: 'text'; text: string }
  | { kind: 'session'; id: string }
  | { kind: 'member'; id: TodayReplicaMemberId };

export type TodayOutlineNode = {
  id: string;
  isTask?: boolean;
  checked?: boolean;
  folded?: boolean;
  parts: TodayInlinePart[];
  children: TodayOutlineNode[];
};

export type TodayDayGroup = {
  id: 'today' | 'yesterday';
  label: string;
  dateLabel: string;
  nodes: TodayOutlineNode[];
};

export type TodayReplicaCopy = {
  rootTitle: string;
  shortcutLabel: string;
  addPlaceholder: string;
  resetLabel: string;
  toggleTaskLabel: string;
  mentionButtonLabel: string;
  zoomHint: string;
  foldLabel: string;
  unfoldLabel: string;
  checkLabel: string;
  tabs: {
    all: string;
    sessions: string;
    members: string;
  };
  emptyMatches: string;
  statusLabels: Record<TodaySessionStatus, string>;
  menuActions: {
    markRead: string;
    markUnread: string;
    setRunning: string;
    setWaiting: string;
    setLater: string;
    setDone: string;
    reopen: string;
  };
  peekActions: {
    approve: string;
    markDone: string;
    reopen: string;
    close: string;
  };
  members: readonly [TodayReplicaMember, TodayReplicaMember, TodayReplicaMember];
  sessions: readonly TodayReplicaSession[];
  streams: Record<TodayReplicaMemberId, readonly TodayDayGroup[]>;
};

const txt = (text: string): TodayInlinePart => ({ kind: 'text', text });
const sess = (id: string): TodayInlinePart => ({ kind: 'session', id });
const mem = (id: TodayReplicaMemberId): TodayInlinePart => ({ kind: 'member', id });

const TODAY_DATA: Record<ShowcaseLocale, TodayReplicaCopy> = {
  en: {
    rootTitle: 'Daily notes',
    shortcutLabel: '⌘⇧D',
    addPlaceholder: 'Write a note, or type @ to link a session...',
    resetLabel: 'Reset',
    toggleTaskLabel: 'Toggle checkbox',
    mentionButtonLabel: 'Insert @ mention',
    zoomHint: 'Click bullet to zoom',
    foldLabel: 'Collapse item',
    unfoldLabel: 'Expand item',
    checkLabel: 'Toggle task completion',
    tabs: { all: 'All', sessions: 'Conversations', members: 'Members' },
    emptyMatches: 'No matching sessions or members',
    statusLabels: {
      waiting: 'Waiting for you',
      running: 'Running',
      unread: 'Unread',
      later: 'Later',
      done: 'Done',
      idle: 'Idle',
    },
    menuActions: {
      markRead: 'Mark as read',
      markUnread: 'Mark as unread',
      setRunning: 'Mark running',
      setWaiting: 'Waiting for approval',
      setLater: 'Later (2h)',
      setDone: 'Done',
      reopen: 'Move to Focus',
    },
    peekActions: {
      approve: 'Approve command',
      markDone: 'Mark done',
      reopen: 'Move to Focus',
      close: 'Close',
    },
    members: [
      { id: 'me', name: 'You', handle: '@you', initials: 'L', tone: 'indigo' },
      { id: 'maya', name: 'Maya', handle: '@maya', initials: 'M', tone: 'teal' },
      { id: 'alex', name: 'Alex', handle: '@alex', initials: 'A', tone: 'amber' },
    ],
    sessions: [
      {
        id: 'team-sharing',
        title: 'Ship team sharing v2',
        status: 'waiting',
        agent: 'Claude',
        refLabel: 'PR #418',
        diffAdd: 142,
        diffDel: 38,
        summary: 'Waiting to run pnpm test on the 3-tier permission sheet.',
      },
      {
        id: 'e2ee-recovery',
        title: 'Audit E2EE recovery',
        status: 'running',
        agent: 'Codex',
        refLabel: 'PR #421',
        diffAdd: 86,
        diffDel: 12,
        summary: 'Verifying passkey recovery envelope signatures across devices.',
      },
      {
        id: 'sidebar-clip',
        title: 'Fix sidebar highlight',
        status: 'unread',
        agent: 'Kimi',
        refLabel: 'PR #415',
        diffAdd: 24,
        diffDel: 9,
        summary: '42 contract tests passed. Ready for final diff check.',
      },
      {
        id: 'local-store',
        title: 'Benchmark local store',
        status: 'later',
        countdown: '2h',
        agent: 'DeepSeek',
        refLabel: 'feat/store-v2',
        diffAdd: 63,
        diffDel: 18,
        summary: 'Cold-start trace scheduled after the release cut.',
      },
      {
        id: 'ios-migration',
        title: 'Native iOS migration',
        status: 'done',
        agent: 'Claude',
        refLabel: 'PR #409',
        diffAdd: 310,
        diffDel: 94,
        summary: 'Merged to main with Dynamic Island approvals enabled.',
      },
    ],
    streams: {
      me: [
        {
          id: 'today',
          label: 'Today',
          dateLabel: 'Dec 7',
          nodes: [
            {
              id: 'm1',
              isTask: true,
              checked: false,
              parts: [txt('Ship 0.118 mobile & desktop release')],
              children: [
                {
                  id: 'm1-1',
                  isTask: true,
                  checked: false,
                  parts: [
                    txt('Approve command in '),
                    sess('team-sharing'),
                    txt(' with '),
                    mem('maya'),
                  ],
                  children: [],
                },
                {
                  id: 'm1-2',
                  isTask: true,
                  checked: false,
                  parts: [txt('Follow '), sess('e2ee-recovery'), txt(' before code freeze')],
                  children: [],
                },
                {
                  id: 'm1-3',
                  isTask: true,
                  checked: true,
                  parts: [txt('Review '), sess('sidebar-clip'), txt(' from '), mem('alex')],
                  children: [],
                },
              ],
            },
            {
              id: 'm2',
              parts: [txt('Afternoon polish')],
              children: [
                {
                  id: 'm2-1',
                  parts: [txt('Revisit '), sess('local-store'), txt(' after standup')],
                  children: [],
                },
              ],
            },
          ],
        },
        {
          id: 'yesterday',
          label: 'Yesterday',
          dateLabel: 'Dec 6',
          nodes: [
            {
              id: 'y1',
              isTask: true,
              checked: true,
              parts: [txt('Merged '), sess('ios-migration'), txt(' and verified Live Activities')],
              children: [],
            },
          ],
        },
      ],
      maya: [
        {
          id: 'today',
          label: 'Today',
          dateLabel: 'Dec 7',
          nodes: [
            {
              id: 'my1',
              isTask: true,
              checked: false,
              parts: [txt('Verify signed ledger in '), sess('e2ee-recovery')],
              children: [
                {
                  id: 'my1-1',
                  parts: [txt('Co-steering '), sess('team-sharing'), txt(' with '), mem('me')],
                  children: [],
                },
              ],
            },
            {
              id: 'my2',
              isTask: true,
              checked: true,
              parts: [txt('Confirm App Store review notes for '), sess('ios-migration')],
              children: [],
            },
          ],
        },
      ],
      alex: [
        {
          id: 'today',
          label: 'Today',
          dateLabel: 'Dec 7',
          nodes: [
            {
              id: 'ax1',
              isTask: true,
              checked: true,
              parts: [txt('Patched focus ring in '), sess('sidebar-clip')],
              children: [],
            },
            {
              id: 'ax2',
              isTask: true,
              checked: false,
              parts: [
                txt('Share cold-start numbers from '),
                sess('local-store'),
                txt(' with '),
                mem('me'),
              ],
              children: [],
            },
          ],
        },
      ],
    },
  },
  zh: {
    rootTitle: '每日笔记',
    shortcutLabel: '⌘⇧D',
    addPlaceholder: '记录想法，输入 @ 关联会话或成员…',
    resetLabel: '重置',
    toggleTaskLabel: '切换待办框',
    mentionButtonLabel: '插入 @ 关联',
    zoomHint: '点圆点聚焦子节点',
    foldLabel: '折叠节点',
    unfoldLabel: '展开节点',
    checkLabel: '切换完成状态',
    tabs: { all: '全部', sessions: '会话', members: '成员' },
    emptyMatches: '没有匹配的会话或成员',
    statusLabels: {
      waiting: '等待确认',
      running: '运行中',
      unread: '有新回复',
      later: '稍后处理',
      done: '已完成',
      idle: '空闲',
    },
    menuActions: {
      markRead: '标为已读',
      markUnread: '标为未读',
      setRunning: '切为运行中',
      setWaiting: '等待审批',
      setLater: '稍后处理（2 小时）',
      setDone: '标记完成',
      reopen: '移回聚焦',
    },
    peekActions: {
      approve: '允许执行',
      markDone: '标记完成',
      reopen: '重新打开',
      close: '关闭',
    },
    members: [
      { id: 'me', name: '你', handle: '@你', initials: 'L', tone: 'indigo' },
      { id: 'maya', name: 'Maya', handle: '@maya', initials: 'M', tone: 'teal' },
      { id: 'alex', name: 'Alex', handle: '@alex', initials: 'A', tone: 'amber' },
    ],
    sessions: [
      {
        id: 'team-sharing',
        title: '上线团队共享 v2',
        status: 'waiting',
        agent: 'Claude',
        refLabel: 'PR #418',
        diffAdd: 142,
        diffDel: 38,
        summary: '等待允许在共享面板分支运行 pnpm test 契约测试。',
      },
      {
        id: 'e2ee-recovery',
        title: '梳理 E2EE 恢复流程',
        status: 'running',
        agent: 'Codex',
        refLabel: 'PR #421',
        diffAdd: 86,
        diffDel: 12,
        summary: '正在跨设备核验 Passkey 恢复信封与签名账本链路。',
      },
      {
        id: 'sidebar-clip',
        title: '修复侧边栏高亮被裁切',
        status: 'unread',
        agent: 'Kimi',
        refLabel: 'PR #415',
        diffAdd: 24,
        diffDel: 9,
        summary: '42 项回归测试全部通过，可做最后一遍 Diff 复核。',
      },
      {
        id: 'local-store',
        title: '评估本地存储性能基准',
        status: 'later',
        countdown: '2h',
        agent: 'DeepSeek',
        refLabel: 'feat/store-v2',
        diffAdd: 63,
        diffDel: 18,
        summary: '发版切分支后继续复测冷启动耗时与缓存命中率。',
      },
      {
        id: 'ios-migration',
        title: '原生 iOS 迁移',
        status: 'done',
        agent: 'Claude',
        refLabel: 'PR #409',
        diffAdd: 310,
        diffDel: 94,
        summary: '已合入主分支，灵动岛审批与锁屏实时活动实测通过。',
      },
    ],
    streams: {
      me: [
        {
          id: 'today',
          label: '今天',
          dateLabel: '12月7日',
          nodes: [
            {
              id: 'm1',
              isTask: true,
              checked: false,
              parts: [txt('推进 0.118 双端版本发布')],
              children: [
                {
                  id: 'm1-1',
                  isTask: true,
                  checked: false,
                  parts: [
                    txt('和 '),
                    mem('maya'),
                    txt(' 确认 '),
                    sess('team-sharing'),
                    txt(' 的权限审批'),
                  ],
                  children: [],
                },
                {
                  id: 'm1-2',
                  isTask: true,
                  checked: false,
                  parts: [txt('封板前跟进 '), sess('e2ee-recovery'), txt(' 的最新进展')],
                  children: [],
                },
                {
                  id: 'm1-3',
                  isTask: true,
                  checked: true,
                  parts: [txt('复核 '), mem('alex'), txt(' 提交的 '), sess('sidebar-clip')],
                  children: [],
                },
              ],
            },
            {
              id: 'm2',
              parts: [txt('下午细节打磨')],
              children: [
                {
                  id: 'm2-1',
                  parts: [txt('站会后继续推进 '), sess('local-store')],
                  children: [],
                },
              ],
            },
          ],
        },
        {
          id: 'yesterday',
          label: '昨天',
          dateLabel: '12月6日',
          nodes: [
            {
              id: 'y1',
              isTask: true,
              checked: true,
              parts: [txt('已合入 '), sess('ios-migration'), txt(' 并完成真机联调')],
              children: [],
            },
          ],
        },
      ],
      maya: [
        {
          id: 'today',
          label: '今天',
          dateLabel: '12月7日',
          nodes: [
            {
              id: 'my1',
              isTask: true,
              checked: false,
              parts: [txt('在 '), sess('e2ee-recovery'), txt(' 核验签名账本链路')],
              children: [
                {
                  id: 'my1-1',
                  parts: [txt('和 '), mem('me'), txt(' 一起跟进 '), sess('team-sharing')],
                  children: [],
                },
              ],
            },
            {
              id: 'my2',
              isTask: true,
              checked: true,
              parts: [txt('确认 '), sess('ios-migration'), txt(' 的 App Store 审核说明')],
              children: [],
            },
          ],
        },
      ],
      alex: [
        {
          id: 'today',
          label: '今天',
          dateLabel: '12月7日',
          nodes: [
            {
              id: 'ax1',
              isTask: true,
              checked: true,
              parts: [txt('完成 '), sess('sidebar-clip'), txt(' 的焦点框修复')],
              children: [],
            },
            {
              id: 'ax2',
              isTask: true,
              checked: false,
              parts: [txt('同步 '), sess('local-store'), txt(' 基准数据给 '), mem('me')],
              children: [],
            },
          ],
        },
      ],
    },
  },
  'zh-hant': {
    rootTitle: '每日筆記',
    shortcutLabel: '⌘⇧D',
    addPlaceholder: '記錄想法，輸入 @ 關聯對話或成員…',
    resetLabel: '重設',
    toggleTaskLabel: '切換待辦框',
    mentionButtonLabel: '插入 @ 關聯',
    zoomHint: '點圓點聚焦子節點',
    foldLabel: '收合節點',
    unfoldLabel: '展開節點',
    checkLabel: '切換完成狀態',
    tabs: { all: '全部', sessions: '對話', members: '成員' },
    emptyMatches: '找不到相符的對話或成員',
    statusLabels: {
      waiting: '等待確認',
      running: '執行中',
      unread: '有新回覆',
      later: '稍後處理',
      done: '已完成',
      idle: '閒置',
    },
    menuActions: {
      markRead: '標為已讀',
      markUnread: '標為未讀',
      setRunning: '切換為執行中',
      setWaiting: '等待審批',
      setLater: '稍後處理（2 小時）',
      setDone: '標記完成',
      reopen: '移回聚焦',
    },
    peekActions: {
      approve: '允許執行',
      markDone: '標記完成',
      reopen: '重新開啟',
      close: '關閉',
    },
    members: [
      { id: 'me', name: '你', handle: '@你', initials: 'L', tone: 'indigo' },
      { id: 'maya', name: 'Maya', handle: '@maya', initials: 'M', tone: 'teal' },
      { id: 'alex', name: 'Alex', handle: '@alex', initials: 'A', tone: 'amber' },
    ],
    sessions: [
      {
        id: 'team-sharing',
        title: '上線團隊共享 v2',
        status: 'waiting',
        agent: 'Claude',
        refLabel: 'PR #418',
        diffAdd: 142,
        diffDel: 38,
        summary: '等待允許在共享面板分支執行 pnpm test 契約測試。',
      },
      {
        id: 'e2ee-recovery',
        title: '整理 E2EE 復原流程',
        status: 'running',
        agent: 'Codex',
        refLabel: 'PR #421',
        diffAdd: 86,
        diffDel: 12,
        summary: '正在跨裝置驗證 Passkey 復原信封與簽章帳本。',
      },
      {
        id: 'sidebar-clip',
        title: '修復側邊欄醒目裁切',
        status: 'unread',
        agent: 'Kimi',
        refLabel: 'PR #415',
        diffAdd: 24,
        diffDel: 9,
        summary: '42 項回歸測試全數通過，可進行最終 Diff 檢視。',
      },
      {
        id: 'local-store',
        title: '評估本機儲存效能基準',
        status: 'later',
        countdown: '2h',
        agent: 'DeepSeek',
        refLabel: 'feat/store-v2',
        diffAdd: 63,
        diffDel: 18,
        summary: '發行分支切出後繼續量測冷啟動延遲。',
      },
      {
        id: 'ios-migration',
        title: '原生 iOS 遷移',
        status: 'done',
        agent: 'Claude',
        refLabel: 'PR #409',
        diffAdd: 310,
        diffDel: 94,
        summary: '已合併至主分支，動態島審批與即時動態驗證通過。',
      },
    ],
    streams: {
      me: [
        {
          id: 'today',
          label: '今天',
          dateLabel: '12月7日',
          nodes: [
            {
              id: 'm1',
              isTask: true,
              checked: false,
              parts: [txt('推進 0.118 雙端版本發行')],
              children: [
                {
                  id: 'm1-1',
                  isTask: true,
                  checked: false,
                  parts: [
                    txt('與 '),
                    mem('maya'),
                    txt(' 確認 '),
                    sess('team-sharing'),
                    txt(' 的權限審批'),
                  ],
                  children: [],
                },
                {
                  id: 'm1-2',
                  isTask: true,
                  checked: false,
                  parts: [txt('封板前追蹤 '), sess('e2ee-recovery'), txt(' 的進度')],
                  children: [],
                },
                {
                  id: 'm1-3',
                  isTask: true,
                  checked: true,
                  parts: [txt('檢視 '), mem('alex'), txt(' 提交的 '), sess('sidebar-clip')],
                  children: [],
                },
              ],
            },
            {
              id: 'm2',
              parts: [txt('下午細節打磨')],
              children: [
                {
                  id: 'm2-1',
                  parts: [txt('站會後繼續跟進 '), sess('local-store')],
                  children: [],
                },
              ],
            },
          ],
        },
        {
          id: 'yesterday',
          label: '昨天',
          dateLabel: '12月6日',
          nodes: [
            {
              id: 'y1',
              isTask: true,
              checked: true,
              parts: [txt('已合併 '), sess('ios-migration'), txt(' 並完成實機測試')],
              children: [],
            },
          ],
        },
      ],
      maya: [
        {
          id: 'today',
          label: '今天',
          dateLabel: '12月7日',
          nodes: [
            {
              id: 'my1',
              isTask: true,
              checked: false,
              parts: [txt('在 '), sess('e2ee-recovery'), txt(' 驗證簽章帳本')],
              children: [
                {
                  id: 'my1-1',
                  parts: [txt('與 '), mem('me'), txt(' 一同協作 '), sess('team-sharing')],
                  children: [],
                },
              ],
            },
            {
              id: 'my2',
              isTask: true,
              checked: true,
              parts: [txt('確認 '), sess('ios-migration'), txt(' 的 App Store 審核備註')],
              children: [],
            },
          ],
        },
      ],
      alex: [
        {
          id: 'today',
          label: '今天',
          dateLabel: '12月7日',
          nodes: [
            {
              id: 'ax1',
              isTask: true,
              checked: true,
              parts: [txt('完成 '), sess('sidebar-clip'), txt(' 的焦點框修復')],
              children: [],
            },
            {
              id: 'ax2',
              isTask: true,
              checked: false,
              parts: [txt('同步 '), sess('local-store'), txt(' 效能數據給 '), mem('me')],
              children: [],
            },
          ],
        },
      ],
    },
  },
  ja: {
    rootTitle: 'デイリーノート',
    shortcutLabel: '⌘⇧D',
    addPlaceholder: 'メモを入力、または @ で会話やメンバーを紐付け…',
    resetLabel: 'リセット',
    toggleTaskLabel: 'チェックボックス切替',
    mentionButtonLabel: '@ メンションを挿入',
    zoomHint: 'ドットをクリックでズーム',
    foldLabel: '折りたたむ',
    unfoldLabel: '展開する',
    checkLabel: '完了を切り替え',
    tabs: { all: 'すべて', sessions: '会話', members: 'メンバー' },
    emptyMatches: '一致する会話やメンバーがありません',
    statusLabels: {
      waiting: '承認待ち',
      running: '実行中',
      unread: '未読',
      later: 'あとで',
      done: '完了',
      idle: '待機中',
    },
    menuActions: {
      markRead: '既読にする',
      markUnread: '未読にする',
      setRunning: '実行中にする',
      setWaiting: '承認待ちにする',
      setLater: 'あとで（2時間後）',
      setDone: '完了にする',
      reopen: 'フォーカスに戻す',
    },
    peekActions: {
      approve: 'コマンドを許可',
      markDone: '完了にする',
      reopen: 'フォーカスに戻す',
      close: '閉じる',
    },
    members: [
      { id: 'me', name: '自分', handle: '@me', initials: 'L', tone: 'indigo' },
      { id: 'maya', name: 'Maya', handle: '@maya', initials: 'M', tone: 'teal' },
      { id: 'alex', name: 'Alex', handle: '@alex', initials: 'A', tone: 'amber' },
    ],
    sessions: [
      {
        id: 'team-sharing',
        title: 'チーム共有 v2 をリリース',
        status: 'waiting',
        agent: 'Claude',
        refLabel: 'PR #418',
        diffAdd: 142,
        diffDel: 38,
        summary: '共有シートの契約テスト実行（pnpm test）の承認待ちです。',
      },
      {
        id: 'e2ee-recovery',
        title: 'E2EE 復旧フローを整理',
        status: 'running',
        agent: 'Codex',
        refLabel: 'PR #421',
        diffAdd: 86,
        diffDel: 12,
        summary: 'Passkey 復旧と署名台帳の検証を並列実行中です。',
      },
      {
        id: 'sidebar-clip',
        title: 'サイドバー表示を修正',
        status: 'unread',
        agent: 'Kimi',
        refLabel: 'PR #415',
        diffAdd: 24,
        diffDel: 9,
        summary: '42 件のテストが通過しました。最終 Diff 確認待ちです。',
      },
      {
        id: 'local-store',
        title: 'ローカル性能を測定',
        status: 'later',
        countdown: '2h',
        agent: 'DeepSeek',
        refLabel: 'feat/store-v2',
        diffAdd: 63,
        diffDel: 18,
        summary: 'リリース後にコールドスタート計測を再開予定です。',
      },
      {
        id: 'ios-migration',
        title: 'ネイティブ iOS 移行',
        status: 'done',
        agent: 'Claude',
        refLabel: 'PR #409',
        diffAdd: 310,
        diffDel: 94,
        summary: 'Dynamic Island 承認を含めて main にマージ済みです。',
      },
    ],
    streams: {
      me: [
        {
          id: 'today',
          label: '今日',
          dateLabel: '12月7日',
          nodes: [
            {
              id: 'm1',
              isTask: true,
              checked: false,
              parts: [txt('0.118 リリース準備')],
              children: [
                {
                  id: 'm1-1',
                  isTask: true,
                  checked: false,
                  parts: [mem('maya'), txt('と'), sess('team-sharing'), txt('の権限を承認')],
                  children: [],
                },
                {
                  id: 'm1-2',
                  isTask: true,
                  checked: false,
                  parts: [txt('コードフリーズ前に'), sess('e2ee-recovery'), txt('を確認')],
                  children: [],
                },
                {
                  id: 'm1-3',
                  isTask: true,
                  checked: true,
                  parts: [mem('alex'), txt('の'), sess('sidebar-clip'), txt('をレビュー')],
                  children: [],
                },
              ],
            },
            {
              id: 'm2',
              parts: [txt('午後の仕上げ')],
              children: [
                {
                  id: 'm2-1',
                  parts: [txt('朝会後に'), sess('local-store'), txt('を再確認')],
                  children: [],
                },
              ],
            },
          ],
        },
        {
          id: 'yesterday',
          label: '昨日',
          dateLabel: '12月6日',
          nodes: [
            {
              id: 'y1',
              isTask: true,
              checked: true,
              parts: [sess('ios-migration'), txt('をマージし実機検証を完了')],
              children: [],
            },
          ],
        },
      ],
      maya: [
        {
          id: 'today',
          label: '今日',
          dateLabel: '12月7日',
          nodes: [
            {
              id: 'my1',
              isTask: true,
              checked: false,
              parts: [sess('e2ee-recovery'), txt('で署名台帳を検証')],
              children: [
                {
                  id: 'my1-1',
                  parts: [mem('me'), txt('と'), sess('team-sharing'), txt('を並走')],
                  children: [],
                },
              ],
            },
            {
              id: 'my2',
              isTask: true,
              checked: true,
              parts: [sess('ios-migration'), txt('の審査メモを確認')],
              children: [],
            },
          ],
        },
      ],
      alex: [
        {
          id: 'today',
          label: '今日',
          dateLabel: '12月7日',
          nodes: [
            {
              id: 'ax1',
              isTask: true,
              checked: true,
              parts: [sess('sidebar-clip'), txt('のハイライト切れを修正')],
              children: [],
            },
            {
              id: 'ax2',
              isTask: true,
              checked: false,
              parts: [sess('local-store'), txt('の結果を'), mem('me'), txt('へ共有')],
              children: [],
            },
          ],
        },
      ],
    },
  },
  ko: {
    rootTitle: '데일리 노트',
    shortcutLabel: '⌘⇧D',
    addPlaceholder: '메모를 쓰거나 @ 를 입력해 세션, 멤버 연결…',
    resetLabel: '초기화',
    toggleTaskLabel: '체크박스 전환',
    mentionButtonLabel: '@ 멘션 삽입',
    zoomHint: '점을 클릭해 포커스',
    foldLabel: '접기',
    unfoldLabel: '펼치기',
    checkLabel: '완료 전환',
    tabs: { all: '전체', sessions: '대화', members: '멤버' },
    emptyMatches: '일치하는 대화나 멤버가 없습니다',
    statusLabels: {
      waiting: '승인 대기',
      running: '실행 중',
      unread: '읽지 않음',
      later: '나중에',
      done: '완료',
      idle: '대기',
    },
    menuActions: {
      markRead: '읽음으로 표시',
      markUnread: '읽지 않음으로 표시',
      setRunning: '실행 중으로 전환',
      setWaiting: '승인 대기로 전환',
      setLater: '나중에 (2시간)',
      setDone: '완료로 표시',
      reopen: '포커스로 이동',
    },
    peekActions: {
      approve: '명령 허용',
      markDone: '완료 처리',
      reopen: '다시 열기',
      close: '닫기',
    },
    members: [
      { id: 'me', name: '나', handle: '@me', initials: 'L', tone: 'indigo' },
      { id: 'maya', name: 'Maya', handle: '@maya', initials: 'M', tone: 'teal' },
      { id: 'alex', name: 'Alex', handle: '@alex', initials: 'A', tone: 'amber' },
    ],
    sessions: [
      {
        id: 'team-sharing',
        title: '팀 공유 v2 출시',
        status: 'waiting',
        agent: 'Claude',
        refLabel: 'PR #418',
        diffAdd: 142,
        diffDel: 38,
        summary: '권한 공유 시트 계약 테스트(pnpm test) 실행 승인을 기다리는 중입니다.',
      },
      {
        id: 'e2ee-recovery',
        title: 'E2EE 복구 흐름 정리',
        status: 'running',
        agent: 'Codex',
        refLabel: 'PR #421',
        diffAdd: 86,
        diffDel: 12,
        summary: 'Passkey 복구 및 서명 원장 체인을 검증하고 있습니다.',
      },
      {
        id: 'sidebar-clip',
        title: '사이드바 잘림 수정',
        status: 'unread',
        agent: 'Kimi',
        refLabel: 'PR #415',
        diffAdd: 24,
        diffDel: 9,
        summary: '42개 테스트 통과. 최종 Diff 검토 준비가 끝났습니다.',
      },
      {
        id: 'local-store',
        title: '로컬 스토어 벤치마크',
        status: 'later',
        countdown: '2h',
        agent: 'DeepSeek',
        refLabel: 'feat/store-v2',
        diffAdd: 63,
        diffDel: 18,
        summary: '릴리스 분기 이후 콜드 스타트 지표를 재측정할 예정입니다.',
      },
      {
        id: 'ios-migration',
        title: '네이티브 iOS 마이그레이션',
        status: 'done',
        agent: 'Claude',
        refLabel: 'PR #409',
        diffAdd: 310,
        diffDel: 94,
        summary: 'Dynamic Island 승인과 함께 main 브랜치에 병합되었습니다.',
      },
    ],
    streams: {
      me: [
        {
          id: 'today',
          label: '오늘',
          dateLabel: '12월 7일',
          nodes: [
            {
              id: 'm1',
              isTask: true,
              checked: false,
              parts: [txt('0.118 모바일 및 데스크톱 릴리스')],
              children: [
                {
                  id: 'm1-1',
                  isTask: true,
                  checked: false,
                  parts: [mem('maya'), txt('와 '), sess('team-sharing'), txt(' 권한 승인 확인')],
                  children: [],
                },
                {
                  id: 'm1-2',
                  isTask: true,
                  checked: false,
                  parts: [txt('코드 프리즈 전 '), sess('e2ee-recovery'), txt(' 추적')],
                  children: [],
                },
                {
                  id: 'm1-3',
                  isTask: true,
                  checked: true,
                  parts: [mem('alex'), txt('의 '), sess('sidebar-clip'), txt(' 리뷰')],
                  children: [],
                },
              ],
            },
            {
              id: 'm2',
              parts: [txt('오후 마무리')],
              children: [
                {
                  id: 'm2-1',
                  parts: [txt('스탠드업 이후 '), sess('local-store'), txt(' 재확인')],
                  children: [],
                },
              ],
            },
          ],
        },
        {
          id: 'yesterday',
          label: '어제',
          dateLabel: '12월 6일',
          nodes: [
            {
              id: 'y1',
              isTask: true,
              checked: true,
              parts: [sess('ios-migration'), txt(' 병합 및 실기기 동기화 확인')],
              children: [],
            },
          ],
        },
      ],
      maya: [
        {
          id: 'today',
          label: '오늘',
          dateLabel: '12월 7일',
          nodes: [
            {
              id: 'my1',
              isTask: true,
              checked: false,
              parts: [sess('e2ee-recovery'), txt(' 서명 원장 검증')],
              children: [
                {
                  id: 'my1-1',
                  parts: [mem('me'), txt('와 '), sess('team-sharing'), txt(' 공동 진행')],
                  children: [],
                },
              ],
            },
            {
              id: 'my2',
              isTask: true,
              checked: true,
              parts: [sess('ios-migration'), txt(' App Store 심사 메모 확인')],
              children: [],
            },
          ],
        },
      ],
      alex: [
        {
          id: 'today',
          label: '오늘',
          dateLabel: '12월 7일',
          nodes: [
            {
              id: 'ax1',
              isTask: true,
              checked: true,
              parts: [sess('sidebar-clip'), txt(' 하이라이트 패치 완료')],
              children: [],
            },
            {
              id: 'ax2',
              isTask: true,
              checked: false,
              parts: [sess('local-store'), txt(' 지표를 '), mem('me'), txt('에게 공유')],
              children: [],
            },
          ],
        },
      ],
    },
  },
  es: {
    rootTitle: 'Notas diarias',
    shortcutLabel: '⌘⇧D',
    addPlaceholder: 'Escribe una nota o pulsa @ para enlazar una sesión...',
    resetLabel: 'Restablecer',
    toggleTaskLabel: 'Alternar casilla',
    mentionButtonLabel: 'Insertar mención @',
    zoomHint: 'Pulsa un punto para enfocar',
    foldLabel: 'Contraer elemento',
    unfoldLabel: 'Expandir elemento',
    checkLabel: 'Completar tarea',
    tabs: { all: 'Todo', sessions: 'Conversaciones', members: 'Miembros' },
    emptyMatches: 'Sin sesiones ni miembros coincidentes',
    statusLabels: {
      waiting: 'Esperando tu respuesta',
      running: 'En curso',
      unread: 'No leído',
      later: 'Más tarde',
      done: 'Hecho',
      idle: 'Inactivo',
    },
    menuActions: {
      markRead: 'Marcar como leído',
      markUnread: 'Marcar como no leído',
      setRunning: 'Marcar en curso',
      setWaiting: 'Esperando aprobación',
      setLater: 'Más tarde (2h)',
      setDone: 'Hecho',
      reopen: 'Mover a Enfoque',
    },
    peekActions: {
      approve: 'Permitir comando',
      markDone: 'Marcar hecho',
      reopen: 'Mover a Enfoque',
      close: 'Cerrar',
    },
    members: [
      { id: 'me', name: 'Tú', handle: '@tú', initials: 'L', tone: 'indigo' },
      { id: 'maya', name: 'Maya', handle: '@maya', initials: 'M', tone: 'teal' },
      { id: 'alex', name: 'Alex', handle: '@alex', initials: 'A', tone: 'amber' },
    ],
    sessions: [
      {
        id: 'team-sharing',
        title: 'Compartir equipo v2',
        status: 'waiting',
        agent: 'Claude',
        refLabel: 'PR #418',
        diffAdd: 142,
        diffDel: 38,
        summary: 'Esperando permiso para ejecutar pnpm test en el panel de 3 niveles.',
      },
      {
        id: 'e2ee-recovery',
        title: 'Flujo E2EE',
        status: 'running',
        agent: 'Codex',
        refLabel: 'PR #421',
        diffAdd: 86,
        diffDel: 12,
        summary: 'Verificando firmas de recuperación con Passkey entre dispositivos.',
      },
      {
        id: 'sidebar-clip',
        title: 'Corregir barra lateral',
        status: 'unread',
        agent: 'Kimi',
        refLabel: 'PR #415',
        diffAdd: 24,
        diffDel: 9,
        summary: '42 tests de contrato pasaron. Listo para revisión final.',
      },
      {
        id: 'local-store',
        title: 'Medir almacén local',
        status: 'later',
        countdown: '2h',
        agent: 'DeepSeek',
        refLabel: 'feat/store-v2',
        diffAdd: 63,
        diffDel: 18,
        summary: 'Traza de arranque en frío prevista tras cortar la versión.',
      },
      {
        id: 'ios-migration',
        title: 'Migración a iOS nativo',
        status: 'done',
        agent: 'Claude',
        refLabel: 'PR #409',
        diffAdd: 310,
        diffDel: 94,
        summary: 'Fusionado en main con aprobaciones en Dynamic Island.',
      },
    ],
    streams: {
      me: [
        {
          id: 'today',
          label: 'Hoy',
          dateLabel: '7 dic',
          nodes: [
            {
              id: 'm1',
              isTask: true,
              checked: false,
              parts: [txt('Preparar lanzamiento 0.118')],
              children: [
                {
                  id: 'm1-1',
                  isTask: true,
                  checked: false,
                  parts: [
                    txt('Aprobar comando en '),
                    sess('team-sharing'),
                    txt(' con '),
                    mem('maya'),
                  ],
                  children: [],
                },
                {
                  id: 'm1-2',
                  isTask: true,
                  checked: false,
                  parts: [txt('Seguir '), sess('e2ee-recovery'), txt(' antes del cierre')],
                  children: [],
                },
                {
                  id: 'm1-3',
                  isTask: true,
                  checked: true,
                  parts: [txt('Revisar '), sess('sidebar-clip'), txt(' de '), mem('alex')],
                  children: [],
                },
              ],
            },
            {
              id: 'm2',
              parts: [txt('Ajustes de la tarde')],
              children: [
                {
                  id: 'm2-1',
                  parts: [txt('Retomar '), sess('local-store'), txt(' tras el standup')],
                  children: [],
                },
              ],
            },
          ],
        },
        {
          id: 'yesterday',
          label: 'Ayer',
          dateLabel: '6 dic',
          nodes: [
            {
              id: 'y1',
              isTask: true,
              checked: true,
              parts: [
                txt('Fusionado '),
                sess('ios-migration'),
                txt(' y verificadas las Actividades en vivo'),
              ],
              children: [],
            },
          ],
        },
      ],
      maya: [
        {
          id: 'today',
          label: 'Hoy',
          dateLabel: '7 dic',
          nodes: [
            {
              id: 'my1',
              isTask: true,
              checked: false,
              parts: [txt('Verificar registro firmado en '), sess('e2ee-recovery')],
              children: [
                {
                  id: 'my1-1',
                  parts: [txt('Colaborando en '), sess('team-sharing'), txt(' con '), mem('me')],
                  children: [],
                },
              ],
            },
            {
              id: 'my2',
              isTask: true,
              checked: true,
              parts: [txt('Confirmar notas de App Store para '), sess('ios-migration')],
              children: [],
            },
          ],
        },
      ],
      alex: [
        {
          id: 'today',
          label: 'Hoy',
          dateLabel: '7 dic',
          nodes: [
            {
              id: 'ax1',
              isTask: true,
              checked: true,
              parts: [txt('Corregido el recorte en '), sess('sidebar-clip')],
              children: [],
            },
            {
              id: 'ax2',
              isTask: true,
              checked: false,
              parts: [txt('Compartir métricas de '), sess('local-store'), txt(' con '), mem('me')],
              children: [],
            },
          ],
        },
      ],
    },
  },
  fr: {
    rootTitle: 'Notes du jour',
    shortcutLabel: '⌘⇧D',
    addPlaceholder: 'Écrire une note ou taper @ pour lier une session…',
    resetLabel: 'Réinitialiser',
    toggleTaskLabel: 'Basculer en tâche',
    mentionButtonLabel: 'Insérer une mention @',
    zoomHint: 'Cliquer sur une puce pour zoomer',
    foldLabel: 'Replier',
    unfoldLabel: 'Déplier',
    checkLabel: 'Marquer comme terminé',
    tabs: { all: 'Tout', sessions: 'Conversations', members: 'Membres' },
    emptyMatches: 'Aucune session ni membre correspondant',
    statusLabels: {
      waiting: 'En attente',
      running: 'En cours',
      unread: 'Non lu',
      later: 'Plus tard',
      done: 'Terminé',
      idle: 'Inactif',
    },
    menuActions: {
      markRead: 'Marquer comme lu',
      markUnread: 'Marquer comme non lu',
      setRunning: 'Passer en cours',
      setWaiting: 'En attente de validation',
      setLater: 'Plus tard (2h)',
      setDone: 'Terminé',
      reopen: 'Remettre en Focus',
    },
    peekActions: {
      approve: 'Autoriser la commande',
      markDone: 'Marquer terminé',
      reopen: 'Remettre en Focus',
      close: 'Fermer',
    },
    members: [
      { id: 'me', name: 'Vous', handle: '@vous', initials: 'L', tone: 'indigo' },
      { id: 'maya', name: 'Maya', handle: '@maya', initials: 'M', tone: 'teal' },
      { id: 'alex', name: 'Alex', handle: '@alex', initials: 'A', tone: 'amber' },
    ],
    sessions: [
      {
        id: 'team-sharing',
        title: 'Partage équipe v2',
        status: 'waiting',
        agent: 'Claude',
        refLabel: 'PR #418',
        diffAdd: 142,
        diffDel: 38,
        summary: 'En attente d’autorisation pour lancer pnpm test sur la feuille de partage.',
      },
      {
        id: 'e2ee-recovery',
        title: 'Flux de reprise E2EE',
        status: 'running',
        agent: 'Codex',
        refLabel: 'PR #421',
        diffAdd: 86,
        diffDel: 12,
        summary: 'Vérification des signatures de reprise Passkey sur chaque appareil.',
      },
      {
        id: 'sidebar-clip',
        title: 'Corriger barre latérale',
        status: 'unread',
        agent: 'Kimi',
        refLabel: 'PR #415',
        diffAdd: 24,
        diffDel: 9,
        summary: '42 tests de contrat réussis. Prêt pour la relecture finale.',
      },
      {
        id: 'local-store',
        title: 'Mesurer le store local',
        status: 'later',
        countdown: '2h',
        agent: 'DeepSeek',
        refLabel: 'feat/store-v2',
        diffAdd: 63,
        diffDel: 18,
        summary: 'Mesure de démarrage à froid prévue après la coupe de version.',
      },
      {
        id: 'ios-migration',
        title: 'Migration iOS natif',
        status: 'done',
        agent: 'Claude',
        refLabel: 'PR #409',
        diffAdd: 310,
        diffDel: 94,
        summary: 'Fusionné sur main avec validation Dynamic Island active.',
      },
    ],
    streams: {
      me: [
        {
          id: 'today',
          label: 'Aujourd’hui',
          dateLabel: '7 déc.',
          nodes: [
            {
              id: 'm1',
              isTask: true,
              checked: false,
              parts: [txt('Préparer la sortie 0.118')],
              children: [
                {
                  id: 'm1-1',
                  isTask: true,
                  checked: false,
                  parts: [
                    txt('Valider la commande dans '),
                    sess('team-sharing'),
                    txt(' avec '),
                    mem('maya'),
                  ],
                  children: [],
                },
                {
                  id: 'm1-2',
                  isTask: true,
                  checked: false,
                  parts: [txt('Suivre '), sess('e2ee-recovery'), txt(' avant le gel')],
                  children: [],
                },
                {
                  id: 'm1-3',
                  isTask: true,
                  checked: true,
                  parts: [txt('Relire '), sess('sidebar-clip'), txt(' de '), mem('alex')],
                  children: [],
                },
              ],
            },
            {
              id: 'm2',
              parts: [txt('Finitions de l’après-midi')],
              children: [
                {
                  id: 'm2-1',
                  parts: [txt('Reprendre '), sess('local-store'), txt(' après le point')],
                  children: [],
                },
              ],
            },
          ],
        },
        {
          id: 'yesterday',
          label: 'Hier',
          dateLabel: '6 déc.',
          nodes: [
            {
              id: 'y1',
              isTask: true,
              checked: true,
              parts: [
                txt('Fusionné '),
                sess('ios-migration'),
                txt(' et vérifié les Activités en direct'),
              ],
              children: [],
            },
          ],
        },
      ],
      maya: [
        {
          id: 'today',
          label: 'Aujourd’hui',
          dateLabel: '7 déc.',
          nodes: [
            {
              id: 'my1',
              isTask: true,
              checked: false,
              parts: [txt('Vérifier le registre signé dans '), sess('e2ee-recovery')],
              children: [
                {
                  id: 'my1-1',
                  parts: [txt('Co-pilotage de '), sess('team-sharing'), txt(' avec '), mem('me')],
                  children: [],
                },
              ],
            },
            {
              id: 'my2',
              isTask: true,
              checked: true,
              parts: [txt('Confirmer les notes App Store pour '), sess('ios-migration')],
              children: [],
            },
          ],
        },
      ],
      alex: [
        {
          id: 'today',
          label: 'Aujourd’hui',
          dateLabel: '7 déc.',
          nodes: [
            {
              id: 'ax1',
              isTask: true,
              checked: true,
              parts: [txt('Corrigé le focus dans '), sess('sidebar-clip')],
              children: [],
            },
            {
              id: 'ax2',
              isTask: true,
              checked: false,
              parts: [
                txt('Partager les mesures de '),
                sess('local-store'),
                txt(' avec '),
                mem('me'),
              ],
              children: [],
            },
          ],
        },
      ],
    },
  },
  ru: {
    rootTitle: 'Заметки дня',
    shortcutLabel: '⌘⇧D',
    addPlaceholder: 'Запишите заметку или введите @ для связи с сессией…',
    resetLabel: 'Сбросить',
    toggleTaskLabel: 'Переключить чекбокс',
    mentionButtonLabel: 'Вставить упоминание @',
    zoomHint: 'Нажмите точку для фокуса',
    foldLabel: 'Свернуть',
    unfoldLabel: 'Развернуть',
    checkLabel: 'Отметить выполненной',
    tabs: { all: 'Все', sessions: 'Диалоги', members: 'Участники' },
    emptyMatches: 'Нет подходящих диалогов или участников',
    statusLabels: {
      waiting: 'Ждёт ответа',
      running: 'В работе',
      unread: 'Непрочитано',
      later: 'Позже',
      done: 'Готово',
      idle: 'Ожидает',
    },
    menuActions: {
      markRead: 'Отметить прочитанным',
      markUnread: 'Отметить непрочитанным',
      setRunning: 'В работу',
      setWaiting: 'Ожидает доступа',
      setLater: 'Позже (2 ч)',
      setDone: 'Готово',
      reopen: 'Вернуть в Фокус',
    },
    peekActions: {
      approve: 'Разрешить команду',
      markDone: 'Отметить готовым',
      reopen: 'Вернуть в Фокус',
      close: 'Закрыть',
    },
    members: [
      { id: 'me', name: 'Вы', handle: '@вы', initials: 'L', tone: 'indigo' },
      { id: 'maya', name: 'Maya', handle: '@maya', initials: 'M', tone: 'teal' },
      { id: 'alex', name: 'Alex', handle: '@alex', initials: 'A', tone: 'amber' },
    ],
    sessions: [
      {
        id: 'team-sharing',
        title: 'Командный доступ v2',
        status: 'waiting',
        agent: 'Claude',
        refLabel: 'PR #418',
        diffAdd: 142,
        diffDel: 38,
        summary: 'Ждёт разрешения на запуск pnpm test для панели прав доступа.',
      },
      {
        id: 'e2ee-recovery',
        title: 'Восстановление E2EE',
        status: 'running',
        agent: 'Codex',
        refLabel: 'PR #421',
        diffAdd: 86,
        diffDel: 12,
        summary: 'Проверяет подписи восстановления Passkey между устройствами.',
      },
      {
        id: 'sidebar-clip',
        title: 'Правка боковой панели',
        status: 'unread',
        agent: 'Kimi',
        refLabel: 'PR #415',
        diffAdd: 24,
        diffDel: 9,
        summary: 'Все 42 контрактных теста прошли. Готово к финальной проверке Diff.',
      },
      {
        id: 'local-store',
        title: 'Замер локальной БД',
        status: 'later',
        countdown: '2h',
        agent: 'DeepSeek',
        refLabel: 'feat/store-v2',
        diffAdd: 63,
        diffDel: 18,
        summary: 'Замер холодного старта запланирован после ветки релиза.',
      },
      {
        id: 'ios-migration',
        title: 'Нативный iOS клиент',
        status: 'done',
        agent: 'Claude',
        refLabel: 'PR #409',
        diffAdd: 310,
        diffDel: 94,
        summary: 'Влито в main с поддержкой подтверждений в Dynamic Island.',
      },
    ],
    streams: {
      me: [
        {
          id: 'today',
          label: 'Сегодня',
          dateLabel: '7 дек.',
          nodes: [
            {
              id: 'm1',
              isTask: true,
              checked: false,
              parts: [txt('Подготовить релиз 0.118')],
              children: [
                {
                  id: 'm1-1',
                  isTask: true,
                  checked: false,
                  parts: [
                    txt('Подтвердить команду в '),
                    sess('team-sharing'),
                    txt(' с '),
                    mem('maya'),
                  ],
                  children: [],
                },
                {
                  id: 'm1-2',
                  isTask: true,
                  checked: false,
                  parts: [txt('Проверить '), sess('e2ee-recovery'), txt(' до заморозки')],
                  children: [],
                },
                {
                  id: 'm1-3',
                  isTask: true,
                  checked: true,
                  parts: [txt('Посмотреть '), sess('sidebar-clip'), txt(' от '), mem('alex')],
                  children: [],
                },
              ],
            },
            {
              id: 'm2',
              parts: [txt('Полировка днём')],
              children: [
                {
                  id: 'm2-1',
                  parts: [txt('Вернуться к '), sess('local-store'), txt(' после стендапа')],
                  children: [],
                },
              ],
            },
          ],
        },
        {
          id: 'yesterday',
          label: 'Вчера',
          dateLabel: '6 дек.',
          nodes: [
            {
              id: 'y1',
              isTask: true,
              checked: true,
              parts: [txt('Влит '), sess('ios-migration'), txt(' и проверен Эфир активности')],
              children: [],
            },
          ],
        },
      ],
      maya: [
        {
          id: 'today',
          label: 'Сегодня',
          dateLabel: '7 дек.',
          nodes: [
            {
              id: 'my1',
              isTask: true,
              checked: false,
              parts: [txt('Проверить подписанный журнал в '), sess('e2ee-recovery')],
              children: [
                {
                  id: 'my1-1',
                  parts: [txt('Совместно веду '), sess('team-sharing'), txt(' с '), mem('me')],
                  children: [],
                },
              ],
            },
            {
              id: 'my2',
              isTask: true,
              checked: true,
              parts: [txt('Проверить заметки App Store для '), sess('ios-migration')],
              children: [],
            },
          ],
        },
      ],
      alex: [
        {
          id: 'today',
          label: 'Сегодня',
          dateLabel: '7 дек.',
          nodes: [
            {
              id: 'ax1',
              isTask: true,
              checked: true,
              parts: [txt('Исправлено обрезание в '), sess('sidebar-clip')],
              children: [],
            },
            {
              id: 'ax2',
              isTask: true,
              checked: false,
              parts: [txt('Передать метрики '), sess('local-store'), txt(' для '), mem('me')],
              children: [],
            },
          ],
        },
      ],
    },
  },
};

export function getTodayReplicaData(locale: ShowcaseLocale): TodayReplicaCopy {
  return TODAY_DATA[locale];
}
