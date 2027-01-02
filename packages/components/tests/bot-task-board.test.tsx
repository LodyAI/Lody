/** @vitest-environment jsdom */
import type { MachineId, SessionId, SessionMeta, SessionStatus } from '@lody/shared';
import { Provider } from 'jotai';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BotTaskBoardView } from '../src/components/bot/bot-task-board';
import {
  buildBotTaskBoard,
  type BotTaskConversationContext,
} from '../src/components/bot/bot-task-board-model';
import { buildChildSessionsByParent } from '../src/components/sessions/session-list-rows';

import { createTestI18n, withTestI18n } from './test-i18n';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const machineId = 'machine-1' as MachineId;
const coordinatorId = 'bot-coord-1' as SessionId;

const makeSession = (id: string, overrides: Partial<SessionMeta> = {}): SessionMeta =>
  ({
    id: id as SessionId,
    machineId,
    userId: 'user-1',
    createdAt: '2026-12-23T10:00:00.000Z',
    cliType: 'builtin',
    agentType: 'claude',
    openedBySessionId: coordinatorId,
    ...overrides,
  }) as SessionMeta;

describe('BotTaskBoardView', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    const activeRoot = root;
    root = null;
    try {
      if (activeRoot) {
        await act(async () => {
          activeRoot.unmount();
        });
      }
    } finally {
      container?.remove();
      container = null;
      vi.restoreAllMocks();
    }
  });

  async function openDetails(card: Element) {
    const trigger = card.querySelector<HTMLButtonElement>('[data-bot-task-board-details]')!;
    await act(async () => trigger.click());
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    return document.getElementById(trigger.getAttribute('aria-controls')!)!;
  }

  const titleOf = (card: Element, title: string) =>
    [...card.querySelectorAll('button')].find((button) => button.textContent === title)!;

  it('keeps details off the board and opens linked conversations from them for multi-session, single-session, and accepted tasks', async () => {
    const coordinator = makeSession(coordinatorId, {
      openedBySessionId: undefined,
      bot: { version: 1 },
    });
    const backend = makeSession('sess-backend', {
      workItemId: 'wi-36',
      workItemRole: 'backend-web',
      title: '核查老用户邀请码归属',
      project: { kind: 'github', repoFullName: 'loro-dev/lody' },
      branchName: 'referral-invite-preview',
      diffStats: { allChange: { add: 2366, del: 91 } },
      lastMessageAt: Date.now() - 3_600_000,
    });
    const checkout = makeSession('sess-checkout', {
      workItemId: 'wi-36',
      workItemRole: 'checkout',
      title: '付款确认前展示实际邀请人',
      project: { kind: 'github', repoFullName: 'loro-dev/lody' },
      branchName: 'checkout-preview',
      diffStats: { allChange: { add: 182, del: 14 } },
      lastMessageAt: Date.now() - 1_800_000,
    });
    const solo = makeSession('sess-solo', {
      title: '排查飞书图片上传失败',
      branchName: 'fix/feishu-image',
      lastMessageAt: Date.now() - 600_000,
    });
    const accepted = makeSession('sess-accepted', {
      title: '修复深色模式灵动岛颜色',
      botTaskAcceptedAt: Date.now(),
      isArchived: true,
      lastMessageAt: Date.now() - 7_200_000,
    });

    const sessions = [coordinator, backend, checkout, solo, accepted];
    const board = buildBotTaskBoard({
      sessions,
      childSessionsByParent: buildChildSessionsByParent(sessions),
      coordinatorSessionId: coordinatorId,
      sessionScope: { kind: 'owner_only', ownerUserId: 'user-1' },
      liveSessionStatuses: new Map(),
      sendStates: {},
      workItems: {
        'wi-36': {
          id: 'wi-36',
          title: '老用户邀请码结算展示与后端核查',
          stage: 'review',
          progressNote: '前后端改造已完成，等待最终验收。',
          createdAt: 1000,
          updatedAt: Date.now() - 1_800_000,
        },
        'wi-trigger': {
          id: 'wi-trigger',
          title: 'GitHub Issue #42 告警分诊',
          stage: 'blocked',
          pendingAction: '确认是否直接开启修复任务？',
          contextSessionId: 'sess-trigger-ctx' as SessionId,
          createdAt: 1100,
          updatedAt: Date.now() - 300_000,
        },
      },
    });

    const taskContextByKey = new Map<string, BotTaskConversationContext>([
      ['wi-36', { latestText: '已总结两项改动', turnId: 'turn-bot-36' }],
      [
        'sess-backend',
        { latestText: '已修复 referral_codes 老用户回溯查询。', turnId: 'turn-dispatch-36' },
      ],
      [
        'sess-solo',
        { latestText: '已定位到 im:resource 权限缺失并补齐上传链路。', turnId: 'turn-solo' },
      ],
    ]);

    const openedSessions: string[] = [];
    const archived: string[] = [];
    const jumpedTurns: string[] = [];

    await act(async () => {
      root!.render(
        withTestI18n(
          <BotTaskBoardView
            board={board}
            taskContextByKey={taskContextByKey}
            getSessionHref={(id) => `/ws/sessions/${id}`}
            onOpenSession={(id) => openedSessions.push(id)}
            onJumpToMessage={(turnId) => jumpedTurns.push(turnId)}
            onAcceptTasks={(ids) => archived.push(...ids)}
          />,
          createTestI18n()
        )
      );
    });

    const multiCard = container!.querySelector('[data-project-task-card="wi-36"]')!;
    expect(multiCard).not.toBeNull();
    expect(multiCard.textContent).toContain('老用户邀请码结算展示与后端核查');
    expect(multiCard.textContent).toContain('前后端改造已完成，等待最终验收。');
    // Linked conversations stay folded until asked for.
    expect(multiCard.querySelector('[data-bot-task-board-linked-conversations]')).toBeNull();
    const multiDetails = await openDetails(multiCard);
    expect(multiDetails.textContent).toContain('前后端改造已完成，等待最终验收。');
    expect(archived).toEqual([]);
    // Member rows carry each conversation's own role, title, branch, and diff.
    expect(multiDetails.textContent).toContain('backend-web');
    expect(multiDetails.textContent).toContain('核查老用户邀请码归属');
    expect(multiDetails.textContent).toContain('referral-invite-preview');
    expect(multiDetails.textContent).toContain('checkout');
    expect(multiDetails.textContent).toContain('付款确认前展示实际邀请人');
    expect(multiDetails.textContent).toContain('checkout-preview');
    expect(multiDetails.textContent).toContain('+2366');

    // Clicking each member conversation row opens that specific session.
    const checkoutRow = multiDetails.querySelector<HTMLAnchorElement>(
      '[data-bot-task-board-member-id="sess-checkout"]'
    )!;
    expect(checkoutRow).not.toBeNull();
    await act(async () => {
      checkoutRow.click();
    });
    expect(openedSessions).toEqual(['sess-checkout']);
    expect(
      multiCard.querySelector('[data-bot-task-board-details]')?.getAttribute('aria-expanded')
    ).toBe('false');

    // Clicking jump-to-message scrolls back to the Bot conversation message.
    const jumpBtn = multiCard.querySelector<HTMLButtonElement>(
      '[data-bot-task-board-jump-turn="turn-bot-36"]'
    )!;
    expect(jumpBtn).not.toBeNull();
    await act(async () => {
      jumpBtn.click();
    });
    expect(jumpedTurns).toEqual(['turn-bot-36']);

    // Single-session task shows its fallback latest update from Bot context.
    const soloCard = container!.querySelector('[data-project-task-card="sess-solo"]')!;
    expect(soloCard).not.toBeNull();
    expect(soloCard.textContent).toContain('排查飞书图片上传失败');
    expect(soloCard.textContent).toContain('已定位到 im:resource 权限缺失并补齐上传链路。');
    // Opening the row already shows its one conversation, so nothing else offers it.
    expect(soloCard.querySelector('[data-bot-task-board-details]')).toBeNull();
    await act(async () => titleOf(soloCard, '排查飞书图片上传失败').click());
    expect(openedSessions).toEqual(['sess-checkout', 'sess-solo']);

    // Standalone trigger WorkItem exposes its execution context session row.
    const triggerCard = container!.querySelector('[data-project-task-card="wi-trigger"]')!;
    const triggerDetails = await openDetails(triggerCard);
    const contextRow = triggerDetails.querySelector<HTMLAnchorElement>(
      '[data-bot-task-board-context-session-id="sess-trigger-ctx"]'
    )!;
    expect(contextRow).not.toBeNull();
    await act(async () => {
      contextRow.click();
    });
    expect(openedSessions).toEqual(['sess-checkout', 'sess-solo', 'sess-trigger-ctx']);

    // Expanding Accepted still provides direct access back to the archived linked conversation.
    const acceptedToggle = container!.querySelector<HTMLButtonElement>(
      '[data-bot-task-board-bucket-toggle="accepted"]'
    )!;
    await act(async () => {
      acceptedToggle.click();
    });
    const acceptedCard = container!.querySelector('[data-project-task-card="sess-accepted"]')!;
    expect(acceptedCard.querySelector('[data-bot-task-board-accept]')).toBeNull();
    await act(async () => titleOf(acceptedCard, '修复深色模式灵动岛颜色').click());
    expect(openedSessions).toEqual([
      'sess-checkout',
      'sess-solo',
      'sess-trigger-ctx',
      'sess-accepted',
    ]);
    expect(archived).toEqual([]);
    // Accepting is one click on the row and opens nothing.
    const opened = openedSessions.length;
    await act(async () =>
      multiCard.querySelector<HTMLButtonElement>('[data-bot-task-board-accept]')!.click()
    );
    expect(archived.sort()).toEqual(['sess-backend', 'sess-checkout']);
    expect(openedSessions).toHaveLength(opened);
  });

  it('keeps running tasks quiet in their section and offers every proposed-task action', async () => {
    const sessions = [
      makeSession(coordinatorId, { openedBySessionId: undefined, bot: { version: 1 } }),
      makeSession('sess-plain', { title: '核对日活口径', lastMessageAt: Date.now() }),
    ];
    const board = buildBotTaskBoard({
      sessions,
      childSessionsByParent: buildChildSessionsByParent(sessions),
      coordinatorSessionId: coordinatorId,
      sessionScope: { kind: 'owner_only', ownerUserId: 'user-1' },
      liveSessionStatuses: new Map([['sess-plain', { type: 'running' } as SessionStatus]]),
      sendStates: {},
      workItems: {
        'wi-new': {
          id: 'wi-new',
          title: '补充导出选项',
          stage: 'proposed',
          summary: '支持导出 CSV 和 PDF。',
          pendingAction: '先在预发布环境验证。',
          createdAt: 1000,
          updatedAt: 1000,
        },
      },
    });
    const calls: string[] = [];
    await act(async () => {
      root!.render(
        withTestI18n(
          <BotTaskBoardView
            board={board}
            getSessionHref={(id) => `/ws/sessions/${id}`}
            onOpenSession={vi.fn()}
            onIgnoreTask={(row) => calls.push(`ignore:${row.workItemId}`)}
            onSendCoordinatorPrompt={(prompt) => calls.push(`send:${prompt}`)}
            onPrefillCoordinatorPrompt={(prompt) => calls.push(`prefill:${prompt}`)}
          />,
          createTestI18n()
        )
      );
    });

    const working = container!.querySelector('[data-bot-task-board-bucket="working"]')!;
    expect(working.textContent).toContain('核对日活口径');
    expect(working.querySelector('[data-bot-task-board-status]')).toBeNull();
    expect(working.querySelector('[data-session-working-indicator]')).toBeNull();
    expect(working.querySelector('[data-bot-task-board-accept]')).toBeNull();

    const proposed = container!.querySelector('[data-project-task-card="wi-new"]')!;
    const preview = await openDetails(proposed);
    expect(preview.textContent).toContain('支持导出 CSV 和 PDF。');
    expect(preview.textContent).toContain('先在预发布环境验证。');
    expect(calls).toEqual([]);
    const start = [...proposed.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Confirm & start')
    )!;
    await act(async () => start.click());

    const pickFromMenu = async (label: string) => {
      const trigger = proposed.querySelector<HTMLButtonElement>('[data-bot-task-board-more]')!;
      await act(async () => trigger.click());
      const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
        el.textContent?.includes(label)
      )!;
      await act(async () => item.click());
    };
    await pickFromMenu('Adjust');
    await pickFromMenu('Ignore');
    expect(calls).toEqual([
      'send:Confirm and start 补充导出选项 [workItemId=wi-new].',
      'prefill:About 补充导出选项 [workItemId=wi-new]: ',
      'ignore:wi-new',
    ]);
  });

  it('folds a Worker over its sub-tasks, rolls their status up, and accepts only the row asked for', async () => {
    const childId = 'tree-child' as SessionId;
    const openedByWorker = { openedBySessionId: 'tree-worker' as SessionId };
    const sessions = [
      makeSession(coordinatorId, { openedBySessionId: undefined, bot: { version: 1 } }),
      makeSession('tree-worker', { title: 'Worker', lastMessageAt: 10, lastReadAt: 10 }),
      makeSession(childId, { ...openedByWorker, title: 'Child', lastMessageAt: 9, lastReadAt: 9 }),
      makeSession('tree-grandchild', {
        openedBySessionId: childId,
        title: 'Grandchild',
        lastMessageAt: 8,
        lastReadAt: 8,
      }),
      makeSession('calm-worker', { title: 'Calm', lastMessageAt: 7, lastReadAt: 7 }),
      makeSession('calm-child', {
        openedBySessionId: 'calm-worker' as SessionId,
        title: 'Calm child',
        lastMessageAt: 6,
        lastReadAt: 6,
      }),
    ];
    const board = buildBotTaskBoard({
      sessions,
      childSessionsByParent: buildChildSessionsByParent(sessions),
      coordinatorSessionId: coordinatorId,
      hostedSessionIds: new Set(sessions.map((item) => item.id)),
      sessionScope: { kind: 'owner_only', ownerUserId: 'user-1' },
      liveSessionStatuses: new Map([['tree-grandchild', { type: 'running' } as SessionStatus]]),
      sendStates: {},
    });
    const onOpenSession = vi.fn();
    const onAcceptTasks = vi.fn();
    await act(async () => {
      root!.render(
        withTestI18n(
          <Provider>
            <BotTaskBoardView
              board={board}
              getSessionHref={(id) => `/ws/sessions/${id}`}
              onOpenSession={onOpenSession}
              onAcceptTasks={onAcceptTasks}
            />
          </Provider>,
          createTestI18n()
        )
      );
    });
    const section = (bucket: string) =>
      container!.querySelector<HTMLElement>(`[data-bot-task-board-bucket="${bucket}"]`)!;
    const card = (id: string) =>
      container!.querySelector<HTMLElement>(`[data-project-task-card="${id}"]`);
    const buttonNamed = (scope: HTMLElement, name: string) =>
      [...scope.querySelectorAll('button')].find((item) => item.textContent?.trim() === name)!;
    const mark = (id: string) => card(id)!.querySelector('[data-session-row-indicator]');
    const shape = (bucket: string) =>
      [...section(bucket).querySelectorAll('[data-project-task-card]')].map((item) => [
        item.getAttribute('data-project-task-card'),
        item.getAttribute('data-bot-task-tree-depth'),
      ]);

    expect(shape('working')).toEqual([
      ['tree-worker', '0'],
      ['tree-child', '1'],
      ['tree-grandchild', '2'],
    ]);
    expect(shape('review')).toEqual([
      ['calm-worker', '0'],
      ['calm-child', '1'],
    ]);
    const heading = (bucket: string) => section(bucket).querySelector('h3')!.textContent;
    expect(heading('working')).toBe('In progress1');
    expect(heading('review')).toBe('To review2');
    const panel = section('working').querySelector('[data-bot-task-subtasks]')!;
    expect(panel.contains(card('tree-worker'))).toBe(false);
    expect(panel.contains(card('tree-child')) && panel.contains(card('tree-grandchild'))).toBe(
      true
    );
    expect(mark('tree-worker')).toBeNull();
    expect(mark('tree-grandchild')).not.toBeNull();

    await act(async () => buttonNamed(card('tree-child')!, 'Child').click());
    expect(onOpenSession).toHaveBeenLastCalledWith('tree-child');

    const toggle = card('tree-worker')!.querySelector<HTMLButtonElement>(
      '[data-bot-task-tree-toggle]'
    )!;
    await act(async () => toggle.click());
    expect(shape('working')).toEqual([['tree-worker', '0']]);
    expect(mark('tree-worker')).not.toBeNull();

    // The Worker is finished while its sub-task runs: accepting it takes nothing else along.
    const acceptFrom = (id: string) =>
      act(async () =>
        card(id)!.querySelector<HTMLButtonElement>('[data-bot-task-board-accept]')!.click()
      );
    await acceptFrom('tree-worker');
    expect(onAcceptTasks).toHaveBeenLastCalledWith(['tree-worker']);
    await acceptFrom('calm-worker');
    expect(onAcceptTasks).toHaveBeenLastCalledWith(['calm-worker']);

    // Accept all covers the tasks To review counts, folded ones too, and no other section's.
    await act(async () =>
      card('calm-worker')!.querySelector<HTMLButtonElement>('[data-bot-task-tree-toggle]')!.click()
    );
    expect(section('working').querySelector('[data-bot-task-board-accept-all]')).toBeNull();
    await act(async () =>
      section('review')
        .querySelector<HTMLButtonElement>('[data-bot-task-board-accept-all]')!
        .click()
    );
    expect(onAcceptTasks).toHaveBeenLastCalledWith(['calm-worker', 'calm-child']);
  });

  it('accepts conversations and standalone tasks together with Accept all', async () => {
    const sessions = [
      makeSession(coordinatorId, { openedBySessionId: undefined, bot: { version: 1 } }),
      makeSession('sess-done', { title: 'Done', lastMessageAt: 10, lastReadAt: 10 }),
    ];
    const board = buildBotTaskBoard({
      sessions,
      childSessionsByParent: buildChildSessionsByParent(sessions),
      coordinatorSessionId: coordinatorId,
      sessionScope: { kind: 'owner_only', ownerUserId: 'user-1' },
      liveSessionStatuses: new Map(),
      sendStates: {},
      workItems: {
        'wi-alone': {
          id: 'wi-alone',
          title: 'Standalone',
          stage: 'review',
          createdAt: 1000,
          updatedAt: 1000,
        },
      },
    });
    const accepted: string[] = [];
    await act(async () => {
      root!.render(
        withTestI18n(
          <BotTaskBoardView
            board={board}
            getSessionHref={(id) => `/ws/sessions/${id}`}
            onOpenSession={vi.fn()}
            onAcceptTasks={(ids) => accepted.push(...ids)}
            onCompleteStandalone={(id) => accepted.push(id)}
          />,
          createTestI18n()
        )
      );
    });
    await act(async () =>
      container!.querySelector<HTMLButtonElement>('[data-bot-task-board-accept-all]')!.click()
    );
    expect(accepted.sort()).toEqual(['sess-done', 'wi-alone']);
  });
});
