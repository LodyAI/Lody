import { spawn as spawnChild } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Session } from './session';
import type { CreateAgentConfig } from './session-manager';
import { createNoopSessionSandbox } from './session-sandbox';
import type { MachineId, SessionId, WorkspaceId } from '@lody/shared';
import type { SessionConfig } from './types';
import type { Logger } from '../utils/logger';

vi.mock('@/agent/login-shell-env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/agent/login-shell-env')>()),
  getLoginShellEnvLegacy: async () => ({}),
}));

const STALE_METADATA_EXIT = [
  "process.stderr.write('npm error code ETARGET\\n');",
  "process.stderr.write('npm error notarget No matching version found for @lody-test/stale-agent@1.2.3.\\n');",
  'process.exit(1);',
].join('');

const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
} as unknown as Logger;

describe('Session npx startup recovery', () => {
  let workdir: string | undefined;

  afterEach(() => {
    if (workdir) rmSync(workdir, { recursive: true, force: true });
    workdir = undefined;
  });

  it('spawns each recovery attempt with the args the recovery policy chose', async () => {
    workdir = mkdtempSync(path.join(os.tmpdir(), 'lody-npx-args-'));
    const spawnedArgs: string[][] = [];
    const sandbox = createNoopSessionSandbox(((
      _command: string,
      args: readonly string[],
      options: Parameters<typeof spawnChild>[2]
    ) => {
      spawnedArgs.push([...args]);
      return spawnChild(process.execPath, ['-e', STALE_METADATA_EXIT], {
        ...options,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    }) as unknown as Parameters<typeof createNoopSessionSandbox>[0]);
    const config: SessionConfig = {
      sessionId: 'session-npx-args' as SessionId,
      workspaceId: 'workspace-1' as WorkspaceId,
      requesterUserId: 'user-1',
      machineId: 'machine-1' as MachineId,
      agentCliType: 'builtin',
      agentType: 'codex',
      mcpServerIds: [],
      assumeDocExisting: true,
      userName: 'Test User',
      userEmail: 'test@example.com',
    };
    const session = new Session(config, logger, workdir, sandbox);

    await expect(
      session.createAgent({
        cliType: 'builtin',
        agentType: 'codex',
        command: 'npx',
        args: ['--prefer-offline', '-y', '@lody-test/stale-agent@1.2.3'],
      } as unknown as CreateAgentConfig)
    ).rejects.toThrow();

    // The first attempt hits stale cached metadata (ETARGET); the retry must
    // actually refresh it online instead of repeating --prefer-offline.
    expect(spawnedArgs.slice(0, 2)).toEqual([
      ['--prefer-offline', '-y', '@lody-test/stale-agent@1.2.3'],
      ['--prefer-online', '-y', '@lody-test/stale-agent@1.2.3'],
    ]);
  });
});
