import { expect, type Locator, type Page } from '@playwright/test';
import type {
  E2eBridgeState,
  ElectronHarness,
  ElectronLaunchOptions,
  SeedBotCollabRequestInput,
  SeedBotInput,
  SeedBotResult,
  SeedBotWorkItemInput,
} from '../support/electron-harness.js';
import { openSidebarArchive } from '../support/pages/sidebar-footer.js';
import type { ScriptedAcpServer } from './scripted-acp-server.js';

export type SeededAgent = {
  id: string;
  machineId: string;
  name: string;
};

export type SeededProject = {
  localProjectId: string;
  name: string;
  rootPath: string;
  machineId: string;
};

/**
 * Unified, deterministic desktop Page Object backed by `window.__LODY_E2E_BRIDGE__`
 * and product-owned `data-testid` anchors.
 */
export class DesktopApp {
  readonly seededAgentIds: string[] = [];

  constructor(readonly harness: ElectronHarness) {}

  get page(): Page {
    if (!this.harness.page) throw new Error('Desktop page is not available');
    return this.harness.page;
  }

  get app() {
    if (!this.harness.app) throw new Error('Electron application is not running');
    return this.harness.app;
  }

  get landingComposer(): Locator {
    return this.page.locator('#chat-prompt');
  }

  get composer(): Locator {
    return this.page.locator('#chat-prompt, [data-keyboard-nav="composer"]').first();
  }

  get sendButton(): Locator {
    return this.page.getByTestId('composer-send');
  }

  get stopButton(): Locator {
    return this.page.getByTestId('composer-stop');
  }

  get runConfigTrigger(): Locator {
    return this.page.getByTestId('run-config-trigger');
  }

  async waitForWorkspaceReady(timeoutMs = 30_000): Promise<void> {
    this.harness.assertHealthy();
    await expect(this.composer).toBeEditable({ timeout: timeoutMs });
    await expect
      .poll(
        async () => {
          this.harness.assertHealthy();
          const boundary = await this.harness.checkErrorBoundary();
          if (boundary) throw new Error(`ErrorBoundary rendered during boot: ${boundary}`);
          return await this.page.evaluate(async () => {
            const bridge = window.__LODY_E2E_BRIDGE__;
            if (!bridge?.getState().runtimeReady) return false;
            return bridge.isAgentStoreReady ? await bridge.isAgentStoreReady() : true;
          });
        },
        { timeout: timeoutMs, intervals: [100, 200, 500] }
      )
      .toBe(true);
  }

  async seedAgent(options: {
    name?: string;
    server: ScriptedAcpServer;
    variant?: string;
    env?: Record<string, string>;
    prompt?: string;
    description?: string;
    select?: boolean;
  }): Promise<SeededAgent> {
    const name = options.name ?? 'Scripted E2E Agent';
    const spec = options.server.commandSpec(options.variant ?? 'default');
    const seeded = await this.page.evaluate(
      async (input) => {
        const bridge = window.__LODY_E2E_BRIDGE__;
        if (!bridge) throw new Error('window.__LODY_E2E_BRIDGE__ is not mounted');
        return await bridge.seedCustomAgent(input);
      },
      {
        name,
        command: spec.command,
        args: spec.args,
        env: options.env ?? {},
        prompt: options.prompt ?? '',
        description: options.description,
      }
    );
    this.seededAgentIds.push(seeded.id);
    if (options.select !== false) {
      await this.selectAgent(seeded.id, seeded.name);
    }
    return seeded;
  }

  async waitForAgentConfig(agentConfigId: string, timeoutMs = 15_000): Promise<void> {
    await expect
      .poll(
        async () =>
          await this.page.evaluate(
            (id) =>
              window.__LODY_E2E_BRIDGE__?.getState().agentConfigs.some((cfg) => cfg.id === id) ??
              false,
            agentConfigId
          ),
        { timeout: timeoutMs, intervals: [50, 100, 200] }
      )
      .toBe(true);
  }

  async deleteAgentConfig(agentConfigId: string): Promise<void> {
    await this.page.evaluate(
      async (id) => await window.__LODY_E2E_BRIDGE__?.deleteAgentConfig(id),
      agentConfigId
    );
  }

  async getBridgeState(): Promise<E2eBridgeState> {
    return await this.page.evaluate(() => {
      const bridge = window.__LODY_E2E_BRIDGE__;
      if (!bridge) throw new Error('window.__LODY_E2E_BRIDGE__ is not mounted');
      return bridge.getState();
    });
  }

  async seedBot(input: SeedBotInput): Promise<SeedBotResult> {
    const seeded = await this.page.evaluate(async (payload) => {
      const bridge = window.__LODY_E2E_BRIDGE__;
      if (!bridge) throw new Error('window.__LODY_E2E_BRIDGE__ is not mounted');
      return await bridge.seedBot(payload);
    }, input);
    await expect
      .poll(
        async () =>
          await this.page.evaluate(
            (id) =>
              window.__LODY_E2E_BRIDGE__?.getState().bots.some((bot) => bot.id === id) ?? false,
            seeded.id
          ),
        { timeout: 15_000, intervals: [50, 100, 200] }
      )
      .toBe(true);
    return seeded;
  }

  async seedBotWorkItem(
    botId: string,
    workItem: SeedBotWorkItemInput
  ): Promise<{ id: string; botId: string }> {
    return await this.page.evaluate(
      async ({ targetBotId, payload }) => {
        const bridge = window.__LODY_E2E_BRIDGE__;
        if (!bridge) throw new Error('window.__LODY_E2E_BRIDGE__ is not mounted');
        return await bridge.seedBotWorkItem(targetBotId, payload);
      },
      { targetBotId: botId, payload: workItem }
    );
  }

  async seedBotCollabRequest(
    request: SeedBotCollabRequestInput
  ): Promise<{ id: string; toBotId: string }> {
    return await this.page.evaluate(async (payload) => {
      const bridge = window.__LODY_E2E_BRIDGE__;
      if (!bridge) throw new Error('window.__LODY_E2E_BRIDGE__ is not mounted');
      return await bridge.seedBotCollabRequest(payload);
    }, request);
  }

  async navigate(to: string, params?: Record<string, string>): Promise<void> {
    await this.page.evaluate(
      async ({ path, routeParams }) => {
        const bridge = window.__LODY_E2E_BRIDGE__;
        if (!bridge) throw new Error('window.__LODY_E2E_BRIDGE__ is not mounted');
        await bridge.navigate(path, routeParams);
      },
      { path: to, routeParams: params }
    );
  }

  async seedProject(rootPath: string, options: { select?: boolean } = {}): Promise<SeededProject> {
    const seeded = await this.page.evaluate(async (dirPath) => {
      const bridge = window.__LODY_E2E_BRIDGE__;
      if (!bridge) throw new Error('window.__LODY_E2E_BRIDGE__ is not mounted');
      return await bridge.addLocalProject(dirPath);
    }, rootPath);
    await expect
      .poll(
        async () =>
          await this.page.evaluate(
            (id) =>
              window.__LODY_E2E_BRIDGE__?.getState().localProjects.some((p) => p.id === id) ??
              false,
            seeded.localProjectId
          ),
        { timeout: 15_000, intervals: [50, 100, 200] }
      )
      .toBe(true);
    if (options.select) {
      await this.selectProject(seeded.name);
    }
    return seeded;
  }

  async selectAgent(agentIdOrName: string, expectedLabel?: string): Promise<void> {
    const trigger = this.runConfigTrigger;
    await expect(trigger).toBeVisible({ timeout: 20_000 });

    const currentAgentId = await trigger.getAttribute('data-agent-config-id');
    if (currentAgentId === agentIdOrName) return;

    await trigger.click();
    const agentSubmenuTrigger = this.page.getByTestId('run-config-agent-trigger');
    await expect(agentSubmenuTrigger).toBeVisible({ timeout: 10_000 });
    await agentSubmenuTrigger.hover();
    await agentSubmenuTrigger.click().catch(() => undefined);

    const byId = this.page.locator(
      `[data-testid="chat-agent-option"][data-agent-config-id="${agentIdOrName}"]`
    );
    const byName = this.page.locator('[data-testid="chat-agent-option"]', {
      hasText: expectedLabel ?? agentIdOrName,
    });
    const option = byId.or(byName).first();
    await expect(option).toBeVisible({ timeout: 10_000 });
    await option.click();
    const openMenus = this.page.getByRole('menu');
    for (let i = 0; i < 4 && (await openMenus.count()) > 0; i++) {
      await this.page.keyboard.press('Escape');
    }

    // Cloud mode renders an icon-only run-config trigger (empty textContent)
    // while always reflecting the selected agent via data-agent-config-id.
    await expect
      .poll(
        async () =>
          (await trigger.getAttribute('data-agent-config-id')) === agentIdOrName ||
          ((await trigger.textContent()) ?? '').includes(expectedLabel ?? agentIdOrName),
        { timeout: 10_000, intervals: [50, 100] }
      )
      .toBe(true);
  }

  async selectProject(projectName: string): Promise<void> {
    const selected = this.page.getByRole('button', { name: projectName, exact: true });
    if (await selected.isVisible().catch(() => false)) return;
    const picker = this.page
      .locator('[data-unified-project-row] button[aria-haspopup="menu"]')
      .or(this.page.getByRole('button', { name: /^(Select a project|选择项目)$/u }))
      .first();
    await expect(picker).toBeVisible({ timeout: 15_000 });
    await picker.click();
    const search = this.page.getByPlaceholder(/^(Search projects|搜索项目)$/u);
    const item = this.page
      .getByRole('menuitemradio', { name: projectName, exact: true })
      .or(this.page.getByRole('menuitem', { name: projectName, exact: true }))
      .first();
    await expect(search.or(item).first()).toBeVisible({ timeout: 10_000 });
    if (await search.isVisible().catch(() => false)) {
      await search.fill(projectName);
    }
    await expect(item).toBeVisible({ timeout: 10_000 });
    await item.click();
    await expect(selected).toBeVisible({ timeout: 10_000 });
  }

  async sendPrompt(text: string): Promise<void> {
    this.harness.assertHealthy();
    await expect(this.composer).toBeEditable({ timeout: 20_000 });
    await this.composer.fill(text);
    await expect(this.sendButton).toBeEnabled({ timeout: 10_000 });
    await this.sendButton.click();
  }

  async stopAgent(): Promise<void> {
    await expect(this.stopButton).toBeVisible({ timeout: 20_000 });
    await this.stopButton.click();
  }

  async openSettings(tabId?: string): Promise<Locator> {
    const settingsButton = this.page.getByRole('button', { name: /^(Settings|设置)$/u }).first();
    const workspace = this.page.locator('[data-navigation-rail-item="workspace"]');
    await settingsButton.or(workspace).first().waitFor({ state: 'visible' });
    if (await workspace.isVisible()) {
      await workspace.click();
      await this.page.locator('[data-rail-workspace-settings]').click();
    } else {
      await settingsButton.click();
    }
    const dialog = this.page
      .getByRole('dialog')
      .filter({ has: this.page.getByRole('navigation', { name: /^(Settings|设置)$/u }) });
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    if (tabId) {
      await dialog.locator(`[data-settings-tab-id="${tabId}"]`).click();
    }
    return dialog;
  }

  async closeSettings(): Promise<void> {
    await this.page.evaluate(() => window.__LODY_E2E_BRIDGE__?.closeOverlays());
    const dialog = this.page
      .getByRole('dialog')
      .filter({ has: this.page.getByRole('navigation', { name: /^(Settings|设置)$/u }) });
    if (await dialog.isVisible().catch(() => false)) {
      await this.page.keyboard.press('Escape');
      await expect(dialog).toBeHidden({ timeout: 10_000 });
    }
  }

  async returnHome(): Promise<void> {
    const newChat = this.page
      .getByRole('link', { name: /^(New chat|新建对话)$/u })
      .or(this.page.getByRole('button', { name: /^(New chat|新建对话)$/u }))
      .first();
    if (await newChat.isVisible().catch(() => false)) {
      await newChat.click();
    } else {
      await this.page.evaluate(async () => {
        await window.__LODY_E2E_BRIDGE__?.navigate('/');
      });
    }
    await expect(this.composer).toBeEditable({ timeout: 20_000 });
  }

  async openMoreActions(): Promise<void> {
    const moreActions = this.page
      .getByRole('button', { name: /^(More actions|更多操作)$/u })
      .last();
    await expect(moreActions).toBeVisible({ timeout: 15_000 });
    await moreActions.click();
  }

  async archiveCurrentSession(): Promise<string | null> {
    const match = /#\/[^/]+\/sessions\/([^?]+)/u.exec(this.page.url());
    const sessionId = match?.[1] ? decodeURIComponent(match[1]) : null;
    await this.openMoreActions();
    const archiveItem = this.page.getByRole('menuitem', {
      name: /^(Archive session|归档会话|Archive|归档)$/u,
    });
    await expect(archiveItem).toBeVisible({ timeout: 10_000 });
    await archiveItem.click();
    return sessionId;
  }

  async openArchive(): Promise<void> {
    await openSidebarArchive(this.page);
    await expect(this.page).toHaveURL(/#\/[^/]+\/archive(?:\?.*)?$/u, { timeout: 15_000 });
  }

  async deleteArchivedSessionPermanently(sessionId?: string | null): Promise<void> {
    const row = sessionId
      ? this.page.locator(`[data-id="archive-session:${sessionId}"]`)
      : this.page.locator('[data-id^="archive-session:"]').first();
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.hover();
    const scopedDeleteBtn = row.getByRole('button', {
      name: /^(Delete permanently|永久删除)$/u,
    });
    const deleteBtn = scopedDeleteBtn
      .or(this.page.getByRole('button', { name: /^(Delete permanently|永久删除)$/u }))
      .first();
    await expect(deleteBtn).toBeVisible({ timeout: 15_000 });
    await deleteBtn.click();
    const confirmDialog = this.page.getByRole('dialog', {
      name: /^(Delete permanently\?|确认永久删除？)$/u,
    });
    await expect(confirmDialog).toBeVisible({ timeout: 10_000 });
    await confirmDialog
      .getByRole('button', { name: /^(Delete|Delete permanently|删除|永久删除)$/u })
      .click();
    await expect(row).toHaveCount(0, { timeout: 15_000 });
  }

  async expectSessionIdle(): Promise<void> {
    await expect(this.stopButton).toBeHidden({ timeout: 20_000 });
    await expect(this.page.getByLabel(/^(Pending messages|待发送消息)/u)).toHaveCount(0, {
      timeout: 20_000,
    });
  }

  async restart(options: Partial<ElectronLaunchOptions> = {}): Promise<void> {
    const root = this.harness.getIsolatedRoot();
    await this.harness.close({ preserveRoot: true });
    await this.harness.launch({
      reuseRoot: root,
      forceOnboarding: false,
      ...options,
    });
    await this.waitForWorkspaceReady();
  }

  async killAndRestart(options: Partial<ElectronLaunchOptions> = {}): Promise<void> {
    const root = this.harness.getIsolatedRoot();
    await this.harness.killProcessTree();
    await this.harness.launch({
      reuseRoot: root,
      forceOnboarding: false,
      ...options,
    });
    await this.waitForWorkspaceReady();
  }

  async resetForWarmReuse(): Promise<void> {
    const idsToDelete = this.seededAgentIds.splice(0);
    await this.page.evaluate(async (deleteAgentIds) => {
      await window.__LODY_E2E_BRIDGE__?.resetForWarmReuse({ deleteAgentIds });
    }, idsToDelete);
    await this.waitForWorkspaceReady();
  }
}
