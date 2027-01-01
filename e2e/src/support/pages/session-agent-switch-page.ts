import { expect, type Locator, type Page } from '@playwright/test';
import {
  SessionAgentSwitchFixture,
  type SessionAgentSwitchEvent,
} from '../fixtures/session-agent-switch-fixture.js';
import { openSidebarArchive } from './sidebar-footer.js';

export class SessionAgentSwitchPage {
  private sessionId: string | null = null;
  private turn1AssistantId: string | null = null;
  private providerATurn: SessionAgentSwitchEvent | null = null;
  private providerBTurn: SessionAgentSwitchEvent | null = null;

  constructor(
    private readonly page: Page,
    private readonly fixture: SessionAgentSwitchFixture
  ) {}

  async configureTwoProviders(): Promise<void> {
    const settings = await this.openAgentSettings();
    await this.createCustomProvider(
      settings,
      this.fixture.providerAName,
      this.fixture.providerACommandLine
    );
    await this.createCustomProvider(
      settings,
      this.fixture.providerBName,
      this.fixture.providerBCommandLine
    );
    await this.closeSettings(settings);
  }

  async startSessionOnProviderA(): Promise<void> {
    await expect(this.page.locator('#chat-prompt')).toBeEditable({ timeout: 30_000 });
    await this.selectProvider('#chat-prompt', this.fixture.providerAName);
    await this.page.locator('#chat-prompt').fill(this.fixture.initialPrompt);
    await this.page.getByRole('button', { name: /^(Send|发送)$/u }).click();
    await expect(this.page).toHaveURL(/#\/local\/sessions\/[^/?#]+(?:\?.*)?$/u, {
      timeout: 60_000,
    });
    this.sessionId = this.currentSessionId();
    await expect(
      this.page.locator('[data-assistant-turn-id]').getByText(this.fixture.providerAResponse, {
        exact: true,
      })
    ).toBeVisible({ timeout: 60_000 });
    this.providerATurn = await this.fixture.waitForProviderAComplete();
    this.turn1AssistantId = await this.page
      .locator('[data-assistant-turn-id]')
      .filter({ hasText: this.fixture.providerAResponse })
      .first()
      .getAttribute('data-assistant-turn-id');
    expect(this.turn1AssistantId).toBeTruthy();
    await this.expectAssistantTurnForkState(this.requireTurn1AssistantId(), true);
  }

  async stageAndRevertMidSessionSwitch(): Promise<void> {
    const providerBSessionsBefore = this.fixture.countProviderBSessions();
    const composerSelector = '[data-keyboard-nav="composer"]';
    await expect(this.page.locator(composerSelector)).toBeEditable({ timeout: 30_000 });
    await this.selectProvider(composerSelector, this.fixture.providerBName);
    const banner = this.page.locator('[data-agent-switch-banner]');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText(this.fixture.providerBName);
    // The focus shortcut ignores pointer events, so a click alone would pass
    // even when the shortcut is painted over Revert.
    if (await this.page.evaluate(() => matchMedia('(pointer: fine)').matches)) {
      const hint = this.page.getByTestId('composer-focus-hint');
      await expect(hint).toBeVisible();
      const bottom = await banner.evaluate((el) => el.getBoundingClientRect().bottom);
      const top = await hint.evaluate((el) => el.getBoundingClientRect().top);
      expect(top).toBeGreaterThanOrEqual(bottom);
    }
    await this.page.locator('[data-agent-switch-revert]').click();
    await expect(banner).toBeHidden();
    expect(this.fixture.hasAnyProviderBTurnPrompt()).toBe(false);
    expect(this.fixture.countProviderBSessions()).toBe(providerBSessionsBefore);
  }

  async switchAndHoldHandoverTurn(): Promise<void> {
    const composerSelector = '[data-keyboard-nav="composer"]';
    const composer = this.page.locator(composerSelector);
    await expect(composer).toBeEditable({ timeout: 30_000 });
    await this.selectProvider(composerSelector, this.fixture.providerBName);
    const banner = this.page.locator('[data-agent-switch-banner]');
    await expect(banner).toBeVisible();
    await composer.fill(this.fixture.handoverPrompt);
    await this.page.getByRole('button', { name: /^(Send|发送)$/u }).click();

    this.providerBTurn = await this.fixture.waitForProviderBHeld();
    if (!this.providerATurn) throw new Error('Provider A turn was not recorded');

    await this.fixture.expectProcessExited(this.providerATurn.pid);
    expect(this.providerBTurn.sessionId).toBeTruthy();
    expect(this.providerBTurn.sessionId).not.toBe(this.providerATurn.sessionId);
    expect(this.providerBTurn.pid).not.toBe(this.providerATurn.pid);
    this.fixture.expectSanitizedHandoverPrompt(this.providerBTurn.prompt ?? '');

    await expect(this.page.locator('[data-agent-switched-notice]')).toBeVisible({
      timeout: 30_000,
    });
    await expect(banner).toBeHidden();
    await expect(
      this.page.locator('[data-assistant-turn-id]').getByText(this.fixture.providerBPartial, {
        exact: true,
      })
    ).toBeVisible({ timeout: 30_000 });

    await this.expectAssistantTurnForkState(this.requireTurn1AssistantId(), false);
    await this.expectToolbarForkAvailable(false);
    await this.expectUserTurnsReadOnly();
  }

  async completeHandoverAndCleanup(): Promise<void> {
    this.fixture.releaseProviderB();
    await this.fixture.waitForProviderBComplete();
    await expect(
      this.page.locator('[data-assistant-turn-id]').filter({
        hasText: this.fixture.providerBComplete,
      })
    ).toBeVisible({ timeout: 60_000 });

    const turn2AssistantId = await this.page
      .locator('[data-assistant-turn-id]')
      .filter({ hasText: this.fixture.providerBComplete })
      .first()
      .getAttribute('data-assistant-turn-id');
    expect(turn2AssistantId).toBeTruthy();
    expect(turn2AssistantId).not.toBe(this.requireTurn1AssistantId());
    await this.expectAssistantTurnForkState(this.requireTurn1AssistantId(), false);
    await this.expectAssistantTurnForkState(turn2AssistantId!, true);
    await this.expectToolbarForkAvailable(true);

    await this.expectUserTurnsReadOnly();

    const sessionId = this.requireSessionId();
    await this.archiveAndDeleteCurrentSession(sessionId);
    const settings = await this.openAgentSettings();
    await this.deleteProvider(settings, this.fixture.providerAName);
    await this.deleteProvider(settings, this.fixture.providerBName);
    await this.closeSettings(settings);
    if (!this.providerBTurn) throw new Error('Provider B turn was not recorded');
    await this.fixture.expectProcessExited(this.providerBTurn.pid);
  }

  private async openAgentSettings(): Promise<Locator> {
    await this.page.getByRole('button', { name: 'Settings', exact: true }).click();
    const settings = this.page.getByRole('dialog').filter({
      has: this.page.getByRole('navigation', { name: /^(Settings|设置)$/u }),
    });
    await expect(settings).toBeVisible();
    await settings.locator('[data-settings-tab-id="agents"]').click();
    await expect(
      settings.getByRole('button', { name: /^(Add provider|添加 Provider)$/u }).first()
    ).toBeEnabled({ timeout: 60_000 });
    return settings;
  }

  private async createCustomProvider(
    settings: Locator,
    name: string,
    command: string
  ): Promise<void> {
    const addProvider = settings.getByRole('button', { name: /^(Add provider|添加 Provider)$/u });
    await addProvider.first().click();
    await this.page.getByRole('option', { name: /^(Custom command|自定义命令)$/u }).click();
    await this.page.locator('#agent-config-name').fill(name);
    await this.page.locator('#custom-acp-command').fill(command);
    await this.page.getByRole('button', { name: /^(Test command|测试命令)$/u }).click();
    await expect(this.page.getByText(/^(Ready|就绪)$/u).first()).toBeVisible({ timeout: 60_000 });
    await this.page.getByRole('button', { name: /^(Create|创建)$/u }).click();
    await expect(settings.getByText(name, { exact: true })).toBeVisible({ timeout: 30_000 });
  }

  private async closeSettings(settings: Locator): Promise<void> {
    await settings.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(settings).toBeHidden();
  }

  private async deleteProvider(settings: Locator, name: string): Promise<void> {
    const row = settings.getByText(name, { exact: true }).locator('xpath=../../../..');
    await expect(row).toBeVisible();
    const manage = row.getByRole('button', { name: /^(Manage|管理) /u });
    if ((await manage.count()) > 0) {
      await manage.click();
      await this.page.getByRole('menuitem', { name: /^(Delete|删除)$/u }).click();
    } else {
      await row.getByRole('button', { name: /^(Delete|删除)$/u }).click();
    }
    const confirmation = this.page.getByRole('alertdialog');
    await expect(confirmation).toContainText(name);
    await confirmation.getByRole('button', { name: /^(Delete|删除)$/u }).click();
    await expect(settings.getByText(name, { exact: true })).toHaveCount(0);
  }

  private async selectProvider(composerSelector: string, name: string): Promise<void> {
    await expect(this.page.locator(composerSelector)).toBeEditable({ timeout: 30_000 });
    const trigger = this.runConfigurationButton();
    if ((await trigger.getAttribute('aria-expanded')) !== 'true') {
      await trigger.click();
    }
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const agentSubmenu = this.page.getByRole('menuitem', { name: /^Agent(?:\s|$)/u });
    await expect(agentSubmenu).toBeVisible();
    await agentSubmenu.hover();
    await expect(agentSubmenu).toHaveAttribute('aria-expanded', 'true');

    const option = this.page.getByRole('menuitemradio', { name, exact: true });
    await expect(option).toBeVisible();
    await expect(option).toBeEnabled();
    const bounds = await option.boundingBox();
    if (!bounds) throw new Error(`Provider option is not rendered: ${name}`);
    await this.page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2, {
      steps: 8,
    });
    await expect(agentSubmenu).toHaveAttribute('aria-expanded', 'true');
    await option.click();
    await expect(option).toHaveAttribute('aria-checked', 'true');

    await this.page.keyboard.press('Escape');
    if (await agentSubmenu.isVisible()) {
      await this.page.keyboard.press('Escape');
    }
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  }

  private async archiveAndDeleteCurrentSession(sessionId: string): Promise<void> {
    expect(this.currentSessionId()).toBe(sessionId);
    await this.page
      .getByRole('button', { name: /^(More actions|更多操作)$/u })
      .last()
      .click();
    await this.page.getByRole('menuitem', { name: /^(Archive session|归档会话)$/u }).click();
    await expect(this.page).toHaveURL(/#\/local\/chat(?:\?.*)?$/u, { timeout: 30_000 });
    await openSidebarArchive(this.page);
    await expect(this.page).toHaveURL(/#\/local\/archive(?:\?.*)?$/u);
    const archivedRow = this.page.locator(`[data-id="archive-session:${sessionId}"]`);
    await expect(archivedRow).toBeVisible({ timeout: 30_000 });
    await archivedRow.hover();
    await this.page.getByRole('button', { name: /^(Delete permanently|永久删除)$/u }).click();
    const dialog = this.page.getByRole('dialog', {
      name: /^(Delete permanently\?|确认永久删除？)$/u,
    });
    await dialog.getByRole('button', { name: /^(Delete|删除)$/u }).click();
    await expect(archivedRow).toHaveCount(0);
  }

  private async expectUserTurnsReadOnly(): Promise<void> {
    // A wheel gesture releases follow mode. Hover alone can leave the first row under the tabs.
    await this.page.locator('[data-conversation-scroll-engine]').hover();
    await this.page.mouse.wheel(0, -1000);
    const rows = this.page.locator('[data-conversation-turn-id]');
    const first = rows.filter({ hasText: this.fixture.initialPrompt }).first();
    await expect(first).toBeInViewport({ ratio: 1 });
    for (const row of [first, rows.filter({ hasText: this.fixture.handoverPrompt }).first()]) {
      await row.hover();
      await expect(row.getByRole('button', { name: /^(Edit message|编辑消息)$/u })).toHaveCount(0);
    }
  }

  private async expectForkMenuItems(expectForkable: boolean): Promise<Locator> {
    const copyItem = this.page.getByRole('menuitem', {
      name: /^(Copy context as Markdown|复制上下文为 Markdown)/u,
    });
    const newTabItem = this.page.getByRole('menuitem', {
      name: /^(Fork to new tab|分叉到新标签页)/u,
    });
    await expect(copyItem).toBeVisible({ timeout: 15_000 });
    if (expectForkable) {
      await expect(newTabItem).toBeVisible();
    } else {
      await expect(newTabItem).toHaveCount(0);
    }
    return copyItem;
  }

  private async expectAssistantTurnForkState(
    assistantTurnId: string,
    expectForkable: boolean
  ): Promise<void> {
    const trigger = this.page
      .locator(`[data-assistant-turn-id="${assistantTurnId}"]`)
      .getByRole('button', { name: /^(Fork session|分叉会话)$/u })
      .first();
    await trigger.scrollIntoViewIfNeeded();
    await expect(trigger).toBeVisible({ timeout: 30_000 });
    await trigger.click();
    const copyItem = await this.expectForkMenuItems(expectForkable);
    await copyItem.press('Escape');
    if (await copyItem.isVisible()) {
      await this.page.locator('[data-keyboard-nav="composer"]').click({ force: true });
    }
    await expect(copyItem).toBeHidden();
  }

  private async expectToolbarForkAvailable(expectForkable: boolean): Promise<void> {
    const moreButton = this.page.getByRole('button', { name: /^(More actions|更多操作)$/u }).last();
    await moreButton.click();
    const forkSubmenu = this.page.getByRole('menuitem', { name: /^(Fork session|分叉会话)$/u });
    const archiveItem = this.page.getByRole('menuitem', {
      name: /^(Archive session|归档会话)$/u,
    });
    await expect(archiveItem).toBeVisible({ timeout: 15_000 });
    await expect(forkSubmenu).toBeVisible();
    await forkSubmenu.hover();
    if ((await forkSubmenu.getAttribute('aria-expanded')) !== 'true') {
      await forkSubmenu.click();
    }
    const copyItem = await this.expectForkMenuItems(expectForkable);
    await copyItem.press('Escape');
    if (await archiveItem.isVisible()) {
      await archiveItem.press('Escape');
    }
    if (await archiveItem.isVisible()) {
      await this.page.locator('[data-keyboard-nav="composer"]').click({ force: true });
    }
    await expect(archiveItem).toBeHidden();
  }

  private runConfigurationButton(): Locator {
    return this.page.locator(
      'button[aria-label="Run configuration"], button[aria-label="运行设置"]'
    );
  }

  private currentSessionId(): string {
    const match = /#\/local\/sessions\/([^?]+)/u.exec(this.page.url());
    if (!match?.[1]) throw new Error(`Expected a Session route, received ${this.page.url()}`);
    return decodeURIComponent(match[1]);
  }

  private requireSessionId(): string {
    if (!this.sessionId) throw new Error('Session ID was not captured');
    return this.sessionId;
  }

  private requireTurn1AssistantId(): string {
    if (!this.turn1AssistantId) throw new Error('Turn 1 assistant ID was not captured');
    return this.turn1AssistantId;
  }
}
