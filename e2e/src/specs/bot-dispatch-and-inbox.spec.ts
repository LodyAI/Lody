import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '../harness/fixtures.js';
import { BotLlmSimulator } from '../harness/bot-llm-simulator.js';
import {
  botInboxReplyTarget,
  botNavigationRow,
  botNeedsYouDeck,
  botNeedsYouPill,
  botQuestionEyebrow,
  enableBotMode,
  expectBotHeaderName,
  openBotRoute,
  openNeedsYouDeck,
} from '../support/pages/bot-page.js';

const THOUGHT_SECRET = 'INTERNAL_THOUGHT_SECRET_002';
const PROGRESS_BUBBLE_TEXT = 'Inspecting release checklist...';
const FINAL_BUBBLE_TEXT = 'Release checklist is ready for your call.';
const FIRST_CARD_TITLE = 'Approve canary rollout?';
const SECOND_CARD_TITLE = 'Draft release notes now?';
const SNOOZE_GUARD_REPLY_PREFIX = 'Respected human snooze guard:';
const QUESTION_ANSWER_ACK = 'Recorded rollout preferences.';

test(
  'orchestrate Bot Inbox cards in BotNeedsYouDeck, message replaces and turnState, tucked inline questions, file refs, snooze guard enforcement, and reload persistence',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-BOT-002'],
  },
  async ({ desktop, harness, perf, startAcp }) => {
    const attachmentFile = join(harness.getIsolatedRoot(), 'canary-plan.md');
    writeFileSync(attachmentFile, '# Canary Rollout\n\nTarget: 5% traffic.\n', 'utf8');

    let firstCardId: string | null = null;
    let snoozeMutationObservedError = false;
    let handledInitial = false;
    let handledSnoozeProbe = false;
    let handledQuestionAnswer = false;

    const simulator = new BotLlmSimulator({
      handlers: [
        // Turn 1: Realistic multi-step ReAct flow with real ID chaining across 6 MCP steps.
        (ctx) => {
          if (!ctx.currentRequest.includes('[BOT-INBOX-1]') || handledInitial) return null;
          if (ctx.stepIndex === 0) {
            return { op: 'thought', text: THOUGHT_SECRET };
          }
          if (ctx.stepIndex === 1) {
            return {
              op: 'tool_call',
              name: 'lody_bot_set_status',
              arguments: { status: 'Checking release plan' },
            };
          }
          if (ctx.stepIndex === 2) {
            return {
              op: 'tool_call',
              name: 'lody_bot_send_message',
              arguments: { markdown: PROGRESS_BUBBLE_TEXT },
            };
          }
          if (ctx.stepIndex === 3) {
            return {
              op: 'tool_call',
              name: 'lody_bot_inbox',
              arguments: {
                action: 'create',
                kind: 'decision',
                title: FIRST_CARD_TITLE,
                summary: 'Two rollout options available.',
                priority: 15,
                isBlocking: true,
                attachments: [
                  {
                    kind: 'link',
                    label: 'Rollout runbook',
                    ref: 'https://example.com/runbook/canary',
                  },
                ],
                options: [
                  {
                    id: 'opt-canary',
                    label: 'Start canary',
                    description: 'Roll out to 5% first.',
                    recommended: true,
                  },
                  {
                    id: 'opt-hold',
                    label: 'Hold release',
                    description: 'Wait for manual sign-off.',
                  },
                ],
              },
            };
          }
          if (ctx.stepIndex === 4) {
            firstCardId = ctx.session.knownIds.lastCardId ?? null;
            return {
              op: 'tool_call',
              name: 'lody_bot_question',
              arguments: {
                action: 'ask',
                body: 'Confirm target parameters before staging.',
                questions: [
                  {
                    id: 'region',
                    header: 'Region',
                    question: 'Which region goes first?',
                    options: ['US-West', 'EU-Central'],
                  },
                  {
                    id: 'channels',
                    header: 'Notify',
                    question: 'Optional notification channels?',
                    allowMultiple: true,
                    optional: true,
                    options: ['Release channel', 'Oncall pager'],
                  },
                ],
              },
            };
          }
          if (ctx.stepIndex === 5) {
            const progressMsgId = ctx.session.knownIds.lastMessageId;
            return {
              op: 'tool_call',
              name: 'lody_bot_send_message',
              arguments: {
                markdown: `${FINAL_BUBBLE_TEXT}\n\nSee <ref_file path="canary-plan.md" lines="1-3" label="canary-plan.md" />.`,
                ...(progressMsgId ? { replaces: [progressMsgId] } : {}),
                ...(firstCardId ? { inboxItems: [firstCardId] } : {}),
                blockOnUser: true,
                userActionRequired: 'Approve canary rollout',
              },
            };
          }
          handledInitial = true;
          return { op: 'finish', stopReason: 'end_turn' };
        },

        // Turn 2: Non-ideal guard test — attempt to close a human-snoozed card, observe REAL MCP isError
        // ('agent cannot close a human-snoozed inbox card'), adapt rationally, and create a second card.
        (ctx) => {
          if (!ctx.currentRequest.includes('[BOT-SNOOZE-GUARD]') || handledSnoozeProbe) return null;
          if (ctx.stepIndex === 0 && firstCardId) {
            return {
              op: 'tool_call',
              name: 'lody_bot_inbox',
              arguments: {
                action: 'close',
                itemId: firstCardId,
                reason: 'Unauthorized close of human-snoozed card',
              },
            };
          }
          if (ctx.stepIndex === 1) {
            const updateCall = ctx.toolResults[0];
            const parsed = updateCall?.parsedJson as { ok?: unknown } | null | undefined;
            snoozeMutationObservedError = Boolean(updateCall?.isError || parsed?.ok === false);
            return {
              op: 'tool_call',
              name: 'lody_bot_inbox',
              arguments: {
                action: 'create',
                kind: 'decision',
                title: SECOND_CARD_TITLE,
                summary: 'Reply in chat to customize release notes.',
                options: [
                  { id: 'opt-notes', label: 'Draft notes', recommended: true },
                  { id: 'opt-skip', label: 'Skip notes' },
                ],
              },
            };
          }
          if (ctx.stepIndex === 2) {
            const errMsg = ctx.toolResults[0]?.text ?? 'no-error';
            return {
              op: 'tool_call',
              name: 'lody_bot_send_message',
              arguments: {
                markdown: `${SNOOZE_GUARD_REPLY_PREFIX} ${errMsg}`,
              },
            };
          }
          handledSnoozeProbe = true;
          return { op: 'finish', stopReason: 'end_turn' };
        },

        // Turn 3: Wake after user answers the inline bot_question.
        (ctx) => {
          if (!ctx.promptText.includes('US-West') && !ctx.promptText.includes('bot_question')) {
            return null;
          }
          if (handledQuestionAnswer) return null;
          if (ctx.stepIndex === 0) {
            return {
              op: 'tool_call',
              name: 'lody_bot_send_message',
              arguments: { markdown: QUESTION_ANSWER_ACK },
            };
          }
          handledQuestionAnswer = true;
          return { op: 'finish', stopReason: 'end_turn' };
        },
      ],
    });

    const acp = await startAcp(simulator.toServerOptions());

    const seededAgent = await desktop.seedAgent({
      name: 'Bot Inbox Simulator Agent',
      server: acp,
      select: false,
    });
    await desktop.waitForAgentConfig(seededAgent.id);
    await enableBotMode(desktop);

    const bot = await desktop.seedBot({
      kind: 'primary',
      name: 'Atlas Bot',
      agentConfigId: seededAgent.id,
    });
    await openBotRoute(desktop, bot.id);
    await expectBotHeaderName(desktop.page, 'Atlas Bot');

    const sidebarRow = botNavigationRow(desktop.page, bot.id);
    const preview = sidebarRow.locator('[data-bot-message-preview]');
    await expect(preview).toHaveText('No messages yet');

    await desktop.sendPrompt('[BOT-INBOX-1] Prepare the canary release checklist.');

    const dispatchStart = await acp.waitForEvent(
      (event) =>
        event.event === 'prompt-start' &&
        event.purpose === 'turn' &&
        Boolean(event.currentRequest?.includes('[BOT-INBOX-1]')),
      30_000,
      'Bot inbox multi-step prompt-start'
    );
    const botAcpSessionId = dispatchStart.sessionId;
    expect(botAcpSessionId).toBeTruthy();

    // Verify new post-rewrite MCP tool catalog (and that deleted lody_bot_work_item is gone).
    const mcpConnected = acp.events.find(
      (event) => event.event === 'mcp-connected' && event.sessionId === botAcpSessionId
    );
    const lodyTools = mcpConnected?.mcpTools?.lody ?? [];
    expect(lodyTools).toEqual(
      expect.arrayContaining([
        'lody_bot_send_message',
        'lody_bot_set_status',
        'lody_bot_inbox',
        'lody_bot_question',
        'lody_bot_board',
        'lody_bot_ticket',
        'lody_session_create',
      ])
    );
    expect(lodyTools).not.toContain('lody_bot_work_item');

    // Verify `replaces` superseded the progress bubble and internal thoughts/tool names never leak.
    const finalBubble = desktop.page
      .locator('[data-coordinator-reply-bubble]')
      .filter({ hasText: FINAL_BUBBLE_TEXT })
      .first();
    await expect(finalBubble).toBeVisible({ timeout: 25_000 });
    await expect(desktop.page.getByText(PROGRESS_BUBBLE_TEXT)).toHaveCount(0);
    await expect(desktop.page.getByText(THOUGHT_SECRET)).toHaveCount(0);
    await expect(desktop.page.getByText('lody_bot_inbox')).toHaveCount(0);

    // Inline proactive card must NOT duplicate a first-class inbox card in the stream.
    await expect(desktop.page.locator('[data-coordinator-proactive-card]')).toHaveCount(0);

    // Verify blocked turnState reflected in sidebar 10-dot orbit ring and file-ref chip rendered.
    await expect(sidebarRow.locator('[data-bot-orbit-state="blocked"]')).toBeVisible({
      timeout: 15_000,
    });
    await expect(finalBubble.locator('[data-bot-ref-file]')).toBeVisible({ timeout: 10_000 });

    // Verify tucked inline bot_question eyebrow mounted and can be minimized/expanded.
    const qEyebrow = botQuestionEyebrow(desktop.page);
    await expect(qEyebrow).toBeVisible({ timeout: 15_000 });
    await expect(qEyebrow).toContainText('Which region goes first?');
    await qEyebrow.getByRole('button', { name: 'Minimize question', exact: true }).click();
    const minimizedQ = desktop.page.locator('[data-bot-question-minimized]');
    await expect(minimizedQ).toBeVisible({ timeout: 10_000 });

    // Open BotNeedsYouDeck from pill and verify attachment link + decision options.
    await expect(botNeedsYouPill(desktop.page)).toContainText('1 needs you', { timeout: 15_000 });
    const deck = await perf.measure(
      {
        id: 'bot.deck.open-from-pill',
        namespace: 'bot-inbox-deck',
        action: 'Click BotNeedsYouDeck identity/needs-you pill',
        observableResponse: 'Expanded deck dialog mounts with active card and attachments',
      },
      async ({ markImmediate }) => {
        const opened = await openNeedsYouDeck(desktop.page);
        markImmediate();
        await expect(opened).toContainText(FIRST_CARD_TITLE, { timeout: 10_000 });
        await expect(opened.locator('[data-bot-attachment-list]')).toContainText('Rollout runbook');
        return opened;
      }
    );

    // Snooze the card for 1 hour via Card options menu.
    await perf.measure(
      {
        id: 'bot.deck.snooze-card',
        namespace: 'bot-inbox-deck',
        action: 'Select Snooze for 1 hour in BotNeedsYouDeck options',
        observableResponse: 'Card moves to snoozed bucket and pill updates to 1 snoozed',
      },
      async () => {
        await deck.getByRole('button', { name: 'Card options', exact: true }).click();
        await desktop.page.getByRole('menuitem', { name: /^(?:1h|Snooze for 1 hour)$/u }).click();
        await expect(botNeedsYouDeck(desktop.page)).toBeHidden({ timeout: 15_000 });
        await expect(botNeedsYouPill(desktop.page)).toContainText('1 snoozed', { timeout: 15_000 });
      }
    );

    // Reload persistence: navigate away and reload to verify open bot_question and snoozed :bi card survive.
    await desktop.navigate('/$workspaceName/chat', { workspaceName: 'local' });
    await openBotRoute(desktop, bot.id);
    await expectBotHeaderName(desktop.page, 'Atlas Bot');
    await expect(botNeedsYouPill(desktop.page)).toContainText('1 snoozed', { timeout: 15_000 });
    await expect(botQuestionEyebrow(desktop.page)).toBeVisible({ timeout: 15_000 });

    // Non-ideal guard check: prompt Bot to attempt mutating the human-snoozed card.
    await desktop.sendPrompt(
      '[BOT-SNOOZE-GUARD] Try updating the snoozed card and propose release notes.'
    );
    await expect(
      desktop.page
        .locator('[data-coordinator-reply-bubble]')
        .filter({ hasText: SNOOZE_GUARD_REPLY_PREFIX })
        .first()
    ).toBeVisible({ timeout: 25_000 });
    expect(snoozeMutationObservedError).toBe(true);
    expect(simulator.observedErrors.some((e) => e.toolName === 'lody_bot_inbox')).toBe(true);

    // Answer the 2-step inline bot_question in the tucked composer eyebrow.
    await perf.measure(
      {
        id: 'bot.question.submit-eyebrow',
        namespace: 'bot-inline-question',
        action: 'Answer multi-step inline bot_question in tucked composer eyebrow',
        observableResponse:
          'Eyebrow dismisses immediately and coordinator acknowledges answered preferences',
        acp,
      },
      async ({ markImmediate }) => {
        const eyebrow = botQuestionEyebrow(desktop.page);
        await expect(eyebrow).toBeVisible({ timeout: 10_000 });
        await eyebrow.getByRole('button', { name: /US-West/u }).click();
        await expect(eyebrow).toContainText('Optional notification channels?', { timeout: 10_000 });
        await eyebrow.getByRole('button', { name: 'Submit', exact: true }).click();
        await expect(eyebrow).toBeHidden({ timeout: 10_000 });
        markImmediate();

        await expect(
          desktop.page
            .locator('[data-coordinator-reply-bubble]')
            .filter({ hasText: QUESTION_ANSWER_ACK })
            .first()
        ).toBeVisible({ timeout: 25_000 });
      }
    );

    // Reply in chat from BotNeedsYouDeck for the second decision card -> resolves automatically on send.
    await expect(botNeedsYouPill(desktop.page)).toContainText('1 needs you', { timeout: 15_000 });
    const secondDeck = await openNeedsYouDeck(desktop.page);
    await expect(secondDeck).toContainText(SECOND_CARD_TITLE, { timeout: 10_000 });

    await perf.measure(
      {
        id: 'bot.deck.reply-in-chat-settle',
        namespace: 'bot-inbox-deck',
        action: 'Select Other (reply in chat below) and submit composer reply',
        observableResponse:
          'Deck closes immediately, inbox reply eyebrow mounts, message sends and card resolves',
        acp,
      },
      async ({ markImmediate }) => {
        await secondDeck
          .getByRole('button', { name: 'Other (reply in chat below)', exact: true })
          .click();
        const replyTarget = botInboxReplyTarget(desktop.page);
        await expect(replyTarget).toContainText(SECOND_CARD_TITLE, { timeout: 5_000 });
        markImmediate();
        await expect(botNeedsYouDeck(desktop.page)).toBeHidden({ timeout: 5_000 });

        await desktop.sendPrompt('Include only breaking changes in the release notes.');
        await expect(replyTarget).toBeHidden({ timeout: 10_000 });
        await expect(botNeedsYouPill(desktop.page)).toContainText('1 snoozed', { timeout: 15_000 });
      }
    );

    // Bring back the snoozed card (unsnooze empties the Snoozed bucket -> deck closes and active pill shows "1 needs you"),
    // then open the active deck and settle it via Confirm choice.
    const snoozedDeck = await openNeedsYouDeck(desktop.page);
    await expect(snoozedDeck).toContainText(FIRST_CARD_TITLE, { timeout: 10_000 });
    await snoozedDeck.getByRole('button', { name: 'Return to queue', exact: true }).click();
    await expect(botNeedsYouDeck(desktop.page)).toBeHidden({ timeout: 15_000 });
    await expect(botNeedsYouPill(desktop.page)).toContainText('1 needs you', { timeout: 15_000 });
    const restoredDeck = await openNeedsYouDeck(desktop.page);
    await expect(
      restoredDeck.getByRole('button', { name: 'Confirm choice', exact: true })
    ).toBeVisible({ timeout: 15_000 });
    await perf.measure(
      {
        id: 'bot.deck.settle-card',
        namespace: 'bot-inbox-deck',
        action: 'Confirm choice on active decision card in BotNeedsYouDeck',
        observableResponse: 'Card settles in :bi Flock and deck collapses with zero active items',
        acp,
      },
      async () => {
        await restoredDeck.getByRole('button', { name: 'Confirm choice', exact: true }).click();
        await expect(botNeedsYouDeck(desktop.page)).toBeHidden({ timeout: 15_000 });
        await expect(botNeedsYouPill(desktop.page)).not.toContainText('need you', {
          timeout: 15_000,
        });
      }
    );

    await desktop.deleteAgentConfig(seededAgent.id);
  }
);
