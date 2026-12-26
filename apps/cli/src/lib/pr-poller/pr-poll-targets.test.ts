import { encryptedRuntimeCloudPort } from '../e2ee/runtime-cloud-port';
import type { CloudPort, CloudGithubTokenManager } from '@lody/platform';
import { LoroRepo } from 'loro-repo';
import { Flock } from '@loro-dev/flock-wasm';
import {
  getSessionRoomId,
  githubRemoteRepoRef,
  planPullRequestLifecycle,
  resolveSessionPullRequests,
  type MachineId,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { listAliveSessionMetas } from '@/lib/command-runtime';
import type { Logger } from '@/utils/logger';
import {
  attachedStatusInterval,
  discoveryRefreshInterval,
  selectHighOwners,
  statusRefreshInterval,
  type OwnerActivityInput,
} from './pr-poll-priority';
import { PR_POLLER_DEFAULTS } from './pr-poller-config';
import {
  pickNextBatch,
  planDueBatches,
  prPollTargetKey,
  selectPullRequestsToFollow,
  type PrPollBatchPlan,
  type SchedulableTarget,
} from './pr-poll-select';
import { createLodyPrPollerWorkspace } from './pr-poller-workspace';
import {
  computeDiscoveryFingerprint,
  computePrPollMetaSignature,
  enumeratePrPollTargets,
  type AliveSessionMeta,
  type PrPollStatusTarget,
} from './pr-poll-targets';

vi.mock('@/lib/command-runtime', () => ({
  listAliveSessionMetas: vi.fn(),
}));

const sid = (value: string): SessionId => value as SessionId;

function makeMeta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return { userId: 'user-1', ...overrides } as SessionMeta;
}

function alive(sessionId: string, meta: SessionMeta): AliveSessionMeta {
  return { sessionId: sid(sessionId), meta };
}

const githubProject = { kind: 'github', repoFullName: 'owner/repo' } as SessionMeta['project'];

describe('enumeratePrPollTargets', () => {
  it('discovers each project group member independently and suppresses only its terminal repository', () => {
    const meta = makeMeta({
      projectRun: {
        members: {
          web: {
            src: { kind: 'github', repoFullName: 'owner/web' },
            branch: 'feature/task',
            base: 'main',
          },
          api: {
            src: { kind: 'local', localProjectId: 'api', machineId: 'machine' },
            repoFullName: 'owner/api',
            branch: 'feature/task',
            base: 'main',
          },
        },
      } as never,
      pullRequests: [{ url: 'https://github.com/owner/web/pull/1', status: 'merged' }],
    });
    const [entry] = enumeratePrPollTargets([alive('s1', meta)], {
      's1:web': computeDiscoveryFingerprint('owner/web', 'feature/task'),
    });
    expect(entry?.discoveryTargets).toEqual([
      {
        memberId: 'api',
        repoFullName: 'owner/api',
        remoteRepo: { provider: 'github', baseUrl: 'https://github.com', repoPath: 'owner/api' },
        branch: 'feature/task',
        nativeCredentials: true,
      },
    ]);
    expect(entry?.projectMemberIds).toEqual(['web', 'api']);
    const changed = structuredClone(meta);
    Object.values(changed.projectRun!.members)[0]!.branch = 'feature/next';
    expect(computePrPollMetaSignature(changed)).not.toBe(computePrPollMetaSignature(meta));
    expect(
      enumeratePrPollTargets([alive('s1', changed)], {
        's1:web': computeDiscoveryFingerprint('owner/web', 'feature/task'),
      })[0]?.discoveryTargets
    ).toHaveLength(2);
  });

  it('routes repository local-copy PR status and discovery through native credentials', () => {
    const meta = makeMeta({
      projectRun: {
        members: {
          web: {
            src: { kind: 'github', preferLocal: true, repoFullName: 'owner/web' },
            repositoryCheckout: { kind: 'local', machineId: 'machine', localProjectId: 'copy' },
            branch: 'task',
            base: 'main',
          },
        },
      } as never,
      pullRequests: [{ url: 'https://github.com/owner/web/pull/1', status: 'open' }],
    });
    const [entry] = enumeratePrPollTargets([alive('s1', meta)]);
    expect(entry?.discoveryTargets?.[0]).toMatchObject({
      repoFullName: 'owner/web',
      nativeCredentials: true,
    });
    expect(entry?.statusTargets[0]).toMatchObject({
      repoFullName: 'owner/web',
      nativeCredentials: true,
    });
    const before = computePrPollMetaSignature(meta);
    Object.values(meta.projectRun!.members)[0]!.repositoryCheckout = { kind: 'github' };
    expect(computePrPollMetaSignature(meta)).not.toBe(before);
  });

  it('keeps the discovery target when an open PR is already associated (newer-PR detection)', () => {
    const [entry] = enumeratePrPollTargets([
      alive(
        's1',
        makeMeta({
          project: githubProject,
          branchName: 'feat/x',
          pullRequests: [{ url: 'https://github.com/owner/repo/pull/9', status: 'open' }],
        })
      ),
    ]);

    expect(entry?.statusTargets).toHaveLength(1);
    expect(entry?.discoveryTarget).toEqual({
      repoFullName: 'owner/repo',
      remoteRepo: { provider: 'github', baseUrl: 'https://github.com', repoPath: 'owner/repo' },
      branch: 'feat/x',
    });
  });

  it('invalidates legacy checkpoints and folds child activity independently of enumeration order', () => {
    const owner = alive(
      'owner',
      makeMeta({
        project: githubProject,
        branchName: 'feat/x',
        lastMessageAt: 100,
        pullRequests: [{ url: 'https://github.com/owner/repo/pull/9', status: 'closed' }],
      })
    );
    const child = alive('child', makeMeta({ parentSessionId: sid('owner'), lastMessageAt: 200 }));
    for (const sessions of [
      [owner, child],
      [child, owner],
    ]) {
      for (const old of [
        'owner/repo|feat/x',
        computeDiscoveryFingerprint('owner/repo', 'feat/x', 100),
      ])
        expect(enumeratePrPollTargets(sessions, { owner: old })[0]?.discoveryTarget).toMatchObject({
          activityAtMs: 200,
        });
      expect(
        enumeratePrPollTargets(sessions, {
          owner: computeDiscoveryFingerprint('owner/repo', 'feat/x', 200),
        })[0]?.discoveryTarget
      ).toBeNull();
    }
  });

  it('does NOT fall back to baseBranch when branchName is missing', () => {
    // baseBranch is the session's starting ref (often `main`); querying PRs
    // headed by it could permanently associate an unrelated PR.
    const [entry] = enumeratePrPollTargets([
      alive('s1', makeMeta({ project: githubProject, baseBranch: 'main' })),
    ]);

    expect(entry?.discoveryTarget).toBeNull();
    expect(entry?.runtimeBranch).toBeNull();
  });

  it('prunes discovery for zero-diff managed worktrees and projectRun members until local work appears', () => {
    const zeroWorkMeta = makeMeta({
      project: githubProject,
      branchName: 'feat/empty',
      baseBranch: 'main',
      diffStats: { allChange: { add: 0, del: 0, files: 0 } },
      workspaceDirty: false,
      workspaceUnpushed: false,
    });
    expect(enumeratePrPollTargets([alive('s1', zeroWorkMeta)])[0]?.discoveryTarget).toBeNull();

    // Direct local (non-worktree), unknown diffStats, and repos with an open PR stay eligible.
    const directLocalZero = makeMeta({
      project: { kind: 'local', localProjectId: 'lp-1', githubRepoFullName: 'owner/repo' } as never,
      branchName: 'feat/local',
      diffStats: { allChange: { add: 0, del: 0, files: 0 } },
      workspaceDirty: false,
      workspaceUnpushed: false,
    });
    expect(
      enumeratePrPollTargets([alive('s2', directLocalZero)])[0]?.discoveryTarget
    ).not.toBeNull();

    const zeroWithOpenPr = makeMeta({
      ...zeroWorkMeta,
      pullRequests: [{ url: 'https://github.com/owner/repo/pull/7', status: 'open' }],
    });
    expect(
      enumeratePrPollTargets([alive('s3', zeroWithOpenPr)])[0]?.discoveryTarget
    ).not.toBeNull();

    // An open PR in an unrelated repository must not bypass zero-diff pruning for the session's repo.
    const zeroWithOtherRepoPr = makeMeta({
      ...zeroWorkMeta,
      pullRequests: [{ url: 'https://github.com/owner/other-repo/pull/7', status: 'open' }],
    });
    expect(
      enumeratePrPollTargets([alive('s3b', zeroWithOtherRepoPr)])[0]?.discoveryTarget
    ).toBeNull();

    // Flipping from zero work to non-zero work restores discovery and changes signature,
    // while raw line count edits on non-zero work keep the signature stable.
    const dirtyMeta = makeMeta({ ...zeroWorkMeta, workspaceDirty: true });
    expect(enumeratePrPollTargets([alive('s1', dirtyMeta)])[0]?.discoveryTarget).not.toBeNull();
    expect(computePrPollMetaSignature(dirtyMeta)).not.toBe(
      computePrPollMetaSignature(zeroWorkMeta)
    );

    const editedOne = makeMeta({
      ...zeroWorkMeta,
      diffStats: { allChange: { add: 3, del: 1, files: 1 } },
    });
    const editedMore = makeMeta({
      ...zeroWorkMeta,
      diffStats: { allChange: { add: 42, del: 9, files: 4 } },
    });
    expect(computePrPollMetaSignature(editedOne)).not.toBe(
      computePrPollMetaSignature(zeroWorkMeta)
    );
    expect(computePrPollMetaSignature(editedMore)).toBe(computePrPollMetaSignature(editedOne));

    // Multi-repo projectRun: prune zero-diff worktree member, keep changed and additional members.
    const multiRepo = makeMeta({
      projectRun: {
        members: {
          cleanWt: {
            src: { kind: 'github', repoFullName: 'owner/clean' },
            access: 'worktree',
            branch: 'feat/task',
            base: 'main',
            diff: { add: 0, del: 0, files: 0 },
            dirty: false,
            unpushed: false,
          },
          changedWt: {
            src: { kind: 'github', repoFullName: 'owner/changed' },
            access: 'worktree',
            branch: 'feat/task',
            base: 'main',
            diff: { add: 5, del: 0, files: 1 },
            dirty: false,
            unpushed: false,
          },
          additionalLocal: {
            src: { kind: 'local', localProjectId: 'ext', machineId: 'machine' },
            repoFullName: 'owner/ext',
            access: 'additional',
            branch: 'feat/task',
            base: 'main',
            diff: { add: 0, del: 0, files: 0 },
            dirty: false,
            unpushed: false,
          },
        },
      } as never,
    });
    expect(
      enumeratePrPollTargets([alive('s4', multiRepo)])[0]?.discoveryTargets?.map(
        (target) => target.memberId
      )
    ).toEqual(['changedWt', 'additionalLocal']);
  });

  it('skips discovery when runtimeBranch matches baseBranch (including encoded selectors) without an open PR', () => {
    const onBase = makeMeta({
      project: {
        kind: 'github',
        repoFullName: 'owner/repo',
        branch: 'lody:branch:remote:origin:main',
      } as never,
      branchName: 'main',
    });
    expect(enumeratePrPollTargets([alive('s1', onBase)])[0]?.discoveryTarget).toBeNull();

    const onLocalBase = makeMeta({
      project: githubProject,
      baseBranch: 'lody:branch:local:release%2Fv2',
      branchName: 'release/v2',
    });
    expect(enumeratePrPollTargets([alive('s2', onLocalBase)])[0]?.discoveryTarget).toBeNull();

    const onBaseWithOpenPr = makeMeta({
      ...onBase,
      pullRequests: [{ url: 'https://github.com/owner/repo/pull/3', status: 'open' }],
    });
    expect(
      enumeratePrPollTargets([alive('s3', onBaseWithOpenPr)])[0]?.discoveryTarget
    ).not.toBeNull();

    // Direct Local sessions may open directly on an existing feature branch whose
    // PR targets `main`, so `branchName === project.branch` must not prune them.
    const directLocalOnFeature = makeMeta({
      project: {
        kind: 'local',
        localProjectId: 'lp-1',
        githubRepoFullName: 'owner/repo',
        branch: 'feat/x',
      } as never,
      branchName: 'feat/x',
    });
    expect(
      enumeratePrPollTargets([alive('s4', directLocalOnFeature)])[0]?.discoveryTarget
    ).not.toBeNull();
  });
});

it('keeps one terminal refresh until the compatibility status is projected', () => {
  const url = 'https://github.com/owner/repo/pull/42';
  const write = planPullRequestLifecycle(
    { url, status: 'merged', updatedAt: '2026-01-01T00:00:00Z' },
    undefined,
    'webhook'
  )!;
  const meta = makeMeta({ pullRequests: [{ url, status: 'open' }], [write.field]: write.value });
  const [entry] = enumeratePrPollTargets([alive('s1', meta)]);
  expect(entry?.statusTargets).toEqual([
    {
      url,
      repoFullName: 'owner/repo',
      remoteRepo: { provider: 'github', baseUrl: 'https://github.com', repoPath: 'owner/repo' },
      prNumber: 42,
      status: 'merged',
    },
  ]);
  const projected = { ...meta, pullRequests: [{ url, status: 'merged' as const }] };
  expect(computePrPollMetaSignature(projected)).not.toBe(computePrPollMetaSignature(meta));
  expect(enumeratePrPollTargets([alive('s1', projected)])[0]?.statusTargets).toEqual([]);
});

describe('selectHighOwners', () => {
  const T0 = 1_720_000_000_000;
  const OPTIONS = { activityWindowMs: 10 * 60_000, highOwnerCap: 100 };

  function owner(
    id: string,
    overrides: Partial<Omit<OwnerActivityInput, 'ownerSessionId'>> = {}
  ): OwnerActivityInput {
    return {
      ownerSessionId: sid(id),
      memberSessionIds: [sid(id)],
      lastMessageAtMs: null,
      ...overrides,
    };
  }

  it('promotes viewed owners (any member counts) and recent-activity owners', () => {
    const high = selectHighOwners(
      [
        owner('viewed'),
        owner('viewed-via-child', { memberSessionIds: [sid('viewed-via-child'), sid('tab')] }),
        owner('active', { lastMessageAtMs: T0 - 5 * 60_000 }),
        owner('stale', { lastMessageAtMs: T0 - 11 * 60_000 }),
        owner('silent'),
      ],
      new Set([sid('viewed'), sid('tab')]),
      T0,
      OPTIONS
    );

    expect(high).toEqual(new Set([sid('viewed'), sid('viewed-via-child'), sid('active')]));
  });

  it('accelerates active low-lane PRs and backs off then pauses confirmed idle no-PR discovery', () => {
    expect(statusRefreshInterval('low', false, PR_POLLER_DEFAULTS, true)).toBe(
      PR_POLLER_DEFAULTS.activeStatusIntervalMs
    );
    expect(statusRefreshInterval('low', false, PR_POLLER_DEFAULTS, false)).toBe(
      PR_POLLER_DEFAULTS.lowStatusIntervalMs
    );

    const base = {
      lane: 'low' as const,
      hasRepoStatusTarget: false,
      fingerprintConfirmed: true,
      config: PR_POLLER_DEFAULTS,
    };
    expect(discoveryRefreshInterval({ ...base, idleAgeMs: 60_000 })).toBe(
      PR_POLLER_DEFAULTS.lowDiscoveryIntervalMs
    );
    expect(
      discoveryRefreshInterval({
        ...base,
        idleAgeMs: PR_POLLER_DEFAULTS.idleDiscoveryBackoffAfterMs,
      })
    ).toBe(PR_POLLER_DEFAULTS.idleDiscoveryIntervalMs);
    expect(
      discoveryRefreshInterval({
        ...base,
        idleAgeMs: PR_POLLER_DEFAULTS.idleDiscoveryStopAfterMs,
      })
    ).toBeNull();
    // Unconfirmed, viewed (high lane), or sharing a repo status target never pauses.
    expect(
      discoveryRefreshInterval({
        ...base,
        fingerprintConfirmed: false,
        idleAgeMs: PR_POLLER_DEFAULTS.idleDiscoveryStopAfterMs,
      })
    ).toBe(PR_POLLER_DEFAULTS.lowDiscoveryIntervalMs);
    expect(
      discoveryRefreshInterval({
        ...base,
        lane: 'high',
        idleAgeMs: PR_POLLER_DEFAULTS.idleDiscoveryStopAfterMs,
      })
    ).toBe(PR_POLLER_DEFAULTS.highIntervalMs);
    expect(
      discoveryRefreshInterval({
        ...base,
        hasRepoStatusTarget: true,
        idleAgeMs: PR_POLLER_DEFAULTS.idleDiscoveryStopAfterMs,
      })
    ).toBe(PR_POLLER_DEFAULTS.lowStatusIntervalMs);
  });

  it('reads an attached PR at the low cadence only when nothing silent can change', () => {
    const { activeStatusIntervalMs, lowStatusIntervalMs, highIntervalMs } = PR_POLLER_DEFAULTS;
    const interval = (
      state: Parameters<typeof attachedStatusInterval>[2],
      automationDemand = false
    ) => attachedStatusInterval(highIntervalMs, automationDemand, state, PR_POLLER_DEFAULTS);
    expect(interval({ s: 's', m: 'c', t: 1 })).toBe(lowStatusIntervalMs);
    expect(interval({ s: 'f', m: 'b', t: 1 })).toBe(lowStatusIntervalMs);
    expect(interval({ s: 's', m: 'c', t: 1 }, true)).toBe(activeStatusIntervalMs);
    expect(interval({ s: 'p', m: 'b', t: 1 })).toBe(activeStatusIntervalMs);
    expect(interval({ s: 's', m: 'q', t: 1 })).toBe(activeStatusIntervalMs);
    expect(interval({ s: 's', t: 1 })).toBe(activeStatusIntervalMs);
    expect(interval(undefined)).toBe(activeStatusIntervalMs);
  });
});

describe('pr-poll-select', () => {
  const T0 = 1_720_000_000_000;

  function statusTarget(
    prNumber: number,
    overrides: Partial<Pick<SchedulableTarget, 'lane' | 'desiredIntervalMs' | 'remoteRepo'>> & {
      status?: Partial<PrPollStatusTarget>;
    } = {}
  ): SchedulableTarget {
    const repoFullName = 'owner/active';
    const remoteRepo = overrides.remoteRepo ?? githubRemoteRepoRef(repoFullName);
    return {
      key: prPollTargetKey('ws1', sid('s2'), repoFullName, 'status', String(prNumber)),
      kind: 'status',
      workspaceId: 'ws1',
      ownerSessionId: sid('s2'),
      repoFullName,
      remoteRepo,
      lane: overrides.lane ?? 'low',
      desiredIntervalMs: overrides.desiredIntervalMs ?? 60_000,
      minIntervalMs: 60_000,
      lastSuccessAtMs: null,
      lastAttemptAtMs: null,
      eventAtMs: null,
      status: {
        url: `https://github.com/owner/active/pull/${prNumber}`,
        repoFullName,
        remoteRepo,
        prNumber,
        status: 'open',
        ...overrides.status,
      },
    };
  }

  it('follows frequently read GitHub PRs, high lane first, within the process cap', () => {
    const { lowStatusIntervalMs } = PR_POLLER_DEFAULTS;
    const follow = (targets: SchedulableTarget[], maxEventListeners: number) =>
      Array.from(
        selectPullRequestsToFollow(targets, { lowStatusIntervalMs, maxEventListeners }),
        (url) => Number(url.split('/').at(-1))
      );
    const targets = [
      statusTarget(1),
      statusTarget(2, { desiredIntervalMs: lowStatusIntervalMs }),
      statusTarget(3, { lane: 'high', desiredIntervalMs: lowStatusIntervalMs }),
      statusTarget(3, { lane: 'high' }),
      statusTarget(4, { lane: 'high', status: { status: 'merged' } }),
      statusTarget(5, { lane: 'high', status: { pendingLink: 'checking' } }),
      statusTarget(6, {
        lane: 'high',
        remoteRepo: { provider: 'gitlab', baseUrl: 'https://gitlab.com', repoPath: 'owner/active' },
      }),
      statusTarget(7, { lane: 'high', status: { status: 'draft' } }),
    ];
    expect(follow(targets, 5)).toEqual([3, 7, 1]);
    expect(follow(targets, 2)).toEqual([3, 7]);
    expect(follow(targets, 0)).toEqual([]);
  });

  function discoveryTarget(overrides: {
    ownerSessionId?: SessionId;
    repoFullName?: string;
    branch: string;
    nativeCredentials?: boolean;
  }): SchedulableTarget {
    const ownerSessionId = overrides.ownerSessionId ?? sid('s1');
    const repoFullName = overrides.repoFullName ?? 'owner/repo';
    const remoteRepo = githubRemoteRepoRef(repoFullName);
    return {
      key: prPollTargetKey(
        'ws1',
        ownerSessionId,
        repoFullName,
        'discovery',
        overrides.branch,
        remoteRepo
      ),
      kind: 'discovery',
      workspaceId: 'ws1',
      ownerSessionId,
      repoFullName,
      remoteRepo,
      lane: 'low',
      desiredIntervalMs: 300_000,
      minIntervalMs: 60_000,
      lastSuccessAtMs: null,
      lastAttemptAtMs: null,
      eventAtMs: null,
      discovery: {
        repoFullName,
        remoteRepo,
        branch: overrides.branch,
        ...(overrides.nativeCredentials ? { nativeCredentials: true } : {}),
      },
    };
  }

  it('keeps native and managed queries for the same repository in separate batches', () => {
    const batches = planDueBatches(
      [
        discoveryTarget({ branch: 'local', nativeCredentials: true }),
        discoveryTarget({ ownerSessionId: sid('managed'), branch: 'managed' }),
      ],
      T0
    );
    expect(
      batches.map((batch) => [
        batch.nativeCredentials,
        batch.targets.map((t) => (t.kind === 'discovery' ? t.discovery.branch : null)),
      ])
    ).toEqual([
      [true, ['local']],
      [false, ['managed']],
    ]);
  });

  it('anti-starvation: after N−1 consecutive high dispatches a due low batch is picked', () => {
    const high = (repo: string, oldestDueAtMs: number): PrPollBatchPlan => ({
      workspaceId: 'ws1',
      repoFullName: repo,
      remoteRepo: githubRemoteRepoRef(repo),
      lane: 'high',
      oldestDueAtMs,
      targets: [],
    });
    const low = (repo: string, oldestDueAtMs: number): PrPollBatchPlan => ({
      workspaceId: 'ws1',
      repoFullName: repo,
      remoteRepo: githubRemoteRepoRef(repo),
      lane: 'low',
      oldestDueAtMs,
      targets: [],
    });
    const batches = [low('r1', 1), high('r2', 5)];
    expect(pickNextBatch(batches, 3, 5)?.lane).toBe('high');
    expect(pickNextBatch(batches, 4, 5)?.lane).toBe('low');
  });

  it('prioritizes batches with status targets ahead of older discovery-only batches within the same lane', () => {
    const olderDiscoveryBatch: PrPollBatchPlan = {
      workspaceId: 'ws1',
      repoFullName: 'owner/idle',
      remoteRepo: githubRemoteRepoRef('owner/idle'),
      lane: 'low',
      oldestDueAtMs: 1,
      targets: [discoveryTarget({ repoFullName: 'owner/idle', branch: 'feat/idle' })],
    };
    const newerStatusBatch: PrPollBatchPlan = {
      workspaceId: 'ws1',
      repoFullName: 'owner/active',
      remoteRepo: githubRemoteRepoRef('owner/active'),
      lane: 'low',
      oldestDueAtMs: 500,
      targets: [statusTarget(12)],
    };

    expect(pickNextBatch([olderDiscoveryBatch, newerStatusBatch], 0, 5)?.repoFullName).toBe(
      'owner/active'
    );
    // Bounded fairness within a lane: once every due status batch's scope has
    // reached N-1 consecutive status dispatches, a waiting discovery-only batch
    // must be picked so new PRs cannot starve.
    expect(
      pickNextBatch([olderDiscoveryBatch, newerStatusBatch], 0, 5, () => 4)?.repoFullName
    ).toBe('owner/idle');
  });
});

describe('createLodyPrPollerWorkspace', () => {
  const machineId = (value: string): MachineId => value as MachineId;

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

  beforeEach(() => {
    vi.mocked(listAliveSessionMetas).mockReset();
  });

  it('enumerates only sessions owned by this machine', async () => {
    vi.mocked(listAliveSessionMetas).mockResolvedValue([
      {
        roomId: getSessionRoomId(sid('owned')),
        meta: { userId: 'user-1', machineId: machineId('machine-1') } as SessionMeta,
      },
      {
        roomId: getSessionRoomId(sid('remote')),
        meta: { userId: 'user-2', machineId: machineId('machine-2') } as SessionMeta,
      },
      {
        roomId: getSessionRoomId(sid('legacy')),
        meta: { userId: 'user-1' } as SessionMeta,
      },
    ]);
    const workspace = createLodyPrPollerWorkspace({
      documentManager: {} as LoroDocumentManager,
      workspaceId: 'workspace-1',
      githubTokens: null,
      prAssociation: null,
      userId: 'user-1',
      machineId: machineId('machine-1'),
      logger: createTestLogger(),
    });

    await expect(workspace.listAliveSessionMetas()).resolves.toEqual([
      {
        sessionId: sid('owned'),
        meta: { userId: 'user-1', machineId: machineId('machine-1') },
      },
    ]);
    await workspace.dispose();
  });

  it('publishes E2EE lifecycle through the real Repo with managed tokens and no hosted association', async () => {
    const repo = await LoroRepo.create({});
    const owner = sid('owner');
    const room = getSessionRoomId(owner);
    const url = 'https://github.com/example/api/pull/7';
    const other = 'https://github.com/example/web/pull/7';
    const prs = [
      { url, status: 'open' },
      { url: other, status: 'draft' },
    ];
    const manager = {
      getWriteTokenInfoForRepo: async () => ({
        token: 'synthetic-operation-token',
        tokenSource: 'app',
        rateLimitScope: 'github:installation:7',
      }),
      shutdown: async () => {},
    } as unknown as CloudGithubTokenManager;
    const port = encryptedRuntimeCloudPort(
      {
        githubTokens: { createTokenManager: () => manager },
        prAssociation: {
          associatePullRequest: async () => {
            throw new Error('decrypted PR must never reach cloud');
          },
        },
      } as unknown as CloudPort,
      'user-1'
    );
    const workspace = createLodyPrPollerWorkspace({
      documentManager: { repo } as unknown as LoroDocumentManager,
      workspaceId: 'workspace-1',
      githubTokens: port.githubTokens,
      prAssociation: port.prAssociation,
      userId: 'user-1',
      machineId: machineId('machine-1'),
      logger: createTestLogger(),
    });
    try {
      expect(workspace.associatePullRequest).toBeNull();
      await expect(workspace.resolveCredential('example/api')).resolves.toEqual({
        token: 'synthetic-operation-token',
        source: 'managed',
        credentialScope: 'github:installation:7',
      });

      await repo.upsertDocMeta(room, { machineId: 'machine-1', pullRequests: prs });
      const observed = planPullRequestLifecycle({
        url,
        status: 'closed',
        updatedAt: '2026-01-02T00:00:00Z',
      })!;
      const localFields = new Set<string>();
      const unsubscribe = repo.getMeta().subscribe((batch) => {
        if (batch.source === 'local')
          for (const event of batch.events) {
            if (typeof event.key[2] === 'string') localFields.add(event.key[2]);
          }
      });
      await workspace.writeOwnerMeta(owner, { lifecycle: [observed] });
      repo.getMeta().commit();
      unsubscribe();
      expect(localFields.has(observed.field)).toBe(true);
      expect((await repo.getDocMeta(room))?.meta.pullRequests).toEqual(prs);
      expect(resolveSessionPullRequests(await workspace.readOwnerMeta(owner))).toEqual([
        { url, status: 'closed' },
        { url: other, status: 'draft' },
      ]);
      const webhook = planPullRequestLifecycle(
        { url: other, status: 'merged', updatedAt: '2026-01-03T00:00:00Z' },
        undefined,
        'webhook'
      )!;
      const delta = new Flock(webhook.peerId);
      delta.set(['m', room, webhook.field], webhook.value, webhook.value.u);
      const hydrated = new Promise<void>((resolve) => {
        const watch = repo.watch((event) => {
          if (
            event.kind === 'doc-metadata' &&
            event.docId === room &&
            webhook.field in event.patch
          ) {
            watch.unsubscribe();
            resolve();
          }
        });
      });
      repo.getMeta().importJson(delta.exportJson());
      repo.getMeta().commit();
      await hydrated;
      expect(resolveSessionPullRequests(await workspace.readOwnerMeta(owner))).toEqual([
        { url, status: 'closed' },
        { url: other, status: 'merged' },
      ]);
    } finally {
      await workspace.dispose();
      await repo.destroy();
    }
  });
});
