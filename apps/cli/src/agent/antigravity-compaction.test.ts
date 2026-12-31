import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as acp from '@agentclientprotocol/sdk/unstable';
import {
  parseSessionNotification,
  type ACPSessionId,
  type AcpSessionNotification,
  type SessionId,
} from '@lody/shared';
import type { V1ClientHostCallbacks } from './drivers/v1/v1-driver';
import type { Logger } from '../utils/logger';
import {
  captureAntigravityCompactionBaseline,
  hasNewAntigravityCheckpoint,
  isNativeCompactPrompt,
  resolveAntigravityBrainDir,
  resolveAntigravityTranscriptPath,
} from './antigravity-compaction';

const mockState = vi.hoisted(() => ({
  abortController: new AbortController(),
  callbacks: null as V1ClientHostCallbacks | null,
  initialize: vi.fn(),
  newSession: vi.fn(),
  loadSession: vi.fn(),
  prompt: vi.fn(),
  cancel: vi.fn(),
  closeSession: vi.fn(),
}));

vi.mock('./drivers/v1/v1-driver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./drivers/v1/v1-driver')>()),
  connectV1WireDriver: (_target: unknown, callbacks: V1ClientHostCallbacks) => {
    mockState.callbacks = callbacks;
    return {
      protocolVersion: 1 as const,
      signal: mockState.abortController.signal,
      closed: new Promise<void>(() => {}),
      close: vi.fn(),
      rawRequest: vi.fn(),
      request: vi.fn(),
      rawNotify: vi.fn(),
      initialize: mockState.initialize,
      newSession: mockState.newSession,
      loadSession: mockState.loadSession,
      resumeSession: vi.fn(),
      listSessions: vi.fn(),
      prompt: mockState.prompt,
      cancel: mockState.cancel,
      closeSession: mockState.closeSession,
      setSessionConfigOption: vi.fn(),
      forkSession: vi.fn(),
      deleteSession: vi.fn(),
      setSessionMode: vi.fn(),
    };
  },
}));

import { AgentClient } from './agent-client';

function createSilentLogger(): Logger {
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
    success: () => {},
    debug: () => {},
    trace: () => {},
    setLevel: () => {},
    setDebug: () => {},
    child: () => createSilentLogger(),
    close: async () => {},
  };
}

function makeTranscriptPath(brainDir: string, sessionId: string): string {
  return path.join(brainDir, sessionId, '.system_generated', 'logs', 'transcript.jsonl');
}

function writeTranscriptFile(transcriptPath: string, content: string): void {
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.writeFileSync(transcriptPath, content, 'utf8');
}

async function emitUpdate(sessionId: string, update: Record<string, unknown>): Promise<void> {
  if (!mockState.callbacks) throw new Error('ACP client not connected');
  await mockState.callbacks.sessionUpdate({
    sessionId,
    update,
  } as unknown as acp.SessionNotification);
}

describe('antigravity-compaction', () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-agy-compact-'));
    mockState.abortController = new AbortController();
    mockState.callbacks = null;
    vi.resetAllMocks();
    mockState.initialize.mockResolvedValue({
      protocolVersion: 1,
      agentInfo: { name: 'Antigravity ACP Server', version: '1.6.1' },
      agentCapabilities: { loadSession: true },
    });
    mockState.newSession.mockResolvedValue({ sessionId: 'agy-compact-session' });
    mockState.loadSession.mockResolvedValue({});
    mockState.prompt.mockResolvedValue({ stopReason: 'end_turn' });
    mockState.cancel.mockResolvedValue({});
    mockState.closeSession.mockResolvedValue({});
  });

  afterEach(() => {
    mockState.abortController.abort();
    vi.restoreAllMocks();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('resolves brain directories from launch flags, env, and os.homedir()', () => {
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(tempRoot);
    expect(resolveAntigravityBrainDir()).toBe(
      path.join(tempRoot, '.gemini', 'antigravity-cli', 'brain')
    );
    expect(homedirSpy).toHaveBeenCalled();

    const customHome = path.join(tempRoot, 'custom-home');
    expect(
      resolveAntigravityBrainDir({
        args: ['acp', '--gemini-dir', '.custom-gemini', '--app_data_dir=agy-data'],
        env: process.platform === 'win32' ? { USERPROFILE: customHome } : { HOME: customHome },
      })
    ).toBe(path.join(customHome, '.custom-gemini', 'agy-data', 'brain'));

    const absAppData = path.join(tempRoot, 'abs-app-data');
    expect(
      resolveAntigravityBrainDir({
        args: ['acp', '--app-data-dir', absAppData],
        env: process.platform === 'win32' ? { USERPROFILE: customHome } : { HOME: customHome },
      })
    ).toBe(path.join(absAppData, 'brain'));

    expect(
      resolveAntigravityBrainDir({
        args: ['acp', '--app-data-dir', '../escape'],
      })
    ).toBeUndefined();
  });

  it('rejects unsafe session IDs when resolving transcript paths', () => {
    const brainDir = path.join(tempRoot, 'brain');
    expect(resolveAntigravityTranscriptPath('', brainDir)).toBeUndefined();
    expect(resolveAntigravityTranscriptPath('.', brainDir)).toBeUndefined();
    expect(resolveAntigravityTranscriptPath('..', brainDir)).toBeUndefined();
    expect(resolveAntigravityTranscriptPath('../escape', brainDir)).toBeUndefined();
    expect(resolveAntigravityTranscriptPath('a/b', brainDir)).toBeUndefined();
    expect(resolveAntigravityTranscriptPath('a\\b', brainDir)).toBeUndefined();
    expect(resolveAntigravityTranscriptPath('valid-session_1.2', brainDir)).toBe(
      makeTranscriptPath(brainDir, 'valid-session_1.2')
    );
  });

  it('matches only native /compact single-text prompts', () => {
    const nativeCmds = [{ name: 'compact', description: 'Compact' }];
    const skillCmds = [{ name: 'compact', kind: 'skill' as const, description: 'Skill' }];

    expect(isNativeCompactPrompt([{ type: 'text', text: '/compact' }], nativeCmds)).toBe(true);
    expect(
      isNativeCompactPrompt([{ type: 'text', text: '  /compact focus on tests  ' }], nativeCmds)
    ).toBe(true);
    expect(isNativeCompactPrompt([{ type: 'text', text: '/compact-extra' }], nativeCmds)).toBe(
      false
    );
    expect(isNativeCompactPrompt([{ type: 'text', text: 'hello' }], nativeCmds)).toBe(false);
    expect(
      isNativeCompactPrompt(
        [
          { type: 'text', text: '/compact' },
          { type: 'text', text: 'x' },
        ],
        nativeCmds
      )
    ).toBe(false);
    expect(isNativeCompactPrompt([{ type: 'text', text: '/compact' }], skillCmds)).toBe(false);
    expect(isNativeCompactPrompt([{ type: 'text', text: '/compact' }], undefined)).toBe(false);
    expect(isNativeCompactPrompt([{ type: 'text', text: '/compact' }], [])).toBe(false);
  });

  it('detects appended CHECKPOINT entries incrementally and handles chunk boundaries safely', async () => {
    const brainDir = path.join(tempRoot, 'brain');
    const transcriptPath = makeTranscriptPath(brainDir, 'sess-1');
    writeTranscriptFile(
      transcriptPath,
      `${JSON.stringify({ step_index: 1, type: 'CHECKPOINT', summary: 'old checkpoint' })}\n`
    );

    const before = await captureAntigravityCompactionBaseline(transcriptPath);
    expect(before?.exists).toBe(true);
    if (!before) throw new Error('expected baseline');

    // Existing CHECKPOINT before the prompt does not count.
    expect(await hasNewAntigravityCheckpoint(before)).toBe(false);

    // Non-CHECKPOINT append does not count.
    fs.appendFileSync(
      transcriptPath,
      `${JSON.stringify({ step_index: 2, type: 'USER_INPUT', text: '/compact' })}\n`,
      'utf8'
    );
    expect(await hasNewAntigravityCheckpoint(before)).toBe(false);

    // Malformed line followed by a valid CHECKPOINT across a 64 KiB chunk boundary with CJK text.
    const padding = '中文填充'.repeat(8500);
    fs.appendFileSync(
      transcriptPath,
      `{not-json\n${JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', text: padding })}\n${JSON.stringify({ step_index: 4, type: 'CHECKPOINT', text: 'summary' })}\n`,
      'utf8'
    );
    expect(await hasNewAntigravityCheckpoint(before)).toBe(true);
  });

  it('detects a CHECKPOINT when the transcript file did not exist before the prompt', async () => {
    const brainDir = path.join(tempRoot, 'brain');
    const transcriptPath = makeTranscriptPath(brainDir, 'sess-fresh');
    const before = await captureAntigravityCompactionBaseline(transcriptPath);
    expect(before?.exists).toBe(false);
    if (!before) throw new Error('expected baseline');

    expect(await hasNewAntigravityCheckpoint(before)).toBe(false);

    writeTranscriptFile(
      transcriptPath,
      `${JSON.stringify({ step_index: 0, type: 'CHECKPOINT' })}\n`
    );
    expect(await hasNewAntigravityCheckpoint(before)).toBe(true);
  });

  it('fails closed on truncation, replacement, directories, and oversized appends', async () => {
    const brainDir = path.join(tempRoot, 'brain');
    const dirPath = makeTranscriptPath(brainDir, 'sess-dir');
    fs.mkdirSync(dirPath, { recursive: true });
    expect(await captureAntigravityCompactionBaseline(dirPath)).toBeUndefined();

    const transcriptPath = makeTranscriptPath(brainDir, 'sess-truncate');
    writeTranscriptFile(
      transcriptPath,
      `${JSON.stringify({ step_index: 1, type: 'USER_INPUT', text: 'x'.repeat(200) })}\n`
    );
    const before = await captureAntigravityCompactionBaseline(transcriptPath);
    if (!before) throw new Error('expected baseline');

    // Truncated rewrite fails closed even if it contains CHECKPOINT.
    fs.writeFileSync(transcriptPath, `${JSON.stringify({ type: 'CHECKPOINT' })}\n`, 'utf8');
    expect(await hasNewAntigravityCheckpoint(before)).toBe(false);

    // Oversized append (> 16 MiB) fails closed.
    const bigPath = makeTranscriptPath(brainDir, 'sess-big');
    writeTranscriptFile(bigPath, '');
    const bigBefore = await captureAntigravityCompactionBaseline(bigPath);
    if (!bigBefore) throw new Error('expected baseline');
    fs.appendFileSync(bigPath, Buffer.alloc(16 * 1024 * 1024 + 1, 'a'));
    expect(await hasNewAntigravityCheckpoint(bigBefore)).toBe(false);
  });

  it('emits a synthetic completed context_compaction tool_call from AgentClient only when verified', async () => {
    const brainDir = path.join(tempRoot, 'brain');
    const transcriptPath = makeTranscriptPath(brainDir, 'agy-compact-session');
    writeTranscriptFile(
      transcriptPath,
      `${JSON.stringify({ step_index: 0, type: 'CHECKPOINT' })}\n`
    );

    const updates: AcpSessionNotification[] = [];
    const client = new AgentClient({
      sessionId: 'lody-compact-test' as SessionId,
      logger: createSilentLogger(),
      terminalManager: {} as never,
      agentConfig: { cliType: 'builtin', agentType: 'antigravity' },
      antigravityBrainDir: brainDir,
      onUpdateMessage: (msg) => {
        updates.push(msg);
      },
      onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });

    await client.startSession({} as never, tempRoot);
    await emitUpdate('agy-compact-session', {
      sessionUpdate: 'available_commands_update',
      availableCommands: [{ name: 'compact', description: 'Compact now' }],
    });
    updates.length = 0;

    // 1. Silent /compact with NO new CHECKPOINT -> no synthetic card.
    await client.prompt('agy-compact-session' as ACPSessionId, [
      { type: 'text', text: '/compact' },
    ]);
    expect(updates).toEqual([]);

    // 2. Silent /compact with new CHECKPOINT and only usage_update -> emits completed compaction card.
    mockState.prompt.mockImplementationOnce(async () => {
      await emitUpdate('agy-compact-session', {
        sessionUpdate: 'usage_update',
        used: 2000,
        size: 1048576,
      });
      fs.appendFileSync(
        transcriptPath,
        `${JSON.stringify({ step_index: 1, type: 'CHECKPOINT', summary: 'private summary' })}\n`,
        'utf8'
      );
      return { stopReason: 'end_turn' };
    });
    await client.prompt('agy-compact-session' as ACPSessionId, [
      { type: 'text', text: '/compact' },
    ]);
    const compactionUpdate = updates.find((u) => u.update.sessionUpdate === 'tool_call');
    expect(compactionUpdate).toBeDefined();
    expect(compactionUpdate?.update).toMatchObject({
      sessionUpdate: 'tool_call',
      title: 'Context compacted',
      kind: 'think',
      status: 'completed',
      _meta: {
        lody: {
          activity: { version: 1, kind: 'context_compaction' },
        },
      },
    });
    // Ensure summary content from transcript is never forwarded.
    expect(JSON.stringify(compactionUpdate)).not.toContain('private summary');
    expect(() => parseSessionNotification(compactionUpdate)).not.toThrow();

    // 3. Subsequent /compact without a new CHECKPOINT -> stays silent.
    updates.length = 0;
    await client.prompt('agy-compact-session' as ACPSessionId, [
      { type: 'text', text: '/compact' },
    ]);
    expect(updates).toEqual([]);

    // 4. Cancelled /compact even with CHECKPOINT -> no synthetic card.
    mockState.prompt.mockImplementationOnce(async () => {
      fs.appendFileSync(transcriptPath, `${JSON.stringify({ type: 'CHECKPOINT' })}\n`, 'utf8');
      return { stopReason: 'cancelled' };
    });
    await client.prompt('agy-compact-session' as ACPSessionId, [
      { type: 'text', text: '/compact' },
    ]);
    expect(updates).toEqual([]);

    // 5. Visible assistant output already emitted -> no duplicate synthetic card.
    mockState.prompt.mockImplementationOnce(async () => {
      await emitUpdate('agy-compact-session', {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Compacted!' },
      });
      fs.appendFileSync(transcriptPath, `${JSON.stringify({ type: 'CHECKPOINT' })}\n`, 'utf8');
      return { stopReason: 'end_turn' };
    });
    await client.prompt('agy-compact-session' as ACPSessionId, [
      { type: 'text', text: '/compact' },
    ]);
    expect(updates.map((u) => u.update.sessionUpdate)).toEqual(['agent_message_chunk']);

    // 6. Shadowed by same-named skill -> no synthetic card.
    await emitUpdate('agy-compact-session', {
      sessionUpdate: 'available_commands_update',
      availableCommands: [{ name: 'compact', kind: 'skill', description: 'Skill compact' }],
    });
    updates.length = 0;
    mockState.prompt.mockImplementationOnce(async () => {
      fs.appendFileSync(transcriptPath, `${JSON.stringify({ type: 'CHECKPOINT' })}\n`, 'utf8');
      return { stopReason: 'end_turn' };
    });
    await client.prompt('agy-compact-session' as ACPSessionId, [
      { type: 'text', text: '/compact' },
    ]);
    expect(updates).toEqual([]);
  });

  it('never checks transcripts or synthesizes compaction cards for non-Antigravity servers', async () => {
    const brainDir = path.join(tempRoot, 'brain');
    const transcriptPath = makeTranscriptPath(brainDir, 'agy-compact-session');
    writeTranscriptFile(transcriptPath, '');
    mockState.initialize.mockResolvedValueOnce({
      protocolVersion: 1,
      agentInfo: { name: 'Claude Code ACP', version: '1.0.0' },
      agentCapabilities: { loadSession: true },
    });

    const updates: AcpSessionNotification[] = [];
    const client = new AgentClient({
      sessionId: 'claude-compact-test' as SessionId,
      logger: createSilentLogger(),
      terminalManager: {} as never,
      agentConfig: { cliType: 'builtin', agentType: 'claude' },
      antigravityBrainDir: brainDir,
      onUpdateMessage: (msg) => {
        updates.push(msg);
      },
      onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });

    await client.startSession({} as never, tempRoot);
    await emitUpdate('agy-compact-session', {
      sessionUpdate: 'available_commands_update',
      availableCommands: [{ name: 'compact', description: 'Compact now' }],
    });
    updates.length = 0;

    mockState.prompt.mockImplementationOnce(async () => {
      fs.appendFileSync(transcriptPath, `${JSON.stringify({ type: 'CHECKPOINT' })}\n`, 'utf8');
      return { stopReason: 'end_turn' };
    });
    await client.prompt('agy-compact-session' as ACPSessionId, [
      { type: 'text', text: '/compact' },
    ]);
    expect(updates).toEqual([]);
  });
});
