import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { deriveRepoIdFromLocalProjectPath } from '@lody/shared/node/worktree-paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  encodeProjectPreparationProgress,
  SESSION_WORKSPACE_RESUME_WARNING_SOURCE,
  type ACPSessionId,
  type AgentConfigId,
  type AgentConfigMeta,
  type LocalProjectId,
  type MachineId,
  type McpServerId,
  type RepoId,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';

import { getDefaultSessionWorkdir, Session } from './session';
import { SessionManager, type ISession } from './session-manager';
import { createNoopSessionSandbox } from './session-sandbox';
import type { SessionConfig } from './types';
import { TURN_BUDGETS } from './turn-budgets';
import type { AgentSessionWarning } from '../agent/agent-client';
import type { LoroDocumentManager } from '../lib/loro/doc';
import type { Logger } from '../utils/logger';
import { runWorktreeSetup } from './worktree/worktree-setup-runner';
import {
  getWorktreeManager,
  type GitCredentialBrokerAuth,
  type WorktreeManagerSource,
} from './worktree/worktree-manager';
import {
  hasWorktreeArtifactsCleaned,
  markWorktreeArtifactsCleaned,
} from './worktree/worktree-artifact-cleaner';
import { getReclaimedFilesDir } from './worktree/worktree-reclaim';
import { createLocalCloudPort } from '@lody/platform';
import * as codexProfiles from '../agent/codex-profile-store';
import * as agentProfiles from '../agent/agent-profile-store';
import * as agentSetting from '../agent/setting';
import { sessionMcpAuthRevisionsChanged } from '../agent/session-mcp-resolver';
import { useTestDataDirectory } from '../../tests/temporary-installation';

vi.mock('./worktree/worktree-setup-runner', () => ({
  runWorktreeSetup: vi.fn(async () => undefined),
}));

vi.mock('./worktree/worktree-setup-config-store', () => ({
  readLocalProjectWorktreeSetup: vi.fn(async () => ({
    scripts: { bash: 'echo setup' },
  })),
}));

const createLogger = (): Logger => {
  const logger: Logger = {
    debug: vi.fn(),
    trace: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    setLevel: vi.fn(),
    setDebug: vi.fn(),
    child: vi.fn(() => logger),
    close: vi.fn(async () => undefined),
  };
  return logger;
};

const createTestCloudPort = () =>
  createLocalCloudPort({ identity: { userId: 'user-1' }, workspaces: [] });

describe('SessionManager agent archive (#1537)', () => {
  const sessionId = 'native-archive' as SessionId;
  function fixture(
    sync: NonNullable<ConstructorParameters<typeof SessionManager>[5]['syncAgentSessionArchive']>
  ) {
    const meta: SessionMeta = {
      id: sessionId,
      machineId: 'machine-1' as MachineId,
      userId: 'user-1',
      createdAt: '2026-11-03T00:00:00.000Z',
      cliType: 'builtin',
      agentType: 'codex',
      agentConfigId: 'codex-provider' as AgentConfigId,
      acpSessionId: 'exact-native-id' as ACPSessionId,
      isArchived: true,
    };
    const provider: AgentConfigMeta = {
      id: 'codex-provider' as AgentConfigId,
      machineId: 'machine-1' as MachineId,
      name: 'Codex',
      description: undefined,
      cliType: 'builtin',
      agentType: 'codex',
      env: { CODEX_HOME: '/synthetic/codex-account' },
      runtimeOverrides: { codexPath: '/synthetic/codex' },
    };
    let clean = false;
    const workspace = {
      repo: { getDocMeta: async () => ({ meta }) },
      getAgentConfigById: async () => provider,
      cleanSessionDoc: async () => {
        clean = true;
      },
    } as unknown as LoroDocumentManager;
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      workspace,
      { cloudPort: createTestCloudPort(), syncAgentSessionArchive: sync }
    );
    return { manager, meta, provider, workspace, cleaned: () => clean };
  }

  it('does not archive the parent native session when archiving an unmaterialized deferred fork', async () => {
    const sync = vi.fn(async () => 'native' as const);
    const state = fixture(sync);
    state.meta.acpSessionId = undefined;
    state.meta.pendingAcpFork = {
      sourceAcpSessionId: 'parent-native-thread' as ACPSessionId,
      forkSessionTurnId: 'turn-1',
    };
    state.meta.isArchived = true;

    const warning = await state.manager.syncNativeSessionArchive(sessionId, true);

    expect(warning).toBeUndefined();
    expect(sync).not.toHaveBeenCalled();
  });

  it('keeps an independently archived native conversation archived on ordinary cold resume', async () => {
    let nativeArchived = true;
    const state = fixture(async ({ archived }) => {
      nativeArchived = archived;
      return 'native';
    });
    state.meta.isArchived = false;
    const config = createSessionConfig({
      sessionId,
      agentCliType: 'custom',
      agentType: 'custom-agent',
    });
    const stop = new Error('reached normal startup');
    vi.spyOn(
      state.manager as unknown as { prepareGitHubRepoSessionConfig(): Promise<never> },
      'prepareGitHubRepoSessionConfig'
    ).mockRejectedValue(stop);
    await expect(
      state.manager.createSession(config, { resumeSessionId: state.meta.acpSessionId })
    ).rejects.toBe(stop);
    expect(nativeArchived).toBe(true);
  });

  it('waits for an observed Lody restore before resuming its native session', async () => {
    let nativeArchived = true;
    const state = fixture(async ({ archived }) => {
      nativeArchived = archived;
      return 'native';
    });
    state.meta.isArchived = false;
    const started = deferred<void>();
    const release = deferred<void>();
    const observation = state.manager.observeArchiveChange(sessionId, async () => {
      started.resolve();
      await release.promise;
      await state.manager.syncNativeSessionArchive(sessionId, false);
    });
    await started.promise;
    const config = createSessionConfig({
      sessionId,
      agentCliType: 'custom',
      agentType: 'custom-agent',
    });
    const stop = new Error('reached normal startup');
    vi.spyOn(
      state.manager as unknown as { prepareGitHubRepoSessionConfig(): Promise<never> },
      'prepareGitHubRepoSessionConfig'
    ).mockImplementation(async () => {
      expect(nativeArchived).toBe(false);
      throw stop;
    });
    const resume = state.manager.createSession(config, {
      resumeSessionId: state.meta.acpSessionId,
    });
    release.resolve();
    await expect(resume).rejects.toBe(stop);
    await observation;
  });

  it('syncs the exact native id and saved account before releasing the Lody document', async () => {
    let archived: string | undefined;
    const state = fixture(async (input) => {
      expect(state.cleaned()).toBe(false);
      expect(input.env?.CODEX_HOME).toBe('/synthetic/codex-account');
      expect(await input.shouldApply?.()).toBe(true);
      archived = input.nativeSessionId;
      return 'native';
    });
    await state.manager.archiveSession(sessionId);
    expect(archived).toBe('exact-native-id');
    expect(state.cleaned()).toBe(true);
  });

  it.each(['builtin', 'custom', 'registry'] as const)(
    'negotiates archives for a %s provider',
    async (cliType) => {
      let nativeId: string | undefined;
      const state = fixture(async (input) => {
        expect(input.cliType).toBe(cliType);
        expect(input.agentType).toBe('claude');
        nativeId = input.nativeSessionId;
        return 'native';
      });
      state.provider.cliType = cliType;
      state.provider.agentType = 'claude';
      await expect(state.manager.archiveSession(sessionId)).resolves.toBeUndefined();
      expect(nativeId).toBe('exact-native-id');
      expect(state.cleaned()).toBe(true);
    }
  );

  it.each(['unsupported', 'title-marker'] as const)(
    'reports %s separately from native archive success',
    async (result) => {
      const state = fixture(async () => result);
      let warning: AgentSessionWarning | undefined;
      await state.manager.archiveSession(sessionId, {
        recordWarning: async (recorded) => {
          expect(state.cleaned()).toBe(false);
          warning = recorded;
        },
      });
      expect(state.cleaned()).toBe(true);
      expect(warning?.message).toContain(
        result === 'unsupported' ? 'Lody only' : 'native history picker'
      );
    }
  );

  it('preserves native history and cleans the document when runtime release fails', async () => {
    let nativeArchived = false;
    const state = fixture(async () => {
      nativeArchived = true;
      return 'native';
    });
    let warning: AgentSessionWarning | undefined;
    await state.manager.archiveSession(sessionId, {
      releaseFailure: 'processes still running',
      recordWarning: async (value) => {
        warning = value;
      },
    });
    expect(nativeArchived).toBe(false);
    expect(state.cleaned()).toBe(true);
    expect(warning?.message).toContain('Agent archive synchronization failed');
  });

  it('still releases the Lody document and exposes a warning after a native failure', async () => {
    const state = fixture(async () => {
      throw new Error('native failure');
    });
    let warning: AgentSessionWarning | undefined;
    await state.manager.archiveSession(sessionId, {
      recordWarning: async (recorded) => {
        warning = recorded;
      },
    });
    expect(state.cleaned()).toBe(true);
    expect(warning?.message).toContain('Agent archive synchronization failed');
  });

  it.each(['success', 'failure'] as const)(
    'keeps the document a restore adopted while archive synchronization ended in %s',
    async (outcome) => {
      const started = deferred<void>();
      const release = deferred<void>();
      const state = fixture(async (input) => {
        if (!input.archived) return 'native';
        started.resolve();
        await release.promise;
        if (outcome === 'failure') throw new Error('native failure');
        return 'native';
      });
      const warnings: string[] = [];
      const archive = state.manager.archiveSession(sessionId, {
        recordWarning: async (warning) => {
          warnings.push(warning.message);
        },
      });
      await started.promise;
      state.meta.isArchived = false;
      const restore = state.manager.syncNativeSessionArchive(sessionId, false);
      release.resolve();
      await Promise.all([archive, restore]);
      expect(state.cleaned()).toBe(false);
      expect(warnings).toHaveLength(outcome === 'failure' ? 1 : 0);
    }
  );

  it('cancels an archive at shutdown and records its failure before the final flush', async () => {
    const started = deferred<void>();
    const state = fixture(async (input) => {
      started.resolve();
      return await new Promise<never>((_resolve, reject) => {
        input.signal?.addEventListener('abort', () => reject(input.signal?.reason), {
          once: true,
        });
      });
    });
    const warnings: string[] = [];
    const archive = state.manager.archiveSession(sessionId, {
      recordWarning: async (warning) => {
        warnings.push(warning.message);
      },
    });
    await started.promise;
    await state.manager.cleanUp({ keepWorkspaceDocumentOpen: true });
    expect(warnings).toEqual([expect.stringContaining('Agent archive synchronization failed')]);
    expect(state.cleaned()).toBe(true);
    await expect(archive).resolves.toBeUndefined();
  });

  it('bounds the shutdown wait for an archive that ignores cancellation', async () => {
    vi.useFakeTimers();
    try {
      const started = deferred<void>();
      const state = fixture(async () => {
        started.resolve();
        return await new Promise<never>(() => {});
      });
      void state.manager.archiveSession(sessionId);
      await started.promise;
      const cleanup = state.manager.cleanUp({ keepWorkspaceDocumentOpen: true });
      const rejected = expect(cleanup).rejects.toThrow('Session manager cleanup failed');
      await vi.advanceTimersByTimeAsync(TURN_BUDGETS.agentCleanupMs);
      await rejected;
    } finally {
      vi.useRealTimers();
    }
  });

  it('serializes restore behind archive and applies the newest committed state', async () => {
    const started = deferred<void>();
    const release = deferred<void>();
    const states: boolean[] = [];
    const state = fixture(async (input) => {
      if (input.archived) {
        started.resolve();
        await release.promise;
      }
      states.push(input.archived);
      return 'native';
    });
    const archive = state.manager.syncNativeSessionArchive(sessionId, true);
    await started.promise;
    state.meta.isArchived = false;
    const restore = state.manager.syncNativeSessionArchive(sessionId, false);
    expect(states).toEqual([]);
    release.resolve();
    await Promise.all([archive, restore]);
    expect(states).toEqual([true, false]);
  });

  it.each(['foreign-machine', 'missing-id', 'different-provider', 'stale-state'] as const)(
    'does not change a native thread for %s',
    async (reason) => {
      const state = fixture(async () => {
        throw new Error('must not reach native operation');
      });
      if (reason === 'foreign-machine') state.meta.machineId = 'machine-2' as MachineId;
      if (reason === 'missing-id') state.meta.acpSessionId = undefined;
      if (reason === 'different-provider') state.provider.id = 'different-id' as AgentConfigId;
      if (reason === 'stale-state') state.meta.isArchived = false;
      await expect(
        state.manager.syncNativeSessionArchive(sessionId, true)
      ).resolves.toBeUndefined();
    }
  );

  it('bounds concurrent native archive syncs, prioritizes restores, and aborts queued jobs on shutdown', async () => {
    const metas = new Map<SessionId, SessionMeta>();
    const makeMeta = (id: SessionId, isArchived: boolean): SessionMeta => ({
      id,
      machineId: 'machine-1' as MachineId,
      userId: 'user-1',
      agentConfigId: 'codex-provider' as AgentConfigId,
      acpSessionId: `native-${id}` as ACPSessionId,
      isArchived,
      createdAt: '2026-07-21T00:00:00.000Z',
    });
    for (let i = 0; i < 8; i++) {
      const id = `bulk-${i}` as SessionId;
      metas.set(id, makeMeta(id, true));
    }
    const restoreId = 'restore-priority' as SessionId;
    metas.set(restoreId, makeMeta(restoreId, false));

    let inFlight = 0;
    let peakInFlight = 0;
    const startedOrder: string[] = [];
    const gates = new Map<string, ReturnType<typeof deferred<void>>>();

    const state = fixture(async (input) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      startedOrder.push(`${input.archived ? 'archive' : 'restore'}:${input.nativeSessionId}`);
      const gate = deferred<void>();
      gates.set(input.nativeSessionId, gate);
      try {
        await new Promise<void>((resolve, reject) => {
          if (input.signal?.aborted) {
            reject(input.signal.reason ?? new Error('aborted'));
            return;
          }
          const onAbort = () => reject(input.signal?.reason ?? new Error('aborted'));
          input.signal?.addEventListener('abort', onAbort, { once: true });
          void gate.promise.then(() => {
            input.signal?.removeEventListener('abort', onAbort);
            resolve();
          });
        });
        return 'native';
      } finally {
        inFlight -= 1;
      }
    });

    const restoreRead = deferred<void>();
    vi.spyOn(state.workspace.repo, 'getDocMeta').mockImplementation(async (roomId) => {
      const id = roomId.replace(/^session-/, '') as SessionId;
      if (id === restoreId) restoreRead.resolve();
      const meta = metas.get(id);
      return meta ? { meta, deleted: false } : undefined;
    });

    // Launch 6 bulk archives simultaneously: only 4 should enter syncAgentSessionArchive.
    const archives = Array.from({ length: 6 }, (_, i) =>
      state.manager.archiveSession(`bulk-${i}` as SessionId)
    );
    await vi.waitFor(() => {
      expect(startedOrder).toHaveLength(4);
    });
    expect(peakInFlight).toBe(4);

    // Queue a restore behind the 2 waiting bulk archives; wait until it has entered the queue.
    const restore = state.manager.syncNativeSessionArchive(restoreId, false);
    await restoreRead.promise;
    for (let i = 0; i < 6; i++) await Promise.resolve();
    gates.get('native-bulk-0')!.resolve();
    await vi.waitFor(() => {
      expect(startedOrder).toHaveLength(5);
    });
    expect(startedOrder[4]).toBe(`restore:native-${restoreId}`);
    expect(peakInFlight).toBe(4);

    // Release the remaining active syncs, and verify shutdown aborts queued archives without starting them.
    gates.get(`native-${restoreId}`)!.resolve();
    await restore;
    // Queue 2 more archives, then trigger shutdown while slots are full.
    const extraArchives = [
      state.manager.archiveSession('bulk-6' as SessionId),
      state.manager.archiveSession('bulk-7' as SessionId),
    ];
    await state.manager.cleanUp({ keepWorkspaceDocumentOpen: true });
    await Promise.all([...archives, ...extraArchives]);
    // Queued bulk-6 and bulk-7 were aborted before ever spawning a native sync.
    expect(startedOrder).not.toContain('archive:native-bulk-6');
    expect(startedOrder).not.toContain('archive:native-bulk-7');
  });

  it('supersedes a queued archive for the same session when a restore arrives via observeArchiveChange', async () => {
    const metas = new Map<SessionId, SessionMeta>();
    for (let i = 0; i < 7; i++) {
      const id = `same-${i}` as SessionId;
      metas.set(id, {
        id,
        machineId: 'machine-1' as MachineId,
        userId: 'user-1',
        agentConfigId: 'codex-provider' as AgentConfigId,
        acpSessionId: `native-${id}` as ACPSessionId,
        isArchived: true,
        createdAt: '2026-07-21T00:00:00.000Z',
      });
    }

    const startedOrder: string[] = [];
    const gates = new Map<string, ReturnType<typeof deferred<void>>>();

    const state = fixture(async (input) => {
      const key = `${input.archived ? 'archive' : 'restore'}:${input.nativeSessionId}`;
      startedOrder.push(key);
      const gate = deferred<void>();
      gates.set(key, gate);
      await new Promise<void>((resolve, reject) => {
        if (input.signal?.aborted) {
          reject(input.signal.reason ?? new Error('aborted'));
          return;
        }
        const onAbort = () => reject(input.signal?.reason ?? new Error('aborted'));
        input.signal?.addEventListener('abort', onAbort, { once: true });
        void gate.promise.then(() => {
          input.signal?.removeEventListener('abort', onAbort);
          resolve();
        });
      });
      return 'native';
    });

    let restoreMetaReads = 0;
    const restoreEnteringSync = deferred<void>();
    vi.spyOn(state.workspace.repo, 'getDocMeta').mockImplementation(async (roomId) => {
      const id = roomId.replace(/^session-/, '') as SessionId;
      const meta = metas.get(id);
      if (id === 'same-6' && meta && !meta.isArchived) {
        restoreMetaReads += 1;
        // 1st read: cleanArchivedSessionDoc; 2nd read: applyNativeSessionArchive(same-6, false).
        if (restoreMetaReads >= 2) restoreEnteringSync.resolve();
      }
      return meta ? { meta, deleted: false } : undefined;
    });

    const reconcile = (id: SessionId) => async () => {
      const meta = metas.get(id);
      if (!meta) return;
      if (meta.isArchived) await state.manager.archiveSession(id);
      else await state.manager.syncNativeSessionArchive(id, false);
    };

    // Enqueue 7 archives via observeArchiveChange: 0..3 start, 4..6 queue.
    const observations = Array.from({ length: 7 }, (_, i) => {
      const id = `same-${i}` as SessionId;
      return state.manager.observeArchiveChange(id, reconcile(id));
    });
    await vi.waitFor(() => {
      expect(startedOrder).toHaveLength(4);
    });

    // Immediately restore same-6 while its archive is still queued at the back.
    const targetId = 'same-6' as SessionId;
    metas.get(targetId)!.isArchived = false;
    const restoreObservation = state.manager.observeArchiveChange(targetId, reconcile(targetId));
    await restoreEnteringSync.promise;
    for (let i = 0; i < 4; i++) await Promise.resolve();

    // Free one slot: restore of same-6 must jump ahead of same-4 and same-5,
    // and same-6's superseded archive must never spawn.
    gates.get('archive:native-same-0')!.resolve();
    await vi.waitFor(() => {
      expect(startedOrder).toHaveLength(5);
    });
    expect(startedOrder[4]).toBe('restore:native-same-6');
    expect(startedOrder).not.toContain('archive:native-same-6');

    gates.get('restore:native-same-6')!.resolve();
    await restoreObservation;
    await state.manager.cleanUp({ keepWorkspaceDocumentOpen: true });
    await Promise.allSettled(observations);
  });
});

type FakeSessionDoc = {
  getMetaState: ReturnType<typeof vi.fn<() => Promise<SessionMeta | undefined>>>;
  setRepoFullName: ReturnType<typeof vi.fn<(repoFullName: string) => Promise<void>>>;
  setBaseBranch: ReturnType<typeof vi.fn<(baseBranch: string) => Promise<void>>>;
  setBranchName: ReturnType<typeof vi.fn<(branchName: string) => Promise<void>>>;
  setIsWorktree: ReturnType<typeof vi.fn<(isWorktree: boolean) => Promise<void>>>;
};

const createSessionDoc = (meta?: SessionMeta): FakeSessionDoc => ({
  getMetaState: vi.fn(async () => meta),
  setRepoFullName: vi.fn(async () => undefined),
  setBaseBranch: vi.fn(async () => undefined),
  setBranchName: vi.fn(async () => undefined),
  setIsWorktree: vi.fn(async () => undefined),
});

const createWorkspaceDocument = (docs: Map<SessionId, FakeSessionDoc>) =>
  ({
    getAgentConfigById: vi.fn(async () => null),
    getOrCreateSessionDoc: vi.fn(async (sessionId: SessionId) => {
      const existing = docs.get(sessionId);
      if (existing) {
        return existing;
      }
      const doc = createSessionDoc();
      docs.set(sessionId, doc);
      return doc;
    }),
    cleanUp: vi.fn(async () => undefined),
    // Some SessionManager paths dereference `repo` directly; keep the fake narrow.
    repo: {
      getDocMeta: vi.fn(async () => undefined),
      upsertDocMeta: vi.fn(async () => undefined),
    },
    persistPendingChanges: vi.fn(async () => undefined),
  }) as unknown as LoroDocumentManager;

const runGit = (cwd: string, args: string[]): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

const createLocalRepo = (rootDir: string): string => {
  const sourceDir = path.join(rootDir, 'source');
  runGit(rootDir, ['init', '-b', 'main', sourceDir]);
  writeFileSync(path.join(sourceDir, 'README.md'), '# local\n', 'utf8');
  runGit(sourceDir, ['add', '-A']);
  runGit(sourceDir, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-m',
    'init',
  ]);
  return sourceDir;
};

const createSessionConfig = (
  overrides: Partial<SessionConfig> & Pick<SessionConfig, 'sessionId'>
): SessionConfig => ({
  workspaceId: 'workspace-1' as WorkspaceId,
  requesterUserId: 'user-1',
  machineId: 'machine-1' as MachineId,
  agentCliType: 'builtin',
  agentType: 'codex',
  mcpServerIds: [],
  assumeDocExisting: true,
  userName: 'Test User',
  userEmail: 'test@example.com',
  ...overrides,
});

const deferred = <T>() => {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
};

const createSessionInner = async (
  manager: SessionManager,
  config: SessionConfig
): Promise<ISession> =>
  await (
    manager as unknown as {
      createSessionInner(config: SessionConfig): Promise<ISession>;
    }
  ).createSessionInner(config);

describe('SessionManager repository Member credentials', () => {
  it('keeps a GitHub-source local-copy session native and never enrolls its host worktree', async () => {
    const temp = mkdtempSync(path.join(os.tmpdir(), 'repository-member-auth-'));
    for (const key of Object.keys(process.env)) {
      if (/^(GIT_|SSH_|LODY_GIT_)/.test(key)) vi.stubEnv(key, undefined);
    }
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_GLOBAL', os.devNull);
    try {
      const root = createLocalRepo(temp);
      runGit(root, ['remote', 'add', 'origin', 'https://github.com/example/web.git']);
      const workspaceDocument = createWorkspaceDocument(new Map());
      const manager = new SessionManager(
        createLogger(),
        'token',
        'machine-1' as MachineId,
        'workspace-1' as WorkspaceId,
        workspaceDocument,
        {
          sessionSandboxFactory: async () => createNoopSessionSandbox(),
          cloudPort: createTestCloudPort(),
        }
      );
      vi.spyOn(manager, 'resolveLocalProjectRootPath').mockImplementation(async (id) =>
        id === 'copy' ? root : temp
      );
      const phases: Array<{ phase: string; detail?: string }> = [];
      const config = createSessionConfig({
        onPresencePhase: (phase, detail) => phases.push({ phase, detail }),
        sessionId: 'repo-member' as SessionId,
        project: { kind: 'github', repoFullName: 'example/web' },
        projectRun: {
          id: '12345678-1234-4234-8234-123456789012' as never,
          name: 'Group',
          root: 'project-group-12345678-1234-4234-8234-123456789012',
          members: {
            ['docs' as keyof NonNullable<SessionConfig['projectRun']>['members']]: {
              o: 1,
              src: {
                kind: 'local',
                machineId: 'machine-1' as MachineId,
                localProjectId: 'docs' as LocalProjectId,
              },
              placement: { kind: 'root', dir: 'docs' },
              path: 'docs',
              base: 'HEAD',
            },
            ['web' as keyof NonNullable<SessionConfig['projectRun']>['members']]: {
              o: 0,
              src: { kind: 'github', repoFullName: 'example/web', preferLocal: true },
              placement: { kind: 'root', dir: 'web' },
              path: 'web',
              base: 'HEAD',
              repositoryCheckout: {
                kind: 'local',
                machineId: 'machine-1' as MachineId,
                localProjectId: 'copy' as LocalProjectId,
              },
            },
          },
        },
      });
      vi.spyOn(workspaceDocument, 'getOrCreateSessionDoc').mockResolvedValue({
        getMetaState: async () => ({ projectRun: config.projectRun }),
        setProjectRun: async (run: NonNullable<SessionConfig['projectRun']>) => {
          config.projectRun = run;
        },
      } as never);
      const internals = manager as unknown as {
        prepareGitHubRepoSessionConfig(
          config: SessionConfig
        ): Promise<import('./session-credentials').SessionCredentials>;
        ensureGitCredentialBrokerEnv(): Promise<never>;
        resolveHostGitBrokerAuth(
          source: WorktreeManagerSource,
          config: SessionConfig,
          credentials: import('./session-credentials').SessionCredentials
        ): Promise<GitCredentialBrokerAuth | undefined>;
      };
      vi.spyOn(internals, 'ensureGitCredentialBrokerEnv').mockRejectedValue(
        new Error('Unexpected broker enrollment')
      );
      const credentials = await internals.prepareGitHubRepoSessionConfig(config);
      expect(phases).toContainEqual({
        phase: 'git-clone',
        detail: encodeProjectPreparationProgress({ step: 'resolve' }),
      });
      expect(credentials.mode).toBe('native');
      expect(config.env).toBeUndefined();
      const releasedManaged = {
        mode: 'managed',
        lease: { active: false },
      } as unknown as import('./session-credentials').SessionCredentials;
      expect(
        await internals.resolveHostGitBrokerAuth(
          { kind: 'local-shared', originalRootPath: root },
          config,
          releasedManaged
        )
      ).toBeUndefined();
      await expect(
        internals.resolveHostGitBrokerAuth(
          { kind: 'github', repoUrl: 'https://github.com/example/managed.git' },
          config,
          releasedManaged
        )
      ).rejects.toMatchObject({ message: 'github_runtime_context_released' });
      await credentials.release();
    } finally {
      vi.unstubAllEnvs();
      rmSync(temp, { recursive: true, force: true });
    }
  });
});

describe('SessionManager ACP project identity', () => {
  it.each([undefined, 'parent-session' as SessionId])(
    'resolves the registered root for local worktree sessions, including child %s',
    async (parentSessionId) => {
      const manager = new SessionManager(
        createLogger(),
        'test-token',
        'machine-1' as MachineId,
        'workspace-1' as WorkspaceId,
        createWorkspaceDocument(new Map()),
        {
          sessionSandboxFactory: async () => createNoopSessionSandbox(),
          cloudPort: createTestCloudPort(),
        }
      );
      const localProjectId = 'local-project' as LocalProjectId;
      vi.spyOn(manager, 'resolveLocalProjectRootPath').mockImplementation(async (id) => {
        if (id !== localProjectId) throw new Error('wrong project');
        return '/registered-project';
      });
      const config = createSessionConfig({
        sessionId: 'session-project' as SessionId,
        parentSessionId,
        project: { kind: 'local', localProjectId, useWorktree: true },
        workdir: '/execution-worktree',
      });
      const session = new Session(config, createLogger(), '/execution-worktree');
      const callbacks = (
        manager as unknown as {
          buildCreateAgentConfig(
            session: Session,
            config: SessionConfig,
            launch: { command: string; args: string[] }
          ): import('./session-manager').CreateAgentConfig;
        }
      ).buildCreateAgentConfig(session, config, { command: 'agent', args: [] });
      expect(await callbacks.resolveWorktreeProject?.()).toEqual({
        version: 1,
        originProjectPath: '/registered-project',
      });
    }
  );
});

describe('SessionManager resume with unavailable project directories', () => {
  let tempHome: string;

  beforeEach(() => {
    tempHome = mkdtempSync(path.join(os.tmpdir(), 'lody-resume-acp-'));
    useTestDataDirectory(tempHome);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(tempHome, { recursive: true, force: true });
  });

  const buildCallbacks = (manager: SessionManager, config: SessionConfig, workdir: string) =>
    (
      manager as unknown as {
        buildCreateAgentConfig(
          session: Session,
          config: SessionConfig,
          launch: { command: string; args: string[] }
        ): import('./session-manager').CreateAgentConfig;
      }
    ).buildCreateAgentConfig(new Session(config, createLogger(), workdir), config, {
      command: 'agent',
      args: [],
    });

  it('omits the project identity of a resumed local project whose folder moved', async () => {
    const manager = new SessionManager(
      createLogger(),
      'test-token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(new Map()),
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );
    const localProjectId = 'local-project' as LocalProjectId;
    vi.spyOn(manager, 'resolveLocalProjectRootPath').mockResolvedValue(
      path.join(tempHome, 'moved-away')
    );
    const config = createSessionConfig({
      sessionId: 'resume-identity' as SessionId,
      project: { kind: 'local', localProjectId, useWorktree: true },
      resume: true,
    });

    expect(await buildCallbacks(manager, config, tempHome).resolveWorktreeProject?.()).toBe(
      undefined
    );
  });

  it('continues without a Project group directory member that moved away', async () => {
    const projectRun = {
      id: '12345678-1234-4234-8234-123456789012' as never,
      name: 'Group',
      root: 'project-group-12345678-1234-4234-8234-123456789012',
      members: {
        ['web' as keyof NonNullable<SessionConfig['projectRun']>['members']]: {
          o: 0,
          src: { kind: 'github' as const, repoFullName: 'example/web' },
          placement: { kind: 'root' as const, dir: 'web' },
          path: 'web',
          base: 'main',
        },
        ['notes' as keyof NonNullable<SessionConfig['projectRun']>['members']]: {
          o: 1,
          access: 'additional' as const,
          src: {
            kind: 'local' as const,
            machineId: 'machine-1' as MachineId,
            localProjectId: 'notes' as LocalProjectId,
          },
          placement: { kind: 'root' as const, dir: 'notes' },
          path: 'notes',
          base: 'HEAD',
        },
      },
    } satisfies NonNullable<SessionConfig['projectRun']>;
    const workspaceDocument = createWorkspaceDocument(new Map());
    vi.spyOn(workspaceDocument, 'getOrCreateSessionDoc').mockResolvedValue({
      getMetaState: async () => ({ projectRun }),
      setProjectRun: async () => {},
    } as never);
    const manager = new SessionManager(
      createLogger(),
      'test-token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      workspaceDocument,
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );
    vi.spyOn(manager, 'resolveLocalProjectRootPath').mockResolvedValue(
      path.join(tempHome, 'notes-moved-away')
    );
    const warnings: Array<{ message: string; source?: string }> = [];
    manager.on('onAgentWarning', (_sessionId, warning) => warnings.push(warning));
    const config = (resume: boolean) =>
      createSessionConfig({ sessionId: 'resume-directories' as SessionId, projectRun, resume });

    await expect(
      buildCallbacks(manager, config(false), tempHome).resolveAdditionalDirectories?.(true)
    ).rejects.toThrow();
    expect(
      await buildCallbacks(manager, config(true), tempHome).resolveAdditionalDirectories?.(true)
    ).toEqual([]);
    expect(warnings).toEqual([
      expect.objectContaining({ source: SESSION_WORKSPACE_RESUME_WARNING_SOURCE }),
    ]);
  });
});

describe('SessionManager Codex provider binding', () => {
  it('requires the live provider before restoring a ready managed profile', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'lody-codex-launch-binding-'));
    const store = new codexProfiles.CodexProfileStore(root, {
      get: async () => undefined,
      set: async () => undefined,
      delete: async () => undefined,
    });
    const storeSpy = vi.spyOn(codexProfiles, 'getCodexProfileStore').mockReturnValue(store);
    try {
      const provider: AgentConfigMeta = {
        id: 'codex-provider' as AgentConfigId,
        machineId: 'machine-1' as MachineId,
        name: 'Work Codex',
        description: undefined,
        cliType: 'builtin',
        agentType: 'codex',
        env: {},
        codexAuth: {
          mode: 'api-key',
          profileId: '989f09cf-0e9a-43b9-a44a-35fa8740a8e4',
          baseUrl: 'https://relay.example.invalid/v1',
        },
      };
      const readyProfile = await store.resolve('workspace-1', provider, true);
      if (!readyProfile) throw new Error('Expected a managed Codex profile');
      await store.withApiKeyCandidate(readyProfile, 'synthetic-key', async () => undefined);

      const workspaceDocument = createWorkspaceDocument(new Map());
      const getProvider = vi.mocked(workspaceDocument.getAgentConfigById);
      const manager = new SessionManager(
        createLogger(),
        'test-token',
        'machine-1' as MachineId,
        'workspace-1' as WorkspaceId,
        workspaceDocument,
        {
          sessionSandboxFactory: async () => createNoopSessionSandbox(),
          cloudPort: createTestCloudPort(),
        }
      );
      const freezeProfile = async (config: SessionConfig) =>
        await (
          manager as unknown as { freezeProfile(config: SessionConfig): Promise<void> }
        ).freezeProfile(config);
      const restoredConfig = () =>
        createSessionConfig({
          sessionId: 'codex-restore' as SessionId,
          agentConfigId: provider.id,
          codexAuth: provider.codexAuth,
        });

      getProvider.mockResolvedValue(null);
      await expect(freezeProfile(restoredConfig())).rejects.toThrow(
        'This Codex provider account is no longer available'
      );

      getProvider.mockResolvedValue({ ...provider, codexAuth: undefined });
      await expect(freezeProfile(restoredConfig())).rejects.toThrow(
        'This Codex provider account is no longer available'
      );

      getProvider.mockResolvedValue(provider);
      const validConfig = restoredConfig();
      await freezeProfile(validConfig);
      expect(validConfig.managedProfile).toMatchObject({
        kind: 'codex-api-key',
        profile: {
          configId: provider.id,
          profile: provider.codexAuth,
        },
      });
      const profileFile = path.join(root, readyProfile.profile.profileId, 'profile.json');
      const original = readFileSync(profileFile, 'utf8');
      writeFileSync(profileFile, '{broken');
      getProvider.mockResolvedValue({ ...provider, codexAuth: undefined });
      await expect(freezeProfile({ ...restoredConfig(), codexAuth: undefined })).rejects.toThrow(
        'This Codex provider account reference is missing'
      );
      await expect(
        freezeProfile({
          ...restoredConfig(),
          agentConfigId: 'unrelated' as AgentConfigId,
          codexAuth: undefined,
        })
      ).resolves.toBeUndefined();
      getProvider.mockResolvedValue(provider);
      await expect(freezeProfile(restoredConfig())).rejects.toThrow('metadata could not be read');
      writeFileSync(profileFile, original);
      await expect(freezeProfile(restoredConfig())).resolves.toBeUndefined();
    } finally {
      storeSpy.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('freezes managed non-Codex agent profiles and fails closed when the account reference is missing', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'lody-agent-freeze-test-'));
    const store = new agentProfiles.AgentProfileStore(root, async () => {});
    const storeSpy = vi.spyOn(agentProfiles, 'getAgentProfileStore').mockReturnValue(store);
    try {
      const provider: AgentConfigMeta = {
        id: 'claude-provider' as AgentConfigId,
        machineId: 'machine-1' as MachineId,
        name: 'Work Claude',
        description: undefined,
        cliType: 'builtin',
        agentType: 'claude',
        env: {},
        accountProfile: {
          mode: 'oauth',
          profileId: '31f7f0f4-7491-4582-b8b8-4382ef379619',
        },
        profileSharedAssets: true,
      };
      const readyProfile = await store.resolve('workspace-1', provider, true);
      if (!readyProfile) throw new Error('Expected a managed agent profile');
      await store.markReady(readyProfile);

      const workspaceDocument = createWorkspaceDocument(new Map());
      const getProvider = vi.mocked(workspaceDocument.getAgentConfigById);
      const manager = new SessionManager(
        createLogger(),
        'test-token',
        'machine-1' as MachineId,
        'workspace-1' as WorkspaceId,
        workspaceDocument,
        {
          sessionSandboxFactory: async () => createNoopSessionSandbox(),
          cloudPort: createTestCloudPort(),
        }
      );
      const freezeProfile = async (config: SessionConfig) =>
        await (
          manager as unknown as { freezeProfile(config: SessionConfig): Promise<void> }
        ).freezeProfile(config);
      const restoredConfig = () =>
        createSessionConfig({
          sessionId: 'claude-restore' as SessionId,
          agentCliType: 'builtin',
          agentType: 'claude',
          agentConfigId: provider.id,
          accountProfile: provider.accountProfile,
        });

      getProvider.mockResolvedValue(provider);
      const validConfig = restoredConfig();
      await freezeProfile(validConfig);
      expect(validConfig.managedProfile).toMatchObject({
        kind: 'agent-oauth',
        profile: {
          configId: provider.id,
          agentType: 'claude',
          profile: provider.accountProfile,
          shareHostAssets: true,
        },
      });

      getProvider.mockResolvedValue({ ...provider, accountProfile: undefined });
      await expect(
        freezeProfile({ ...restoredConfig(), accountProfile: undefined })
      ).rejects.toThrow('This provider account reference is missing');
      await expect(freezeProfile(restoredConfig())).rejects.toThrow(
        'This provider account is no longer available'
      );
    } finally {
      storeSpy.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('SessionManager cleanup phases', () => {
  it('finishes independent cleanup after failures and retries failed owners', async () => {
    const workspaceDocument = createWorkspaceDocument(new Map());
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      workspaceDocument,
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );
    const events: string[] = [];
    let failing = true;
    const resource =
      (name: string, fails = false) =>
      async () => {
        events.push(name);
        if (fails && failing) throw new Error(name);
      };
    const sessionId = 'cleanup-failure' as SessionId;
    const session = await createSessionInner(manager, createSessionConfig({ sessionId }));
    const terminate = session.terminate.bind(session);
    session.terminate = async () => {
      await resource('session', true)();
      await terminate(true);
    };
    Object.assign(manager, {
      mcpAuthentication: { close: resource('mcp', true) },
      workspaceDocument: { cleanUp: resource('workspace') },
      gitCredentialBroker: { shutdown: resource('broker', true) },
      githubTokenManager: { shutdown: resource('token') },
    });
    await expect(manager.cleanUp({ keepWorkspaceDocumentOpen: true })).rejects.toBeInstanceOf(
      AggregateError
    );
    expect(events).toEqual(['session']);
    events.length = 0;
    await expect(manager.cleanUp()).rejects.toBeInstanceOf(AggregateError);
    expect(events).toEqual(['session', 'mcp', 'workspace', 'broker', 'token']);
    expect(manager.getSession(sessionId)).toBe(session);
    failing = false;
    events.length = 0;
    await manager.cleanUp();
    expect(events).toEqual(['session', 'mcp', 'workspace', 'broker']);
    expect(manager.getSession(sessionId)).toBeNull();
  });
});

describe('SessionManager MCP credential revisions', () => {
  it('lets only the CLI account observe local credential changes', () => {
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(new Map()),
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );
    let revision = 1;
    Object.assign(manager, { mcpAuthentication: { getAuthRevision: () => revision } });
    const ids = ['server-a' as McpServerId];
    const mountFor = (userId: string) => ({
      fingerprint: 'same-config',
      authRevisions: manager.readMcpAuthRevisions(ids, userId),
    });
    const owner = mountFor('user-1');
    const member = mountFor('member-1');
    expect(owner.authRevisions).toEqual({ 'server-a': 1 });
    revision = 2;
    expect(sessionMcpAuthRevisionsChanged(owner, manager.readMcpAuthRevisions(ids, 'user-1'))).toBe(
      true
    );
    expect(
      sessionMcpAuthRevisionsChanged(member, manager.readMcpAuthRevisions(ids, 'member-1'))
    ).toBe(false);
  });
});

describe('SessionManager child session workdir resolution', () => {
  let tempHome: string;

  beforeEach(() => {
    tempHome = mkdtempSync(path.join(os.tmpdir(), 'lody-session-manager-'));
    vi.stubEnv('HOME', tempHome);
    useTestDataDirectory(tempHome);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(tempHome, { recursive: true, force: true });
  });

  it.each(['cold', 'parent'] as const)(
    'keeps requester auth through %s GitHub worktree creation',
    async (mode) => {
      const sourceDir = createLocalRepo(tempHome);
      const repoId = `github---fixture---${mode}` as RepoId;
      const repoUrl = pathToFileURL(sourceDir).href;
      const sessionId = `github-${mode}-startup` as SessionId;
      const parentId = 'github-parent-owner' as SessionId;
      runGit(sourceDir, ['branch', 'session/parent-restore']);
      const parentDoc = createSessionDoc({
        id: parentId,
        machineId: 'machine-1' as MachineId,
        userId: 'user-1',
        createdAt: '2026-06-20T00:00:00.000Z',
        cliType: 'builtin',
        agentType: 'codex',
        project: { kind: 'github', repoFullName: 'fixture/repo', branch: 'main' },
        isWorktree: true,
        baseBranch: 'main',
        branchName: 'session/parent-restore',
      });
      const manager = new SessionManager(
        createLogger(),
        'token',
        'machine-1' as MachineId,
        'workspace-1' as WorkspaceId,
        createWorkspaceDocument(new Map([[parentId, parentDoc]])),
        {
          sessionSandboxFactory: async () => createNoopSessionSandbox(),
          cloudPort: createTestCloudPort(),
        }
      );
      const auth: GitCredentialBrokerAuth = {
        workspaceId: 'workspace-1',
        url: 'http://fixture.invalid',
        token: 'fixture',
        contextToken: 'frozen-requester',
        transportEnv: {},
      };
      const internals = manager as unknown as {
        resolveHostGitBrokerAuth(
          source: WorktreeManagerSource,
          config: SessionConfig
        ): Promise<GitCredentialBrokerAuth>;
      };
      const authSpy = vi.spyOn(internals, 'resolveHostGitBrokerAuth').mockResolvedValue(auth);
      const worktrees = getWorktreeManager({ repoId, repoUrl, logger: createLogger() });
      const realCreate = worktrees.createWorktree.bind(worktrees);
      const createSpy = vi
        .spyOn(worktrees, 'createWorktree')
        .mockImplementation(async (...args) => {
          const gitAuth = args[4];
          if (gitAuth?.kind !== 'github-broker' || gitAuth.broker !== auth) {
            throw new Error('requester auth was lost at the creation boundary');
          }
          return realCreate(...args);
        });
      try {
        const session = await createSessionInner(
          manager,
          createSessionConfig({
            sessionId,
            repoId,
            githubRepo: 'fixture/repo',
            githubRepoUrl: repoUrl,
            parentSessionId: mode === 'parent' ? parentId : undefined,
            project: { kind: 'github', repoFullName: 'fixture/repo', branch: 'main' },
            worktreeSetup: { scripts: { bash: 'echo fixture' } },
          })
        );
        const workdir = session.getWorkdir();
        if (!workdir) throw new Error('missing materialized worktree');
        expect(runGit(workdir, ['rev-parse', 'HEAD'])).toBe(
          runGit(sourceDir, ['rev-parse', 'HEAD'])
        );
        expect(workdir).toBe(
          worktrees.getWorktreeHostPath(mode === 'parent' ? parentId : sessionId)
        );
        if (mode === 'parent')
          expect(runGit(workdir, ['branch', '--show-current'])).toBe('session/parent-restore');
      } finally {
        createSpy.mockRestore();
        authSpy.mockRestore();
      }
    }
  );

  it('reuses the parent default chat workdir for chat-only child sessions', async () => {
    const parentSessionId = 'parent-session' as SessionId;
    const childSessionId = 'child-session' as SessionId;
    const docs = new Map<SessionId, FakeSessionDoc>([
      [
        parentSessionId,
        createSessionDoc({
          id: parentSessionId,
          machineId: 'machine-1' as MachineId,
          userId: 'user-1',
          createdAt: '2026-06-20T00:00:00.000Z',
          cliType: 'builtin',
          agentType: 'codex',
        }),
      ],
    ]);
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(docs),
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );

    const session = await createSessionInner(
      manager,
      createSessionConfig({
        sessionId: childSessionId,
        parentSessionId,
      })
    );

    const expectedWorkdir = getDefaultSessionWorkdir(parentSessionId);
    expect(session.getWorkdir()).toBe(expectedWorkdir);
    expect(existsSync(expectedWorkdir)).toBe(true);
  });

  it('persists a canonical parent base before recreating its local worktree', async () => {
    const sourceDir = createLocalRepo(tempHome);
    const parentSessionId = 'parent-base-persist' as SessionId;
    const childSessionId = 'child-base-persist' as SessionId;
    const localProjectId = 'local-project-parent-base' as LocalProjectId;
    const parentDoc = createSessionDoc({
      id: parentSessionId,
      machineId: 'machine-1' as MachineId,
      userId: 'user-1',
      createdAt: '2026-06-20T00:00:00.000Z',
      cliType: 'builtin',
      agentType: 'codex',
      project: {
        kind: 'local',
        localProjectId,
        branch: 'main',
        useWorktree: true,
      },
      baseBranch: 'main',
      isWorktree: true,
    });
    const docs = new Map<SessionId, FakeSessionDoc>([[parentSessionId, parentDoc]]);
    const workspaceDocument = createWorkspaceDocument(docs);
    const persistPendingChanges = vi.mocked(workspaceDocument.persistPendingChanges);
    persistPendingChanges.mockImplementation(async () => {
      expect(parentDoc.setBaseBranch).toHaveBeenCalledWith('refs/heads/main');
      expect(runGit(sourceDir, ['for-each-ref', '--format=%(refname)', 'refs/heads/lody/'])).toBe(
        ''
      );
    });
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      workspaceDocument,
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );

    const sharedWorkdir = await (
      manager as unknown as {
        resolveSharedWorkdir(config: SessionConfig, repoId: undefined): Promise<string | undefined>;
      }
    ).resolveSharedWorkdir(
      createSessionConfig({
        sessionId: childSessionId,
        parentSessionId,
        branch: 'main',
        workdir: sourceDir,
        project: {
          kind: 'local',
          localProjectId,
          branch: 'main',
          useWorktree: true,
        },
      }),
      undefined
    );

    expect(sharedWorkdir).toBeTruthy();
    expect(parentDoc.setBaseBranch).toHaveBeenCalledWith('refs/heads/main');
    expect(persistPendingChanges).toHaveBeenCalledWith('session-local-base-ref');
    expect(runGit(sourceDir, ['for-each-ref', '--format=%(refname)', 'refs/heads/lody/'])).toBe(
      'refs/heads/lody/parent-base-'
    );
  });

  it('bases a legacy worktree on the local branch that shadows a same-named remote', async () => {
    const sourceDir = createLocalRepo(tempHome);
    const parentSessionId = 'parent-shadowed-base' as SessionId;
    const childSessionId = 'child-shadowed-base' as SessionId;
    const localProjectId = 'local-project-shadowed-base' as LocalProjectId;
    // The shape every pre-selector project has: a `master` that exists both
    // locally and on origin. It used to fail the turn as ambiguous.
    const remoteCommit = runGit(sourceDir, ['rev-parse', 'main']);
    runGit(sourceDir, ['remote', 'add', 'origin', path.join(tempHome, 'origin.git')]);
    runGit(sourceDir, ['update-ref', 'refs/remotes/origin/master', remoteCommit]);
    runGit(sourceDir, ['branch', 'master']);

    const parentDoc = createSessionDoc({
      id: parentSessionId,
      machineId: 'machine-1' as MachineId,
      userId: 'user-1',
      createdAt: '2026-06-20T00:00:00.000Z',
      cliType: 'builtin',
      agentType: 'codex',
      project: {
        kind: 'local',
        localProjectId,
        branch: 'master',
        useWorktree: true,
      },
      baseBranch: 'master',
      isWorktree: true,
    });
    const docs = new Map<SessionId, FakeSessionDoc>([[parentSessionId, parentDoc]]);
    const workspaceDocument = createWorkspaceDocument(docs);
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      workspaceDocument,
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );

    const sharedWorkdir = await (
      manager as unknown as {
        resolveSharedWorkdir(config: SessionConfig, repoId: undefined): Promise<string | undefined>;
      }
    ).resolveSharedWorkdir(
      createSessionConfig({
        sessionId: childSessionId,
        parentSessionId,
        branch: 'master',
        workdir: sourceDir,
        project: {
          kind: 'local',
          localProjectId,
          branch: 'master',
          useWorktree: true,
        },
      }),
      undefined
    );

    expect(sharedWorkdir).toBeTruthy();
    expect(parentDoc.setBaseBranch).toHaveBeenCalledWith('refs/heads/master');
  });

  it('recreates a parent worktree from its recorded branch after a legacy base is deleted', async () => {
    const sourceDir = createLocalRepo(tempHome);
    const parentSessionId = 'parent-deleted-base' as SessionId;
    const childSessionId = 'child-deleted-base' as SessionId;
    const localProjectId = 'local-project-deleted-parent-base' as LocalProjectId;
    const remoteCommit = runGit(sourceDir, ['rev-parse', 'main']);
    runGit(sourceDir, ['remote', 'add', 'origin', path.join(tempHome, 'origin.git')]);
    runGit(sourceDir, ['update-ref', 'refs/remotes/origin/remote-base', remoteCommit]);
    runGit(sourceDir, ['branch', 'lody/parent-dele', 'refs/remotes/origin/remote-base']);
    runGit(sourceDir, ['update-ref', '-d', 'refs/remotes/origin/remote-base']);

    const parentDoc = createSessionDoc({
      id: parentSessionId,
      machineId: 'machine-1' as MachineId,
      userId: 'user-1',
      createdAt: '2026-06-20T00:00:00.000Z',
      cliType: 'builtin',
      agentType: 'codex',
      project: {
        kind: 'local',
        localProjectId,
        branch: 'remote-base',
        useWorktree: true,
      },
      baseBranch: 'remote-base',
      branchName: 'lody/parent-dele',
      isWorktree: true,
    });
    const docs = new Map<SessionId, FakeSessionDoc>([[parentSessionId, parentDoc]]);
    const workspaceDocument = createWorkspaceDocument(docs);
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      workspaceDocument,
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );

    const sharedWorkdir = await (
      manager as unknown as {
        resolveSharedWorkdir(config: SessionConfig, repoId: undefined): Promise<string | undefined>;
      }
    ).resolveSharedWorkdir(
      createSessionConfig({
        sessionId: childSessionId,
        parentSessionId,
        branch: 'remote-base',
        workdir: sourceDir,
        project: {
          kind: 'local',
          localProjectId,
          branch: 'remote-base',
          useWorktree: true,
        },
      }),
      undefined
    );

    expect(sharedWorkdir).toBeTruthy();
    expect(runGit(sharedWorkdir!, ['symbolic-ref', '--short', 'HEAD'])).toBe('lody/parent-dele');
    expect(parentDoc.setBaseBranch).not.toHaveBeenCalled();
    expect(workspaceDocument.persistPendingChanges).not.toHaveBeenCalled();
  });
});

describe('SessionManager worktree setup', () => {
  let tempHome: string;

  beforeEach(() => {
    tempHome = mkdtempSync(path.join(os.tmpdir(), 'lody-session-manager-'));
    vi.stubEnv('HOME', tempHome);
    useTestDataDirectory(tempHome);
    vi.stubEnv('LODY_LOCKS_DIR', path.join(tempHome, 'locks'));
    vi.mocked(runWorktreeSetup).mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(tempHome, { recursive: true, force: true });
  });

  it('reports the setup step only once a script starts, and names the sandbox after it', async () => {
    const sourceDir = createLocalRepo(tempHome);
    const temporary = Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' });
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(new Map<SessionId, FakeSessionDoc>()),
      {
        sessionSandboxFactory: async () => {
          throw temporary;
        },
        cloudPort: createTestCloudPort(),
      }
    );
    const start = (sessionId: string) => {
      const stages: string[] = [];
      const config = createSessionConfig({
        sessionId: sessionId as SessionId,
        branch: 'main',
        workdir: sourceDir,
        project: {
          kind: 'local',
          localProjectId: 'local-project-1' as LocalProjectId,
          branch: 'main',
          useWorktree: true,
        },
      });
      config.onStartStage = (stage) => stages.push(stage);
      return { stages, run: () => createSessionInner(manager, config) };
    };

    // No script ran, so a failure after the worktree is not blamed on setup.
    const withoutScript = start('setup-stage-none');
    await expect(withoutScript.run()).rejects.toBe(temporary);
    expect(withoutScript.stages).toEqual(['workdir', 'worktree', 'sandbox']);

    const scriptFailure = new Error('setup script failed');
    vi.mocked(runWorktreeSetup).mockImplementationOnce(async (options) => {
      // The fixture doc has no history port; only the reported step matters here.
      await Promise.resolve(
        options.events?.onStart?.({
          phase: 'setup',
          shell: 'bash',
          displayCommand: 'pnpm install',
          command: 'bash',
          args: [],
          workdir: options.workdir,
        })
      ).catch(() => undefined);
      throw scriptFailure;
    });
    const withScript = start('setup-stage-script');
    await expect(withScript.run()).rejects.toBe(scriptFailure);
    expect(withScript.stages).toEqual(['workdir', 'worktree', 'worktree-setup']);
  });

  it('cuts a local worktree from the fetched remote once and restores it without fetching', async () => {
    const sourceDir = createLocalRepo(tempHome);
    const remoteDir = path.join(tempHome, 'remote.git');
    const teammateDir = path.join(tempHome, 'teammate');
    runGit(tempHome, ['init', '--bare', '-b', 'main', remoteDir]);
    runGit(sourceDir, ['remote', 'add', 'origin', remoteDir]);
    runGit(sourceDir, ['push', '-u', 'origin', 'main']);
    runGit(tempHome, ['clone', remoteDir, teammateDir]);
    const commit = ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit'];
    runGit(teammateDir, [...commit, '--allow-empty', '-m', 'teammate']);
    runGit(teammateDir, ['push', 'origin', 'main']);
    const pushed = runGit(teammateDir, ['rev-parse', 'HEAD']);
    const sessionId = 'setup-resume-session' as SessionId;
    const localProjectId = 'local-project-1' as LocalProjectId;
    const docs = new Map<SessionId, FakeSessionDoc>();
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(docs),
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );

    const config = createSessionConfig({
      sessionId,
      branch: 'main',
      workdir: sourceDir,
      project: {
        kind: 'local',
        localProjectId,
        branch: 'main',
        useWorktree: true,
      },
    });

    const warnings: Array<{ message: string; source?: string; branch?: string }> = [];
    manager.on('onAgentWarning', (_sessionId, warning) => warnings.push(warning));

    const createdSession = await createSessionInner(manager, config);
    expect(runWorktreeSetup).toHaveBeenCalledTimes(1);
    const workdir = createdSession.getWorkdir();
    expect(runGit(workdir, ['rev-parse', 'HEAD'])).toBe(pushed);
    expect(docs.get(sessionId)!.setBaseBranch).toHaveBeenLastCalledWith('refs/remotes/origin/main');
    expect(warnings).toEqual([
      {
        message: 'Local main is 1 commit behind origin/main. The worktree starts from origin/main.',
        source: 'localWorktreeBaseFromRemote',
        branch: 'refs/remotes/origin/main',
      },
    ]);
    docs.get(sessionId)!.setBaseBranch.mockClear();
    runGit(teammateDir, [...commit, '--allow-empty', '-m', 'teammate again']);
    runGit(teammateDir, ['push', 'origin', 'main']);
    runGit(workdir, ['switch', '-c', 'user/switched-worktree']);
    writeFileSync(path.join(workdir, 'dirty.txt'), 'keep me\n', 'utf8');

    const resumedSession = await createSessionInner(manager, {
      ...config,
      resume: true,
    });

    expect(runWorktreeSetup).toHaveBeenCalledTimes(1);
    expect(resumedSession.getWorkdir()).toBe(workdir);
    expect(runGit(sourceDir, ['rev-parse', 'refs/remotes/origin/main'])).toBe(pushed);
    expect(docs.get(sessionId)!.setBaseBranch).not.toHaveBeenCalled();
    expect(warnings).toHaveLength(1);
    expect(runGit(workdir, ['symbolic-ref', '--short', 'HEAD'])).toBe('user/switched-worktree');
    expect(runGit(workdir, ['status', '--porcelain'])).toContain('?? dirty.txt');
  });

  it('resumes in the last workdir with a warning when its repository can no longer be prepared', async () => {
    const sourceDir = createLocalRepo(tempHome);
    const sessionId = 'resume-degraded-session' as SessionId;
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(new Map<SessionId, FakeSessionDoc>()),
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );
    const config = createSessionConfig({
      sessionId,
      branch: 'main',
      workdir: sourceDir,
      project: {
        kind: 'local',
        localProjectId: 'local-project-1' as LocalProjectId,
        branch: 'main',
        useWorktree: true,
      },
    });
    const workdir = (await createSessionInner(manager, config)).getWorkdir();
    writeFileSync(path.join(workdir, 'work.txt'), 'keep me\n', 'utf8');
    // The user moved the project away: its Git storage is gone, the worktree files remain.
    renameSync(sourceDir, `${sourceDir}-moved`);
    const warnings: Array<{ message: string; source?: string }> = [];
    manager.on('onAgentWarning', (_sessionId, warning) => warnings.push(warning));

    const resumed = await createSessionInner(manager, { ...config, resume: true });

    expect(resumed.getWorkdir()).toBe(workdir);
    expect(readFileSync(path.join(workdir, 'work.txt'), 'utf8')).toBe('keep me\n');
    expect(warnings).toEqual([
      expect.objectContaining({ source: SESSION_WORKSPACE_RESUME_WARNING_SOURCE }),
    ]);
    expect(warnings[0]!.message).not.toBe('');

    // A fresh start of the same broken project still fails instead of degrading.
    await expect(
      createSessionInner(manager, { ...config, sessionId: 'fresh-broken' as SessionId })
    ).rejects.toThrow();
  });

  it('fails a resume whose reclaimed worktree cannot be recreated instead of running elsewhere', async () => {
    const sourceDir = createLocalRepo(tempHome);
    const sessionId = 'resume-reclaimed-session' as SessionId;
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(new Map<SessionId, FakeSessionDoc>()),
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );
    const config = createSessionConfig({
      sessionId,
      branch: 'main',
      workdir: sourceDir,
      project: {
        kind: 'local',
        localProjectId: 'local-project-1' as LocalProjectId,
        branch: 'main',
        useWorktree: true,
      },
    });
    await createSessionInner(manager, config);
    const worktrees = getWorktreeManager({
      repoId: deriveRepoIdFromLocalProjectPath(sourceDir),
      source: { kind: 'local-shared', originalRootPath: sourceDir },
      logger: createLogger(),
    });
    const worktreePath = worktrees.getWorktreeHostPath(sessionId);
    appendFileSync(path.join(sourceDir, '.git', 'info', 'exclude'), '.env\n');
    writeFileSync(path.join(worktreePath, '.env'), 'TOKEN=local\n');
    const reclaimed = await worktrees.reclaimDormantWorktree(sessionId, {
      nowMs: 1,
      shouldAbort: async () => false,
      isInUse: () => false,
      recordBranch: async () => {},
    });
    expect(reclaimed.kind).toBe('reclaimed');
    renameSync(sourceDir, `${sourceDir}-moved`);
    const warnings: Array<{ message: string; source?: string }> = [];
    manager.on('onAgentWarning', (_sessionId, warning) => warnings.push(warning));

    await expect(createSessionInner(manager, { ...config, resume: true })).rejects.toThrow(
      /reclaimed workspace/
    );

    // The checkout comes back but its kept files cannot: the turn still fails.
    renameSync(`${sourceDir}-moved`, sourceDir);
    const savedEnv = path.join(getReclaimedFilesDir(worktreePath), 'files', '.env');
    renameSync(savedEnv, `${savedEnv}-hidden`);
    await expect(createSessionInner(manager, { ...config, resume: true })).rejects.toThrow(
      /reclaimed workspace/
    );
    expect(existsSync(worktreePath)).toBe(true);

    // A child Tab may not adopt that half-restored directory either.
    // (Its root is not loaded, as for any reclaimed conversation.)
    const parentDoc = createSessionDoc({
      id: sessionId,
      machineId: 'machine-1' as MachineId,
      userId: 'user-1',
      createdAt: '2026-06-20T00:00:00.000Z',
      cliType: 'builtin',
      agentType: 'codex',
      project: config.project,
      baseBranch: 'refs/heads/main',
      isWorktree: true,
    });
    const childManager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(new Map([[sessionId, parentDoc]])),
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );
    const childConfig = createSessionConfig({
      ...config,
      sessionId: 'resume-reclaimed-child' as SessionId,
      parentSessionId: sessionId,
    });
    await expect(createSessionInner(childManager, childConfig)).rejects.toThrow(/ENOENT/);

    // Once the file is available the turn restores it, and setup cannot replace it.
    renameSync(`${savedEnv}-hidden`, savedEnv);
    vi.mocked(runWorktreeSetup).mockImplementationOnce(async ({ workdir }) => {
      writeFileSync(path.join(workdir, '.env'), 'TOKEN=example\n');
    });
    await markWorktreeArtifactsCleaned(worktreePath);
    await createSessionInner(manager, { ...config, resume: true });
    expect(readFileSync(path.join(worktreePath, '.env'), 'utf8')).toBe('TOKEN=local\n');
    expect(worktrees.hasPendingReclaim(sessionId)).toBe(false);
    expect(warnings).toEqual([]);
  });

  it('keeps local files when setup runs again, fails, or races with an edit', async () => {
    const sourceDir = createLocalRepo(tempHome);
    appendFileSync(path.join(sourceDir, '.git', 'info', 'exclude'), '.env\n');
    const sessionId = 'setup-rerun-session' as SessionId;
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(new Map<SessionId, FakeSessionDoc>()),
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );
    const config = createSessionConfig({
      sessionId,
      branch: 'main',
      workdir: sourceDir,
      project: {
        kind: 'local',
        localProjectId: 'local-project-1' as LocalProjectId,
        branch: 'main',
        useWorktree: true,
      },
    });
    await createSessionInner(manager, config);
    const worktreePath = getWorktreeManager({
      repoId: deriveRepoIdFromLocalProjectPath(sourceDir),
      source: { kind: 'local-shared', originalRootPath: sourceDir },
      logger: createLogger(),
    }).getWorktreeHostPath(sessionId);
    const env = path.join(worktreePath, '.env');
    const writesTemplate = async () => writeFileSync(env, 'TOKEN=example\n');
    writeFileSync(env, 'TOKEN=local\n');
    await markWorktreeArtifactsCleaned(worktreePath);

    // The script copies its template, then a later step fails; the next turn runs it again.
    vi.mocked(runWorktreeSetup).mockImplementationOnce(async () => {
      await writesTemplate();
      throw new Error('install failed');
    });
    await createSessionInner(manager, { ...config, resume: true }).catch(() => undefined);
    expect(readFileSync(env, 'utf8')).toBe('TOKEN=local\n');
    expect(hasWorktreeArtifactsCleaned(worktreePath)).toBe(true);

    // The root and a child Tab ask for it together: it runs once.
    const rerun = (run: () => Promise<void>) =>
      (
        manager as unknown as {
          rerunWorktreeSetup(id: SessionId, dir: string, run: () => Promise<void>): Promise<void>;
        }
      ).rerunWorktreeSetup(sessionId, worktreePath, run);
    let runs = 0;
    const countedTemplate = async () => {
      runs += 1;
      await writesTemplate();
    };
    await Promise.all([rerun(countedTemplate), rerun(countedTemplate)]);
    expect(runs).toBe(1);
    expect(readFileSync(env, 'utf8')).toBe('TOKEN=local\n');

    // An edit made while setup runs is replaced but stays recoverable.
    const reclaimedDir = path.dirname(getReclaimedFilesDir(worktreePath));
    rmSync(reclaimedDir, { recursive: true, force: true });
    await markWorktreeArtifactsCleaned(worktreePath);
    await rerun(async () => writeFileSync(env, 'TOKEN=edited\n'));
    expect(readFileSync(env, 'utf8')).toBe('TOKEN=local\n');
    const [setAside] = readdirSync(reclaimedDir);
    expect(readFileSync(path.join(reclaimedDir, setAside ?? '', 'files', '.env'), 'utf8')).toBe(
      'TOKEN=edited\n'
    );
  });

  it('never degrades a worktree resume into the original project directory', async () => {
    const sourceDir = createLocalRepo(tempHome);
    const sessionId = 'resume-worktree-gone' as SessionId;
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(new Map<SessionId, FakeSessionDoc>()),
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );
    const warnings: Array<{ message: string; source?: string }> = [];
    manager.on('onAgentWarning', (_sessionId, warning) => warnings.push(warning));

    // Archived: the worktree and its session branch are gone, the user's checkout remains.
    const resumed = await createSessionInner(
      manager,
      createSessionConfig({
        sessionId,
        branch: 'main',
        restoreBranchName: 'session/archived-and-gone',
        workdir: sourceDir,
        resume: true,
        project: {
          kind: 'local',
          localProjectId: 'local-project-1' as LocalProjectId,
          branch: 'main',
          useWorktree: true,
        },
      })
    );

    expect(warnings).toEqual([
      expect.objectContaining({ source: SESSION_WORKSPACE_RESUME_WARNING_SOURCE }),
    ]);
    expect(resumed.getWorkdir()).toBe(getDefaultSessionWorkdir(sessionId));
  });

  it('resumes a direct folder conversation with a warning after the folder moved', async () => {
    const sourceDir = createLocalRepo(tempHome);
    const sessionId = 'resume-direct-moved' as SessionId;
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(new Map<SessionId, FakeSessionDoc>()),
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );
    const config = createSessionConfig({
      sessionId,
      workdir: sourceDir,
      project: { kind: 'local', localProjectId: 'local-project-1' as LocalProjectId },
    });
    expect((await createSessionInner(manager, config)).getWorkdir()).toBe(sourceDir);
    renameSync(sourceDir, `${sourceDir}-moved`);
    const warnings: Array<{ message: string; source?: string }> = [];
    manager.on('onAgentWarning', (_sessionId, warning) => warnings.push(warning));

    const resumed = await createSessionInner(manager, { ...config, resume: true });

    expect(warnings).toEqual([
      expect.objectContaining({ source: SESSION_WORKSPACE_RESUME_WARNING_SOURCE }),
    ]);
    expect(resumed.getWorkdir()).toBe(getDefaultSessionWorkdir(sessionId));
  });

  it('resumes with a warning when its local project is no longer registered', async () => {
    const sessionId = 'resume-unregistered' as SessionId;
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(new Map<SessionId, FakeSessionDoc>()),
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );
    const warnings: Array<{ message: string; source?: string }> = [];
    manager.on('onAgentWarning', (_sessionId, warning) => warnings.push(warning));

    // The execution service found no registration, so no project directory is given.
    const resumed = await createSessionInner(
      manager,
      createSessionConfig({
        sessionId,
        resume: true,
        project: { kind: 'local', localProjectId: 'removed-project' as LocalProjectId },
      })
    );

    expect(warnings).toEqual([
      {
        source: SESSION_WORKSPACE_RESUME_WARNING_SOURCE,
        message: 'Local project not found in workspace: removed-project',
      },
    ]);
    expect(resumed.getWorkdir()).toBe(getDefaultSessionWorkdir(sessionId));
  });

  it.each([
    ['its own Project group directory', false],
    ['the default directory when that directory escapes storage', true],
  ])('resumes a Project group whose local member is gone in %s', async (_label, escaped) => {
    const sessionId = 'resume-group-member-gone' as SessionId;
    const projectRun = {
      id: '12345678-1234-4234-8234-123456789012' as never,
      name: 'Group',
      root: 'project-group-12345678-1234-4234-8234-123456789012',
      members: {
        ['docs' as keyof NonNullable<SessionConfig['projectRun']>['members']]: {
          o: 0,
          src: {
            kind: 'local' as const,
            machineId: 'machine-1' as MachineId,
            localProjectId: 'docs' as LocalProjectId,
          },
          placement: { kind: 'root' as const, dir: 'docs' },
          path: 'docs',
          base: 'HEAD',
          branch: 'session/resume-g',
        },
        ['web' as keyof NonNullable<SessionConfig['projectRun']>['members']]: {
          o: 1,
          src: {
            kind: 'local' as const,
            machineId: 'machine-1' as MachineId,
            localProjectId: 'web' as LocalProjectId,
          },
          placement: { kind: 'root' as const, dir: 'web' },
          path: 'web',
          base: 'HEAD',
          branch: 'session/resume-g',
        },
      },
    } satisfies NonNullable<SessionConfig['projectRun']>;
    const groupWorkdir = path.join(
      getLodyDataDir(),
      'repos',
      projectRun.root,
      'worktrees',
      sessionId
    );
    if (escaped) {
      const outside = path.join(tempHome, 'outside');
      mkdirSync(outside, { recursive: true });
      mkdirSync(path.dirname(groupWorkdir), { recursive: true });
      symlinkSync(outside, groupWorkdir);
    } else mkdirSync(groupWorkdir, { recursive: true });
    const workspaceDocument = createWorkspaceDocument(new Map());
    vi.spyOn(workspaceDocument, 'getOrCreateSessionDoc').mockResolvedValue({
      getMetaState: async () => ({ projectRun }),
      setProjectRun: async () => {},
    } as never);
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      workspaceDocument,
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );
    // The member's local project was removed from this machine.
    vi.spyOn(manager, 'resolveLocalProjectRootPath').mockResolvedValue(null);
    const warnings: Array<{ message: string; source?: string }> = [];
    manager.on('onAgentWarning', (_sessionId, warning) => warnings.push(warning));
    const prepareCredentials = (config: SessionConfig) =>
      (
        manager as unknown as {
          prepareGitHubRepoSessionConfig(
            config: SessionConfig
          ): Promise<import('./session-credentials').SessionCredentials>;
        }
      ).prepareGitHubRepoSessionConfig(config);
    // Credential preparation resolves the same members; only a fresh start fails on them.
    await expect(
      prepareCredentials(createSessionConfig({ sessionId, projectRun }))
    ).rejects.toThrow('Project group member is unavailable');
    const config = createSessionConfig({ sessionId, projectRun, resume: true });
    const credentials = await prepareCredentials(config);

    const resumed = await createSessionInner(manager, config);
    await credentials.release();

    expect(warnings).toEqual([
      expect.objectContaining({ source: SESSION_WORKSPACE_RESUME_WARNING_SOURCE }),
    ]);
    expect(resumed.getWorkdir()).toBe(
      escaped ? getDefaultSessionWorkdir(sessionId) : realpathSync(groupWorkdir)
    );
  });

  it('still refuses a resume whose execution inputs are not authorized', async () => {
    const sourceDir = createLocalRepo(tempHome);
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(new Map<SessionId, FakeSessionDoc>()),
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );
    const denied = new Error('project access denied');
    const warnings: unknown[] = [];
    manager.on('onAgentWarning', (_sessionId, warning) => warnings.push(warning));
    const config = createSessionConfig({
      sessionId: 'resume-denied-session' as SessionId,
      parentSessionId: 'resume-denied-parent' as SessionId,
      workdir: sourceDir,
      resume: true,
      project: {
        kind: 'local',
        localProjectId: 'local-project-1' as LocalProjectId,
        branch: 'main',
        useWorktree: true,
      },
    });
    config.authorizeExecutionInputs = async () => {
      throw denied;
    };

    await expect(createSessionInner(manager, config)).rejects.toBe(denied);
    expect(warnings).toEqual([]);
  });
});

describe('SessionManager.requestSessionTerminate', () => {
  let tempHome: string;

  beforeEach(() => {
    tempHome = mkdtempSync(path.join(os.tmpdir(), 'lody-session-manager-'));
    vi.stubEnv('HOME', tempHome);
    useTestDataDirectory(tempHome);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(tempHome, { recursive: true, force: true });
  });

  const buildManager = () =>
    new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(new Map()),
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );

  it('terminates a resident session', async () => {
    const manager = buildManager();
    const sessionId = 'resident-session' as SessionId;
    const session = await createSessionInner(manager, createSessionConfig({ sessionId }));
    const terminate = vi.spyOn(session, 'terminate').mockResolvedValue(undefined);

    await expect(manager.requestSessionTerminate(sessionId)).resolves.toBe('terminated');
    expect(terminate).toHaveBeenCalledWith(true);
  });

  it('reports not-found for a session that is neither resident nor pending', async () => {
    const manager = buildManager();
    await expect(manager.requestSessionTerminate('ghost-session' as SessionId)).resolves.toBe(
      'not-found'
    );
  });

  it('waits for a still-starting session to terminate', async () => {
    const manager = buildManager();
    const sessionId = 'pending-session' as SessionId;
    let resolvePending: ((session: ISession) => void) | undefined;
    const pending = new Promise<ISession>((resolve) => {
      resolvePending = resolve;
    });
    const terminate = vi.fn(async () => undefined);
    (
      manager as unknown as {
        pendingSessionCreates: Map<SessionId, Promise<ISession>>;
      }
    ).pendingSessionCreates.set(sessionId, pending);

    const result = manager.requestSessionTerminate(sessionId);
    let settled = false;
    void result.finally(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    resolvePending?.({ terminate } as unknown as ISession);
    await expect(result).resolves.toBe('terminated');
    expect(terminate).toHaveBeenCalledWith(true);
  });

  it('rejects when a still-starting session cannot be terminated', async () => {
    const manager = buildManager();
    const sessionId = 'pending-session' as SessionId;
    const terminate = vi.fn(async () => {
      throw new Error('terminate failed');
    });
    (
      manager as unknown as {
        pendingSessionCreates: Map<SessionId, Promise<ISession>>;
      }
    ).pendingSessionCreates.set(sessionId, Promise.resolve({ terminate } as unknown as ISession));

    await expect(manager.requestSessionTerminate(sessionId)).rejects.toThrow('terminate failed');
  });
});

describe('SessionManager durable create ownership', () => {
  it('registers the pending session before startup work begins', async () => {
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(new Map()),
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );
    const sessionId = 'ownership-session' as SessionId;
    const created = deferred<ISession>();
    (
      manager as unknown as {
        createSessionInnerWithAgent: () => Promise<ISession>;
      }
    ).createSessionInnerWithAgent = async () => await created.promise;

    const result = manager.createSession(createSessionConfig({ sessionId }));

    expect(manager.getPendingSession(sessionId)).not.toBeNull();

    const session = { sessionId } as ISession;
    created.resolve(session);
    await expect(result).resolves.toBe(session);
    expect(manager.getPendingSession(sessionId)).toBeNull();
  });

  const buildOwnershipManager = () =>
    new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(new Map()),
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );

  it('hands a retry a fresh create after a wedged one is abandoned', async () => {
    const manager = buildOwnershipManager();
    const sessionId = 'wedged-create-session' as SessionId;
    const attempts: Array<ReturnType<typeof deferred<ISession>>> = [];
    // A create wedged inside a managed-runtime install or ACP startup: the
    // first attempt's promise is never resolved by this test.
    const createInnerWithAgent = vi.fn(async () => {
      const pending = deferred<ISession>();
      attempts.push(pending);
      return await pending.promise;
    });
    (
      manager as unknown as {
        createSessionInnerWithAgent: typeof createInnerWithAgent;
      }
    ).createSessionInnerWithAgent = createInnerWithAgent;
    const config = createSessionConfig({ sessionId });

    void manager.createSession(config).catch(() => undefined);
    await Promise.resolve();
    const wedged = manager.getPendingSession(sessionId);
    expect(wedged).not.toBeNull();

    // Deduplication hands a naive retry the very same wedged promise, so it
    // would stall exactly like the first attempt.
    void manager.createSession(config).catch(() => undefined);
    await Promise.resolve();
    expect(manager.getPendingSession(sessionId)).toBe(wedged);

    expect(manager.abandonPendingSessionCreate(sessionId, 'initialization-stalled')).toBe(true);
    expect(manager.getPendingSession(sessionId)).toBeNull();

    // The retry now reaches a genuinely new create and completes, which is the
    // self-healing the stall watchdog promises.
    const retry = manager.createSession(config);
    await Promise.resolve();
    expect(manager.getPendingSession(sessionId)).not.toBe(wedged);
    const retrySession = {
      sessionId,
      terminate: vi.fn(async () => undefined),
    } as unknown as ISession;
    attempts[1]?.resolve(retrySession);
    await expect(retry).resolves.toBe(retrySession);
  });

  it('terminates a session that materializes from an abandoned create', async () => {
    const manager = buildOwnershipManager();
    const sessionId = 'late-create-session' as SessionId;
    const created = deferred<ISession>();
    const createInnerWithAgent = vi.fn(async () => await created.promise);
    (
      manager as unknown as {
        createSessionInnerWithAgent: typeof createInnerWithAgent;
      }
    ).createSessionInnerWithAgent = createInnerWithAgent;

    void manager.createSession(createSessionConfig({ sessionId })).catch(() => undefined);
    await Promise.resolve();
    expect(manager.abandonPendingSessionCreate(sessionId, 'initialization-stalled')).toBe(true);

    // The abandoned create wins the race after nobody is waiting for it. Its
    // Session was never handed to a caller, so it must not survive as an orphan.
    const terminate = vi.fn(async () => undefined);
    created.resolve({ sessionId, terminate } as unknown as ISession);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(terminate).toHaveBeenCalledWith(true);
  });

  it('reaps a late orphan without unregistering or finalizing the retry that replaced it', async () => {
    const manager = buildOwnershipManager();
    const sessionId = 'orphan-after-replacement-session' as SessionId;
    const config = createSessionConfig({ sessionId });
    const managerTerminated: SessionId[] = [];
    manager.on('terminated', (event: { sessionId: SessionId }) => {
      managerTerminated.push(event.sessionId);
    });

    const orphanCreate = deferred<ISession>();
    const replacementCreate = deferred<ISession>();
    let attempt = 0;
    (
      manager as unknown as {
        createSessionInnerWithAgent: () => Promise<ISession>;
      }
    ).createSessionInnerWithAgent = async () =>
      await (++attempt === 1 ? orphanCreate.promise : replacementCreate.promise);

    // Attempt 1 registers its Session (manager listeners attached) and then
    // wedges in managed-runtime resolution or ACP startup — both of which run
    // AFTER `createSessionInner` has published it.
    void manager.createSession(config).catch(() => undefined);
    await Promise.resolve();
    const orphan = (await createSessionInner(manager, config)) as Session;
    expect(manager.abandonPendingSessionCreate(sessionId, 'initialization-stalled')).toBe(true);

    // The retry publishes a healthy replacement under the same id and completes.
    const retry = manager.createSession(config);
    await Promise.resolve();
    const replacement = await createSessionInner(manager, config);
    replacementCreate.resolve(replacement);
    await expect(retry).resolves.toBe(replacement);
    expect(manager.getSession(sessionId)).toBe(replacement);

    // Only now does the orphan's wedged startup return.
    const orphanTerminated = new Promise<void>((resolve) => {
      orphan.once('terminated', () => resolve());
    });
    orphanCreate.resolve(orphan);
    await orphanTerminated;
    await Promise.resolve();

    // The orphan is gone, but its death is invisible to the manager: the
    // replacement stays registered, and MessageHandler never hears a
    // `terminated` for this id that would finalize the replacement's live turn.
    expect(manager.getSession(sessionId)).toBe(replacement);
    expect(managerTerminated).toEqual([]);
  });

  it('does not let an abandoned create overwrite or remove a replacement session during createSessionInner', async () => {
    const firstSandboxEntered = deferred<void>();
    const firstSandboxRelease = deferred<void>();
    const firstSandboxTerminate = vi.fn(async () => undefined);
    let sandboxCalls = 0;
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(new Map()),
      {
        sessionSandboxFactory: async () => {
          sandboxCalls += 1;
          const base = createNoopSessionSandbox();
          if (sandboxCalls === 1) {
            firstSandboxEntered.resolve();
            await firstSandboxRelease.promise;
            return {
              ...base,
              terminate: firstSandboxTerminate,
            };
          }
          return base;
        },
        cloudPort: createTestCloudPort(),
      }
    );
    const sessionId = 'abandoned-during-inner-session' as SessionId;
    const config = createSessionConfig({ sessionId });
    const managerTerminated: SessionId[] = [];
    manager.on('terminated', (event: { sessionId: SessionId }) => {
      managerTerminated.push(event.sessionId);
    });

    const abandonedCreate = manager.createSession(config);
    await firstSandboxEntered.promise;
    expect(manager.abandonPendingSessionCreate(sessionId, 'session-stop')).toBe(true);

    // A replacement create finishes and registers before the abandoned create
    // unwinds out of `createSessionInner`.
    const replacement = await createSessionInner(manager, config);
    expect(manager.getSession(sessionId)).toBe(replacement);

    firstSandboxRelease.resolve();
    await expect(abandonedCreate).rejects.toThrow('session-stop');

    expect(firstSandboxTerminate).toHaveBeenCalledWith(true);
    expect(manager.getSession(sessionId)).toBe(replacement);
    expect(managerTerminated).toEqual([]);
  });

  it('does not forward an old runtime exit as the replacement runtime death', async () => {
    const manager = buildOwnershipManager();
    const sessionId = 'runtime-generation-events' as SessionId;
    const config = createSessionConfig({ sessionId });
    const exits: string[] = [];
    manager.on('exit', () => exits.push('exit'));
    manager.on('terminated', () => exits.push('terminated'));
    const previous = (await createSessionInner(manager, config)) as Session;
    const replacement = await createSessionInner(manager, config);
    previous.emit('exit', { sessionId, exitCode: 0 });
    await previous.terminate(true);
    expect(manager.getSession(sessionId)).toBe(replacement);
    expect(exits).toEqual([]);
    await replacement.terminate(true);
    expect(manager.getSession(sessionId)).toBeNull();
    expect(exits).toEqual(['terminated']);
  });

  it('keeps a failed Session registered until independent cleanup succeeds', async () => {
    const manager = buildOwnershipManager();
    const sessionId = 'retained-cleanup' as SessionId;
    const session = await createSessionInner(manager, createSessionConfig({ sessionId }));
    const original = session.terminate.bind(session);
    const failure = new Error('synthetic retained-resource failure');
    session.terminate = async () => {
      throw failure;
    };
    await expect(manager.cleanUp({ keepWorkspaceDocumentOpen: true })).rejects.toBeInstanceOf(
      AggregateError
    );
    expect(manager.getSession(sessionId)).toBe(session);
    session.terminate = original;
    await manager.cleanUp({ keepWorkspaceDocumentOpen: true });
    expect(manager.getSession(sessionId)).toBeNull();
  });

  it('reports no entry to abandon when the create already settled', async () => {
    const manager = buildOwnershipManager();
    const sessionId = 'settled-create-session' as SessionId;
    expect(manager.abandonPendingSessionCreate(sessionId, 'initialization-stalled')).toBe(false);
  });

  it('stops waiting on a wedged create instead of hanging teardown', async () => {
    vi.useFakeTimers();
    try {
      const manager = buildOwnershipManager();
      const sessionId = 'wedged-terminate-session' as SessionId;
      (
        manager as unknown as {
          pendingSessionCreates: Map<SessionId, Promise<ISession>>;
        }
      ).pendingSessionCreates.set(sessionId, new Promise<ISession>(() => {}));

      const result = manager.requestSessionTerminate(sessionId);
      let settled = false;
      void result.then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);

      // Teardown gives the create its deadline and then detaches, rather than
      // waiting on a promise that will never settle.
      await vi.advanceTimersByTimeAsync(300_000);
      await expect(result).resolves.toBe('terminated');
      expect(manager.getPendingSession(sessionId)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('SessionManager failed agent creation', () => {
  let tempHome: string;

  beforeEach(() => {
    tempHome = mkdtempSync(path.join(os.tmpdir(), 'lody-session-manager-'));
    vi.stubEnv('HOME', tempHome);
    useTestDataDirectory(tempHome);
    vi.stubEnv('LODY_LOCKS_DIR', path.join(tempHome, 'locks'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(tempHome, { recursive: true, force: true });
  });

  it('delivers startup usage in order only after a successful session creation', async () => {
    const sourceDir = createLocalRepo(tempHome);
    const sessionId = 'startup-usage' as SessionId;
    const doc = { ...createSessionDoc(), setACPSessionId: vi.fn(async () => undefined) };
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(new Map([[sessionId, doc]])),
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );
    const events: Array<{ acpSessionId: ACPSessionId; usage: { sessionId: string } }> = [];
    manager.on('onUsageUpdate', (event) => events.push(event));
    const row = (n: number) => ({
      sessionId: 'native',
      usage: { inputTokens: n, outputTokens: 0, cacheReadInputTokens: 0 },
    });
    const start = vi.spyOn(Session.prototype, 'createAgent');
    start.mockImplementationOnce(async (callbacks) => {
      callbacks.onUsageUpdate(row(1));
      throw new Error('startup failed');
    });
    start.mockImplementationOnce(async (callbacks) => {
      callbacks.onUsageUpdate(row(2), 'native:scope:one');
      callbacks.onUsageUpdate(row(3));
      expect(events).toEqual([]);
      return 'native';
    });
    const config = createSessionConfig({
      sessionId,
      agentCliType: 'custom',
      agentType: 'synthetic',
      customAcp: { command: 'never-started', args: [] },
      workdir: sourceDir,
    });
    await expect(manager.createSession(config)).rejects.toThrow('startup failed');
    expect(events).toEqual([]);
    await manager.createSession(config);
    expect(events).toEqual([
      { sessionId, acpSessionId: 'native', usage: row(2), accountingId: 'native:scope:one' },
      { sessionId, acpSessionId: 'native', usage: row(3), accountingId: undefined },
    ]);
    await manager.terminateSession(sessionId, true);
  });

  it('rejects a replacement native conversation before changing the durable resume pointer', async () => {
    const sourceDir = createLocalRepo(tempHome);
    const sessionId = 'strict-native-resume' as SessionId;
    let persisted = 'native-original';
    const doc = {
      ...createSessionDoc(),
      setACPSessionId: async (id: ACPSessionId) => {
        persisted = id;
      },
    };
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(new Map([[sessionId, doc]])),
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );
    vi.spyOn(Session.prototype, 'createAgent').mockResolvedValue('native-replacement');
    await expect(
      manager.createSession(
        createSessionConfig({
          sessionId,
          agentCliType: 'custom',
          agentType: 'synthetic',
          customAcp: { command: 'never-started', args: [] },
          workdir: sourceDir,
        }),
        { resumeSessionId: 'native-original' as ACPSessionId, requireExactResume: true }
      )
    ).rejects.toThrow('AUTOMATION_NATIVE_RESUME_UNCONFIRMED');
    expect(persisted).toBe('native-original');
    expect(manager.getSession(sessionId)).toBeNull();
    expect(manager.getPendingSession(sessionId)).toBeNull();
  });

  it('publishes no lifecycle events for an instance whose agent never started', async () => {
    const sourceDir = createLocalRepo(tempHome);
    const sessionId = 'agent-start-failed' as SessionId;
    const docs = new Map<SessionId, FakeSessionDoc>();
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(docs),
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );
    const terminated = vi.fn();
    const exit = vi.fn();
    manager.on('terminated', terminated);
    manager.on('exit', exit);
    const config = createSessionConfig({
      sessionId,
      agentCliType: 'custom',
      agentType: 'custom-agent',
      customAcp: { command: 'agent', args: [] },
      workdir: sourceDir,
    });
    const createAgent = vi
      .spyOn(Session.prototype, 'createAgent')
      .mockRejectedValueOnce(
        new Error('[ACP_RESUME_UNSUPPORTED] agent_did_not_advertise_resume_or_loadSession')
      );

    // The resume attempt fails after the instance was registered. A consumer
    // that treats `terminated` as "the session running this turn died" would
    // finalize the live turn here and lose the replacement agent's output.
    await expect(
      manager.createSession(config, { resumeSessionId: 'acp-old' as ACPSessionId })
    ).rejects.toThrow('ACP_RESUME_UNSUPPORTED');
    expect(createAgent).toHaveBeenCalledTimes(1);
    expect(manager.getSession(sessionId)).toBeNull();
    expect(terminated).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();

    // The replacement under the same id is a normal live session: it is the
    // one in the map and its termination still reaches consumers.
    createAgent.mockResolvedValueOnce('acp-replacement');
    const sessionDoc = docs.get(sessionId) as FakeSessionDoc & {
      setACPSessionId?: (id: ACPSessionId) => Promise<void>;
    };
    sessionDoc.setACPSessionId = vi.fn(async () => undefined);
    const replacement = await manager.createSession(config);
    expect(manager.getSession(sessionId)).toBe(replacement);
    expect(terminated).not.toHaveBeenCalled();

    await manager.retireSessionForReconfiguration(replacement);
    expect(manager.getSession(sessionId)).toBeNull();
    expect(terminated).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
    createAgent.mockResolvedValueOnce('acp-memory');
    const memory = { providerId: 'nowledge-mem', memoryId: 'reviewer' };
    const mcpServerIds = ['server-a' as McpServerId];
    const reconfigured = await manager.createSession({ ...config, memory, mcpServerIds });
    expect(reconfigured.getMcpServerIds?.()).toEqual(mcpServerIds);
    expect(reconfigured.getMemoryBinding?.()).toEqual(memory);
    expect(manager.getSession(sessionId)).toBe(reconfigured);
    manager.detachSession(replacement);
    expect(manager.getSession(sessionId)).toBe(reconfigured);
    await replacement.terminate(true);
    expect(manager.getSession(sessionId)).toBe(reconfigured);
    await manager.terminateSession(sessionId, true);
    expect(terminated).toHaveBeenCalledTimes(1);
    expect(terminated).toHaveBeenCalledWith(expect.objectContaining({ sessionId }));
    expect(manager.getSession(sessionId)).toBeNull();
  });

  it('publishes resuming presence step when reviving a session vs creating a fresh ACP session', async () => {
    const sourceDir = createLocalRepo(tempHome);
    const docs = new Map<SessionId, FakeSessionDoc>();
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(docs),
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createTestCloudPort(),
      }
    );

    vi.spyOn(Session.prototype, 'createAgent').mockImplementation(async (agentConfig) => {
      agentConfig.onStartupStage?.({ type: 'initialize_start' });
      agentConfig.onStartupStage?.({ type: 'new_session_start' });
      return (agentConfig.resumeSessionId ?? 'acp-fresh') as ACPSessionId;
    });

    const resumePhases: Array<{ phase: string; detail?: string }> = [];
    const resumeId = 'resume-stage-session' as SessionId;
    docs.set(resumeId, {
      getMetaState: async () => ({}),
      setACPSessionId: async () => undefined,
    } as unknown as FakeSessionDoc);
    await manager.createSession(
      createSessionConfig({
        sessionId: resumeId,
        agentCliType: 'custom',
        agentType: 'custom-agent',
        customAcp: { command: 'agent', args: [] },
        workdir: sourceDir,
        onPresencePhase: (phase, detail) => resumePhases.push({ phase, detail }),
      }),
      { resumeSessionId: 'acp-old' as ACPSessionId }
    );
    expect(resumePhases).toEqual(
      expect.arrayContaining([
        { phase: 'acp', detail: 'Starting agent process' },
        { phase: 'acp', detail: 'Negotiating ACP capabilities' },
        { phase: 'resuming', detail: 'Resuming agent session' },
      ])
    );
    expect(resumePhases).not.toContainEqual({ phase: 'acp', detail: 'Creating ACP session' });

    const freshPhases: Array<{ phase: string; detail?: string }> = [];
    const freshId = 'fresh-stage-session' as SessionId;
    docs.set(freshId, {
      getMetaState: async () => ({}),
      setACPSessionId: async () => undefined,
    } as unknown as FakeSessionDoc);
    await manager.createSession(
      createSessionConfig({
        sessionId: freshId,
        agentCliType: 'custom',
        agentType: 'custom-agent',
        customAcp: { command: 'agent', args: [] },
        workdir: sourceDir,
        onPresencePhase: (phase, detail) => freshPhases.push({ phase, detail }),
      })
    );
    expect(freshPhases).toContainEqual({ phase: 'acp', detail: 'Creating ACP session' });
  });

  it('aborts overlapped runtime resolution and silences late progress events when startup fails early', async () => {
    const tempHome = mkdtempSync(path.join(os.tmpdir(), 'lody-sm-abort-'));
    try {
      const docs = new Map<SessionId, FakeSessionDoc>();
      const manager = new SessionManager(
        createLogger(),
        'token',
        'machine-1' as MachineId,
        'workspace-1' as WorkspaceId,
        createWorkspaceDocument(docs),
        {
          sessionSandboxFactory: async () => createNoopSessionSandbox(),
          cloudPort: createTestCloudPort(),
        }
      );

      let capturedSignal: AbortSignal | undefined;
      let emitProgress:
        | ((event: {
            runtimeName: 'claude' | 'codex' | 'kimi' | 'pi';
            phase: 'downloading' | 'extracting' | 'complete';
            percent?: number;
          }) => void)
        | undefined;
      vi.spyOn(agentSetting, 'resolveACPProcessLaunchAsync').mockImplementation(async (options) => {
        capturedSignal = options.signal;
        emitProgress = options.onManagedRuntimeProgress;
        return await new Promise((_resolve, reject) => {
          options.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true }
          );
        });
      });

      const worktreeError = new Error('synthetic worktree failure');
      vi.spyOn(
        manager as unknown as { createSessionInner: () => Promise<never> },
        'createSessionInner'
      ).mockRejectedValueOnce(worktreeError);

      const phases: Array<{ phase: string; detail?: string }> = [];
      const sessionId = 'abort-prestart-session' as SessionId;
      docs.set(sessionId, {
        getMetaState: async () => ({}),
        setACPSessionId: async () => undefined,
      } as unknown as FakeSessionDoc);

      await expect(
        manager.createSession(
          createSessionConfig({
            sessionId,
            agentCliType: 'builtin',
            agentType: 'claude',
            workdir: tempHome,
            onPresencePhase: (phase, detail) => phases.push({ phase, detail }),
          })
        )
      ).rejects.toBe(worktreeError);

      expect(capturedSignal?.aborted).toBe(true);
      emitProgress?.({ runtimeName: 'claude', phase: 'downloading', percent: 50 });
      emitProgress?.({ runtimeName: 'claude', phase: 'complete' });
      expect(phases.some((entry) => entry.phase === 'managed-runtime')).toBe(false);
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });
});

describe('SessionManager GitHub shim enrollment', () => {
  const createHostedCloudPort = () => ({
    ...createTestCloudPort(),
    githubTokens: {
      createTokenManager: () =>
        ({
          getWriteTokenForRepo: vi.fn(),
          getCredentialCandidate: vi.fn(),
          invalidate: vi.fn(),
          stopAutoRefresh: vi.fn(),
          shutdown: vi.fn(async () => undefined),
        }) as never,
    },
  });

  const prepareCredentials = async (
    manager: SessionManager,
    config: SessionConfig
  ): Promise<import('./session-credentials').SessionCredentials> =>
    await (
      manager as unknown as {
        prepareGitHubRepoSessionConfig(
          config: SessionConfig
        ): Promise<import('./session-credentials').SessionCredentials>;
      }
    ).prepareGitHubRepoSessionConfig(config);

  it('uses native local gh without installing the managed shim for owner non-GitHub chat sessions on non-cloud hosts', async () => {
    const temp = mkdtempSync(path.join(os.tmpdir(), 'lody-gh-native-chat-'));
    vi.stubEnv('LODY_DATA_DIR', temp);
    const docs = new Map<SessionId, FakeSessionDoc>();
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(docs),
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createHostedCloudPort(),
      }
    );
    try {
      const config = createSessionConfig({
        sessionId: 'chat-owner' as SessionId,
        requesterUserId: 'user-1',
      });
      const credentials = await prepareCredentials(manager, config);
      expect(credentials.mode).toBe('native');
      if (credentials.mode === 'native') {
        expect(credentials.ownerUserId).toBe('user-1');
      }
      expect(config.env?.LODY_GIT_CRED_CONTEXT_TOKEN).toBeUndefined();
      expect(config.env?.GIT_EXEC_PATH).toBeUndefined();
    } finally {
      await manager.cleanUp();
      vi.unstubAllEnvs();
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it('retires an owner-native non-GitHub chat session on ownership transfer so the new owner restarts isolated', async () => {
    const temp = mkdtempSync(path.join(os.tmpdir(), 'lody-gh-native-transfer-'));
    vi.stubEnv('LODY_DATA_DIR', temp);
    const sessionId = 'chat-transfer' as SessionId;
    const docs = new Map<SessionId, FakeSessionDoc>();
    const workspaceDocument = createWorkspaceDocument(docs);
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      workspaceDocument,
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createHostedCloudPort(),
      }
    );
    try {
      const config = createSessionConfig({
        sessionId,
        requesterUserId: 'user-1',
        workdir: temp,
      });
      const credentials = await prepareCredentials(manager, config);
      expect(credentials.mode).toBe('native');
      const terminate = vi.fn(async () => undefined);
      const fakeSession = {
        sessionId,
        getGitHubCredentials: () => credentials,
        terminate,
      } as unknown as ISession;
      (manager as unknown as { sessions: Map<SessionId, ISession> }).sessions.set(
        sessionId,
        fakeSession
      );

      vi.mocked(workspaceDocument.repo.getDocMeta).mockResolvedValue({
        meta: { userId: 'user-2' },
      } as never);

      await expect(
        manager.validateSessionCredentials(fakeSession, 'user-2', 'replace-before-prompt')
      ).resolves.toBe('retired');
      expect(terminate).toHaveBeenCalledWith(true);
      expect(manager.getSession(sessionId)).toBeNull();

      const replacement = await prepareCredentials(manager, { ...config, resume: true });
      expect(replacement.mode).toBe('managed');
      if (replacement.mode === 'managed') {
        expect(replacement.lease.allowLocalAuth).toBe(false);
        expect(replacement.lease.context.requesterUserId).toBe('user-2');
        await replacement.release();
      }

      // Without replace-before-prompt (e.g. live steer), ownership change terminates and throws.
      terminate.mockClear();
      await expect(manager.validateSessionCredentials(fakeSession, 'user-2')).rejects.toMatchObject(
        { message: 'github_owner_changed' }
      );
      expect(terminate).toHaveBeenCalledWith(true);
    } finally {
      await manager.cleanUp();
      vi.unstubAllEnvs();
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it('keeps managed isolation for non-owners and Cloud Machines in non-GitHub chat sessions', async () => {
    const temp = mkdtempSync(path.join(os.tmpdir(), 'lody-gh-managed-chat-'));
    vi.stubEnv('LODY_DATA_DIR', temp);
    const docs = new Map<SessionId, FakeSessionDoc>();
    const nonOwnerManager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(docs),
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createHostedCloudPort(),
      }
    );
    const cloudManager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(docs),
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createHostedCloudPort(),
        cloudMachine: true,
      }
    );
    try {
      const nonOwnerConfig = createSessionConfig({
        sessionId: 'chat-non-owner' as SessionId,
        requesterUserId: 'user-2',
      });
      const nonOwnerCreds = await prepareCredentials(nonOwnerManager, nonOwnerConfig);
      expect(nonOwnerCreds.mode).toBe('managed');
      if (nonOwnerCreds.mode === 'managed') {
        expect(nonOwnerCreds.lease.allowLocalAuth).toBe(false);
        await nonOwnerCreds.release();
      }

      const cloudConfig = createSessionConfig({
        sessionId: 'chat-cloud-owner' as SessionId,
        requesterUserId: 'user-1',
      });
      const cloudCreds = await prepareCredentials(cloudManager, cloudConfig);
      expect(cloudCreds.mode).toBe('managed');
      if (cloudCreds.mode === 'managed') {
        expect(cloudCreds.lease.allowLocalAuth).toBe(true);
        await cloudCreds.release();
      }
    } finally {
      await nonOwnerManager.cleanUp();
      await cloudManager.cleanUp();
      vi.unstubAllEnvs();
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it('keeps managed credentials for GitHub project sessions and child tabs of GitHub sessions', async () => {
    const temp = mkdtempSync(path.join(os.tmpdir(), 'lody-gh-repo-session-'));
    vi.stubEnv('LODY_DATA_DIR', temp);
    const parentId = 'gh-parent' as SessionId;
    const docs = new Map<SessionId, FakeSessionDoc>([
      [
        parentId,
        {
          getMetaState: async () => ({
            project: { kind: 'github', repoFullName: 'owner/repo', branch: 'main' },
          }),
          setACPSessionId: async () => undefined,
        } as unknown as FakeSessionDoc,
      ],
    ]);
    const manager = new SessionManager(
      createLogger(),
      'token',
      'machine-1' as MachineId,
      'workspace-1' as WorkspaceId,
      createWorkspaceDocument(docs),
      {
        sessionSandboxFactory: async () => createNoopSessionSandbox(),
        cloudPort: createHostedCloudPort(),
      }
    );
    try {
      const repoConfig = createSessionConfig({
        sessionId: parentId,
        requesterUserId: 'user-1',
        project: { kind: 'github', repoFullName: 'owner/repo', branch: 'main' },
      });
      const repoCreds = await prepareCredentials(manager, repoConfig);
      expect(repoCreds.mode).toBe('managed');
      await repoCreds.release();

      const childConfig = createSessionConfig({
        sessionId: 'gh-child' as SessionId,
        parentSessionId: parentId,
        requesterUserId: 'user-1',
      });
      const childCreds = await prepareCredentials(manager, childConfig);
      expect(childCreds.mode).toBe('managed');
      await childCreds.release();
    } finally {
      await manager.cleanUp();
      vi.unstubAllEnvs();
      rmSync(temp, { recursive: true, force: true });
    }
  });
});
