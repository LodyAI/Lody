import { makeApplicationRuntime } from '@lody/shared/node/application-runtime';
import {
  LoginShellCache,
  LoginShellCacheLive,
  LoginShellEnvironment,
} from '@lody/shared/node/login-shell-env';
import { bindLoginShellCacheLegacy } from '../src/agent/login-shell-env';
import { Cause, Effect, Layer } from 'effect';
import {
  acquireSessionCredentialsLegacy,
  type SessionCredentials,
} from '../src/session/session-credentials';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import os from 'os';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Session } from '../src/session/session';

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import type { ACPSessionId, LocalProjectId, SessionId, WorkspaceId } from '@lody/shared';

import { SessionManager, type ISession } from '../src/session/session-manager';
import type { SessionConfig } from '../src/session/types';
import type { LoroDocumentManager } from '../src/lib/loro/doc';
import type { Logger } from '../src/utils/logger';
import type { SessionSandbox, SessionSandboxLimits } from '../src/session/session-sandbox';
import type { GitHubTokenManager } from '../src/lib/github-token-manager';
import {
  GitCredentialBroker,
  isGitCredentialLeaseContextReadable,
} from '../src/lib/git-credential-broker';
import { createTestCloudPort } from './test-cloud-port';

// Sessions borrow the same explicit application owner as production launchers.
let shellOwner: ReturnType<typeof makeApplicationRuntime<LoginShellCache, never>>;
beforeEach(() => {
  shellOwner = makeApplicationRuntime(
    LoginShellCacheLive.pipe(
      Layer.provide(
        Layer.succeed(LoginShellEnvironment, {
          probe: () => Effect.succeed({}),
        })
      )
    ),
    { recover: Effect.failCause, project: Cause.squash }
  );
  bindLoginShellCacheLegacy(shellOwner);
});
afterEach(async () => {
  await shellOwner.closeLegacy();
});

const GIB = 1024 * 1024 * 1024;

// Mock getEffectiveMemoryLimitBytes to return the same value as the mocked os.totalmem()
// so the test controls the memory budget deterministically.
vi.mock('../src/utils/memory', () => ({
  getEffectiveMemoryLimitBytes: vi.fn(() => 16 * GIB),
  getAvailableMemoryBytes: vi.fn(() => 8 * GIB),
}));

const createSilentLogger = (): Logger => ({
  info: () => {},
  warn: () => {},
  error: () => {},
  success: () => {},
  debug: () => {},
  trace: () => {},
  setLevel: () => {},
  child: () => createSilentLogger(),
  close: async () => {},
});

const createWorkspaceDocument = (): LoroDocumentManager =>
  ({
    repo: { getDocMeta: vi.fn(async () => ({ meta: { userId: 'user-1' } })) },
    getOrCreateSessionDoc: vi.fn(async () => ({
      getMetaState: async () => ({}),
      setRepoFullName: vi.fn(async () => {}),
    })),
    cleanUp: vi.fn(async () => {}),
  }) as unknown as LoroDocumentManager;

const createSandbox = (): SessionSandbox & {
  applyLimits: ReturnType<typeof vi.fn>;
} => ({
  enabled: true,
  description: 'test-sandbox',
  applyLimits: vi.fn(async (_limits: SessionSandboxLimits) => {}),
  spawn: vi.fn(async () => {
    throw new Error('Not implemented in this test');
  }),
  terminate: vi.fn(async () => {}),
  cleanup: vi.fn(async () => {}),
});

const createConfig = (sessionId: string): SessionConfig => ({
  workspaceId: 'workspace-1' as WorkspaceId,
  requesterUserId: 'user-1',
  machineId: 'machine-1',
  agentCliType: 'builtin',
  agentType: 'codex',
  mcpServerIds: [],
  sessionId: sessionId as SessionId,
  userName: 'test-user',
  userEmail: 'test@example.com',
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('SessionManager sandbox rebalance', () => {
  it('rebalances execution-plane limits when sessions are added and removed', async () => {
    vi.spyOn(os, 'totalmem').mockReturnValue(16 * GIB);
    vi.spyOn(os, 'cpus').mockReturnValue(
      Array.from({ length: 8 }, () => ({ model: 'test', speed: 1, times: {} })) as os.CpuInfo[]
    );

    const sandboxes = new Map<string, ReturnType<typeof createSandbox>>();
    const manager = new SessionManager(
      createSilentLogger(),
      'token',
      'machine-1',
      'workspace-1',
      createWorkspaceDocument(),
      {
        cloudPort: createTestCloudPort(),
        sessionSandboxFactory: async (sessionId) => {
          const sandbox = createSandbox();
          sandboxes.set(sessionId, sandbox);
          return sandbox;
        },
      }
    );

    const managerInternals = manager as unknown as {
      createSessionInner(config: SessionConfig): Promise<ISession>;
    };

    const sessionOne = await managerInternals.createSessionInner(createConfig('session-1'));
    const sandboxOne = sandboxes.get('session-1');
    expect(sandboxOne?.applyLimits).toHaveBeenCalledWith({
      memoryMaxBytes: Math.floor(16 * GIB * 0.75),
      cpuMax: '600000 100000',
      pidsMax: 1024,
    });

    const sessionTwo = await managerInternals.createSessionInner(createConfig('session-2'));
    const sandboxTwo = sandboxes.get('session-2');
    const sharedLimits = {
      memoryMaxBytes: Math.floor((16 * GIB * 0.75) / 2),
      cpuMax: '300000 100000',
      pidsMax: 1024,
    };
    expect(sandboxOne?.applyLimits).toHaveBeenLastCalledWith(sharedLimits);
    expect(sandboxTwo?.applyLimits).toHaveBeenCalledWith(sharedLimits);

    (
      sessionOne as unknown as {
        emit(event: 'terminated', payload: { sessionId: SessionId; exitCode: number }): void;
      }
    ).emit('terminated', {
      sessionId: 'session-1' as SessionId,
      exitCode: 0,
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(sandboxTwo?.applyLimits).toHaveBeenLastCalledWith({
      memoryMaxBytes: Math.floor(16 * GIB * 0.75),
      cpuMax: '600000 100000',
      pidsMax: 1024,
    });
    expect(manager.getSession('session-1' as SessionId)).toBeNull();
    expect(manager.getSession('session-2' as SessionId)).toBe(sessionTwo);
  });

  it('keeps the conversation owner when another participant starts a turn', async () => {
    const document = createWorkspaceDocument();
    const manager = new SessionManager(
      createSilentLogger(),
      'token',
      'machine-1',
      'workspace-1',
      document,
      { cloudPort: createTestCloudPort() }
    );
    const tokenManager = {
      invalidate: vi.fn(),
      getWriteTokenForRepo: vi.fn(async () => {
        throw new Error('requester denied');
      }),
    } as unknown as GitHubTokenManager;
    const broker = new GitCredentialBroker({ tokenManager, logger: createSilentLogger() });
    const credentials = acquireSessionCredentialsLegacy(broker, {
      sessionId: 'session-1',
      requesterUserId: 'user-1',
      machineId: 'machine-1',
    });
    Object.assign(manager as unknown as Record<string, unknown>, {
      githubTokenManager: tokenManager,
      gitCredentialBroker: broker,
    });

    const env: Record<string, string | undefined> = {};
    const updateEnv = (next: Record<string, string | undefined>) => Object.assign(env, next);
    const session = {
      sessionId: 'session-1' as SessionId,
      updateEnv,
      getGitHubCredentials: () => credentials,
    } as unknown as ISession;

    try {
      await manager.validateSessionCredentials(session, 'user-2');
      vi.mocked(document.repo.getDocMeta).mockResolvedValue(undefined as never);
      await expect(
        manager.validateSessionCredentials(session, 'user-2', 'replace-before-prompt')
      ).rejects.toThrow('GitHub session owner is missing');
      expect(credentials.mode).toBe('managed');
      if (credentials.mode === 'managed') {
        expect(credentials.lease.active).toBe(true);
        expect(credentials.lease.context.requesterUserId).toBe('user-1');
      }
      expect(env).toEqual({});
    } finally {
      await credentials.release();
    }
  });

  it.each(['prompt', 'steer', 'cleanup failure'] as const)(
    'scrubs the old environment on ownership transfer during %s',
    async (operation) => {
      const directory = mkdtempSync(path.join(os.tmpdir(), 'lody-owner-transfer-'));
      vi.stubEnv('LODY_DATA_DIR', directory);
      vi.stubEnv('GH_TOKEN', 'machine-owner-secret');
      vi.stubEnv('GITHUB_TOKEN', 'machine-owner-secondary');
      const document = createWorkspaceDocument();
      vi.mocked(document.repo.getDocMeta).mockResolvedValue({
        meta: { userId: 'user-2' },
      } as never);
      const sandbox = createSandbox();
      const manager = new SessionManager(
        createSilentLogger(),
        'token',
        'machine-1',
        'workspace-1',
        document,
        { cloudPort: createTestCloudPort(), sessionSandboxFactory: async () => sandbox }
      );
      const tokenManager = {} as GitHubTokenManager;
      const broker = new GitCredentialBroker({
        tokenManager,
        logger: createSilentLogger(),
        workspaceId: 'workspace-1',
        ownerUserId: 'user-1',
      });
      const credentials = acquireSessionCredentialsLegacy(broker, {
        sessionId: 'session-1',
        requesterUserId: 'user-1',
        machineId: 'machine-1',
      });
      Object.assign(manager, { githubTokenManager: tokenManager, gitCredentialBroker: broker });
      const config = createConfig('session-1');
      const child = Object.assign(new EventEmitter(), {
        pid: 1234,
        exitCode: null as number | null,
      }) as ChildProcess;
      let terminalEnv: NodeJS.ProcessEnv | undefined;
      vi.spyOn(sandbox, 'spawn').mockImplementation(async (_command, _args, options) => {
        terminalEnv = options.env;
        return {
          child,
          inspectExit: async () => null,
          onStdout: () => () => {},
          onStderr: () => () => {},
          onExit: (listener) => {
            child.on('exit', listener);
            return () => child.off('exit', listener);
          },
          onClose: (listener) => {
            child.on('close', listener);
            return () => child.off('close', listener);
          },
          onError: (listener) => {
            child.on('error', listener);
            return () => child.off('error', listener);
          },
          terminate: async () => {
            child.exitCode = 0;
            child.emit('exit', 0, null);
            child.emit('close', 0, null);
          },
        };
      });
      const internals = manager as unknown as {
        createSessionInner(
          config: SessionConfig,
          credentials: SessionCredentials
        ): Promise<Session>;
        prepareGitHubRepoSessionConfig(config: SessionConfig): Promise<SessionCredentials>;
      };
      const session = await internals.createSessionInner(
        { ...config, workdir: directory },
        credentials
      );
      session.acpSessionId = 'old-owner-acp' as ACPSessionId;
      await session.terminalManager.createTerminal(
        session.acpSessionId,
        'fixture',
        ['keep-open'],
        directory
      );
      expect(terminalEnv?.GH_TOKEN).toBe('machine-owner-secret');
      const shell = session as unknown as { buildShellEnv(): NodeJS.ProcessEnv };
      expect(shell.buildShellEnv().GH_TOKEN).toBe('machine-owner-secret');
      let terminated = false;
      session.on('terminated', () => {
        terminated = true;
      });
      try {
        if (operation === 'cleanup failure') {
          vi.spyOn(sandbox, 'terminate').mockRejectedValueOnce(new Error('process survived'));
          await expect(
            manager.validateSessionCredentials(session, 'user-2', 'replace-before-prompt')
          ).rejects.toThrow('resources were not released');
          expect(manager.getSession(config.sessionId!)).toBe(session);
          expect(terminated).toBe(false);
          expect(credentials.mode === 'managed' && credentials.lease.active).toBe(false);
          await manager.terminateSession(session.sessionId, true);
        } else if (operation === 'prompt') {
          await expect(
            manager.validateSessionCredentials(session, 'user-2', 'replace-before-prompt')
          ).resolves.toBe('retired');
          const replacement = await internals.prepareGitHubRepoSessionConfig({
            ...config,
            resume: true,
          });
          try {
            if (replacement.mode !== 'managed' || credentials.mode !== 'managed')
              throw new Error('Expected managed credentials');
            expect(replacement.lease.active).toBe(true);
            expect(replacement.lease.context.requesterUserId).toBe('user-2');
            expect(replacement.lease.allowLocalAuth).toBe(false);
            expect(replacement.lease.contextToken).not.toBe(credentials.lease.contextToken);
          } finally {
            await replacement.release();
          }
        } else {
          await expect(manager.validateSessionCredentials(session, 'user-2')).rejects.toThrow(
            'github_owner_changed'
          );
        }
        expect(manager.getSession(config.sessionId!)).toBeNull();
        expect(credentials.mode === 'managed' && credentials.lease.active).toBe(false);
        expect(shell.buildShellEnv().GH_TOKEN).toBeUndefined();
        expect(shell.buildShellEnv().GITHUB_TOKEN).toBeUndefined();
        expect(terminated).toBe(true);
        expect(child.exitCode).toBe(0);
        expect(session.acpSessionId).toBeNull();
        await expect(session.exec('git', ['status'], directory, false)).rejects.toThrow(
          'not running'
        );
      } finally {
        await broker.shutdown();
        vi.unstubAllEnvs();
        rmSync(directory, { recursive: true, force: true });
      }
    }
  );

  it.each([
    { reason: 'missing context file', expectedError: 'github_runtime_context_unreadable' },
    { reason: 'corrupted context file', expectedError: 'github_runtime_context_unreadable' },
    { reason: 'revoked lease', expectedError: 'github_runtime_context_invalid' },
  ] as const)(
    'retires a mounted session before prompt submission on $reason so old sessions do not stay stuck on context_unreadable',
    async ({ reason, expectedError }) => {
      const directory = mkdtempSync(path.join(os.tmpdir(), 'lody-stale-context-'));
      vi.stubEnv('LODY_DATA_DIR', directory);
      const document = createWorkspaceDocument();
      vi.mocked(document.repo.getDocMeta).mockResolvedValue({
        meta: { userId: 'user-1' },
      } as never);
      const sandbox = createSandbox();
      const manager = new SessionManager(
        createSilentLogger(),
        'token',
        'machine-1',
        'workspace-1',
        document,
        { cloudPort: createTestCloudPort(), sessionSandboxFactory: async () => sandbox }
      );
      const tokenManager = {} as GitHubTokenManager;
      const broker = new GitCredentialBroker({
        tokenManager,
        logger: createSilentLogger(),
        workspaceId: 'workspace-1',
        ownerUserId: 'user-1',
      });
      const credentials = acquireSessionCredentialsLegacy(broker, {
        sessionId: 'session-1',
        requesterUserId: 'user-1',
        machineId: 'machine-1',
      });
      Object.assign(manager, { githubTokenManager: tokenManager, gitCredentialBroker: broker });
      const config: SessionConfig = {
        ...createConfig('session-1'),
        githubRepo: 'owner/repo',
      };
      const internals = manager as unknown as {
        createSessionInner(
          config: SessionConfig,
          credentials: SessionCredentials
        ): Promise<Session>;
        prepareGitHubRepoSessionConfig(config: SessionConfig): Promise<SessionCredentials>;
      };
      const session = await internals.createSessionInner(
        { ...config, workdir: directory },
        credentials
      );
      let terminated = false;
      session.on('terminated', () => {
        terminated = true;
      });
      try {
        expect(credentials.mode).toBe('managed');
        if (credentials.mode !== 'managed') throw new Error('Expected managed credentials');
        expect(credentials.lease.contextFilePath).toBeTruthy();
        expect(manager.githubCredentialsNeedRefresh(session)).toBe(false);

        if (reason === 'missing context file') {
          unlinkSync(credentials.lease.contextFilePath!);
        } else if (reason === 'corrupted context file') {
          writeFileSync(credentials.lease.contextFilePath!, '{not-valid-json', 'utf8');
        } else {
          credentials.lease.revoke();
        }

        expect(manager.githubCredentialsNeedRefresh(session)).toBe(true);
        // Steer/non-replaceable callers fail closed without crossing a runtime handoff.
        await expect(manager.validateSessionCredentials(session, 'user-1')).rejects.toThrow(
          expectedError
        );
        expect(manager.getSession(config.sessionId!)).toBe(session);
        expect(terminated).toBe(false);

        // Before prompt submission, the mounted session is retired so the next turn restores fresh credentials.
        await expect(
          manager.validateSessionCredentials(session, 'user-1', 'replace-before-prompt')
        ).resolves.toBe('retired');
        expect(manager.getSession(config.sessionId!)).toBeNull();
        expect(credentials.lease.active).toBe(false);
        expect(terminated).toBe(true);

        const replacement = await internals.prepareGitHubRepoSessionConfig({
          ...config,
          resume: true,
        });
        try {
          if (replacement.mode !== 'managed') throw new Error('Expected managed credentials');
          expect(replacement.lease.active).toBe(true);
          expect(replacement.lease.contextToken).not.toBe(credentials.lease.contextToken);
          expect(replacement.lease.contextFilePath).toBeTruthy();
          expect(isGitCredentialLeaseContextReadable(replacement.lease)).toBe(true);
        } finally {
          await replacement.release();
        }
      } finally {
        await broker.shutdown();
        vi.unstubAllEnvs();
        rmSync(directory, { recursive: true, force: true });
      }
    }
  );

  it.each([false, true])(
    'keeps local project native credentials (worktree=%s)',
    async (useWorktree) => {
      const manager = new SessionManager(
        createSilentLogger(),
        'token',
        'machine-1',
        'workspace-1',
        createWorkspaceDocument(),
        { cloudPort: createTestCloudPort() }
      );
      const tokenManager = {
        retainRepoOwner: () => {
          throw new Error('Local projects must not use managed tokens');
        },
      } as unknown as GitHubTokenManager;
      const broker = new GitCredentialBroker({ tokenManager, logger: createSilentLogger() });
      // An obsolete managed lease has the SAME logical Session ID.
      const stale = acquireSessionCredentialsLegacy(broker, {
        sessionId: 'local-session',
        requesterUserId: 'user-1',
        machineId: 'machine-1',
      });
      Object.assign(manager, { githubTokenManager: tokenManager, gitCredentialBroker: broker });
      const nativeEnv = {
        GH_TOKEN: 'synthetic-local-gh-token',
        GITHUB_TOKEN: 'synthetic-local-github-token',
        PATH: '/native/bin',
        BASH_ENV: '/native/bashenv',
        ZDOTDIR: '/native/zsh',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'credential.helper',
        GIT_CONFIG_VALUE_0: 'native-helper',
        GIT_SSH_COMMAND: 'ssh -i /native/key',
      };
      const config: SessionConfig = {
        ...createConfig('local-session'),
        project: {
          kind: 'local',
          localProjectId: 'local-project' as LocalProjectId,
          useWorktree,
          githubRepoFullName: 'owner/repo',
        },
        githubRepo: 'owner/repo',
        githubRepoUrl: 'git@github.com:owner/repo.git',
        env: { ...nativeEnv },
      };
      const prepare = manager as unknown as {
        prepareGitHubRepoSessionConfig(config: SessionConfig): Promise<SessionCredentials>;
      };
      const credentials = await prepare.prepareGitHubRepoSessionConfig(config);
      expect(config.env).toEqual(nativeEnv);
      expect(credentials.mode).toBe('native');
      expect(config.githubRepoUrl).toBe('git@github.com:owner/repo.git');
      const session = {
        sessionId: config.sessionId,
        getGitHubCredentials: () => credentials,
        updateEnv: (env: Record<string, string | undefined>) =>
          Object.assign(config.env ?? {}, env),
      } as ISession;
      await manager.validateSessionCredentials(session, 'user-2');
      expect(config.env).toEqual(nativeEnv);
      await manager.validateSessionCredentials(session, 'user-2');
      await stale.release();
      expect(config.env).toEqual(nativeEnv);
    }
  );
});

describe('SessionManager identity preflight', () => {
  it.each(['timeout', 'rejection', 'abandon', 'cancel'] as const)(
    '%s never leaves startup waiting on identity or revives a retired attempt',
    async (mode) => {
      const directory = mkdtempSync(path.join(os.tmpdir(), 'lody-identity-preflight-'));
      vi.stubEnv('LODY_DATA_DIR', directory);
      const entered = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<{ id: string; name: string; email: string } | null>();
      const doc = createWorkspaceDocument();
      let persistedId: string | undefined;
      vi.mocked(doc.getOrCreateSessionDoc).mockResolvedValue({
        getMetaState: async () => ({}),
        setRepoFullName: async () => {},
        setACPSessionId: async (id: string) => {
          persistedId = id;
        },
      } as never);
      let resolveWorkspaceUserImpl = () => {
        if (!vi.isFakeTimers())
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        entered.resolve();
        return mode === 'rejection' ? Promise.reject(new Error('offline')) : answer.promise;
      };
      const baseCloudPort = createTestCloudPort();
      const manager = new SessionManager(
        createSilentLogger(),
        'token',
        'machine-1',
        'workspace-1',
        doc,
        {
          cloudPort: {
            ...baseCloudPort,
            access: {
              ...baseCloudPort.access,
              resolveWorkspaceUser: () => resolveWorkspaceUserImpl(),
            },
          },
          sessionSandboxFactory: async () => createSandbox(),
        }
      );
      // Keep this fixture on native credentials with a non-owner requester so
      // startup always exercises the bounded cloud account-profile lookup.
      const config: SessionConfig = {
        ...createConfig('identity-preflight'),
        requesterUserId: 'user-2',
        assumeDocExisting: true,
        agentCliType: 'custom',
        agentType: 'custom-fixture',
        customAcp: { command: 'fixture', args: [] },
        project: { kind: 'local', localProjectId: 'fixture' as LocalProjectId },
        workdir: directory,
      };
      let launched = false;
      vi.spyOn(Session.prototype, 'createAgent').mockImplementation(async () => {
        launched = true;
        return 'fixture-acp';
      });
      const pending = manager.createSession(config);
      // Observe rejection before cancellation to avoid an unhandled rejection.
      const outcome = pending.then(
        (session) => ({ session }),
        (error: unknown) => ({ error })
      );
      try {
        await entered.promise;
        if (mode === 'abandon' || mode === 'cancel') {
          if (mode === 'abandon')
            manager.abandonPendingSessionCreate(config.sessionId!, 'cancelled fixture');
          else await manager.requestSessionTerminate(config.sessionId!);
          vi.useRealTimers();
          expect(await outcome).toHaveProperty('error');
          answer.resolve({ id: 'user-2', name: 'Late User', email: 'late@example.com' });
          await answer.promise;
          expect(launched).toBe(false);
          expect(persistedId).toBeUndefined();
          expect(manager.getSession(config.sessionId!)).toBeNull();
          expect(manager.getPendingSession(config.sessionId!)).toBeNull();
          // A new attempt for the same Session must have an independent lifetime.
          resolveWorkspaceUserImpl = () =>
            Promise.resolve({ id: 'user-2', name: 'Teammate', email: 'teammate@example.com' });
          const replacement = await manager.createSession({ ...config });
          expect(manager.getSession(config.sessionId!)).toBe(replacement);
          expect(persistedId).toBe('fixture-acp');
          await replacement.terminate(true);
        } else {
          await vi.advanceTimersByTimeAsync(3_000);
          vi.useRealTimers();
          const result = await outcome;
          if (!('session' in result)) throw result.error;
          expect(launched).toBe(true);
          expect(persistedId).toBe('fixture-acp');
          const identity = result.session.getGitIdentityForUser('user-2');
          answer.resolve({ id: 'user-2', name: 'Late User', email: 'late@example.com' });
          await answer.promise;
          expect(result.session.getGitIdentityForUser('user-2')).toEqual(identity);
          await result.session.terminate(true);
        }
      } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
        rmSync(directory, { recursive: true, force: true });
      }
    }
  );
});
