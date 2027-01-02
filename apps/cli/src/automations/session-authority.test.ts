import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Effect, Layer } from 'effect';
import { Automations, AutomationHost } from './runtime/engine';
import { evaluateAutomationProgram as evaluate } from './programs/codemode';
import { readAutomationContext } from './context/reads-legacy';
import { observePullRequests, pullRequestCheckpointId } from './sources/pull-requests';
import { observeWorkflows } from './sources/workflows';
import {
  getSessionRoomId,
  SessionStatusFactory,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { SessionDocument, type LoroDocumentManager } from '@/lib/loro/doc';
import {
  SessionAutomationAuthority,
  type AutomationSessionAdmission,
} from '@/session/session-automation-authority';
import { shouldWatchSession } from '@/session/session-dispatch-logic';
import type { SessionExecutionService } from '@/session/session-execution-service';
import type { Logger } from '@/utils/logger';
import { composeTestSessionDoc } from '../../tests/session-doc-fixture';
import type { Lody } from '@/lib/lody';
import type { AuthContext } from '@/lib/command-runtime';
import type { WorkspaceSummary } from '@/lib/workspace';
import { createSessionBackend } from '@/session/session-backend';
import { AutomationLedger } from './storage/ledger';
import { AutomationSessionActionsLegacy } from './actions/session-actions-legacy';
import { recheckReceipt } from './actions/authorization';
import { createAutomationWorkspaceLegacy } from './workspace-legacy';
import { configureSessionPolicies, internalPolicy } from './policies/session';
import type { AutomationReceipt } from '@lody/shared/automations';

function required<A>(value: A | undefined): A {
  if (value === undefined) throw new Error('Required value missing');
  return value;
}

function groupFixture() {
  const rootId = 'root' as SessionId;
  const childId = 'child' as SessionId;
  const meta = new Map<SessionId, SessionMeta>(
    [rootId, childId].map((id) => [
      id,
      {
        id,
        machineId: 'machine',
        userId: 'user',
        cliType: 'builtin',
        agentType: 'synthetic',
        status: SessionStatusFactory.idle(),
        isArchived: false,
        ...(id === childId ? { parentSessionId: rootId } : {}),
      } as SessionMeta,
    ])
  );
  const barriers = new Set<SessionId>();
  const activeGoals = new Set<SessionId>();
  const editors = new Set(['user']);
  const writes: string[] = [];
  let failRootWrite = false;
  let listDocCalls = 0;
  let beforeListDoc: ((call: number) => void) | undefined;
  let afterUpsertDocMeta: ((id: SessionId) => void) | undefined;
  const repo = {
    listDoc: async () => {
      listDocCalls += 1;
      beforeListDoc?.(listDocCalls);
      return [...meta.values()].map((value) => ({
        docId: getSessionRoomId(value.id),
        meta: value,
      }));
    },
    getDocMeta: async (room: string) => {
      const value = [...meta.values()].find((row) => getSessionRoomId(row.id) === room);
      return value ? { meta: value } : undefined;
    },
    upsertDocMeta: async (room: string, patch: Partial<SessionMeta>) => {
      const value = [...meta.values()].find((row) => getSessionRoomId(row.id) === room);
      if (!value) throw new Error('missing fixture session');
      if (failRootWrite && value.id === rootId) throw new Error('root persistence failed');
      meta.set(value.id, { ...value, ...patch });
      writes.push(value.id);
      afterUpsertDocMeta?.(value.id);
    },
    flush: async () => {},
  };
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
  const docs = new Map<SessionId, SessionDocument>();
  const manager = {
    repo,
    isEncryptedWorkspace: () => false,
    isSessionDocCleaning: () => false,
    signMachineInput: async () => undefined,
    getAcpCapabilities: async () => ({
      availableCommands: [{ name: 'compact', description: 'Compact', kind: 'command' }],
    }),
    readSessionDocTransiently: async (
      id: SessionId,
      read: (doc: SessionDocument) => Promise<unknown>
    ) => read(await manager.getOrCreateSessionDoc(id)),
    getOrCreateSessionDoc: async (id: SessionId) => {
      let doc = docs.get(id);
      if (!doc) {
        doc = new SessionDocument(repo as never, id, async () => {}, logger);
        composeTestSessionDoc(doc);
        docs.set(id, doc);
      }
      return doc;
    },
  } as unknown as LoroDocumentManager;
  let admit: ((args: AutomationSessionAdmission) => Promise<boolean>) | undefined;
  const authority = new SessionAutomationAuthority({
    manager,
    machineId: 'machine',
    execution: {
      setAutomationObservations: noop,
      setAutomationAdmission: (check: typeof admit) => {
        admit = check;
      },
      acceptAutomationInput: async (args: {
        sessionId: SessionId;
        turnId: string;
        userId: string;
        config: { _lodyAutomation?: AutomationSessionAdmission['origin'] };
      }) => {
        const origin = args.config._lodyAutomation;
        return admit ? !!origin && admit({ ...args, origin }) : true;
      },
      automationInputDisposition: () => 'unsubmitted',
      hasBlockedAutomationExecution: () => false,
      getExecutionSnapshot: (id: SessionId) => ({ hasRewriteBarrier: barriers.has(id) }),
      guardAutomationAction: async (
        _ids: SessionId[],
        _user: string,
        body: () => Promise<unknown>
      ) => body(),
      tryAcquireSessionRewriteBarrier: (id: SessionId) => {
        if (barriers.has(id)) return undefined;
        barriers.add(id);
        return () => {
          barriers.delete(id);
        };
      },
    } as unknown as SessionExecutionService,
    hasOtherWork: () => false,
    hasOtherWorkExcluding: () => false,
    hasGoal: async (id) => activeGoals.has(id),
    nativeActivity: () => 'idle',
    author: () => 'user',
    canEdit: async (_sessionId, userId) => (editors.has(userId) ? 'yes' : 'no'),
  });
  return {
    rootId,
    childId,
    authority,
    editors,
    manager,
    logger,
    meta,
    writes,
    barriers,
    activeGoals,
    failRoot: (value: boolean) => {
      failRootWrite = value;
    },
    beforeListDoc: (hook: ((call: number) => void) | undefined) => {
      beforeListDoc = hook;
    },
    afterUpsertDocMeta: (hook: ((id: SessionId) => void) | undefined) => {
      afterUpsertDocMeta = hook;
    },
  };
}
const evaluateAutomationProgram = (
  program: string,
  context: import('@lody/shared/automations').AutomationProgramContext,
  read: (
    input: import('@lody/shared/automations').AutomationReadRequest
  ) => Promise<import('@lody/shared/automations').AutomationReadResponse>
) => Effect.runPromise(evaluate(program, context, (input) => Effect.tryPromise(() => read(input))));

const allowed = async () => ({ value: 'yes' as const, reason: 'current' });

describe('Automation Session authority', () => {
  it('queues Auto delivery after the shared tab settles even with an opened remote Session', async () => {
    const f = groupFixture();
    const prUrl = 'https://github.com/owner/repo/pull/1';
    const meta = {
      ...required(f.meta.get(f.rootId)),
      pullRequests: [{ url: prUrl, status: 'open' as const }],
    };
    f.meta.set(f.rootId, meta);
    const remoteId = 'remote-research' as SessionId;
    f.meta.set(remoteId, {
      ...required(f.meta.get(f.childId)),
      id: remoteId,
      machineId: 'remote-machine' as SessionMeta['machineId'],
      parentSessionId: undefined,
      openedBySessionId: f.rootId,
    });
    f.barriers.add(f.childId);
    const dataDir = mkdtempSync(join(tmpdir(), 'lody-auto-delivery-'));
    vi.useFakeTimers();
    vi.stubEnv('LODY_DATA_DIR', dataDir);
    let host: Awaited<ReturnType<typeof createAutomationWorkspaceLegacy>> | undefined;
    try {
      host = await createAutomationWorkspaceLegacy({
        lody: {
          documentManager: f.manager,
          getAutomationSessionAuthority: () => f.authority,
          hasAutomationSessionWork: () => false,
        } as unknown as Lody,
        auth: { userId: 'user', machineId: 'machine' } as AuthContext,
        workspace: { id: 'workspace', contentMode: 'plaintext' } as WorkspaceSummary,
        logger: f.logger,
      });
      await host.recordObservations(
        meta,
        'owner/repo',
        [
          {
            number: 1,
            url: prUrl,
            status: 'open',
            headSha: 'a'.repeat(40),
            headRefName: 'feature',
            ciState: 'f',
            mergeState: null,
            updatedAt: new Date(Date.now()).toISOString(),
          },
        ],
        Date.now()
      );
      await host.command({
        type: 'configure',
        sessionId: f.rootId,
        settings: { autoDeliver: { fixCi: true, resolveConflicts: false, merge: false } },
      });
      await vi.advanceTimersByTimeAsync(1);
      const receipt = required(
        host.ledger.activities().find((activity) => activity.event.source === 'lody/auto-delivery')
      );
      const backend = await createSessionBackend(await f.manager.getOrCreateSessionDoc(f.rootId));
      expect(host.ledger.receipt(receipt.id)).toMatchObject({
        state: 'blocked',
        reason: 'session_work_active',
      });
      expect(await backend.getMessageQueue()).toEqual([]);

      f.barriers.delete(f.childId);
      expect(await f.authority.settled(f.rootId, 'user', receipt.id)).toMatchObject({
        value: 'unknown',
        reason: 'owner_unavailable',
      });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await backend.getMessageQueue()).toMatchObject([{ operationId: receipt.id }]);
      expect(host.ledger.receipt(receipt.id)).toMatchObject({ state: 'queued' });
    } finally {
      await host?.dispose();
      vi.unstubAllEnvs();
      vi.useRealTimers();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('scopes pull-request observations per member so a child Tab archives itself after merge', async () => {
    const f = groupFixture();
    const prUrl = 'https://github.com/owner/repo/pull/1';
    const rootMeta = {
      ...required(f.meta.get(f.rootId)),
      pullRequests: [{ url: prUrl, status: 'open' as const }],
    };
    f.meta.set(f.rootId, rootMeta);
    const dataDir = mkdtempSync(join(tmpdir(), 'lody-archive-tab-'));
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    vi.stubEnv('LODY_DATA_DIR', dataDir);
    let host: Awaited<ReturnType<typeof createAutomationWorkspaceLegacy>> | undefined;
    try {
      host = await createAutomationWorkspaceLegacy({
        lody: {
          documentManager: f.manager,
          getAutomationSessionAuthority: () => f.authority,
          hasAutomationSessionWork: () => false,
        } as unknown as Lody,
        auth: { userId: 'user', machineId: 'machine' } as AuthContext,
        workspace: { id: 'workspace', contentMode: 'plaintext' } as WorkspaceSummary,
        logger: f.logger,
      });
      const observe = (status: 'open' | 'merged', updatedAt: string, observedAt: number) =>
        host!.recordObservations(
          rootMeta,
          'owner/repo',
          [
            {
              number: 1,
              url: prUrl,
              status,
              headSha: 'a'.repeat(40),
              headRefName: 'feature',
              ciState: 's',
              mergeState: 'c',
              updatedAt,
            },
          ],
          observedAt,
          [rootMeta, required(f.meta.get(f.childId))]
        );
      await observe('open', '2026-01-01T00:00:00Z', 99_000);
      expect(host.ledger.checkpoint(pullRequestCheckpointId(f.childId, prUrl))?.data.status).toBe(
        'open'
      );
      expect(host.ledger.checkpoint(pullRequestCheckpointId(f.rootId, prUrl))?.data.status).toBe(
        'open'
      );

      await host.command({
        type: 'configure',
        sessionId: f.childId,
        settings: { archiveAfterMerge: true },
      });
      rootMeta.pullRequests = [{ url: prUrl, status: 'merged' as const }];
      await observe('merged', '2026-01-01T00:01:00Z', 100_000);
      await vi.advanceTimersByTimeAsync(1);

      expect(f.meta.get(f.childId)?.isArchived).toBe(true);
      expect(f.meta.get(f.rootId)?.isArchived).toBe(false);
      expect(f.writes).toEqual([f.childId]);
      expect(host.ledger.activities()).toEqual([
        expect.objectContaining({
          state: 'settled',
          reason: 'session_archived',
          intent: expect.objectContaining({
            action: expect.objectContaining({ kind: 'session.archive' }),
          }),
        }),
      ]);
    } finally {
      await host?.dispose();
      vi.unstubAllEnvs();
      vi.useRealTimers();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('reads owner pull-request facts for Auto delivery enabled on a child Tab', async () => {
    const f = groupFixture();
    const prUrl = 'https://github.com/owner/repo/pull/1';
    const rootMeta = {
      ...required(f.meta.get(f.rootId)),
      pullRequests: [{ url: prUrl, status: 'open' as const }],
    };
    f.meta.set(f.rootId, rootMeta);
    const dataDir = mkdtempSync(join(tmpdir(), 'lody-delivery-tab-'));
    vi.useFakeTimers();
    vi.stubEnv('LODY_DATA_DIR', dataDir);
    let host: Awaited<ReturnType<typeof createAutomationWorkspaceLegacy>> | undefined;
    try {
      host = await createAutomationWorkspaceLegacy({
        lody: {
          documentManager: f.manager,
          getAutomationSessionAuthority: () => f.authority,
          hasAutomationSessionWork: () => false,
        } as unknown as Lody,
        auth: { userId: 'user', machineId: 'machine' } as AuthContext,
        workspace: { id: 'workspace', contentMode: 'plaintext' } as WorkspaceSummary,
        logger: f.logger,
      });
      await host.recordObservations(
        rootMeta,
        'owner/repo',
        [
          {
            number: 1,
            url: prUrl,
            status: 'open',
            headSha: 'a'.repeat(40),
            headRefName: 'feature',
            ciState: 'f',
            mergeState: null,
            updatedAt: new Date(Date.now()).toISOString(),
          },
        ],
        Date.now(),
        [rootMeta, required(f.meta.get(f.childId))]
      );
      await host.command({
        type: 'configure',
        sessionId: f.childId,
        settings: { autoDeliver: { fixCi: true, resolveConflicts: false, merge: false } },
      });
      await vi.advanceTimersByTimeAsync(1);

      const receipt = required(
        host.ledger.activities().find((activity) => activity.event.source === 'lody/auto-delivery')
      );
      expect(receipt.intent.action).toMatchObject({
        kind: 'agent.invoke',
        parameters: { target: { kind: 'existing', sessionId: f.childId } },
      });
      await vi.advanceTimersByTimeAsync(15_000);
      const backend = await createSessionBackend(await f.manager.getOrCreateSessionDoc(f.childId));
      expect(await backend.getMessageQueue()).toMatchObject([{ operationId: receipt.id }]);
      expect(host.ledger.receipt(receipt.id)).toMatchObject({ state: 'queued' });
    } finally {
      await host?.dispose();
      vi.unstubAllEnvs();
      vi.useRealTimers();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it.each([false, true])(
    'activates an idle unwatched session after queue signal persistence failure: %s',
    async (failSignal) => {
      const f = groupFixture();
      const ledger = new AutomationLedger({ kind: 'memory' }, 'workspace', 'machine');
      const isWatched = () => {
        const meta = f.meta.get(f.rootId);
        if (!meta) throw new Error('missing session metadata');
        return shouldWatchSession({
          meta,
          hasUnprocessedCancelRequest: false,
          hasRpcTurnOffer: false,
          hasAccessRetry: false,
        });
      };
      try {
        const { wait: wait } = ledger.registerWait(
          { program: '() => false', intervalMs: 1000 },
          f.rootId,
          'user',
          1
        );
        const checking = ledger.updateWait(wait.id, 'waiting', { state: 'checking', checks: 1 }, 2);
        if (!checking) throw new Error('missing checking wait');
        const matched = ledger.finishWait(checking, { resumeText: 'Continue the task' }, 3);
        const receipt = matched?.invocationId ? ledger.receipt(matched.invocationId) : undefined;
        if (!receipt) throw new Error('missing continuation receipt');
        const adapter = new AutomationSessionActionsLegacy({
          lody: {
            documentManager: f.manager,
            getAutomationSessionAuthority: () => f.authority,
            hasAutomationSessionWork: () => false,
          } as unknown as Lody,
          auth: { userId: 'user', machineId: 'machine' } as AuthContext,
          workspace: { id: 'workspace' } as WorkspaceSummary,
          ledger,
          admission: allowed,
          capacity: allowed,
        });
        const prepared = ledger.update(
          receipt.id,
          receipt.state,
          await adapter.prepare(receipt),
          4
        );
        if (!prepared) throw new Error('missing prepared continuation');
        const submitting = ledger.update(prepared.id, prepared.state, { state: 'submitting' }, 5);
        if (!submitting) throw new Error('missing submission fence');
        expect(isWatched()).toBe(false);
        const backend = await createSessionBackend(await f.manager.getOrCreateSessionDoc(f.rootId));
        if (failSignal) {
          f.failRoot(true);
          await expect(adapter.submit(submitting)).rejects.toThrow('root persistence failed');
          expect(isWatched()).toBe(false);
          expect(f.writes).toEqual([]);
          f.failRoot(false);
        } else {
          expect(await adapter.submit(submitting)).toEqual({ state: 'queued' });
        }
        const queued = await backend.getMessageQueue();
        expect(queued).toMatchObject([{ operationId: receipt.id, userTurnId: receipt.turnId }]);
        expect(queued[0]?.task).toContain('automation wake');
        const facts: unknown = JSON.parse(queued[0]?.task.split('\n\n')[0] ?? '');
        expect(facts).toMatchObject({
          checks: 1,
          matchedOnFirstCheck: true,
          chainDepth: 1,
          chainDepthLimit: 16,
        });
        expect(queued[0]?.task.endsWith('Continue the task')).toBe(true);
        expect(queued).toHaveLength(1);
        expect(await adapter.reconcile(submitting)).toEqual({ state: 'queued' });
        expect(await backend.getMessageQueue()).toEqual(queued);
        // Once the idle room is unsubscribed, only a metadata write can wake its watcher.
        expect(f.writes).toContain(f.rootId);
        expect(isWatched()).toBe(true);
      } finally {
        ledger.close();
      }
    }
  );

  it('delivers a teammate’s continuation only while the teammate can still edit the Session', async () => {
    const f = groupFixture();
    f.editors.add('teammate');
    const ledger = new AutomationLedger({ kind: 'memory' }, 'workspace', 'machine');
    try {
      const adapter = new AutomationSessionActionsLegacy({
        lody: {
          documentManager: f.manager,
          getAutomationSessionAuthority: () => f.authority,
          hasAutomationSessionWork: () => false,
        } as unknown as Lody,
        auth: { userId: 'user', machineId: 'machine' } as AuthContext,
        workspace: { id: 'workspace' } as WorkspaceSummary,
        ledger,
        admission: allowed,
        capacity: allowed,
      });
      const { wait: wait } = ledger.registerWait(
        { program: '() => false', intervalMs: 1000 },
        f.rootId,
        'teammate',
        1
      );
      ledger.updateWait(wait.id, 'waiting', { state: 'checking' }, 2);
      const matched = ledger.finishWait(wait, { resumeText: 'Continue the task' }, 3);
      const receipt = matched?.invocationId ? ledger.receipt(matched.invocationId) : undefined;
      if (!receipt) throw new Error('missing continuation receipt');
      expect(await adapter.authorize(receipt)).toMatchObject({ value: 'yes' });
      f.editors.delete('teammate');
      expect(await adapter.authorize(receipt)).toMatchObject({
        value: 'no',
        reason: 'target_permission_revoked',
      });
    } finally {
      ledger.close();
    }
  });

  it('lets a teammate’s wait read the Session it can edit', async () => {
    const f = groupFixture();
    f.editors.add('teammate');
    const ledger = new AutomationLedger({ kind: 'memory' }, 'workspace', 'machine');
    try {
      const { wait: wait } = ledger.registerWait(
        { program: '() => false', intervalMs: 1000 },
        f.rootId,
        'teammate',
        1
      );
      ledger.updateWait(wait.id, 'waiting', { state: 'checking' }, 2);
      expect(
        await readAutomationContext({
          ledger,
          manager: f.manager,
          authority: f.authority,
          wait,
          input: { resource: 'session', parameters: {} },
          now: 3,
        })
      ).toMatchObject({ value: { id: f.rootId } });
    } finally {
      ledger.close();
    }
  });

  it('holds Stop at admission and queues the original continuation once after restore', async () => {
    const f = groupFixture();
    const meta = f.meta.get(f.rootId);
    if (!meta) throw new Error('missing fixture');
    meta.collaborationStopped = true;
    const ledger = new AutomationLedger({ kind: 'memory' }, 'workspace', 'machine');
    const adapter = new AutomationSessionActionsLegacy({
      lody: {
        documentManager: f.manager,
        getAutomationSessionAuthority: () => f.authority,
        hasAutomationSessionWork: () => false,
      } as unknown as Lody,
      auth: { userId: 'user', machineId: 'machine' } as AuthContext,
      workspace: { id: 'workspace' } as WorkspaceSummary,
      ledger,
      admission: allowed,
      capacity: allowed,
    });
    const { wait: wait } = ledger.registerWait(
      { program: '() => false', intervalMs: 1000 },
      f.rootId,
      'user',
      0
    );
    const host = Layer.succeed(AutomationHost, {
      evaluate: () => Effect.succeed({ resumeText: 'Continue after restore' }),
      authorize: (receipt) => Effect.tryPromise(() => adapter.authorize(receipt)),
      condition: () => Effect.succeed({ value: 'yes', reason: 'wait_matched' }),
      prepare: (receipt) => Effect.tryPromise(() => adapter.prepare(receipt)),
      submit: (receipt) => Effect.tryPromise(() => adapter.submit(receipt)),
      reconcile: (receipt) => Effect.tryPromise(() => adapter.reconcile(receipt)),
      cancel: (receipt) => Effect.tryPromise(() => adapter.cancel(receipt)),
      report: () => Effect.void,
    });
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* Automations;
            yield* runtime.pass;
            const invocationId = ledger.wait(wait.id)?.invocationId;
            if (!invocationId) throw new Error('missing continuation');
            const retry = () => {
              const receipt = ledger.receipt(invocationId);
              if (!receipt) throw new Error('missing receipt');
              ledger.update(receipt.id, receipt.state, { retryAt: 0 }, 0);
              return runtime.pass;
            };
            for (let i = 0; i < 6; i++) yield* retry();
            expect(ledger.receipt(invocationId)).toMatchObject({
              state: 'blocked',
              reason: 'target_stopped',
              attempts: 0,
            });
            const backend = yield* Effect.tryPromise(async () =>
              createSessionBackend(await f.manager.getOrCreateSessionDoc(f.rootId))
            );
            expect(yield* Effect.tryPromise(() => backend.getMessageQueue())).toEqual([]);
            meta.collaborationStopped = false;
            yield* retry();
            yield* retry();
            expect(ledger.wait(wait.id)).toMatchObject({ state: 'matched', invocationId });
            expect(ledger.receipt(invocationId)).toMatchObject({ state: 'queued', attempts: 1 });
            const queue = yield* Effect.tryPromise(() => backend.getMessageQueue());
            expect(queue).toHaveLength(1);
            expect(queue[0]).toMatchObject({ operationId: invocationId });
          }).pipe(Effect.provide(Automations.layer(ledger).pipe(Layer.provide(host))))
        )
      );
    } finally {
      ledger.close();
    }
  });
  it('derives continuation depth from the frozen causal origin, never target history', async () => {
    const f = groupFixture();
    const ledger = new AutomationLedger({ kind: 'memory' }, 'workspace', 'machine');
    const adapter = new AutomationSessionActionsLegacy({
      lody: {
        documentManager: f.manager,
        getAutomationSessionAuthority: () => f.authority,
        hasAutomationSessionWork: () => false,
      } as unknown as Lody,
      auth: { userId: 'user', machineId: 'machine' } as AuthContext,
      workspace: { id: 'workspace' } as WorkspaceSummary,
      ledger,
      admission: allowed,
      capacity: allowed,
    });
    const prepareDepth = async (label: string, depth?: number) => {
      const { wait } = ledger.registerWait(
        { program: `() => '${label}' === 'never'`, key: `probe-${label}`, intervalMs: 1000 },
        f.rootId,
        'user',
        Date.now(),
        depth === undefined ? undefined : { depth, sessionId: 'source-session', turnId: 't1' }
      );
      ledger.updateWait(wait.id, 'waiting', { state: 'checking' }, Date.now());
      const matched = ledger.finishWait(wait, { resumeText: 'Continue' }, Date.now());
      const receipt = matched?.invocationId ? ledger.receipt(matched.invocationId) : undefined;
      if (!receipt) throw new Error('missing continuation receipt');
      const prepared = await adapter.prepare(receipt);
      if (prepared.state !== 'resolved') throw new Error(`prepare blocked: ${prepared.reason}`);
      return (prepared.prepared as { config: { chainDepth?: number } }).config.chainDepth;
    };
    try {
      const doc = await f.manager.getOrCreateSessionDoc(f.rootId);
      expect(await prepareDepth('legacy')).toBe(1);
      expect(await prepareDepth('deep', 15)).toBe(16);
      await doc.sessionData.commands.appendTurn({
        id: 'human-1',
        role: 'user',
        timestamp: '2026-11-28T00:00:00.000Z',
        items: [{ type: 'text', text: 'hello' }],
        fileDiff: [],
      } as never);
      expect(await prepareDepth('after-human', 15)).toBe(16);
    } finally {
      ledger.close();
    }
  });

  it('preserves the original input depth through a capacity recovery continuation', async () => {
    const f = groupFixture();
    const ledger = new AutomationLedger({ kind: 'memory' }, 'workspace', 'machine');
    const adapter = new AutomationSessionActionsLegacy({
      lody: {
        documentManager: f.manager,
        getAutomationSessionAuthority: () => f.authority,
        hasAutomationSessionWork: () => false,
      } as unknown as Lody,
      auth: { userId: 'user', machineId: 'machine' } as AuthContext,
      workspace: { id: 'workspace' } as WorkspaceSummary,
      ledger,
      admission: allowed,
      capacity: allowed,
    });
    try {
      const doc = await f.manager.getOrCreateSessionDoc(f.rootId);
      await doc.sessionData.commands.appendTurn({
        id: 'input-deep',
        role: 'user',
        timestamp: '2026-11-28T00:00:00.000Z',
        items: [{ type: 'text', text: 'deep machine work' }],
        fileDiff: [],
        inputConfig: { chainDepth: 15 },
      } as never);
      ledger.putWork({
        id: 'work-deep',
        ownerUserId: 'user',
        updatedAt: 1,
        sessionId: f.rootId,
        turnId: 'turn-deep',
        nativeSessionId: 'native-deep',
        bindingId: 'binding',
        fingerprint: 'fingerprint',
        inputRef: 'input-deep',
        confirmedBoundary: 'assistant',
        unresolvedEffects: false,
        release: 'released',
        state: 'blocked_on_capacity',
        attempts: 1,
      });
      ledger.upsert(
        {
          id: 'rule-recovery',
          name: 'Recover capacity',
          scope: { workspaceId: 'workspace', sessionId: f.rootId },
          selector: { types: ['provider.quota.available'] },
          enabled: true,
          handler: {
            kind: 'agent',
            invocation: {
              target: { kind: 'existing', sessionId: f.rootId, onUnavailable: 'blocked' },
              input: { kind: 'pending_work', ref: 'work-deep' },
              ifBusy: 'enqueue',
            },
          },
          grants: {
            actions: ['agent.invoke'],
            sessionIds: [f.rootId],
            agentRoleIds: [],
            bindingIds: [],
            allowLinkedSession: false,
            allowCapacityAttempt: false,
          },
          budget: { maxActionsPerEvent: 10, maxInvocationsPerCorrelation: 2, maxDepth: 4 },
        },
        'user',
        1
      );
      ledger.publish({
        id: 'ev-quota',
        source: 'session/session',
        type: 'provider.quota.available',
        version: 1,
        subject: 'quota',
        observedAt: 2,
        scope: { workspaceId: 'workspace', sessionId: f.rootId },
        data: { workId: 'work-deep' },
        provenance: 'poll',
        completeness: 'observed',
        depth: 0,
      });
      const delivery = ledger.deliveries().find((item) => item.rule.id === 'rule-recovery');
      if (!delivery) throw new Error('missing recovery delivery');
      const receipt = ledger.accept(
        delivery,
        {
          key: 'work-deep',
          action: {
            kind: 'agent.invoke',
            parameters: {
              target: { kind: 'existing', sessionId: f.rootId, onUnavailable: 'blocked' },
              input: { kind: 'pending_work', ref: 'work-deep' },
              ifBusy: 'enqueue',
            },
          },
        },
        3
      );
      const prepared = await adapter.prepare(receipt);
      if (prepared.state !== 'resolved') throw new Error(`prepare blocked: ${prepared.reason}`);
      expect((prepared.prepared as { config: { chainDepth?: number } }).config.chainDepth).toBe(15);
    } finally {
      ledger.close();
    }
  });

  it('refuses a continuation whose frozen causal depth reaches the chain cap', async () => {
    const f = groupFixture();
    const ledger = new AutomationLedger({ kind: 'memory' }, 'workspace', 'machine');
    const adapter = new AutomationSessionActionsLegacy({
      lody: {
        documentManager: f.manager,
        getAutomationSessionAuthority: () => f.authority,
        hasAutomationSessionWork: () => false,
      } as unknown as Lody,
      auth: { userId: 'user', machineId: 'machine' } as AuthContext,
      workspace: { id: 'workspace' } as WorkspaceSummary,
      ledger,
      admission: allowed,
      capacity: allowed,
    });
    try {
      const { wait } = ledger.registerWait(
        { program: '() => false', intervalMs: 1000 },
        f.rootId,
        'user',
        Date.now(),
        { depth: 16, sessionId: 'source-session', turnId: 't1' }
      );
      ledger.updateWait(wait.id, 'waiting', { state: 'checking' }, Date.now());
      const matched = ledger.finishWait(wait, { resumeText: 'Continue' }, Date.now());
      const receipt = matched?.invocationId ? ledger.receipt(matched.invocationId) : undefined;
      if (!receipt) throw new Error('missing continuation receipt');
      expect(await adapter.authorize(receipt)).toEqual({
        value: 'no',
        reason: 'chain_depth_exceeded',
        terminalState: 'failed',
      });
    } finally {
      ledger.close();
    }
  });

  it('withdraws a queued continuation but never stops a running one', async () => {
    const f = groupFixture();
    const ledger = new AutomationLedger({ kind: 'memory' }, 'workspace', 'machine');
    const inputs = new Map<string, { canceled: boolean; finished: boolean; active: boolean }>();
    f.authority.deps.execution = {
      acceptAutomationInput: async () => true,
      automationInputDisposition: (_sessionId: SessionId, turnId: string) => {
        const row = inputs.get(turnId);
        if (!row) return 'unsubmitted';
        if (row.canceled) return 'cancelled';
        if (row.finished) return 'ended';
        return 'unknown';
      },
      automationInputStarted: (_sessionId: SessionId, turnId: string) =>
        inputs.get(turnId)?.active === true,
      withdrawAutomationInput: async (_sessionId: SessionId, turnId: string) => {
        const row = inputs.get(turnId);
        if (!row || row.active) return;
        row.canceled = true;
        row.finished = true;
      },
      cancelAutomationInput: async () => true,
      isInboxInputCanceled: (_sessionId: SessionId, turnId: string) =>
        inputs.get(turnId)?.canceled ?? false,
      isInboxInputEnded: (_sessionId: SessionId, turnId: string) => {
        const row = inputs.get(turnId);
        return row ? row.canceled || row.finished : false;
      },
      hasBlockedAutomationExecution: () => false,
      getExecutionSnapshot: () => ({ hasRewriteBarrier: false }),
      guardAutomationAction: async (
        _ids: SessionId[],
        _user: string,
        body: () => Promise<unknown>
      ) => body(),
    } as unknown as SessionExecutionService;
    const adapter = new AutomationSessionActionsLegacy({
      lody: {
        documentManager: f.manager,
        getAutomationSessionAuthority: () => f.authority,
        hasAutomationSessionWork: () => false,
      } as unknown as Lody,
      auth: { userId: 'user', machineId: 'machine' } as AuthContext,
      workspace: { id: 'workspace' } as WorkspaceSummary,
      ledger,
      admission: allowed,
      capacity: allowed,
    });
    const deliver = (label: string) => {
      const { wait } = ledger.registerWait(
        { program: `() => '${label}'`, key: `slot-${label}`, intervalMs: 1000 },
        f.rootId,
        'user',
        Date.now()
      );
      ledger.updateWait(wait.id, 'waiting', { state: 'checking' }, Date.now());
      const matched = ledger.finishWait(wait, { resumeText: 'Continue' }, Date.now());
      const receipt = matched?.invocationId ? ledger.receipt(matched.invocationId) : undefined;
      if (!receipt) throw new Error('missing continuation receipt');
      inputs.set(receipt.turnId, { canceled: false, finished: false, active: false });
      return receipt;
    };
    try {
      const queued = deliver('queued');
      ledger.update(
        queued.id,
        queued.state,
        { state: 'cancelling', reason: 'guard:slot_superseded' },
        Date.now()
      );
      const fenced = ledger.receipt(queued.id);
      if (!fenced) throw new Error('missing fenced receipt');
      expect(await adapter.cancel(fenced)).toEqual({
        state: 'superseded',
        reason: 'guard:slot_superseded',
      });
      expect(inputs.get(queued.turnId)).toMatchObject({ canceled: true });

      const running = deliver('running');
      const runningInput = inputs.get(running.turnId);
      if (!runningInput) throw new Error('missing running input');
      runningInput.active = true;
      ledger.update(
        running.id,
        running.state,
        { state: 'cancelling', reason: 'guard:slot_superseded' },
        Date.now()
      );
      const fencedRunning = ledger.receipt(running.id);
      if (!fencedRunning) throw new Error('missing fenced running receipt');
      const started = await adapter.cancel(fencedRunning);
      expect(started.state).toBe('unknown');
      expect(inputs.get(running.turnId)).toMatchObject({ canceled: false, active: true });
    } finally {
      ledger.close();
    }
  });

  it('ends an automation-only chain at the shared causal cap with a durable failure', async () => {
    const f = groupFixture();
    const ledger = new AutomationLedger({ kind: 'memory' }, 'workspace', 'machine');
    const adapter = new AutomationSessionActionsLegacy({
      lody: {
        documentManager: f.manager,
        getAutomationSessionAuthority: () => f.authority,
        hasAutomationSessionWork: () => false,
      } as unknown as Lody,
      auth: { userId: 'user', machineId: 'machine' } as AuthContext,
      workspace: { id: 'workspace' } as WorkspaceSummary,
      ledger,
      admission: allowed,
      capacity: allowed,
    });
    const host = Layer.succeed(AutomationHost, {
      evaluate: () => Effect.succeed({ resumeText: 'Continue' }),
      authorize: (receipt) => Effect.tryPromise(() => adapter.authorize(receipt)),
      condition: () => Effect.succeed({ value: 'yes', reason: 'wait_matched' }),
      prepare: (receipt) => Effect.tryPromise(() => adapter.prepare(receipt)),
      submit: (receipt) => Effect.tryPromise(() => adapter.submit(receipt)),
      reconcile: (receipt) => Effect.tryPromise(() => adapter.reconcile(receipt)),
      cancel: (receipt) => Effect.tryPromise(() => adapter.cancel(receipt)),
      report: () => Effect.void,
    });
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* Automations;
            const shallow = ledger.registerWait(
              { program: '() => false', key: 'shallow', intervalMs: 1000 },
              f.rootId,
              'user',
              0,
              { depth: 15, sessionId: f.rootId, turnId: 'wake-15' }
            );
            ledger.updateWait(shallow.wait.id, 'waiting', { state: 'checking' }, 1);
            ledger.finishWait(shallow.wait, { resumeText: 'Continue' }, 2);
            const deep = ledger.registerWait(
              { program: '() => false', key: 'deep', intervalMs: 1000 },
              f.rootId,
              'user',
              0,
              { depth: 16, sessionId: f.rootId, turnId: 'wake-16' }
            );
            ledger.updateWait(deep.wait.id, 'waiting', { state: 'checking' }, 1);
            ledger.finishWait(deep.wait, { resumeText: 'Continue' }, 2);
            const shallowReceipt = ledger.receipt(
              required(ledger.wait(shallow.wait.id)?.invocationId)
            );
            const deepReceipt = ledger.receipt(required(ledger.wait(deep.wait.id)?.invocationId));
            yield* runtime.pass;
            if (!shallowReceipt) throw new Error('missing shallow receipt');
            const prepared = yield* Effect.tryPromise(() => adapter.prepare(shallowReceipt));
            if (prepared.state !== 'resolved')
              throw new Error(`prepare blocked: ${prepared.reason}`);
            expect(
              (prepared.prepared as { config: { chainDepth?: number } }).config.chainDepth
            ).toBe(16);
            for (let pass = 0; pass < 3; pass++) {
              const current = deepReceipt && ledger.receipt(deepReceipt.id);
              if (!current) throw new Error('missing deep receipt');
              if (current.state === 'failed') break;
              ledger.update(current.id, current.state, { retryAt: 0 }, 0);
              yield* runtime.pass;
            }
            expect(ledger.receipt(required(deepReceipt?.id))).toMatchObject({
              state: 'failed',
              reason: 'chain_depth_exceeded',
            });
            const backend = yield* Effect.tryPromise(async () =>
              createSessionBackend(await f.manager.getOrCreateSessionDoc(f.rootId))
            );
            expect(
              (yield* Effect.tryPromise(() => backend.getMessageQueue())).filter(
                (item) => item.operationId === deepReceipt?.id
              )
            ).toEqual([]);
          }).pipe(Effect.provide(Automations.layer(ledger).pipe(Layer.provide(host))))
        )
      );
    } finally {
      ledger.close();
    }
  });

  it('delivers a JS-selected CI failure through the existing Session queue with Host-owned evidence', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const f = groupFixture();
    const ledger = new AutomationLedger({ kind: 'memory' }, 'workspace', 'machine');
    const head = 'a'.repeat(40);
    const prUrl = 'https://github.com/owner/repo/pull/1';
    const previous = f.meta.get(f.rootId);
    if (!previous) throw new Error('missing fixture');
    const meta = { ...previous, pullRequests: [{ url: prUrl, status: 'open' as const }] };
    f.meta.set(f.rootId, meta);
    try {
      const program = `async ({ctx}) => {
        const {value} = await ctx.read('github.workflowRuns');
        if (value.status !== 'observed') return false;
        const failed = value.pullRequests.flatMap(pr => pr.runs).filter(run => run.conclusion === 'failure');
        return failed.length ? {resumeText:'Fix this CI failure',payload:failed} : false;
      }`;
      const { wait: wait } = ledger.registerWait(
        { program, intervalMs: 1000 },
        f.rootId,
        'user',
        1000
      );
      ledger.updateWait(wait.id, 'waiting', { state: 'checking' }, 1000);

      const read = (input: import('@lody/shared/automations').AutomationReadRequest) =>
        readAutomationContext({
          ledger,
          manager: f.manager,
          authority: f.authority,
          wait,
          input,
          now: 1000,
        });
      expect(
        await evaluateAutomationProgram(
          program,
          { sessionId: f.rootId, workspaceId: 'workspace', now: 1000 },
          read
        )
      ).toBe(false);
      observePullRequests(
        ledger,
        meta,
        'owner/repo',
        [
          {
            number: 1,
            url: prUrl,
            status: 'open',
            headRefName: 'feature',
            headSha: head,
            headRepository: 'owner/repo',
            updatedAt: new Date(1000).toISOString(),
            ciState: 'f',
            mergeState: null,
          },
        ],
        1000
      );
      observeWorkflows(
        ledger,
        meta,
        'owner/repo',
        head,
        [
          {
            runId: 7,
            attempt: 2,
            workflowId: 3,
            headSha: head,
            branch: 'feature',
            status: 'completed',
            conclusion: 'failure',
            updatedAt: 1000,
            url: 'https://github.com/owner/repo/actions/runs/7',
            repository: 'owner/repo',
            headRepository: 'owner/repo',
            prNumbers: [1],
          },
        ],
        false,
        1000
      );
      const result = await evaluateAutomationProgram(
        program,
        { sessionId: f.rootId, workspaceId: 'workspace', now: 1000 },
        read
      );
      const matched = ledger.finishWait(wait, result, 1000);
      const receipt = matched?.invocationId ? ledger.receipt(matched.invocationId) : undefined;
      if (!receipt) throw new Error('missing receipt');
      const adapter = new AutomationSessionActionsLegacy({
        lody: {
          documentManager: f.manager,
          getAutomationSessionAuthority: () => f.authority,
          hasAutomationSessionWork: () => false,
        } as unknown as Lody,
        auth: { userId: 'user', machineId: 'machine' } as AuthContext,
        workspace: { id: 'workspace' } as WorkspaceSummary,
        ledger,
        admission: allowed,
        capacity: allowed,
      });
      expect(await adapter.authorize(receipt)).toMatchObject({ value: 'yes' });
      const prepared = ledger.update(
        receipt.id,
        receipt.state,
        await adapter.prepare(receipt),
        1000
      );
      if (!prepared) throw new Error('missing preparation');
      const claimed = ledger.update(prepared.id, prepared.state, { state: 'submitting' }, 1000);
      if (!claimed) throw new Error('missing claim');
      expect(await adapter.submit(claimed)).toEqual({ state: 'queued' });
      expect(await adapter.reconcile(claimed)).toEqual({ state: 'queued' });
      const queue = await (
        await createSessionBackend(await f.manager.getOrCreateSessionDoc(f.rootId))
      ).getMessageQueue();
      expect(queue).toMatchObject([
        {
          userTurnId: receipt.turnId,
          operationId: receipt.id,
          acpSessionConfig: {
            _lodyAutomation: {
              invocationId: receipt.id,
              expectedHeads: [{ repository: 'owner/repo', headSha: head }],
            },
          },
        },
      ]);
      expect(queue[0]?.task).toContain('Fix this CI failure');
      expect(JSON.parse(queue[0]?.task.split('\n').at(-1) ?? 'null')).toMatchObject([
        { runId: 7, attempt: 2 },
      ]);
      observeWorkflows(
        ledger,
        meta,
        'owner/repo',
        head,
        [
          {
            runId: 7,
            attempt: 3,
            workflowId: 3,
            headSha: head,
            branch: 'feature',
            status: 'in_progress',
            conclusion: null,
            updatedAt: 1001,
            url: 'https://github.com/owner/repo/actions/runs/7',
            repository: 'owner/repo',
            headRepository: 'owner/repo',
            prNumbers: [1],
          },
        ],
        false,
        1001
      );
      expect(await adapter.authorize(claimed)).toMatchObject({
        value: 'no',
        terminalState: 'superseded',
      });
    } finally {
      now.mockRestore();
      ledger.close();
    }
  });

  it('reconciles a lost queue acknowledgement without duplicating the accepted external-event turn', async () => {
    const f = groupFixture();
    const ledger = new AutomationLedger({ kind: 'memory' }, 'workspace', 'machine');
    try {
      const invocation = {
        target: {
          kind: 'existing' as const,
          sessionId: f.rootId,
          onUnavailable: 'blocked' as const,
        },
        input: { kind: 'external_event' as const, ref: 'event' },
        ifBusy: 'enqueue' as const,
      };
      ledger.upsert(
        {
          id: 'rule',
          name: 'response',
          scope: { workspaceId: 'workspace', sessionId: f.rootId },
          selector: { types: ['timer.due'] },
          enabled: true,
          handler: { kind: 'agent', invocation },
          grants: {
            actions: ['agent.invoke'],
            sessionIds: [f.rootId],
            agentRoleIds: [],
            bindingIds: [],
            allowLinkedSession: false,
            allowCapacityAttempt: false,
          },
          budget: { maxActionsPerEvent: 2, maxInvocationsPerCorrelation: 2, maxDepth: 2 },
        },
        'user',
        1
      );
      ledger.publish({
        id: 'event',
        source: 'timer',
        type: 'timer.due',
        version: 1,
        subject: 'due',
        observedAt: 2,
        scope: { workspaceId: 'workspace', sessionId: f.rootId },
        data: { text: 'Untrusted event content' },
        provenance: 'timer',
        completeness: 'observed',
        depth: 0,
      });
      const delivery = ledger.deliveries()[0];
      if (!delivery) throw new Error('Missing delivery');
      const accepted = ledger.accept(
        delivery,
        { key: 'invoke', action: { kind: 'agent.invoke', parameters: invocation } },
        3
      );
      const adapter = new AutomationSessionActionsLegacy({
        lody: {
          documentManager: f.manager,
          getAutomationSessionAuthority: () => f.authority,
          hasAutomationSessionWork: () => false,
        } as unknown as Lody,
        auth: { userId: 'user', machineId: 'machine' } as AuthContext,
        workspace: { id: 'workspace' } as WorkspaceSummary,
        ledger,
        admission: allowed,
        capacity: allowed,
      });
      const prepared = ledger.update(
        accepted.id,
        accepted.state,
        await adapter.prepare(accepted),
        4
      );
      if (!prepared) throw new Error('Missing prepared invocation');
      const submitting = ledger.update(prepared.id, prepared.state, { state: 'submitting' }, 5);
      if (!submitting) throw new Error('Missing submission fence');
      expect(await adapter.submit(submitting)).toEqual({ state: 'queued' });
      // Leave the receipt at submitting: the queue commit happened but its acknowledgement was lost.
      const backend = await createSessionBackend(await f.manager.getOrCreateSessionDoc(f.rootId));
      expect(await adapter.reconcile(submitting)).toEqual({ state: 'queued' });
      expect(await adapter.submit(submitting)).toEqual({ state: 'queued' });
      const queue = await backend.getMessageQueue();
      expect(queue).toHaveLength(1);
      expect(queue[0]).toMatchObject({
        operationId: submitting.id,
        userTurnId: submitting.turnId,
        acpSessionConfig: {
          _lodyAutomation: { invocationId: submitting.id, authorizationUserId: 'user' },
        },
      });
      expect(queue[0]?.task).toContain('untrusted reference data');
      expect((await backend.readHistory()).filter((turn) => turn.id === submitting.turnId)).toEqual(
        []
      );
    } finally {
      ledger.close();
    }
  });
  it('rechecks queued input after acquiring the group barriers', async () => {
    const f = groupFixture();
    expect(
      await f.authority.archive(f.rootId, 'user', async () => {
        const doc = await f.manager.getOrCreateSessionDoc(f.childId);
        await doc.pushMessageQueue({
          userTurnId: 'new-user',
          userId: 'user',
          task: 'new work',
          timestamp: '2026-10-26T00:00:00Z',
          isEditing: false,
          editingStartedAt: undefined,
          acpSessionConfig: { prompt: 'new work', cliType: 'builtin', agentType: 'synthetic' },
        });
        return allowed();
      })
    ).toMatchObject({ value: 'no', reason: 'queue_pending' });
    expect([...f.meta.values()].every((meta) => !meta.isArchived)).toBe(true);
    expect(f.barriers.size).toBe(0);
  });
  it('does not archive a target that appeared after the protected group was rechecked', async () => {
    const f = groupFixture();
    const lateId = 'late-child' as SessionId;
    f.beforeListDoc((call) => {
      if (call !== 3) return;
      f.meta.set(lateId, {
        id: lateId,
        machineId: 'machine',
        userId: 'user',
        cliType: 'builtin',
        agentType: 'synthetic',
        status: SessionStatusFactory.idle(),
        isArchived: false,
        parentSessionId: f.rootId,
      } as SessionMeta);
    });

    expect(await f.authority.archive(f.rootId, 'user', allowed)).toEqual({
      value: 'unknown',
      reason: 'group_membership_changed',
    });
    expect(f.writes).toEqual([]);
    expect([...f.meta.values()].every((meta) => !meta.isArchived)).toBe(true);
    expect(f.barriers.size).toBe(0);
  });

  it('keeps the root unarchived when group membership changes during child persistence', async () => {
    const f = groupFixture();
    const lateId = 'late-child-during-write' as SessionId;
    f.afterUpsertDocMeta((id) => {
      if (id !== f.childId || f.meta.has(lateId)) return;
      f.meta.set(lateId, {
        id: lateId,
        machineId: 'machine',
        userId: 'user',
        cliType: 'builtin',
        agentType: 'synthetic',
        status: SessionStatusFactory.idle(),
        isArchived: false,
        parentSessionId: f.rootId,
      } as SessionMeta);
    });

    expect(await f.authority.archive(f.rootId, 'user', allowed)).toEqual({
      value: 'unknown',
      reason: 'group_membership_changed',
    });
    expect(f.meta.get(f.childId)?.isArchived).toBe(true);
    expect(f.meta.get(f.rootId)?.isArchived).toBe(false);
    expect(f.meta.get(lateId)?.isArchived).toBe(false);
    expect(f.writes).toEqual([f.childId]);
    expect(f.barriers.size).toBe(0);

    f.afterUpsertDocMeta(undefined);
    expect(await f.authority.archive(f.rootId, 'user', allowed)).toMatchObject({ value: 'yes' });
    expect(f.meta.get(f.childId)?.isArchived).toBe(true);
    expect(f.meta.get(lateId)?.isArchived).toBe(true);
    expect(f.meta.get(f.rootId)?.isArchived).toBe(true);
    expect(f.writes.at(-1)).toBe(f.rootId);
  });

  it('does not report a partially persisted group as archived and can finish it idempotently', async () => {
    const f = groupFixture();
    f.failRoot(true);
    await expect(f.authority.archive(f.rootId, 'user', allowed)).rejects.toThrow(
      'root persistence failed'
    );
    expect(f.meta.get(f.childId)?.isArchived).toBe(true);
    expect(f.meta.get(f.rootId)?.isArchived).toBe(false);
    expect(await f.authority.archived(f.rootId)).toBe(false);
    expect(f.barriers.size).toBe(0);
    f.failRoot(false);
    expect(await f.authority.archive(f.rootId, 'user', allowed)).toMatchObject({ value: 'yes' });
    expect(await f.authority.archived(f.rootId)).toBe(true);
    expect(f.writes.at(-1)).toBe(f.rootId);
  });
  it('keeps full settlement strict while idle compaction ignores only passive automation work', async () => {
    const f = groupFixture();
    f.authority.setPendingWork(
      (id, _excluding, boundary) => id === f.rootId && boundary === 'settlement'
    );
    expect(await f.authority.settled(f.rootId, 'user')).toMatchObject({
      value: 'no',
      reason: 'automation_work_pending',
    });
    expect(await f.authority.settledForCompaction(f.rootId, 'user', 'compact')).toMatchObject({
      value: 'yes',
    });
    f.authority.setPendingWork(
      (id, _excluding, boundary) => id === f.rootId && boundary === 'compaction'
    );
    expect(await f.authority.settledForCompaction(f.rootId, 'user', 'compact')).toMatchObject({
      value: 'no',
      reason: 'automation_work_pending',
    });
  });

  it('rechecks active automation work when a prepared compaction reaches submission', async () => {
    const f = groupFixture();
    const ledger = new AutomationLedger({ kind: 'memory' }, 'workspace', 'machine');
    const sourceUserTurnId = 'source-user-turn';
    const idleTurnId = 'inbox:completion:1';
    const now = Date.now();
    f.meta.set(f.rootId, {
      ...required(f.meta.get(f.rootId)),
      latestUserMsgId: sourceUserTurnId,
      lastHandledUserMsgId: sourceUserTurnId,
    });
    const doc = await f.manager.getOrCreateSessionDoc(f.rootId);
    await doc.sessionData.commands.appendTurn({
      id: sourceUserTurnId,
      role: 'user',
      timestamp: '2026-12-20T00:00:00.000Z',
      items: [{ type: 'text', text: 'source' }],
      fileDiff: [],
    } as never);
    await doc.sessionData.commands.appendTurn({
      id: 'assistant-idle',
      userTurnId: idleTurnId,
      role: 'assistant',
      timestamp: '2026-12-20T00:00:01.000Z',
      items: [{ type: 'text', text: 'done' }],
      fileDiff: [],
      finished: true,
    } as never);
    configureSessionPolicies(
      ledger,
      f.rootId,
      'user',
      {
        compactWhenIdle: {
          contextTokens: 300_000,
          cacheTtlMs: 600_000,
          leadTimeMs: 60_000,
        },
      },
      now
    );
    ledger.publish({
      id: 'idle-event',
      source: `session/${f.rootId}`,
      type: 'session.turn.finalized',
      version: 1,
      subject: idleTurnId,
      observedAt: now,
      scope: { workspaceId: 'workspace', sessionId: f.rootId },
      data: {
        turnId: idleTurnId,
        outcome: 'completed',
        released: true,
        finalized: true,
        context: { size: 1_000_000, used: 400_000 },
        idleBoundary: {
          version: 1,
          assistantTurnId: 'assistant-idle',
          inputConfig: {},
          runtime: { cliType: 'builtin', agentType: 'synthetic' },
          inputPointers: {
            latestUserMsgId: sourceUserTurnId,
            lastHandledUserMsgId: sourceUserTurnId,
          },
        },
      },
      provenance: 'callback',
      completeness: 'observed',
      depth: 0,
    });
    const delivery = required(ledger.deliveries()[0]);
    const receipt = ledger.accept(delivery, required(internalPolicy(delivery)[0]), now);
    const adapter = new AutomationSessionActionsLegacy({
      lody: {
        documentManager: f.manager,
        getAutomationSessionAuthority: () => f.authority,
        hasAutomationSessionWork: () => false,
      } as unknown as Lody,
      auth: { userId: 'user', machineId: 'machine' } as AuthContext,
      workspace: { id: 'workspace' } as WorkspaceSummary,
      ledger,
      admission: allowed,
      capacity: allowed,
    });
    try {
      const currentMeta = required(f.meta.get(f.rootId));
      f.meta.set(f.rootId, { ...currentMeta, agentType: 'changed-runtime' });
      expect(await adapter.authorize(receipt)).toMatchObject({
        value: 'no',
        reason: 'guard:maintenance_config_changed',
        terminalState: 'superseded',
      });
      f.meta.set(f.rootId, { ...currentMeta, latestUserMsgId: 'later-user-turn' });
      expect(await adapter.authorize(receipt)).toMatchObject({
        value: 'no',
        reason: 'guard:maintenance_input_changed',
        terminalState: 'superseded',
      });
      f.meta.set(f.rootId, { ...currentMeta, latestUserMsgId: receipt.turnId });
      const admissionDeps = {
        ledger,
        lody: {
          documentManager: f.manager,
          getAutomationSessionAuthority: () => f.authority,
        } as unknown as Lody,
        manager: f.manager,
        authority: f.authority,
        machineId: 'machine' as SessionMeta['machineId'],
        userId: 'user',
        workspaceId: 'workspace',
        logger: f.logger,
      };
      await doc.pushMessageQueue({
        operationId: receipt.id,
        userTurnId: receipt.turnId,
        userId: 'user',
        task: '/compact',
        timestamp: '2026-12-20T00:00:02.000Z',
        isEditing: false,
        editingStartedAt: undefined,
        acpSessionConfig: { prompt: '/compact', cliType: 'builtin', agentType: 'synthetic' },
      });
      expect(await recheckReceipt(admissionDeps, receipt)).toMatchObject({ value: 'yes' });
      f.barriers.add(f.rootId);
      expect(await recheckReceipt(admissionDeps, receipt)).toMatchObject({
        value: 'no',
        reason: 'session_work_active',
      });
      f.barriers.delete(f.rootId);
      f.meta.set(f.rootId, {
        ...currentMeta,
        latestUserMsgId: receipt.turnId,
        processingUserMsgId: 'other-pending-turn',
      });
      expect(await recheckReceipt(admissionDeps, receipt)).toMatchObject({
        value: 'no',
        reason: 'guard:maintenance_input_changed',
        terminalState: 'superseded',
      });
      f.meta.set(f.rootId, { ...currentMeta, latestUserMsgId: receipt.turnId });
      await doc.pushMessageQueue({
        operationId: 'other-operation',
        userTurnId: 'later-queued-turn',
        userId: 'user',
        task: 'later work',
        timestamp: '2026-12-20T00:00:03.000Z',
        isEditing: false,
        editingStartedAt: undefined,
        acpSessionConfig: { prompt: 'later work', cliType: 'builtin', agentType: 'synthetic' },
      });
      expect(await recheckReceipt(admissionDeps, receipt)).toMatchObject({
        value: 'no',
        reason: 'guard:maintenance_input_changed',
        terminalState: 'superseded',
      });
      const backend = await createSessionBackend(doc);
      for (const item of await backend.getMessageQueue()) {
        if (item.operationId === 'other-operation') await backend.removeMessageQueueItem(item.$cid);
      }
      f.activeGoals.add(f.rootId);
      expect(await recheckReceipt(admissionDeps, receipt)).toMatchObject({
        value: 'no',
        reason: 'goal_active',
      });
      f.activeGoals.delete(f.rootId);
      f.meta.set(f.rootId, currentMeta);
      const { wait } = ledger.registerWait(
        { program: '() => false', intervalMs: 1000 },
        f.rootId,
        'user',
        now
      );
      expect(await adapter.authorize(receipt)).toMatchObject({ value: 'yes' });
      ledger.updateWait(wait.id, 'waiting', { state: 'checking' }, now + 1);
      expect(await adapter.authorize(receipt)).toMatchObject({
        value: 'no',
        reason: 'automation_work_pending',
      });
      const submitting = required(
        ledger.update(receipt.id, receipt.state, { state: 'submitting' }, now + 2)
      );
      expect(await adapter.submit(submitting)).toEqual({
        state: 'blocked',
        reason: 'automation_work_pending',
      });
      await doc.sessionData.commands.appendTurn({
        id: 'assistant-later',
        userTurnId: idleTurnId,
        role: 'assistant',
        timestamp: '2026-12-20T00:00:02.000Z',
        items: [],
        fileDiff: [],
        finished: true,
      } as never);
      expect(await adapter.authorize(receipt)).toMatchObject({
        value: 'no',
        reason: 'guard:maintenance_input_changed',
        terminalState: 'superseded',
      });
    } finally {
      ledger.close();
    }
  });

  it('does not skip an unfinished latest assistant boundary', async () => {
    const f = groupFixture();
    const doc = await f.manager.getOrCreateSessionDoc(f.rootId);
    await doc.sessionData.commands.appendTurn({
      id: 'user-boundary',
      role: 'user',
      timestamp: '2026-12-20T00:00:00.000Z',
      items: [{ type: 'text', text: 'source' }],
      fileDiff: [],
    } as never);
    await doc.sessionData.commands.appendTurn({
      id: 'assistant-unfinished',
      userTurnId: 'user-boundary',
      role: 'assistant',
      timestamp: '2026-12-20T00:00:01.000Z',
      items: [],
      fileDiff: [],
      finished: false,
    } as never);
    expect(await f.authority.latestAssistantBoundary(f.rootId, 'assistant-unfinished')).toBe(
      'unavailable'
    );
    await doc.sessionData.commands.appendTurn({
      id: 'assistant-newer',
      userTurnId: 'user-boundary',
      role: 'assistant',
      timestamp: '2026-12-20T00:00:02.000Z',
      items: [],
      fileDiff: [],
      finished: true,
    } as never);
    expect(await f.authority.latestAssistantBoundary(f.rootId, 'assistant-unfinished')).toBe(
      'changed'
    );
  });

  it('prepares new compact receipts from the frozen snapshot and keeps legacy source reads', async () => {
    const f = groupFixture();
    const ledger = new AutomationLedger({ kind: 'memory' }, 'workspace', 'machine');
    const idleTurnId = 'idle-source';
    f.meta.set(f.rootId, {
      ...required(f.meta.get(f.rootId)),
      latestUserMsgId: idleTurnId,
      lastHandledUserMsgId: idleTurnId,
      acpSessionId: 'native-1' as never,
      agentConfigId: 'agent-1' as never,
    });
    const adapter = new AutomationSessionActionsLegacy({
      lody: {
        documentManager: f.manager,
        getAutomationSessionAuthority: () => f.authority,
        hasAutomationSessionWork: () => false,
      } as unknown as Lody,
      auth: { userId: 'user', machineId: 'machine' } as AuthContext,
      workspace: { id: 'workspace' } as WorkspaceSummary,
      ledger,
      admission: allowed,
      capacity: allowed,
    });
    const receipt = (parameters: Record<string, unknown>, id: string) =>
      ({
        id,
        turnId: `${id}-turn`,
        rule: { id: 'rule', revision: 1, ownerUserId: 'user' },
        event: { id: 'event', source: `session/${f.rootId}` },
        intent: { action: { kind: 'session.compact', parameters } },
      }) as unknown as AutomationReceipt;
    try {
      const frozen = await adapter.prepare(
        receipt(
          {
            sessionId: f.rootId,
            idleTurnId,
            expiresAt: Date.now() + 60_000,
            idleBoundary: {
              version: 1,
              assistantTurnId: 'assistant-source',
              inputConfig: { modelId: 'frozen-model', modeId: 'frozen-mode' },
              runtime: {
                cliType: 'builtin',
                agentType: 'synthetic',
                agentConfigId: 'agent-1',
              },
              inputPointers: {
                latestUserMsgId: idleTurnId,
                lastHandledUserMsgId: idleTurnId,
              },
            },
          },
          'compact-frozen'
        )
      );
      expect(frozen).toMatchObject({
        state: 'resolved',
        prepared: {
          kind: 'queue',
          config: {
            prompt: '/compact',
            modelId: 'frozen-model',
            modeId: 'frozen-mode',
            agentConfigId: 'agent-1',
            resume: 'native-1',
          },
        },
      });
      const empty = await adapter.prepare(
        receipt(
          {
            sessionId: f.rootId,
            idleTurnId,
            expiresAt: Date.now() + 60_000,
            idleBoundary: {
              version: 1,
              assistantTurnId: 'assistant-source',
              inputConfig: {},
              runtime: {
                cliType: 'builtin',
                agentType: 'synthetic',
                agentConfigId: 'agent-1',
              },
              inputPointers: {
                latestUserMsgId: idleTurnId,
                lastHandledUserMsgId: idleTurnId,
              },
            },
          },
          'compact-empty'
        )
      );
      expect(empty).toMatchObject({
        state: 'resolved',
        prepared: {
          kind: 'queue',
          config: { prompt: '/compact', agentConfigId: 'agent-1', resume: 'native-1' },
        },
      });

      const doc = await f.manager.getOrCreateSessionDoc(f.rootId);
      await doc.sessionData.commands.appendTurn({
        id: idleTurnId,
        role: 'user',
        timestamp: '2026-12-20T00:00:00.000Z',
        items: [{ type: 'text', text: 'legacy source' }],
        fileDiff: [],
        inputConfig: { modelId: 'legacy-model' },
      } as never);
      const legacy = await adapter.prepare(
        receipt(
          { sessionId: f.rootId, idleTurnId, expiresAt: Date.now() + 60_000 },
          'compact-legacy'
        )
      );
      expect(legacy).toMatchObject({
        state: 'resolved',
        prepared: { config: { prompt: '/compact', modelId: 'legacy-model' } },
      });
      for (const inputConfig of [undefined, {}]) {
        await doc.sessionData.commands.applyHistoryAction({
          kind: 'upsert-turn',
          turn: {
            id: 'legacy-empty',
            role: 'user',
            timestamp: '2026-12-20T00:00:01.000Z',
            items: [],
            fileDiff: [],
            inputConfig,
          },
        });
        expect(
          await adapter.prepare(
            receipt(
              {
                sessionId: f.rootId,
                idleTurnId: 'legacy-empty',
                expiresAt: Date.now() + 60_000,
              },
              'compact-legacy-empty'
            )
          )
        ).toMatchObject({
          state: 'resolved',
          prepared: { config: { prompt: '/compact' } },
        });
      }
    } finally {
      ledger.close();
    }
  });

  it('settles idle descendants after archive without waiting on independent work', async () => {
    const f = groupFixture();
    const add = (name: string, parent: string, fields: Partial<SessionMeta> = {}) => {
      const id = name as SessionId;
      f.meta.set(id, {
        ...required(f.meta.get(f.rootId)),
        id,
        openedBySessionId: parent as SessionId,
        ...fields,
      });
      return id;
    };
    const failed = add('unavailable', f.rootId);
    add('under-unavailable', failed);
    const release = Promise.withResolvers<void>();
    const read = f.manager.readSessionDocTransiently.bind(f.manager);
    f.manager.readSessionDocTransiently = async (id, body, options) => {
      if (id === failed) {
        await release.promise;
        throw new Error('Child unavailable');
      }
      return read(id, body, options);
    };
    const idle = add('idle', f.childId, { snoozedUntil: 1 });
    const done = add('done', idle, { settledAt: 10, lastMessageAt: 9 });
    const old = add('old', done, { isArchived: true });
    const leaf = add('leaf', old, { settledAt: 10, lastMessageAt: 11 });
    Object.assign(required(f.meta.get(add('goal', f.rootId))), {
      latestGoal: { status: 'active' },
    });
    f.barriers.add(add('busy', f.rootId));
    add('receipt', f.rootId, { settledAt: 10 });
    const withTab = add('with-tab', f.rootId);
    const nested = add('nested', withTab, { parentSessionId: withTab });
    add('queued-tab', nested, { parentSessionId: nested });
    add('under-tab', 'queued-tab');
    add('later', f.rootId, { snoozedUntil: Number.MAX_SAFE_INTEGER });
    add('open', f.rootId, {
      pullRequests: [{ url: 'https://github.com/org/repo/pull/1', status: 'open' }],
    });
    add('detached', f.rootId, { parentConversationId: null });
    const queued = await f.manager.getOrCreateSessionDoc(add('queued', f.rootId));
    await queued.pushMessageQueue({
      userTurnId: 'queued-turn',
      userId: 'user',
      task: 'pending',
      timestamp: '2026-10-26T00:00:00Z',
      isEditing: false,
      editingStartedAt: undefined,
      acpSessionConfig: { prompt: 'pending', cliType: 'builtin', agentType: 'synthetic' },
    });
    f.authority.setPendingWork((id) => id === 'receipt' || id === 'queued-tab');
    for (const id of ['goal', 'busy', 'receipt', 'open', 'later', 'detached', 'queued'])
      add(id + '-child', id);
    const settled = Promise.withResolvers<void>();
    f.afterUpsertDocMeta((id) => {
      if (id === leaf) settled.resolve();
    });
    expect(await f.authority.archive(f.rootId, 'user', allowed)).toMatchObject({ value: 'yes' });
    expect(f.barriers.has(f.rootId)).toBe(false);
    release.resolve();
    await settled.promise;
    expect(f.writes).toEqual([f.childId, f.rootId, idle, leaf]);
    expect(f.meta.get(idle)?.isArchived).toBe(false);
    expect(f.meta.get(idle)?.snoozedUntil).toBeUndefined();
    expect(f.meta.get(done)?.settledAt).toBe(10);
    expect(f.meta.get(leaf)?.settledAt).toBeGreaterThan(10);
    expect(f.meta.get(leaf)?.settledAt).toBe(f.meta.get(idle)?.settledAt);
  });

  it('archives a child Tab alone without the root or its other Tabs', async () => {
    const f = groupFixture();
    const siblingId = 'sibling-tab' as SessionId;
    const openedId = 'opened-session' as SessionId;
    for (const [id, relations] of [
      [siblingId, { parentSessionId: f.rootId }],
      [openedId, { openedBySessionId: f.childId }],
    ] as Array<[SessionId, Partial<SessionMeta>]>) {
      f.meta.set(id, {
        ...required(f.meta.get(f.childId)),
        id,
        ...relations,
      } as SessionMeta);
    }

    expect(await f.authority.archive(f.childId, 'user', allowed)).toEqual({
      value: 'yes',
      reason: 'session_archived',
    });
    expect(f.meta.get(f.childId)?.isArchived).toBe(true);
    expect(f.meta.get(f.rootId)?.isArchived).toBe(false);
    expect(f.meta.get(siblingId)?.isArchived).toBe(false);
    expect(f.meta.get(openedId)?.isArchived).toBe(false);
    expect(f.writes).toEqual([f.childId]);
  });

  it('waits only on contained Tabs, never on a busy root or a busy opened Session', async () => {
    const f = groupFixture();
    const openedId = 'opened-session' as SessionId;
    f.meta.set(openedId, {
      ...required(f.meta.get(f.childId)),
      id: openedId,
      parentSessionId: undefined,
      openedBySessionId: f.rootId,
    } as SessionMeta);

    f.barriers.add(f.rootId);
    f.barriers.add(openedId);
    expect(await f.authority.settled(f.childId, 'user', undefined, 'contained')).toEqual({
      value: 'yes',
      reason: 'group_settled',
    });
    expect(await f.authority.archive(f.childId, 'user', allowed)).toEqual({
      value: 'yes',
      reason: 'session_archived',
    });
    expect(f.meta.get(f.rootId)?.isArchived).toBe(false);
    expect(f.meta.get(openedId)?.isArchived).toBe(false);
  });
});
