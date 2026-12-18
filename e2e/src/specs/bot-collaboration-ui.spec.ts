import { expect, test } from '../harness/fixtures.js';
import { enableBotMode, globalInboxAlertTrigger, openBotRoute } from '../support/pages/bot-page.js';

const COLLEAGUE_USER_ID = 'user-colleague-1';
const COLLEAGUE_SPECIALIST_NAME = 'Release Helper';
const COLLEAGUE_SPECIALIST_DESC = 'Handles release checklists.';
const COLLEAGUE_PRIMARY_NAME = 'Alice Bot';
const SHARED_PRIVACY_NOTE = 'Your chat history with this Bot is isolated and visible only to you.';
const OUTGOING_REQUEST_ID = 'req-out-004';
const INCOMING_REQUEST_ID = 'req-in-004';

test(
  'review Team Bots isolation and decline an incoming cross-member Bot collaboration request',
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
      createSession: false,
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

    const teamBotsSection = desktop.page.locator('[data-sidebar-shared-bots]');
    await expect(teamBotsSection).toBeVisible({ timeout: 10_000 });
    await expect(teamBotsSection).toContainText('Team Bots');
    const sharedRow = teamBotsSection.locator(
      `[data-sidebar-shared-bot-row="${colleagueSpecialist.id}"]`
    );
    await expect(sharedRow).toBeVisible({ timeout: 10_000 });
    await expect(teamBotsSection.locator('[data-sidebar-edit-specialist-bot]')).toHaveCount(0);

    await sharedRow.click();
    const sharedIntro = desktop.page.getByTestId('shared-bot-intro');
    await expect(sharedIntro).toBeVisible({ timeout: 15_000 });
    await expect(sharedIntro).toContainText(COLLEAGUE_SPECIALIST_NAME);
    await expect(sharedIntro).toContainText(COLLEAGUE_SPECIALIST_DESC);
    await expect(sharedIntro).toContainText(SHARED_PRIVACY_NOTE);
    await expect(sharedIntro.locator('[data-shared-bot-start-chat]')).toBeVisible();
    await expect(sharedIntro.locator('[data-bot-topbar-settings]')).toHaveCount(0);

    await openBotRoute(desktop, colleaguePrimary.id);
    await expect(desktop.page.getByTestId('bot-primary-direct-chat-blocked')).toBeVisible({
      timeout: 15_000,
    });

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

    const collabSection = desktop.page.locator('[data-bot-task-board-collab]');
    const outgoingCard = collabSection.locator(
      `[data-bot-task-board-collab-id="${OUTGOING_REQUEST_ID}"]`
    );
    await expect(outgoingCard).toBeVisible({ timeout: 15_000 });
    await expect(outgoingCard).toHaveAttribute('data-bot-task-board-collab-direction', 'outgoing');
    await expect(outgoingCard).toHaveAttribute('data-bot-task-board-collab-status', 'running');

    const approvalCard = desktop.page.locator(
      `[data-testid="bot-collab-approval-banner"] [data-testid="bot-collab-approval-card"][data-request-id="${INCOMING_REQUEST_ID}"]`
    );
    await expect(approvalCard).toBeVisible({ timeout: 15_000 });
    await expect(approvalCard).toHaveAttribute('data-request-status', 'pending');
    await expect(globalInboxAlertTrigger(desktop.page)).toBeVisible({ timeout: 15_000 });

    await approvalCard.getByRole('button', { name: 'Decline', exact: true }).click();
    await expect(approvalCard).toHaveCount(0, { timeout: 15_000 });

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
    await expect(globalInboxAlertTrigger(desktop.page)).toHaveCount(0, { timeout: 15_000 });

    await desktop.deleteAgentConfig(seededAgent.id);
  }
);
