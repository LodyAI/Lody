import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '../harness/fixtures.js';
import {
  botHeaderIdentity,
  botHeaderNewChatButton,
  botNavigationRow,
  botUrlPattern,
  enableBotMode,
  expandBotTaskBoardDone,
  expectBotHeaderName,
  navigationSection,
  openBotRoute,
  openBotSidePanel,
} from '../support/pages/bot-page.js';

const CUSTOM_AGENT_NAME = 'Custom Scripted ACP Agent';
const BOT_NAME = 'Atlas Bot';
const BOT_SOUL = '# Atlas Bot\n\nCrisp and direct. Summarize risks before proposing actions.';
const UNSUPPORTED_AGENT_NOTICE =
  'Bot mode requires a Lody Agent configuration on the selected machine.';
const SPECIALIST_UNSUPPORTED_NOTICE =
  'No machine with Lody Agent available. Configure Lody Agent in Settings first.';

test(
  'enable Bot mode beta flags, filter unsupported custom ACP agents in onboarding, and switch between the Bot and Session lists',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-BOT-001'],
  },
  async ({ desktop, startAcp }) => {
    const acp = await startAcp({ capabilities: { systemPrompt: true } });
    const seededAgent = await desktop.seedAgent({
      name: CUSTOM_AGENT_NAME,
      server: acp,
      select: false,
    });
    await expect
      .poll(
        async () =>
          await desktop.page.evaluate(
            (id) =>
              window.__LODY_E2E_BRIDGE__?.getState().agentConfigs.some((cfg) => cfg.id === id) ??
              false,
            seededAgent.id
          ),
        { timeout: 15_000, intervals: [50, 100, 200] }
      )
      .toBe(true);

    const botNav = desktop.page.getByRole('button', { name: 'Bot', exact: true });
    const createButton = desktop.page.locator('[data-rail-create]');
    await expect(botNav).toBeHidden();

    const settings = await desktop.openSettings('about');
    await expect(settings.locator('[data-settings-tab-id="bot"]')).toHaveCount(0);
    await settings.getByRole('button', { name: 'Open Source Licenses', exact: true }).dblclick();

    const developerModeSwitch = settings.getByRole('switch', {
      name: 'Developer mode',
      exact: true,
    });
    await expect(developerModeSwitch).toBeVisible({ timeout: 10_000 });
    await developerModeSwitch.click();
    await expect(developerModeSwitch).toHaveAttribute('aria-checked', 'true');

    const botSwitch = settings.getByRole('switch', { name: 'Bot', exact: true });
    const lodyAgentSwitch = settings.getByRole('switch', { name: 'Lody Agent', exact: true });
    await expect(botSwitch).toBeEnabled();
    await expect(botSwitch).toHaveAttribute('aria-checked', 'false');
    await lodyAgentSwitch.click();
    await expect(lodyAgentSwitch).toHaveAttribute('aria-checked', 'true');
    await expect(botSwitch).toHaveAttribute('aria-checked', 'false');
    await expect(settings.locator('[data-settings-tab-id="bot"]')).toHaveCount(0);
    await botSwitch.click();
    await expect(botSwitch).toHaveAttribute('aria-checked', 'true');

    const botTab = settings.locator('[data-settings-tab-id="bot"]');
    await expect(botTab).toBeVisible({ timeout: 10_000 });
    await botTab.click();
    const botSettings = settings.getByTestId('bot-settings');
    await expect(botSettings).toBeVisible({ timeout: 10_000 });
    await botSettings.locator('[data-bot-settings-setup]').click();
    await expect(settings).toBeHidden({ timeout: 10_000 });
    await expect(desktop.page).toHaveURL(/#\/local\/bots\/new(?:\?.*)?$/u, { timeout: 15_000 });

    const onboarding = desktop.page.getByTestId('bot-onboarding');
    await expect(onboarding).toBeVisible({ timeout: 15_000 });
    await onboarding.locator('[data-bot-onboarding-name-btn]').click();
    const nameInput = onboarding.locator('[data-bot-onboarding-name-input]');
    await expect(nameInput).toBeVisible();
    await nameInput.fill(BOT_NAME);
    await nameInput.press('Enter');
    await expect(onboarding.locator('[data-bot-onboarding-name-btn]')).toContainText(BOT_NAME);
    await onboarding.locator('[data-bot-onboarding-soul]').fill(BOT_SOUL);
    await onboarding.locator('[data-bot-onboarding-next]').click();

    await expect(
      onboarding.locator(
        `[data-bot-onboarding-machines] [data-bot-machine-id="${seededAgent.machineId}"]`
      )
    ).toBeVisible({ timeout: 15_000 });
    await expect(onboarding.locator('[data-bot-onboarding-agents]')).toHaveCount(0);
    await expect(onboarding.getByText(CUSTOM_AGENT_NAME)).toHaveCount(0);
    await expect(onboarding.getByText(UNSUPPORTED_AGENT_NOTICE, { exact: true })).toBeVisible();
    await expect(onboarding.locator('[data-bot-onboarding-start]')).toBeDisabled();

    await onboarding.locator('[data-bot-onboarding-back]').click();
    await expect(onboarding.locator('[data-bot-onboarding-name-btn]')).toContainText(BOT_NAME);
    await expect(onboarding.locator('[data-bot-onboarding-soul]')).toHaveValue(BOT_SOUL);

    await desktop.returnHome();
    await expect(botNav).toBeVisible({ timeout: 10_000 });

    // The rail keeps both lists one click away; without a Bot its list leads to creating one.
    const sessionNewChatButton = desktop.page
      .locator('[data-rail-list="session"]')
      .getByRole('button', { name: 'New chat', exact: true });
    await botNav.click();
    await expect(desktop.page).toHaveURL(/#\/local\/bots\/new(?:\?.*)?$/u, { timeout: 15_000 });
    await expect(desktop.page.locator('[data-bot-navigation-empty]')).toBeVisible();
    await expect(sessionNewChatButton).toHaveCount(0);
    await expect(createButton).toBeVisible();
    await navigationSection(desktop.page, 'session').click();
    await expect(sessionNewChatButton).toBeVisible({ timeout: 10_000 });
    await createButton.click();
    await expect(desktop.page.getByRole('menuitem', { name: 'New chat' })).toBeVisible();
    await desktop.page.keyboard.press('Escape');
    await expect(desktop.page.locator('[data-bot-navigation-empty]')).toBeHidden();

    const cleanupSettings = await desktop.openSettings('about');
    await cleanupSettings.getByRole('switch', { name: 'Lody Agent', exact: true }).click();
    await expect(cleanupSettings.getByRole('switch', { name: 'Bot', exact: true })).toBeEnabled();
    await expect(cleanupSettings.getByRole('switch', { name: 'Bot', exact: true })).toHaveAttribute(
      'aria-checked',
      'true'
    );
    await cleanupSettings.getByRole('switch', { name: 'Bot', exact: true }).click();
    await expect(cleanupSettings.getByRole('switch', { name: 'Bot', exact: true })).toHaveAttribute(
      'aria-checked',
      'false'
    );
    await cleanupSettings.getByRole('switch', { name: 'Developer mode', exact: true }).click();
    await expect(
      cleanupSettings.getByRole('switch', { name: 'Developer mode', exact: true })
    ).toBeHidden();
    await desktop.closeSettings();
    await expect(botNav).toBeHidden();

    await desktop.page.evaluate(
      async (id) => await window.__LODY_E2E_BRIDGE__?.deleteAgentConfig(id),
      seededAgent.id
    );
  }
);

test(
  'visit a Bot conversation, edit Bot settings, switch to a Specialist Bot, and reset conversation while preserving WorkItem identity',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-BOT-005'],
  },
  async ({ desktop, harness, startAcp }) => {
    const acp = await startAcp({ capabilities: { systemPrompt: true } });
    const seededAgent = await desktop.seedAgent({
      name: CUSTOM_AGENT_NAME,
      server: acp,
      select: false,
    });
    await desktop.waitForAgentConfig(seededAgent.id);
    await enableBotMode(desktop);

    const primaryBot = await desktop.seedBot({
      kind: 'primary',
      name: BOT_NAME,
      soul: BOT_SOUL,
      agentConfigId: seededAgent.id,
    });
    await expect
      .poll(
        async () => {
          const state = await desktop.getBridgeState();
          return state.bots.find((bot) => bot.id === primaryBot.id)?.memory ?? null;
        },
        { timeout: 15_000, intervals: [50, 100, 200] }
      )
      .toEqual({ providerId: 'lody-memory', memoryId: expect.any(String) });
    const bridgeState = await desktop.getBridgeState();
    const workspaceId = bridgeState.workspaceId;
    expect(workspaceId).toBeTruthy();
    if (!workspaceId) throw new Error('Expected active workspaceId on E2E bridge state');
    const memoryId = bridgeState.bots.find((bot) => bot.id === primaryBot.id)?.memory?.memoryId;
    expect(memoryId).toBeTruthy();
    if (!memoryId) throw new Error('Expected Lody Memory binding on seeded primary Bot');
    const dataDir = harness.dataDir;
    expect(dataDir).toBeTruthy();
    if (!dataDir) throw new Error('Expected isolated Lody data directory on ElectronHarness');
    const workItem = await desktop.seedBotWorkItem(primaryBot.id, {
      id: 'wi-bot-005',
      title: 'Preserve WorkItem across reset',
      stage: 'review',
      summary: 'Attached to the Bot across New chat.',
    });

    await openBotRoute(desktop, primaryBot.id);
    const headerIdentity = botHeaderIdentity(desktop.page);
    await expectBotHeaderName(desktop.page, BOT_NAME);
    await openBotSidePanel(desktop.page);
    await expandBotTaskBoardDone(desktop.page);
    const workItemCard = desktop.page
      .getByTestId('bot-task-board')
      .locator(`[data-project-task-card="${workItem.id}"]`);
    await expect(workItemCard).toBeVisible({ timeout: 15_000 });
    await expect(workItemCard).toContainText('Preserve WorkItem across reset');

    const updatedName = 'Nova Bot';
    const updatedSoul = '# Nova Bot\n\nWarm and concise. List owners before next steps.';
    const settings = await desktop.openSettings('bot');
    const botSettings = settings.getByTestId('bot-settings');
    await expect(botSettings).toBeVisible({ timeout: 10_000 });
    // Child task permissions default to Bypass and persist Ask toggle.
    const bypassBtn = botSettings.locator('[data-bot-settings-child-perm-bypass]');
    const askBtn = botSettings.locator('[data-bot-settings-child-perm-ask]');
    await expect(bypassBtn).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 });
    await askBtn.click();
    await expect(askBtn).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 });
    await bypassBtn.click();
    await expect(bypassBtn).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 });
    const soulInput = botSettings.locator('[data-bot-settings-soul-input]');
    await expect(soulInput).toBeEnabled({ timeout: 15_000 });
    await expect(soulInput).toHaveValue(BOT_SOUL, { timeout: 15_000 });
    await botSettings.locator('[data-bot-settings-name-input]').fill(updatedName);
    await soulInput.fill(updatedSoul);
    const saveButton = botSettings.locator('[data-bot-settings-save]');
    await expect(saveButton).toBeEnabled();
    await saveButton.click();
    await expect(saveButton).toBeDisabled({ timeout: 10_000 });
    await expect
      .poll(
        async () => {
          const state = await desktop.getBridgeState();
          return state.bots.find((bot) => bot.id === primaryBot.id) ?? null;
        },
        { timeout: 15_000, intervals: [50, 100, 200] }
      )
      .toMatchObject({
        name: updatedName,
        memory: { providerId: 'lody-memory', memoryId },
      });
    const soulPath = join(dataDir, 'memories', workspaceId, memoryId, 'SOUL.md');
    await expect
      .poll(() => readFileSync(soulPath, 'utf8'), { timeout: 15_000, intervals: [50, 100, 200] })
      .toBe(updatedSoul);
    await settings.locator('[data-bot-settings-open]').click();
    await expect(settings).toBeHidden({ timeout: 10_000 });

    await expect(headerIdentity).toContainText(updatedName, { timeout: 10_000 });
    const primaryNav = botNavigationRow(desktop.page, primaryBot.id);
    await expect(primaryNav).toContainText(updatedName, { timeout: 10_000 });

    await desktop.page.locator('[data-sidebar-specialist-bots-empty]').click();
    const specialistDialog = desktop.page.getByTestId('specialist-bot-dialog');
    await expect(specialistDialog).toBeVisible({ timeout: 10_000 });
    await specialistDialog.locator('[data-specialist-name-input]').fill('Release Bot');
    await specialistDialog.locator('[data-specialist-wizard-next]').click();
    await specialistDialog.locator('[data-specialist-wizard-next]').click();
    await expect(
      specialistDialog.getByText(SPECIALIST_UNSUPPORTED_NOTICE, { exact: true })
    ).toBeVisible();
    await expect(specialistDialog.locator('[data-specialist-submit-btn]')).toBeDisabled();
    await specialistDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(specialistDialog).toBeHidden({ timeout: 10_000 });

    const specialistBot = await desktop.seedBot({
      kind: 'specialist',
      name: 'Release Bot',
      visibility: 'private',
      agentConfigId: seededAgent.id,
    });
    const specialistRow = botNavigationRow(desktop.page, specialistBot.id);
    await expect(specialistRow).toBeVisible({ timeout: 10_000 });
    await specialistRow.click();
    await expect(desktop.page).toHaveURL(botUrlPattern(specialistBot.id), { timeout: 15_000 });
    await expect(headerIdentity).toContainText('Release Bot', { timeout: 10_000 });

    await primaryNav.click();
    await expect(desktop.page).toHaveURL(botUrlPattern(primaryBot.id), { timeout: 15_000 });
    await expect(headerIdentity).toContainText(updatedName, { timeout: 10_000 });

    await expect(botHeaderNewChatButton(desktop.page)).toHaveCount(0);
    const resetSettings = await desktop.openSettings('bot');
    await resetSettings.locator('[data-bot-settings-new-chat]').click();
    await expect(resetSettings).toBeHidden();
    await expect
      .poll(
        async () => {
          const state = await desktop.getBridgeState();
          return state.bots.find((bot) => bot.id === primaryBot.id)?.activeSessionId ?? null;
        },
        { timeout: 15_000, intervals: [50, 100, 200] }
      )
      .not.toBe(primaryBot.activeSessionId);

    const updatedPrimary = (await desktop.getBridgeState()).bots.find(
      (bot) => bot.id === primaryBot.id
    );
    expect(updatedPrimary?.activeSessionId).toBeTruthy();
    expect(updatedPrimary?.activeSessionId).not.toBe(primaryBot.activeSessionId);
    expect(updatedPrimary?.name).toBe(updatedName);
    await expect(desktop.page).toHaveURL(botUrlPattern(primaryBot.id), { timeout: 10_000 });
    await openBotSidePanel(desktop.page);
    await expandBotTaskBoardDone(desktop.page);
    await expect(workItemCard).toBeVisible({ timeout: 15_000 });

    await desktop.deleteAgentConfig(seededAgent.id);
  }
);
