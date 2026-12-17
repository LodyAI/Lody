import { Toast } from '@lody/ui';
import { toastManager } from '@/lib/toast';
import type { Meta, StoryObj } from '@storybook/react';
import type { PlatformProvider } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import { Provider, createStore, useStore } from 'jotai';
import { LoroDoc } from 'loro-crdt';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  getSessionRoomId,
  getTodayDocId,
  openTodayOutline,
  TODAY_MENTION_CHAR,
  type LodyPresenceStateMap,
  type SessionId,
  type SessionMeta,
  type TodayDate,
  type TodayFragment,
  type TodayMention,
  type TodayNodeId,
} from '@lody/shared';
import { docMetaCacheReadyAtom, sessionMetaCacheAtom } from '@/atoms/doc-meta';
import { lodyPresenceNowMsAtom, lodyPresenceStatesAtom } from '@/atoms/presence';
import type { SessionMentionItem } from '@/components/mentions/mention-session-source';
import { todayMentionMarkdown } from '@/components/today/editor/block-selection';
import { TodayEditorContext } from '@/components/today/editor/today-editor-context';
import { TodayEditorController } from '@/components/today/editor/today-editor-controller';
import { TodayMobileContext } from '@/components/today/outline.stylex';
import { TodayDaySection } from '@/components/today/today-day-section';
import { TodayMembersContext } from '@/components/today/today-members';
import { TodaySessionPicker } from '@/components/today/today-mention-picker';
import {
  TodayMentionStatusMenu,
  type TodayMentionStatusActions,
} from '@/components/today/today-mention-status-menu';
import {
  TodayMobileCalendarSheet,
  TodayMobileHeader,
  TodayMobileMoreSheet,
} from '@/components/today/today-mobile-chrome';
import {
  TodayFocusCrumbs,
  TodayNodeActions,
  TodayOutlineSurface,
  type TodayConvertDialogComponent,
} from '@/components/today/today-view';
import type { WorkspaceMember } from '@/hooks/use-workspace-members';
import { createTodayPageStoreCache } from '@/providers/today-page-store-cache';
import { ConvertDialogPreview } from './fixtures/convert-dialog';

const USER = 'demo-user';
const TODAY = '2026-11-29' as TodayDate;
const YESTERDAY = '2026-11-28' as TodayDate;
const EARLIER = '2026-11-25' as TodayDate;
const NOW = Date.now();
const MINUTE = 60_000;

type DemoSession = {
  id: string;
  title: string;
  meta: Partial<SessionMeta> & Record<string, unknown>;
};

const SESSIONS: DemoSession[] = [
  {
    id: 'demo-running',
    title: '重构移动端 Today 大纲编辑器与手势',
    meta: { lastMessageAt: NOW - MINUTE, lastReadAt: NOW },
  },
  {
    id: 'demo-waiting',
    title: '审批 iOS Cloud Runtime 协议变更 PR #228',
    meta: { lastMessageAt: NOW - 4 * MINUTE, lastReadAt: NOW },
  },
  {
    id: 'demo-unread',
    title: '排查 Capacitor WKWebView 键盘高度抖动',
    meta: { lastMessageAt: NOW - 2 * MINUTE, lastReadAt: NOW - 25 * MINUTE },
  },
  {
    id: 'demo-later',
    title: '压测 3 万节点大纲滚动性能指标',
    meta: { lastMessageAt: NOW - 35 * MINUTE, lastReadAt: NOW, snoozedUntil: NOW + 135 * MINUTE },
  },
  {
    id: 'demo-settled',
    title: '同步每日笔记移动端规范文档（中英文）',
    meta: { lastMessageAt: NOW - 80 * MINUTE, settledAt: NOW - 20 * MINUTE },
  },
];

const line = (
  parts: Array<string | { m: string } | { member: string }>,
  options?: { todo?: 'todo' | 'done'; collapsed?: boolean; children?: TodayFragment[] }
): TodayFragment => {
  let text = '';
  const mentions: TodayMention[] = [];
  for (const part of parts) {
    if (typeof part === 'string') text += part;
    else if ('m' in part) {
      mentions.push({ start: text.length, kind: 'session', id: part.m });
      text += TODAY_MENTION_CHAR;
    } else {
      mentions.push({ start: text.length, kind: 'member', id: part.member });
      text += TODAY_MENTION_CHAR;
    }
  }
  return {
    text,
    mentions,
    ...(options?.todo ? { todo: options.todo } : {}),
    ...(options?.collapsed ? { collapsed: true } : {}),
    children: options?.children ?? [],
  };
};

const face = (fill: string, skin: string) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" fill="${fill}"/><circle cx="20" cy="16" r="7" fill="${skin}"/><path d="M6 40c2-9 8-13 14-13s12 4 14 13z" fill="${skin}"/></svg>`
  )}`;

const MEMBERS: WorkspaceMember[] = [
  { userId: USER, name: '林晨', image: face('#c7d2fe', '#f5d0b0') },
  { userId: 'member-ava', name: '周悦', image: face('#fde68a', '#e8b48f') },
  { userId: 'member-noah', name: '陈明', image: face('#bbf7d0', '#d9a37c') },
];
const MEMBERS_BY_ID = new Map(MEMBERS.map((member) => [member.userId, member] as const));

const TODAY_PAGE: TodayFragment[] = [
  line(['上午优先推进 ', { m: 'demo-running' }, '，确认窄屏布局与交互']),
  line(['等待审批：', { m: 'demo-waiting' }, '，通过后合并主干']),
  line(['竞品折叠交互笔记'], {
    collapsed: true,
    children: [line(['Workflowy：箭头在圆点左侧']), line(['OmniOutliner：展开三角'])],
  }),
  line(['和 ', { member: 'member-ava' }, ' 对齐 ', { m: 'demo-unread' }], {
    todo: 'todo',
    children: [
      line(['检查 iOS Safari visualViewport 偏移']),
      line(['验证 Android 返回键逐级关闭菜单与聚焦视图'], {
        children: [
          line(['节点菜单 Sheet → 聚焦栈 → 返回首页']),
          line(['确认无横向滚动溢出'], {
            children: [
              line(['第 4 层：深层嵌套'], {
                todo: 'todo',
                children: [line(['第 5 层叶子'])],
              }),
            ],
          }),
        ],
      }),
    ],
  }),
  line(['移动端上线前核对清单'], {
    todo: 'todo',
    collapsed: true,
    children: [
      line(['开启实验功能总开关与 Today 子开关']),
      line(['验证关闭开关后立即卸载抽屉与订阅']),
      line(['回归暗色主题对比度']),
    ],
  }),
  line(['下午再看 ', { m: 'demo-later' }], { todo: 'todo' }),
  line(['已完成 ', { m: 'demo-settled' }], { todo: 'done' }),
];

const YESTERDAY_PAGE: TodayFragment[] = [
  line(['整理竞品调研：Workflowy、Logseq、幕布与飞书大纲手势']),
  line(['确定 9 项移动端交互拍板结论（单列待办、零行滑、长按分流）'], {
    todo: 'done',
  }),
];

function seedStore() {
  const store = createStore();
  const metas: Record<string, SessionMeta> = {};
  for (const demo of SESSIONS) {
    metas[getSessionRoomId(demo.id as SessionId)] = {
      id: demo.id,
      title: demo.title,
      createdAt: NOW - 1000 * MINUTE,
      ...demo.meta,
    } as unknown as SessionMeta;
  }
  store.set(sessionMetaCacheAtom, metas);
  store.set(docMetaCacheReadyAtom, true);
  const presence: LodyPresenceStateMap = {
    running: {
      kind: 'session',
      sessionId: 'demo-running' as SessionId,
      machineId: 'm' as never,
      instanceId: 'i' as never,
      status: { type: 'running' },
      updatedAt: NOW,
    },
    waiting: {
      kind: 'session',
      sessionId: 'demo-waiting' as SessionId,
      machineId: 'm' as never,
      instanceId: 'i' as never,
      status: { type: 'requestPermission' },
      updatedAt: NOW,
    },
  };
  store.set(lodyPresenceStatesAtom, presence);
  store.set(lodyPresenceNowMsAtom, NOW);
  return store;
}

const DemoConvertDialog: TodayConvertDialogComponent = ({
  open,
  prompt,
  onOpenChange,
  onAccepted,
  onPresented,
}) => (
  <ConvertDialogPreview
    open={open}
    prompt={prompt}
    onOpenChange={onOpenChange}
    onPresented={onPresented}
    onStart={() => {
      onAccepted('demo-running' as SessionId);
      onOpenChange(false);
    }}
  />
);

const noopStore = <T,>(value: T) => ({
  get: () => value,
  subscribe: () => () => {},
});

const DEMO_PLATFORM = {
  kind: 'local',
  capabilities: new Set(),
  identity: {
    session: noopStore({
      status: 'authenticated',
      user: { id: USER, name: '林晨', email: 'linchen@lody.local' },
    }),
  },
  workspaces: {
    state: noopStore({
      status: 'ready',
      workspaces: [{ id: 'demo-workspace', slug: 'local', name: 'Local', role: 'owner' }],
      activeWorkspaceId: 'demo-workspace',
    }),
  },
} as unknown as PlatformProvider;

function TodayMobileDemo() {
  const store = useMemo(seedStore, []);
  return (
    <PlatformContext.Provider value={DEMO_PLATFORM}>
      <Provider store={store}>
        <TodayMobileDemoInner />
      </Provider>
    </PlatformContext.Provider>
  );
}

function TodayMobileDemoInner() {
  const { t, i18n } = useTranslation();
  const [focus, setFocus] = useState<{ date: TodayDate; rootId: TodayNodeId | null } | null>(null);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [selectedDate, setSelectedDate] = useState<TodayDate>(TODAY);
  const [memberId, setMemberId] = useState(USER);

  const cache = useMemo(
    () =>
      createTodayPageStoreCache({
        releaseDelayMs: 60_000,
        idleCap: 4,
        retryDelayMs: () => 1_000,
        setTimer: (callback, ms) => {
          const timer = setTimeout(callback, ms);
          return () => clearTimeout(timer);
        },
        repo: {
          openDoc: async (docId) => {
            const doc = new LoroDoc();
            const seed = docId.endsWith(TODAY)
              ? TODAY_PAGE
              : docId.endsWith(YESTERDAY)
                ? YESTERDAY_PAGE
                : null;
            if (seed) openTodayOutline(doc).paste({ kind: 'page-start' }, seed);
            return {
              doc,
              joinRoom: async () => ({
                room: { unsubscribe: () => {} },
                synced: Promise.resolve(),
              }),
            };
          },
          isRegistered: async () => true,
          upsertDocMeta: async () => {},
          unloadDoc: async () => {},
          observeDocs: () => ({
            docIds: [
              getTodayDocId(USER, TODAY),
              getTodayDocId(USER, YESTERDAY),
              getTodayDocId(USER, EARLIER),
            ],
            unsubscribe: () => {},
          }),
        },
      }),
    []
  );

  const jotai = useStore();
  const actions = useMemo<TodayMentionStatusActions>(() => {
    const patch = (id: SessionId, change: Record<string, unknown>) =>
      jotai.set(sessionMetaCacheAtom, (previous) => {
        const key = getSessionRoomId(id);
        return { ...previous, [key]: { ...previous[key], ...change } as SessionMeta };
      });
    return {
      markRead: (id, lastMessageAt) => patch(id, { lastReadAt: lastMessageAt ?? Date.now() }),
      markUnread: (id) => patch(id, { lastReadAt: 0 }),
      snooze: (id, until) => patch(id, { snoozedUntil: until, settledAt: undefined }),
      settle: (id) => patch(id, { settledAt: Date.now(), snoozedUntil: undefined }),
      moveToFocus: (id) =>
        patch(id, { snoozedUntil: undefined, settledAt: undefined, focusRestoredAt: Date.now() }),
    };
  }, [jotai]);

  const [controller, setController] = useState<TodayEditorController | null>(null);
  useEffect(() => {
    const created = new TodayEditorController(cache);
    created.mobile = true;
    created.today = TODAY;
    created.workspaceId = 'demo-workspace';
    created.onOpenSession = () => {};
    created.onOpenMember = (next) => setMemberId(next);
    created.onZoom = (pageStore, nodeId) => setFocus({ date: pageStore.date, rootId: nodeId });
    created.onZoomOut = () => setFocus(null);
    created.mentionText = (mention) =>
      todayMentionMarkdown(mention, {
        workspaceId: 'demo-workspace',
        title:
          mention.kind === 'member'
            ? MEMBERS_BY_ID.get(mention.id)?.name
            : SESSIONS.find((demo) => demo.id === mention.id)?.title,
      });
    setController(created);
    return () => created.dispose();
  }, [cache]);

  useEffect(() => {
    controller?.setFocus(focus);
  }, [controller, focus]);

  const items: SessionMentionItem[] = SESSIONS.map((demo, index) => ({
    slug: demo.id,
    sessionId: demo.id as SessionId,
    title: demo.title,
    activityAt: NOW - index * MINUTE,
    projectKey: 'chat',
  }));

  const viewingMember = memberId !== USER ? (MEMBERS_BY_ID.get(memberId) ?? null) : null;
  const focusPage = () => (focus ? cache.peek(getTodayDocId(memberId, focus.date)) : undefined);
  const focusTitle = focus?.rootId
    ? focusPage()?.outline.getNode(focus.rootId)?.text.replaceAll(TODAY_MENTION_CHAR, '').trim() ||
      t('today.untitledNode', 'Untitled')
    : (focus?.date ?? t('today.nav', 'Today'));

  return (
    <TodayMobileContext.Provider value={true}>
      <Toast.Provider manager={toastManager} />
      <TodayEditorContext.Provider value={controller}>
        <TodayMembersContext.Provider value={MEMBERS_BY_ID}>
          <div
            style={{
              height: '100dvh',
              width: '100%',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
            }}
          >
            <TodayMobileHeader
              title={focus ? focusTitle : t('today.nav', 'Today')}
              backLabel={focus ? t('today.nav', 'Today') : undefined}
              isFocus={focus !== null}
              onBack={() => {
                if (focus) setFocus(null);
              }}
              onOpenCalendar={() => setCalendarOpen(true)}
              onOpenMore={() => setMoreOpen(true)}
              viewingMember={viewingMember}
              onReturnToMyToday={viewingMember ? () => setMemberId(USER) : undefined}
            />
            <TodayOutlineSurface controller={controller} placement="mobile">
              {focus ? (
                <>
                  <TodayFocusCrumbs
                    page={focusPage}
                    date={focus.date}
                    zoomRoot={focus.rootId}
                    rootLabel={t('today.nav', 'Today')}
                    onStream={() => setFocus(null)}
                    onFocus={(next) =>
                      setFocus({
                        date: focus.date,
                        rootId: next === 'day' ? null : (next as TodayNodeId),
                      })
                    }
                  />
                  <TodayDaySection
                    cache={cache}
                    userId={memberId}
                    date={focus.date}
                    today={TODAY}
                    isTop
                    zoomRoot={focus.rootId}
                    onEmptyChange={() => {}}
                  />
                </>
              ) : (
                [TODAY, YESTERDAY].map((date, index) => (
                  <TodayDaySection
                    key={date}
                    cache={cache}
                    userId={memberId}
                    date={date}
                    today={TODAY}
                    isTop={index === 0}
                    onEmptyChange={() => {}}
                    onOpenDay={(day) => setFocus({ date: day, rootId: null })}
                  />
                ))
              )}
            </TodayOutlineSurface>
            <TodaySessionPicker items={items} />
            <TodayNodeActions pinned={false} ConvertDialog={DemoConvertDialog} />
            <TodayMentionStatusMenu actions={actions} />
            <TodayMobileCalendarSheet
              open={calendarOpen}
              onOpenChange={setCalendarOpen}
              today={TODAY}
              selected={selectedDate}
              registered={[TODAY, YESTERDAY, EARLIER]}
              language={i18n.language}
              onPick={(date) => setSelectedDate(date)}
            />
            <TodayMobileMoreSheet
              open={moreOpen}
              onOpenChange={setMoreOpen}
              members={MEMBERS}
              isMultiMember
              currentMemberId={memberId}
              onSelectMember={(next) => {
                setMemberId(next);
                setMoreOpen(false);
              }}
              onCopyLink={() => setMoreOpen(false)}
            />
          </div>
        </TodayMembersContext.Provider>
      </TodayEditorContext.Provider>
    </TodayMobileContext.Provider>
  );
}

const meta: Meta<typeof TodayMobileDemo> = {
  title: 'Today/Mobile',
  component: TodayMobileDemo,
  parameters: {
    layout: 'fullscreen',
  },
};
export default meta;

export const LightZh: StoryObj<typeof TodayMobileDemo> = {
  globals: { theme: 'light', locale: 'zh_CN' },
};

export const DarkZh: StoryObj<typeof TodayMobileDemo> = {
  globals: { theme: 'dark', locale: 'zh_CN' },
};
