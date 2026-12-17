import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '../harness/fixtures.js';
import type { AcpEvent } from '../harness/scripted-acp-server.js';

const SYNTHETIC_MCP_ENTRY = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../support/fixtures/synthetic-stdio-mcp.mjs'
);
const RESPONSE_TEXT = 'Synthetic MCP selection received.';
const INITIAL_NAME = 'Synthetic workspace MCP';
const EDITED_NAME = 'Synthetic workspace MCP v2';
const SERVER_DESCRIPTION = 'Deterministic stdio MCP fixture for desktop E2E.';
const SHARED_CONFIGURATION = /^(Shared configuration \(all machines\)|共享配置（所有机器）)$/u;

type McpProcessEvent = { pid: number; event: string };

function readMcpEvents(logPath: string): McpProcessEvent[] {
  let content: string;
  try {
    content = readFileSync(logPath, 'utf8');
  } catch {
    return [];
  }
  return content.split('\n').flatMap((line) => {
    if (!line.trim()) return [];
    try {
      return [JSON.parse(line) as McpProcessEvent];
    } catch {
      return [];
    }
  });
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function externalServers(event: AcpEvent) {
  return (event.mcpServers ?? [])
    .filter((s) => s.name !== 'lody')
    .map(({ name, command, args, env }) => ({ name, command, args, env }));
}

async function createMcpServerInSettings(
  desktop: Parameters<Parameters<typeof test>[2]>[0]['desktop'],
  mcpArgs: string[]
) {
  const settings = await desktop.openSettings('mcp');
  await expect(settings.getByRole('heading', { name: 'MCP', exact: true })).toBeVisible();
  await settings
    .getByRole('button', { name: /^(Add server|添加服务器)$/u })
    .first()
    .click();

  const editor = desktop.page.getByRole('dialog', {
    name: /^(Add MCP server|添加 MCP 服务器)$/u,
  });
  await editor.getByRole('tab', { name: /^(Custom|自定义)$/u }).click();
  await editor.getByLabel(/^(Server name|服务器名称)$/u).fill(INITIAL_NAME);
  await editor.getByLabel(/^(Description|描述)$/u).fill(SERVER_DESCRIPTION);
  await editor.getByLabel(/^(Command|命令)$/u).fill(process.execPath);

  const argumentsField = editor
    .getByText(/^(Arguments|参数)$/u)
    .locator('..')
    .locator('..');
  const argumentInputs = argumentsField.locator('input[placeholder="--flag"]');
  await argumentInputs.first().fill(mcpArgs[0]!);
  await argumentsField.getByRole('button', { name: /^(Add argument|添加参数)$/u }).click();
  await argumentInputs.nth(1).fill(mcpArgs[1]!);
  await editor.getByRole('button', { name: /^(Save configuration|保存配置)$/u }).click();

  await expect(settings.getByText(INITIAL_NAME, { exact: true })).toBeVisible({ timeout: 20_000 });
  await desktop.closeSettings();

  const reopened = await desktop.openSettings('mcp');
  await expect(reopened.getByText(INITIAL_NAME, { exact: true })).toBeVisible();
  await expect(reopened.getByText(SERVER_DESCRIPTION, { exact: true })).toBeVisible();
  await desktop.closeSettings();
}

async function selectMcpInComposer(
  desktop: Parameters<Parameters<typeof test>[2]>[0]['desktop'],
  serverName: string
) {
  await desktop.page.getByRole('button', { name: /^(Add attachment|添加附件)$/u }).click();
  const mcpMenu = desktop.page.getByRole('menuitem', {
    name: /^(No MCP servers selected|未选择 MCP)$/u,
  });
  await mcpMenu.hover();
  const server = desktop.page.getByRole('menuitemcheckbox', { name: new RegExp(serverName, 'u') });
  await expect(server).toBeVisible({ timeout: 10_000 });
  await server.click();
  await expect(server).toHaveAttribute('aria-checked', 'true');
  await desktop.page.keyboard.press('Escape');
  await desktop.page.keyboard.press('Escape');
}

async function deleteMcpServerInSettings(
  desktop: Parameters<Parameters<typeof test>[2]>[0]['desktop'],
  serverName: string
) {
  const settings = await desktop.openSettings('mcp');
  await settings
    .locator('[data-settings-surface]')
    .getByRole('button', { name: /^(Remove|移除)$/u })
    .click();
  const confirmation = desktop.page.getByRole('alertdialog');
  await expect(confirmation.getByText(serverName)).toBeVisible();
  await confirmation.getByRole('button', { name: /^(Remove|移除)$/u }).click();
  await expect(settings.getByText(serverName, { exact: true })).toBeHidden({ timeout: 20_000 });
  await expect(settings.getByText(/^(No MCP servers yet|还没有 MCP 服务器)$/u)).toBeVisible();
  await desktop.closeSettings();
}

test(
  'create a workspace MCP server and preserve explicit turn selection through dispatch',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-MCP-001'],
  },
  async ({ desktop, startAcp, artifacts }) => {
    const mcpLogPath = join(artifacts.scenarioDir, 'synthetic-mcp-001.ndjson');
    const mcpArgs = [SYNTHETIC_MCP_ENTRY, mcpLogPath];

    const acp = await startAcp({
      capabilities: { connectMcp: true },
      onPrompt: () => ({ type: 'reply', text: RESPONSE_TEXT }),
    });
    await desktop.seedAgent({ name: 'MCP Catalog E2E Agent', server: acp });

    await createMcpServerInSettings(desktop, mcpArgs);
    await selectMcpInComposer(desktop, INITIAL_NAME);
    await desktop.sendPrompt('Use the explicitly selected synthetic MCP.');

    await expect(desktop.page).toHaveURL(/#\/local\/sessions\/[^/?#]+(?:\?.*)?$/u, {
      timeout: 30_000,
    });
    await expect(
      desktop.page.locator('[data-assistant-turn-id]').getByText(RESPONSE_TEXT, { exact: true })
    ).toBeVisible({ timeout: 30_000 });

    const sessionEvent = await acp.waitForEvent(
      (e) => e.event === 'session-new' && e.purpose === 'turn',
      20_000,
      'turn session-new with MCP'
    );
    await acp.waitForEvent(
      (e) => e.event === 'prompt-end' && e.sessionId === sessionEvent.sessionId,
      20_000,
      'MCP turn prompt-end'
    );

    expect(externalServers(sessionEvent)).toEqual([
      { name: INITIAL_NAME, command: process.execPath, args: mcpArgs, env: [] },
    ]);
    await expect
      .poll(() => readMcpEvents(mcpLogPath).filter((e) => e.event === 'process-start').length, {
        timeout: 15_000,
        intervals: [50, 100],
      })
      .toBeGreaterThanOrEqual(1);
    const mcpPid = readMcpEvents(mcpLogPath).find((e) => e.event === 'process-start')!.pid;

    await deleteMcpServerInSettings(desktop, INITIAL_NAME);

    const reopened = await desktop.openSettings('mcp');
    await expect(reopened.getByText(INITIAL_NAME, { exact: true })).toBeHidden();
    await desktop.closeSettings();
    expect(
      acp.events.find((e) => e.event === 'prompt-end' && e.sessionId === sessionEvent.sessionId)
    ).toMatchObject({ stopReason: 'end_turn' });

    const lodySessionId = await desktop.archiveCurrentSession();
    await expect(desktop.page).toHaveURL(/#\/local\/chat(?:\?.*)?$/u, { timeout: 20_000 });
    await acp.waitForProcessesExited([sessionEvent.pid]);
    await expect.poll(() => isAlive(mcpPid), { timeout: 15_000, intervals: [50, 100] }).toBe(false);
    await desktop.openArchive();
    await desktop.deleteArchivedSessionPermanently(lodySessionId);
  }
);

test(
  'retire ACP and remount edited MCP configuration on the next turn of the same Session',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-MCP-003'],
  },
  async ({ desktop, startAcp, artifacts }) => {
    const mcpLogPath = join(artifacts.scenarioDir, 'synthetic-mcp-003.ndjson');
    const mcpArgs = [SYNTHETIC_MCP_ENTRY, mcpLogPath];
    const editedMcpArgs = [...mcpArgs, '--revision=2'];

    const acp = await startAcp({
      capabilities: { connectMcp: true },
      onPrompt: () => ({ type: 'reply', text: RESPONSE_TEXT }),
    });
    await desktop.seedAgent({ name: 'MCP Edit E2E Agent', server: acp });

    await createMcpServerInSettings(desktop, mcpArgs);
    await selectMcpInComposer(desktop, INITIAL_NAME);
    await desktop.sendPrompt('Use the explicitly selected synthetic MCP.');

    const firstSession = await acp.waitForEvent(
      (e) => e.event === 'session-new' && e.purpose === 'turn',
      20_000,
      'initial turn session-new'
    );
    await acp.waitForEvent(
      (e) => e.event === 'prompt-end' && e.sessionId === firstSession.sessionId,
      20_000,
      'initial turn prompt-end'
    );
    await expect(
      desktop.page.locator('[data-assistant-turn-id]').getByText(RESPONSE_TEXT, { exact: true })
    ).toBeVisible({ timeout: 20_000 });
    expect(externalServers(firstSession)).toEqual([
      { name: INITIAL_NAME, command: process.execPath, args: mcpArgs, env: [] },
    ]);

    const settings = await desktop.openSettings('mcp');
    await settings
      .locator('[data-settings-surface]')
      .getByRole('button', { name: /^(Edit|编辑)$/u })
      .click();
    const editor = desktop.page.getByRole('dialog', {
      name: /^(Edit MCP server|编辑 MCP 服务器)$/u,
    });
    // An existing entry leads with this machine's result; the definition every
    // machine shares is folded until opened.
    await expect(editor.locator('[data-mcp-current-machine]')).toBeVisible();
    await expect(editor.getByLabel(/^(Server name|服务器名称)$/u)).toBeHidden();
    await editor.getByRole('button', { name: SHARED_CONFIGURATION }).click();
    await editor.getByLabel(/^(Server name|服务器名称)$/u).fill(EDITED_NAME);
    const argumentsField = editor
      .getByText(/^(Arguments|参数)$/u)
      .locator('..')
      .locator('..');
    await argumentsField.getByRole('button', { name: /^(Add argument|添加参数)$/u }).click();
    await argumentsField.locator('input[placeholder="--flag"]').nth(2).fill('--revision=2');
    await editor.getByRole('button', { name: /^(Save configuration|保存配置)$/u }).click();
    await expect(settings.getByText(INITIAL_NAME, { exact: true })).toBeHidden({ timeout: 20_000 });
    await expect(settings.getByText(EDITED_NAME, { exact: true })).toBeVisible();
    await desktop.closeSettings();

    await desktop.sendPrompt('Run a follow-up turn with the edited synthetic MCP.');
    await expect(
      desktop.page.locator('[data-assistant-turn-id]').getByText(RESPONSE_TEXT, { exact: true })
    ).toHaveCount(2, { timeout: 30_000 });

    const secondSession = await acp.waitForEvent(
      (e) =>
        e.event === 'session-new' && e.purpose === 'turn' && e.sessionId !== firstSession.sessionId,
      20_000,
      'reconfigured turn session-new'
    );
    await acp.waitForEvent(
      (e) => e.event === 'prompt-end' && e.sessionId === secondSession.sessionId,
      20_000,
      'reconfigured turn prompt-end'
    );

    expect(secondSession.pid).not.toBe(firstSession.pid);
    expect(externalServers(secondSession)).toEqual([
      { name: EDITED_NAME, command: process.execPath, args: editedMcpArgs, env: [] },
    ]);

    await expect
      .poll(() => readMcpEvents(mcpLogPath).filter((e) => e.event === 'process-start').length, {
        timeout: 15_000,
        intervals: [50, 100],
      })
      .toBeGreaterThanOrEqual(2);
    const mcpStarts = readMcpEvents(mcpLogPath).filter((e) => e.event === 'process-start');
    expect(mcpStarts.at(-1)!.pid).not.toBe(mcpStarts[0]!.pid);
    await acp.waitForProcessesExited([firstSession.pid]);
    await expect
      .poll(() => isAlive(mcpStarts[0]!.pid), { timeout: 15_000, intervals: [50, 100] })
      .toBe(false);

    await deleteMcpServerInSettings(desktop, EDITED_NAME);
    const lodySessionId = await desktop.archiveCurrentSession();
    await acp.waitForProcessesExited([secondSession.pid]);
    await expect
      .poll(() => isAlive(mcpStarts.at(-1)!.pid), { timeout: 15_000, intervals: [50, 100] })
      .toBe(false);
    await desktop.openArchive();
    await desktop.deleteArchivedSessionPermanently(lodySessionId);
  }
);
