import { expect, test } from '../harness/fixtures.js';
import type { AcpPromptAction } from '../harness/scripted-acp-server.js';
import { enableBotMode, openBotRoute } from '../support/pages/bot-page.js';

const TRIGGER_NAME = 'Daily Check';
const TRIGGER_MARKER = '[BOT-TRIGGER-003]';
const ROUTINE_SUMMARY = 'All checks green on run 1.';
const ROUTINE_MARKDOWN = `${ROUTINE_SUMMARY}\n\nNo open blockers detected in synthetic audit.`;
const DECISION_MARKDOWN = 'Error rate spiked to 12%.';
const DECISION_CARD_TITLE = 'Rollback deployment?';
const DECISION_ACTION_LABEL = 'Rollback now';

test(
  'create a Notify-Only Schedule trigger in the Connectors panel, run manually, and inspect routine vs needs_decision receipts',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-BOT-003'],
  },
  async ({ desktop, startAcp }) => {
    const handledTriggerSessions = new Set<string>();
    let triggerRunCount = 0;

    const acp = await startAcp({
      capabilities: { systemPrompt: true, httpMcp: true, connectMcp: true },
      onPrompt: (ctx): AcpPromptAction => {
        if (ctx.promptText.includes(TRIGGER_MARKER) && !handledTriggerSessions.has(ctx.sessionId)) {
          handledTriggerSessions.add(ctx.sessionId);
          triggerRunCount += 1;
          if (triggerRunCount === 1) {
            return {
              type: 'call-mcp',
              emitToolCall: true,
              calls: [
                {
                  name: 'lody_bot_send_message',
                  arguments: { markdown: ROUTINE_MARKDOWN },
                },
              ],
            };
          }
          return {
            type: 'call-mcp',
            emitToolCall: true,
            calls: [
              {
                name: 'lody_bot_send_message',
                arguments: {
                  markdown: DECISION_MARKDOWN,
                  card: {
                    kind: 'decision',
                    title: DECISION_CARD_TITLE,
                    summary: 'API 500 spike detected.',
                    actions: [
                      {
                        id: 'rollback',
                        label: DECISION_ACTION_LABEL,
                        tone: 'primary',
                        intent: {
                          kind: 'bot_prompt',
                          prompt: '[BOT-TRIGGER-ROLLBACK] Rollback deployment now.',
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
        return { type: 'reply', text: 'Ack.' };
      },
    });

    const seededAgent = await desktop.seedAgent({
      name: 'Bot Trigger Scripted Agent',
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
    await expect(desktop.page.getByTestId('bot-session-top-bar')).toContainText('Atlas Bot', {
      timeout: 15_000,
    });

    await desktop.page.getByRole('tab', { name: 'Connectors', exact: true }).click();
    const panel = desktop.page.getByTestId('coordinator-connectors-panel');
    await expect(panel).toBeVisible({ timeout: 10_000 });

    const addEmpty = panel.locator('[data-coordinator-empty-add-connector]');
    const addHeader = panel.locator('[data-coordinator-add-connector]');
    await addEmpty.or(addHeader).first().click();

    const pluginGrid = panel.getByTestId('connector-plugin-grid');
    await expect(pluginGrid).toBeVisible({ timeout: 10_000 });
    await pluginGrid.locator('[data-connector-card="schedule"]').click();

    const notifyCard = panel.getByRole('button', { name: /Summarize & Notify Only/u });
    const delegateCard = panel.getByRole('button', { name: /Allow Auto-Creating Child Tasks/u });
    await expect(notifyCard).toBeVisible({ timeout: 10_000 });
    await expect(notifyCard.locator('svg')).toHaveCount(2);
    await expect(delegateCard.locator('svg')).toHaveCount(1);

    await panel.getByPlaceholder('Scheduled Check-in').fill(TRIGGER_NAME);
    await panel.locator('textarea').first().fill(`Check release health ${TRIGGER_MARKER}`);
    await panel.getByRole('button', { name: 'Save & Enable', exact: true }).click();

    const mountedCard = panel
      .locator('[data-testid^="mounted-connector-"]')
      .filter({ hasText: TRIGGER_NAME })
      .first();
    await expect(mountedCard).toBeVisible({ timeout: 15_000 });
    await expect(mountedCard).toContainText('Notify only');

    const runNowButton = mountedCard.locator('button[title="Run now"]');
    await runNowButton.click();

    const routineReceipt = desktop.page
      .locator('[data-bot-trigger-receipt-outcome="completed"]')
      .first();
    await expect(routineReceipt).toBeVisible({ timeout: 30_000 });
    await expect(routineReceipt.locator('button').first()).toHaveAttribute(
      'aria-expanded',
      'false'
    );
    await expect(routineReceipt).toContainText(ROUTINE_SUMMARY);

    const firstTriggerSessionId = [...handledTriggerSessions][0];
    expect(firstTriggerSessionId).toBeTruthy();
    const triggerMcpConnected = acp.events.find(
      (event) => event.event === 'mcp-connected' && event.sessionId === firstTriggerSessionId
    );
    const triggerTools = triggerMcpConnected?.mcpTools?.lody ?? [];
    expect(triggerTools).toEqual(
      expect.arrayContaining(['lody_bot_send_message', 'lody_bot_work_item'])
    );
    expect(triggerTools).not.toContain('lody_bot_request');

    await expect(runNowButton).toBeEnabled({ timeout: 15_000 });
    await runNowButton.click();

    const decisionReceipt = desktop.page
      .locator('[data-bot-trigger-receipt-outcome="needs_decision"]')
      .first();
    await expect(decisionReceipt).toBeVisible({ timeout: 30_000 });
    await expect(decisionReceipt.locator('button').first()).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    await expect(decisionReceipt).toContainText('Needs you');
    await expect(decisionReceipt).toContainText(DECISION_CARD_TITLE);
    await expect(
      decisionReceipt.getByRole('button', { name: DECISION_ACTION_LABEL, exact: true })
    ).toBeVisible();
    await decisionReceipt.locator('[data-coordinator-card-dismiss]').click();
    await expect(decisionReceipt).toHaveAttribute('data-bot-trigger-receipt-dismissed', '', {
      timeout: 10_000,
    });
    await expect(decisionReceipt.locator('button').first()).toHaveAttribute(
      'aria-expanded',
      'false'
    );

    await mountedCard.locator('button[title="Delete"]').click();
    await expect(mountedCard).toHaveCount(0, { timeout: 15_000 });

    await desktop.deleteAgentConfig(seededAgent.id);
  }
);
