import { computeDiscoveryFingerprint } from './pr-poll-targets';
import { planPullRequestLifecycle, planSessionPullRequestLink } from '@lody/shared';
import { FakeProcessTable } from '@lody/shared/node/process-testing';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  installWasmFaultMonitor,
  resetWasmRuntimeHealthForTests,
} from '@/lib/loro/wasm-runtime-health';
import type {
  LodyPresenceInstanceId,
  LodyPresenceStateMap,
  MachineId,
  SessionId,
  SessionMeta,
} from '@lody/shared';
import type { Logger } from '@/utils/logger';
import type { PrPollBatchQuery } from './graphql-batch-builder';
import type { PrObservation, PrPollQueryOutcome } from './github-graphql-client';
import type { ResolvedGitHubCredential } from './github-credential-resolver';
import { loadPrPollerConfig, type PrPollerConfig } from './pr-poller-config';
import { INITIAL_SYNC_RETRY_MS, INITIAL_SYNC_WAIT_MS, PrPollScheduler } from './pr-poll-scheduler';
import { makePrStatusPoller } from './pr-status-poller';
import { emptyPrPollerState, type PrPollerState, type PrPollerStateStore } from './pr-poller-state';
import type {
  AssociatePullRequestArgs,
  PrPollMetaPatch,
  PrPollerWorkspaceHandle,
} from './pr-poller-workspace';

const T0 = 1_720_000_000_000;
const sid = (value: string): SessionId => value as SessionId;
const LOCAL_MACHINE = 'machine-1' as MachineId;

function createTestLogger(): Logger {
  const logger: Logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    setLevel: vi.fn(),
    setDebug: vi.fn(),
    child: vi.fn(() => logger),
    close: vi.fn(async () => {}),
  };
  return logger;
}

function makeMeta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  const meta = { userId: 'user-1', machineId: LOCAL_MACHINE, ...overrides } as SessionMeta;
  // Existing modern fixtures have already published their provider revision.
  for (const pr of meta.pullRequests ?? []) {
    const write = planPullRequestLifecycle({ ...pr, updatedAt: '2026-07-17T00:00:00Z' });
    if (write && !Object.hasOwn(meta, write.field)) meta[write.field] = write.value;
  }
  return meta;
}

function prMeta(prNumber: number, status: PrObservation['status'] = 'open') {
  return { url: `https://github.com/owner/repo/pull/${prNumber}`, status };
}

function observation(prNumber: number, overrides: Partial<PrObservation> = {}): PrObservation {
  return {
    number: prNumber,
    url: `https://github.com/owner/repo/pull/${prNumber}`,
    status: 'open',
    headRefName: 'feat/x',
    updatedAt: '2026-07-17T00:00:00Z',
    ciState: null,
    mergeState: null,
    ...overrides,
  };
}

/** Success outcome mirroring the request: every status PR open, empty valid discoveries. */
function successOutcome(batch: PrPollBatchQuery): PrPollQueryOutcome {
  const branches = Array.from(new Set(batch.discoveryAliases.map(({ branch }) => branch)));
  return {
    kind: 'success',
    batch: {
      pullRequests: batch.statusAliases.map(({ prNumber }) => ({
        prNumber,
        pr: observation(prNumber),
        ok: true,
      })),
      discoveries: branches.map((branch) => ({ branch, prs: [], ok: true })),
      rateLimit: { cost: 1, remaining: 4999, limit: 5000, resetAtMs: null },
    },
  };
}

function viewingPresence(sessionId: SessionId, updatedAt: number): LodyPresenceStateMap {
  return {
    'viewing:user-1:instance-1': {
      kind: 'session-viewing',
      userId: 'user-1',
      instanceId: 'instance-1' as LodyPresenceInstanceId,
      sessionId,
      since: updatedAt,
      updatedAt,
    },
  };
}

class FakeWorkspace {
  readonly metas = new Map<SessionId, SessionMeta>();
  presence: LodyPresenceStateMap = {};
  /** Thrown by presence reads, as a trapped Loro instance does. */
  presenceError: Error | null = null;
  initialSyncResult = true;
  credential: ResolvedGitHubCredential | null = {
    token: 'token-1',
    source: 'managed',
    credentialScope: 'managed:scope-1',
  };
  /** When set, invalidateCredential swaps this in (token rotation / scope change). */
  replacementCredential: ResolvedGitHubCredential | null = null;
  associateResult = true;
  associateEffect: (() => void) | null = null;
  writeEffect: (() => void) | null = null;
  hostedAssociation = true;
  automationHooks: Pick<
    PrPollerWorkspaceHandle,
    | 'workflowObservationOwners'
    | 'deliveryObservationOwners'
    | 'onPullRequestMetaWritten'
    | 'recordObservations'
    | 'recordWorkflowObservations'
  > = {};

  readonly associateCalls: AssociatePullRequestArgs[] = [];
  readonly writtenPatches: Array<{ sessionId: SessionId; patch: PrPollMetaPatch }> = [];
  readonly listAliveSessionMetas = vi.fn(async () =>
    Array.from(this.metas.entries()).map(([sessionId, meta]) => ({ sessionId, meta }))
  );
  readonly readOwnerMeta = vi.fn(async (sessionId: SessionId) => this.metas.get(sessionId));
  readonly resolveCredential = vi.fn(async (_repo: string) => this.credential);
  readonly waitForInitialSync = vi.fn(async (_timeoutMs?: number) => this.initialSyncResult);
  readonly invalidateCredential = vi.fn(() => {
    if (this.replacementCredential) {
      this.credential = this.replacementCredential;
    }
  });
  private readonly presenceListeners = new Set<(states: LodyPresenceStateMap) => void>();
  private readonly metaListeners = new Set<(sessionId: SessionId) => void>();

  constructor(readonly workspaceId: string) {}

  handle(): PrPollerWorkspaceHandle {
    return {
      ...this.automationHooks,
      workspaceId: this.workspaceId,
      machineId: LOCAL_MACHINE,
      listAliveSessionMetas: this.listAliveSessionMetas,
      readOwnerMeta: this.readOwnerMeta,
      writeOwnerMeta: async (sessionId, patch) => {
        this.writeEffect?.();
        this.writtenPatches.push({ sessionId, patch });
        const current = this.metas.get(sessionId) ?? makeMeta();
        const { lifecycle = [], linkChecks = [], ...legacyPatch } = patch;
        this.metas.set(sessionId, {
          ...current,
          ...legacyPatch,
          ...Object.fromEntries(lifecycle.map((write) => [write.field, write.value])),
          ...Object.fromEntries(linkChecks.map((write) => [write.field, write.value])),
        });
        // A real workspace fires the doc-metadata watcher on writes.
        this.notifyMetaChanged(sessionId);
      },
      watchSessionMetadata: (listener) => {
        this.metaListeners.add(listener);
        return () => this.metaListeners.delete(listener);
      },
      subscribePresence: (listener) => {
        this.presenceListeners.add(listener);
        return () => this.presenceListeners.delete(listener);
      },
      getPresenceStates: () => {
        if (this.presenceError) throw this.presenceError;
        return this.presence;
      },
      waitForInitialSync: this.waitForInitialSync,
      resolveCredential: this.resolveCredential,
      invalidateCredential: this.invalidateCredential,
      associatePullRequest: !this.hostedAssociation
        ? null
        : async (args) => {
            this.associateCalls.push(args);
            this.associateEffect?.();
            return this.associateResult;
          },
      dispose: async () => {},
    };
  }

  setPresence(states: LodyPresenceStateMap): void {
    this.presence = states;
    for (const listener of this.presenceListeners) {
      listener(states);
    }
  }

  notifyMetaChanged(sessionId: SessionId): void {
    for (const listener of this.metaListeners) {
      listener(sessionId);
    }
  }

  presenceListenerCount(): number {
    return this.presenceListeners.size;
  }
}

/** Write-through fake mirroring the SQLite store interface. */
function makeStateStore(initial?: PrPollerState) {
  const stored = initial ?? emptyPrPollerState();
  const store = {
    dbPath: '/fake/pr-poller-state.sqlite3',
    load: vi.fn(() => structuredClone(stored)),
    upsertScope: vi.fn((scope: string, quota: PrPollerState['scopes'][string]) => {
      stored.scopes[scope] = quota;
    }),
    upsertRepoCooldown: vi.fn((key: string, cooldown: PrPollerState['repoCooldowns'][string]) => {
      stored.repoCooldowns[key] = cooldown;
    }),
    deleteRepoCooldown: vi.fn((key: string) => {
      delete stored.repoCooldowns[key];
    }),
    upsertTarget: vi.fn((key: string, target: PrPollerState['targets'][string]) => {
      stored.targets[key] = target;
    }),
    deleteTarget: vi.fn((key: string) => {
      delete stored.targets[key];
    }),
    upsertDiscoveryFingerprint: vi.fn((key: string, fingerprint: string) => {
      stored.discoveryFingerprints[key] = fingerprint;
    }),
    deleteDiscoveryFingerprint: vi.fn((key: string) => {
      delete stored.discoveryFingerprints[key];
    }),
    close: vi.fn(),
  } as unknown as PrPollerStateStore;
  return { store, getStored: () => stored };
}

const config: PrPollerConfig = loadPrPollerConfig({});

describe('PrPollScheduler', () => {
  let now: number;
  let scheduler: PrPollScheduler;
  let client: {
    executeBatch: ReturnType<typeof vi.fn>;
    executeWorkflows?: import('./github-graphql-client').GitHubGraphQlClient['executeWorkflows'];
  };
  let clientHandler: (batch: PrPollBatchQuery, token: string) => Promise<PrPollQueryOutcome>;
  let stateStore: ReturnType<typeof makeStateStore>;
  let logger: Logger;
  let followed: string[];

  /**
   * Advances in 1s steps so the manual `now` never runs far ahead of the fake
   * timer clock. One big jump lets callbacks mid-window see `now` at the
   * window END: timer delays computed against that future `now` then fire too
   * early on the fake clock, which both busy-loops wake timers (multi-second
   * real-time tests) and makes boundary assertions flaky under load.
   */
  async function advance(ms: number): Promise<void> {
    const stepMs = 1_000;
    for (let elapsed = 0; elapsed < ms; elapsed += stepMs) {
      const delta = Math.min(stepMs, ms - elapsed);
      now += delta;
      await vi.advanceTimersByTimeAsync(delta);
      // Drains the poll chain, including immediate wakes appended mid-flight.
      await scheduler.settle();
    }
  }

  function makeScheduler(configOverride: Partial<PrPollerConfig> = {}): PrPollScheduler {
    return new PrPollScheduler({
      config: { ...config, ...configOverride },
      stateStore: stateStore.store,
      logger,
      client,
      followPullRequests: (prUrls) => {
        followed = Array.from(prUrls);
      },
      nowMs: () => now,
    });
  }

  async function startWith(workspaces: FakeWorkspace[]): Promise<void> {
    scheduler.start();
    for (const workspace of workspaces) {
      scheduler.registerWorkspace(workspace.handle());
    }
    // Registration waits for (fake) initial sync, enumerates, then wakes.
    await advance(1);
  }

  function calls(): Array<{ batch: PrPollBatchQuery; token: string }> {
    return client.executeBatch.mock.calls.map(([batch, token]) => ({
      batch: batch as PrPollBatchQuery,
      token: token as string,
    }));
  }

  /** Skip lines the daemon actually writes to `~/.lody/logs` — the reported symptom. */
  function debugLines(fragment: string): string[] {
    return (logger.debug as unknown as ReturnType<typeof vi.fn>).mock.calls
      .map(([message]) => String(message))
      .filter((message) => message.includes(fragment));
  }

  /** One session per repo, all sharing the workspace's single credential scope. */
  function repoSession(repoFullName: string): SessionMeta {
    return makeMeta({
      project: { kind: 'github', repoFullName } as SessionMeta['project'],
      branchName: 'feat/x',
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    now = T0;
    logger = createTestLogger();
    followed = [];
    stateStore = makeStateStore();
    clientHandler = async (batch) => successOutcome(batch);
    client = {
      executeBatch: vi.fn((batch: PrPollBatchQuery, token: string) => clientHandler(batch, token)),
    };
    scheduler = makeScheduler();
  });

  afterEach(() => {
    scheduler.stop();
    vi.useRealTimers();
  });

  it('keeps an entrusted CI wait observable after PR closure and isolates Actions denial', async () => {
    const workspace = new FakeWorkspace('ws1');
    const sessionId = sid('s1');
    const head = 'a'.repeat(40);
    workspace.metas.set(
      sessionId,
      makeMeta({ id: sessionId, pullRequests: [prMeta(11, 'closed')] })
    );
    let demand = true;
    const published: Array<{ head: string; gap: boolean }> = [];
    workspace.automationHooks = {
      workflowObservationOwners: () => (demand ? new Set([sessionId]) : new Set()),
      recordWorkflowObservations: async (_meta, _repo, headSha, _runs, gap) => {
        published.push({ head: headSha, gap });
      },
    };
    clientHandler = async (batch) => {
      const result = successOutcome(batch);
      if (result.kind === 'success')
        for (const item of result.batch.pullRequests)
          item.pr = observation(item.prNumber, {
            status: 'closed',
            headSha: head,
            headRepository: 'owner/repo',
          });
      return result;
    };
    let request = 0;
    client.executeWorkflows = async (_repo, headSha, token) => {
      expect(headSha).toBe(head);
      expect(token).toBe('token-1');
      return ++request === 1
        ? {
            kind: 'success',
            batch: {
              pullRequests: [],
              discoveries: [],
              workflowRuns: [],
              workflowGap: false,
              rateLimit: null,
            },
          }
        : { kind: 'repo-not-found-or-forbidden', message: 'Actions denied' };
    };
    await startWith([workspace]);
    expect(published).toEqual([{ head, gap: false }]);
    expect(scheduler.counters.pointsSpent).toBe(2);
    await advance(Math.max(config.highIntervalMs, config.lowMinIntervalMs));
    expect(Object.keys(stateStore.getStored().repoCooldowns)).toHaveLength(1);
    expect(
      Object.keys(stateStore.getStored().repoCooldowns).every((key) => key.endsWith('#actions'))
    ).toBe(true);
    const before = scheduler.counters.calls;
    await advance(Math.max(config.highIntervalMs, config.lowMinIntervalMs));
    expect(scheduler.counters.calls).toBe(before + 1);
    demand = false;
    const ended = scheduler.counters.calls;
    await advance(Math.max(config.highIntervalMs, config.lowMinIntervalMs));
    expect(scheduler.counters.calls).toBe(ended);
  });

  it('asks for workflow demand once per build, not once per tracked session', async () => {
    const workspace = new FakeWorkspace('ws1');
    const owners = Array.from({ length: 8 }, (_, index) => {
      const sessionId = sid(`s${index + 1}`);
      workspace.metas.set(sessionId, makeMeta({ id: sessionId, pullRequests: [prMeta(11)] }));
      return sessionId;
    });
    let demandCalls = 0;
    workspace.automationHooks = {
      workflowObservationOwners: () => {
        demandCalls += 1;
        return new Set(owners);
      },
    };
    await startWith([workspace]);
    expect(calls().length).toBeGreaterThan(0);
    expect(demandCalls).toBeGreaterThan(0);
    expect(demandCalls).toBeLessThanOrEqual(4);
    const before = demandCalls;
    await advance(60_000);
    expect(demandCalls - before).toBeLessThanOrEqual(4);
  });

  it('keeps auto-delivery sessions in the high lane and notifies after meta writes', async () => {
    const workspace = new FakeWorkspace('ws1');
    const sessionId = sid('s1');
    workspace.metas.set(
      sessionId,
      makeMeta({
        id: sessionId,
        project: { kind: 'github', repoFullName: 'owner/repo', branch: 'main' },
        lastMessageAt: now - config.activityWindowMs - 60_000,
        branchName: 'feat/auto-deliver',
      })
    );
    let metaWritten = 0;
    workspace.automationHooks = {
      deliveryObservationOwners: () => new Set([sessionId]),
      onPullRequestMetaWritten: () => {
        metaWritten += 1;
      },
    };
    const pr = observation(42, { headRefName: 'feat/auto-deliver' });
    clientHandler = async (query) => ({
      kind: 'success',
      batch: {
        pullRequests: query.statusAliases.map(({ prNumber }) => ({
          prNumber,
          pr: observation(prNumber, { headRefName: 'feat/auto-deliver' }),
          ok: true,
        })),
        discoveries: query.discoveryAliases.map(({ branch }) => ({
          branch,
          prs: [pr],
          ok: true,
        })),
        rateLimit: { cost: 1, remaining: 4999, limit: 5000, resetAtMs: null },
      },
    });
    await startWith([workspace]);
    expect(calls().length).toBeGreaterThanOrEqual(1);
    expect(metaWritten).toBe(1);
    const afterDiscovery = calls().length;
    await advance(config.highIntervalMs);
    expect(calls().length).toBeGreaterThan(afterDiscovery);
  });

  it('a new viewer promotes a stale session without waiting for the low cadence', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(sid('s1'), makeMeta({ pullRequests: [prMeta(11)] }));
    await startWith([workspace]);
    expect(calls()).toHaveLength(1);

    await advance(60_000); // older than the high interval, well before low cadence
    workspace.setPresence(viewingPresence(sid('s1'), now));
    await advance(2_000); // presence debounce + wake
    expect(calls()).toHaveLength(2);
  });

  it('keeps polling when a trapped Loro instance breaks presence reads, and reports the fault', async () => {
    const faults: string[] = [];
    const uninstall = installWasmFaultMonitor((fault) => faults.push(fault.source), {
      console: { error: () => {} },
      process: { on: () => process, off: () => process },
    });
    try {
      const workspace = new FakeWorkspace('ws1');
      workspace.metas.set(sid('s1'), makeMeta({ pullRequests: [prMeta(11)] }));
      await startWith([workspace]);
      expect(calls()).toHaveLength(1);

      workspace.presenceError = new WebAssembly.RuntimeError('unreachable');
      await advance(60_000);
      // The presence debounce timer has no caller to catch for it.
      workspace.setPresence(viewingPresence(sid('s1'), now));
      await advance(2_000);
      await advance(config.lowStatusIntervalMs);

      expect(calls().length).toBeGreaterThan(1);
      expect(faults).toEqual(['reported']);
    } finally {
      uninstall();
      resetWasmRuntimeHealthForTests();
    }
  });

  it('a newly associated PR is due immediately instead of inheriting the repo stamp', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(sid('s1'), makeMeta({ pullRequests: [prMeta(11)] }));
    await startWith([workspace]);
    expect(calls()).toHaveLength(1);

    // A webhook-style association lands seconds later: the new PR forms a
    // never-refreshed target and is polled right away; PR 11 (freshly
    // refreshed) is NOT re-queried.
    await advance(10_000);
    workspace.metas.set(sid('s1'), makeMeta({ pullRequests: [prMeta(11), prMeta(12, 'draft')] }));
    workspace.notifyMetaChanged(sid('s1'));
    await advance(3_000); // meta debounce + wake
    expect(calls()).toHaveLength(2);
    expect(calls()[1]?.batch.statusAliases).toEqual([{ alias: 'p0', prNumber: 12 }]);
  });

  it('replays session changes that race the initial full projection', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(sid('s1'), makeMeta());
    let releaseScan: (() => void) | undefined;
    let markScanStarted: (() => void) | undefined;
    const scanStarted = new Promise<void>((resolve) => {
      markScanStarted = resolve;
    });
    workspace.listAliveSessionMetas.mockImplementationOnce(async () => {
      const staleSnapshot = Array.from(workspace.metas.entries()).map(([sessionId, meta]) => ({
        sessionId,
        meta,
      }));
      markScanStarted?.();
      await new Promise<void>((resolve) => {
        releaseScan = resolve;
      });
      return staleSnapshot;
    });

    scheduler.start();
    scheduler.registerWorkspace(workspace.handle());
    await scanStarted;

    workspace.metas.set(sid('s1'), makeMeta({ pullRequests: [prMeta(12)] }));
    workspace.notifyMetaChanged(sid('s1'));
    releaseScan?.();
    await advance(1);

    expect(workspace.listAliveSessionMetas).toHaveBeenCalledTimes(1);
    expect(calls()).toHaveLength(1);
    expect(calls()[0]?.batch.statusAliases).toEqual([{ alias: 'p0', prNumber: 12 }]);
  });

  it('removes a deleted session from the local projection without another full scan', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(sid('s1'), makeMeta({ pullRequests: [prMeta(11)] }));
    await startWith([workspace]);
    expect(calls()).toHaveLength(1);

    workspace.metas.delete(sid('s1'));
    workspace.notifyMetaChanged(sid('s1'));
    await advance(2_000);
    await advance(config.lowStatusIntervalMs);

    expect(workspace.listAliveSessionMetas).toHaveBeenCalledTimes(1);
    expect(calls()).toHaveLength(1);
  });

  it('incrementally applies archive and machine-ownership changes', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(sid('s1'), makeMeta({ pullRequests: [prMeta(11)] }));
    await startWith([workspace]);
    expect(calls()).toHaveLength(1);

    workspace.metas.set(sid('s1'), makeMeta({ isArchived: true, pullRequests: [prMeta(11)] }));
    workspace.notifyMetaChanged(sid('s1'));
    await advance(2_000);
    await advance(config.lowStatusIntervalMs);
    expect(calls()).toHaveLength(1);

    workspace.metas.set(sid('s1'), makeMeta({ pullRequests: [prMeta(11)] }));
    workspace.notifyMetaChanged(sid('s1'));
    await advance(2_000);
    expect(calls()).toHaveLength(2);

    workspace.metas.set(
      sid('s1'),
      makeMeta({
        machineId: 'machine-2' as MachineId,
        pullRequests: [prMeta(11)],
      })
    );
    workspace.notifyMetaChanged(sid('s1'));
    await advance(2_000);
    await advance(config.lowStatusIntervalMs);

    expect(workspace.listAliveSessionMetas).toHaveBeenCalledTimes(1);
    expect(calls()).toHaveLength(2);
  });

  it('a presence heartbeat cannot pull a wake in front of a frozen scope', async () => {
    stateStore = makeStateStore({
      ...emptyPrPollerState(),
      scopes: { 'managed:scope-1': { tokens: 20, updatedAtMs: T0, frozenUntilMs: T0 + 120_000 } },
    });
    scheduler = makeScheduler();
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(sid('s1'), makeMeta({ pullRequests: [prMeta(11)] }));
    await startWith([workspace]);

    expect(calls()).toHaveLength(0);
    expect(workspace.resolveCredential).toHaveBeenCalledTimes(1);

    // A viewed session heartbeats every 10 s while frozen: the target stays due
    // the whole time, so an un-gated external wake would re-dispatch on each.
    for (let elapsed = 0; elapsed < 110_000; elapsed += 10_000) {
      workspace.setPresence(viewingPresence(sid('s1'), now));
      await advance(10_000);
    }
    expect(calls()).toHaveLength(0);
    // The remembered scope is re-verified once per credential refresh window
    // (60 s), never per heartbeat: two real resolves across 110 s.
    expect(workspace.resolveCredential).toHaveBeenCalledTimes(2);
    expect(debugLines('is frozen')).toHaveLength(1);
    // 11 heartbeats over 110 s; only the capped wakes (≤30 s) may skip.
    expect(scheduler.counters.skips).toBeLessThanOrEqual(5);

    await advance(11_000); // past the thaw
    expect(calls()).toHaveLength(1);
  });

  it('a scope gate expires so a replacement credential on another scope is not locked out', async () => {
    // Long freeze on the scope the repo resolved to. Gating by the LAST known
    // scope must not outlive the resolver's credential refresh cadence, or a
    // login/account switch to a healthy scope waits out the whole freeze.
    stateStore = makeStateStore({
      ...emptyPrPollerState(),
      scopes: { 'managed:scope-1': { tokens: 20, updatedAtMs: T0, frozenUntilMs: T0 + 3_600_000 } },
    });
    scheduler = makeScheduler();
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(sid('s1'), makeMeta({ pullRequests: [prMeta(11)] }));
    await startWith([workspace]);
    expect(calls()).toHaveLength(0);

    await advance(5 * 60_000);
    expect(calls()).toHaveLength(0);
    // The workspace gains a managed credential on a different, healthy scope.
    workspace.credential = {
      token: 'token-2',
      source: 'managed',
      credentialScope: 'managed:scope-2',
    };

    // One refresh window (60 s) plus at most one capped wake (30 s) — not the
    // remaining 55 minutes of the freeze on scope-1.
    await advance(90_000);
    expect(calls()).toHaveLength(1);
    expect(calls()[0]?.token).toBe('token-2');
  });

  it('a RATE_LIMITED outcome freezes the scope until resetAt', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(sid('s1'), makeMeta({ pullRequests: [prMeta(11)] }));
    await startWith([workspace]);
    expect(calls()).toHaveLength(1);

    clientHandler = async () => ({
      kind: 'rate-limited',
      resetAtMs: now + 600_000,
      message: 'slow',
    });
    await advance(config.lowStatusIntervalMs);
    expect(calls()).toHaveLength(2);
    expect(scheduler.peekState().scopes['managed:scope-1']?.frozenUntilMs).toBe(now + 600_000);
    // Safety-relevant state is written through immediately (survives crashes).
    expect(stateStore.getStored().scopes['managed:scope-1']?.frozenUntilMs).toBe(now + 600_000);

    await advance(config.lowStatusIntervalMs);
    expect(calls()).toHaveLength(2); // frozen — no poll
    await advance(300_000); // 600s total since freeze
    expect(calls()).toHaveLength(3); // thawed
  });

  it('freezes the scope when remaining drops below 10% of the limit', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(sid('s1'), makeMeta({ pullRequests: [prMeta(11)] }));
    await startWith([workspace]);

    clientHandler = async (batch) => {
      const outcome = successOutcome(batch);
      if (outcome.kind === 'success' && outcome.batch.rateLimit) {
        outcome.batch.rateLimit.remaining = 400; // 8% of 5000
        outcome.batch.rateLimit.resetAtMs = now + 3_600_000;
      }
      return outcome;
    };
    await advance(config.lowStatusIntervalMs);
    expect(calls()).toHaveLength(2);
    expect(scheduler.peekState().scopes['managed:scope-1']?.frozenUntilMs).toBe(now + 3_600_000);

    await advance(config.lowStatusIntervalMs);
    expect(calls()).toHaveLength(2); // frozen
  });

  it('polls the same repo once per workspace under its own credential', async () => {
    const ws1 = new FakeWorkspace('ws1');
    ws1.metas.set(sid('s1'), makeMeta({ pullRequests: [prMeta(11)] }));
    const ws2 = new FakeWorkspace('ws2');
    ws2.credential = { token: 'token-2', source: 'managed', credentialScope: 'managed:scope-2' };
    ws2.metas.set(sid('s9'), makeMeta({ pullRequests: [prMeta(11)] }));

    await startWith([ws1, ws2]);

    expect(calls()).toHaveLength(2);
    expect(
      calls()
        .map((call) => call.token)
        .sort()
    ).toEqual(['token-1', 'token-2']);
  });

  it('deletes the state record when the PR turns terminal and stops polling it', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(sid('s1'), makeMeta({ pullRequests: [prMeta(11)] }));
    clientHandler = async (batch) => {
      const outcome = successOutcome(batch);
      if (outcome.kind === 'success') {
        const first = outcome.batch.pullRequests[0];
        if (first?.pr) {
          first.pr.ciState = 's';
          first.pr.mergeState = 'c';
        }
      }
      return outcome;
    };
    await startWith([workspace]);
    expect(
      workspace.metas.get(sid('s1'))?.pullRequestState?.['https://github.com/owner/repo/pull/11']
    ).toBeDefined();

    clientHandler = async (batch) => {
      const outcome = successOutcome(batch);
      if (outcome.kind === 'success') {
        const first = outcome.batch.pullRequests[0];
        if (first?.pr) {
          first.pr.status = 'merged';
          first.pr.ciState = 's';
          first.pr.mergeState = 'c';
        }
      }
      return outcome;
    };
    await advance(config.lowStatusIntervalMs);
    const meta = workspace.metas.get(sid('s1'));
    expect(meta?.pullRequests).toEqual([prMeta(11, 'merged')]);
    expect(meta?.pullRequestState?.['https://github.com/owner/repo/pull/11']).toBeUndefined();

    // Terminal + no repository context → no further polling at all.
    const callsAfterTerminal = calls().length;
    await advance(30 * 60_000);
    expect(calls()).toHaveLength(callsAfterTerminal);
  });

  it.each(['gh', 'managed'] as const)(
    'discovers PRs and feeds local Automations with %s credentials and no hosted association',
    async (source) => {
      const workspace = new FakeWorkspace('ws1');
      workspace.hostedAssociation = false;
      workspace.credential = {
        token: 'local-token',
        source,
        credentialScope: 'github:ambient:github.com',
      };
      const observed: PrObservation[] = [];
      workspace.automationHooks.recordObservations = async (_meta, _repo, prs) => {
        observed.push(...prs);
      };
      workspace.metas.set(
        sid('s1'),
        makeMeta({
          project: {
            ...(source === 'gh'
              ? { kind: 'local', localProjectId: 'local-1', githubRepoFullName: 'owner/repo' }
              : { kind: 'github', repoFullName: 'owner/repo' }),
          } as SessionMeta['project'],
          branchName: 'feat/x',
        })
      );
      clientHandler = async (batch) => {
        const outcome = successOutcome(batch);
        if (outcome.kind === 'success') {
          outcome.batch.discoveries = outcome.batch.discoveries.map((discovery) => ({
            ...discovery,
            prs: [observation(55)],
          }));
        }
        return outcome;
      };
      await startWith([workspace]);

      expect(workspace.associateCalls).toEqual([]);
      expect(workspace.metas.get(sid('s1'))?.pullRequests).toEqual([prMeta(55)]);
      expect(scheduler.counters.discoveries).toBe(1);
      expect(observed.map((pr) => pr.number)).toEqual([55]);
    }
  );

  it('publishes a discovered PR despite association rejection and retries without duplicate writes', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.associateResult = false;
    workspace.metas.set(
      sid('s1'),
      makeMeta({
        project: { kind: 'github', repoFullName: 'owner/repo' } as SessionMeta['project'],
        branchName: 'feat/x',
        pullRequests: [prMeta(9, 'merged')],
      })
    );
    clientHandler = async (batch) => {
      const outcome = successOutcome(batch);
      if (outcome.kind === 'success') {
        outcome.batch.discoveries = outcome.batch.discoveries.map((discovery) => ({
          ...discovery,
          prs: [observation(55)],
        }));
      }
      return outcome;
    };
    await startWith([workspace]);

    expect(workspace.associateCalls).toHaveLength(1);
    expect(workspace.metas.get(sid('s1'))?.pullRequests).toEqual([prMeta(9, 'merged'), prMeta(55)]);
    expect(scheduler.counters.discoveries).toBe(1);
    expect(scheduler.peekState().discoveryFingerprints['ws1:s1']).toBeUndefined();
    await advance(config.lowMinIntervalMs);
    expect(workspace.associateCalls).toHaveLength(2);
    expect(workspace.writtenPatches).toHaveLength(1);

    workspace.associateResult = true;
    await advance(config.lowMinIntervalMs);
    expect(workspace.metas.get(sid('s1'))?.pullRequests).toEqual([prMeta(9, 'merged'), prMeta(55)]);
    expect(scheduler.peekState().discoveryFingerprints['ws1:s1']).toBe(
      computeDiscoveryFingerprint('owner/repo', 'feat/x')
    );
    expect(workspace.writtenPatches).toHaveLength(1);
    await advance(config.lowStatusIntervalMs);
    expect(workspace.associateCalls).toHaveLength(3);
  });

  it.each(['rejected', 'thrown'] as const)(
    'publishes an ambient-credential PR when hosted association is %s',
    async (failure) => {
      const workspace = new FakeWorkspace('ws1');
      workspace.credential = {
        token: 'synthetic-gh-token',
        source: 'gh',
        credentialScope: 'github:ambient:github.com',
      };
      workspace.associateResult = false;
      if (failure === 'thrown')
        workspace.associateEffect = () => {
          throw new Error('synthetic association transport failure');
        };
      workspace.metas.set(
        sid('s1'),
        makeMeta({
          project: {
            kind: 'local',
            localProjectId: 'local-1',
            githubRepoFullName: 'owner/repo',
          } as SessionMeta['project'],
          branchName: 'feat/x',
        })
      );
      clientHandler = async (batch) => {
        const outcome = successOutcome(batch);
        if (outcome.kind === 'success') {
          for (const discovery of outcome.batch.discoveries)
            discovery.prs = [observation(55, { status: 'draft', ciState: 'f', mergeState: 'c' })];
          for (const status of outcome.batch.pullRequests)
            status.pr = observation(status.prNumber, {
              status: 'draft',
              ciState: 'f',
              mergeState: 'c',
            });
        }
        return outcome;
      };
      await startWith([workspace]);
      expect(workspace.metas.get(sid('s1'))?.pullRequests).toEqual([prMeta(55, 'draft')]);
      expect(workspace.metas.get(sid('s1'))?.pullRequestState?.[prMeta(55).url]).toMatchObject({
        s: 'f',
        m: 'c',
      });
      await advance(config.lowMinIntervalMs);
      expect(workspace.writtenPatches).toHaveLength(1);
      expect(scheduler.peekState().discoveryFingerprints['ws1:s1']).toBeUndefined();
    }
  );

  it('clears an earlier fingerprint so a terminal observation with failed association retries after restart', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.associateResult = false;
    workspace.metas.set(
      sid('s1'),
      makeMeta({
        project: { kind: 'github', repoFullName: 'owner/repo' } as SessionMeta['project'],
        branchName: 'feat/x',
      })
    );
    stateStore.getStored().discoveryFingerprints['ws1:s1'] = computeDiscoveryFingerprint(
      'owner/repo',
      'feat/x'
    );
    clientHandler = async (batch) => {
      const outcome = successOutcome(batch);
      if (outcome.kind === 'success')
        for (const discovery of outcome.batch.discoveries)
          discovery.prs = [observation(55, { status: 'merged' })];
      return outcome;
    };
    await startWith([workspace]);
    expect(workspace.metas.get(sid('s1'))?.pullRequests).toEqual([prMeta(55, 'merged')]);
    expect(stateStore.getStored().discoveryFingerprints['ws1:s1']).toBeUndefined();
    scheduler.stop();
    await scheduler.settle();
    scheduler = makeScheduler();
    workspace.associateResult = true;
    await startWith([workspace]);
    expect(stateStore.getStored().discoveryFingerprints['ws1:s1']).toBe(
      computeDiscoveryFingerprint('owner/repo', 'feat/x')
    );
    const callsAfterRecovery = calls().length;
    await advance(config.lowDiscoveryIntervalMs);
    expect(calls()).toHaveLength(callsAfterRecovery);
  });

  it.each(['branch', 'repo', 'deleted', 'migrated'] as const)(
    'does not publish stale discovery when owner is %s during association',
    async (change) => {
      const workspace = new FakeWorkspace('ws1');
      workspace.associateResult = false;
      workspace.metas.set(
        sid('s1'),
        makeMeta({
          project: { kind: 'github', repoFullName: 'owner/repo' } as SessionMeta['project'],
          branchName: 'feat/x',
        })
      );
      workspace.associateEffect = () => {
        if (change === 'deleted') workspace.metas.delete(sid('s1'));
        else
          workspace.metas.set(
            sid('s1'),
            makeMeta({
              project: {
                kind: 'github',
                repoFullName: change === 'repo' ? 'owner/other' : 'owner/repo',
              } as SessionMeta['project'],
              branchName: change === 'branch' ? 'feat/other' : 'feat/x',
              machineId: change === 'migrated' ? ('machine-2' as MachineId) : LOCAL_MACHINE,
            })
          );
      };
      clientHandler = async (batch) => {
        const outcome = successOutcome(batch);
        if (outcome.kind === 'success')
          for (const discovery of outcome.batch.discoveries) discovery.prs = [observation(55)];
        return outcome;
      };
      await startWith([workspace]);
      expect(workspace.metas.get(sid('s1'))?.pullRequests).toBeUndefined();
      expect(workspace.writtenPatches).toEqual([]);
      expect(scheduler.peekState().discoveryFingerprints['ws1:s1']).toBeUndefined();
    }
  );

  it('retries failed metadata publication even after webhook association succeeded', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(sid('s1'), repoSession('owner/repo'));
    workspace.writeEffect = () => {
      throw new Error('synthetic metadata write failure');
    };
    clientHandler = async (batch) => {
      const outcome = successOutcome(batch);
      if (outcome.kind === 'success')
        for (const discovery of outcome.batch.discoveries) discovery.prs = [observation(55)];
      return outcome;
    };
    await startWith([workspace]);
    expect(workspace.metas.get(sid('s1'))?.pullRequests).toBeUndefined();
    expect(scheduler.peekState().discoveryFingerprints['ws1:s1']).toBeUndefined();
    workspace.writeEffect = null;
    await advance(config.lowMinIntervalMs);
    expect(workspace.metas.get(sid('s1'))?.pullRequests).toEqual([prMeta(55)]);
    expect(scheduler.peekState().discoveryFingerprints['ws1:s1']).toBe(
      computeDiscoveryFingerprint('owner/repo', 'feat/x')
    );
    expect(workspace.associateCalls).toHaveLength(1);
  });

  it('a malformed discovery alias is not a confirmed empty result (no idle-terminal)', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(
      sid('s1'),
      makeMeta({
        project: { kind: 'github', repoFullName: 'owner/repo' } as SessionMeta['project'],
        branchName: 'feat/x',
        pullRequests: [prMeta(9, 'merged')],
      })
    );
    clientHandler = async (batch) => {
      const outcome = successOutcome(batch);
      if (outcome.kind === 'success') {
        outcome.batch.discoveries = outcome.batch.discoveries.map((discovery) => ({
          ...discovery,
          prs: [],
          ok: false,
        }));
      }
      return outcome;
    };
    await startWith([workspace]);
    expect(calls()).toHaveLength(1);
    expect(scheduler.peekState().discoveryFingerprints['ws1:s1']).toBeUndefined();

    // Still due: retried at the attempt floor instead of going idle.
    await advance(config.lowMinIntervalMs);
    expect(calls()).toHaveLength(2);
  });

  it('idle-terminal: a terminal current PR stops discovery until the branch changes', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(
      sid('s1'),
      makeMeta({
        project: { kind: 'github', repoFullName: 'owner/repo' } as SessionMeta['project'],
        branchName: 'feat/x',
        pullRequests: [prMeta(9, 'merged')],
      })
    );
    await startWith([workspace]);
    // One discovery pass records the context fingerprint...
    expect(calls()).toHaveLength(1);
    expect(scheduler.peekState().discoveryFingerprints['ws1:s1']).toBe(
      computeDiscoveryFingerprint('owner/repo', 'feat/x')
    );

    // ...after which the terminal owner consumes no quota at all.
    await advance(45 * 60_000);
    expect(calls()).toHaveLength(1);

    // A branch switch re-enables discovery immediately (fresh target key —
    // it does NOT inherit the old branch's success stamp).
    workspace.metas.set(sid('s1'), {
      ...workspace.metas.get(sid('s1'))!,
      branchName: 'feat/next',
    });
    workspace.notifyMetaChanged(sid('s1'));
    await advance(5_000);
    expect(calls()).toHaveLength(2);
    expect(calls()[1]?.batch.variables).toMatchObject({ b0: 'feat/next' });
  });

  it.each([false, true])(
    'rediscovers a new PR on an idle terminal branch after child activity (project=%s)',
    async (project) => {
      const workspace = new FakeWorkspace('ws1');
      workspace.metas.set(
        sid('s1'),
        makeMeta({
          project: { kind: 'github', repoFullName: 'owner/repo' } as SessionMeta['project'],
          branchName: 'feat/x',
          ...(project
            ? {
                projectRun: {
                  members: {
                    a: {
                      src: { kind: 'github', repoFullName: 'owner/other' },
                      branch: 'feat/x',
                      base: 'main',
                    },
                    b: {
                      src: { kind: 'github', repoFullName: 'owner/repo' },
                      branch: 'feat/x',
                      base: 'main',
                    },
                  },
                } as never,
              }
            : {}),
          pullRequests: [
            ...(project
              ? [{ url: 'https://github.com/owner/other/pull/8', status: 'merged' as const }]
              : []),
            prMeta(9, 'merged'),
          ],
          lastMessageAt: T0,
        })
      );
      workspace.metas.set(
        sid('child'),
        makeMeta({ parentSessionId: sid('s1'), lastMessageAt: T0 })
      );
      await startWith([workspace]);
      await advance(60_000);
      expect(Object.keys(stateStore.getStored().targets)).toHaveLength(0);
      // A restart retains the checkpoint even though transient target success was pruned.
      scheduler.stop();
      await scheduler.settle();
      scheduler = makeScheduler();
      await startWith([workspace]);
      const idleCalls = calls().length;
      await advance(config.highIntervalMs);
      expect(calls()).toHaveLength(idleCalls);
      clientHandler = async (batch) => {
        const outcome = successOutcome(batch);
        if (outcome.kind === 'success' && batch.variables.name === 'repo')
          for (const discovery of outcome.batch.discoveries) discovery.prs = [observation(10)];
        return outcome;
      };
      workspace.metas.set(
        sid('child'),
        makeMeta({ parentSessionId: sid('s1'), lastMessageAt: now })
      );
      workspace.notifyMetaChanged(sid('child'));
      await advance(config.highIntervalMs);
      expect(workspace.metas.get(sid('s1'))?.pullRequests).toContainEqual(prMeta(10));
      expect(workspace.metas.get(sid('s1'))?.pullRequests).toContainEqual(prMeta(9, 'merged'));
      if (project)
        expect(workspace.metas.get(sid('s1'))?.pullRequests).toContainEqual({
          url: 'https://github.com/owner/other/pull/8',
          status: 'merged',
        });
    }
  );

  it('does not acknowledge activity arriving during a discovery request', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(
      sid('s1'),
      makeMeta({
        project: { kind: 'github', repoFullName: 'owner/repo' } as SessionMeta['project'],
        branchName: 'feat/x',
        pullRequests: [prMeta(9, 'merged')],
        lastMessageAt: T0,
      })
    );
    let first = true;
    clientHandler = async (batch) => {
      const outcome = successOutcome(batch);
      if (first) {
        first = false;
        workspace.metas.set(sid('s1'), {
          ...workspace.metas.get(sid('s1'))!,
          lastMessageAt: T0 + 1,
        });
        workspace.notifyMetaChanged(sid('s1'));
      } else if (outcome.kind === 'success') {
        for (const discovery of outcome.batch.discoveries) discovery.prs = [observation(10)];
      }
      return outcome;
    };
    await startWith([workspace]);
    expect(stateStore.getStored().discoveryFingerprints['ws1:s1']).toBe(
      computeDiscoveryFingerprint('owner/repo', 'feat/x', T0)
    );
    await advance(config.highIntervalMs);
    expect(workspace.metas.get(sid('s1'))?.pullRequests).toContainEqual(prMeta(10));
    expect(stateStore.getStored().discoveryFingerprints['ws1:s1']).toBe(
      computeDiscoveryFingerprint('owner/repo', 'feat/x', T0 + 1)
    );
  });

  it('drops in-flight discovery results when the branch switched mid-request', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(
      sid('s1'),
      makeMeta({
        project: { kind: 'github', repoFullName: 'owner/repo' } as SessionMeta['project'],
        branchName: 'feat/x',
      })
    );
    clientHandler = async (batch) => {
      // The session switches branches while the GitHub request is in flight:
      // the results belong to the OLD branch and must not associate its PR.
      workspace.metas.set(sid('s1'), {
        ...workspace.metas.get(sid('s1'))!,
        branchName: 'feat/other',
      });
      const outcome = successOutcome(batch);
      if (outcome.kind === 'success') {
        outcome.batch.discoveries = outcome.batch.discoveries.map((discovery) => ({
          ...discovery,
          prs: [observation(55)],
        }));
      }
      return outcome;
    };
    await startWith([workspace]);

    expect(workspace.associateCalls).toHaveLength(0);
    expect(workspace.metas.get(sid('s1'))?.pullRequests).toBeUndefined();
    expect(scheduler.peekState().discoveryFingerprints['ws1:s1']).toBeUndefined();
  });

  it('keeps in-flight results when a session switches to a direct local project with the same GitHub context', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(
      sid('s1'),
      makeMeta({
        project: { kind: 'github', repoFullName: 'owner/repo' } as SessionMeta['project'],
        branchName: 'feat/x',
      })
    );
    clientHandler = async (batch) => {
      workspace.metas.set(sid('s1'), {
        ...workspace.metas.get(sid('s1'))!,
        project: {
          kind: 'local',
          githubRepoFullName: 'owner/repo',
        } as SessionMeta['project'],
      });
      const outcome = successOutcome(batch);
      if (outcome.kind === 'success') {
        outcome.batch.discoveries = outcome.batch.discoveries.map((discovery) => ({
          ...discovery,
          prs: [observation(55)],
        }));
      }
      return outcome;
    };
    await startWith([workspace]);

    expect(workspace.associateCalls).toHaveLength(1);
    expect(workspace.metas.get(sid('s1'))?.pullRequests).toEqual([prMeta(55)]);
    expect(scheduler.peekState().discoveryFingerprints['ws1:s1']).toBe(
      computeDiscoveryFingerprint('owner/repo', 'feat/x')
    );
  });

  it('does not write or associate for an owner that migrated machines mid-poll', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(sid('s1'), makeMeta({ pullRequests: [prMeta(11)] }));
    await startWith([workspace]);

    clientHandler = async (batch) => {
      workspace.metas.set(sid('s1'), {
        ...workspace.metas.get(sid('s1'))!,
        machineId: 'machine-2' as MachineId,
      });
      const outcome = successOutcome(batch);
      if (outcome.kind === 'success') {
        const first = outcome.batch.pullRequests[0];
        if (first?.pr) {
          first.pr.status = 'merged';
        }
      }
      return outcome;
    };
    await advance(config.lowStatusIntervalMs);

    expect(workspace.writtenPatches).toHaveLength(0);
    expect(workspace.metas.get(sid('s1'))?.pullRequests).toEqual([prMeta(11)]);
  });

  it('truncated targets are not starved: the tail forms the next batch', async () => {
    scheduler = makeScheduler({ maxAliasesPerQuery: 2 });
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(
      sid('s1'),
      makeMeta({ pullRequests: [prMeta(11), prMeta(12), prMeta(13)] })
    );
    await startWith([workspace]);

    // First call covers the alias budget; the truncated PR was never stamped
    // as attempted, so it stays due and gets its own batch on the next wake.
    expect(calls()).toHaveLength(1);
    expect(calls()[0]?.batch.statusAliases.map((alias) => alias.prNumber)).toEqual([11, 12]);
    await advance(MAX_WAKE_TEST_MS);
    expect(calls().length).toBeGreaterThanOrEqual(2);
    expect(calls()[1]?.batch.statusAliases.map((alias) => alias.prNumber)).toEqual([13]);
  });

  it('a stuck initial sync never blocks other workspaces, and is retried bounded', async () => {
    const stuck = new FakeWorkspace('ws-stuck');
    stuck.initialSyncResult = false;
    stuck.waitForInitialSync.mockImplementationOnce(async (timeoutMs?: number) => {
      await new Promise((resolve) => setTimeout(resolve, timeoutMs));
      return false;
    });
    stuck.metas.set(sid('s1'), makeMeta({ pullRequests: [prMeta(11)] }));
    const healthy = new FakeWorkspace('ws-ok');
    healthy.metas.set(
      sid('s2'),
      makeMeta({
        pullRequests: [{ url: 'https://github.com/owner/repo2/pull/22', status: 'open' }],
      })
    );

    scheduler.start();
    scheduler.registerWorkspace(stuck.handle());
    scheduler.registerWorkspace(healthy.handle());
    await advance(1);

    // The healthy workspace initializes and polls despite the stuck one.
    expect(calls()).toHaveLength(1);
    expect(calls()[0]?.batch.variables).toMatchObject({ owner: 'owner', name: 'repo2' });

    // The stuck workspace is not enumerated while its real-duration bounded
    // wait is pending, and that wait does not occupy the shared poll chain.
    await advance(INITIAL_SYNC_WAIT_MS);
    expect(calls()).toHaveLength(1);

    stuck.initialSyncResult = true;
    await advance(INITIAL_SYNC_RETRY_MS);
    expect(calls()).toHaveLength(2);
    expect(calls()[1]?.batch.variables).toMatchObject({ owner: 'owner', name: 'repo' });
  });

  it('does not associate or write meta when the session is deleted mid-poll', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(
      sid('s1'),
      makeMeta({
        project: { kind: 'github', repoFullName: 'owner/repo' } as SessionMeta['project'],
        branchName: 'feat/x',
      })
    );
    clientHandler = async (batch) => {
      // Session deleted while the GitHub request is in flight.
      workspace.metas.delete(sid('s1'));
      const outcome = successOutcome(batch);
      if (outcome.kind === 'success') {
        outcome.batch.discoveries = outcome.batch.discoveries.map((discovery) => ({
          ...discovery,
          prs: [observation(55)],
        }));
      }
      return outcome;
    };
    await startWith([workspace]);

    // The backend endpoint does not validate session existence — the poller must.
    expect(workspace.associateCalls).toHaveLength(0);
    expect(workspace.writtenPatches).toHaveLength(0);
    expect(workspace.metas.has(sid('s1'))).toBe(false);
  });

  it('does not write status to a session deleted mid-poll', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(sid('s1'), makeMeta({ pullRequests: [prMeta(11)] }));
    await startWith([workspace]);
    expect(workspace.writtenPatches).toHaveLength(0);

    clientHandler = async (batch) => {
      workspace.metas.delete(sid('s1'));
      const outcome = successOutcome(batch);
      if (outcome.kind === 'success') {
        const first = outcome.batch.pullRequests[0];
        if (first?.pr) {
          first.pr.status = 'merged';
        }
      }
      return outcome;
    };
    await advance(config.lowStatusIntervalMs);

    expect(workspace.writtenPatches).toHaveLength(0);
    expect(workspace.metas.has(sid('s1'))).toBe(false);
  });

  it('normalizes child tabs to the owner session in the write path', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(sid('owner'), makeMeta({ pullRequests: [prMeta(11)] }));
    workspace.metas.set(sid('child'), makeMeta({ parentSessionId: sid('owner') }));
    await startWith([workspace]);

    clientHandler = async (batch) => {
      const outcome = successOutcome(batch);
      if (outcome.kind === 'success') {
        const first = outcome.batch.pullRequests[0];
        if (first?.pr) {
          first.pr.status = 'closed';
        }
      }
      return outcome;
    };
    await advance(config.lowStatusIntervalMs);

    expect(workspace.writtenPatches).toHaveLength(1);
    expect(workspace.writtenPatches[0]?.sessionId).toBe(sid('owner'));
    expect(workspace.metas.get(sid('owner'))?.pullRequests).toEqual([prMeta(11, 'closed')]);
  });

  it('scopes owner observations to contained Tabs for automation consumers', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(sid('owner'), makeMeta({ id: sid('owner'), pullRequests: [prMeta(11)] }));
    workspace.metas.set(
      sid('child'),
      makeMeta({ id: sid('child'), parentSessionId: sid('owner') })
    );
    const observed: Array<{ metaId: string; members: string[] }> = [];
    workspace.automationHooks = {
      recordObservations: async (meta, _repo, _prs, _observedAt, members) => {
        observed.push({
          metaId: meta.id,
          members: (members ?? []).map((member) => member.id),
        });
      },
    };
    await startWith([workspace]);
    await advance(config.lowStatusIntervalMs);

    expect(observed).not.toHaveLength(0);
    for (const batch of observed) {
      expect(batch.metaId).toBe(sid('owner'));
      expect(batch.members).toEqual([sid('owner'), sid('child')]);
    }
  });

  it('raises an owner to the delivery lane when only its child Tab enables Auto delivery', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(
      sid('owner'),
      makeMeta({
        pullRequests: [prMeta(11)],
        lastMessageAt: now - config.activityWindowMs - 60_000,
      })
    );
    workspace.metas.set(sid('child'), makeMeta({ parentSessionId: sid('owner') }));
    workspace.automationHooks = {
      deliveryObservationOwners: () => new Set([sid('child')]),
    };
    await startWith([workspace]);
    const initial = calls().length;
    await advance(config.highIntervalMs);
    expect(calls().length).toBeGreaterThan(initial);
  });

  it('charges the retried call to the replacement credential scope', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(sid('s1'), makeMeta({ pullRequests: [prMeta(11)] }));
    await startWith([workspace]);

    workspace.replacementCredential = {
      token: 'token-2',
      source: 'managed',
      credentialScope: 'managed:scope-2',
    };
    clientHandler = async (batch, token) => {
      if (token === 'token-1') {
        return { kind: 'token-invalid', message: 'expired' };
      }
      return successOutcome(batch);
    };
    await advance(config.lowStatusIntervalMs);

    expect(workspace.invalidateCredential).toHaveBeenCalledTimes(1);
    expect(calls()).toHaveLength(3); // initial + invalid + retried with token-2
    expect(calls()[2]?.token).toBe('token-2');
    const scopes = scheduler.peekState().scopes;
    // Quota for the retried call is spent on scope-2, not the invalid scope-1.
    expect(scopes['managed:scope-2']?.tokens).toBeLessThan(config.bucketCapacityPoints);
    expect(scopes['managed:scope-1']?.tokens ?? config.bucketCapacityPoints).toBe(
      config.bucketCapacityPoints
    );
  });

  it('does not retry with a replacement credential whose scope is frozen', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(sid('s1'), makeMeta({ pullRequests: [prMeta(11)] }));
    await startWith([workspace]);

    workspace.replacementCredential = {
      token: 'token-2',
      source: 'managed',
      credentialScope: 'managed:scope-2',
    };
    scheduler.peekState().scopes['managed:scope-2'] = {
      tokens: config.bucketCapacityPoints,
      updatedAtMs: now,
      frozenUntilMs: now + 10 * 60_000,
    };
    clientHandler = async () => ({ kind: 'token-invalid', message: 'expired' });

    await advance(config.lowStatusIntervalMs);

    expect(calls()).toHaveLength(2); // initial + invalid token; no token-2 request
    expect(calls().some((call) => call.token === 'token-2')).toBe(false);
    expect(scheduler.counters.skips).toBe(1);
  });

  it('does not retry with a replacement credential whose repo is cooling down', async () => {
    const workspace = new FakeWorkspace('ws1');
    workspace.metas.set(sid('s1'), makeMeta({ pullRequests: [prMeta(11)] }));
    await startWith([workspace]);

    workspace.replacementCredential = {
      token: 'token-2',
      source: 'managed',
      credentialScope: 'managed:scope-2',
    };
    scheduler.peekState().repoCooldowns['managed:scope-2:owner/repo'] = {
      consecutiveFailures: 1,
      nextRetryAtMs: now + 10 * 60_000,
      lastErrorKind: 'repo-not-found-or-forbidden',
    };
    clientHandler = async () => ({ kind: 'token-invalid', message: 'expired' });

    await advance(config.lowStatusIntervalMs);

    expect(calls()).toHaveLength(2); // initial + invalid token; no token-2 request
    expect(calls().some((call) => call.token === 'token-2')).toBe(false);
  });

  describe('PR event listeners', () => {
    const prUrl = prMeta(11).url;
    let prState: Partial<PrObservation>;

    /** An active session on `feat/x`, so both the status and the discovery timer are fast. */
    async function startActive(
      hooks: FakeWorkspace['automationHooks'] = {}
    ): Promise<FakeWorkspace> {
      const workspace = new FakeWorkspace('ws1');
      workspace.automationHooks = hooks;
      workspace.metas.set(
        sid('s1'),
        makeMeta({
          project: { kind: 'github', repoFullName: 'owner/repo' } as SessionMeta['project'],
          branchName: 'feat/x',
          lastMessageAt: now + 60 * 60_000,
          pullRequests: [prMeta(11)],
        })
      );
      await startWith([workspace]);
      await advance(config.highIntervalMs + 1_000);
      return workspace;
    }

    async function callsDuring(ms: number): Promise<number> {
      const before = calls().length;
      await advance(ms);
      return calls().length - before;
    }

    beforeEach(() => {
      prState = { ciState: 'p', mergeState: 'b' };
      clientHandler = async (batch) => {
        const outcome = successOutcome(batch);
        if (outcome.kind === 'success')
          for (const item of outcome.batch.pullRequests)
            item.pr = observation(item.prNumber, prState);
        return outcome;
      };
    });

    it('replaces the fast timer with events, and restores it when the listener detaches', async () => {
      await startActive();
      expect(followed).toEqual([prUrl]);
      expect(await callsDuring(config.lowStatusIntervalMs)).toBe(15);

      scheduler.onPullRequestSignal(prUrl, 'attached');
      expect(await callsDuring(config.highIntervalMs)).toBe(1);
      expect(await callsDuring(config.lowStatusIntervalMs)).toBe(5);

      await advance(30_000);
      prState = { ciState: 's', mergeState: 'c' };
      scheduler.onPullRequestSignal(prUrl, 'changed');
      expect(await callsDuring(1_000)).toBe(1);
      expect(followed).toEqual([prUrl]);
      expect(await callsDuring(config.lowStatusIntervalMs - 2_000)).toBe(0);
      expect(await callsDuring(2_000)).toBe(1);

      scheduler.onPullRequestSignal(prUrl, 'detached');
      expect(await callsDuring(config.lowStatusIntervalMs)).toBe(15);
    });

    it('keeps the fast timer for a branch that has no PR yet', async () => {
      prState = { ciState: 's', mergeState: 'c' };
      const workspace = await startActive();
      scheduler.onPullRequestSignal(prUrl, 'attached');
      await advance(config.highIntervalMs);
      workspace.metas.set(sid('s1'), { ...workspace.metas.get(sid('s1'))!, branchName: 'feat/y' });
      workspace.notifyMetaChanged(sid('s1'));
      await advance(3_000);
      const before = calls().length;
      await advance(60_000);
      const searched = calls()
        .slice(before)
        .map(({ batch }) => batch.discoveryAliases[0]?.branch);
      expect(searched).toEqual(['feat/y', 'feat/y', 'feat/y']);
    });

    it('keeps reading a settled PR every minute while Auto delivery waits on it', async () => {
      prState = { ciState: 's', mergeState: 'c' };
      await startActive({ deliveryObservationOwners: () => new Set([sid('s1')]) });
      scheduler.onPullRequestSignal(prUrl, 'attached');
      await advance(config.highIntervalMs);
      expect(await callsDuring(config.lowStatusIntervalMs)).toBe(5);
    });

    it('reads a background PR with running checks on its events', async () => {
      const workspace = new FakeWorkspace('ws1');
      workspace.metas.set(
        sid('s1'),
        makeMeta({
          pullRequests: [prMeta(11)],
          pullRequestState: { [prUrl]: { s: 'p', m: 'b', t: now } },
        })
      );
      await startWith([workspace]);
      expect(followed).toEqual([prUrl]);
      await advance(1_000);
      scheduler.onPullRequestSignal(prUrl, 'attached');
      expect(await callsDuring(config.highIntervalMs)).toBe(1);
      await advance(config.highIntervalMs);
      scheduler.onPullRequestSignal(prUrl, 'changed');
      expect(await callsDuring(1_000)).toBe(1);
    });

    it('runs gh for a viewed PR, reads on its events, and stops it with the poller', async () => {
      const table = new FakeProcessTable();
      let spawnedPid: number | undefined;
      const poller = makePrStatusPoller({
        config,
        stateStore: stateStore.store,
        logger,
        client,
        nodeProcess: {
          ...table.api,
          spawn: (...args) => {
            const child = table.api.spawn(...args);
            spawnedPid = child.pid;
            return child;
          },
        },
        nowMs: () => now,
      });
      const workspace = new FakeWorkspace('ws1');
      workspace.metas.set(sid('s1'), makeMeta({ lastMessageAt: now, pullRequests: [prMeta(11)] }));
      Effect.runSync(poller.start);
      poller.registerWorkspace(workspace.handle());
      await advance(15_000);
      expect(table.spawned.map(({ command }) => command)).toEqual(['gh']);
      const pid = spawnedPid ?? 0;
      const listener = table.childOf(pid);

      const before = calls().length;
      listener?.stderr.write('Listening for events.\n');
      await advance(config.activeStatusIntervalMs - 10_000);
      expect(calls().length - before).toBe(1);
      listener?.stdout.write('{}\n');
      await advance(1_000);
      expect(calls().length - before).toBe(2);

      const stopped = Effect.runPromise(poller.stop);
      await advance(5_000);
      await stopped;
      expect(table.isAlive(pid)).toBe(false);
    });

    it('never reads more often than the fast timer, however many events arrive', async () => {
      await startActive();
      scheduler.onPullRequestSignal(prUrl, 'attached');
      const before = calls().length;
      for (let second = 0; second < 60; second += 1) {
        scheduler.onPullRequestSignal(prUrl, 'changed');
        await advance(1_000);
      }
      expect(calls().length - before).toBe(3);
    });

    it('reads again when an event lands during a query', async () => {
      await startActive();
      scheduler.onPullRequestSignal(prUrl, 'attached');
      await advance(2 * config.highIntervalMs);
      const answer = Promise.withResolvers<void>();
      const respond = clientHandler;
      clientHandler = async (batch, token) => {
        await answer.promise;
        return respond(batch, token);
      };
      const before = calls().length;
      scheduler.onPullRequestSignal(prUrl, 'changed');
      await vi.advanceTimersByTimeAsync(0);
      expect(calls().length - before).toBe(1);
      now += 1_000;
      scheduler.onPullRequestSignal(prUrl, 'changed');
      now += 1_000;
      answer.resolve();
      expect(await callsDuring(config.highIntervalMs)).toBe(1);
    });

    it('keeps an event due when the query it caused fails', async () => {
      await startActive();
      scheduler.onPullRequestSignal(prUrl, 'attached');
      await advance(2 * config.highIntervalMs);
      const respond = clientHandler;
      clientHandler = async () => ({ kind: 'network-error', message: 'offline' });
      scheduler.onPullRequestSignal(prUrl, 'changed');
      expect(await callsDuring(1_000)).toBe(1);
      clientHandler = respond;
      expect(await callsDuring(config.highIntervalMs)).toBe(1);
    });
  });

  describe('explicit PR links', () => {
    const linkedUrl = 'https://github.com/owner/repo/pull/3019';
    const link = (url: string, k: 'l' | 'u' = 'l', t = T0) => ({
      [`prLink:${url.toLowerCase()}`]: { k, o: 's' as const, t },
    });

    it('associates a PR the agent created from another branch and links it for hosted webhooks', async () => {
      const workspace = new FakeWorkspace('ws1');
      workspace.metas.set(
        sid('s1'),
        makeMeta({
          ...repoSession('owner/repo'),
          branchName: 'session/68583a0c',
          ...link(linkedUrl),
        })
      );
      clientHandler = async (batch) => {
        const result = successOutcome(batch);
        if (result.kind === 'success')
          for (const item of result.batch.pullRequests)
            item.pr = observation(item.prNumber, { headRefName: 'agy-remote-login', ciState: 'p' });
        return result;
      };
      await startWith([workspace]);
      expect(calls()[0]?.batch.statusAliases.map((alias) => alias.prNumber)).toEqual([3019]);
      expect(workspace.metas.get(sid('s1'))?.pullRequests).toEqual([
        { url: linkedUrl, status: 'open' },
      ]);
      expect(workspace.metas.get(sid('s1'))?.pullRequestState?.[linkedUrl]?.s).toBe('p');
      expect(workspace.associateCalls).toMatchObject([
        { prNumber: 3019, prUrl: linkedUrl, branch: 'agy-remote-login', ownerSessionId: 's1' },
      ]);
      // Once associated it is an ordinary status target; the next poll leaves the list as is.
      await advance(config.lowStatusIntervalMs);
      expect(workspace.metas.get(sid('s1'))?.pullRequests).toEqual([
        { url: linkedUrl, status: 'open' },
      ]);
    });

    it('keeps an explicitly linked PR current over a newer PR discovered on the runtime branch', async () => {
      const workspace = new FakeWorkspace('ws1');
      workspace.metas.set(
        sid('s1'),
        makeMeta({ ...repoSession('owner/repo'), pullRequests: [prMeta(11)], ...link(linkedUrl) })
      );
      clientHandler = async (batch) => {
        const result = successOutcome(batch);
        if (result.kind === 'success')
          for (const item of result.batch.pullRequests)
            item.pr = observation(item.prNumber, {
              headRefName: item.prNumber === 3019 ? 'elsewhere' : 'feat/x',
              updatedAt: item.prNumber === 3019 ? '2026-07-18T00:00:00Z' : '2026-07-17T00:00:00Z',
            });
        return result;
      };
      await startWith([workspace]);
      expect(workspace.metas.get(sid('s1'))?.pullRequests?.map((pr) => pr.url)).toEqual([
        prMeta(11).url,
        linkedUrl,
      ]);
      // Several open PRs of one Session are all polled.
      await advance(config.lowStatusIntervalMs);
      expect(
        calls()
          .at(-1)
          ?.batch.statusAliases.map((alias) => alias.prNumber)
          .sort()
      ).toEqual([11, 3019]);
    });

    it('keeps the current PR when two associated open PRs alternate provider updates', async () => {
      for (const [first, second] of [
        [11, 3019], // branch PR, then a PR linked from elsewhere (current)
        [3018, 3019], // two linked PRs
      ] as const) {
        const workspace = new FakeWorkspace('ws1');
        const firstUrl = prMeta(first).url;
        const secondUrl = prMeta(second).url;
        workspace.metas.set(
          sid('s1'),
          makeMeta({
            ...repoSession('owner/repo'),
            pullRequests: [prMeta(first), prMeta(second)],
            ...(first === 11 ? {} : link(firstUrl)),
            ...link(secondUrl, 'l', T0 + 1),
          })
        );
        let round = 0;
        clientHandler = async (batch) => {
          round += 1;
          const result = successOutcome(batch);
          if (result.kind === 'success')
            for (const item of result.batch.pullRequests) {
              // Both PRs keep receiving provider updates; which one is newest alternates.
              const newer = (round % 2 === 1) === (item.prNumber === first);
              const hour = String(2 * round - (newer ? 0 : 1)).padStart(2, '0');
              item.pr = observation(item.prNumber, {
                headRefName: item.prNumber === 11 ? 'feat/x' : 'elsewhere',
                updatedAt: `2026-07-18T${hour}:00:00Z`,
              });
            }
          return result;
        };
        scheduler.stop();
        scheduler = makeScheduler();
        await startWith([workspace]);
        const orders: string[][] = [];
        for (let index = 0; index < 3; index += 1) {
          await advance(config.lowStatusIntervalMs);
          orders.push(workspace.metas.get(sid('s1'))?.pullRequests?.map((pr) => pr.url) ?? []);
        }
        expect(round).toBeGreaterThanOrEqual(4);
        // Every round, including those where the older PR received the newest update.
        expect(orders).toEqual([
          [firstUrl, secondUrl],
          [firstUrl, secondUrl],
          [firstUrl, secondUrl],
        ]);
      }
    });

    it('makes a newly linked PR current even when the branch PR was updated later', async () => {
      const workspace = new FakeWorkspace('ws1');
      workspace.metas.set(
        sid('s1'),
        makeMeta({ ...repoSession('owner/repo'), pullRequests: [prMeta(11)], ...link(linkedUrl) })
      );
      clientHandler = async (batch) => {
        const result = successOutcome(batch);
        if (result.kind === 'success')
          for (const item of result.batch.pullRequests)
            item.pr = observation(item.prNumber, {
              headRefName: item.prNumber === 11 ? 'feat/x' : 'elsewhere',
              updatedAt: item.prNumber === 11 ? '2026-07-20T00:00:00Z' : '2026-07-17T00:00:00Z',
            });
        return result;
      };
      await startWith([workspace]);
      await advance(config.lowStatusIntervalMs);
      expect(workspace.metas.get(sid('s1'))?.pullRequests?.map((pr) => pr.url)).toEqual([
        prMeta(11).url,
        linkedUrl,
      ]);
    });

    it('lets a terminal linked PR yield to an open branch PR', async () => {
      const workspace = new FakeWorkspace('ws1');
      workspace.metas.set(
        sid('s1'),
        makeMeta({
          ...repoSession('owner/repo'),
          pullRequests: [prMeta(11), { url: linkedUrl, status: 'open' }],
          ...link(linkedUrl),
        })
      );
      clientHandler = async (batch) => {
        const result = successOutcome(batch);
        if (result.kind === 'success')
          for (const item of result.batch.pullRequests)
            item.pr = observation(item.prNumber, {
              headRefName: item.prNumber === 11 ? 'feat/x' : 'elsewhere',
              status: item.prNumber === 3019 ? 'merged' : 'open',
              updatedAt: '2026-07-18T00:00:00Z',
            });
        return result;
      };
      await startWith([workspace]);
      expect(workspace.metas.get(sid('s1'))?.pullRequests).toEqual([
        { url: linkedUrl, status: 'merged' },
        { url: prMeta(11).url, status: 'open' },
      ]);
    });

    it('removes an unlinked PR without querying it and never rediscovers it on the branch', async () => {
      const workspace = new FakeWorkspace('ws1');
      workspace.metas.set(
        sid('s1'),
        makeMeta({
          ...repoSession('owner/repo'),
          pullRequests: [prMeta(11)],
          ...link(prMeta(11).url, 'u'),
        })
      );
      clientHandler = async (batch) => {
        const result = successOutcome(batch);
        if (result.kind === 'success')
          for (const discovery of result.batch.discoveries) discovery.prs = [observation(11)];
        return result;
      };
      await startWith([workspace]);
      expect(workspace.metas.get(sid('s1'))?.pullRequests).toEqual([]);
      expect(calls().every((call) => call.batch.statusAliases.length === 0)).toBe(true);
      await advance(config.lowDiscoveryIntervalMs);
      expect(calls().length).toBeGreaterThan(0);
      expect(workspace.metas.get(sid('s1'))?.pullRequests).toEqual([]);
      expect(workspace.associateCalls).toEqual([]);
      // Linking it again overrides the unlink.
      workspace.metas.set(sid('s1'), {
        ...workspace.metas.get(sid('s1'))!,
        ...link(prMeta(11).url, 'l', T0 + 1),
      });
      workspace.notifyMetaChanged(sid('s1'));
      await advance(config.lowDiscoveryIntervalMs);
      expect(workspace.metas.get(sid('s1'))?.pullRequests?.map((pr) => pr.url)).toEqual([
        prMeta(11).url,
      ]);
    });

    it('records an unreadable link once and never invents an association', async () => {
      const workspace = new FakeWorkspace('ws1');
      const missing = 'https://github.com/owner/repo/pull/404';
      workspace.metas.set(sid('s1'), makeMeta({ ...repoSession('owner/repo'), ...link(missing) }));
      clientHandler = async (batch) => {
        const result = successOutcome(batch);
        if (result.kind === 'success') for (const item of result.batch.pullRequests) item.pr = null;
        return result;
      };
      await startWith([workspace]);
      const meta = workspace.metas.get(sid('s1'));
      expect(meta?.pullRequests ?? []).toEqual([]);
      expect(meta?.[`prLinkCheck:${missing}`]).toEqual({ r: 'u', t: now });
      const writes = workspace.writtenPatches.length;
      await advance(config.lowDiscoveryIntervalMs);
      expect(workspace.writtenPatches.length).toBe(writes);
    });
  });

  describe('self-hosted GitLab MR polling', () => {
    async function withGitLabFixture(
      fetchImpl: typeof fetch,
      run: (gitHostService: import('@/lib/git-hosts').GitHostService) => Promise<void>
    ): Promise<void> {
      const fs = await import('node:fs');
      const os = await import('node:os');
      const path = await import('node:path');
      const { GitHostService } = await import('@/lib/git-hosts');
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-gl-poller-test-'));
      const gitHostService = new GitHostService({
        dataDir,
        nowMs: () => now,
        store: { readGlabConfigText: () => null },
        transport: { nowMs: () => now, fetchImpl },
      });
      try {
        await gitHostService.upsertInstance({
          kind: 'gitlab',
          baseUrl: 'https://git.corp.internal/gitlab',
          authMode: 'pat',
          token: 'glpat-internal-1',
        });
        await run(gitHostService);
      } finally {
        await gitHostService.dispose();
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    }

    it('discovers and updates self-hosted GitLab MRs with nested subgroups and never calls hosted GitHub association', async () => {
      const mrUrl = 'https://git.corp.internal/gitlab/org/team/app/-/merge_requests/19';
      const graphqlRequests: Array<{ url: string; token: string | null; fullPath?: string }> = [];
      await withGitLabFixture(
        (async (url: string | URL | Request, init?: RequestInit) => {
          const href = String(url);
          if (href.endsWith('/api/v4/user')) {
            return new Response(JSON.stringify({ id: 7, username: 'dev' }), { status: 200 });
          }
          if (href.endsWith('/api/v4/version')) {
            return new Response(JSON.stringify({ version: '17.6.0-ee' }), { status: 200 });
          }
          const headers = new Headers(init?.headers);
          const body = init?.body ? JSON.parse(String(init.body)) : {};
          if (body?.variables?.fullPath) {
            graphqlRequests.push({
              url: href,
              token: headers.get('Authorization'),
              fullPath: body.variables.fullPath,
            });
          }
          return new Response(
            JSON.stringify({
              data: {
                project: {
                  id: 'gid://gitlab/Project/101',
                  fullPath: 'org/team/app',
                  dOpen: {
                    nodes: [
                      {
                        iid: '19',
                        webUrl: mrUrl,
                        state: 'opened',
                        draft: false,
                        sourceBranch: 'feat/self-hosted',
                        updatedAt: '2026-07-17T10:00:00Z',
                        diffHeadSha: 'deadbeef',
                        conflicts: false,
                        mergeStatus: 'can_be_merged',
                        detailedMergeStatus: 'mergeable',
                        headPipeline: { status: 'SUCCESS' },
                      },
                    ],
                  },
                  dMerged: { nodes: [] },
                  dClosed: { nodes: [] },
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }) as typeof fetch,
        async (gitHostService) => {
          const workspace = new FakeWorkspace('ws1');
          workspace.metas.set(
            sid('s1'),
            makeMeta({
              project: {
                kind: 'local',
                localProjectId: 'local-project-gl' as never,
                remoteRepo: {
                  provider: 'gitlab',
                  baseUrl: 'https://git.corp.internal/gitlab',
                  repoPath: 'org/team/app',
                },
              },
              branchName: 'feat/self-hosted',
            })
          );

          scheduler = new PrPollScheduler({
            config,
            stateStore: stateStore.store,
            logger,
            client: {
              executeBatch: async () => {
                throw new Error('GitHub client must not run for GitLab');
              },
            },
            gitHostService,
            nowMs: () => now,
          });
          scheduler.start();
          scheduler.registerWorkspace(workspace.handle());
          await advance(1);

          expect(graphqlRequests).toEqual([
            {
              url: 'https://git.corp.internal/gitlab/api/graphql',
              token: 'Bearer glpat-internal-1',
              fullPath: 'org/team/app',
            },
          ]);
          const meta = workspace.metas.get(sid('s1'));
          expect(meta?.pullRequests).toEqual([{ url: mrUrl, status: 'open' }]);
          expect(meta?.pullRequestState?.[mrUrl]).toMatchObject({ s: 's', m: 'c' });
          expect(workspace.associateCalls).toEqual([]);
        }
      );
    });

    it('resolves explicit prLink for a self-hosted GitLab MR via status polling', async () => {
      const mrUrl = 'https://git.corp.internal/gitlab/org/team/app/-/merge_requests/42';
      await withGitLabFixture(
        (async (url: string | URL | Request) => {
          const href = String(url);
          if (href.endsWith('/api/v4/user')) {
            return new Response(JSON.stringify({ id: 7, username: 'dev' }), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              data: {
                project: {
                  fullPath: 'org/team/app',
                  statusMrs: {
                    nodes: [
                      {
                        iid: '42',
                        webUrl: mrUrl,
                        state: 'merged',
                        draft: false,
                        sourceBranch: 'feat/linked',
                        updatedAt: '2026-07-17T11:00:00Z',
                        diffHeadSha: 'cafebabe',
                        conflicts: false,
                        mergeStatus: 'can_be_merged',
                        detailedMergeStatus: 'merged',
                        headPipeline: { status: 'SUCCESS' },
                      },
                    ],
                  },
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }) as typeof fetch,
        async (gitHostService) => {
          const workspace = new FakeWorkspace('ws1');
          const linkPlan = planSessionPullRequestLink(undefined, mrUrl, 'user', T0);
          if (!linkPlan.ok) throw new Error(`unexpected link failure: ${linkPlan.reason}`);
          workspace.metas.set(
            sid('s1'),
            makeMeta({ [linkPlan.field]: linkPlan.value } as Partial<SessionMeta>)
          );

          scheduler = new PrPollScheduler({
            config,
            stateStore: stateStore.store,
            logger,
            client: {
              executeBatch: async () => {
                throw new Error('GitHub client must not run for GitLab');
              },
            },
            gitHostService,
            nowMs: () => now,
          });
          scheduler.start();
          scheduler.registerWorkspace(workspace.handle());
          await advance(1);

          const meta = workspace.metas.get(sid('s1'));
          expect(meta?.pullRequests).toEqual([{ url: mrUrl, status: 'merged' }]);
          expect(workspace.associateCalls).toEqual([]);
        }
      );
    });

    it('keeps subpath GitLab and GitHub projectRun members with identical repoPath isolated during writeback', async () => {
      const ghUrl = 'https://github.com/org/app/pull/5';
      const glUrl = 'https://git.corp.internal/gitlab/org/app/-/merge_requests/19';
      await withGitLabFixture(
        (async (url: string | URL | Request) => {
          const href = String(url);
          if (href.endsWith('/api/v4/user')) {
            return new Response(JSON.stringify({ id: 7, username: 'dev' }), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              data: {
                project: {
                  fullPath: 'org/app',
                  dOpen: {
                    nodes: [
                      {
                        iid: '19',
                        webUrl: glUrl,
                        state: 'opened',
                        draft: false,
                        sourceBranch: 'feat/gl-member',
                        updatedAt: '2026-07-17T12:00:00Z',
                        diffHeadSha: '1234abcd',
                        conflicts: false,
                        mergeStatus: 'can_be_merged',
                        detailedMergeStatus: 'mergeable',
                        headPipeline: { status: 'SUCCESS' },
                      },
                    ],
                  },
                  dMerged: { nodes: [] },
                  dClosed: { nodes: [] },
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }) as typeof fetch,
        async (gitHostService) => {
          const workspace = new FakeWorkspace('ws1');
          workspace.metas.set(
            sid('s1'),
            makeMeta({
              pullRequests: [{ url: ghUrl, status: 'open' }],
              projectRun: {
                projectId: 'proj-1',
                members: {
                  gh: {
                    src: { kind: 'github', repoFullName: 'org/app' },
                    base: 'main',
                    branch: 'feat/gh-member',
                  },
                  gl: {
                    src: {
                      kind: 'local',
                      machineId: LOCAL_MACHINE,
                      localProjectId: 'lp-gl' as never,
                    },
                    base: 'main',
                    branch: 'feat/gl-member',
                    remoteRepo: {
                      provider: 'gitlab',
                      baseUrl: 'https://git.corp.internal/gitlab',
                      repoPath: 'org/app',
                    },
                  },
                },
              },
            })
          );

          scheduler = new PrPollScheduler({
            config,
            stateStore: stateStore.store,
            logger,
            client: {
              executeBatch: async () => ({
                kind: 'success',
                batch: {
                  pullRequests: [
                    {
                      prNumber: 5,
                      ok: true,
                      pr: {
                        number: 5,
                        url: ghUrl,
                        status: 'open',
                        headRefName: 'feat/gh-member',
                        updatedAt: '2026-07-17T09:00:00Z',
                        ciState: 's',
                        mergeState: 'c',
                      },
                    },
                  ],
                  discoveries: [{ branch: 'feat/gh-member', ok: true, prs: [] }],
                  rateLimit: null,
                },
              }),
            },
            gitHostService,
            nowMs: () => now,
          });
          scheduler.start();
          scheduler.registerWorkspace(workspace.handle());
          await advance(1);

          const meta = workspace.metas.get(sid('s1'));
          expect(meta?.pullRequests).toEqual([
            { url: ghUrl, status: 'open' },
            { url: glUrl, status: 'open' },
          ]);
          expect(workspace.associateCalls).toEqual([]);
        }
      );
    });
  });

  it('refreshes low-lane merge-queue PRs at activeStatusIntervalMs and isolates unrelated projectRun members', async () => {
    const workspace = new FakeWorkspace('ws1');
    const prUrl = 'https://github.com/owner/app/pull/42';
    workspace.metas.set(
      sid('s1'),
      makeMeta({
        lastMessageAt: now - config.activityWindowMs - 60_000,
        pullRequests: [{ url: prUrl, status: 'open' }],
        pullRequestState: { [prUrl]: { s: 's', m: 'q', t: now - 10_000 } },
        projectRun: {
          id: 'proj-1' as never,
          name: 'Multi',
          root: '/tmp/multi',
          members: {
            app: {
              o: 0,
              src: { kind: 'github', repoFullName: 'owner/app' },
              placement: { kind: 'sibling' },
              path: 'app',
              access: 'worktree',
              base: 'main',
              branch: 'feat/queue',
              diff: { add: 10, del: 2, files: 1 },
            },
            otherChanged: {
              o: 1,
              src: { kind: 'github', repoFullName: 'owner/other' },
              placement: { kind: 'sibling' },
              path: 'other',
              access: 'worktree',
              base: 'main',
              branch: 'feat/queue',
              diff: { add: 1, del: 0, files: 1 },
            },
            untouched: {
              o: 2,
              src: { kind: 'github', repoFullName: 'owner/untouched' },
              placement: { kind: 'sibling' },
              path: 'untouched',
              access: 'worktree',
              base: 'main',
              branch: 'feat/queue',
              diff: { add: 0, del: 0, files: 0 },
              dirty: false,
              unpushed: false,
            },
          },
        },
      })
    );
    clientHandler = async (batch) => {
      const outcome = successOutcome(batch);
      if (outcome.kind === 'success') {
        for (const item of outcome.batch.pullRequests) {
          item.pr = observation(item.prNumber, {
            url: prUrl,
            status: 'open',
            ciState: 's',
            mergeState: 'q',
          });
        }
      }
      return outcome;
    };

    const repoOf = (call: { batch: PrPollBatchQuery }) =>
      `${call.batch.variables.owner}/${call.batch.variables.name}`;

    await startWith([workspace]);
    // Untouched zero-diff worktree member must never be polled.
    expect(calls().some((call) => repoOf(call) === 'owner/untouched')).toBe(false);

    const appCallsAfterStart = calls().filter((c) => repoOf(c) === 'owner/app').length;
    const otherCallsAfterStart = calls().filter((c) => repoOf(c) === 'owner/other').length;
    expect(appCallsAfterStart).toBe(1);
    expect(otherCallsAfterStart).toBe(1);

    // After activeStatusIntervalMs (60s), the queued PR refreshes without waiting 5m,
    // while unrelated repo `owner/other` stays on its 20m discovery cadence.
    await advance(config.activeStatusIntervalMs);
    expect(calls().filter((c) => repoOf(c) === 'owner/app').length).toBe(appCallsAfterStart + 1);
    expect(calls().filter((c) => repoOf(c) === 'owner/other').length).toBe(otherCallsAfterStart);

    // Even at lowStatusIntervalMs (5m), `owner/other` still does not ride `owner/app`'s status cadence.
    await advance(config.lowStatusIntervalMs - config.activeStatusIntervalMs);
    expect(calls().filter((c) => repoOf(c) === 'owner/other').length).toBe(otherCallsAfterStart);
  });

  it('pauses confirmed long-idle no-PR discovery and resumes immediately on viewing presence or new activity', async () => {
    const workspace = new FakeWorkspace('ws1');
    const idleLastMessageAt = now - config.idleDiscoveryStopAfterMs - 60_000;
    workspace.metas.set(
      sid('s1'),
      makeMeta({
        project: { kind: 'github', repoFullName: 'owner/repo' } as SessionMeta['project'],
        branchName: 'feat/old-branch',
        lastMessageAt: idleLastMessageAt,
      })
    );

    await startWith([workspace]);
    // First discovery runs once to confirm no PR and persist the fingerprint.
    expect(calls()).toHaveLength(1);
    expect(scheduler.peekState().discoveryFingerprints['ws1:s1']).toBe(
      computeDiscoveryFingerprint('owner/repo', 'feat/old-branch', idleLastMessageAt)
    );

    // Once confirmed and >7d idle, low-lane discovery pauses even past lowDiscoveryIntervalMs.
    await advance(config.lowDiscoveryIntervalMs + 60_000);
    expect(calls()).toHaveLength(1);

    // Viewing the session promotes it to the high lane and resumes discovery immediately.
    workspace.setPresence(viewingPresence(sid('s1'), now));
    await advance(1_000);
    expect(calls()).toHaveLength(2);

    // Clearing presence returns to low lane and pauses again.
    workspace.setPresence({});
    await advance(config.lowDiscoveryIntervalMs + 60_000);
    expect(calls()).toHaveLength(2);

    // New conversation activity updates lastMessageAt and wakes discovery after metadata debounce.
    workspace.metas.set(sid('s1'), {
      ...workspace.metas.get(sid('s1'))!,
      lastMessageAt: now,
    });
    workspace.notifyMetaChanged(sid('s1'));
    await advance(2_000);
    expect(calls()).toHaveLength(3);
  });

  it('does not starve discovery batches under exhausted quota across single or multiple credential scopes', async () => {
    const wsA = new FakeWorkspace('ws-a');
    // Pre-drain scope A's bucket using the real `updatedAtMs` field so every
    // dispatch on scope A genuinely competes for the 4 pts/min refill.
    const drainedState = emptyPrPollerState();
    drainedState.scopes['managed:scope-1'] = {
      tokens: 0,
      updatedAtMs: now,
    };
    stateStore = makeStateStore(drainedState);
    scheduler = makeScheduler();

    // Scope A: 3 high-lane repos with open PRs (every 20s -> 9 pts/min > 4 pts/min refill)
    // plus a 4th viewed high-lane repo waiting for its first PR discovery.
    for (const idx of [1, 2, 3]) {
      const repo = `owner/status-${idx}`;
      wsA.metas.set(
        sid(`s-high-${idx}`),
        makeMeta({
          project: { kind: 'github', repoFullName: repo } as SessionMeta['project'],
          branchName: `feat/s-${idx}`,
          lastMessageAt: now,
          pullRequests: [{ url: `https://github.com/${repo}/pull/${idx}`, status: 'open' }],
        })
      );
    }
    wsA.metas.set(
      sid('s-high-new'),
      makeMeta({
        project: { kind: 'github', repoFullName: 'owner/new-repo' } as SessionMeta['project'],
        branchName: 'feat/new',
        lastMessageAt: now,
      })
    );
    wsA.setPresence(viewingPresence(sid('s-high-new'), now));

    // Scope A: 5 low-lane queued-PR repos (60s cadence -> 5 pts/min > 4 pts/min refill)
    // competing with a low-lane repo waiting for first discovery.
    for (const idx of [1, 2, 3, 4, 5]) {
      const repo = `owner/low-q-${idx}`;
      const url = `https://github.com/${repo}/pull/${idx}`;
      wsA.metas.set(
        sid(`s-low-${idx}`),
        makeMeta({
          project: { kind: 'github', repoFullName: repo } as SessionMeta['project'],
          branchName: `feat/q-${idx}`,
          lastMessageAt: now - config.activityWindowMs - 60_000,
          pullRequests: [{ url, status: 'open' }],
          pullRequestState: { [url]: { s: 's', m: 'q', t: now - 10_000 } },
        })
      );
    }
    wsA.metas.set(
      sid('s-low-new'),
      makeMeta({
        project: { kind: 'github', repoFullName: 'owner/low-new' } as SessionMeta['project'],
        branchName: 'feat/low-new',
        lastMessageAt: now - config.activityWindowMs - 60_000,
      })
    );

    // Scope B (separate workspace/credential with full quota): runs high-lane
    // discovery every 20s; must NEVER reset Scope A's status anti-starvation streak.
    const wsB = new FakeWorkspace('ws-b');
    wsB.credential = {
      token: 'token-b',
      source: 'managed',
      credentialScope: 'managed:scope-2',
    };
    wsB.metas.set(
      sid('s-b-disc'),
      makeMeta({
        project: { kind: 'github', repoFullName: 'other/busy-disc' } as SessionMeta['project'],
        branchName: 'feat/other',
        lastMessageAt: now,
      })
    );
    wsB.setPresence(viewingPresence(sid('s-b-disc'), now));

    // Preserve `mergeState: 'q'` for the queued repos so they stay on the 60s active cadence.
    clientHandler = async (batch) => {
      const outcome = successOutcome(batch);
      if (outcome.kind === 'success' && batch.variables.name?.startsWith('low-q-')) {
        for (const item of outcome.batch.pullRequests) {
          item.pr = observation(item.prNumber, {
            url: `https://github.com/${batch.variables.owner}/${batch.variables.name}/pull/${item.prNumber}`,
            status: 'open',
            ciState: 's',
            mergeState: 'q',
          });
        }
      }
      return outcome;
    };

    const repoOf = (call: { batch: PrPollBatchQuery }) =>
      `${call.batch.variables.owner}/${call.batch.variables.name}`;

    await startWith([wsA, wsB]);
    // Keep viewing presence fresh across an 8-minute window under sustained contention.
    for (let minute = 0; minute < 8; minute += 1) {
      wsA.setPresence(viewingPresence(sid('s-high-new'), now));
      wsB.setPresence(viewingPresence(sid('s-b-disc'), now));
      await advance(60_000);
    }

    expect(calls().some((call) => repoOf(call) === 'other/busy-disc')).toBe(true);
    expect(calls().some((call) => repoOf(call) === 'owner/new-repo')).toBe(true);
    expect(calls().some((call) => repoOf(call) === 'owner/low-new')).toBe(true);
  });

  it('does not starve low-lane discovery when steady-state 60s status batches arrive staggered past the 60s scope-gate TTL', async () => {
    const workspace = new FakeWorkspace('ws-stagger');
    const drainedState = emptyPrPollerState();
    drainedState.scopes['managed:scope-1'] = {
      tokens: 0,
      updatedAtMs: now,
    };
    // 4 low-lane queued-PR repos staggered 15s apart (exact steady-state 4 pts/min load).
    // Each repo becomes due 60s after its previous success, outliving the 60s gate cache TTL.
    for (const idx of [1, 2, 3, 4]) {
      const repo = `owner/stagger-${idx}`;
      const url = `https://github.com/${repo}/pull/${idx}`;
      const sessionId = sid(`s-stagger-${idx}`);
      workspace.metas.set(
        sessionId,
        makeMeta({
          project: { kind: 'github', repoFullName: repo } as SessionMeta['project'],
          branchName: `feat/stagger-${idx}`,
          lastMessageAt: now - config.activityWindowMs - 60_000,
          pullRequests: [{ url, status: 'open' }],
          pullRequestState: { [url]: { s: 's', m: 'q', t: now - 10_000 } },
        })
      );
      const lastSuccessAtMs = now - (5 - idx) * 15_000;
      drainedState.targets[`ws-stagger|${sessionId}|${repo}|status|${idx}`] = { lastSuccessAtMs };
      drainedState.targets[`ws-stagger|${sessionId}|${repo}|discovery|feat/stagger-${idx}`] = {
        lastSuccessAtMs,
      };
    }
    workspace.metas.set(
      sid('s-stagger-new'),
      makeMeta({
        project: { kind: 'github', repoFullName: 'owner/stagger-new' } as SessionMeta['project'],
        branchName: 'feat/stagger-new',
        lastMessageAt: now - config.activityWindowMs - 60_000,
      })
    );
    stateStore = makeStateStore(drainedState);
    scheduler = makeScheduler();

    clientHandler = async (batch) => {
      const outcome = successOutcome(batch);
      if (outcome.kind === 'success' && batch.variables.name?.startsWith('stagger-')) {
        for (const item of outcome.batch.pullRequests) {
          item.pr = observation(item.prNumber, {
            url: `https://github.com/${batch.variables.owner}/${batch.variables.name}/pull/${item.prNumber}`,
            status: 'open',
            ciState: 's',
            mergeState: 'q',
          });
        }
      }
      return outcome;
    };

    const repoOf = (call: { batch: PrPollBatchQuery }) =>
      `${call.batch.variables.owner}/${call.batch.variables.name}`;

    await startWith([workspace]);
    await advance(5 * 60_000);
    expect(calls().some((call) => repoOf(call) === 'owner/stagger-new')).toBe(true);
  });

  it('wakes discovery for a long-idle session when local work returns after zero-diff pruning without new chat messages', async () => {
    const workspace = new FakeWorkspace('ws1');
    const idleLastMessageAt = now - config.idleDiscoveryStopAfterMs - 60_000;
    const baseMeta = makeMeta({
      project: { kind: 'github', repoFullName: 'owner/repo' } as SessionMeta['project'],
      branchName: 'feat/old-work',
      baseBranch: 'main',
      lastMessageAt: idleLastMessageAt,
    });
    workspace.metas.set(sid('s1'), baseMeta);

    await startWith([workspace]);
    expect(calls()).toHaveLength(1);

    // Local diff drops to zero: discovery is pruned and its stale no-PR fingerprint is cleared.
    workspace.metas.set(sid('s1'), {
      ...baseMeta,
      diffStats: { allChange: { add: 0, del: 0, files: 0 } },
      workspaceDirty: false,
      workspaceUnpushed: false,
    });
    workspace.notifyMetaChanged(sid('s1'));
    await advance(2_000);
    expect(scheduler.peekState().discoveryFingerprints['ws1:s1']).toBeUndefined();

    // Restart scheduler while still zero-work -> still 0 extra calls.
    scheduler.stop();
    scheduler = makeScheduler();
    await startWith([workspace]);
    expect(calls()).toHaveLength(1);

    // Local edits appear without any new chat message -> discovery is no longer paused
    // and runs once it reaches the low discovery cadence (instead of staying paused forever).
    workspace.metas.set(sid('s1'), {
      ...workspace.metas.get(sid('s1'))!,
      workspaceDirty: true,
    });
    workspace.notifyMetaChanged(sid('s1'));
    await advance(config.lowDiscoveryIntervalMs);
    expect(calls()).toHaveLength(2);
  });
});

/** Wake cap: truncated targets are picked up within one capped wake. */
const MAX_WAKE_TEST_MS = 31_000;
