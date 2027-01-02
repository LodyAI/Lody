import { expect, test } from '../harness/fixtures.js';
import { BotLlmSimulator } from '../harness/bot-llm-simulator.js';
import type { AcpPromptAction } from '../harness/scripted-acp-server.js';
import {
  botUrlPattern,
  enableBotMode,
  expandBotTaskBoardDone,
  expectBotHeaderName,
  navigationSection,
  openBotRoute,
  openBotSidePanel,
} from '../support/pages/bot-page.js';

const CHILD_TASK_TITLE = 'Child placement task';
const NESTED_TASK_TITLE = 'Nested placement task';

test(
  'keep a Bot child conversation with its Bot across lists, links and its full page, and drag it into Today',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-BOT-007'],
  },
  async ({ desktop, startAcp }) => {
    let agentRef: { id: string; machineId: string } | null = null;
    const dispatched = new Set<string>();
    const acp = await startAcp({
      capabilities: { systemPrompt: true, httpMcp: true, connectMcp: true },
      onPrompt: (ctx): AcpPromptAction => {
        const title = ctx.currentRequest.includes('[BOT-PLACE-1]')
          ? CHILD_TASK_TITLE
          : ctx.currentRequest.includes('Run synthetic audit.')
            ? NESTED_TASK_TITLE
            : null;
        if (!title || dispatched.has(title)) return { type: 'reply', text: 'Ack.' };
        dispatched.add(title);
        if (!agentRef) throw new Error('Seeded agent reference not initialized');
        return {
          type: 'call-mcp',
          emitToolCall: true,
          calls: [
            {
              name: 'lody_session_create',
              arguments: {
                operationId: `op-bot-007-${title === CHILD_TASK_TITLE ? 'child' : 'nested'}`,
                title,
                prompt:
                  title === CHILD_TASK_TITLE ? 'Run synthetic audit.' : 'Check one synthetic file.',
                machineId: agentRef.machineId,
                agentConfigId: agentRef.id,
                workContext: { kind: 'chat' },
                mcpServerIds: [],
              },
            },
          ],
        };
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
    await expectBotHeaderName(desktop.page, 'Atlas Bot');
    await desktop.sendPrompt('[BOT-PLACE-1] Start the audit.');

    await openBotSidePanel(desktop.page);
    const childCard = desktop.page
      .getByTestId('bot-task-board')
      .locator('[data-project-task-card]')
      .filter({ hasText: CHILD_TASK_TITLE })
      .first();
    await expect
      .poll(
        async () => {
          await expandBotTaskBoardDone(desktop.page);
          return childCard.isVisible().catch(() => false);
        },
        { timeout: 30_000, intervals: [200, 500] }
      )
      .toBe(true);
    // What the child opened in turn stands under it, and folds away with it.
    const nestedCard = desktop.page
      .getByTestId('bot-task-board')
      .locator('[data-project-task-card]')
      .filter({ hasText: NESTED_TASK_TITLE });
    await expect(nestedCard).toHaveAttribute('data-bot-task-tree-depth', '1', { timeout: 30_000 });
    await expect(childCard).toHaveAttribute('data-bot-task-tree-depth', '0');
    const childSessionId = await childCard.getAttribute('data-bot-task-board-session-id');
    if (!childSessionId) throw new Error('Expected the child card to name its Session');
    const treeToggle = childCard.locator('[data-bot-task-tree-toggle]');
    await treeToggle.click();
    await expect(nestedCard).toHaveCount(0);
    await treeToggle.click();
    await nestedCard.getByRole('button', { name: NESTED_TASK_TITLE, exact: true }).click();

    // Opening a hosted child session opens full-width directly while keeping the Bot in view.
    const crumb = desktop.page.locator(`[data-bot-host-crumb="${bot.id}"]`);
    await expect(crumb).toBeVisible({ timeout: 15_000 });
    await expect(navigationSection(desktop.page, 'bot')).toHaveAttribute('aria-current', 'page');
    await crumb.click();
    await expect(desktop.page).toHaveURL(botUrlPattern(bot.id), { timeout: 15_000 });

    // It lives with the Bot: absent from the Session list, and opening its URL keeps the Bot crumb.
    await navigationSection(desktop.page, 'session').click();
    await expect(desktop.page.locator('[data-rail-list="session"]')).toBeVisible();
    await expect(desktop.page.locator(`[data-sidebar-session-id="${childSessionId}"]`)).toHaveCount(
      0
    );
    const sessionRoute = '/$workspaceName/sessions/$sessionId';
    const sessionParams = { workspaceName: 'local', sessionId: childSessionId };
    await desktop.navigate(sessionRoute, sessionParams);
    await expect(crumb).toBeVisible({ timeout: 15_000 });
    await expect(navigationSection(desktop.page, 'bot')).toHaveAttribute('aria-current', 'page');
    await crumb.click();
    await expect(desktop.page).toHaveURL(botUrlPattern(bot.id), { timeout: 15_000 });

    // The Bot's sidebar Sessions list supports dragging child conversations directly into Today.
    const botEntry = desktop.page.locator(`[data-bot-navigation-row="${bot.id}"]`);
    await desktop.page.locator('[data-navigation-rail-item="prs"]').click();
    await expect(desktop.page.locator('[data-navigation-rail-item="prs"]')).toHaveAttribute(
      'aria-current',
      'page'
    );
    await expect(botEntry).toBeHidden();
    await desktop.page.locator('[data-navigation-rail-item="today"]').click();
    const pin = desktop.page.getByRole('button', { name: 'Pin to sidebar', exact: true });
    await pin.click();
    await expect(pin).toHaveAttribute('aria-pressed', 'true');
    await navigationSection(desktop.page, 'bot').click();
    await expect(botEntry).toBeVisible();
    const doneSessionsToggle = desktop.page.locator('[data-bot-sidebar-sessions-done-toggle]');
    if (await doneSessionsToggle.isVisible().catch(() => false)) {
      if ((await doneSessionsToggle.getAttribute('aria-expanded')) !== 'true') {
        await doneSessionsToggle.click();
      }
    }
    const childSidebarEntry = desktop.page.locator(
      `[data-bot-sidebar-session="${childSessionId}"]`
    );
    await expect(childSidebarEntry).toBeVisible({ timeout: 10_000 });
    await childSidebarEntry.dragTo(desktop.page.locator('[data-today-scroller]').first());
    await expect(
      desktop.page.locator('[data-today-scroller]').getByText(CHILD_TASK_TITLE).first()
    ).toBeVisible({ timeout: 10_000 });

    await pin.click();

    // Choosing a list leaves Today for where that list was left.
    await desktop.page.locator('[data-navigation-rail-item="today"]').click();
    await expect(pin).toHaveAttribute('aria-pressed', 'false');
    await navigationSection(desktop.page, 'bot').click();
    await expect(desktop.page).toHaveURL(botUrlPattern(bot.id), { timeout: 15_000 });
    await expect(navigationSection(desktop.page, 'bot')).toHaveAttribute('aria-current', 'page');
    await desktop.page.locator('[data-navigation-rail-item="today"]').click();
    await expect(desktop.page.locator('[data-today-scroller]').first()).toBeVisible();
    await navigationSection(desktop.page, 'session').click();
    await expect(navigationSection(desktop.page, 'session')).toHaveAttribute(
      'aria-current',
      'page'
    );
    await expect(desktop.page.locator('[data-rail-list="session"]')).toBeVisible();

    await desktop.deleteAgentConfig(seededAgent.id);
  }
);

test(
  'hand a user-started Session to a Bot via Hand to Bot context action, wake coordinator with handover envelope, and keep Session in the Session list',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-BOT-008'],
  },
  async ({ desktop, perf, startAcp }) => {
    const simulator = new BotLlmSimulator();
    const acp = await startAcp(simulator.toServerOptions());

    const seededAgent = await desktop.seedAgent({ name: 'Bot Handover Simulator', server: acp });
    await desktop.waitForAgentConfig(seededAgent.id);
    await enableBotMode(desktop);

    const bot = await desktop.seedBot({
      kind: 'primary',
      name: 'Atlas Bot',
      agentConfigId: seededAgent.id,
    });

    // User creates their own standalone Session first.
    await desktop.returnHome();
    await desktop.sendPrompt('My own release checklist.');
    await expect(desktop.page).toHaveURL(/#\/[^/]+\/sessions\/[^?]+/u, { timeout: 20_000 });
    const ownSessionId = decodeURIComponent(
      /\/sessions\/([^?]+)/u.exec(desktop.page.url())?.[1] ?? ''
    );
    expect(ownSessionId).toBeTruthy();
    const ownRow = desktop.page.locator(`[data-sidebar-session-id="${ownSessionId}"]`).first();
    await expect(ownRow).toBeVisible({ timeout: 15_000 });

    // Right-click the Session row and choose "Hand to Bot" (measures immediate menu close -> handover wake).
    await perf.measure(
      {
        id: 'bot.handover.hand-to-bot',
        namespace: 'bot-handover-and-placement',
        action: 'Click Hand to Bot in session row context menu',
        observableResponse:
          'Menu closes immediately, coordinator receives <bot_handover>, and session stays followed',
        acp,
      },
      async ({ markImmediate }) => {
        await ownRow.click({ button: 'right' });
        const handToBotItem = desktop.page.getByRole('menuitem', {
          name: 'Hand to Bot',
          exact: true,
        });
        await expect(handToBotItem).toBeVisible({ timeout: 10_000 });
        await handToBotItem.click();
        await expect(handToBotItem).toBeHidden({ timeout: 5_000 });
        markImmediate();

        // Coordinator receives the real <bot_handover> wake and responds via lody_bot_send_message.
        await acp.waitForEvent(
          (event) =>
            event.event === 'prompt-start' &&
            event.purpose === 'turn' &&
            Boolean(event.promptText?.includes('<bot_handover>')),
          30_000,
          'coordinator <bot_handover> wake'
        );
        await acp.waitForEvent(
          (event) => event.event === 'mcp-call' && event.name === 'lody_bot_send_message',
          30_000,
          'coordinator handover acknowledgement bubble'
        );
      }
    );

    // The user's own conversation stays in the Session list and shows "<Bot> is following".
    await expect(ownRow).toBeVisible({ timeout: 15_000 });
    const following = desktop.page.locator(`[data-bot-following="${bot.id}"]`);
    await expect(following).toHaveText('Atlas Bot is following', { timeout: 15_000 });
    await following.click();
    await expect(desktop.page).toHaveURL(botUrlPattern(bot.id), { timeout: 15_000 });
    await expectBotHeaderName(desktop.page, 'Atlas Bot');
    await expect(
      desktop.page
        .locator('[data-coordinator-reply-bubble]')
        .filter({ hasText: 'Picked up handover' })
        .first()
    ).toBeVisible({ timeout: 15_000 });

    // Tasks tab shows the handed-over WorkItem marked "Created by you".
    await openBotSidePanel(desktop.page);
    await desktop.page.getByRole('tab', { name: 'Tasks', exact: true }).click();
    await expandBotTaskBoardDone(desktop.page);
    const card = desktop.page
      .getByTestId('bot-task-board')
      .locator(`[data-bot-task-board-session-id="${ownSessionId}"]`);
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card).toContainText('Created by you');

    await desktop.deleteAgentConfig(seededAgent.id);
  }
);
