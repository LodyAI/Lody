import { expect, type Locator, type Page } from '@playwright/test';
import { type McpCatalogAcpEvent, McpCatalogFixture } from '../fixtures/mcp-catalog-fixture.js';
import { openSidebarArchive } from './sidebar-footer.js';

const RESPONSE_TEXT = 'Synthetic MCP selection received.';

export class McpCatalogPage {
  constructor(
    private readonly page: Page,
    private readonly fixture: McpCatalogFixture
  ) {}

  async configureCustomAgent(): Promise<void> {
    const settings = await this.openSettings();
    await settings.getByRole('button', { name: /^(Agents|Agent)$/u }).click();
    const addProvider = settings.getByRole('button', {
      name: /^(Add provider|添加 Provider)$/u,
    });
    await expect(addProvider.first()).toBeEnabled({ timeout: 60_000 });
    await addProvider.first().click();
    await this.page.getByRole('option', { name: /^(Custom command|自定义命令)$/u }).click();
    await this.page.locator('#agent-config-name').fill('Deterministic MCP E2E Agent');
    await this.page.locator('#custom-acp-command').fill(this.fixture.scriptedAgentCommandLine);
    await this.page.getByRole('button', { name: /^(Test command|测试命令)$/u }).click();
    await expect(this.page.getByText(/^(Ready|就绪)$/u).first()).toBeVisible({ timeout: 60_000 });
    await this.page.getByRole('button', { name: /^(Create|创建)$/u }).click();
    await expect(this.page.getByText('Deterministic MCP E2E Agent', { exact: true })).toBeVisible({
      timeout: 30_000,
    });
    await this.closeSettings(settings);
  }

  async createSyntheticStdioServer(): Promise<void> {
    const settings = await this.openMcpSettings();
    await settings
      .getByRole('button', { name: /^(Add server|添加服务器)$/u })
      .first()
      .click();
    const editor = this.page.getByRole('dialog', {
      name: /^(Add MCP server|添加 MCP 服务器)$/u,
    });
    await editor.getByRole('tab', { name: /^(Custom|自定义)$/u }).click();
    await editor.getByLabel(/^(Server name|服务器名称)$/u).fill(this.fixture.serverName);
    await editor.getByLabel(/^(Description|描述)$/u).fill(this.fixture.serverDescription);
    await editor.getByLabel(/^(Command|命令)$/u).fill(this.fixture.mcpCommand);
    const argumentsField = editor
      .getByText(/^(Arguments|参数)$/u)
      .locator('..')
      .locator('..');
    const argumentInputs = argumentsField.locator('input[placeholder="--flag"]');
    await argumentInputs.first().fill(this.fixture.mcpArgs[0]!);
    await argumentsField.getByRole('button', { name: /^(Add argument|添加参数)$/u }).click();
    await argumentInputs.nth(1).fill(this.fixture.mcpArgs[1]!);
    await editor.getByRole('button', { name: /^(Save configuration|保存配置)$/u }).click();
    await expect(settings.getByText(this.fixture.serverName, { exact: true })).toBeVisible({
      timeout: 30_000,
    });
    await this.closeSettings(settings);

    const reopened = await this.openMcpSettings();
    await expect(reopened.getByText(this.fixture.serverName, { exact: true })).toBeVisible();
    await expect(reopened.getByText(this.fixture.serverDescription, { exact: true })).toBeVisible();
    await this.closeSettings(reopened);
  }

  async selectServerForNextTurn(): Promise<void> {
    await this.page.getByRole('button', { name: /^(Add attachment|添加附件)$/u }).click();
    const mcpMenu = this.page.getByRole('menuitem', {
      name: /^(No MCP servers loaded|未加载 MCP)$/u,
    });
    await mcpMenu.hover();
    const server = this.page.getByRole('menuitemcheckbox', {
      name: new RegExp(this.fixture.serverName, 'u'),
    });
    await expect(server).toBeVisible();
    await server.click();
    await expect(server).toHaveAttribute('aria-checked', 'true');
    await this.page.keyboard.press('Escape');
    await this.page.keyboard.press('Escape');
  }

  async createCompletedSession(): Promise<McpCatalogAcpEvent> {
    const priorTurnSessions = this.fixture
      .readAcpEvents()
      .filter((event) => event.event === 'session-new' && event.purpose === 'turn');
    await this.page.locator('#chat-prompt').fill('Use the explicitly selected synthetic MCP.');
    await this.page.getByRole('button', { name: /^(Send|发送)$/u }).click();
    await expect(this.page).toHaveURL(/#\/local\/sessions\/[^/?#]+(?:\?.*)?$/u, {
      timeout: 60_000,
    });
    const assistantTurn = this.page
      .locator('[data-assistant-turn-id]')
      .getByText(RESPONSE_TEXT, { exact: true });
    await expect(assistantTurn).toBeVisible({ timeout: 60_000 });
    await expect
      .poll(
        () =>
          this.fixture
            .readAcpEvents()
            .filter((event) => event.event === 'session-new' && event.purpose === 'turn').length,
        { timeout: 30_000, intervals: [50, 100, 250, 500] }
      )
      .toBeGreaterThan(priorTurnSessions.length);
    const session = this.fixture
      .readAcpEvents()
      .filter((event) => event.event === 'session-new' && event.purpose === 'turn')
      .at(-1);
    expect(session?.sessionId).toEqual(expect.any(String));
    await expect
      .poll(
        () =>
          this.fixture
            .readAcpEvents()
            .some(
              (event) => event.event === 'prompt-end' && event.sessionId === session?.sessionId
            ),
        { timeout: 30_000, intervals: [50, 100, 250, 500] }
      )
      .toBe(true);
    return session!;
  }

  async expectSelectedServerAtAcpStartup(event: McpCatalogAcpEvent): Promise<void> {
    expect(this.externalServers(event)).toEqual([
      {
        name: 'Synthetic workspace MCP',
        command: this.fixture.mcpCommand,
        args: this.fixture.mcpArgs,
        env: [],
      },
    ]);
    expect(await this.fixture.waitForMcpEvent('process-start')).toMatchObject({
      pid: expect.any(Number),
    });
  }

  async editSyntheticServerConfiguration(): Promise<void> {
    const settings = await this.openMcpSettings();
    const surface = settings.locator('[data-settings-surface]');
    await surface.getByRole('button', { name: /^(Edit|编辑)$/u }).click();
    const editor = this.page.getByRole('dialog', {
      name: /^(Edit MCP server|编辑 MCP 服务器)$/u,
    });
    await editor.getByLabel(/^(Server name|服务器名称)$/u).fill(this.fixture.editedServerName);
    const argumentsField = editor
      .getByText(/^(Arguments|参数)$/u)
      .locator('..')
      .locator('..');
    await argumentsField.getByRole('button', { name: /^(Add argument|添加参数)$/u }).click();
    const argumentInputs = argumentsField.locator('input[placeholder="--flag"]');
    await argumentInputs.nth(2).fill(this.fixture.editedMcpArgs[2]!);
    await editor.getByRole('button', { name: /^(Save configuration|保存配置)$/u }).click();
    await expect(settings.getByText(this.fixture.serverName, { exact: true })).toBeHidden({
      timeout: 30_000,
    });
    await expect(settings.getByText(this.fixture.editedServerName, { exact: true })).toBeVisible();
    await this.closeSettings(settings);
  }

  async sendFollowUpTurnInSameSession(): Promise<McpCatalogAcpEvent> {
    const priorTurnSessions = this.fixture
      .readAcpEvents()
      .filter((event) => event.event === 'session-new' && event.purpose === 'turn');
    const assistantResponses = this.page
      .locator('[data-assistant-turn-id]')
      .getByText(RESPONSE_TEXT, { exact: true });
    const priorResponseCount = await assistantResponses.count();
    await this.page
      .locator('[data-keyboard-nav="composer"]')
      .fill('Run a follow-up turn with the edited synthetic MCP.');
    await this.page.getByRole('button', { name: /^(Send|发送)$/u }).click();
    await expect(assistantResponses).toHaveCount(priorResponseCount + 1, { timeout: 60_000 });
    await expect(assistantResponses.last()).toBeVisible({ timeout: 60_000 });
    await expect
      .poll(
        () =>
          this.fixture
            .readAcpEvents()
            .filter((event) => event.event === 'session-new' && event.purpose === 'turn').length,
        { timeout: 30_000, intervals: [50, 100, 250, 500] }
      )
      .toBeGreaterThan(priorTurnSessions.length);
    const nextSession = this.fixture
      .readAcpEvents()
      .filter((event) => event.event === 'session-new' && event.purpose === 'turn')
      .at(-1);
    expect(nextSession?.sessionId).toEqual(expect.any(String));
    await expect
      .poll(
        () =>
          this.fixture
            .readAcpEvents()
            .some(
              (event) => event.event === 'prompt-end' && event.sessionId === nextSession?.sessionId
            ),
        { timeout: 30_000, intervals: [50, 100, 250, 500] }
      )
      .toBe(true);
    return nextSession!;
  }

  async expectReconfiguredServerAtNextAcpStartup(
    priorEvent: McpCatalogAcpEvent,
    nextEvent: McpCatalogAcpEvent
  ): Promise<void> {
    expect(nextEvent.sessionId).not.toBe(priorEvent.sessionId);
    expect(nextEvent.pid).not.toBe(priorEvent.pid);
    expect(this.externalServers(nextEvent)).toEqual([
      {
        name: this.fixture.editedServerName,
        command: this.fixture.mcpCommand,
        args: this.fixture.editedMcpArgs,
        env: [],
      },
    ]);
    const mcpStarts = await this.fixture.waitForMcpEvents('process-start', 2);
    expect(mcpStarts.at(-1)?.pid).not.toBe(mcpStarts[0]?.pid);
    await Promise.all([
      this.fixture.expectAgentExited(priorEvent.pid),
      this.fixture.expectMcpExited(mcpStarts[0]!.pid),
    ]);
  }

  async deleteSyntheticServer(serverName = this.fixture.serverName): Promise<void> {
    const settings = await this.openMcpSettings();
    const surface = settings.locator('[data-settings-surface]');
    await surface.getByRole('button', { name: /^(Remove|移除)$/u }).click();
    const confirmation = this.page.getByRole('alertdialog');
    await expect(confirmation.getByText(serverName)).toBeVisible();
    await confirmation.getByRole('button', { name: /^(Remove|移除)$/u }).click();
    await expect(settings.getByText(serverName, { exact: true })).toBeHidden({
      timeout: 30_000,
    });
    await expect(settings.getByText(/^(No MCP servers yet|还没有 MCP 服务器)$/u)).toBeVisible();
    await this.closeSettings(settings);
  }

  async expectServerDeletedAndPriorTurnPreserved(event: McpCatalogAcpEvent): Promise<void> {
    const settings = await this.openMcpSettings();
    await expect(settings.getByText(this.fixture.serverName, { exact: true })).toBeHidden();
    await this.closeSettings(settings);
    const persistedStartup = this.fixture
      .readAcpEvents()
      .find((entry) => entry.event === 'session-new' && entry.sessionId === event.sessionId);
    expect(persistedStartup, 'The completed Turn lost its ACP startup evidence').toBeDefined();
    await this.expectSelectedServerAtAcpStartup(persistedStartup!);
    expect(this.fixture.readAcpEvents()).toContainEqual(
      expect.objectContaining({
        event: 'prompt-end',
        sessionId: event.sessionId,
        stopReason: 'end_turn',
      })
    );
  }

  async deleteSessionAndReleaseAgent(event: McpCatalogAcpEvent): Promise<void> {
    const mcpProcesses = await this.fixture.waitForMcpEvents('process-start', 1);
    const mcpProcess = mcpProcesses.at(-1)!;
    const match = /#\/local\/sessions\/([^?]+)/u.exec(this.page.url());
    if (!match?.[1]) throw new Error(`Expected a Session route, received ${this.page.url()}`);
    const sessionId = decodeURIComponent(match[1]);
    await this.page
      .getByRole('button', { name: /^(More actions|更多操作)$/u })
      .last()
      .click();
    await this.page.getByRole('menuitem', { name: /^(Archive session|归档会话)$/u }).click();
    await expect(this.page).toHaveURL(/#\/local\/chat(?:\?.*)?$/u, { timeout: 30_000 });
    await Promise.all([
      this.fixture.expectAgentExited(event.pid),
      this.fixture.expectMcpExited(mcpProcess.pid),
    ]);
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
    await this.page.getByRole('button', { name: /^(Home|New chat|主页|新对话)$/u }).click();
    await expect(this.page).toHaveURL(/#\/local\/chat(?:\?.*)?$/u, { timeout: 30_000 });
  }

  private externalServers(event: McpCatalogAcpEvent) {
    return (event.mcpServers ?? [])
      .filter((server) => server.name !== 'lody')
      .map(({ name, command, args, env }) => ({ name, command, args, env }));
  }

  private async openMcpSettings(): Promise<Locator> {
    const settings = await this.openSettings();
    await settings.locator('[data-settings-tab-id="mcp"]').click();
    await expect(settings.getByRole('heading', { name: 'MCP', exact: true })).toBeVisible();
    return settings;
  }

  private async openSettings(): Promise<Locator> {
    await this.page.getByRole('button', { name: 'Settings', exact: true }).click();
    const settings = this.page.getByRole('dialog').filter({
      has: this.page.getByRole('navigation', { name: /^(Settings|设置)$/u }),
    });
    await expect(settings).toBeVisible();
    return settings;
  }

  private async closeSettings(settings: Locator): Promise<void> {
    await this.page.keyboard.press('Escape');
    await expect(settings).toBeHidden();
    if (/#\/local\/sessions\/[^/?#]+/u.test(this.page.url())) {
      await expect(
        this.page
          .locator('[data-assistant-turn-id]')
          .getByText(RESPONSE_TEXT, { exact: true })
          .last()
      ).toBeVisible({ timeout: 30_000 });
      return;
    }
    await expect(this.page.locator('#chat-prompt')).toBeEditable({ timeout: 30_000 });
  }
}
