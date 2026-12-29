import { expect, test } from '../harness/fixtures.js';
import type { AcpPromptAction } from '../harness/scripted-acp-server.js';
import {
  botUrlPattern,
  enableBotMode,
  navigationSection,
  openBotRoute,
} from '../support/pages/bot-page.js';

const CHILD_TASK_TITLE = 'Child placement task';

test(
  'keep a Bot child conversation with its Bot across lists, links and its full page, and drag it into Today',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-BOT-007'],
  },
  async ({ desktop, startAcp }) => {
    let agentRef: { id: string; machineId: string } | null = null;
    let dispatched = false;
    const acp = await startAcp({
      capabilities: { systemPrompt: true, httpMcp: true, connectMcp: true },
      onPrompt: (ctx): AcpPromptAction => {
        if (!ctx.currentRequest.includes('[BOT-PLACE-1]') || dispatched) {
          return { type: 'reply', text: 'Ack.' };
        }
        dispatched = true;
        if (!agentRef) throw new Error('Seeded agent reference not initialized');
        return {
          type: 'call-mcp',
          emitToolCall: true,
          calls: [
            {
              name: 'lody_session_create',
              arguments: {
                operationId: 'op-bot-007-child-1',
                title: CHILD_TASK_TITLE,
                prompt: 'Run synthetic audit.',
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
    await expect(desktop.page.getByTestId('bot-session-top-bar')).toContainText('Atlas Bot', {
      timeout: 15_000,
    });
    await desktop.sendPrompt('[BOT-PLACE-1] Start the audit.');

    const childCard = desktop.page
      .getByTestId('bot-task-board')
      .locator('[data-project-task-card]')
      .filter({ hasText: CHILD_TASK_TITLE })
      .first();
    await expect(childCard).toBeVisible({ timeout: 30_000 });
    const childTab = desktop.page.getByRole('tab', { name: CHILD_TASK_TITLE, exact: true });

    // It lives with the Bot: absent from the Session list, and every link leads to its tab.
    const childSessionId = await childCard.getAttribute('data-bot-task-board-session-id');
    if (!childSessionId) throw new Error('Expected the child card to name its Session');
    await navigationSection(desktop.page, 'session').click();
    await expect(desktop.page.getByRole('button', { name: 'New chat', exact: true })).toBeVisible();
    await expect(desktop.page.locator(`[data-sidebar-session-id="${childSessionId}"]`)).toHaveCount(
      0
    );
    const sessionRoute = '/$workspaceName/sessions/$sessionId';
    const sessionParams = { workspaceName: 'local', sessionId: childSessionId };
    await desktop.navigate(sessionRoute, sessionParams);
    await expect(desktop.page).toHaveURL(botUrlPattern(bot.id), { timeout: 15_000 });
    await expect(childTab).toHaveAttribute('aria-selected', 'true');

    // The full conversation keeps the Bot in view and leads back to it.
    await desktop.page
      .getByRole('button', { name: 'Open as a full conversation', exact: true })
      .click();
    const crumb = desktop.page.locator(`[data-bot-host-crumb="${bot.id}"]`);
    await expect(crumb).toBeVisible({ timeout: 15_000 });
    await expect(navigationSection(desktop.page, 'bot')).toHaveAttribute('aria-current', 'page');
    await crumb.click();
    await expect(desktop.page).toHaveURL(botUrlPattern(bot.id), { timeout: 15_000 });

    // Only beside Today the Bot lists its conversations, so they can be dragged into the notes.
    const botEntry = desktop.page.locator(`[data-bot-navigation-row="${bot.id}"]`);
    const childEntry = botEntry.locator(`[data-bot-navigation-conversation="${childSessionId}"]`);
    await desktop.page.locator('[data-navigation-rail-item="prs"]').click();
    await expect(desktop.page.locator('[data-navigation-rail-item="prs"]')).toHaveAttribute(
      'aria-current',
      'page'
    );
    await expect(botEntry).toBeVisible();
    await expect(childEntry).toHaveCount(0);
    await desktop.page.locator('[data-navigation-rail-item="today"]').click();
    await childEntry.dragTo(desktop.page.locator('[data-today-scroller]').first());
    await expect(
      desktop.page.locator('[data-today-scroller]').getByText(CHILD_TASK_TITLE).first()
    ).toBeVisible({ timeout: 10_000 });

    // Choosing a list leaves Today for where that list was left.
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
    await expect(desktop.page.getByRole('button', { name: 'New chat', exact: true })).toBeVisible();

    await desktop.deleteAgentConfig(seededAgent.id);
  }
);
