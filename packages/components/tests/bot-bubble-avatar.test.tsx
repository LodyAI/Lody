/** @vitest-environment jsdom */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import angryJson from '../src/assets/bot-avatar/angry.json';
import confusedJson from '../src/assets/bot-avatar/confused.json';
import happyJson from '../src/assets/bot-avatar/happy.json';
import sadJson from '../src/assets/bot-avatar/sad.json';
import thinkingJson from '../src/assets/bot-avatar/thinking.json';
import {
  resetBotAvatarPlaybackForTest,
  seedBotAvatarStreamSnapshot,
} from '../src/components/bot/bot-avatar-mood';
import { BotBubbleAvatar, loadBotAvatarMoodData } from '../src/components/bot/bot-bubble-avatar';
import type {
  AgentConfigMeta,
  BotCollabRequestDoc,
  BotId,
  MachineId,
  SessionHistory,
  SessionId,
} from '@lody/shared';
import { BotOnboardingView } from '../src/components/bot/bot-onboarding';
import { BotConversationEmptyState } from '../src/components/bot/bot-conversation-empty-state';
import { BotSessionTopBar, BotSidebarAvatar } from '../src/components/bot/lody-bot-icon';
import { BotSettingView } from '../src/components/settings/bot-setting';
import { WINDOW_DRAG_EXEMPT_CLASS } from '../src/ui/window-drag-region';
import { BotProactiveCard } from '../src/components/bot/bot-action-bar';
import { BOT_CARD_DISMISSED_ACTION_ID } from '../src/components/bot/bot-action-engine';
import { BotConversationPreviewProvider } from '../src/components/bot/bot-conversation';
import {
  BotNeedsYouIslandBanner,
  NEEDS_YOU_PEEK_MS,
  useBotNeedsYouController,
} from '../src/components/bot/bot-needs-you-island';
import {
  BotComposerReplyBanner,
  BotBubbleSideActions,
  BotInlineQuoteChip,
} from '../src/components/bot/bot-reply-ui';
import { Provider, createStore } from 'jotai';
import { scheduleRegistryAtom } from '../src/atoms/schedules';
import { BotObservabilityHeaderButton } from '../src/components/bot/bot-observability-panel';
import { BotConnectorsPanel } from '../src/components/bot/bot-triggers-panel';
import { BotTriggerReceiptRow } from '../src/components/bot/bot-trigger-receipt-row';
import { BotTaskBoardView } from '../src/components/bot/bot-task-board';
import { BotCollabRequestCard } from '../src/components/bot/bot-collab-request-card';
import { SidebarSpecialistBotsSection } from '../src/components/bot/sidebar-specialist-bots-section';
import {
  GLOBAL_NEEDS_YOU_TOAST_MS,
  GlobalNeedsYouToastView,
  useGlobalNeedsYouToastController,
  type GlobalNeedsYouItem,
} from '../src/components/bot/global-needs-you-toast';
import { initI18n } from '../src/i18n';
import { mountBotLottieOnce, type BotLottieData } from '../src/components/bot/bot-lottie-player';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('BotBubbleAvatar and vector Lottie player', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    resetBotAvatarPlaybackForTest();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    root = null;
    container?.remove();
    container = null;
    vi.restoreAllMocks();
  });

  it.each([
    ['thinking', thinkingJson],
    ['happy', happyJson],
    ['confused', confusedJson],
    ['sad', sadJson],
    ['angry', angryJson],
  ] as const)(
    'renders %s vector Lottie frames at 32x32 and fires onComplete once',
    (_mood, raw) => {
      const host = document.createElement('div');
      let currentMs = 1000;
      let pendingFrame: ((ts: number) => void) | null = null;
      let completed = 0;

      const dispose = mountBotLottieOnce({
        container: host,
        data: raw as unknown as BotLottieData,
        size: 32,
        now: () => currentMs,
        requestFrame: (cb) => {
          pendingFrame = cb;
          return 1;
        },
        cancelFrame: () => {
          pendingFrame = null;
        },
        onComplete: () => {
          completed += 1;
        },
      });

      const svg = host.querySelector('svg');
      expect(svg).not.toBeNull();
      expect(svg?.getAttribute('width')).toBe('32');
      expect(svg?.getAttribute('height')).toBe('32');
      expect(svg?.getAttribute('viewBox')).toBe('0 0 160 160');
      expect(svg?.querySelectorAll('path').length).toBeGreaterThan(0);
      expect(svg?.querySelectorAll('linearGradient').length).toBeGreaterThan(0);

      currentMs = 1400;
      pendingFrame?.(currentMs);
      expect(completed).toBe(0);

      currentMs = 4000;
      pendingFrame?.(currentMs);
      expect(completed).toBe(1);

      dispose();
      expect(host.querySelector('svg')).toBeNull();
    }
  );

  it('plays once on a fresh message event, returns to idle.png on completion, and stays idle on remount', async () => {
    const rafQueue: Array<(ts: number) => void> = [];
    let clockMs = 10_000;
    vi.spyOn(performance, 'now').mockImplementation(() => clockMs);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    await loadBotAvatarMoodData('happy');
    const scopeKey = 'coord-dom-test:main';
    const createdAt = Date.now();
    seedBotAvatarStreamSnapshot(scopeKey, [], true, createdAt - 100);

    await act(async () => {
      root!.render(
        React.createElement(BotBubbleAvatar, {
          scopeKey,
          bubbleKey: 'assistant:turn-1:b-happy',
          entry: { body: '测试全部通过，PR 已合并完成！' },
          createdAt,
        })
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const avatarEl = container!.querySelector('[data-bot-bubble-avatar]');
    expect(avatarEl?.getAttribute('data-avatar-mood')).toBe('happy');
    expect(avatarEl?.getAttribute('data-avatar-state')).toBe('playing');
    expect(avatarEl?.querySelector('svg')).not.toBeNull();

    await act(async () => {
      clockMs += 2000;
      const next = rafQueue.pop();
      next?.(clockMs);
    });

    expect(avatarEl?.getAttribute('data-avatar-state')).toBe('idle');
    expect(avatarEl?.querySelector('svg')).toBeNull();
    const idleImg = avatarEl?.querySelector('img');
    expect(idleImg).not.toBeNull();
    expect(idleImg?.getAttribute('width')).toBe('32');
    expect(idleImg?.getAttribute('height')).toBe('32');

    await act(async () => {
      root!.unmount();
    });
    root = createRoot(container!);
    await act(async () => {
      root!.render(
        React.createElement(BotBubbleAvatar, {
          scopeKey,
          bubbleKey: 'assistant:turn-1:b-happy',
          entry: { body: '测试全部通过，PR 已合并完成！' },
          createdAt,
        })
      );
    });

    const remounted = container!.querySelector('[data-bot-bubble-avatar]');
    expect(remounted?.getAttribute('data-avatar-state')).toBe('idle');
    expect(remounted?.querySelector('svg')).toBeNull();
  });

  it('renders equal-hierarchy options without duplicating bubble prose and collapses into a skipped receipt when choosing Not now', async () => {
    await initI18n('zh_CN');
    let dismissedCount = 0;
    let customReplyCount = 0;
    const sampleCard = {
      kind: 'next_step' as const,
      title: '10 种 Lottie 头像可离线试玩',
      summary: '水母是默认角色，可安排审核员预览或导出。',
      linkedTasks: [],
      actions: [
        {
          spec: {
            id: 'act-preview',
            label: '检查小尺寸效果',
            tone: 'primary' as const,
            intent: {
              kind: 'bot_prompt' as const,
              prompt: '检查小尺寸效果',
              mode: 'send' as const,
            },
          },
          dedupKey: 'act-preview',
          liveState: 'ready' as const,
          displayLabel: '检查小尺寸效果',
        },
      ],
    };

    await act(async () => {
      root!.render(
        React.createElement(BotProactiveCard, {
          card: sampleCard,
          hasBubbleBody: true,
          onExecuteAction: () => undefined,
          onCustomReply: () => {
            customReplyCount += 1;
          },
          onDismiss: () => {
            dismissedCount += 1;
          },
        })
      );
    });

    expect(container!.textContent).not.toContain(sampleCard.title);
    expect(container!.textContent).not.toContain(sampleCard.summary);
    const optionBar = container!.querySelector('[data-bot-action-bar]');
    const optionButtons = Array.from(
      optionBar?.querySelectorAll<HTMLButtonElement>('button') ?? []
    );
    expect(optionButtons.map((btn) => btn.textContent?.trim())).toEqual([
      '检查小尺寸效果',
      '自定义回复',
      '暂不关注',
    ]);
    const customReplyBtn = optionBar?.querySelector<HTMLButtonElement>(
      '[data-coordinator-card-custom-reply]'
    );
    expect(customReplyBtn).not.toBeNull();
    await act(async () => {
      customReplyBtn!.focus();
      customReplyBtn!.click();
    });
    expect(customReplyCount).toBe(1);
    expect(optionBar?.textContent).toContain('引用这条消息，在底部输入框中输入你的自定义回复。');

    const dismissBtn = optionBar?.querySelector<HTMLButtonElement>(
      '[data-coordinator-card-dismiss]'
    );
    expect(dismissBtn).not.toBeNull();
    expect(dismissBtn?.textContent).toContain('暂不关注');

    await act(async () => {
      dismissBtn!.click();
    });

    expect(dismissedCount).toBe(1);
    const cardEl = container!.querySelector('[data-coordinator-proactive-card]');
    expect(cardEl?.hasAttribute('data-coordinator-card-dismissed')).toBe(true);
    expect(cardEl?.hasAttribute('data-coordinator-card-collapsed')).toBe(true);
    expect(cardEl?.textContent).toContain('已跳过');

    await act(async () => {
      root!.unmount();
    });
    root = createRoot(container!);
    await act(async () => {
      root!.render(
        React.createElement(BotProactiveCard, {
          card: { ...sampleCard, isDismissed: true },
          hasBubbleBody: true,
          onExecuteAction: () => undefined,
          onDismiss: () => undefined,
        })
      );
    });

    const persistedCardEl = container!.querySelector('[data-coordinator-proactive-card]');
    expect(persistedCardEl?.hasAttribute('data-coordinator-card-dismissed')).toBe(true);
    expect(persistedCardEl?.hasAttribute('data-coordinator-card-collapsed')).toBe(true);
  });

  it('mounts the top-right observability trigger lazily and opens the animated topology observatory on click', async () => {
    await initI18n('zh_CN');
    const history = [
      {
        id: 'u-obs-1',
        role: 'user' as const,
        timestamp: '2026-11-24T00:00:00.000Z',
        items: [{ type: 'text' as const, text: '帮我拆解前端和后端 PR' }],
      },
      {
        id: 'a-obs-1',
        role: 'assistant' as const,
        timestamp: '2026-11-24T00:00:05.000Z',
        items: [
          {
            type: 'bot_message' as const,
            id: 'b-obs-1',
            body: '已启动小队并挂载监听。',
          },
        ],
      },
    ];

    await act(async () => {
      root!.render(
        React.createElement(BotObservabilityHeaderButton, {
          coordinatorSessionId: 'coord-session-1',
          history,
        })
      );
    });

    const trigger = container!.querySelector<HTMLButtonElement>(
      '[data-coordinator-observability-trigger]'
    );
    expect(trigger).not.toBeNull();
    expect(document.querySelector('[data-testid="coordinator-observability-dialog"]')).toBeNull();

    await act(async () => {
      trigger!.click();
    });

    const dialog = document.querySelector('[data-testid="coordinator-observability-dialog"]');
    expect(dialog).not.toBeNull();
    const topology = dialog!.querySelector('[data-coordinator-observability-topology]');
    expect(topology).not.toBeNull();
    expect(topology!.querySelectorAll('animateMotion').length).toBeGreaterThan(0);
    expect(dialog!.textContent).toContain('Project Store');
    expect(dialog!.textContent).toContain('已启动小队并挂载监听');
  });

  it('renders standalone proposed Task Cards and overlapping avatar-style PR stacks on the refactored BotTaskBoardView', async () => {
    await initI18n('zh_CN');
    const sentPrompts: string[] = [];
    const prefilledPrompts: string[] = [];
    const openedSessions: string[] = [];
    const completedWorkItems: string[] = [];
    const prs = [
      {
        url: 'https://github.com/LodyAI/Lody/pull/3270',
        repoFullName: 'LodyAI/Lody',
        number: 3270,
        status: 'open' as const,
        readiness: 'y' as const,
        state: { s: 's' as const, m: 'c' as const },
        pr: { url: 'https://github.com/LodyAI/Lody/pull/3270', status: 'open' as const },
      },
      {
        url: 'https://github.com/LodyAI/Sorbet/pull/324',
        repoFullName: 'LodyAI/Sorbet',
        number: 324,
        status: 'open' as const,
        readiness: 'y' as const,
        state: { s: 's' as const, m: 'c' as const },
        pr: { url: 'https://github.com/LodyAI/Sorbet/pull/324', status: 'open' as const },
      },
      {
        url: 'https://github.com/LodyAI/acp-extension-kimi/pull/29',
        repoFullName: 'LodyAI/acp-extension-kimi',
        number: 29,
        status: 'open' as const,
        readiness: 'y' as const,
        state: { s: 's' as const, m: 'c' as const },
        pr: {
          url: 'https://github.com/LodyAI/acp-extension-kimi/pull/29',
          status: 'open' as const,
        },
      },
      {
        url: 'https://github.com/LodyAI/acp-extension-pi/pull/39',
        repoFullName: 'LodyAI/acp-extension-pi',
        number: 39,
        status: 'open' as const,
        readiness: 'y' as const,
        state: { s: 's' as const, m: 'c' as const },
        pr: { url: 'https://github.com/LodyAI/acp-extension-pi/pull/39', status: 'open' as const },
      },
      {
        url: 'https://github.com/LodyAI/acp-extension-dsh/pull/38',
        repoFullName: 'LodyAI/acp-extension-dsh',
        number: 38,
        status: 'open' as const,
        readiness: 'y' as const,
        state: { s: 's' as const, m: 'c' as const },
        pr: { url: 'https://github.com/LodyAI/acp-extension-dsh/pull/38', status: 'open' as const },
      },
    ];

    const fakeSession = {
      id: 'sess-multi-pr',
      title: '多仓库协议统一升级',
      createdAt: '2026-11-24T00:00:00.000Z',
    } as never;

    await act(async () => {
      root!.render(
        React.createElement(BotTaskBoardView, {
          board: {
            needsYou: [
              {
                workItemId: 'wi-prop-1',
                workItemTitle: '拆分认证中间件重构',
                stage: 'proposed',
                summary: '将 token 校验与会话加载拆解为独立阶段。',
                progressNote: null,
                pendingAction: '请确认是否保留旧版 Cookie 兼容路径',
                isStandalone: true,
                collaborationMode: 'delegated',
                externalRefs: [],
                members: [],
                session: null,
                bucket: 'needsYou',
                taskNumber: 1,
                createdManually: false,
                isWorking: false,
                isWaitingPermission: false,
                hasUnreadMessages: false,
                sendState: null,
                latestMessageAt: Date.parse('2026-11-24T06:00:00.000Z'),
                pullRequest: null,
                pullRequests: [],
              },
            ],
            working: [],
            review: [
              {
                workItemId: 'wi-standalone-done',
                workItemTitle: '整理发布说明',
                stage: 'review',
                summary: '发布说明草稿已经写好。',
                progressNote: null,
                pendingAction: null,
                isStandalone: true,
                collaborationMode: 'delegated',
                externalRefs: [],
                members: [],
                session: null,
                bucket: 'review',
                taskNumber: 3,
                createdManually: false,
                isWorking: false,
                isWaitingPermission: false,
                hasUnreadMessages: false,
                sendState: null,
                latestMessageAt: Date.parse('2026-11-24T06:10:00.000Z'),
                pullRequest: null,
                pullRequests: [],
              },
              {
                workItemId: 'sess-multi-pr',
                workItemTitle: '多仓库协议统一升级',
                stage: 'review',
                summary: null,
                progressNote: '5 个仓库 PR 均已通过 CI 并处于可合并状态。',
                pendingAction: null,
                isStandalone: false,
                collaborationMode: 'delegated',
                externalRefs: [],
                members: [
                  {
                    session: fakeSession,
                    role: 'implement',
                    bucket: 'review',
                    isWorking: false,
                    isWaitingPermission: false,
                    hasUnreadMessages: false,
                    sendState: null,
                    latestMessageAt: Date.parse('2026-11-24T06:05:00.000Z'),
                    pullRequests: prs,
                  },
                ],
                session: fakeSession,
                bucket: 'review',
                taskNumber: 2,
                createdManually: false,
                isWorking: false,
                isWaitingPermission: false,
                hasUnreadMessages: false,
                sendState: null,
                latestMessageAt: Date.parse('2026-11-24T06:05:00.000Z'),
                pullRequest: prs[0]!,
                pullRequests: prs,
              },
            ],
            accepted: [],
          },
          getSessionHref: (id) => `#${id}`,
          onOpenSession: (id) => openedSessions.push(id),
          onSendCoordinatorPrompt: (prompt) => sentPrompts.push(prompt),
          onPrefillCoordinatorPrompt: (prompt) => prefilledPrompts.push(prompt),
          onAcceptTasks: () => undefined,
          onCompleteStandalone: (id) => completedWorkItems.push(id),
        })
      );
    });

    expect(container!.textContent).toContain('请确认是否保留旧版 Cookie 兼容路径');
    expect(container!.textContent).toContain('多仓库协议统一升级');
    const prStack = container!.querySelector<HTMLButtonElement>('[data-bot-task-board-pr-stack]');
    expect(prStack).not.toBeNull();
    expect(prStack!.textContent).toContain('+1');
    expect(prStack!.textContent).toContain('5 PR');

    const buttons = [...container!.querySelectorAll('button')];
    const confirmBtn = buttons.find((b) => b.textContent?.includes('确认启动'));
    const adjustBtn = buttons.find((b) => b.textContent?.includes('调整'));
    expect(confirmBtn).toBeDefined();
    expect(adjustBtn).toBeDefined();

    await act(async () => {
      confirmBtn!.click();
      adjustBtn!.click();
    });
    expect(sentPrompts[0]).toContain('T1 拆分认证中间件重构');
    expect(sentPrompts[0]).toContain('[workItemId=wi-prop-1]');
    expect(prefilledPrompts[0]).toContain('T1 拆分认证中间件重构');
    expect(prefilledPrompts[0]).toContain('[workItemId=wi-prop-1]');

    const reviewCard = container!.querySelector('[data-project-task-card="sess-multi-pr"]');
    expect(reviewCard?.textContent).toContain('5 个仓库 PR 均已通过 CI 并处于可合并状态。');
    const reviewTitle = Array.from(reviewCard!.querySelectorAll('button')).find(
      (b) => b.textContent === '多仓库协议统一升级'
    );
    await act(async () => {
      reviewTitle!.click();
    });
    expect(openedSessions).toEqual(['sess-multi-pr']);

    const standaloneCard = container!.querySelector(
      '[data-project-task-card="wi-standalone-done"]'
    );
    const doneBtn = Array.from(standaloneCard!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('完成')
    );
    await act(async () => {
      doneBtn!.click();
    });
    expect(completedWorkItems).toEqual(['wi-standalone-done']);
    expect(sentPrompts).toHaveLength(1);
  });

  it('renders added connectors with live status in the Connectors side-panel tab and opens catalog + GitHub configurator', async () => {
    await initI18n('zh_CN');
    const store = createStore();
    store.set(scheduleRegistryAtom, {
      workspaceId: undefined as never,
      ready: true,
      rows: [
        {
          scheduleId: 'sched-active',
          title: '每日 PR 巡检',
          ownerId: 'user-1',
          machineId: 'machine-1',
          enabled: true,
          activationId: 'act-1',
          activeFrom: Date.now() - 60_000,
          trigger: { kind: 'cron', expression: '0 9 * * *', timeZone: 'Asia/Shanghai' },
          destination: { kind: 'existing_session', sessionId: 'coord-triggers-1' },
          createdAt: Date.now() - 60_000,
          updatedAt: Date.now() - 60_000,
          elevatedPermissions: false,
          definitionFingerprint: 'a'.repeat(64),
          agentConfigId: 'agent-1',
        } as never,
        {
          scheduleId: 'sched-paused',
          title: '周报汇总',
          ownerId: 'user-1',
          machineId: 'machine-1',
          enabled: false,
          activationId: 'act-2',
          activeFrom: Date.now() - 60_000,
          trigger: { kind: 'cron', expression: '0 10 * * 1', timeZone: 'Asia/Shanghai' },
          destination: { kind: 'existing_session', sessionId: 'coord-triggers-1' },
          createdAt: Date.now() - 60_000,
          updatedAt: Date.now() - 60_000,
          elevatedPermissions: false,
          definitionFingerprint: 'b'.repeat(64),
          agentConfigId: 'agent-1',
        } as never,
      ],
      runtimes: [
        {
          scheduleId: 'sched-active',
          machineId: 'machine-1',
          activationId: 'act-1',
          observedDefinitionFingerprint: 'a'.repeat(64),
          queueState: 'blocked',
          blockedCode: 'machine_offline',
          updatedAt: Date.now(),
        } as never,
      ],
    });

    await act(async () => {
      root!.render(
        React.createElement(
          Provider,
          { store },
          React.createElement(BotConnectorsPanel, {
            coordinatorSessionId: 'coord-triggers-1' as never,
            machineId: 'machine-1',
          })
        )
      );
    });

    const panel = container!.querySelector('[data-testid="coordinator-connectors-panel"]');
    expect(panel).not.toBeNull();
    expect(panel!.textContent).toContain('已添加连接器 (2)');
    expect(panel!.textContent).toContain('每日 PR 巡检');
    expect(panel!.textContent).toContain('周报汇总');

    const statusPills = Array.from(panel!.querySelectorAll('[data-connector-status-pill]')).map(
      (node) => node.textContent
    );
    expect(statusPills).toHaveLength(2);
    expect(statusPills[0]).toBeTruthy();
    expect(statusPills[1]).toContain('暂停');

    const addBtn = panel!.querySelector<HTMLButtonElement>('[data-coordinator-add-connector]');
    expect(addBtn).not.toBeNull();
    expect(addBtn!.textContent).toContain('添加连接器');

    await act(async () => {
      addBtn!.click();
    });

    const scheduleCard = panel!.querySelector<HTMLButtonElement>(
      '[data-connector-card="schedule"]'
    );
    const githubCard = panel!.querySelector<HTMLButtonElement>('[data-connector-card="github"]');
    const linearCard = panel!.querySelector<HTMLButtonElement>('[data-connector-card="linear"]');
    const slackCard = panel!.querySelector<HTMLButtonElement>('[data-connector-card="slack"]');
    const gmailCard = panel!.querySelector<HTMLButtonElement>('[data-connector-card="gmail"]');
    const webhookCard = panel!.querySelector<HTMLButtonElement>('[data-connector-card="webhook"]');

    expect(scheduleCard?.disabled).toBe(false);
    expect(githubCard?.disabled).toBe(false);
    expect(webhookCard?.disabled).toBe(false);
    expect(linearCard?.disabled).toBe(true);
    expect(slackCard?.disabled).toBe(true);
    expect(gmailCard?.disabled).toBe(true);
    expect(linearCard?.textContent).toContain('即将推出');

    await act(async () => {
      webhookCard!.click();
    });
    expect(panel!.textContent).toContain('添加 Webhook 连接器');
    expect(panel!.textContent).toContain('来源名称（可选）');

    const backToCatalog = panel!.querySelector<HTMLButtonElement>('button[aria-label]');
    await act(async () => {
      backToCatalog!.click();
    });
    const githubCardAgain = panel!.querySelector<HTMLButtonElement>(
      '[data-connector-card="github"]'
    );
    await act(async () => {
      githubCardAgain!.click();
    });

    expect(panel!.textContent).toContain('添加 GitHub 连接器');
    expect(panel!.textContent).toContain('仅总结提醒（默认）');
    expect(panel!.textContent).toContain('允许自动创建子对话');

    const backFromGithub = panel!.querySelector<HTMLButtonElement>('button[aria-label]');
    await act(async () => {
      backFromGithub!.click();
    });
    const scheduleCardAgain = panel!.querySelector<HTMLButtonElement>(
      '[data-connector-card="schedule"]'
    );
    await act(async () => {
      scheduleCardAgain!.click();
    });
    expect(panel!.textContent).toContain('添加定时连接器');
    expect(panel!.textContent).toContain('仅总结提醒（默认）');
  });

  it('renders BotTriggerReceiptRow collapsed for routine runs and expanded with decision card for needs_decision', async () => {
    await initI18n('zh_CN');
    const opened: string[] = [];
    const onOpenTask = (sid: string) => opened.push(sid);

    await act(async () => {
      root!.render(
        React.createElement(
          'div',
          null,
          React.createElement(BotTriggerReceiptRow, {
            turnId: 'turn-rcpt-1',
            onOpenTask,
            meta: {
              receiptId: 'rcpt-routine',
              triggerId: 'trg-gh-1',
              pluginId: 'github',
              triggerTitle: 'GitHub Bug 监控',
              workItemId: 'trg_gh_1_aaa',
              contextSessionId: 'ctx-bg-1' as never,
              outcome: 'completed',
              eventCount: 1,
              summary: 'Issue #42 已归档分析。',
              detailMarkdown: '完整背景分析：Windows 观测面板空指针，影响较小。',
              createdAt: 1000,
            },
          }),
          React.createElement(BotTriggerReceiptRow, {
            turnId: 'turn-rcpt-2',
            onOpenTask,
            meta: {
              receiptId: 'rcpt-decision',
              triggerId: 'trg-wh-1',
              pluginId: 'webhook',
              triggerTitle: 'Sentry 告警',
              workItemId: 'trg_wh_1_bbb',
              contextSessionId: 'ctx-bg-2' as never,
              outcome: 'needs_decision',
              eventCount: 1,
              summary: 'Payment API 500 飙升至 12%。',
              card: {
                kind: 'decision',
                title: '是否立即回滚？',
                summary: 'Sentry P0 告警',
                actions: [
                  {
                    id: 'rollback',
                    label: '立即回滚',
                    tone: 'primary',
                    intent: { kind: 'bot_prompt', prompt: '回滚 Payment API', mode: 'send' },
                  },
                ],
              },
              createdAt: 2000,
            },
          })
        )
      );
    });

    const routineEl = container!.querySelector('[data-testid="bot-trigger-receipt-rcpt-routine"]')!;
    expect(routineEl.textContent).toContain('GitHub Bug 监控');
    expect(routineEl.textContent).toContain('Issue #42 已归档分析。');
    // Routine receipt is collapsed by default.
    expect(routineEl.textContent).not.toContain('完整背景分析');

    // Clicking inspect routes straight to the background contextSessionId.
    const inspectBtn = routineEl.querySelector<HTMLButtonElement>(
      '[data-bot-trigger-receipt-inspect="ctx-bg-1"]'
    )!;
    await act(async () => {
      inspectBtn.click();
    });
    expect(opened).toEqual(['ctx-bg-1']);

    // Expanding routine receipt reveals details inline.
    const toggleBtn = routineEl.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!;
    await act(async () => {
      toggleBtn.click();
    });
    expect(routineEl.textContent).toContain('完整背景分析');

    // Decision receipt is expanded by default with badge and inline action button.
    const decisionEl = container!.querySelector(
      '[data-testid="bot-trigger-receipt-rcpt-decision"]'
    )!;
    expect(decisionEl.textContent).toContain('待确认');
    expect(decisionEl.textContent).toContain('是否立即回滚？');
    expect(decisionEl.textContent).toContain('立即回滚');
  });

  it('caps and ellipsizes long coordinator reply quotes so user bubbles never overflow', async () => {
    await initI18n('zh_CN');
    const longPreview =
      '三位交叉核对后的共识是：先让已经做好的八语内容在生产可访问，修掉现有死链和渲染问题，再从现有指南做三个明确的搜索主题扩展以验证自然流量转化漏斗。';
    const replyRef = {
      target: { kind: 'bot_bubble' as const, turnId: 'turn-1', bubbleId: 'b-1' },
      threadRootId: 'bubble:turn-1:b-1',
      author: 'bot' as const,
      previewText: longPreview,
    };

    let openedThreadRoot: string | null = null;
    let cleared = false;

    await act(async () => {
      root!.render(
        React.createElement(
          'div',
          { style: { width: '360px' } },
          React.createElement(BotInlineQuoteChip, {
            replyTo: replyRef,
            onOpenThread: (rootId) => {
              openedThreadRoot = rootId;
            },
          }),
          React.createElement(BotComposerReplyBanner, {
            reply: replyRef,
            onClear: () => {
              cleared = true;
            },
          })
        )
      );
    });

    const quoteChip = container!.querySelector<HTMLButtonElement>(
      '[data-coordinator-inline-quote]'
    );
    expect(quoteChip).not.toBeNull();
    expect(quoteChip!.getAttribute('title')).toBe(longPreview);
    expect(quoteChip!.textContent).toContain('Lody');
    expect(quoteChip!.textContent).toContain(longPreview);

    await act(async () => {
      quoteChip!.click();
    });
    expect(openedThreadRoot).toBe('bubble:turn-1:b-1');

    const banner = container!.querySelector('[data-coordinator-reply-banner]');
    const clearBtn = banner?.querySelectorAll('button')[1];
    await act(async () => {
      clearBtn?.click();
    });
    expect(cleared).toBe(true);
  });

  it('rests the Needs-You island as a capsule, expands it to resolve decisions, and springs it open only for decisions that arrive later', async () => {
    await initI18n('zh_CN');
    const jumpedTurns: string[] = [];
    const dismissedBubbles: Array<{ turnId: string; bubbleId: string }> = [];
    const submittedFeedback: Array<{
      turnId: string;
      bubbleId: string;
      bubbleBody?: string;
      feedback: string;
    }> = [];

    const initialHistory: SessionHistory[] = [
      {
        id: 'turn-q1',
        role: 'assistant',
        timestamp: '2026-11-28T10:00:00.000Z',
        finished: true,
        items: [
          {
            type: 'bot_message',
            id: 'b-q1',
            body: '三位交叉核对后的共识是：先让已经做好的八语内容在生产可访问，修掉现有死链和渲染问题。',
            card: {
              kind: 'decision',
              title: '八语上线策略',
              actions: [
                {
                  id: 'act-go',
                  label: '按共识推进修复',
                  tone: 'primary',
                  intent: {
                    kind: 'bot_prompt',
                    prompt: '按共识推进修复',
                    mode: 'send',
                  },
                },
              ],
            },
          },
        ],
      } as unknown as SessionHistory,
      {
        id: 'turn-q2',
        role: 'assistant',
        timestamp: '2026-11-28T10:05:00.000Z',
        finished: true,
        items: [
          {
            type: 'bot_message',
            id: 'b-q2',
            body: 'iPhone Duo 模拟器检查已通过，是否现在合并 PR？',
            card: {
              kind: 'review_ready',
              title: '合并 Duo PR',
              actions: [
                {
                  id: 'act-merge-duo',
                  label: '合并 PR',
                  tone: 'primary',
                  intent: {
                    kind: 'bot_prompt',
                    prompt: '合并 PR',
                    mode: 'send',
                  },
                },
              ],
            },
          },
        ],
      } as unknown as SessionHistory,
    ];

    function IslandTestHarness() {
      const [history, setHistory] = React.useState<SessionHistory[]>(initialHistory);
      const controller = useBotNeedsYouController({
        enabled: true,
        sessionId: 'coord-island-test' as SessionId,
        history,
      });
      return React.createElement(
        'div',
        null,
        React.createElement(BotNeedsYouIslandBanner, {
          controller,
          onJumpToTurn: (turnId) => {
            jumpedTurns.push(turnId);
          },
        }),
        React.createElement(
          'button',
          {
            type: 'button',
            'data-test-apply-dismiss-q2': '',
            onClick: () => {
              setHistory((prev) =>
                prev.map((turn) =>
                  turn.id !== 'turn-q2'
                    ? turn
                    : ({
                        ...turn,
                        items: (turn.items as Array<Record<string, unknown>>).map((it) => ({
                          ...it,
                          actionResolutions: {
                            [BOT_CARD_DISMISSED_ACTION_ID]: {
                              status: 'dismissed',
                              resolvedAt: 5000,
                            },
                          },
                        })),
                      } as unknown as SessionHistory)
                )
              );
            },
          },
          'sync-dismiss'
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            'data-test-append-q3': '',
            onClick: () => {
              setHistory((prev) => [
                ...prev,
                {
                  id: 'turn-q3',
                  role: 'assistant',
                  timestamp: '2026-11-28T10:10:00.000Z',
                  finished: true,
                  items: [
                    {
                      type: 'bot_message',
                      id: 'b-q3',
                      body: '发布分支已经切好，要现在推送 TestFlight 吗？',
                      card: {
                        kind: 'decision',
                        title: '推送 TestFlight',
                        actions: [
                          {
                            id: 'act-push',
                            label: '现在推送',
                            tone: 'primary',
                            intent: {
                              kind: 'bot_prompt',
                              prompt: '现在推送',
                              mode: 'send',
                            },
                          },
                        ],
                      },
                    },
                  ],
                } as unknown as SessionHistory,
              ]);
            },
          },
          'append-q3'
        )
      );
    }

    await act(async () => {
      root!.render(
        React.createElement(
          BotConversationPreviewProvider,
          {
            value: {
              tasks: new Map(),
              openTask: () => undefined,
              onExecuteBubbleAction: () => undefined,
              onDismissBubbleCard: (req) => {
                dismissedBubbles.push(req);
              },
              onSubmitCardFeedback: (req) => {
                submittedFeedback.push({
                  turnId: req.turnId,
                  bubbleId: req.bubbleId,
                  bubbleBody: req.bubbleBody,
                  feedback: req.feedback,
                });
                return true;
              },
            },
          },
          React.createElement(IslandTestHarness)
        )
      );
    });

    const capsule = () =>
      container!.querySelector<HTMLButtonElement>('[data-coordinator-needs-you-btn]');
    expect(capsule()).not.toBeNull();
    expect(capsule()!.textContent).toContain('2 件事等你');
    expect(container!.querySelector('[data-coordinator-needs-you-peek]')).toBeNull();
    expect(container!.querySelector('[data-bot-needs-you-island]')).toBeNull();

    await act(async () => {
      capsule()!.click();
    });

    const island = container!.querySelector('[data-bot-needs-you-island]');
    expect(island).not.toBeNull();
    expect(capsule()).toBeNull();
    expect(island!.textContent).toContain('1 / 2');
    expect(island!.querySelector('[data-coordinator-island-quote]')?.textContent).toContain(
      '三位交叉核对后的共识是：先让已经做好的八语内容在生产可访问'
    );

    const nextBtn = island!.querySelector<HTMLButtonElement>('button[aria-label="下一个"]');
    await act(async () => {
      nextBtn!.click();
    });
    expect(island!.textContent).toContain('2 / 2');
    expect(island!.querySelector('[data-coordinator-island-quote]')?.textContent).toContain(
      'iPhone Duo 模拟器检查已通过'
    );

    const skipBtn = island!.querySelector<HTMLButtonElement>('[data-coordinator-card-dismiss]');
    await act(async () => {
      skipBtn!.click();
      container!.querySelector<HTMLButtonElement>('[data-test-apply-dismiss-q2]')!.click();
    });
    expect(dismissedBubbles).toEqual([{ turnId: 'turn-q2', bubbleId: 'b-q2' }]);
    expect(island!.textContent).not.toContain('/ 2');
    expect(island!.querySelector('[data-coordinator-island-quote]')?.textContent).toContain(
      '三位交叉核对后的共识是'
    );

    const textarea = island!.querySelector<HTMLTextAreaElement>('textarea');
    expect(textarea).not.toBeNull();
    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value'
      )?.set;
      valueSetter?.call(textarea, 'main 分支已经有多语言了不是吗');
      textarea!.dispatchEvent(new Event('input', { bubbles: true }));
      textarea!.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const sendBtn = island!.querySelector<HTMLButtonElement>('button[aria-label="发送回复"]');
    expect(sendBtn?.disabled).toBe(false);
    await act(async () => {
      sendBtn!.click();
    });

    expect(submittedFeedback).toEqual([
      {
        turnId: 'turn-q1',
        bubbleId: 'b-q1',
        bubbleBody:
          '三位交叉核对后的共识是：先让已经做好的八语内容在生产可访问，修掉现有死链和渲染问题。',
        feedback: 'main 分支已经有多语言了不是吗',
      },
    ]);

    const jumpBtn = Array.from(island!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('定位原文')
    );
    await act(async () => {
      jumpBtn!.click();
    });
    expect(jumpedTurns).toEqual(['turn-q1']);
    expect(container!.querySelector('[data-bot-needs-you-island]')).toBeNull();
    expect(capsule()!.textContent).toContain('1 件事等你');

    vi.useFakeTimers();
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-test-append-q3]')!.click();
    });
    const peek = container!.querySelector('[data-coordinator-needs-you-peek]');
    expect(peek?.textContent).toContain('发布分支已经切好，要现在推送 TestFlight 吗？');

    await act(async () => {
      vi.advanceTimersByTime(NEEDS_YOU_PEEK_MS);
    });
    expect(container!.querySelector('[data-coordinator-needs-you-peek]')).toBeNull();
    expect(capsule()!.textContent).toContain('2 件事等你');
    vi.useRealTimers();
  });

  it('walks through the 2-step Bot onboarding flow with custom avatar upload, pre-filled tone and instructions, and renders custom identity across Bot UI', async () => {
    await initI18n('zh_CN');
    const completions: Array<{
      name: string;
      tone: string;
      instructions: string;
      avatarUrl?: string;
      machineId: MachineId;
      agentId: string;
    }> = [];
    const machineA = 'machine-a' as MachineId;
    const configs: AgentConfigMeta[] = [
      {
        id: 'cfg-claude',
        machineId: machineA,
        name: 'Claude Code',
        cliType: 'builtin',
        agentType: 'claude',
      } as AgentConfigMeta,
      {
        id: 'cfg-lody-agent',
        machineId: machineA,
        name: 'Lody Agent 主配置',
        cliType: 'builtin',
        agentType: 'sorbet',
        sessionDefaults: { modelId: 'sonnet-4.5' },
      } as AgentConfigMeta,
      {
        id: 'cfg-pi-agent',
        machineId: machineA,
        name: 'Pi 主配置',
        cliType: 'builtin',
        agentType: 'pi',
      } as AgentConfigMeta,
    ];

    await act(async () => {
      root!.render(
        React.createElement(BotOnboardingView, {
          machines: [{ id: machineA, name: 'Mac Studio', isOnline: true }],
          lodyAgentConfigs: configs,
          onComplete: ({ name, tone, instructions, avatarUrl, machineId, agentConfig }) => {
            completions.push({
              name,
              tone,
              instructions,
              avatarUrl,
              machineId,
              agentId: agentConfig.id,
            });
          },
        })
      );
    });

    expect(container!.textContent).not.toContain('系统提示词');

    const avatarInput = container!.querySelector<HTMLInputElement>(
      '[data-bot-onboarding-avatar-input]'
    );
    expect(avatarInput).not.toBeNull();
    const fakeAvatarFile = new File(['avatar-bytes'], 'zelda.png', { type: 'image/png' });
    await act(async () => {
      Object.defineProperty(avatarInput!, 'files', {
        value: [fakeAvatarFile],
        configurable: true,
      });
      avatarInput!.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const avatarPreview = container!.querySelector<HTMLImageElement>(
      '[data-bot-onboarding-avatar-preview]'
    );
    expect(avatarPreview?.src).toMatch(/^data:image\/png;base64,/);

    const nameBtn = container!.querySelector<HTMLButtonElement>('[data-bot-onboarding-name-btn]');
    expect(nameBtn?.textContent).toContain('Lody');

    await act(async () => {
      nameBtn!.click();
    });
    const nameInput = container!.querySelector<HTMLInputElement>(
      '[data-bot-onboarding-name-input]'
    );
    expect(nameInput).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value'
      )?.set;
      setter?.call(nameInput, '塞尔达');
      nameInput!.dispatchEvent(new Event('input', { bubbles: true }));
      nameInput!.dispatchEvent(new Event('change', { bubbles: true }));
      nameInput!.blur();
    });

    const toneArea = container!.querySelector<HTMLTextAreaElement>('[data-bot-onboarding-tone]');
    const instructionsArea = container!.querySelector<HTMLTextAreaElement>(
      '[data-bot-onboarding-instructions]'
    );
    expect(toneArea?.value).toContain('长期协作者');
    expect(container!.querySelector('[data-bot-onboarding-tone-reset]')).toBeNull();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value'
      )?.set;
      setter?.call(toneArea, '你是塞尔达公主，称呼我为林克。');
      toneArea!.dispatchEvent(new Event('input', { bubbles: true }));
      toneArea!.dispatchEvent(new Event('change', { bubbles: true }));
      setter?.call(instructionsArea, '简洁直接，优先标注需要我确认的风险');
      instructionsArea!.dispatchEvent(new Event('input', { bubbles: true }));
      instructionsArea!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container!.querySelector('[data-bot-onboarding-tone-reset]')).not.toBeNull();

    const nextBtn = container!.querySelector<HTMLButtonElement>('[data-bot-onboarding-next]');
    await act(async () => {
      nextBtn!.click();
    });

    const agentList = container!.querySelector('[data-bot-onboarding-agents]');
    expect(agentList?.textContent).toContain('Lody Agent 主配置');
    expect(agentList?.textContent).toContain('Pi 主配置');
    expect(agentList?.textContent).not.toContain('Claude Code');

    const piAgentBtn = container!.querySelector<HTMLButtonElement>(
      '[data-bot-agent-id="cfg-pi-agent"]'
    );
    expect(piAgentBtn).not.toBeNull();
    await act(async () => {
      piAgentBtn!.click();
    });

    const startBtn = container!.querySelector<HTMLButtonElement>('[data-bot-onboarding-start]');
    expect(startBtn?.disabled).toBe(false);
    await act(async () => {
      startBtn!.click();
    });

    expect(completions).toHaveLength(1);
    expect(completions[0]?.name).toBe('塞尔达');
    expect(completions[0]?.tone).toBe('你是塞尔达公主，称呼我为林克。');
    expect(completions[0]?.instructions).toBe('简洁直接，优先标注需要我确认的风险');
    expect(completions[0]?.avatarUrl).toMatch(/^data:image\/png;base64,/);
    expect(completions[0]?.machineId).toBe(machineA);
    expect(completions[0]?.agentId).toBe('cfg-pi-agent');

    const customAvatarUrl = completions[0]!.avatarUrl!;
    const onLeftClick = vi.fn();
    const onRightClick = vi.fn();
    await act(async () => {
      root!.render(
        React.createElement(
          BotConversationPreviewProvider,
          {
            value: {
              tasks: new Map(),
              botName: '塞尔达',
              botAvatarUrl: customAvatarUrl,
              openTask: () => {},
            },
          },
          React.createElement(BotSessionTopBar, {
            botName: '塞尔达',
            avatarUrl: customAvatarUrl,
            machineName: 'Mac Studio',
            leftSlot: React.createElement(
              'button',
              { type: 'button', 'data-testid': 'bot-left-btn', onClick: onLeftClick },
              'Sidebar'
            ),
            rightSlot: React.createElement(
              'button',
              { type: 'button', 'data-testid': 'bot-right-btn', onClick: onRightClick },
              'Triggers'
            ),
          }),
          React.createElement(BotSidebarAvatar, { avatarUrl: customAvatarUrl, active: false }),
          React.createElement(BotBubbleAvatar, {
            scopeKey: 'bot:main',
            bubbleKey: 'b-custom',
            entry: { body: '你好，林克。' },
            avatarUrl: customAvatarUrl,
          }),
          React.createElement(BotComposerReplyBanner, {
            reply: {
              target: { kind: 'bot_bubble', turnId: 't1', bubbleId: 'b1' },
              threadRootId: 'bubble:t1:b1',
              author: 'bot',
              previewText: '你好，林克。',
            },
          }),
          React.createElement(BotInlineQuoteChip, {
            replyTo: {
              target: { kind: 'bot_bubble', turnId: 't1', bubbleId: 'b1' },
              threadRootId: 'bubble:t1:b1',
              author: 'bot',
              previewText: '你好，林克。',
            },
          })
        )
      );
    });
    const topBar = container!.querySelector('[data-testid="bot-session-top-bar"]');
    expect(topBar?.textContent).toContain('塞尔达');
    expect(topBar?.textContent).toContain('Mac Studio');
    expect(topBar?.querySelector<HTMLImageElement>('[data-bot-topbar-avatar]')?.src).toBe(
      customAvatarUrl
    );
    expect(container!.querySelector<HTMLImageElement>('[data-bot-sidebar-avatar]')?.src).toBe(
      customAvatarUrl
    );
    expect(
      container!.querySelector('[data-bot-bubble-avatar]')?.getAttribute('data-avatar-custom')
    ).toBe('true');
    expect(container!.querySelector('[data-coordinator-reply-banner]')?.textContent).toContain(
      '回复 塞尔达'
    );
    expect(container!.querySelector('[data-coordinator-inline-quote]')?.textContent).toContain(
      '塞尔达'
    );
    expect(container!.textContent).not.toContain('协调者');

    const leftBtn = topBar?.querySelector<HTMLButtonElement>('[data-testid="bot-left-btn"]');
    const rightBtn = topBar?.querySelector<HTMLButtonElement>('[data-testid="bot-right-btn"]');
    expect(leftBtn?.parentElement?.className).toContain(WINDOW_DRAG_EXEMPT_CLASS);
    expect(rightBtn?.parentElement?.className).toContain(WINDOW_DRAG_EXEMPT_CLASS);
    await act(async () => {
      leftBtn?.click();
      rightBtn?.click();
    });
    expect(onLeftClick).toHaveBeenCalledTimes(1);
    expect(onRightClick).toHaveBeenCalledTimes(1);
  });

  it('edits Bot name, custom circular avatar, tone, and instructions in BotSettingView and renders BotConversationEmptyState', async () => {
    await initI18n('zh_CN');
    const saved: Array<{
      name: string;
      tone: string;
      instructions: string;
      avatarUrl: string | null;
    }> = [];
    const onIdentityClick = vi.fn();
    const onTopBarNewChat = vi.fn();
    const onSettingsNewChat = vi.fn();

    await act(async () => {
      root!.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(BotSessionTopBar, {
            botName: '塞尔达',
            machineName: 'Mac Studio',
            onIdentityClick,
            identityTitle: 'Bot 设置',
            onNewConversation: onTopBarNewChat,
            newConversationLabel: '新建对话',
          }),
          React.createElement(BotConversationEmptyState, {
            profile: {
              botKind: 'specialist',
              visibility: 'private',
              name: '发布助手',
              description: '负责版本发布与检查清单',
            },
          }),
          React.createElement(BotSettingView, {
            hasBot: true,
            initialName: '塞尔达',
            initialTone: '',
            initialInstructions: '旧指令',
            initialAvatarUrl: null,
            machineName: 'Mac Studio',
            agentName: 'Lody Agent 主配置',
            onNewConversation: onSettingsNewChat,
            onSave: (next) => {
              saved.push(next);
            },
          })
        )
      );
    });

    const emptyState = container!.querySelector('[data-testid="bot-conversation-empty-state"]');
    expect(emptyState?.textContent).toContain('发布助手');
    expect(emptyState?.textContent).toContain('负责版本发布与检查清单');
    expect(emptyState?.textContent).not.toContain('私人助手');

    const topBarSettingsBtn = container!.querySelector<HTMLButtonElement>(
      '[data-bot-topbar-settings]'
    );
    expect(topBarSettingsBtn).not.toBeNull();
    expect(topBarSettingsBtn?.className).toContain(WINDOW_DRAG_EXEMPT_CLASS);
    const topBarNewChatBtn = container!.querySelector<HTMLButtonElement>(
      '[data-bot-topbar-new-chat]'
    );
    expect(topBarNewChatBtn?.textContent).toContain('新建对话');
    expect(topBarNewChatBtn?.parentElement?.className).toContain(WINDOW_DRAG_EXEMPT_CLASS);
    const settingsNewChatBtn = container!.querySelector<HTMLButtonElement>(
      '[data-bot-settings-new-chat]'
    );
    await act(async () => {
      topBarSettingsBtn!.click();
      topBarNewChatBtn!.click();
      settingsNewChatBtn!.click();
    });
    expect(onIdentityClick).toHaveBeenCalledTimes(1);
    expect(onTopBarNewChat).toHaveBeenCalledTimes(1);
    expect(onSettingsNewChat).toHaveBeenCalledTimes(1);

    const saveBtn = container!.querySelector<HTMLButtonElement>('[data-bot-settings-save]');
    expect(saveBtn?.disabled).toBe(true);

    const fileInput = container!.querySelector<HTMLInputElement>(
      '[data-bot-settings-avatar-input]'
    );
    const avatarFile = new File(['new-avatar'], 'link.png', { type: 'image/png' });
    await act(async () => {
      Object.defineProperty(fileInput!, 'files', {
        value: [avatarFile],
        configurable: true,
      });
      fileInput!.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(
      container!.querySelector<HTMLImageElement>('[data-bot-settings-avatar-preview]')?.src
    ).toMatch(/^data:image\/png;base64,/);

    const nameInput = container!.querySelector<HTMLInputElement>('[data-bot-settings-name-input]');
    const toneInput = container!.querySelector<HTMLTextAreaElement>(
      '[data-bot-settings-tone-input]'
    );
    const instructionsInput = container!.querySelector<HTMLTextAreaElement>(
      '[data-bot-settings-instructions-input]'
    );
    expect(toneInput?.value).toContain('长期协作者');

    await act(async () => {
      const inputSetter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value'
      )?.set;
      inputSetter?.call(nameInput, '林克');
      nameInput!.dispatchEvent(new Event('input', { bubbles: true }));
      nameInput!.dispatchEvent(new Event('change', { bubbles: true }));

      const areaSetter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        'value'
      )?.set;
      areaSetter?.call(toneInput, '用海拉鲁骑士的简洁口吻沟通');
      toneInput!.dispatchEvent(new Event('input', { bubbles: true }));
      toneInput!.dispatchEvent(new Event('change', { bubbles: true }));

      areaSetter?.call(instructionsInput, '保持简洁，优先列出风险');
      instructionsInput!.dispatchEvent(new Event('input', { bubbles: true }));
      instructionsInput!.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(saveBtn?.disabled).toBe(false);
    await act(async () => {
      saveBtn!.click();
    });

    expect(saved).toHaveLength(1);
    expect(saved[0]?.name).toBe('林克');
    expect(saved[0]?.tone).toBe('用海拉鲁骑士的简洁口吻沟通');
    expect(saved[0]?.instructions).toBe('保持简洁，优先列出风险');
    expect(saved[0]?.avatarUrl).toMatch(/^data:image\/png;base64,/);
  });

  it('places the mark-read button before Copy and Reply in BotBubbleSideActions and toggles read state', async () => {
    function SideActionsHarness() {
      const [isRead, setIsRead] = React.useState(false);
      return React.createElement(BotBubbleSideActions, {
        copyText: '同步一下当前进度',
        isHovered: true,
        isRead,
        onToggleRead: () => setIsRead((prev) => !prev),
        onReply: () => undefined,
      });
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(React.createElement(SideActionsHarness));
    });

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button'));
    expect(buttons).toHaveLength(3);
    expect(buttons[0]?.getAttribute('data-coordinator-bubble-toggle-read')).toBe('unread');
    expect(buttons[0]?.getAttribute('aria-pressed')).toBe('false');
    expect(buttons[1]?.hasAttribute('data-coordinator-bubble-copy')).toBe(true);
    expect(buttons[2]?.hasAttribute('data-coordinator-bubble-reply')).toBe(true);

    await act(async () => {
      buttons[0]!.click();
    });

    const toggledBtn = container.querySelector<HTMLButtonElement>(
      '[data-coordinator-bubble-toggle-read]'
    );
    expect(toggledBtn?.getAttribute('data-coordinator-bubble-toggle-read')).toBe('read');
    expect(toggledBtn?.getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      toggledBtn!.click();
    });

    expect(toggledBtn?.getAttribute('data-coordinator-bubble-toggle-read')).toBe('unread');
    expect(toggledBtn?.getAttribute('aria-pressed')).toBe('false');
  });

  it('renders the collapsible Bots sidebar group with empty CTA, specialist rows, and edit actions', async () => {
    await initI18n('zh_CN');
    localStorage.removeItem('lody-sidebar-specialist-bots-collapsed');

    let createClicks = 0;
    const selected: string[] = [];
    const edited: string[] = [];

    await act(async () => {
      root!.render(
        React.createElement(SidebarSpecialistBotsSection, {
          items: [],
          selectedSessionId: null,
          onSelectBot: (id) => selected.push(id),
          onCreateBot: () => {
            createClicks += 1;
          },
          onEditBot: (id) => edited.push(id),
        })
      );
    });

    const emptyBtn = container!.querySelector<HTMLButtonElement>(
      '[data-sidebar-specialist-bots-empty]'
    );
    expect(emptyBtn).not.toBeNull();
    await act(async () => {
      emptyBtn!.click();
    });
    expect(createClicks).toBe(1);

    await act(async () => {
      root!.render(
        React.createElement(SidebarSpecialistBotsSection, {
          items: [
            {
              id: 'spec-1',
              name: '发布助手',
              description: '负责版本发布',
              isPublic: true,
              badgeCount: 2,
            },
            {
              id: 'spec-2',
              name: '舆情监控',
              isPublic: false,
              badgeCount: 105,
            },
          ],
          selectedSessionId: 'spec-1',
          onSelectBot: (id) => selected.push(id),
          onCreateBot: () => {
            createClicks += 1;
          },
          onEditBot: (id) => edited.push(id),
        })
      );
    });

    const row1 = container!.querySelector('[data-sidebar-specialist-bot-row="spec-1"]');
    expect(row1).not.toBeNull();
    expect(row1?.textContent).toContain('发布助手');
    expect(
      container!.querySelector('[data-sidebar-specialist-bot-badge="spec-1"]')?.textContent
    ).toBe('2');
    expect(
      container!.querySelector('[data-sidebar-specialist-bot-badge="spec-2"]')?.textContent
    ).toBe('99+');

    const row1MainBtn = row1!.querySelector<HTMLButtonElement>('button');
    const row1EditBtn = row1!.querySelector<HTMLButtonElement>(
      '[data-sidebar-edit-specialist-bot="spec-1"]'
    );
    await act(async () => {
      row1MainBtn!.click();
      row1EditBtn!.click();
    });
    expect(selected).toEqual(['spec-1']);
    expect(edited).toEqual(['spec-1']);

    const toggleBtn = container!.querySelector<HTMLButtonElement>(
      '[data-sidebar-specialist-bots-toggle]'
    );
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('true');
    await act(async () => {
      toggleBtn!.click();
    });
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('false');
    expect(container!.querySelector('[data-sidebar-specialist-bot-row="spec-1"]')).toBeNull();
    expect(
      container!.querySelector('[data-sidebar-specialist-bots-collapsed-badge]')?.textContent
    ).toBe('99+');
    expect(localStorage.getItem('lody-sidebar-specialist-bots-collapsed')).toBe('1');
  });

  it('announces newly arrived off-screen Needs-You tasks via GlobalNeedsYouToastView, suppresses pre-mount/active items, and opens or auto-dismisses', async () => {
    vi.useFakeTimers();
    await initI18n('zh_CN');
    const opened: string[] = [];

    const initialExisting: GlobalNeedsYouItem = {
      key: 'await:old-1:100',
      kind: 'permission',
      targetSessionId: 'old-1',
      botSessionId: 'bot-1',
      botName: '塞尔达',
      botAvatarUrl: null,
      title: '已有旧审批',
      createdAt: 100,
      suppressedOnCurrentView: false,
    };
    const suppressedNew: GlobalNeedsYouItem = {
      key: 'await:current-1:200',
      kind: 'permission',
      targetSessionId: 'current-1',
      botSessionId: 'bot-1',
      botName: '塞尔达',
      botAvatarUrl: null,
      title: '当前页面内审批',
      createdAt: 200,
      suppressedOnCurrentView: true,
    };
    const arrivingOffscreen: GlobalNeedsYouItem = {
      key: 'decision:bot-2:300',
      kind: 'decision',
      targetSessionId: 'bot-2',
      botSessionId: 'bot-2',
      botName: '发布助手',
      botAvatarUrl: null,
      title: '是否立即推送 TestFlight？',
      createdAt: 300,
      suppressedOnCurrentView: false,
    };

    function ToastHarness({ items }: { items: readonly GlobalNeedsYouItem[] }) {
      const { activeItem, extraCount, dismiss, setHovered } = useGlobalNeedsYouToastController({
        workspaceId: 'ws-1',
        items,
      });
      if (!activeItem) return null;
      return React.createElement(GlobalNeedsYouToastView, {
        item: activeItem,
        extraCount,
        onOpen: (item) => {
          opened.push(item.targetSessionId);
          dismiss();
        },
        onDismiss: dismiss,
        onHoverChange: setHovered,
      });
    }

    // 1. Pre-mount existing item stays quiet.
    await act(async () => {
      root!.render(React.createElement(ToastHarness, { items: [initialExisting] }));
    });
    expect(container!.querySelector('[data-global-needs-you-toast]')).toBeNull();

    // 2. A newly arrived item that is suppressed on the active view stays quiet.
    await act(async () => {
      root!.render(React.createElement(ToastHarness, { items: [suppressedNew, initialExisting] }));
    });
    expect(container!.querySelector('[data-global-needs-you-toast]')).toBeNull();

    // 3. A newly arrived off-screen decision pops the top-left toast with Bot name and +1 extra count.
    await act(async () => {
      root!.render(
        React.createElement(ToastHarness, {
          items: [arrivingOffscreen, suppressedNew, initialExisting],
        })
      );
    });
    const toastEl = container!.querySelector('[data-global-needs-you-toast]');
    expect(toastEl).not.toBeNull();
    expect(toastEl?.textContent).toContain('发布助手');
    expect(toastEl?.textContent).toContain('是否立即推送 TestFlight？');
    expect(toastEl?.textContent).toContain('+1');

    // Clicking opens target session and closes toast.
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-global-needs-you-toast-open]')!.click();
    });
    expect(opened).toEqual(['bot-2']);
    expect(container!.querySelector('[data-global-needs-you-toast]')).toBeNull();

    // 4. Another arriving item auto-dismisses after GLOBAL_NEEDS_YOU_TOAST_MS.
    const arrivingSecond: GlobalNeedsYouItem = {
      key: 'failed:solo-2',
      kind: 'failed',
      targetSessionId: 'solo-2',
      botSessionId: null,
      botName: null,
      botAvatarUrl: null,
      title: '同步本地改动失败',
      createdAt: 400,
      suppressedOnCurrentView: false,
    };
    await act(async () => {
      root!.render(
        React.createElement(ToastHarness, {
          items: [arrivingSecond, arrivingOffscreen, initialExisting],
        })
      );
    });
    expect(container!.querySelector('[data-global-needs-you-toast]')?.textContent).toContain(
      '同步本地改动失败'
    );
    await act(async () => {
      vi.advanceTimersByTime(GLOBAL_NEEDS_YOU_TOAST_MS);
    });
    expect(container!.querySelector('[data-global-needs-you-toast]')).toBeNull();
    vi.useRealTimers();
  });

  it('renders separate My Bots and Team Bots sections in the sidebar with owner labels and no settings gear on shared Bots', async () => {
    localStorage.removeItem('lody-sidebar-specialist-bots-collapsed');
    localStorage.removeItem('lody-sidebar-shared-bots-collapsed');
    await initI18n('zh_CN');
    const selected: string[] = [];
    const edited: string[] = [];

    await act(async () => {
      root!.render(
        React.createElement(SidebarSpecialistBotsSection, {
          items: [
            {
              id: 'bot-own-1',
              name: '我的发版助手',
              isPublic: true,
              canManage: true,
              badgeCount: 2,
            },
          ],
          sharedItems: [
            {
              id: 'bot-team-1',
              name: '设计审查助手',
              ownerLabel: 'Alice',
              isPublic: true,
              canManage: false,
              badgeCount: 3,
            },
          ],
          selectedSessionId: 'bot-team-1',
          onSelectBot: (id) => selected.push(id),
          onCreateBot: () => {},
          onEditBot: (id) => edited.push(id),
        })
      );
    });

    // Both sections render with distinct labels ("我的 Bot" & "团队共享 Bot").
    const mySection = container!.querySelector('[data-sidebar-specialist-bots]');
    const teamSection = container!.querySelector('[data-sidebar-shared-bots]');
    expect(mySection?.textContent).toContain('我的 Bot');
    expect(teamSection?.textContent).toContain('团队共享 Bot');
    expect(teamSection?.textContent).toContain('设计审查助手');
    expect(teamSection?.textContent).toContain('Alice');

    // Own Bot keeps its settings button; shared Bot has NO settings button.
    expect(
      container!.querySelector('[data-sidebar-edit-specialist-bot="bot-own-1"]')
    ).not.toBeNull();
    expect(container!.querySelector('[data-sidebar-edit-specialist-bot="bot-team-1"]')).toBeNull();
    expect(
      container!.querySelector('[data-sidebar-shared-bot-badge="bot-team-1"]')?.textContent
    ).toBe('3');

    // Clicking the shared Bot selects it; collapsing Team Bots shows the aggregated unread badge.
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-sidebar-shared-bot-row="bot-team-1"] button')!
        .click();
    });
    expect(selected).toEqual(['bot-team-1']);

    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-sidebar-shared-bots-toggle]')!.click();
    });
    expect(
      container!.querySelector('[data-sidebar-shared-bots-collapsed-badge]')?.textContent
    ).toBe('3');
    expect(localStorage.getItem('lody-sidebar-shared-bots-collapsed')).toBe('1');
  });

  it('renders read-only owner pill on BotSessionTopBar for shared Bots', async () => {
    await act(async () => {
      root!.render(
        React.createElement(BotSessionTopBar, {
          botName: '设计审查助手',
          ownerLabel: '来自 Alice',
          machineName: 'Alice Mac',
        })
      );
    });
    expect(container!.querySelector('[data-bot-topbar-owner]')?.textContent).toBe('来自 Alice');
    expect(container!.querySelector('[data-bot-topbar-settings]')).toBeNull();
  });

  it('renders outgoing colleague Bot collaboration cards with live status, reply preview, cancel, and jump-to-message in BotTaskBoardView', async () => {
    await initI18n('zh_CN');
    const cancelled: string[] = [];
    const jumped: string[] = [];
    const pendingReq: BotCollabRequestDoc = {
      v: 1,
      id: 'req-pending-1',
      toBotId: 'bot:primary:ws:alice' as BotId,
      toOwnerUserId: 'alice',
      toBotName: 'Alice Bot',
      fromUserId: 'leon',
      fromSessionId: 'sess-leon' as SessionId,
      prompt: '确认下今天 iOS 版本的发布时间',
      status: 'pending',
      createdAt: Date.now() - 60_000,
      updatedAt: Date.now() - 60_000,
    };
    const completedReq: BotCollabRequestDoc = {
      v: 1,
      id: 'req-done-2',
      toBotId: 'bot:primary:ws:bob' as BotId,
      toOwnerUserId: 'bob',
      toBotName: 'Bob Bot',
      fromUserId: 'leon',
      fromSessionId: 'sess-leon' as SessionId,
      prompt: '后端 PR 合并了吗？',
      status: 'completed',
      replyText: '已经合入 main 分支，CI 全绿。',
      createdAt: Date.now() - 120_000,
      completedAt: Date.now() - 30_000,
      updatedAt: Date.now() - 30_000,
    };

    const incomingCompletedReq: BotCollabRequestDoc = {
      v: 1,
      id: 'req-in-3',
      toBotId: 'bot:primary:ws:leon' as BotId,
      toOwnerUserId: 'leon',
      toBotName: 'Leon Bot',
      fromUserId: 'alice',
      fromUserName: 'Alice',
      fromSessionId: 'sess-alice' as SessionId,
      prompt: '帮我看一下今天发布节奏',
      status: 'completed',
      replyText: '今天下午 5 点冻结分支。',
      createdAt: Date.now() - 90_000,
      completedAt: Date.now() - 10_000,
      updatedAt: Date.now() - 10_000,
    };

    const incomingPendingReq: BotCollabRequestDoc = {
      v: 1,
      id: 'req-in-pending-4',
      toBotId: 'bot:primary:ws:leon' as BotId,
      toOwnerUserId: 'leon',
      toBotName: 'Leon Bot',
      fromUserId: 'charlie',
      fromUserName: 'Charlie',
      fromSessionId: 'sess-charlie' as SessionId,
      prompt: '能同步下测试环境状态吗？',
      status: 'pending',
      createdAt: Date.now() - 5_000,
      updatedAt: Date.now() - 5_000,
    };

    await act(async () => {
      root!.render(
        React.createElement(BotTaskBoardView, {
          board: { needsYou: [], working: [], review: [], accepted: [] },
          outgoingCollabRequests: [
            {
              request: pendingReq,
              direction: 'outgoing',
              targetOwnerName: 'Alice',
              targetAvatarUrl: null,
              visibleStatus: 'pending',
            },
            {
              request: completedReq,
              direction: 'outgoing',
              targetOwnerName: 'Bob',
              targetAvatarUrl: null,
              visibleStatus: 'completed',
            },
            {
              request: incomingCompletedReq,
              direction: 'incoming',
              targetOwnerName: 'Alice',
              targetAvatarUrl: null,
              visibleStatus: 'completed',
            },
            {
              request: incomingPendingReq,
              direction: 'incoming',
              targetOwnerName: 'Charlie',
              targetAvatarUrl: null,
              visibleStatus: 'pending',
            },
          ],
          onCancelCollabRequest: (req) => {
            cancelled.push(req.id);
          },
          onJumpToCollabRequest: (id, item) => {
            jumped.push(item.direction === 'incoming' ? `receipt:${id}` : id);
          },
          getSessionHref: (id) => `#${id}`,
          onOpenSession: () => undefined,
        })
      );
    });

    const collabSection = container!.querySelector('[data-bot-task-board-collab]');
    expect(collabSection).not.toBeNull();
    expect(collabSection!.textContent).toContain('跨成员协作');
    expect(collabSection!.textContent).toContain('等待对方同意');
    expect(collabSection!.textContent).toContain('确认下今天 iOS 版本的发布时间');
    expect(collabSection!.textContent).toContain('已经合入 main 分支，CI 全绿。');
    expect(collabSection!.textContent).toContain('来自 Alice 的协作请求');
    expect(collabSection!.textContent).toContain('已代表你回复: 今天下午 5 点冻结分支。');

    const pendingCard = container!.querySelector('[data-bot-task-board-collab-id="req-pending-1"]');
    expect(pendingCard?.getAttribute('data-bot-task-board-collab-status')).toBe('pending');
    expect(pendingCard?.getAttribute('data-bot-task-board-collab-direction')).toBe('outgoing');
    const pendingButtons = Array.from(pendingCard!.querySelectorAll<HTMLButtonElement>('button'));
    const cancelBtn = pendingButtons.find((btn) => btn.textContent?.includes('撤回'));
    const jumpBtn = pendingButtons.find((btn) => btn.textContent?.includes('定位原文'));
    expect(cancelBtn).not.toBeNull();
    expect(jumpBtn).not.toBeNull();

    const incomingDoneCard = container!.querySelector('[data-bot-task-board-collab-id="req-in-3"]');
    expect(incomingDoneCard?.getAttribute('data-bot-task-board-collab-direction')).toBe('incoming');
    const incomingDoneJump = Array.from(
      incomingDoneCard!.querySelectorAll<HTMLButtonElement>('button')
    ).find((btn) => btn.textContent?.includes('定位原文'));
    expect(incomingDoneJump).not.toBeNull();

    // Pending incoming requests belong to the top approval banner: no cancel or jump button on the board card.
    const incomingPendingCard = container!.querySelector(
      '[data-bot-task-board-collab-id="req-in-pending-4"]'
    );
    expect(incomingPendingCard!.querySelectorAll('button')).toHaveLength(0);

    await act(async () => {
      cancelBtn!.click();
      jumpBtn!.click();
      incomingDoneJump!.click();
    });
    expect(cancelled).toEqual(['req-pending-1']);
    expect(jumped).toEqual(['req-pending-1', 'receipt:req-in-3']);
  });

  it('renders incoming BotCollabRequestCard audit receipts from meta snapshots after Flock pruning', async () => {
    await initI18n('zh_CN');
    const store = createStore();
    await act(async () => {
      root!.render(
        React.createElement(
          Provider,
          { store },
          React.createElement(BotCollabRequestCard, {
            meta: {
              direction: 'incoming',
              requestId: 'req-pruned-1',
              toBotId: 'bot:primary:ws:alice' as BotId,
              toBotName: 'Alice Bot',
              toOwnerUserId: 'alice',
              toOwnerName: 'Alice',
              fromUserId: 'bob',
              fromUserName: 'Bob',
              prompt: '确认一下明天的发布窗口',
              status: 'completed',
              replyText: '明天上午 10 点开始灰度发布。',
              createdAt: 1_700_000_000_000,
            },
          })
        )
      );
    });

    const card = container!.querySelector('[data-testid="bot-collab-request-card"]');
    expect(card).not.toBeNull();
    expect(card?.getAttribute('data-request-direction')).toBe('incoming');
    expect(card?.getAttribute('data-request-status')).toBe('completed');
    expect(card?.textContent).toContain('来自 Bob 的协作请求');
    expect(card?.textContent).toContain('确认一下明天的发布窗口');
    expect(card?.textContent).toContain('已代表你回复');
    expect(card?.textContent).toContain('明天上午 10 点开始灰度发布。');
  });
});
