import { expect, test } from '../harness/fixtures.js';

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
