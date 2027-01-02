import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '../harness/fixtures.js';
import { BotLlmSimulator } from '../harness/bot-llm-simulator.js';
import {
  enableBotMode,
  expectBotHeaderName,
  openBotRoute,
  openBotSidePanel,
} from '../support/pages/bot-page.js';

const TRIGGER_NAME = 'Daily Check';
const TRIGGER_MARKER = '[BOT-TRIGGER-003]';
const ROUTINE_SUMMARY = 'All checks green on run 1.';
const ROUTINE_MARKDOWN = `${ROUTINE_SUMMARY}\n\nNo open blockers detected in synthetic audit.`;
const DECISION_MARKDOWN = 'Error rate spiked to 12%.';
const DECISION_CARD_TITLE = 'Rollback deployment?';
const DECISION_ACTION_LABEL = 'Rollback now';
const PREFLIGHT_TRIGGER_NAME = 'Preflight Sweep';

test(
  'create Schedule triggers with Sweep preset and zero-token local Preflight script, inspect routine vs needs_decision receipts, and verify deduplication and error containment',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-BOT-003'],
  },
  async ({ desktop, harness, perf, startAcp }) => {
    const handledTriggerSessions = new Set<string>();
    let dailyRunCount = 0;

    const simulator = new BotLlmSimulator({
      handlers: [
        (ctx) => {
          if (ctx.role !== 'trigger') return null;
          if (
            ctx.promptText.includes(TRIGGER_MARKER) &&
            !handledTriggerSessions.has(ctx.sessionId)
          ) {
            if (ctx.stepIndex === 0) {
              dailyRunCount += 1;
              if (dailyRunCount === 1) {
                return {
                  op: 'tool_call',
                  name: 'lody_bot_send_message',
                  arguments: { markdown: ROUTINE_MARKDOWN },
                };
              }
              return {
                op: 'tool_call',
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
                      {
                        id: 'monitor',
                        label: 'Keep monitoring',
                        tone: 'default',
                        intent: {
                          kind: 'bot_prompt',
                          prompt: '[BOT-TRIGGER-MONITOR] Continue monitoring error rate.',
                          mode: 'send',
                        },
                      },
                    ],
                  },
                },
              };
            }
            handledTriggerSessions.add(ctx.sessionId);
            return { op: 'finish', stopReason: 'end_turn' };
          }
          return null;
        },
      ],
    });

    const acp = await startAcp(simulator.toServerOptions());

    const seededAgent = await desktop.seedAgent({
      name: 'Bot Trigger Simulator Agent',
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

    await openBotSidePanel(desktop.page);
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
      expect.arrayContaining(['lody_bot_send_message', 'lody_bot_inbox', 'lody_bot_promise'])
    );
    expect(triggerTools).not.toContain('lody_bot_work_item');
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

    // Part 2: Sweep/Heartbeat preset + Zero-token local Preflight script
    // Uses a deterministic local control file in the isolated E2E root to drive:
    //   mode=skip  -> { run: false } (0 ACP turns)
    //   mode=novel -> { items: [{ id: 'inc-1', version: 'v1', summary: 'CPU high' }] } (1 ACP turn)
    //   mode=novel (again, same id+version) -> deduplicated by SQLite preflight state (0 ACP turns)
    const controlFile = join(harness.getIsolatedRoot(), 'preflight-mode.txt');
    writeFileSync(controlFile, 'skip', 'utf8');
    const preflightScript = [
      "import fs from 'node:fs';",
      `const mode = fs.readFileSync(${JSON.stringify(controlFile)}, 'utf8').trim();`,
      'const outFile = process.env.LODY_OUTPUT_FILE;',
      "if (mode === 'skip') {",
      '  fs.writeFileSync(outFile, JSON.stringify({ run: false }));',
      "} else if (mode === 'novel') {",
      "  fs.writeFileSync(outFile, JSON.stringify({ items: [{ id: 'inc-1', version: 'v1', title: 'CPU high', body: 'API latency spiked' }] }));",
      '} else {',
      "  process.stderr.write('synthetic preflight failure');",
      '  process.exit(2);',
      '}',
    ].join('\n');

    await addHeader.click();
    await expect(pluginGrid).toBeVisible({ timeout: 10_000 });
    await pluginGrid.locator('[data-connector-card="schedule"]').click();

    await panel.locator('[data-schedule-sweep-preset]').click();
    await panel.getByPlaceholder('Scheduled Check-in').fill(PREFLIGHT_TRIGGER_NAME);
    await panel.locator('[data-trigger-preflight-add]').click();
    const preflightCard = panel.locator('[data-trigger-preflight-card]');
    await expect(preflightCard).toBeVisible({ timeout: 10_000 });
    await preflightCard.getByRole('radio', { name: 'Node', exact: true }).click();
    await preflightCard.locator('[data-trigger-preflight-script]').fill(preflightScript);
    await panel.getByRole('button', { name: 'Save & Enable', exact: true }).click();

    const preflightMounted = panel
      .locator('[data-testid^="mounted-connector-"]')
      .filter({ hasText: PREFLIGHT_TRIGGER_NAME })
      .first();
    await expect(preflightMounted).toBeVisible({ timeout: 15_000 });
    const preflightRunBtn = preflightMounted.locator('button[title="Run now"]');

    // 1) Zero-token skip: { run: false } must invoke 0 new ACP turns.
    const promptsBeforeSkip = acp.turnEvents().filter((e) => e.event === 'prompt-start').length;
    await perf.measure(
      {
        id: 'bot.trigger.preflight-zero-token',
        namespace: 'bot-preflight-and-resilience',
        action: 'Run Schedule trigger with local preflight script returning run:false',
        observableResponse:
          'Preflight executes locally and completes cleanly with 0 ACP prompt turns',
        acp,
      },
      async () => {
        await preflightRunBtn.click();
        await expect(preflightRunBtn).toBeEnabled({ timeout: 15_000 });
      }
    );
    expect(acp.turnEvents().filter((e) => e.event === 'prompt-start').length).toBe(
      promptsBeforeSkip
    );

    // 2) Novel preflight item -> dispatches 1 ACP trigger turn and renders completed receipt.
    writeFileSync(controlFile, 'novel', 'utf8');
    await preflightRunBtn.click();
    await acp.waitForEvent(
      (event) =>
        event.event === 'prompt-start' &&
        event.purpose === 'turn' &&
        Boolean(event.promptText?.includes('CPU high')),
      30_000,
      'novel preflight item ACP turn'
    );
    await expect(
      desktop.page
        .locator('[data-bot-trigger-receipt-outcome="completed"]')
        .filter({ hasText: 'CPU high' })
        .first()
    ).toBeVisible({ timeout: 30_000 });
    const promptsAfterNovel = acp.turnEvents().filter((e) => e.event === 'prompt-start').length;
    expect(promptsAfterNovel).toBe(promptsBeforeSkip + 1);

    // 3) Re-running with the exact same (id, version) deduplicates in SQLite -> 0 new ACP turns!
    await expect(preflightRunBtn).toBeEnabled({ timeout: 15_000 });
    await preflightRunBtn.click();
    await expect(preflightRunBtn).toBeEnabled({ timeout: 15_000 });
    expect(acp.turnEvents().filter((e) => e.event === 'prompt-start').length).toBe(
      promptsAfterNovel
    );

    // 4) Non-destructive error containment: failing preflight script surfaces error without spawning ACP turn.
    writeFileSync(controlFile, 'error', 'utf8');
    await preflightRunBtn.click();
    await expect(preflightMounted).toContainText('synthetic preflight failure', {
      timeout: 15_000,
    });
    expect(acp.turnEvents().filter((e) => e.event === 'prompt-start').length).toBe(
      promptsAfterNovel
    );

    // Clean up both triggers.
    await preflightMounted.locator('button[title="Delete"]').click();
    await expect(preflightMounted).toHaveCount(0, { timeout: 15_000 });
    await mountedCard.locator('button[title="Delete"]').click();
    await expect(mountedCard).toHaveCount(0, { timeout: 15_000 });

    await desktop.deleteAgentConfig(seededAgent.id);
  }
);
