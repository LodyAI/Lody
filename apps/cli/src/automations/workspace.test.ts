import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Lody } from '@/lib/lody';
import type { AuthContext } from '@/lib/command-runtime';
import type { WorkspaceSummary } from '@/lib/workspace';
import type { Logger } from '@/utils/logger';
import { SessionDocument } from '@/lib/loro/doc';
import { composeTestSessionDoc } from '../../tests/session-doc-fixture';
import { createSessionBackend } from '@/session/session-backend';
import { getSessionRoomId, type AcpCommandSummary, type SessionId } from '@lody/shared';
import {
  remoteAutomationSecretEnvelopeSchema,
  type AutomationInvocation,
  type AutomationRuleDraft,
  type RemoteAutomationIntent,
  type RemoteAutomationOperation,
} from '@lody/shared/automations';
import type { AutomationSessionAdmission } from '@/session/session-automation-authority';
import type { SessionTurnInputConfig } from '@lody/shared';
import { providerBindingFingerprint } from '@/session/automation-observations';
import { pullRequestCheckpointId } from './sources/pull-requests';
import { internalPolicy } from './policies/session';
import { createRpcSecretRecipient, encryptRpcSecret } from '@lody/loro-streams-rpc';
import {
  createAutomationWorkspaceLegacy,
  type AutomationWorkspaceHandle,
} from './workspace-legacy';

const roots: string[] = [];
const owners: AutomationWorkspaceHandle[] = [];
function required<A>(value: A | undefined): A {
  if (value === undefined) throw new Error('Required value missing');
  return value;
}
afterEach(async () => {
  for (const owner of owners.splice(0)) await owner.dispose();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function workspaceFixture(
  meta: {
    id: string;
    machineId: string;
    userId: string;
    collaborationStopped: boolean;
    isArchived?: boolean;
    cliType?: string;
    agentType?: string;
    latestUserMsgId?: string;
    acpSessionId?: string;
    agentConfigId?: string;
    contextWindowUsage?: { used: number; size: number };
  } = { id: 'session-a', machineId: 'machine', userId: 'user', collaborationStopped: false },
  existingRoot?: string,
  verifyRemoteControl?: (input: {
    intent: RemoteAutomationIntent;
    requestToken: string;
  }) => Promise<{ requesterUserId: string; expiresAt: number }>,
  quota?: {
    config: Parameters<typeof providerBindingFingerprint>[0];
    refresh: () => Promise<unknown>;
  },
  contentMode: 'plaintext' | 'e2ee' = 'plaintext',
  archiveAuthority = false
) {
  const root = existingRoot ?? mkdtempSync(path.join(os.tmpdir(), 'lody-automation-owner-'));
  if (!existingRoot) roots.push(root);
  vi.stubEnv('LODY_DATA_DIR', root);
  const noop = () => {};
  const logger: Logger = {
    debug: noop,
    trace: noop,
    info: noop,
    warn: noop,
    error: noop,
    success: noop,
    setLevel: noop,
    setDebug: noop,
    child: () => logger,
    close: async () => {},
  };
  let admit: ((args: AutomationSessionAdmission) => Promise<boolean>) | undefined;
  let onIdle: ((sessionId: SessionId) => void) | undefined;
  let settledOverride:
    | (() => Promise<{ value: 'yes' | 'no' | 'unknown'; reason: string }>)
    | undefined;
  let rewriteBarrier = false;
  let beforeArchiveAdmission: (() => Promise<void> | void) | undefined;
  let acpCapabilities: { availableCommands?: AcpCommandSummary[] } | undefined;
  const editors = new Set(['user']);
  const authors = new Map([['session-a', 'user']]);
  const authority = {
    author: (sessionId: string) => authors.get(sessionId),
    canEdit: async (_sessionId: string, userId: string) =>
      editors.has(userId) ? ('yes' as const) : ('no' as const),
    setPendingWork: noop,
    setObservations: (sink?: { idle?(sessionId: SessionId): void }) => {
      onIdle = sink?.idle;
    },
    setAdmission: (check: typeof admit) => {
      admit = check;
    },
    acceptInput: (args: {
      sessionId: SessionId;
      turnId: string;
      userId: string;
      config: SessionTurnInputConfig;
    }) => {
      const origin = args.config._lodyAutomation;
      return origin && admit ? admit({ ...args, origin }) : Promise.resolve(false);
    },
    inputDisposition: () => 'unsubmitted',
    cancelInput: async (_sessionId: SessionId, turnId: string) => {
      const backend = await createSessionBackend(doc);
      for (const item of await backend.getMessageQueue())
        if (item.userTurnId === turnId) await backend.removeMessageQueueItem(item.$cid);
      return true;
    },
    ...(archiveAuthority
      ? {
          settled: async () => {
            if (settledOverride) return settledOverride();
            return rewriteBarrier
              ? ({ value: 'no', reason: 'session_work_active' } as const)
              : ({ value: 'yes', reason: 'group_settled' } as const);
          },
          archived: async () => meta.isArchived === true,
          archive: async (
            _sessionId: SessionId,
            _userId: string,
            admission: () => Promise<{ value: 'yes' | 'no' | 'unknown'; reason: string }>
          ) => {
            if (rewriteBarrier) return { value: 'no', reason: 'session_admission_busy' } as const;
            rewriteBarrier = true;
            try {
              await beforeArchiveAdmission?.();
              const admitted = await admission();
              if (admitted.value !== 'yes') return admitted;
              const backend = await createSessionBackend(doc);
              if ((await backend.getMessageQueue()).length)
                return { value: 'no', reason: 'queue_pending' } as const;
              meta.isArchived = true;
              return { value: 'yes', reason: 'session_archived' } as const;
            } finally {
              rewriteBarrier = false;
            }
          },
        }
      : {}),
    refreshCapacity: () => quota?.refresh(),
  };
  const repo = {
    getDocMeta: async (room: string) =>
      room === getSessionRoomId(meta.id as SessionId) ? { meta } : undefined,
    upsertDocMeta: async (room: string, patch: Record<string, unknown>) => {
      if (room !== getSessionRoomId(meta.id as SessionId)) throw new Error('Unknown session');
      Object.assign(meta, patch);
    },
    flush: async () => {},
  };
  const doc = new SessionDocument(repo as never, meta.id as SessionId, async () => {}, logger);
  composeTestSessionDoc(doc);
  const handle = await createAutomationWorkspaceLegacy({
    verifyRemoteControl,
    lody: {
      documentManager: {
        repo,
        isEncryptedWorkspace: () => contentMode === 'e2ee',
        signMachineInput: async () => undefined,
        getOrCreateSessionDoc: async () => doc,
        getAgentConfigForMachineLaunch: async () => quota?.config,
        getAcpCapabilities: async () => acpCapabilities,
      },
      hasAutomationSessionWork: () => false,
      resolveAutomationWorkdir: async () => root,
      getAutomationSessionAuthority: () => authority,
    } as unknown as Lody,
    workspace: {
      id: 'workspace',
      name: 'synthetic',
      slug: 'synthetic',
      contentMode,
    } as WorkspaceSummary,
    auth: {
      machineId: 'machine',
      userId: 'user',
      token: 'synthetic',
      userName: '',
      userEmail: '',
      machineName: 'synthetic',
    } as AuthContext,
    logger,
  });
  owners.push(handle);
  return Object.assign(handle, {
    testRoot: root,
    testRepo: repo,
    testDocument: doc,
    testEditors: editors,
    testAuthors: authors,
    testAdmission: (args: AutomationSessionAdmission) => admit?.(args),
    testNotifyIdle: (sessionId: SessionId) => onIdle?.(sessionId),
    testSetSettled: (
      hook: (() => Promise<{ value: 'yes' | 'no' | 'unknown'; reason: string }>) | undefined
    ) => {
      settledOverride = hook;
    },
    testSetAcpCapabilities: (value: { availableCommands?: AcpCommandSummary[] } | undefined) => {
      acpCapabilities = value;
    },
    testBeforeArchiveAdmission: (hook: (() => Promise<void> | void) | undefined) => {
      beforeArchiveAdmission = hook;
    },
  });
}

async function archiveAfterMergeFixture() {
  const prUrl = 'https://github.com/owner/repo/pull/7';
  const meta = {
    id: 'session-a',
    machineId: 'machine',
    userId: 'user',
    collaborationStopped: false,
    isArchived: false,
    pullRequests: [{ url: prUrl, status: 'open' as const }],
  };
  const host = await workspaceFixture(meta, undefined, undefined, undefined, 'plaintext', true);
  await host.command({
    type: 'configure',
    sessionId: 'session-a',
    settings: { archiveAfterMerge: true },
  });
  const observation = {
    number: 7,
    url: prUrl,
    headRefName: 'feature',
    headSha: 'abc',
    updatedAt: '2026-01-01T00:00:00Z',
    ciState: 's' as const,
    mergeState: 'c' as const,
  };
  await host.recordObservations(
    meta as never,
    'owner/repo',
    [{ ...observation, status: 'open' }],
    99_000
  );
  return {
    host,
    meta,
    observeMerge: async () => {
      meta.pullRequests = [{ url: prUrl, status: 'merged' }];
      await host.recordObservations(
        meta as never,
        'owner/repo',
        [
          {
            ...observation,
            status: 'merged',
            updatedAt: '2026-01-01T00:01:00Z',
          },
        ],
        100_000
      );
      await vi.advanceTimersByTimeAsync(1);
    },
  };
}

describe('Automation control authority', () => {
  it('freezes the causal depth of the driving input at registration', async () => {
    const meta = {
      id: 'session-a',
      machineId: 'machine',
      userId: 'user',
      collaborationStopped: false,
      latestUserMsgId: 'wake-9',
      processingUserMsgId: 'wake-9',
    };
    const host = await workspaceFixture(meta);
    const doc = host.testDocument;
    await doc.sessionData.commands.appendTurn({
      id: 'wake-9',
      role: 'user',
      timestamp: '2026-11-28T00:00:00.000Z',
      items: [{ type: 'text', text: 'earlier wake' }],
      fileDiff: [],
      inputConfig: { chainDepth: 9 },
    } as never);
    const program = "async ({ctx}) => { await ctx.read('session'); return false; }";
    const registered = (await host.command(
      { type: 'register', sessionId: 'session-a', program, intervalMs: 30000 },
      'session-a'
    )) as { id: string };
    expect(host.ledger.wait(registered.id)?.causal).toMatchObject({
      depth: 9,
      sessionId: 'session-a',
      turnId: 'wake-9',
    });
    await doc.sessionData.commands.appendTurn({
      id: 'source-12',
      role: 'user',
      timestamp: '2026-11-28T00:00:30.000Z',
      items: [{ type: 'text', text: 'deeper wake' }],
      fileDiff: [],
      inputConfig: { chainDepth: 12 },
    } as never);
    const exact = (await host.command(
      {
        type: 'register',
        sessionId: 'session-a',
        program,
        key: 'exact',
        intervalMs: 30000,
      },
      'session-a',
      { sessionId: 'session-a', turnId: 'source-12', depth: 12 }
    )) as { id: string };
    expect(host.ledger.wait(exact.id)?.causal).toMatchObject({
      depth: 12,
      sessionId: 'session-a',
      turnId: 'source-12',
    });
    const wired = (await host.command(
      {
        type: 'register',
        sessionId: 'session-a',
        program,
        key: 'wired',
        intervalMs: 30000,
      },
      'session-a',
      { sessionId: 'session-a', turnId: 'unsynced-turn', depth: 14 }
    )) as { id: string };
    expect(host.ledger.wait(wired.id)?.causal).toMatchObject({
      depth: 14,
      turnId: 'unsynced-turn',
    });
    await doc.sessionData.commands.appendTurn({
      id: 'wake-16',
      role: 'user',
      timestamp: '2026-11-28T00:01:00.000Z',
      items: [{ type: 'text', text: 'deep wake' }],
      fileDiff: [],
      inputConfig: { chainDepth: 16 },
    } as never);
    meta.processingUserMsgId = 'wake-16';
    await expect(
      host.command(
        { type: 'register', sessionId: 'session-a', program, key: 'deep', intervalMs: 30000 },
        'session-a'
      )
    ).rejects.toThrow('CHAIN_DEPTH_EXCEEDED');
    expect(host.ledger.waits(undefined, 'session-a').some((wait) => wait.key === 'deep')).toBe(
      false
    );
  });
  it('reports only live waits in the registration inventory and list', async () => {
    const host = await workspaceFixture({
      id: 'session-a',
      machineId: 'machine',
      userId: 'user',
      collaborationStopped: false,
    });
    const program = "async ({ctx}) => { await ctx.read('session'); return false; }";
    const { wait: completed } = host.ledger.registerWait(
      { program, intervalMs: 30000 },
      'session-a',
      'user',
      Date.now()
    );
    host.ledger.updateWait(completed.id, 'waiting', { state: 'checking' }, Date.now());
    const matched = host.ledger.finishWait(completed, { resumeText: 'done' }, Date.now());
    const receipt = matched?.invocationId && host.ledger.receipt(matched.invocationId);
    if (!receipt) throw new Error('missing continuation receipt');
    host.ledger.update(receipt.id, receipt.state, { state: 'settled' }, Date.now());
    const registered = (await host.command(
      { type: 'register', sessionId: 'session-a', program, key: 'next', intervalMs: 30000 },
      'session-a'
    )) as { id: string; activeWaits: Array<{ id: string }> };
    expect(registered.activeWaits.map((wait) => wait.id)).toEqual([registered.id]);
    const listed = (await host.command(
      { type: 'list', sessionId: 'session-a' },
      'session-a'
    )) as Array<{
      id: string;
    }>;
    expect(listed.map((wait) => wait.id)).toEqual([registered.id]);
    expect(host.ledger.wait(completed.id)?.state).toBe('matched');

    // A terminal check failure ends the same way: its outcome card leaves the
    // inventory once the failure continuation settles or is dismissed.
    const { wait: broken } = host.ledger.registerWait(
      { program, key: 'broken', intervalMs: 30000 },
      'session-a',
      'user',
      Date.now()
    );
    host.ledger.updateWait(broken.id, 'waiting', { state: 'checking' }, Date.now());
    const failed = host.ledger.failWait(broken, 'check error', 1, Date.now());
    const failedReceipt = failed?.invocationId && host.ledger.receipt(failed.invocationId);
    if (!failedReceipt) throw new Error('missing failure continuation receipt');
    const liveListed = (await host.command(
      { type: 'list', sessionId: 'session-a' },
      'session-a'
    )) as Array<{ id: string }>;
    expect(liveListed.map((wait) => wait.id).sort()).toEqual([registered.id, broken.id].sort());
    await host.command({ type: 'cancel', id: broken.id }, 'session-a');
    const afterCancel = (await host.command(
      { type: 'list', sessionId: 'session-a' },
      'session-a'
    )) as Array<{ id: string }>;
    expect(afterCancel.map((wait) => wait.id)).toEqual([registered.id]);
    expect(host.ledger.wait(broken.id)?.state).toBe('cancelled');
    expect(host.ledger.receipt(failedReceipt.id)?.state).toBe('cancelled');
  });
  it.skipIf(process.platform === 'win32')(
    'passes the enclosing Session as the causal requester from the CLI',
    async () => {
      const root = mkdtempSync(path.join('/tmp', 'lody-cli-'));
      roots.push(root);
      vi.stubEnv('LODY_DATA_DIR', root);
      const catalog = {
        version: 1,
        identity: { userId: 'user' },
        machine: { machineId: 'machine' },
        workspaces: [
          {
            workspaceId: 'workspace',
            name: 'Workspace',
            slug: 'workspace',
            role: 'owner',
            state: 'active',
            cachedAt: Date.now(),
          },
        ],
        sessions: [],
      };
      writeFileSync(path.join(root, 'workspace-catalog.json'), `${JSON.stringify(catalog)}\n`, {
        mode: 0o600,
      });
      const requests: string[] = [];
      const server = http.createServer((request, response) => {
        void (async () => {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          requests.push(Buffer.concat(chunks).toString('utf8'));
          response
            .writeHead(200, { 'Content-Type': 'application/json' })
            .end(JSON.stringify({ ok: true, result: {} }));
        })();
      });
      mkdirSync(path.join(root, 'run'), { recursive: true, mode: 0o700 });
      const socketPath = path.join(root, 'run', 'control.sock');
      writeFileSync(
        path.join(root, 'run', 'daemon.json'),
        JSON.stringify({
          pid: process.pid,
          socketPath,
          controlSocketPath: socketPath,
          version: 'test',
          startedAt: new Date().toISOString(),
        }),
        { mode: 0o600 }
      );
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(socketPath, resolve);
      });
      try {
        vi.stubEnv('LODY_SESSION_ID', 'session-enclosing');
        vi.stubEnv('LODY_AUTH_URL', '');
        const { loadEnv } = await import('@/utils/const');
        loadEnv();
        const { sendAutomationCommand } = await import('./control/client');
        await sendAutomationCommand({ type: 'list', sessionId: 'session-target' });
        expect(requests).toHaveLength(1);
        const body = JSON.parse(requests[0] ?? '{}') as {
          requesterSessionId?: string;
          command?: { sessionId?: string };
        };
        expect(body.requesterSessionId).toBe('session-enclosing');
        expect(body.command?.sessionId).toBe('session-target');
        requests.length = 0;
        vi.stubEnv('LODY_SESSION_ID', '');
        await sendAutomationCommand({ type: 'list', sessionId: 'session-target' });
        const outside = JSON.parse(requests[0] ?? '{}') as { requesterSessionId?: string };
        expect(outside.requesterSessionId).toBeUndefined();
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve()))
        );
      }
    }
  );
  it('executes a registered condition in the Session workspace', async () => {
    const host = await workspaceFixture({
      id: 'session-a',
      machineId: 'machine',
      userId: 'user',
      collaborationStopped: true,
    });
    const { wait: wait } = host.ledger.registerWait(
      {
        program: `async ({ctx}) => {
        const result = await ctx.exec({command: ${JSON.stringify(process.execPath)}, args: ['-e', 'process.stdout.write(process.cwd()); process.exitCode = 7']});
        return result.exitCode === 7 ? {resumeText: 'Command completed', payload: result.stdout} : false;
      }`,
        intervalMs: 30000,
      },
      'session-a',
      'user',
      Date.now()
    );
    await host.wake();
    await vi.waitFor(() => expect(host.ledger.wait(wait.id)?.state).toBe('matched'));
    expect(host.ledger.wait(wait.id)?.result).toEqual({
      resumeText: 'Command completed',
      payload: await import('node:fs/promises').then((fs) => fs.realpath(host.testRoot)),
    });
  });
  it('queries capacity at the reset even when the exhausted snapshot is still fresh', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const refreshed = Promise.withResolvers<void>();
    const config = { id: 'binding', cliType: 'builtin', agentType: 'claude', env: {} } as const;
    const meta = {
      id: 'session-a',
      machineId: 'machine',
      userId: 'user',
      collaborationStopped: false,
      latestUserMsgId: 'input',
      acpSessionId: 'native',
    };
    const host = await workspaceFixture(meta, undefined, undefined, {
      config,
      refresh: async () => {
        refreshed.resolve();
      },
    });
    const fingerprint = providerBindingFingerprint(config);
    host.ledger.recordCapacity(
      {
        bindingId: 'binding',
        fingerprint,
        observedAt: 90_000,
        validUntil: 200_000,
        source: 'query',
        authentication: 'valid',
        billing: 'valid',
        windows: [{ id: 'quota', usedPercent: 100, resetsAt: 100_000 }],
      },
      90_000
    );
    await host.command({
      type: 'configure',
      sessionId: 'session-a',
      settings: { recoverCapacity: true },
    });
    const work = {
      id: 'due-work',
      ownerUserId: 'user',
      updatedAt: 90_000,
      sessionId: 'session-a',
      turnId: 'input',
      nativeSessionId: 'native',
      bindingId: 'binding',
      fingerprint,
      inputRef: 'input',
      confirmedBoundary: 'assistant',
      unresolvedEffects: false,
      release: 'released' as const,
      state: 'blocked_on_capacity' as const,
      notBefore: 100_000,
      attempts: 0,
    };
    host.ledger.recordWork(work, {
      id: work.id,
      source: 'session/session-a',
      type: 'provider.quota.exhausted',
      version: 1,
      subject: work.id,
      observedAt: 90_000,
      scope: { workspaceId: 'workspace', sessionId: 'session-a' },
      data: { workId: work.id, bindingId: work.bindingId, retryAt: 100_000 },
      provenance: 'callback',
      completeness: 'observed',
      depth: 0,
    });
    const delivery = host.ledger.deliveries().find((item) => item.event.id === work.id)!;
    const receipt = host.ledger.accept(delivery, internalPolicy(delivery)[0]!, 90_000);
    host.ledger.finishDelivery(delivery, undefined, 90_000);
    await host.wake();
    await vi.advanceTimersByTimeAsync(1);
    await refreshed.promise;
    expect(host.ledger.receipt(receipt.id)?.state).not.toBe('settled');
  });
  it('archives an idle merged-PR Session and settles the receipt in one pass', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const { host, meta, observeMerge } = await archiveAfterMergeFixture();
    await observeMerge();

    expect(meta.isArchived).toBe(true);
    expect(host.ledger.activities()).toEqual([
      expect.objectContaining({
        state: 'settled',
        attempts: 1,
        reason: 'session_archived',
        intent: expect.objectContaining({
          action: expect.objectContaining({ kind: 'session.archive' }),
        }),
      }),
    ]);
  });

  it.each([
    ['current observed merge', 'merged', true, false, true],
    ['metadata without an observation', 'merged', false, false, false],
    ['open PR', 'open', true, false, false],
    ['closed PR', 'closed', true, false, false],
    ['superseded merge', 'merged', true, true, false],
  ] as const)(
    'checks the current linked PR when archiveAfterMerge is enabled: %s',
    async (_description, status, observed, superseded, shouldArchive) => {
      vi.useFakeTimers();
      vi.setSystemTime(100_000);
      const url = 'https://github.com/owner/repo/pull/7';
      const meta = {
        id: 'session-a',
        machineId: 'machine',
        userId: 'user',
        collaborationStopped: false,
        isArchived: false,
        pullRequests: [{ url, status }],
      };
      const host = await workspaceFixture(meta, undefined, undefined, undefined, 'plaintext', true);
      const configure = (enabled: boolean) =>
        host.command({
          type: 'configure',
          sessionId: meta.id,
          settings: { archiveAfterMerge: enabled },
        });
      await configure(false);
      if (observed) {
        await host.recordObservations(
          meta as never,
          'owner/repo',
          [
            {
              number: 7,
              url,
              status,
              headRefName: 'feature',
              headSha: 'abc',
              updatedAt: '2026-01-01T00:00:00Z',
              ciState: 's',
              mergeState: 'c',
            },
          ],
          100_000
        );
      }
      if (superseded) {
        meta.pullRequests.push({ url: 'https://github.com/owner/repo/pull/8', status: 'open' });
      }
      await vi.advanceTimersByTimeAsync(1);
      expect(meta.isArchived).toBe(false);
      expect(host.ledger.activities()).toEqual([]);

      await configure(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(meta.isArchived).toBe(shouldArchive);
      expect(host.ledger.activities()).toEqual(
        shouldArchive
          ? [expect.objectContaining({ state: 'settled', reason: 'session_archived' })]
          : []
      );
    }
  );

  it('archives an idle Session after its self-hosted GitLab MR merges', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const url = 'https://git.corp.internal/gitlab/org/team/app/-/merge_requests/19';
    const meta = {
      id: 'session-a',
      machineId: 'machine',
      userId: 'user',
      collaborationStopped: false,
      isArchived: false,
      project: {
        kind: 'gitlab' as const,
        branch: 'main',
        remoteRepo: {
          provider: 'gitlab' as const,
          baseUrl: 'https://git.corp.internal/gitlab',
          repoPath: 'org/team/app',
        },
      },
      pullRequests: [{ url, status: 'merged' as const }],
    };
    const host = await workspaceFixture(meta, undefined, undefined, undefined, 'plaintext', true);
    await host.recordObservations(
      meta as never,
      'org/team/app',
      [
        {
          number: 19,
          url,
          status: 'merged',
          headRefName: 'feat/gitlab',
          headSha: 'abc123',
          updatedAt: '2026-01-01T00:00:00Z',
          ciState: 's',
          mergeState: 'c',
        },
      ],
      100_000
    );
    await host.command({
      type: 'configure',
      sessionId: meta.id,
      settings: { archiveAfterMerge: true },
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(meta.isArchived).toBe(true);
    expect(host.ledger.activities()).toEqual([
      expect.objectContaining({ state: 'settled', reason: 'session_archived' }),
    ]);
  });

  it('settles a fresh archive receipt when the Session group is already archived', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const { host, meta, observeMerge } = await archiveAfterMergeFixture();
    meta.isArchived = true;
    host.testBeforeArchiveAdmission(() => {
      throw new Error('already committed archive must not be submitted again');
    });
    await observeMerge();

    expect(host.ledger.activities()).toEqual([
      expect.objectContaining({
        state: 'settled',
        attempts: 1,
        reason: 'archive_already_committed',
        intent: expect.objectContaining({
          action: expect.objectContaining({ kind: 'session.archive' }),
        }),
      }),
    ]);
  });

  it('enables local Auto delivery settings in an encrypted workspace', async () => {
    const host = await workspaceFixture(undefined, undefined, undefined, undefined, 'e2ee');
    const result = await host.command({
      type: 'configure',
      sessionId: 'session-a',
      settings: { autoDeliver: { fixCi: true, resolveConflicts: true, merge: true } },
    });
    expect(result).toMatchObject({
      autoDeliver: { fixCi: true, resolveConflicts: true, merge: true },
    });
    const url = 'https://github.com/owner/repo/pull/7';
    await host.recordObservations(
      { id: 'session-a' } as never,
      'owner/repo',
      [
        {
          number: 7,
          url,
          status: 'open',
          headRefName: 'feature',
          headSha: 'abc',
          updatedAt: '2026-01-01T00:00:00Z',
          ciState: 's',
          mergeState: 'c',
        },
      ],
      1
    );
    expect(host.ledger.checkpoint(pullRequestCheckpointId('session-a', url))?.data).toMatchObject({
      prNumber: 7,
      prUrl: url,
      headSha: 'abc',
      ciState: 's',
    });
  });
  it('clears a finished Auto delivery status when it is dismissed after the merge', async () => {
    const meta = {
      id: 'session-a',
      machineId: 'machine',
      userId: 'user',
      collaborationStopped: false,
      autoDelivery: { state: 'merged', updatedAt: 1 } as Record<string, unknown> | null,
    };
    const host = await workspaceFixture(meta);
    await host.command({
      type: 'configure',
      sessionId: 'session-a',
      settings: { autoDeliver: false },
    });
    expect(meta.autoDelivery).toBeNull();
  });
  it('does not republish an Auto delivery status after it is turned off during a pass', async () => {
    vi.useFakeTimers();
    const meta = {
      id: 'session-a',
      machineId: 'machine',
      userId: 'user',
      collaborationStopped: false,
      pullRequests: [{ url: 'https://github.com/owner/project/pull/42', status: 'open' }],
      autoDelivery: undefined as Record<string, unknown> | null | undefined,
    };
    const host = await workspaceFixture(meta);
    await host.command({
      type: 'configure',
      sessionId: 'session-a',
      settings: { autoDeliver: { fixCi: true, resolveConflicts: true, merge: false } },
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(meta.autoDelivery).toMatchObject({ state: 'ci' });
    const read = host.testRepo.getDocMeta;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    host.testRepo.getDocMeta = async (room: string) => {
      host.testRepo.getDocMeta = read;
      entered.resolve();
      await release.promise;
      return read(room);
    };
    await host.wake();
    await vi.advanceTimersByTimeAsync(1);
    await entered.promise;
    const turnedOff = host.command({
      type: 'configure',
      sessionId: 'session-a',
      settings: { autoDeliver: false },
    });
    await vi.advanceTimersByTimeAsync(1);
    release.resolve();
    await vi.advanceTimersByTimeAsync(1);
    await turnedOff;
    await host.wake();
    await vi.advanceTimersByTimeAsync(1);
    expect(meta.autoDelivery).toBeNull();
  });
  it('withdraws an unsent Auto delivery request when delivery is turned off', async () => {
    vi.useFakeTimers();
    const meta = {
      id: 'session-a',
      machineId: 'machine',
      userId: 'user',
      collaborationStopped: false,
    };
    const host = await workspaceFixture(meta);
    await host.command({
      type: 'configure',
      sessionId: 'session-a',
      settings: { autoDeliver: { fixCi: true, resolveConflicts: true, merge: false } },
    });
    expect(host.deliveryObservationOwners().has('session-a' as SessionId)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    const request = required(
      host.ledger.activities().find((receipt) => receipt.event.source === 'lody/auto-delivery')
    );
    expect(['accepted', 'blocked']).toContain(host.ledger.receipt(request.id)?.state);
    expect(host.ledger.hasSessionWork('session-a')).toBe(true);
    await host.command({
      type: 'configure',
      sessionId: 'session-a',
      settings: { autoDeliver: false },
    });
    expect(host.deliveryObservationOwners().has('session-a' as SessionId)).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(host.ledger.receipt(request.id)?.state).toBe('cancelled');
    expect(host.ledger.hasSessionWork('session-a')).toBe(false);
  });
  it('surfaces denied Auto delivery blocks in SessionMeta and wakes busy blocks immediately on idle', async () => {
    vi.useFakeTimers();
    const prUrl = 'https://github.com/owner/project/pull/42';
    const meta = {
      id: 'session-a',
      machineId: 'machine',
      userId: 'user',
      cliType: 'builtin',
      agentType: 'antigravity',
      collaborationStopped: false,
      pullRequests: [{ url: prUrl, status: 'open' as const }],
      autoDelivery: undefined as Record<string, unknown> | null | undefined,
    };
    const host = await workspaceFixture(meta, undefined, undefined, undefined, 'plaintext', true);
    host.testSetSettled(async () => ({ value: 'no', reason: 'permission_denied' }));
    await host.recordObservations(
      meta as never,
      'owner/project',
      [
        {
          number: 42,
          url: prUrl,
          status: 'open',
          headSha: 'a'.repeat(40),
          headRefName: 'fix/test',
          ciState: 's',
          mergeState: 'c',
          updatedAt: new Date(Date.now()).toISOString(),
        },
      ],
      Date.now()
    );
    await host.command({
      type: 'configure',
      sessionId: 'session-a',
      settings: { autoDeliver: { fixCi: true, resolveConflicts: true, merge: true } },
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(meta.autoDelivery).toMatchObject({
      state: 'stalled',
      reason: 'request_blocked',
      blockReason: 'permission_denied',
      prUrl,
    });

    host.testSetSettled(async () => ({ value: 'no', reason: 'native_work_active' }));
    await vi.advanceTimersByTimeAsync(15_000);
    await host.wake();
    await vi.advanceTimersByTimeAsync(1);
    expect(meta.autoDelivery).toMatchObject({ state: 'merge', prUrl });

    host.testSetSettled(async () => ({ value: 'yes', reason: 'group_settled' }));
    host.testNotifyIdle('session-a' as SessionId);
    await vi.advanceTimersByTimeAsync(1);
    const backend = await createSessionBackend(host.testDocument);
    expect(await backend.getMessageQueue()).toHaveLength(1);
    expect(meta.autoDelivery).toMatchObject({ state: 'merge', prUrl });
  });
  it('dispatches a queued mark_ready request even when the local workspace is dirty or unpushed', async () => {
    vi.useFakeTimers();
    const prUrl = 'https://gitlab.com/team/service/-/merge_requests/11';
    const meta = {
      id: 'session-a',
      machineId: 'machine',
      userId: 'user',
      cliType: 'builtin',
      agentType: 'antigravity',
      collaborationStopped: false,
      workspaceDirty: false,
      workspaceUnpushed: false,
      pullRequests: [{ url: prUrl, status: 'draft' as const }],
      autoDelivery: undefined as Record<string, unknown> | null | undefined,
    };
    const host = await workspaceFixture(meta, undefined, undefined, undefined, 'plaintext', true);
    host.testSetSettled(async () => ({ value: 'no', reason: 'session_work_active' }));
    await host.recordObservations(
      meta as never,
      'team/service',
      [
        {
          provider: 'gitlab',
          number: 11,
          url: prUrl,
          status: 'draft',
          headSha: 'd'.repeat(40),
          ciState: 'pending',
          mergeState: 'unknown',
          updatedAt: new Date(Date.now()).toISOString(),
        },
      ],
      Date.now()
    );
    await host.command({
      type: 'configure',
      sessionId: 'session-a',
      settings: { autoDeliver: { fixCi: true, resolveConflicts: true, merge: true } },
    });
    await vi.advanceTimersByTimeAsync(1);
    const receiptsBefore = host.ledger
      .activities()
      .filter((receipt) => receipt.event.source === 'lody/auto-delivery');
    expect(receiptsBefore).toHaveLength(1);
    expect(receiptsBefore[0]).toMatchObject({ state: 'blocked', reason: 'session_work_active' });

    // Local dirty/unpushed flags (e.g. submodule updates or another repo checkout) do not block delivery.
    meta.workspaceDirty = true;
    meta.workspaceUnpushed = true;
    host.testSetSettled(async () => ({ value: 'yes', reason: 'group_settled' }));
    host.testNotifyIdle('session-a' as SessionId);
    await vi.advanceTimersByTimeAsync(1);

    const backend = await createSessionBackend(host.testDocument);
    expect(await backend.getMessageQueue()).toHaveLength(1);
    expect(
      host.ledger.activities().filter((receipt) => receipt.event.source === 'lody/auto-delivery')
    ).toHaveLength(1);
    expect(meta.autoDelivery).toMatchObject({ state: 'pr', prUrl });
  });
  it('re-checks CI preconditions before dispatching a deferred merge request and ignores dirty local workspaces', async () => {
    vi.useFakeTimers();
    const prUrl = 'https://github.com/owner/project/pull/88';
    const head1 = 'a'.repeat(40);
    const meta = {
      id: 'session-a',
      machineId: 'machine',
      userId: 'user',
      cliType: 'builtin',
      agentType: 'antigravity',
      collaborationStopped: false,
      workspaceDirty: true,
      workspaceUnpushed: true,
      pullRequests: [{ url: prUrl, status: 'open' as const }],
      autoDelivery: undefined as Record<string, unknown> | null | undefined,
    };
    const host = await workspaceFixture(meta, undefined, undefined, undefined, 'plaintext', true);
    const observe = (ciState: 's' | 'p' | 'f', headSha = head1) =>
      host.recordObservations(
        meta as never,
        'owner/project',
        [
          {
            number: 88,
            url: prUrl,
            status: 'open',
            headSha,
            ciState,
            mergeState: 'c',
            updatedAt: new Date(Date.now()).toISOString(),
          },
        ],
        Date.now()
      );

    host.testSetSettled(async () => ({ value: 'no', reason: 'session_work_active' }));
    await observe('s');
    await host.command({
      type: 'configure',
      sessionId: 'session-a',
      settings: { autoDeliver: { fixCi: true, resolveConflicts: true, merge: true } },
    });
    await vi.advanceTimersByTimeAsync(1);
    const mergeReceipt = required(
      host.ledger.activities().find((receipt) => receipt.event.source === 'lody/auto-delivery')
    );

    // 1. CI begins re-running on head1 before idle -> merge defers on guard:delivery_ci_pending.
    await observe('p');
    host.testSetSettled(async () => ({ value: 'yes', reason: 'group_settled' }));
    host.testNotifyIdle('session-a' as SessionId);
    await vi.advanceTimersByTimeAsync(1);
    const backend = await createSessionBackend(host.testDocument);
    expect(await backend.getMessageQueue()).toHaveLength(0);
    expect(host.ledger.receipt(mergeReceipt.id)).toMatchObject({
      state: 'blocked',
      reason: 'guard:delivery_ci_pending',
    });
    expect(meta.autoDelivery).toMatchObject({ state: 'ci', prUrl });

    // 2. Fresh observation shows same head1 with CI failed -> old merge supersedes and fix_ci dispatches instead.
    await observe('f');
    await host.wake();
    await vi.advanceTimersByTimeAsync(1);
    expect(host.ledger.receipt(mergeReceipt.id)).toMatchObject({
      state: 'superseded',
      reason: 'guard:delivery_pr_changed',
    });
    await vi.advanceTimersByTimeAsync(1);
    const queue = await backend.getMessageQueue();
    expect(queue).toHaveLength(1);
    expect(queue[0]?.task).not.toContain('Merge');
    expect(meta.autoDelivery).toMatchObject({ state: 'fix', prUrl });
  });
  it('re-issues merge for the same head when an unsent merge was superseded by a temporary block or failed CI rerun', async () => {
    vi.useFakeTimers();
    const prUrl = 'https://github.com/owner/project/pull/89';
    const head1 = 'e'.repeat(40);
    const meta = {
      id: 'session-a',
      machineId: 'machine',
      userId: 'user',
      cliType: 'builtin',
      agentType: 'antigravity',
      collaborationStopped: false,
      workspaceUnpushed: false,
      pullRequests: [{ url: prUrl, status: 'open' as const }],
      autoDelivery: undefined as Record<string, unknown> | null | undefined,
    };
    const host = await workspaceFixture(meta, undefined, undefined, undefined, 'plaintext', true);
    const observe = (ciState: 's' | 'f', mergeState: 'c' | 'b') =>
      host.recordObservations(
        meta as never,
        'owner/project',
        [
          {
            number: 89,
            url: prUrl,
            status: 'open',
            headSha: head1,
            ciState,
            mergeState,
            updatedAt: new Date(Date.now()).toISOString(),
          },
        ],
        Date.now()
      );

    // 1. PR is mergeable while agent is busy -> unsent merge waits on session_work_active.
    host.testSetSettled(async () => ({ value: 'no', reason: 'session_work_active' }));
    await observe('s', 'c');
    await host.command({
      type: 'configure',
      sessionId: 'session-a',
      settings: { autoDeliver: { fixCi: false, resolveConflicts: false, merge: true } },
    });
    await vi.advanceTimersByTimeAsync(1);
    const firstMerge = required(
      host.ledger.activities().find((receipt) => receipt.event.source === 'lody/auto-delivery')
    );

    // 2. Approval becomes required (`blocked`) before dispatch -> unsent merge supersedes without burning the head.
    await observe('s', 'b');
    host.testSetSettled(async () => ({ value: 'yes', reason: 'group_settled' }));
    host.testNotifyIdle('session-a' as SessionId);
    await vi.advanceTimersByTimeAsync(1);
    const backend = await createSessionBackend(host.testDocument);
    expect(await backend.getMessageQueue()).toHaveLength(0);
    expect(host.ledger.receipt(firstMerge.id)).toMatchObject({
      state: 'superseded',
      reason: 'guard:delivery_pr_changed',
    });
    expect(meta.autoDelivery).toMatchObject({ state: 'stalled', reason: 'merge_blocked', prUrl });

    // 3. Reviewer approves the same head -> fresh merge step dispatches (does NOT stall as merge_failed).
    await observe('s', 'c');
    await host.wake();
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await backend.getMessageQueue()).toHaveLength(1);
    expect(meta.autoDelivery).toMatchObject({ state: 'merge', prUrl });
  });
  it('enables recovery for the current confirmed failure without replaying a later input', async () => {
    const meta = {
      id: 'session-a',
      machineId: 'machine',
      userId: 'user',
      collaborationStopped: false,
      latestUserMsgId: 'input',
    };
    const host = await workspaceFixture(meta);
    const work = {
      id: 'work',
      ownerUserId: 'user',
      updatedAt: 100,
      sessionId: 'session-a',
      turnId: 'input',
      nativeSessionId: 'native',
      bindingId: 'binding',
      fingerprint: 'fingerprint',
      inputRef: 'input',
      confirmedBoundary: 'assistant',
      unresolvedEffects: false,
      release: 'released' as const,
      state: 'blocked_on_capacity' as const,
      attempts: 0,
    };
    host.ledger.recordWork(work, {
      id: 'work',
      source: 'session/session-a',
      type: 'provider.quota.exhausted',
      version: 1,
      subject: 'work',
      observedAt: 100,
      scope: { workspaceId: 'workspace', sessionId: 'session-a' },
      data: { workId: 'work', bindingId: 'binding' },
      provenance: 'callback',
      completeness: 'observed',
      depth: 0,
    });
    await host.command({
      type: 'configure',
      sessionId: 'session-a',
      settings: { recoverCapacity: true },
    });
    const activated = host.ledger
      .sessionEvents('session-a', 0, 100)
      .filter((event) => event.type === 'provider.quota.exhausted');
    expect(activated).toHaveLength(2);
    await host.command({
      type: 'configure',
      sessionId: 'session-a',
      settings: { recoverCapacity: true },
    });
    expect(
      host.ledger
        .sessionEvents('session-a', 0, 100)
        .filter((event) => event.type === 'provider.quota.exhausted')
    ).toHaveLength(2);
  });
  it('returns every remote wait in encrypted pages even with long reasons', async () => {
    const host = await workspaceFixture(undefined, undefined, async () => ({
      requesterUserId: 'user',
      expiresAt: Date.now() + 60_000,
    }));
    if (!host.remoteControlNonce) throw new Error('missing remote nonce');
    const ids = new Set<string>();
    for (let index = 0; index < 15; index++) {
      ids.add(
        host.ledger.registerWait(
          {
            program: `() => ${index} === -1`,
            key: `w${index}`,
            intervalMs: 1000,
            reason: '\u0000'.repeat(2000),
          },
          'session-a',
          'user',
          index
        ).wait.id
      );
    }
    const recipient = await createRpcSecretRecipient();
    const received: string[] = [];
    let after: string | undefined;
    let pages = 0;
    do {
      const result = await host.remoteControl({
        sessionId: 'session-a',
        requesterUserId: 'user',
        responseKey: recipient.publicKey,
        operation: { type: 'list', ...(after ? { after } : {}) },
        proof: {
          runtimeNonce: host.remoteControlNonce,
          requestId: crypto.randomUUID(),
          requestToken: 'valid',
        },
      });
      if (result.type !== 'list') throw new Error('unexpected result');
      const ciphertext = await encryptRpcSecret(
        recipient.publicKey,
        JSON.stringify(result),
        'test',
        remoteAutomationSecretEnvelopeSchema
      );
      expect(
        JSON.parse(
          await recipient.decrypt(ciphertext, 'test', remoteAutomationSecretEnvelopeSchema)
        )
      ).toEqual(result);
      received.push(...result.waits.map((wait) => wait.id));
      after = result.next;
      pages++;
    } while (after);
    expect(pages).toBeGreaterThan(1);
    expect(new Set(received)).toEqual(ids);
    expect(received).toHaveLength(ids.size);
  });
  it('authorizes an exact remote Session operation and rejects replay or foreign cancellation', async () => {
    const claims: RemoteAutomationIntent[] = [];
    const host = await workspaceFixture(undefined, undefined, async ({ intent, requestToken }) => {
      if (requestToken !== 'valid') throw new Error('invalid proof');
      claims.push(intent);
      return { requesterUserId: 'user', expiresAt: Date.now() + 60_000 };
    });
    if (!host.remoteControlNonce) throw new Error('missing remote nonce');
    const proof = {
      runtimeNonce: host.remoteControlNonce,
      requestId: '91c6cc18-1685-4d18-965e-3e8f4769d068',
      requestToken: 'valid',
    };
    const input = {
      sessionId: 'session-a',
      requesterUserId: 'user',
      responseKey: (await createRpcSecretRecipient()).publicKey,
      operation: { type: 'configure' as const, settings: { recoverCapacity: true } },
      proof,
    };
    expect(await host.remoteControl(input)).toMatchObject({
      type: 'settings',
      settings: { recoverCapacity: true },
    });
    expect(claims[0]).toMatchObject({
      workspaceId: 'workspace',
      machineId: 'machine',
      sessionId: 'session-a',
      requesterUserId: 'user',
      operation: input.operation,
    });
    await expect(host.remoteControl(input)).rejects.toThrow('AUTOMATION_REQUEST_USED');
    const { wait: foreign } = host.ledger.registerWait(
      { program: '() => false', intervalMs: 1000 },
      'other-session',
      'user',
      1
    );
    await expect(
      host.remoteControl({
        ...input,
        operation: { type: 'cancel', id: foreign.id },
        proof: { ...proof, requestId: 'ebc3e567-5b01-4fe8-a88c-7a669dbfcd13' },
      })
    ).rejects.toThrow('AUTOMATION_NOT_FOUND');
    expect(host.ledger.wait(foreign.id)?.state).toBe('waiting');
    await expect(
      host.remoteControl({
        ...input,
        requesterUserId: 'other',
        proof: { ...proof, requestId: 'f81d700c-ac52-4f3e-87fd-f88ebf59f1d8' },
      })
    ).rejects.toThrow('AUTOMATION_PERMISSION_DENIED');
  });
  it('fails closed without a verifier', async () => {
    const unavailable = await workspaceFixture();
    expect(unavailable.remoteControlNonce).toBeUndefined();
    await expect(
      unavailable.remoteControl({
        sessionId: 'session-a',
        requesterUserId: 'user',
        responseKey: (await createRpcSecretRecipient()).publicKey,
        operation: { type: 'list' },
        proof: {
          runtimeNonce: 'f6a77337-2a71-410f-b5c1-0f3fe503481b',
          requestId: 'f81d700c-ac52-4f3e-87fd-f88ebf59f1d8',
          requestToken: 'valid',
        },
      })
    ).rejects.toThrow('AUTOMATION_REMOTE_AUTH_UNAVAILABLE');
  });
  it('lets a teammate who can edit the Session manage its automations remotely as the author', async () => {
    const host = await workspaceFixture(
      { id: 'session-a', machineId: 'machine', userId: 'teammate', collaborationStopped: false },
      undefined,
      async () => ({ requesterUserId: 'teammate', expiresAt: Date.now() + 60_000 })
    );
    host.testEditors.add('teammate');
    const nonce = host.remoteControlNonce;
    if (!nonce) throw new Error('missing remote nonce');
    const responseKey = (await createRpcSecretRecipient()).publicKey;
    const remote = (operation: RemoteAutomationOperation) =>
      host.remoteControl({
        sessionId: 'session-a',
        requesterUserId: 'teammate',
        responseKey,
        operation,
        proof: { runtimeNonce: nonce, requestId: crypto.randomUUID(), requestToken: 'valid' },
      });
    const { wait: ownerWait } = host.ledger.registerWait(
      { program: '() => false', intervalMs: 30_000 },
      'session-a',
      'user',
      1
    );
    expect(await remote({ type: 'configure', settings: { recoverCapacity: true } })).toMatchObject({
      type: 'settings',
      settings: { recoverCapacity: true },
    });
    expect(host.ledger.rules().find((rule) => rule.name === 'recover-capacity')).toMatchObject({
      ownerUserId: 'teammate',
    });
    expect(await remote({ type: 'list' })).toMatchObject({
      waits: [expect.objectContaining({ id: ownerWait.id })],
    });
    expect(await remote({ type: 'cancel', id: ownerWait.id })).toEqual({ type: 'cancel' });
    expect(host.ledger.wait(ownerWait.id)?.state).toBe('cancelled');
  });
  it('keeps a workspace member without edit access out of the Session automations', async () => {
    const host = await workspaceFixture(undefined, undefined, async () => ({
      requesterUserId: 'reader',
      expiresAt: Date.now() + 60_000,
    }));
    const nonce = host.remoteControlNonce;
    if (!nonce) throw new Error('missing remote nonce');
    const responseKey = (await createRpcSecretRecipient()).publicKey;
    const { wait: wait } = host.ledger.registerWait(
      { program: '() => false', intervalMs: 30_000 },
      'session-a',
      'user',
      1
    );
    for (const operation of [
      { type: 'list' },
      { type: 'configure', settings: { recoverCapacity: true } },
      { type: 'cancel', id: wait.id },
    ] satisfies RemoteAutomationOperation[]) {
      await expect(
        host.remoteControl({
          sessionId: 'session-a',
          requesterUserId: 'reader',
          responseKey,
          operation,
          proof: { runtimeNonce: nonce, requestId: crypto.randomUUID(), requestToken: 'valid' },
        })
      ).rejects.toThrow('AUTOMATION_PERMISSION_DENIED');
    }
    expect(host.ledger.rules().filter((rule) => rule.name === 'recover-capacity')).toEqual([]);
    expect(host.ledger.wait(wait.id)?.state).toBe('waiting');
  });
  it('rechecks the requester’s edit access after verification and admits a proof at most once', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const meta = {
      id: 'session-a',
      machineId: 'machine',
      userId: 'user',
      collaborationStopped: false,
    };
    const host = await workspaceFixture(meta, undefined, async () => {
      entered.resolve();
      await release.promise;
      return { requesterUserId: 'teammate', expiresAt: Date.now() + 60_000 };
    });
    host.testEditors.add('teammate');
    if (!host.remoteControlNonce) throw new Error('missing remote nonce');
    const input = {
      sessionId: 'session-a',
      requesterUserId: 'teammate',
      responseKey: (await createRpcSecretRecipient()).publicKey,
      operation: { type: 'configure' as const, settings: { recoverCapacity: true } },
      proof: {
        runtimeNonce: host.remoteControlNonce,
        requestId: 'c31fd4a3-b930-4920-865e-f6eebbd5ee8a',
        requestToken: 'valid',
      },
    };
    const first = host.remoteControl(input);
    const duplicate = host.remoteControl(input);
    await entered.promise;
    host.testEditors.delete('teammate');
    release.resolve();
    const results = await Promise.allSettled([first, duplicate]);
    expect(results.every((item) => item.status === 'rejected')).toBe(true);
    expect(host.ledger.rules().filter((rule) => rule.name === 'recover-capacity')).toEqual([]);
  });
  it('allows only one simultaneous use of a verified remote proof', async () => {
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let count = 0;
    const host = await workspaceFixture(undefined, undefined, async () => {
      count += 1;
      if (count === 2) ready.resolve();
      await release.promise;
      return { requesterUserId: 'user', expiresAt: Date.now() + 60_000 };
    });
    if (!host.remoteControlNonce) throw new Error('missing remote nonce');
    const input = {
      sessionId: 'session-a',
      requesterUserId: 'user',
      responseKey: (await createRpcSecretRecipient()).publicKey,
      operation: { type: 'configure' as const, settings: { recoverCapacity: true } },
      proof: {
        runtimeNonce: host.remoteControlNonce,
        requestId: '15fb0a07-8fc5-471f-a7f2-66f6044ee419',
        requestToken: 'valid',
      },
    };
    const results = Promise.allSettled([host.remoteControl(input), host.remoteControl(input)]);
    await ready.promise;
    release.resolve();
    expect((await results).map((result) => result.status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ]);
    expect(await host.command({ type: 'settings', sessionId: 'session-a' })).toMatchObject({
      recoverCapacity: true,
    });
  });
  it('reports detected compact facts on settings and configure responses', async () => {
    const host = await workspaceFixture({
      id: 'session-a',
      machineId: 'machine',
      userId: 'user',
      collaborationStopped: false,
      agentConfigId: 'config',
      contextWindowUsage: { used: 120_000, size: 200_000 },
    });
    host.testSetAcpCapabilities({ availableCommands: [{ name: '/compact' }] });
    host.ledger.publish({
      id: 'event-1',
      source: 'session/session-a',
      type: 'session.turn.finalized',
      version: 1,
      subject: 'turn-1',
      observedAt: 1_000_000,
      scope: { workspaceId: 'workspace', sessionId: 'session-a' },
      data: {
        turnId: 'turn-1',
        outcome: 'completed',
        released: true,
        finalized: true,
        context: { used: 110_000, size: 200_000 },
        promptCache: {
          retention: 'short',
          ttlMs: 300_000,
          warm: true,
          lastSettledAtUnixMs: 1_000_000,
          expiresAtUnixMs: 1_300_000,
          compactedSince: false,
        },
      },
      provenance: 'callback',
      completeness: 'observed',
      depth: 0,
    });
    expect(await host.command({ type: 'settings', sessionId: 'session-a' })).toMatchObject({
      compactWhenIdleDetection: {
        nativeCompact: 'supported',
        context: { used: 120_000, size: 200_000 },
        promptCache: { ttlMs: 300_000, warm: true, observedAt: 1_000_000 },
      },
    });
    expect(
      await host.command({
        type: 'configure',
        sessionId: 'session-a',
        settings: {
          compactWhenIdle: { contextTokens: 160_000, cacheTtlMs: 300_000, leadTimeMs: 60_000 },
        },
      })
    ).toMatchObject({
      compactWhenIdle: { contextTokens: 160_000, cacheTtlMs: 300_000, leadTimeMs: 60_000 },
      compactWhenIdleDetection: {
        nativeCompact: 'supported',
        promptCache: { ttlMs: 300_000, observedAt: 1_000_000 },
      },
    });
  });
  it('rejects a proof when the response recipient is substituted', async () => {
    const original = (await createRpcSecretRecipient()).publicKey;
    const replacement = (await createRpcSecretRecipient()).publicKey;
    const host = await workspaceFixture(undefined, undefined, async ({ intent }) => {
      if (JSON.stringify(intent.responseKey) !== JSON.stringify(original))
        throw new Error('invalid proof');
      return { requesterUserId: 'user', expiresAt: Date.now() + 60_000 };
    });
    if (!host.remoteControlNonce) throw new Error('missing remote nonce');
    await expect(
      host.remoteControl({
        sessionId: 'session-a',
        requesterUserId: 'user',
        responseKey: replacement,
        operation: { type: 'list' },
        proof: {
          runtimeNonce: host.remoteControlNonce,
          requestId: '15fb0a07-8fc5-471f-a7f2-66f6044ee419',
          requestToken: 'valid',
        },
      })
    ).rejects.toThrow('invalid proof');
  });
  it('delivers the persisted match after its event leaves the window and the owner restarts', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const meta = {
      id: 'session-a',
      machineId: 'machine',
      userId: 'user',
      collaborationStopped: true,
      cliType: 'builtin',
      agentType: 'synthetic',
    };
    const host = await workspaceFixture(meta);
    const event = {
      id: 'build',
      source: 'test/build',
      type: 'build.result',
      version: 1,
      subject: 'build',
      observedAt: Date.now(),
      scope: { workspaceId: 'workspace', sessionId: 'session-a' },
      data: { status: 'ready', failedTests: 0, build: 'original' },
      provenance: 'callback' as const,
      completeness: 'observed' as const,
      depth: 0,
    };
    host.ledger.publish(event);
    const { wait: wait } = host.ledger.registerWait(
      {
        program: `async ({ctx}) => {
      const {value} = await ctx.read('events', {limit: 50});
      const build = value.find(event => event.type === 'build.result' && event.data.status === 'ready');
      return build ? {resumeText: 'Original build completed', payload: build.data} : false;
    }`,
        intervalMs: 1000,
      },
      'session-a',
      'user',
      Date.now()
    );
    await host.wake();
    await vi.advanceTimersByTimeAsync(1000);
    const matched = host.ledger.wait(wait.id);
    expect(matched).toMatchObject({
      state: 'matched',
      result: { resumeText: 'Original build completed', payload: event.data },
    });
    const invocationId = matched?.invocationId;
    if (!invocationId) throw new Error('missing continuation');
    expect(host.ledger.receipt(invocationId)).toMatchObject({
      state: 'blocked',
      reason: 'target_stopped',
    });
    for (let i = 0; i < 51; i++)
      host.ledger.publish({
        ...event,
        id: `other-${i}`,
        type: 'build.other',
        subject: `other-${i}`,
      });
    expect(host.ledger.sessionEvents('session-a', 0, 50).some((item) => item.id === event.id)).toBe(
      false
    );
    await host.dispose();
    owners.splice(owners.indexOf(host), 1);
    meta.collaborationStopped = false;
    const restarted = await workspaceFixture(meta, host.testRoot);
    await restarted.wake();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(restarted.ledger.wait(wait.id)).toMatchObject({
      state: 'matched',
      invocationId,
      result: { payload: event.data },
    });
    expect(restarted.ledger.receipt(invocationId)).toMatchObject({ state: 'queued', attempts: 1 });
    const queue = await (await createSessionBackend(restarted.testDocument)).getMessageQueue();
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ operationId: invocationId });
    expect(queue[0]?.task).toContain('Original build completed');
    expect(queue[0]?.task).toContain('"build":"original"');
    expect(meta).toMatchObject({
      messageQueueUpdateVersion: {
        updatedAt: expect.any(Number),
        frontiers: expect.any(Array),
      },
    });
  });
  it('keeps Stop out of condition errors and retains one blocked continuation until cancel', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const meta = {
      id: 'session-a',
      machineId: 'machine',
      userId: 'user',
      collaborationStopped: false,
    };
    const host = await workspaceFixture(meta);
    const { wait: wait } = host.ledger.registerWait(
      {
        program: `async ({ctx}) => {
        const {value} = await ctx.read('session');
        return value.stopped ? false : {resumeText: 'Continue'};
      }`,
        intervalMs: 1000,
      },
      'session-a',
      'user',
      Date.now()
    );
    meta.collaborationStopped = true;
    await host.wake();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(host.ledger.wait(wait.id)).toMatchObject({ state: 'waiting', consecutiveErrors: 0 });
    expect(host.ledger.wait(wait.id)?.checks).toBeGreaterThanOrEqual(5);

    const { wait: ready } = host.ledger.registerWait(
      {
        program: `async ({ctx}) => {
        await ctx.read('session');
        return {resumeText: 'Ready while stopped'};
      }`,
        intervalMs: 1000,
      },
      'session-a',
      'user',
      Date.now()
    );
    await host.wake();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await host.command({ type: 'show', id: ready.id })).toMatchObject({
      state: 'matched',
      consecutiveErrors: 0,
      continuation: { state: 'blocked', reason: 'target_stopped' },
    });
    await vi.advanceTimersByTimeAsync(90_000);
    expect(host.ledger.activities()).toHaveLength(1);
    expect(host.ledger.activities()[0]).toMatchObject({ state: 'blocked', attempts: 0 });
    expect(meta.collaborationStopped).toBe(true);
    await host.command({ type: 'cancel', id: ready.id });
    meta.collaborationStopped = false;
    await host.wake();
    await vi.advanceTimersByTimeAsync(1000);
    expect(host.ledger.wait(ready.id)?.state).toBe('cancelled');
    expect(host.ledger.wait(wait.id)?.consecutiveErrors).toBe(0);
  });
  it('cancels a queued continuation whose authorization is durably revoked', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const meta = {
      id: 'session-a',
      machineId: 'machine',
      userId: 'user',
      collaborationStopped: false,
    };
    const host = await workspaceFixture(meta);
    const invocation: AutomationInvocation = {
      target: { kind: 'existing', sessionId: 'session-a', onUnavailable: 'blocked' },
      input: { kind: 'external_event', ref: 'event' },
      ifBusy: 'enqueue',
    };
    const draft: AutomationRuleDraft = {
      id: 'rule',
      name: 'resume',
      scope: { workspaceId: 'workspace' },
      selector: { types: ['test.event'] },
      enabled: true,
      handler: { kind: 'agent', invocation },
      grants: {
        actions: ['agent.invoke'],
        sessionIds: ['session-a'],
        agentRoleIds: [],
        bindingIds: [],
        allowLinkedSession: false,
        allowCapacityAttempt: false,
      },
      budget: { maxActionsPerEvent: 10, maxInvocationsPerCorrelation: 2, maxDepth: 4 },
    };
    const rule = host.ledger.upsert(draft, 'user', Date.now());
    host.ledger.publish({
      id: 'e1',
      source: 'test',
      type: 'test.event',
      version: 1,
      subject: 'subject',
      observedAt: Date.now(),
      scope: { workspaceId: 'workspace', sessionId: 'session-a' },
      data: {},
      provenance: 'poll',
      completeness: 'observed',
      depth: 0,
    });
    const receipt = host.ledger.accept(
      required(host.ledger.deliveries()[0]),
      { key: 'step', action: { kind: 'agent.invoke', parameters: invocation } },
      Date.now()
    );
    host.ledger.update(receipt.id, 'accepted', { state: 'queued' }, Date.now());
    await host.testDocument.pushMessageQueue({
      task: 'resume',
      userId: 'user',
      userTurnId: receipt.turnId,
      operationId: receipt.id,
      timestamp: new Date().toISOString(),
      isEditing: false,
      editingStartedAt: undefined,
      project: undefined,
    });
    meta.collaborationStopped = true;
    await host.wake();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(host.ledger.receipt(receipt.id)).toMatchObject({ state: 'queued' });
    host.ledger.upsert({ ...draft, enabled: false }, 'user', Date.now(), rule.revision);
    await host.wake();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(host.ledger.receipt(receipt.id)).toMatchObject({
      state: 'cancelled',
      reason: 'authorization_revoked',
    });
    const queue = await (await createSessionBackend(host.testDocument)).getMessageQueue();
    expect(queue).toHaveLength(0);
  });
  it('supersedes a queued continuation whose admission guard went stale', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const host = await workspaceFixture({
      id: 'session-a',
      machineId: 'machine',
      userId: 'user',
      collaborationStopped: false,
    });
    const invocation: AutomationInvocation = {
      target: { kind: 'existing', sessionId: 'session-a', onUnavailable: 'blocked' },
      input: { kind: 'external_event', ref: 'event' },
      ifBusy: 'enqueue',
    };
    const draft: AutomationRuleDraft = {
      id: 'rule',
      name: 'deliver',
      scope: { workspaceId: 'workspace' },
      selector: { types: ['test.event'] },
      enabled: true,
      handler: { kind: 'agent', invocation },
      grants: {
        actions: ['agent.invoke'],
        sessionIds: ['session-a'],
        agentRoleIds: [],
        bindingIds: [],
        allowLinkedSession: false,
        allowCapacityAttempt: false,
      },
      budget: { maxActionsPerEvent: 10, maxInvocationsPerCorrelation: 2, maxDepth: 4 },
    };
    const rule = host.ledger.upsert(draft, 'user', Date.now());
    host.ledger.publish({
      id: 'e1',
      source: 'test',
      type: 'test.event',
      version: 1,
      subject: 'subject',
      observedAt: Date.now(),
      scope: { workspaceId: 'workspace', sessionId: 'session-a' },
      data: {},
      provenance: 'poll',
      completeness: 'observed',
      depth: 0,
    });
    const receipt = host.ledger.accept(
      required(host.ledger.deliveries()[0]),
      {
        key: 'step',
        guard: {
          kind: 'session.delivery.current',
          parameters: { sessionId: 'session-a', eventId: 'ev-stale' },
        },
        action: { kind: 'agent.invoke', parameters: invocation },
      },
      Date.now()
    );
    const origin = {
      invocationId: receipt.id,
      ruleId: rule.id,
      ruleRevision: rule.revision,
      eventRef: receipt.event.id,
      authorizationUserId: 'user',
    };
    host.ledger.update(
      receipt.id,
      'accepted',
      { state: 'queued', prepared: { kind: 'queue', config: { _lodyAutomation: origin } } },
      Date.now()
    );
    await host.testDocument.pushMessageQueue({
      task: 'deliver',
      userId: 'user',
      userTurnId: receipt.turnId,
      operationId: receipt.id,
      timestamp: new Date().toISOString(),
      isEditing: false,
      editingStartedAt: undefined,
      project: undefined,
    });
    expect(
      await host.testAdmission({
        sessionId: 'session-a' as SessionId,
        turnId: receipt.turnId,
        userId: 'user',
        origin,
      })
    ).toBe(false);
    await host.wake();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(host.ledger.receipt(receipt.id)).toMatchObject({
      state: 'superseded',
      reason: 'guard:delivery_step_replaced',
    });
    const queue = await (await createSessionBackend(host.testDocument)).getMessageQueue();
    expect(queue).toHaveLength(0);
  });
  it('manages an owned Session’s automations from another active Session', async () => {
    const host = await workspaceFixture({
      id: 'session-b',
      machineId: 'machine',
      userId: 'user',
      collaborationStopped: false,
    });
    const wait = (await host.command(
      { type: 'register', sessionId: 'session-b', program: '() => false', intervalMs: 30000 },
      'session-a'
    )) as { id: string; sessionId: string };
    expect(wait.sessionId).toBe('session-b');
    expect(await host.command({ type: 'list', sessionId: 'session-b' }, 'session-a')).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: wait.id })])
    );
    expect(await host.command({ type: 'show', id: wait.id }, 'session-a')).toMatchObject({
      sessionId: 'session-b',
    });
    await host.command(
      { type: 'configure', sessionId: 'session-b', settings: { archiveAfterMerge: true } },
      'session-a'
    );
    expect(
      await host.command({ type: 'settings', sessionId: 'session-b' }, 'session-a')
    ).toMatchObject({ archiveAfterMerge: true });
    expect(
      await host.command({ type: 'activities', sessionId: 'session-b' }, 'session-a')
    ).toMatchObject({ items: expect.any(Array) });
    await host.command({ type: 'cancel', id: wait.id }, 'session-a');
    expect(host.ledger.wait(wait.id)?.state).toBe('cancelled');
    await expect(host.command({ type: 'list' }, 'inactive-session')).rejects.toThrow(
      'AUTOMATION_ACTIVE_AUTHOR_REQUIRED'
    );
  });
  it('lets an Agent working for a teammate manage automations in a Session the teammate can edit', async () => {
    const host = await workspaceFixture({
      id: 'session-a',
      machineId: 'machine',
      userId: 'teammate',
      collaborationStopped: false,
    });
    host.testEditors.add('teammate');
    host.testAuthors.set('session-a', 'teammate');
    const wait = (await host.command(
      { type: 'register', program: '() => false', intervalMs: 30_000 },
      'session-a'
    )) as { id: string };
    expect(host.ledger.wait(wait.id)?.ownerUserId).toBe('teammate');
    expect(await host.command({ type: 'list', sessionId: 'session-a' }, 'session-a')).toEqual([
      expect.objectContaining({ id: wait.id }),
    ]);
    host.testEditors.delete('teammate');
    await expect(
      host.command({ type: 'list', sessionId: 'session-a' }, 'session-a')
    ).rejects.toThrow('AUTOMATION_PERMISSION_DENIED');
  });
  it('joins a failed command during shutdown without blocking unrelated resource cleanup', async () => {
    const host = await workspaceFixture();
    const command = host.command({ type: 'show', id: 'missing' });
    const disposal = host.dispose();
    const results = await Promise.allSettled([command, disposal]);
    expect(results[0]).toMatchObject({ status: 'rejected' });
    expect(results[1]).toEqual({ status: 'fulfilled', value: undefined });
  });
});

it('registers a condition with implicit Session identity and rejects invalid programs before persistence', async () => {
  const host = await workspaceFixture();
  await expect(
    host.command(
      { type: 'register', program: 'not valid JavaScript', intervalMs: 30000 },
      'session-a'
    )
  ).rejects.toThrow();
  expect(host.ledger.waits('user')).toEqual([]);
  const registered = await host.command(
    { type: 'register', program: 'async () => false', intervalMs: 30000 },
    'session-a'
  );
  expect(registered).toMatchObject({
    sessionId: 'session-a',
    workspaceId: 'workspace',
    state: 'waiting',
  });
  expect(
    await host.command(
      { type: 'register', program: 'async () => false', intervalMs: 30000 },
      'session-a'
    )
  ).toMatchObject({ id: host.ledger.waits('user')[0]?.id });
  expect(host.ledger.waits('user')).toHaveLength(1);
});

describe('Managed runs', () => {
  const gated = (release: string, exitCode: number) => ({
    command: process.execPath,
    args: [
      '-e',
      `const fs = require('node:fs'); process.stdout.write('started\\n'); const timer = setInterval(() => { if (fs.existsSync(process.argv[1])) { clearInterval(timer); process.stdout.write('finished\\n'); process.exit(${exitCode}); } }, 10);`,
      release,
    ],
  });
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it('keeps the Session unsettled while the command runs and resumes it with the exit facts', async () => {
    const meta = {
      id: 'session-a',
      machineId: 'machine',
      userId: 'user',
      collaborationStopped: false,
      cliType: 'builtin',
      agentType: 'synthetic',
    };
    const host = await workspaceFixture(meta);
    const release = path.join(host.testRoot, 'release');
    const run = (await host.command(
      { type: 'run', ...gated(release, 3), reason: 'Run the slow suite' },
      'session-a'
    )) as { id: string; run: { logPath: string } };
    expect(await host.command({ type: 'run', ...gated(release, 3) }, 'session-a')).toMatchObject({
      id: run.id,
    });
    await vi.waitFor(() => expect(host.ledger.wait(run.id)?.run?.pid).toBeTypeOf('number'));
    expect(host.ledger.wait(run.id)?.state).toMatch(/waiting|checking/);
    expect(host.ledger.hasSessionWork('session-a')).toBe(true);

    writeFileSync(release, '');
    await vi.waitFor(() => expect(host.ledger.wait(run.id)?.state).toBe('matched'));
    const matched = host.ledger.wait(run.id);
    expect(matched?.result?.resumeText).toContain('exited with code 3');
    expect(matched?.result?.resumeText).toContain(run.run.logPath);
    expect(matched?.result?.payload).toMatchObject({
      outcome: 'exited',
      exitCode: 3,
      signal: null,
      logPath: run.run.logPath,
      logTruncated: false,
      outputTail: 'started\nfinished\n',
    });
    expect(readFileSync(run.run.logPath, 'utf8')).toBe('started\nfinished\n');
    const invocationId = matched?.invocationId;
    if (!invocationId) throw new Error('missing continuation');
    await vi.waitFor(() =>
      expect(host.ledger.receipt(invocationId)?.state).toMatch(/queued|running|settled/)
    );
    const queue = await (await createSessionBackend(host.testDocument)).getMessageQueue();
    expect(queue[0]?.task).toContain('exited with code 3');
  });

  it('terminates the command on cancel', async () => {
    const host = await workspaceFixture();
    const run = (await host.command(
      { type: 'run', ...gated(path.join(host.testRoot, 'never'), 0) },
      'session-a'
    )) as { id: string };
    await vi.waitFor(() => expect(host.ledger.wait(run.id)?.run?.pid).toBeTypeOf('number'));
    const pid = host.ledger.wait(run.id)?.run?.pid ?? 0;
    expect(alive(pid)).toBe(true);
    await host.command({ type: 'cancel', id: run.id }, 'session-a');
    expect(host.ledger.wait(run.id)?.state).toBe('cancelled');
    expect(alive(pid)).toBe(false);
    expect(host.ledger.hasSessionWork('session-a')).toBe(false);
  });

  it('reports a run whose owner stopped as interrupted and never starts it again', async () => {
    const meta = {
      id: 'session-a',
      machineId: 'machine',
      userId: 'user',
      collaborationStopped: false,
    };
    const host = await workspaceFixture(meta);
    const run = (await host.command(
      { type: 'run', ...gated(path.join(host.testRoot, 'never'), 0) },
      'session-a'
    )) as { id: string; run: { logPath: string } };
    await vi.waitFor(() => expect(host.ledger.wait(run.id)?.run?.pid).toBeTypeOf('number'));
    await vi.waitFor(() => expect(readFileSync(run.run.logPath, 'utf8')).toBe('started\n'));
    const pid = host.ledger.wait(run.id)?.run?.pid ?? 0;
    await host.dispose();
    owners.splice(owners.indexOf(host), 1);
    expect(alive(pid)).toBe(false);

    const restarted = await workspaceFixture(meta, host.testRoot);
    await restarted.wake();
    await vi.waitFor(() => expect(restarted.ledger.wait(run.id)?.state).toBe('matched'));
    const matched = restarted.ledger.wait(run.id);
    expect(matched?.result?.resumeText).toContain('Lody did not run it again');
    expect(matched?.result?.payload).toMatchObject({ outcome: 'interrupted' });
    expect(readFileSync(run.run.logPath, 'utf8')).toBe('started\n');
  });

  it('reports a command that cannot start and rejects a working directory outside the Session', async () => {
    const host = await workspaceFixture();
    await expect(
      host.command({ type: 'run', command: process.execPath, cwd: '..' }, 'session-a')
    ).rejects.toThrow('AUTOMATION_EXEC_INVALID_CWD');
    const run = (await host.command(
      { type: 'run', command: path.join(host.testRoot, 'missing-binary') },
      'session-a'
    )) as { id: string };
    await vi.waitFor(() => expect(host.ledger.wait(run.id)?.state).toBe('matched'));
    expect(host.ledger.wait(run.id)?.result?.payload).toMatchObject({
      outcome: 'spawn_failed',
      exitCode: null,
    });
    expect(host.ledger.wait(run.id)?.result?.resumeText).toContain('could not start');
  });
});
