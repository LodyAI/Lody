import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '../harness/fixtures.js';
import type { AcpPromptAction } from '../harness/scripted-acp-server.js';
import { enableBotMode, openBotRoute } from '../support/pages/bot-page.js';

const PRIMARY_BOT_NAME = 'Atlas Bot';
const SPECIALIST_BOT_NAME = 'Release Bot';
const INITIAL_SOUL = '# Atlas Bot\n\nInitial soul marker ALPHA_SOUL.';
const UPDATED_SOUL = '# Atlas Bot\n\nUpdated soul marker BETA_SOUL.';
const RELEASE_NOTE_PATH = 'notes/release.md';
const RELEASE_NOTE_CONTENT = '- Canary target is 5% [source: e2e; topic: canary-9001]\n';
const WRITE_PROMPT = '[BOT-MEM-WRITE] Store the canary decision.';
const SHARE_PROMPT = '[BOT-MEM-SHARE] Search for canary-9001.';
const WRITE_REPLY_TEXT = 'Saved release note.';
const SHARE_REPLY_TEXT = 'Shared search done.';

function extractTextContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(extractTextContent).join('\n');
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.text === 'string') return record.text;
    if ('content' in record) return extractTextContent(record.content);
    return JSON.stringify(value);
  }
  return '';
}

function isMcpErrorResult(result: unknown): boolean {
  return Boolean(result && typeof result === 'object' && (result as { isError?: boolean }).isError);
}

test(
  'edit Bot SOUL.md in the Memory panel, write and search via MCP with Git history, share across Bots, and inspect OSS Memory settings',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-BOT-006'],
  },
  async ({ desktop, harness, startAcp }) => {
    let handledWrite = false;
    let handledShare = false;

    const acp = await startAcp({
      capabilities: { systemPrompt: true, httpMcp: true, connectMcp: true },
      onPrompt: (ctx): AcpPromptAction => {
        if (ctx.currentRequest.includes('[BOT-MEM-WRITE]') && !handledWrite) {
          handledWrite = true;
          return {
            type: 'call-mcp',
            emitToolCall: true,
            calls: [
              {
                name: 'lody_memory_write',
                arguments: {
                  path: RELEASE_NOTE_PATH,
                  content: RELEASE_NOTE_CONTENT,
                  expectedRevision: 0,
                },
              },
              {
                name: 'lody_memory_search',
                arguments: { query: 'canary-9001' },
              },
              {
                name: 'lody_bot_send_message',
                arguments: { markdown: WRITE_REPLY_TEXT },
              },
            ],
          };
        }
        if (ctx.currentRequest.includes('[BOT-MEM-SHARE]') && !handledShare) {
          handledShare = true;
          return {
            type: 'call-mcp',
            emitToolCall: true,
            calls: [
              {
                name: 'lody_memory_search',
                arguments: { query: 'canary-9001' },
              },
              {
                name: 'lody_bot_send_message',
                arguments: { markdown: SHARE_REPLY_TEXT },
              },
            ],
          };
        }
        return { type: 'reply', text: 'Ack.' };
      },
    });

    const seededAgent = await desktop.seedAgent({
      name: 'Bot Memory Scripted Agent',
      server: acp,
      select: false,
    });
    await desktop.waitForAgentConfig(seededAgent.id);
    await enableBotMode(desktop);

    const primaryBot = await desktop.seedBot({
      kind: 'primary',
      name: PRIMARY_BOT_NAME,
      soul: INITIAL_SOUL,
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

    const repoDir = join(dataDir, 'memories', workspaceId, memoryId);
    const soulPath = join(repoDir, 'SOUL.md');
    const releaseNoteFile = join(repoDir, 'notes', 'release.md');

    await openBotRoute(desktop, primaryBot.id);
    await expect(desktop.page.getByTestId('bot-session-top-bar')).toContainText(PRIMARY_BOT_NAME, {
      timeout: 15_000,
    });

    await desktop.page.getByRole('tab', { name: 'Memory', exact: true }).click();
    const memoryPanel = desktop.page.getByTestId('bot-memory-panel');
    await expect(memoryPanel.locator('[data-memory-browser]')).toBeVisible({ timeout: 15_000 });

    const soulFile = memoryPanel.locator('[data-memory-file="SOUL.md"]');
    await expect(soulFile).toBeVisible({ timeout: 15_000 });
    await soulFile.click();

    const editor = memoryPanel.locator('[data-memory-editor]');
    await expect(editor).toHaveValue(/ALPHA_SOUL/u, { timeout: 15_000 });
    await editor.fill(UPDATED_SOUL);

    const saveButton = memoryPanel.locator('[data-memory-save]');
    await expect(saveButton).toBeEnabled({ timeout: 10_000 });
    await saveButton.click();
    await expect(saveButton).toBeDisabled({ timeout: 15_000 });
    await expect
      .poll(() => readFileSync(soulPath, 'utf8'), { timeout: 15_000, intervals: [50, 100, 200] })
      .toBe(UPDATED_SOUL);

    await desktop.sendPrompt(WRITE_PROMPT);

    const writeStart = await acp.waitForEvent(
      (event) =>
        event.event === 'prompt-start' &&
        event.purpose === 'turn' &&
        Boolean(event.currentRequest?.includes('[BOT-MEM-WRITE]')),
      30_000,
      'primary Bot memory write prompt-start'
    );
    const primaryAcpSessionId = writeStart.sessionId;
    expect(primaryAcpSessionId).toBeTruthy();

    const writeCall = await acp.waitForEvent(
      (event) =>
        event.event === 'mcp-call' &&
        event.sessionId === primaryAcpSessionId &&
        event.name === 'lody_memory_write',
      30_000,
      'MCP call lody_memory_write'
    );
    expect(isMcpErrorResult(writeCall.result)).toBe(false);

    const primarySearchCall = await acp.waitForEvent(
      (event) =>
        event.event === 'mcp-call' &&
        event.sessionId === primaryAcpSessionId &&
        event.name === 'lody_memory_search',
      30_000,
      'primary MCP call lody_memory_search'
    );
    expect(isMcpErrorResult(primarySearchCall.result)).toBe(false);

    const primaryReplyCall = await acp.waitForEvent(
      (event) =>
        event.event === 'mcp-call' &&
        event.sessionId === primaryAcpSessionId &&
        event.name === 'lody_bot_send_message',
      30_000,
      'primary MCP call lody_bot_send_message'
    );
    expect(isMcpErrorResult(primaryReplyCall.result)).toBe(false);

    await expect(
      desktop.page
        .locator('[data-coordinator-reply-bubble]')
        .filter({ hasText: WRITE_REPLY_TEXT })
        .first()
    ).toBeVisible({ timeout: 20_000 });

    const sessionNew = acp.events.find(
      (event) => event.event === 'session-new' && event.sessionId === primaryAcpSessionId
    );
    expect(extractTextContent(sessionNew?.systemPrompt)).toContain('BETA_SOUL');

    expect(existsSync(releaseNoteFile)).toBe(true);
    expect(readFileSync(releaseNoteFile, 'utf8')).toContain('canary-9001');

    const gitLog = execFileSync('git', ['log', '--format=%an <%ae> %s', '-n', '5'], {
      cwd: repoDir,
      encoding: 'utf8',
    });
    const gitLogLines = gitLog
      .trim()
      .split(/\r?\n/u)
      .filter((line) => line.length > 0);
    expect(gitLogLines.length).toBeGreaterThanOrEqual(2);
    for (const line of gitLogLines) {
      expect(line).toContain('Lody Memory <memory@lody.local>');
    }
    expect(gitLog).toContain('Initialize Lody Memory');
    expect(gitLog).toContain(RELEASE_NOTE_PATH);

    const primarySearchText = extractTextContent(primarySearchCall.result);
    expect(primarySearchText).toContain(RELEASE_NOTE_PATH);
    expect(primarySearchText).toContain('canary-9001');

    const refreshButton = memoryPanel.getByRole('button', { name: 'Refresh', exact: true });
    await expect(refreshButton).toBeEnabled({ timeout: 10_000 });
    await refreshButton.click();

    const releaseFileRow = memoryPanel.locator(`[data-memory-file="${RELEASE_NOTE_PATH}"]`);
    await expect(releaseFileRow).toBeVisible({ timeout: 15_000 });
    await releaseFileRow.click();
    await expect(editor).toHaveValue(/canary-9001/u, { timeout: 15_000 });

    const specialistBot = await desktop.seedBot({
      kind: 'specialist',
      name: SPECIALIST_BOT_NAME,
      visibility: 'private',
      agentConfigId: seededAgent.id,
      memory: { providerId: 'lody-memory', memoryId },
    });
    await openBotRoute(desktop, specialistBot.id);
    await expect(desktop.page.getByTestId('bot-session-top-bar')).toContainText(
      SPECIALIST_BOT_NAME,
      { timeout: 15_000 }
    );

    await desktop.sendPrompt(SHARE_PROMPT);

    const shareStart = await acp.waitForEvent(
      (event) =>
        event.event === 'prompt-start' &&
        event.purpose === 'turn' &&
        Boolean(event.currentRequest?.includes('[BOT-MEM-SHARE]')),
      30_000,
      'specialist Bot shared memory search prompt-start'
    );
    const specialistAcpSessionId = shareStart.sessionId;
    expect(specialistAcpSessionId).toBeTruthy();
    expect(specialistAcpSessionId).not.toBe(primaryAcpSessionId);

    const specialistSearchCall = await acp.waitForEvent(
      (event) =>
        event.event === 'mcp-call' &&
        event.sessionId === specialistAcpSessionId &&
        event.name === 'lody_memory_search',
      30_000,
      'specialist MCP call lody_memory_search'
    );
    expect(isMcpErrorResult(specialistSearchCall.result)).toBe(false);
    const specialistSearchText = extractTextContent(specialistSearchCall.result);
    expect(specialistSearchText).toContain(RELEASE_NOTE_PATH);
    expect(specialistSearchText).toContain('canary-9001');

    const specialistReplyCall = await acp.waitForEvent(
      (event) =>
        event.event === 'mcp-call' &&
        event.sessionId === specialistAcpSessionId &&
        event.name === 'lody_bot_send_message',
      30_000,
      'specialist MCP call lody_bot_send_message'
    );
    expect(isMcpErrorResult(specialistReplyCall.result)).toBe(false);

    await expect(
      desktop.page
        .locator('[data-coordinator-reply-bubble]')
        .filter({ hasText: SHARE_REPLY_TEXT })
        .first()
    ).toBeVisible({ timeout: 20_000 });

    const settings = await desktop.openSettings('memory');
    const memoryRow = settings.locator(`[data-lody-memory-row="${memoryId}"]`);
    await expect(memoryRow).toBeVisible({ timeout: 15_000 });
    await expect(memoryRow).toContainText(PRIMARY_BOT_NAME, { timeout: 10_000 });
    await expect(memoryRow).toContainText(SPECIALIST_BOT_NAME, { timeout: 10_000 });
    await expect(settings.locator(`[data-lody-memory-migrate="${memoryId}"]`)).toHaveCount(0);
    await desktop.closeSettings();

    await desktop.deleteAgentConfig(seededAgent.id);
  }
);
