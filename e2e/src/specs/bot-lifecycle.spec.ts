import { expect, test } from '../harness/fixtures.js';
import { botUrlPattern, enableBotMode, openBotRoute } from '../support/pages/bot-page.js';

const CUSTOM_AGENT_NAME = 'Custom Scripted ACP Agent';
const BOT_NAME = 'Atlas Bot';
const BOT_TONE = 'Crisp and direct.';
const BOT_INSTRUCTIONS = 'Summarize risks before proposing actions.';
const UNSUPPORTED_AGENT_NOTICE =
  'Bot mode requires a Lody Agent or Pi configuration on the selected machine.';
const SPECIALIST_UNSUPPORTED_NOTICE =
  'No machine with Lody Agent or Pi available. Configure Lody Agent or Pi in Settings first.';

test(
  'enable Bot mode beta flags, filter unsupported custom ACP agents in onboarding, and collapse the sidebar Bots section',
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
    const specialistSection = desktop.page.locator('[data-sidebar-specialist-bots]');
    await expect(botNav).toBeHidden();
    await expect(specialistSection).toBeHidden();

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
    await expect(botSwitch).toBeDisabled();
    await lodyAgentSwitch.click();
    await expect(lodyAgentSwitch).toHaveAttribute('aria-checked', 'true');
    await expect(botSwitch).toBeEnabled();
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
    await onboarding.locator('[data-bot-onboarding-tone]').fill(BOT_TONE);
    await onboarding.locator('[data-bot-onboarding-instructions]').fill(BOT_INSTRUCTIONS);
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
    await expect(onboarding.locator('[data-bot-onboarding-tone]')).toHaveValue(BOT_TONE);
    await expect(onboarding.locator('[data-bot-onboarding-instructions]')).toHaveValue(
      BOT_INSTRUCTIONS
    );

    await desktop.returnHome();
    await expect(botNav).toBeVisible({ timeout: 10_000 });
    await expect(specialistSection).toBeVisible({ timeout: 10_000 });

    const collapseToggle = specialistSection.locator('[data-sidebar-specialist-bots-toggle]');
    const emptyCreateButton = specialistSection.locator('[data-sidebar-specialist-bots-empty]');
    await expect(collapseToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(emptyCreateButton).toBeVisible();
    await collapseToggle.click();
    await expect(collapseToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(emptyCreateButton).toBeHidden();
    expect(
      await desktop.page.evaluate(() =>
        localStorage.getItem('lody-sidebar-specialist-bots-collapsed')
      )
    ).toBe('1');
    await collapseToggle.click();
    await expect(collapseToggle).toHaveAttribute('aria-expanded', 'true');
    expect(
      await desktop.page.evaluate(() =>
        localStorage.getItem('lody-sidebar-specialist-bots-collapsed')
      )
    ).toBe('0');

    await specialistSection.locator('[data-sidebar-create-specialist-bot]').click();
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

    const cleanupSettings = await desktop.openSettings('about');
    await cleanupSettings.getByRole('switch', { name: 'Lody Agent', exact: true }).click();
    await expect(cleanupSettings.getByRole('switch', { name: 'Bot', exact: true })).toBeDisabled();
    await cleanupSettings.getByRole('switch', { name: 'Developer mode', exact: true }).click();
    await expect(
      cleanupSettings.getByRole('switch', { name: 'Developer mode', exact: true })
    ).toBeHidden();
    await desktop.closeSettings();
    await expect(botNav).toBeHidden();
    await expect(specialistSection).toBeHidden();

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
  async ({ desktop, startAcp }) => {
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
      tone: BOT_TONE,
      instructions: BOT_INSTRUCTIONS,
      agentConfigId: seededAgent.id,
    });
    const workItem = await desktop.seedBotWorkItem(primaryBot.id, {
      id: 'wi-bot-005',
      title: 'Preserve WorkItem across reset',
      stage: 'review',
      summary: 'Attached to the Bot across New chat.',
    });

    await openBotRoute(desktop, primaryBot.id);
    const topBar = desktop.page.getByTestId('bot-session-top-bar');
    await expect(topBar).toContainText(BOT_NAME, { timeout: 15_000 });
    const workItemCard = desktop.page
      .getByTestId('bot-task-board')
      .locator(`[data-project-task-card="${workItem.id}"]`);
    await expect(workItemCard).toBeVisible({ timeout: 15_000 });
    await expect(workItemCard).toContainText('Preserve WorkItem across reset');

    const updatedName = 'Nova Bot';
    const updatedTone = 'Warm and concise.';
    const updatedInstructions = 'List owners before next steps.';
    const settings = await desktop.openSettings('bot');
    const botSettings = settings.getByTestId('bot-settings');
    await expect(botSettings).toBeVisible({ timeout: 10_000 });
    await botSettings.locator('[data-bot-settings-name-input]').fill(updatedName);
    await botSettings.locator('[data-bot-settings-tone-input]').fill(updatedTone);
    await botSettings.locator('[data-bot-settings-instructions-input]').fill(updatedInstructions);
    const saveButton = botSettings.locator('[data-bot-settings-save]');
    await expect(saveButton).toBeEnabled();
    await saveButton.click();
    await expect(saveButton).toBeDisabled({ timeout: 10_000 });
    await settings.locator('[data-bot-settings-open]').click();
    await expect(settings).toBeHidden({ timeout: 10_000 });

    await expect(topBar).toContainText(updatedName, { timeout: 10_000 });
    const primaryNav = desktop.page.getByRole('button', { name: updatedName, exact: true }).first();
    await expect(primaryNav).toBeVisible({ timeout: 10_000 });
    await expect
      .poll(async () => {
        const state = await desktop.getBridgeState();
        return state.bots.find((bot) => bot.id === primaryBot.id) ?? null;
      })
      .toMatchObject({
        name: updatedName,
        tone: updatedTone,
        instructions: updatedInstructions,
      });

    const specialistBot = await desktop.seedBot({
      kind: 'specialist',
      name: 'Release Bot',
      visibility: 'private',
      agentConfigId: seededAgent.id,
    });
    const specialistRow = desktop.page.locator(
      `[data-sidebar-specialist-bot-row="${specialistBot.id}"]`
    );
    await expect(specialistRow).toBeVisible({ timeout: 10_000 });
    await specialistRow.click();
    await expect(desktop.page).toHaveURL(botUrlPattern(specialistBot.id), { timeout: 15_000 });
    await expect(topBar).toContainText('Release Bot', { timeout: 10_000 });

    await primaryNav.click();
    await expect(desktop.page).toHaveURL(botUrlPattern(primaryBot.id), { timeout: 15_000 });
    await expect(topBar).toContainText(updatedName, { timeout: 10_000 });

    await desktop.page.locator('[data-bot-topbar-new-chat]').click();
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
    await expect(workItemCard).toBeVisible({ timeout: 15_000 });

    await desktop.deleteAgentConfig(seededAgent.id);
  }
);
