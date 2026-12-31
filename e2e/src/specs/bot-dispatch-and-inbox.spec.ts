import { expect, test } from '../harness/fixtures.js';
import type { AcpPromptAction } from '../harness/scripted-acp-server.js';
import {
  botNavigationRow,
  enableBotMode,
  globalInboxAlertTrigger,
  openBotRoute,
  openGlobalInboxDecisionDetail,
} from '../support/pages/bot-page.js';

const THOUGHT_SECRET = 'INTERNAL_THOUGHT_SECRET_002';
const FIRST_BUBBLE_TEXT = 'Release checklist is ready for your call.';
const FIRST_CARD_TITLE = 'Approve canary rollout?';
const SECOND_BUBBLE_TEXT = 'Canary rollout confirmed.';
const SECOND_CARD_TITLE = 'Draft release notes now?';
const THREAD_REPLY_TEXT = 'Thread reply acknowledged.';
const CHILD_TASK_TITLE = 'Child audit task';
const WORK_ITEM_ID = 'wi-bot-002';
const WORK_ITEM_TITLE = 'Release verification';

test(
  'dispatch Bot reply bubbles, decision cards, child sessions, and resolve or dismiss items in the Global Inbox Island',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-BOT-002'],
  },
  async ({ desktop, startAcp }) => {
    let agentRef: { id: string; machineId: string } | null = null;
    let handledDispatch = false;
    let handledDecision = false;
    let handledThreadReply = false;
    let childSessionId: string | null = null;

    const acp = await startAcp({
      capabilities: { systemPrompt: true, httpMcp: true, connectMcp: true },
      onPrompt: (ctx): AcpPromptAction => {
        if (ctx.currentRequest.includes('[BOT-CHILD-1]')) {
          return { type: 'reply', text: 'Synthetic child audit finished.' };
        }
        if (ctx.currentRequest.includes('[BOT-DISPATCH-1]') && !handledDispatch) {
          handledDispatch = true;
          if (!agentRef) throw new Error('Seeded agent reference not initialized');
          return {
            type: 'call-mcp',
            thought: THOUGHT_SECRET,
            emitToolCall: true,
            calls: [
              {
                name: 'lody_bot_set_status',
                arguments: { status: 'Checking release plan' },
              },
              {
                name: 'lody_session_create',
                arguments: {
                  operationId: 'op-bot-002-child-1',
                  title: CHILD_TASK_TITLE,
                  prompt: '[BOT-CHILD-1] Run synthetic audit.',
                  machineId: agentRef.machineId,
                  agentConfigId: agentRef.id,
                  workContext: { kind: 'chat' },
                  mcpServerIds: [],
                },
              },
              {
                name: 'lody_bot_work_item',
                arguments: {
                  workItemId: WORK_ITEM_ID,
                  title: WORK_ITEM_TITLE,
                  stage: 'review',
                  summary: 'Ready for review.',
                },
              },
              {
                name: 'lody_bot_send_message',
                arguments: {
                  markdown: FIRST_BUBBLE_TEXT,
                  card: {
                    kind: 'decision',
                    title: FIRST_CARD_TITLE,
                    summary: 'Two rollout options available.',
                    actions: [
                      {
                        id: 'opt-canary',
                        label: 'Start canary',
                        description: 'Roll out to 5% first.',
                        tone: 'primary',
                        intent: {
                          kind: 'bot_prompt',
                          prompt: '[BOT-DECISION-CHOSEN] Proceed with canary.',
                          mode: 'send',
                        },
                      },
                      {
                        id: 'opt-hold',
                        label: 'Hold release',
                        description: 'Wait for manual sign-off.',
                        tone: 'default',
                        intent: {
                          kind: 'bot_prompt',
                          prompt: '[BOT-DECISION-HOLD] Hold release.',
                          mode: 'send',
                        },
                      },
                    ],
                  },
                },
              },
            ],
          };
        }
        if (ctx.currentRequest.includes('[BOT-DECISION-CHOSEN]') && !handledDecision) {
          handledDecision = true;
          return {
            type: 'call-mcp',
            emitToolCall: true,
            calls: [
              {
                name: 'lody_bot_send_message',
                arguments: {
                  markdown: SECOND_BUBBLE_TEXT,
                  card: {
                    kind: 'decision',
                    title: SECOND_CARD_TITLE,
                    summary: 'Optional follow-up after canary approval.',
                    actions: [
                      {
                        id: 'opt-notes',
                        label: 'Draft notes',
                        description: 'Summarize merged commits.',
                        tone: 'primary',
                        intent: {
                          kind: 'bot_prompt',
                          prompt: '[BOT-NOTES] Draft release notes.',
                          mode: 'send',
                        },
                      },
                    ],
                  },
                },
              },
            ],
          };
        }
        if (ctx.currentRequest.includes('[BOT-THREAD-REPLY-1]') && !handledThreadReply) {
          handledThreadReply = true;
          return {
            type: 'call-mcp',
            emitToolCall: true,
            calls: [
              {
                name: 'lody_bot_send_message',
                arguments: {
                  markdown: `${THREAD_REPLY_TEXT} [${CHILD_TASK_TITLE}](lody://session/${childSessionId})`,
                },
              },
            ],
          };
        }
        return { type: 'reply', text: 'Ack.' };
      },
    });

    const seededAgent = await desktop.seedAgent({
      name: 'Bot MCP Scripted Agent',
      server: acp,
      select: false,
    });
    agentRef = { id: seededAgent.id, machineId: seededAgent.machineId };
    await desktop.waitForAgentConfig(seededAgent.id);
    await enableBotMode(desktop);

    const bot = await desktop.seedBot({
      kind: 'primary',
      name: 'Atlas Bot',
      agentConfigId: seededAgent.id,
    });
    await openBotRoute(desktop, bot.id);
    await expect(desktop.page.getByTestId('bot-session-top-bar')).toContainText('Atlas Bot', {
      timeout: 15_000,
    });

    const sidebarRow = botNavigationRow(desktop.page, bot.id);
    const preview = sidebarRow.locator('[data-bot-message-preview]');
    await expect(preview).toHaveText('No messages yet');
    await expect(sidebarRow.locator('time')).toHaveCount(0);

    await desktop.sendPrompt('[BOT-DISPATCH-1] Prepare the canary release checklist.');

    const dispatchStart = await acp.waitForEvent(
      (event) =>
        event.event === 'prompt-start' &&
        event.purpose === 'turn' &&
        Boolean(event.currentRequest?.includes('[BOT-DISPATCH-1]')),
      30_000,
      'Bot dispatch prompt-start'
    );
    const botAcpSessionId = dispatchStart.sessionId;
    expect(botAcpSessionId).toBeTruthy();

    const sessionNew = acp.events.find(
      (event) => event.event === 'session-new' && event.sessionId === botAcpSessionId
    );
    expect(sessionNew?.systemPrompt).toBeDefined();

    const mcpConnected = acp.events.find(
      (event) => event.event === 'mcp-connected' && event.sessionId === botAcpSessionId
    );
    const lodyTools = mcpConnected?.mcpTools?.lody ?? [];
    expect(lodyTools).toEqual(
      expect.arrayContaining([
        'lody_bot_send_message',
        'lody_bot_set_status',
        'lody_bot_work_item',
        'lody_bot_request',
        'lody_session_create',
      ])
    );

    for (const toolName of [
      'lody_bot_set_status',
      'lody_session_create',
      'lody_bot_work_item',
      'lody_bot_send_message',
    ]) {
      const callEvent = await acp.waitForEvent(
        (event) =>
          event.event === 'mcp-call' &&
          event.sessionId === botAcpSessionId &&
          event.name === toolName,
        30_000,
        `MCP call ${toolName}`
      );
      expect((callEvent.result as { isError?: boolean } | undefined)?.isError).not.toBe(true);
    }

    const firstBubble = desktop.page
      .locator('[data-coordinator-reply-bubble]')
      .filter({ hasText: FIRST_BUBBLE_TEXT })
      .first();
    await expect(firstBubble).toBeVisible({ timeout: 20_000 });
    await expect(preview).toHaveText(FIRST_BUBBLE_TEXT);
    await expect(sidebarRow.locator('time')).toBeVisible();
    const firstCard = desktop.page
      .locator('[data-coordinator-proactive-card]')
      .filter({ hasText: 'Start canary' })
      .first();
    await expect(firstCard).toBeVisible({ timeout: 15_000 });
    const holdButton = firstCard.getByRole('button', { name: 'Hold release', exact: true });
    await expect(holdButton).toBeVisible();
    await expect(firstCard).toContainText('Roll out to 5% first.');
    const cardBoxBeforeHover = await firstCard.boundingBox();
    expect(cardBoxBeforeHover).not.toBeNull();
    await holdButton.hover();
    await expect(desktop.page.getByText('Wait for manual sign-off.', { exact: true })).toBeVisible({
      timeout: 5_000,
    });
    await expect(firstCard).toContainText('Roll out to 5% first.');
    const cardBoxOnHover = await firstCard.boundingBox();
    expect(cardBoxOnHover?.height).toBe(cardBoxBeforeHover?.height);
    expect(cardBoxOnHover?.y).toBe(cardBoxBeforeHover?.y);
    await expect(desktop.page.getByText(THOUGHT_SECRET)).toHaveCount(0);
    await expect(desktop.page.getByText('lody_bot_send_message')).toHaveCount(0);
    await expect(
      desktop.page.getByRole('button', { name: 'Scroll to latest message', exact: true })
    ).toHaveCount(0);

    const firstDetail = await openGlobalInboxDecisionDetail(desktop.page, FIRST_BUBBLE_TEXT);
    await firstDetail.locator('[data-coordinator-action-id="opt-canary"]').click();
    await acp.waitForEvent(
      (event) =>
        event.event === 'prompt-start' &&
        event.purpose === 'turn' &&
        Boolean(event.currentRequest?.includes('[BOT-DECISION-CHOSEN]')),
      30_000,
      'resolved decision prompt-start'
    );
    await expect(
      desktop.page
        .locator('[data-coordinator-reply-bubble]')
        .filter({ hasText: SECOND_BUBBLE_TEXT })
        .first()
    ).toBeVisible({ timeout: 20_000 });
    await expect(
      desktop.page.getByRole('button', { name: 'Scroll to latest message', exact: true })
    ).toHaveCount(0);

    await expect(preview).toHaveText(SECOND_BUBBLE_TEXT);
    const secondDetail = await openGlobalInboxDecisionDetail(desktop.page, SECOND_BUBBLE_TEXT);
    await secondDetail.locator('[data-coordinator-card-dismiss]').click();
    await expect(desktop.page.locator('[data-global-inbox-panel="detail"]')).toBeHidden({
      timeout: 10_000,
    });
    await expect(globalInboxAlertTrigger(desktop.page)).toHaveCount(0, { timeout: 10_000 });
    const inboxList = desktop.page.locator('[data-global-inbox-panel="list"]');
    if (await inboxList.isVisible().catch(() => false)) {
      await expect(inboxList.locator('[data-inbox-empty]')).toBeVisible({ timeout: 5_000 });
      await inboxList.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(inboxList).toBeHidden({ timeout: 10_000 });
    }

    const conversation = desktop.page.locator('[data-conversation-scroll-engine]').first();
    await conversation.hover();
    await desktop.page.mouse.wheel(0, -1000);
    const firstBubbleText = firstBubble.getByText(FIRST_BUBBLE_TEXT);
    await expect(firstBubbleText).toBeInViewport({ ratio: 1, timeout: 10_000 });
    const userMessage = conversation
      .locator('[data-bot-user-message]')
      .filter({ hasText: 'Prepare the canary release checklist.' });
    const userCopy = userMessage.getByRole('button', { name: 'Copy message', exact: true });
    await userMessage.locator('[data-user-message-bubble]').hover();
    await expect(userCopy).toHaveCSS('opacity', '1');
    await userCopy.hover();
    await expect(userCopy).toHaveCSS('opacity', '1');
    await firstBubbleText.hover();
    await expect(userCopy).toHaveCSS('opacity', '0');
    const firstReplyButton = firstBubble.locator('[data-coordinator-bubble-reply]');
    await expect(firstReplyButton).toBeInViewport({ ratio: 1, timeout: 5_000 });
    await firstReplyButton.click();
    const replyBanner = desktop.page.locator('[data-coordinator-reply-banner]');
    await expect(replyBanner).toBeVisible({ timeout: 10_000 });
    await replyBanner.locator('button').first().click();

    childSessionId = await desktop.page
      .locator('[data-bot-task-board-session-id]')
      .filter({ hasText: CHILD_TASK_TITLE })
      .first()
      .getAttribute('data-bot-task-board-session-id');
    expect(childSessionId).toBeTruthy();

    const threadComposer = desktop.page.locator('[data-coordinator-thread-composer]');
    await expect(threadComposer).toBeVisible({ timeout: 10_000 });
    await threadComposer
      .getByTestId('composer-input')
      .fill('[BOT-THREAD-REPLY-1] Please double-check the rollback script.');
    const threadSend = threadComposer.getByRole('button', { name: 'Send', exact: true });
    await expect(threadSend).toBeEnabled({ timeout: 10_000 });
    await threadSend.click();
    await acp.waitForEvent(
      (event) =>
        event.event === 'prompt-start' &&
        event.purpose === 'turn' &&
        Boolean(event.currentRequest?.includes('[BOT-THREAD-REPLY-1]')),
      30_000,
      'thread reply prompt-start'
    );
    await expect(desktop.page.getByText(THREAD_REPLY_TEXT).first()).toBeVisible({
      timeout: 20_000,
    });

    // A conversation linked from the thread opens beside the Bot.
    const childTab = desktop.page.getByRole('tab', { name: CHILD_TASK_TITLE, exact: true });
    await desktop.page
      .locator('[data-conversation-scroll-engine]')
      .last()
      .locator(`[data-session-link="${childSessionId}"]`)
      .click();
    await expect(childTab).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 });

    await desktop.page.getByRole('tab', { name: 'Tasks', exact: true }).click();
    const reviewBucket = desktop.page.locator('[data-bot-task-board-bucket="review"]');
    const workItemCard = reviewBucket.locator(`[data-project-task-card="${WORK_ITEM_ID}"]`);
    await expect(workItemCard).toBeVisible({ timeout: 15_000 });
    await expect(workItemCard).toContainText(WORK_ITEM_TITLE);
    await workItemCard.getByRole('button', { name: 'Review', exact: true }).click();
    const workItemDetails = desktop.page.getByRole('dialog', { name: WORK_ITEM_TITLE });
    await workItemDetails.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(workItemCard).toHaveCount(0, { timeout: 10_000 });

    const childCard = reviewBucket
      .locator('[data-project-task-card]')
      .filter({ hasText: CHILD_TASK_TITLE })
      .first();
    await expect(childCard).toBeVisible({ timeout: 30_000 });

    // The child opens beside the Bot and is still there after visiting another page.
    await childCard.getByText(CHILD_TASK_TITLE).first().click();
    await expect(childTab).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 });
    await desktop.navigate('/$workspaceName/chat', { workspaceName: 'local' });
    await expect(childTab).toHaveCount(0);
    await openBotRoute(desktop, bot.id);
    await expect(childTab).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 });
    await desktop.page.getByRole('tab', { name: 'Tasks', exact: true }).click();
    await childCard.getByText(CHILD_TASK_TITLE).first().click();
    await expect(childTab).toHaveCount(1);
    await expect(childTab).toHaveAttribute('aria-selected', 'true');
    await desktop.page.getByRole('tab', { name: 'Tasks', exact: true }).click();
    await childCard.getByRole('button', { name: 'Review', exact: true }).click();
    const childDetails = desktop.page.getByRole('dialog', { name: CHILD_TASK_TITLE });
    await expect(childDetails.locator('[data-bot-task-board-linked-conversations]')).toBeVisible();
    await childDetails.getByRole('button', { name: 'Accept & archive chats', exact: true }).click();
    await expect(childCard).toHaveCount(0, { timeout: 15_000 });

    await desktop.deleteAgentConfig(seededAgent.id);
  }
);
