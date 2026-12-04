import { describe, expect, it, vi } from 'vitest';
import * as acp from '@agentclientprotocol/sdk';
import type { SessionInfo } from '@agentclientprotocol/sdk';
import type { ACPSessionId } from '@lody/shared';
import { chmod, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as profileStore from '../src/agent/codex-profile-store';
import * as loginShell from '../src/agent/login-shell-env';
import type { Logger } from '../src/utils/logger';

import { resolveACPProcessLaunch, resolveACPProcessLaunchAsync } from '../src/agent/setting';
import {
  dedupeHistorySessionsById,
  listPaginatedHistorySessions,
  requestHistorySessionReplay,
  requestHistorySessionReplayV2,
  resolveHistoryACPProcessLaunch,
  listHistorySessionsForLocalProject,
} from '../src/lib/history-session-catalog-client';

function session(sessionId: string, title: string): SessionInfo {
  return {
    sessionId,
    title,
    updatedAt: '2026-05-14T00:00:00.000Z',
  } as SessionInfo;
}

describe('history session catalog client', () => {
  it('uses the Lody npm cache and surfaces startup stderr for an npx history process', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'history-npx-'));
    const executable = path.join(root, 'npx');
    try {
      await writeFile(
        executable,
        '#!/bin/sh\nread -r request\nprintf "npm error code ETARGET\\ncache=%s\\n" "$npm_config_cache" >&2\nexit 1\n'
      );
      await chmod(executable, 0o755);
      vi.spyOn(loginShell, 'getLoginShellEnvLegacy').mockResolvedValue({});
      await expect(
        listHistorySessionsForLocalProject({
          provider: { cliType: 'custom', agentType: 'custom', customAcp: { command: executable } },
          rootPath: root,
          logger: { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger,
        })
      ).rejects.toThrow(/ETARGET[\s\S]*cache=.*npm-cache/);
    } finally {
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    }
  });
  it('releases its process registration when removal wins before environment preparation', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'codex-history-use-'));
    let cleaned = false;
    const store = new profileStore.CodexProfileStore(
      root,
      {
        get: async () => undefined,
        set: async () => {},
        delete: async () => {},
      },
      async () => {
        cleaned = true;
      }
    );
    try {
      const profile = await store.resolve(
        'workspace',
        {
          id: randomUUID(),
          machineId: 'machine',
          name: 'Synthetic',
          cliType: 'builtin',
          agentType: 'codex',
          env: {},
          codexAuth: { mode: 'chatgpt', profileId: randomUUID() },
        } as Parameters<typeof store.resolve>[1],
        true
      );
      if (!profile) throw new Error('Missing synthetic profile');
      await store.markChatgptReady(profile);
      vi.spyOn(profileStore, 'getCodexProfileStore').mockReturnValue(store);
      vi.spyOn(loginShell, 'getLoginShellEnvLegacy').mockResolvedValue({});
      vi.spyOn(store, 'isReady').mockImplementation(async () => {
        expect(await store.remove(profile)).toBe(false);
        return false;
      });
      await expect(
        listHistorySessionsForLocalProject({
          provider: {
            cliType: 'builtin',
            agentType: 'codex',
            codexProfile: profile,
            runtimeOverrides: { codexPath: '/synthetic/codex' },
          },
          rootPath: root,
          logger: { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger,
        })
      ).rejects.toThrow('not ready');
      expect(await readdir(path.join(profile.home, '..', 'processes'))).toEqual([]);
      expect(await store.remove(profile)).toBe(true);
      expect(cleaned).toBe(true);
    } finally {
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    }
  });
  it('paginates listSessions until nextCursor is empty', async () => {
    const calls: Array<{ cwd: string; cursor?: string | null }> = [];
    const result = await listPaginatedHistorySessions('/repo/project', async (params) => {
      calls.push(params);
      if (!params.cursor) {
        return {
          sessions: [session('session-1', 'First')],
          nextCursor: 'page-2',
        };
      }
      return {
        sessions: [session('session-2', 'Second')],
        nextCursor: null,
      };
    });

    expect(calls).toEqual([
      { cwd: '/repo/project', cursor: undefined },
      { cwd: '/repo/project', cursor: 'page-2' },
    ]);
    expect(result.map((item) => item.sessionId)).toEqual(['session-1', 'session-2']);
  });

  it('stops pagination once the requested session limit is filled', async () => {
    const calls: Array<{ cwd: string; cursor?: string | null }> = [];
    const result = await listPaginatedHistorySessions(
      '/repo/project',
      async (params) => {
        calls.push(params);
        const page = params.cursor ? 2 : 1;
        return {
          sessions: Array.from({ length: 60 }, (_, index) =>
            session(`session-${(page - 1) * 60 + index}`, `Session ${index}`)
          ),
          nextCursor: `page-${page + 1}`,
        };
      },
      { maxSessions: 100 }
    );

    expect(calls).toEqual([
      { cwd: '/repo/project', cursor: undefined },
      { cwd: '/repo/project', cursor: 'page-2' },
    ]);
    expect(result).toHaveLength(100);
    expect(result.at(-1)?.sessionId).toBe('session-99');
  });

  it('continues past the limit until explicitly required sessions are found', async () => {
    const calls: Array<{ cwd: string; cursor?: string | null }> = [];
    const result = await listPaginatedHistorySessions(
      '/repo/project',
      async (params) => {
        calls.push(params);
        const page = params.cursor ? 2 : 1;
        return {
          sessions: Array.from({ length: 60 }, (_, index) =>
            session(`session-${(page - 1) * 60 + index}`, `Session ${index}`)
          ),
          nextCursor: page === 1 ? 'page-2' : 'page-3',
        };
      },
      {
        maxSessions: 100,
        requiredSessionIds: new Set(['session-119']),
      }
    );

    expect(calls).toHaveLength(2);
    expect(result).toHaveLength(101);
    expect(result.slice(0, 100).map((item) => item.sessionId)).toEqual(
      Array.from({ length: 100 }, (_, index) => `session-${index}`)
    );
    expect(result.at(-1)?.sessionId).toBe('session-119');
  });

  it('dedupes sessions by acp session id with later entries winning', () => {
    const result = dedupeHistorySessionsById([
      session('session-1', 'Old title'),
      session('session-2', 'Other'),
      session('session-1', 'New title'),
    ]);

    expect(result.map((item) => [item.sessionId, item.title])).toEqual([
      ['session-1', 'New title'],
      ['session-2', 'Other'],
    ]);
  });
});

describe('requestHistorySessionReplay', () => {
  const acpSessionId = 'session-1' as ACPSessionId;

  function initializeResponse(
    overrides: Partial<acp.InitializeResponse> = {}
  ): acp.InitializeResponse {
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {},
      authMethods: [],
      ...overrides,
    };
  }

  it.each(['codex', 'deepseek'] as const)(
    'uses advertised read-only history for %s',
    async (agentType) => {
      const request = vi.fn(async () => ({}));
      const loadSession = vi.fn(async () => ({}));

      const runtimeConfig = await requestHistorySessionReplay({
        provider: { cliType: 'builtin', agentType },
        acpSessionId,
        cwd: '/repo/project',
        connection: { request, loadSession } as never,
        initResponse: initializeResponse({
          agentCapabilities: {
            _meta: {
              lody: {
                sessionHistory: {
                  version: 1,
                  method: '_lody/session/history/read',
                },
              },
            },
          },
        }),
      });

      expect(request).toHaveBeenCalledWith('_lody/session/history/read', {
        sessionId: acpSessionId,
      });
      expect(loadSession).not.toHaveBeenCalled();
      expect(runtimeConfig).toBeUndefined();
    }
  );

  it.each(['codex', 'deepseek'] as const)(
    'fails closed when %s lacks read-only history',
    async (agentType) => {
      const request = vi.fn(async () => ({}));
      const loadSession = vi.fn(async () => ({}));

      await expect(
        requestHistorySessionReplay({
          provider: { cliType: 'builtin', agentType },
          acpSessionId,
          cwd: '/repo/project',
          connection: { request, loadSession } as never,
          initResponse: initializeResponse({
            agentCapabilities: { loadSession: true },
          }),
        })
      ).rejects.toThrow('agentCapabilities._meta.lody.sessionHistory version 1');
      expect(request).not.toHaveBeenCalled();
      expect(loadSession).not.toHaveBeenCalled();
    }
  );

  it("keeps loadSession for non-Codex providers and returns the session's runtime selection", async () => {
    const request = vi.fn(async () => ({}));
    const loadSession = vi.fn(async () => ({
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'model-a',
          options: [{ value: 'model-a', name: 'A' }],
        },
      ],
    }));

    const runtimeConfig = await requestHistorySessionReplay({
      provider: { cliType: 'registry', agentType: 'auggie' },
      acpSessionId,
      cwd: '/repo/project',
      connection: { request, loadSession } as never,
      initResponse: initializeResponse({
        agentCapabilities: { loadSession: true },
      }),
    });

    expect(request).not.toHaveBeenCalled();
    expect(loadSession).toHaveBeenCalledWith({
      sessionId: acpSessionId,
      cwd: '/repo/project',
      mcpServers: [],
    });
    expect(runtimeConfig).toEqual({
      acpSessionId,
      modelId: 'model-a',
      configOptionValues: { model: 'model-a' },
    });
  });

  it('replays V2 sessions via resumeSession(replayFrom: start), closes the temporary session, and extracts runtime config', async () => {
    const resumeSession = vi.fn(async () => ({
      configOptions: [
        {
          configId: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'v2-pro',
          options: [{ value: 'v2-pro', name: 'V2 Pro' }],
        },
      ],
    }));
    const closeSession = vi.fn(async () => ({}));
    const request = vi.fn(async () => ({}));

    const runtimeConfig = await requestHistorySessionReplayV2({
      provider: { cliType: 'builtin', agentType: 'codex' },
      acpSessionId,
      cwd: '/repo/project',
      connection: { resumeSession, closeSession, request } as never,
      initResponse: {
        protocolVersion: 2,
        info: { name: 'codex-v2', version: '2.0.0' },
        capabilities: { session: {} },
      } as never,
    });

    expect(request).not.toHaveBeenCalled();
    expect(resumeSession).toHaveBeenCalledWith({
      sessionId: acpSessionId,
      cwd: '/repo/project',
      mcpServers: [],
      replayFrom: { type: 'start' },
    });
    expect(closeSession).toHaveBeenCalledWith({ sessionId: acpSessionId });
    expect(runtimeConfig).toEqual({
      acpSessionId,
      modelId: 'v2-pro',
      configOptionValues: { model: 'v2-pro' },
    });
  });
});

describe('resolveHistoryACPProcessLaunch', () => {
  it('uses the same builtin Codex bundled-adapter launch as normal sessions', async () => {
    const provider = {
      cliType: 'builtin',
      agentType: 'codex',
      runtimeOverrides: { codexPath: '/opt/lody/codex' },
    } as const;
    const sessionLaunch = await resolveACPProcessLaunchAsync(provider);
    const historyLaunch = await resolveHistoryACPProcessLaunch({
      provider,
      env: { PATH: '/usr/bin' },
    });

    expect(historyLaunch.command).toBe(sessionLaunch.command);
    expect(historyLaunch.args).toEqual(sessionLaunch.args);
    expect(historyLaunch.command).toBe(process.execPath);
    expect(historyLaunch.args[0]).toContain('codex-acp.js');
    expect(historyLaunch.env.CODEX_PATH).toBe('/opt/lody/codex');
    expect(historyLaunch.env.PATH).toBe('/usr/bin');
  });

  it('uses the same registry Interactive Claude npx launch as normal sessions', async () => {
    const provider = { cliType: 'registry', agentType: 'claude-p' } as const;
    const sessionLaunch = resolveACPProcessLaunch(provider);
    const historyLaunch = await resolveHistoryACPProcessLaunch({
      provider,
      env: { PATH: '/usr/bin' },
    });

    expect(historyLaunch.command).toBe(sessionLaunch.command);
    expect(historyLaunch.args).toEqual(sessionLaunch.args);
    expect(historyLaunch.command).toBe('npx');
    expect(historyLaunch.args).toContain('--registry=https://registry.npmjs.org/');
    expect(historyLaunch.args.some((arg) => /^acp-extension-claude-pty.*@0\.1\.5$/.test(arg))).toBe(
      true
    );
    expect(historyLaunch.env.PATH).toBe('/usr/bin');
  });

  it('uses the same registry ACP npx launch as normal sessions', async () => {
    const provider = { cliType: 'registry', agentType: 'auggie' } as const;
    const sessionLaunch = resolveACPProcessLaunch(provider);
    const historyLaunch = await resolveHistoryACPProcessLaunch({
      provider,
      env: { PATH: '/usr/bin' },
    });

    expect(historyLaunch.command).toBe(sessionLaunch.command);
    expect(historyLaunch.args).toEqual(sessionLaunch.args);
    expect(historyLaunch.env.PATH).toBe('/usr/bin');
    expect(historyLaunch.env.AUGMENT_DISABLE_AUTO_UPDATE).toBe('1');
  });

  it('uses the same registry ACP local launch as normal sessions', async () => {
    const provider = { cliType: 'registry', agentType: 'goose' } as const;
    const sessionLaunch = resolveACPProcessLaunch(provider);
    const historyLaunch = await resolveHistoryACPProcessLaunch({
      provider,
      env: { PATH: '/usr/bin' },
    });

    expect(historyLaunch.command).toBe(sessionLaunch.command);
    expect(historyLaunch.args).toEqual(sessionLaunch.args);
    expect(historyLaunch.command).toBe('goose');
    expect(historyLaunch.args).toEqual(['--acp=true']);
  });
});
