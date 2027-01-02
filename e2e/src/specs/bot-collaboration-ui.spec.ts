import { expect, test } from '../harness/fixtures.js';
import {
  botNavigationRow,
  enableBotMode,
  globalInboxAlertTrigger,
  navigationSection,
  openBotRoute,
} from '../support/pages/bot-page.js';

const COLLEAGUE_USER_ID = 'user-colleague-1';
const COLLEAGUE_SPECIALIST_NAME = 'Release Helper';
const COLLEAGUE_SPECIALIST_DESC = 'Handles release checklists.';
const COLLEAGUE_PRIMARY_NAME = 'Alice Bot';
const OUTGOING_REQUEST_ID = 'req-out-004';
const INCOMING_REQUEST_ID = 'req-in-004';
const INCOMING_NOTIFY_ID = 'req-notify-004';

test(
  'review Team Bots shared thread and decline an incoming cross-member Bot collaboration request',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-BOT-004'],
  },
  async ({ desktop, startAcp }) => {
    const acp = await startAcp({ capabilities: { systemPrompt: true } });
    const seededAgent = await desktop.seedAgent({
      name: 'Bot Collab Scripted Agent',
      server: acp,
      select: false,
    });
    await desktop.waitForAgentConfig(seededAgent.id);
    await enableBotMode(desktop);

    const localUserId = (await desktop.getBridgeState()).userId;
    expect(localUserId).toBeTruthy();
    if (!localUserId) throw new Error('Expected local userId from E2E bridge');

    const ownPrimary = await desktop.seedBot({
      kind: 'primary',
      name: 'Atlas Bot',
      agentConfigId: seededAgent.id,
    });
    const colleagueSpecialist = await desktop.seedBot({
      kind: 'specialist',
      name: COLLEAGUE_SPECIALIST_NAME,
      description: COLLEAGUE_SPECIALIST_DESC,
      ownerUserId: COLLEAGUE_USER_ID,
      visibility: 'workspace',
      agentConfigId: seededAgent.id,
      createSession: true,
      skipMemory: true,
    });
    const colleaguePrimary = await desktop.seedBot({
      kind: 'primary',
      name: COLLEAGUE_PRIMARY_NAME,
      ownerUserId: COLLEAGUE_USER_ID,
      visibility: 'workspace',
      createSession: false,
      skipMemory: true,
    });

    await navigationSection(desktop.page, 'bot').click();
    const teamBotsSection = desktop.page.locator('[data-sidebar-shared-bots]');
    await expect(teamBotsSection).toBeVisible({ timeout: 10_000 });
    await expect(teamBotsSection).toContainText('Team Bots');
    const sharedRow = botNavigationRow(desktop.page, colleagueSpecialist.id);
    await expect(sharedRow).toBeVisible({ timeout: 10_000 });
    await expect(teamBotsSection.locator('[data-sidebar-edit-specialist-bot]')).toHaveCount(0);

    await sharedRow.click();
    const sharedTopBar = desktop.page.getByTestId('bot-session-top-bar');
    await expect(sharedTopBar).toContainText(COLLEAGUE_SPECIALIST_NAME, { timeout: 15_000 });
    await expect(sharedTopBar.locator('[data-bot-topbar-settings]')).toHaveCount(0);
    await expect(sharedTopBar.locator('[data-bot-topbar-new-chat]')).toHaveCount(0);
    await expect(desktop.page.locator('[data-keyboard-nav="composer"]')).toBeEditable({
      timeout: 15_000,
    });
    await expect(desktop.page.getByRole('tab', { name: 'Tasks', exact: true })).toBeVisible();
    await expect(desktop.page.getByRole('tab', { name: 'Connectors', exact: true })).toHaveCount(0);

    await openBotRoute(desktop, colleaguePrimary.id);
    const colleagueChat = desktop.page.getByTestId('colleague-bot-chat');
    await expect(colleagueChat).toBeVisible({ timeout: 15_000 });
    const colleagueComposer = colleagueChat.locator('[data-keyboard-nav="composer"]');
    await expect(colleagueComposer).toBeEditable({ timeout: 15_000 });
    await colleagueComposer.fill('Which day is the release?');
    await colleagueChat.getByRole('button', { name: 'Send', exact: true }).click();
    const sentMessage = colleagueChat.locator(
      '[data-colleague-entry="message"][data-request-status="pending"]'
    );
    await expect(sentMessage).toContainText('Which day is the release?', { timeout: 15_000 });
    await expect(colleagueComposer).toHaveText('');
    await sentMessage.getByRole('button', { name: 'Withdraw', exact: true }).click();
    await expect(
      colleagueChat.locator('[data-colleague-entry="message"][data-request-status="cancelled"]')
    ).toBeVisible({ timeout: 15_000 });

    await openBotRoute(desktop, ownPrimary.id);
    await expect(desktop.page.getByTestId('bot-session-top-bar')).toContainText('Atlas Bot', {
      timeout: 15_000,
    });

    const now = Date.now();
    await desktop.seedBotCollabRequest({
      id: OUTGOING_REQUEST_ID,
      toBotId: colleaguePrimary.id,
      toOwnerUserId: COLLEAGUE_USER_ID,
      toBotName: colleaguePrimary.name,
      toOwnerName: 'Alice',
      fromUserId: localUserId,
      fromSessionId: ownPrimary.activeSessionId,
      fromBotId: ownPrimary.id,
      prompt: 'Share Q4 deploy window',
      status: 'running',
      executionSessionId: 'exec-out-004',
      decidedAt: now,
    });
    await desktop.seedBotCollabRequest({
      id: INCOMING_REQUEST_ID,
      toBotId: ownPrimary.id,
      toOwnerUserId: localUserId,
      toBotName: ownPrimary.name,
      fromUserId: COLLEAGUE_USER_ID,
      fromUserName: 'Alice',
      fromSessionId: colleaguePrimary.activeSessionId,
      fromBotId: colleaguePrimary.id,
      prompt: 'Can you confirm the staging freeze?',
      status: 'pending',
    });
    await desktop.seedBotCollabRequest({
      id: INCOMING_NOTIFY_ID,
      kind: 'notify',
      toBotId: ownPrimary.id,
      toOwnerUserId: localUserId,
      toBotName: ownPrimary.name,
      fromUserId: COLLEAGUE_USER_ID,
      fromUserName: 'Alice',
      fromSessionId: colleaguePrimary.activeSessionId,
      fromBotId: colleaguePrimary.id,
      prompt: 'Release window moved to 4 PM.',
      status: 'pending',
    });

    const collabSection = desktop.page.locator('[data-bot-task-board-collab]');
    const outgoingCard = collabSection.locator(
      `[data-bot-task-board-collab-id="${OUTGOING_REQUEST_ID}"]`
    );
    await expect(outgoingCard).toBeVisible({ timeout: 15_000 });
    await expect(outgoingCard).toHaveAttribute('data-bot-task-board-collab-direction', 'outgoing');
    await expect(outgoingCard).toHaveAttribute('data-bot-task-board-collab-status', 'running');
    await expect(
      collabSection.locator(`[data-bot-task-board-collab-id="${INCOMING_NOTIFY_ID}"]`)
    ).toContainText('New');
    await expect(
      collabSection.locator(`[data-bot-task-board-collab-dismiss="${INCOMING_REQUEST_ID}"]`)
    ).toBeVisible();

    const approvalCard = desktop.page.locator(
      `[data-testid="bot-collab-approval-banner"] [data-testid="bot-collab-approval-card"][data-request-id="${INCOMING_REQUEST_ID}"]`
    );
    await expect(approvalCard).toBeVisible({ timeout: 15_000 });
    await expect(approvalCard).toHaveAttribute('data-request-kind', 'request');
    await expect(approvalCard).toHaveAttribute('data-request-status', 'pending');
    await expect(approvalCard).not.toContainText(/isolated/i);
    await expect(approvalCard.getByRole('button', { name: 'Allow', exact: true })).toBeVisible();
    await expect(globalInboxAlertTrigger(desktop.page)).toBeVisible({ timeout: 15_000 });

    const notifyCard = desktop.page.locator(
      `[data-testid="bot-collab-approval-banner"] [data-testid="bot-collab-approval-card"][data-request-id="${INCOMING_NOTIFY_ID}"]`
    );
    await expect(notifyCard).toBeVisible({ timeout: 15_000 });
    await expect(notifyCard).toHaveAttribute('data-request-kind', 'notify');
    await expect(notifyCard.getByRole('button', { name: 'Allow', exact: true })).toHaveCount(0);
    await expect(notifyCard.getByRole('button', { name: 'Decline', exact: true })).toHaveCount(0);
    await expect(notifyCard.getByRole('button', { name: 'Reply', exact: true })).toBeVisible();
    await notifyCard.getByRole('button', { name: 'Got it', exact: true }).click();
    await expect(notifyCard).toHaveCount(0, { timeout: 15_000 });

    await approvalCard.getByRole('button', { name: 'Decline', exact: true }).click();
    await expect(approvalCard.getByPlaceholder('Optional reason for declining…')).toBeVisible();
    await approvalCard.getByRole('button', { name: 'Decline', exact: true }).click();
    await expect(approvalCard).toHaveCount(0, { timeout: 15_000 });

    // Neither acknowledging a notification nor declining a request spawns an ACP turn.
    expect(acp.events.filter((event) => event.event === 'prompt-start')).toHaveLength(0);

    const incomingBoardCard = collabSection.locator(
      `[data-bot-task-board-collab-id="${INCOMING_REQUEST_ID}"]`
    );
    await expect(incomingBoardCard).toHaveCount(0, { timeout: 15_000 });
    const historyToggle = collabSection.locator('[data-bot-task-board-collab-history-toggle]');
    await expect(historyToggle).toBeVisible({ timeout: 15_000 });
    await historyToggle.click();
    await expect(incomingBoardCard).toHaveAttribute(
      'data-bot-task-board-collab-status',
      'rejected',
      { timeout: 15_000 }
    );
    await expect(incomingBoardCard).toContainText('Declined');
    const notifyBoardCard = collabSection.locator(
      `[data-bot-task-board-collab-id="${INCOMING_NOTIFY_ID}"]`
    );
    await expect(notifyBoardCard).toHaveAttribute('data-bot-task-board-collab-kind', 'notify');
    await expect(notifyBoardCard).toHaveAttribute('data-bot-task-board-collab-status', 'completed');
    await expect(notifyBoardCard).toContainText('Seen');
    await expect(globalInboxAlertTrigger(desktop.page)).toHaveCount(0, { timeout: 15_000 });

    // Confirm an active outgoing card, confirm one history card, then clear the rest.
    await outgoingCard
      .locator(`[data-bot-task-board-collab-confirm="${OUTGOING_REQUEST_ID}"]`)
      .click();
    await expect(outgoingCard).toHaveCount(0, { timeout: 15_000 });
    await notifyBoardCard
      .locator(`[data-bot-task-board-collab-confirm="${INCOMING_NOTIFY_ID}"]`)
      .click();
    await expect(notifyBoardCard).toHaveCount(0, { timeout: 15_000 });
    await expect(incomingBoardCard).toBeVisible();
    await collabSection.locator('[data-bot-task-board-collab-clear-history]').click();
    await expect(collabSection).toHaveCount(0, { timeout: 15_000 });

    // Navigate away and back to confirm cleared colleague messages stay hidden.
    await openBotRoute(desktop, colleagueSpecialist.id);
    await expect(desktop.page.getByTestId('bot-session-top-bar')).toContainText(
      COLLEAGUE_SPECIALIST_NAME,
      { timeout: 15_000 }
    );
    await openBotRoute(desktop, ownPrimary.id);
    await expect(desktop.page.getByTestId('bot-session-top-bar')).toContainText('Atlas Bot', {
      timeout: 15_000,
    });
    await expect(collabSection).toHaveCount(0);

    await desktop.deleteAgentConfig(seededAgent.id);
  }
);
