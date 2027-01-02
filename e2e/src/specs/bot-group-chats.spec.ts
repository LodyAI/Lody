import { expect, test } from '../harness/fixtures.js';
import { BotLlmSimulator } from '../harness/bot-llm-simulator.js';
import {
  botChatsHost,
  enableBotMode,
  expectBotHeaderName,
  navigationSection,
  openBotRoute,
} from '../support/pages/bot-page.js';

const CHANNEL_INITIAL_NAME = 'release-ops';
const CHANNEL_RENAMED_NAME = 'release-war-room';
const CHANNEL_PROMPT = 'Coordinate the v2 rollout checklist in this channel.';

test(
  'switch BotChatsHost between Normal and Channel views, create a group chat with context envelope injection, rename, persist across revisit, and destructively delete',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-BOT-010'],
  },
  async ({ desktop, perf, startAcp }) => {
    const simulator = new BotLlmSimulator();
    const acp = await startAcp(simulator.toServerOptions());

    const seededAgent = await desktop.seedAgent({
      name: 'Bot Group Chat Simulator',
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

    // Confirm BotChatsHost starts in `bubbles` (Normal view) on Bot sidebar.
    await navigationSection(desktop.page, 'bot').click();
    const host = botChatsHost(desktop.page);
    await expect(host).toHaveAttribute('data-bot-chats-host', 'bubbles', { timeout: 10_000 });

    // Toggle to Channel view (`rows`) and verify the one-time intro dialog.
    await host.getByRole('button', { name: 'More options', exact: true }).first().click();
    await desktop.page.getByRole('menuitemcheckbox', { name: 'Channel view', exact: true }).click();
    const introDialog = desktop.page.getByRole('dialog', { name: 'Welcome to Channel view' });
    await expect(introDialog).toBeVisible({ timeout: 10_000 });
    await introDialog.getByRole('button', { name: 'Got it', exact: true }).click();
    await expect(introDialog).toBeHidden({ timeout: 10_000 });
    await expect(host).toHaveAttribute('data-bot-chats-host', 'rows', { timeout: 10_000 });

    // Create a new channel via BotChatCreateDialog -> writes {workspaceId}:bc and routes to ?chatId=...
    let createdChatId: string | null = null;
    await perf.measure(
      {
        id: 'bot.group-chat.create-and-route',
        namespace: 'bot-group-chats',
        action: 'Create channel in BotChatCreateDialog',
        observableResponse:
          'Dialog closes, :bc Flock persists chat, and router navigates to ?chatId=<id>',
      },
      async ({ markImmediate }) => {
        await host.getByRole('button', { name: 'New channel', exact: true }).first().click();
        const createDialog = desktop.page.getByRole('dialog', { name: 'New channel' });
        await expect(createDialog).toBeVisible({ timeout: 10_000 });
        await createDialog.getByPlaceholder('e.g. release-v2').fill(CHANNEL_INITIAL_NAME);
        await createDialog.getByRole('button', { name: 'Create', exact: true }).click();
        await expect(createDialog).toBeHidden({ timeout: 15_000 });
        markImmediate();

        await expect(desktop.page).toHaveURL(/\?chatId=chat_/u, { timeout: 15_000 });
        const url = new URL(desktop.page.url().replace(/^[^#]*#/u, 'http://local'));
        createdChatId = url.searchParams.get('chatId');
        expect(createdChatId).toBeTruthy();
        await expect(host).toContainText(CHANNEL_INITIAL_NAME, { timeout: 10_000 });
      }
    );

    // Send a prompt inside the group chat -> verify ACP receives <group_chat_members> with exact chat_id.
    await desktop.sendPrompt(CHANNEL_PROMPT);
    const groupPromptStart = await acp.waitForEvent(
      (event) =>
        event.event === 'prompt-start' &&
        event.purpose === 'turn' &&
        Boolean(event.promptText?.includes('<group_chat_members>')),
      30_000,
      'group chat <group_chat_members> context envelope'
    );
    expect(groupPromptStart.promptText).toContain(createdChatId!);

    await expect(
      desktop.page
        .locator('[data-coordinator-reply-bubble]')
        .filter({ hasText: `Group chat ${createdChatId} acknowledged` })
        .first()
    ).toBeVisible({ timeout: 25_000 });

    // Verify DM isolation: visiting main Bot DM does NOT contain the group chat reply.
    await openBotRoute(desktop, bot.id);
    await expect(desktop.page).not.toHaveURL(/\?chatId=/u, { timeout: 10_000 });
    await expect(
      desktop.page
        .locator('[data-coordinator-reply-bubble]')
        .filter({ hasText: `Group chat ${createdChatId} acknowledged` })
    ).toHaveCount(0);

    // Re-open channel, rename it via Channel settings, and verify persistence across navigation.
    const channelRow = host.locator('li').filter({ hasText: CHANNEL_INITIAL_NAME }).first();
    await channelRow.hover();
    await channelRow.getByRole('button', { name: 'Chat options', exact: true }).click();
    await desktop.page.getByRole('menuitem', { name: 'Rename', exact: true }).click();

    const settingsDialog = desktop.page.getByRole('dialog', { name: 'Channel settings' });
    await expect(settingsDialog).toBeVisible({ timeout: 10_000 });
    const renameInput = settingsDialog.locator('input[type="text"]').first();
    await expect(renameInput).toBeVisible({ timeout: 5_000 });
    await renameInput.fill(CHANNEL_RENAMED_NAME);
    await renameInput.press('Enter');
    await settingsDialog.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(settingsDialog).toBeHidden({ timeout: 10_000 });
    await expect(host).toContainText(CHANNEL_RENAMED_NAME, { timeout: 10_000 });

    // Revisit after navigating away to confirm layout (`rows`), renamed channel, and chat history persist.
    await desktop.navigate('/$workspaceName/chat', { workspaceName: 'local' });
    await navigationSection(desktop.page, 'bot').click();
    await expect(host).toHaveAttribute('data-bot-chats-host', 'rows', { timeout: 10_000 });
    await host.getByRole('button', { name: CHANNEL_RENAMED_NAME, exact: true }).click();
    await expect(desktop.page).toHaveURL(new RegExp(`\\?chatId=${createdChatId}`, 'u'), {
      timeout: 15_000,
    });
    await expect(
      desktop.page
        .locator('[data-coordinator-reply-bubble]')
        .filter({ hasText: `Group chat ${createdChatId} acknowledged` })
        .first()
    ).toBeVisible({ timeout: 15_000 });

    // Destructive cleanup: delete channel via row menu -> returns immediately to main Bot and removes from sidebar.
    await perf.measure(
      {
        id: 'bot.group-chat.delete',
        namespace: 'bot-group-chats',
        action: 'Delete Bot group chat from sidebar menu',
        observableResponse: 'Chat disappears from sidebar/:bc and router returns to main Bot route',
      },
      async ({ markImmediate }) => {
        const renamedRow = host.locator('li').filter({ hasText: CHANNEL_RENAMED_NAME }).first();
        await renamedRow.hover();
        await renamedRow.getByRole('button', { name: 'Chat options', exact: true }).click();
        await desktop.page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
        await expect(host.getByText(CHANNEL_RENAMED_NAME)).toHaveCount(0, { timeout: 15_000 });
        markImmediate();
        await expect(desktop.page).not.toHaveURL(/\?chatId=/u, { timeout: 15_000 });
      }
    );

    // Restore default Normal view (`bubbles`) so localStorage preference returns cleanly.
    await host.getByRole('button', { name: 'More options', exact: true }).first().click();
    await desktop.page.getByRole('menuitemcheckbox', { name: 'Channel view', exact: true }).click();
    await expect(host).toHaveAttribute('data-bot-chats-host', 'bubbles', { timeout: 10_000 });

    await desktop.deleteAgentConfig(seededAgent.id);
  }
);
