import { afterEach, describe, expect, it } from 'vitest';
import { LoroRepo } from 'loro-repo';
import {
  buildWatchedPrKey,
  createDefaultBotPrWatchGuard,
  getSessionRoomId,
  type BotId,
  type BotWatchedPrDoc,
  type MachineId,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import type { Logger } from '@/utils/logger';
import { readBotWatchedPrsFromRepo, upsertBotWatchedPrInRepo } from './bot-catalog';
import { BotDomainCardService } from './bot-domain-card-service';
import { BotInboxService } from './bot-inbox-service';

const noop = () => {};
const silentLogger: Logger = {
  debug: noop,
  trace: noop,
  info: noop,
  warn: noop,
  error: noop,
  success: noop,
  setLevel: noop,
  setDebug: noop,
  child: () => silentLogger,
  close: async () => {},
};

const workspaceId = 'ws-domain-1' as WorkspaceId;
const machineId = 'machine-alice' as MachineId;
const sessionId = 'sess-alice-bot' as SessionId;
const botId = 'bot:primary:ws-domain-1:alice' as const;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function createHarness(now: { value: number }) {
  const repo = await LoroRepo.create({});
  cleanups.push(async () => {
    await repo.destroy();
  });
  const manager = {
    repo,
    isEncryptedWorkspace: () => false,
  } as unknown as LoroDocumentManager;
  const meta: SessionMeta = {
    id: sessionId,
    machineId,
    userId: 'alice',
    createdAt: '2026-12-20T00:00:00.000Z',
    cliType: 'builtin',
    agentType: 'sorbet',
    bot: { version: 1, botId },
  };
  await repo.upsertDocMeta(getSessionRoomId(sessionId), meta as never);
  const domain = new BotDomainCardService({
    workspaceId,
    machineId,
    userId: 'alice',
    manager,
    logger: silentLogger,
    now: () => now.value,
  });
  const inbox = new BotInboxService({
    workspaceId,
    machineId,
    userId: 'alice',
    manager,
    logger: silentLogger,
    now: () => now.value,
  });
  return { domain, inbox, manager };
}

describe('BotDomainCardService', () => {
  it('syncs permission cards idempotently and settles approved/rejected/cancelled accurately', async () => {
    const now = { value: 1_000 };
    const { domain, inbox } = await createHarness(now);

    const first = await domain.syncPermissionRequest({
      sessionId,
      botId,
      interactionId: 'perm-1',
      title: 'Run pnpm test',
      summary: 'Tool: execute',
    });
    expect(first?.title).toBe('Run pnpm test');
    expect(first?.summary).toBe('Tool: execute');

    now.value = 2_000;
    const second = await domain.syncPermissionRequest({
      sessionId,
      botId,
      interactionId: 'perm-1',
      title: 'Run pnpm check',
      summary: 'Tool: execute',
    });
    expect(second?.id).toBe(first?.id);
    expect(second?.engagedAt).toBe(1_000);
    expect(second?.title).toBe('Run pnpm check');

    const generic = await inbox.handleAction(sessionId, { kind: 'resolve', cardId: first!.id });
    expect(generic.ok).toBe(false);

    const rejected = await domain.settlePermissionInteraction({
      sessionId,
      interactionId: 'perm-1',
      outcome: 'rejected',
    });
    expect(rejected?.status).toBe('resolved');
    expect(rejected?.resolution).toMatchObject({
      settledBy: 'human',
      outcome: 'failed',
      status: 'rejected',
    });

    now.value = 3_000;
    const afterSettle = await domain.syncPermissionRequest({
      sessionId,
      botId,
      interactionId: 'perm-1',
      title: 'Stale title after settle',
      summary: 'Should not mutate',
    });
    expect(afterSettle?.status).toBe('resolved');
    expect(afterSettle?.title).toBe('Run pnpm check');
  });

  it('guards PR card settlement by expectedHeadSha, closes on conflict, and never reopens settled cards', async () => {
    const now = { value: 1_000 };
    const { domain, inbox } = await createHarness(now);
    const prUrl = 'https://github.com/LodyAI/Lody/pull/42';

    const card = await domain.syncPrCard({
      sessionId,
      botId,
      prUrl,
      title: 'Merge PR #42',
      summary: 'Ready for review',
      details: 'Folded rollout question: default to 10% canary.',
      headSha: 'abc12345',
      base: 'main',
      actions: ['approve_pr', 'merge'],
      lineCount: 412,
      effort: 'quick',
      mergeable: false,
    });
    expect(card?.kind).toBe('pr_gate');
    expect(card?.subject?.headSha).toBe('abc12345');
    expect(card?.subject?.actions).toEqual(['approve_pr']);
    expect(card?.effort).toBe('deep');
    expect(card?.urgency).toBe('blocking');
    expect(card?.details).toContain('10% canary');

    const generic = await inbox.handleAction(sessionId, { kind: 'resolve', cardId: card!.id });
    expect(generic.ok).toBe(false);

    await expect(
      domain.settlePrCard({
        sessionId,
        prUrl,
        outcome: 'merged',
        expectedHeadSha: 'stale000',
      })
    ).rejects.toThrow(/head commit changed/i);

    const conflict = await domain.settlePrCard({
      sessionId,
      prUrl,
      outcome: 'conflict',
    });
    expect(conflict?.status).toBe('closed');
    expect(conflict?.resolution?.status).toBe('conflict');

    now.value = 2_000;
    const resynced = await domain.syncPrCard({
      sessionId,
      botId,
      prUrl,
      title: 'Reopen attempt',
      headSha: 'def67890',
      base: 'main',
    });
    expect(resynced?.status).toBe('closed');
    expect(resynced?.title).toBe('Merge PR #42');
  });

  it('auto-creates Needs You review cards for new open PRs, skips draft/closed, and settles on merge without resurrecting', async () => {
    const now = { value: 1_000 };
    const { domain, inbox } = await createHarness(now);
    const trackedUrl = 'https://github.com/LodyAI/Lody/pull/77';
    const childPrUrl = 'https://github.com/LodyAI/Lody/pull/99';
    const draftPrUrl = 'https://github.com/LodyAI/Lody/pull/100';
    const alreadyMergedUrl = 'https://github.com/LodyAI/Lody/pull/101';
    const childSessionId = 'sess-child-worker' as SessionId;

    await domain.syncPrCard({
      sessionId,
      botId,
      prUrl: trackedUrl,
      title: 'Merge PR #77',
      summary: 'Ready for review',
      headSha: 'sha11111',
      base: 'main',
      actions: ['approve_pr', 'merge'],
    });

    // Dirty conflict observation on a head-pinned pr_gate withdraws the merge gate (settled: 1),
    // while a brand-new open child PR auto-creates a live PR review card (created: 1).
    // Draft and already-merged PRs do NOT auto-create cards.
    now.value = 2_000;
    const conflictRes = await domain.syncPrObservations({
      sessionId: childSessionId,
      botId,
      sessionTitle: 'Fix Windows EBUSY in e2e',
      observations: [
        { url: trackedUrl, status: 'open', headSha: 'sha11111', mergeState: 'd' },
        { url: childPrUrl, status: 'open', headSha: 'sha99999', mergeState: 'c' },
        { url: draftPrUrl, status: 'draft', headSha: 'shadraft', mergeState: 'c' },
        { url: alreadyMergedUrl, status: 'merged', headSha: 'shamerged', mergeState: 'c' },
      ],
    });
    expect(conflictRes).toEqual({ created: 1, updated: 0, settled: 1 });

    const autoCard = (await inbox.readCards()).find((c) => c.subject?.url === childPrUrl);
    expect(autoCard).toMatchObject({
      kind: 'freeform',
      status: 'active',
      botId,
      sourceSessionId: childSessionId,
      title: 'Fix Windows EBUSY in e2e',
      subject: {
        kind: 'pr',
        url: childPrUrl,
        headSha: 'sha99999',
        actions: ['approve_pr', 'merge'],
      },
    });
    expect((await inbox.readCards()).some((c) => c.subject?.url === draftPrUrl)).toBe(false);
    expect((await inbox.readCards()).some((c) => c.subject?.url === alreadyMergedUrl)).toBe(false);

    // Merged observation settles the auto-created child PR card automatically,
    // and repeated observations never resurrect it.
    now.value = 2_500;
    const childMergedRes = await domain.syncPrObservations({
      sessionId: childSessionId,
      botId,
      observations: [{ url: childPrUrl, status: 'merged', headSha: 'sha99999', mergeState: 'c' }],
    });
    expect(childMergedRes).toEqual({ created: 0, updated: 0, settled: 1 });
    const settledAuto = (await inbox.readCards()).find((c) => c.id === autoCard!.id);
    expect(settledAuto?.status).toBe('resolved');
    expect(settledAuto?.resolution?.settledBy).toBe('github');

    now.value = 2_600;
    const repeatOpenRes = await domain.syncPrObservations({
      sessionId: childSessionId,
      botId,
      observations: [{ url: childPrUrl, status: 'open', headSha: 'sha99999', mergeState: 'c' }],
    });
    expect(repeatOpenRes).toEqual({ created: 0, updated: 0, settled: 0 });

    // Proposing a fresh merge card after fixing conflicts creates a new active pr_gate
    // that withdraws if headSha drifts and settles to resolved when merged on GitHub.
    now.value = 3_000;
    const proposed = await domain.proposePrMergeCard({
      sessionId,
      botId,
      prUrl: trackedUrl,
      title: 'Merge PR #77',
      headSha: 'sha22222',
      base: 'main',
      mergeMethod: 'squash',
    });
    expect(proposed.status).toBe('active');
    expect(proposed.subject?.headSha).toBe('sha22222');

    // Merged observation settles the coordinator-filed card.
    now.value = 4_000;
    const mergedRes = await domain.syncPrObservations({
      sessionId: childSessionId,
      botId,
      observations: [{ url: trackedUrl, status: 'merged', headSha: 'sha22222', mergeState: 'c' }],
    });
    expect(mergedRes).toEqual({ created: 0, updated: 0, settled: 1 });

    // Repeated observation is a no-op once settled.
    now.value = 5_000;
    const noopRes = await domain.syncPrObservations({
      sessionId: childSessionId,
      botId,
      observations: [{ url: trackedUrl, status: 'merged', headSha: 'sha22222', mergeState: 'c' }],
    });
    expect(noopRes).toEqual({ created: 0, updated: 0, settled: 0 });
  });

  it('proposePrMergeCard supersedes open PR review card and syncPrObservations settles non-pr_gate PR cards', async () => {
    const now = { value: 1_000 };
    const { domain, inbox } = await createHarness(now);
    const prUrl = 'https://github.com/LodyAI/Lody/pull/205';
    const meta = {
      id: sessionId,
      machineId,
      userId: 'alice',
      bot: { version: 1, botId },
    } as unknown as SessionMeta;

    // 1. Agent creates a regular PR review card via lody_bot_inbox.
    const review = await inbox.manage(
      {
        action: 'create',
        kind: 'freeform',
        title: 'Review PR #205',
        summary: 'Please review changes',
        subject: { kind: 'pr', url: prUrl, actions: ['approve_pr'] },
      },
      { sessionId, meta, bot: null }
    );
    expect(review.item?.status).toBe('active');

    // 2. Proposing a merge card supersedes the open review card atomically (1 PR = 1 active card).
    now.value = 2_000;
    const mergeGate = await domain.proposePrMergeCard({
      sessionId,
      botId,
      prUrl,
      title: 'Merge PR #205',
      headSha: 'abc9999',
      base: 'main',
      mergeMethod: 'squash',
    });
    const allAfterPropose = await inbox.readCards();
    const supersededReview = allAfterPropose.find((c) => c.id === review.item!.id);
    expect(supersededReview?.status).toBe('closed');
    expect(supersededReview?.resolution?.status).toBe('superseded');
    expect(mergeGate.kind).toBe('pr_gate');
    expect(mergeGate.status).toBe('active');

    // 3. Head SHA drift withdraws the merge gate so stale commits cannot merge.
    now.value = 3_000;
    const driftRes = await domain.syncPrObservations({
      sessionId,
      botId,
      observations: [{ url: prUrl, status: 'open', headSha: 'new8888', mergeState: 'c' }],
    });
    expect(driftRes).toEqual({ created: 0, updated: 0, settled: 1 });
    const afterDrift = (await inbox.readCards()).find((c) => c.id === mergeGate.id);
    expect(afterDrift?.status).toBe('closed');
    expect(afterDrift?.resolution?.status).toBe('stale_head');

    // 4. Regular PR review card is also settled automatically when GitHub merges the PR.
    const reviewUrl2 = 'https://github.com/LodyAI/Lody/pull/206';
    const review2 = await inbox.manage(
      {
        action: 'create',
        kind: 'freeform',
        title: 'Review PR #206',
        subject: { kind: 'pr', url: reviewUrl2, actions: ['approve_pr'] },
      },
      { sessionId, meta, bot: null }
    );
    now.value = 4_000;
    const mergedReview = await domain.syncPrObservations({
      sessionId,
      botId,
      observations: [{ url: reviewUrl2, status: 'merged', headSha: 'fin1234', mergeState: 'c' }],
    });
    expect(mergedReview).toEqual({ created: 0, updated: 0, settled: 1 });
    const settledReview2 = (await inbox.readCards()).find((c) => c.id === review2.item!.id);
    expect(settledReview2?.status).toBe('resolved');
    expect(settledReview2?.resolution?.settledBy).toBe('github');
  });

  it('settles merged PRs with newer SHA as github and keeps settled permission/PR cards immutable', async () => {
    const now = { value: 1_000 };
    const { domain, inbox } = await createHarness(now);
    const mergeAfterPushUrl = 'https://github.com/LodyAI/Lody/pull/102';

    await domain.syncPrCard({
      sessionId,
      botId,
      prUrl: mergeAfterPushUrl,
      title: 'Merge PR #102',
      headSha: 'bbb11111',
      actions: ['approve_pr', 'merge'],
    });
    const settledRes = await domain.syncPrObservations({
      sessionId,
      botId,
      observations: [
        { url: mergeAfterPushUrl, status: 'merged', headSha: 'bbb99999', mergeState: 'c' },
      ],
    });
    expect(settledRes).toEqual({ created: 0, updated: 0, settled: 1 });
    const cards = await inbox.readCards();
    const mergedCard = cards.find((c) => c.subject?.url === mergeAfterPushUrl)!;
    expect(mergedCard.status).toBe('resolved');
    expect(mergedCard.resolution?.settledBy).toBe('github');
    expect(mergedCard.subject?.headSha).toBe('bbb99999');

    // Settled permission cards are immutable: a late cancellation cannot overwrite approval.
    await domain.syncPermissionRequest({
      sessionId,
      botId,
      interactionId: 'perm-immut-1',
      title: 'Allow git push',
    });
    const approvedPerm = await domain.settlePermissionInteraction({
      sessionId,
      interactionId: 'perm-immut-1',
      outcome: 'approved',
    });
    now.value = 2_000;
    const lateCancel = await domain.settlePermissionInteraction({
      sessionId,
      interactionId: 'perm-immut-1',
      outcome: 'cancelled',
    });
    expect(lateCancel?.status).toBe('resolved');
    expect(lateCancel?.resolution?.status).toBe('approved');
    expect(lateCancel?.resolvedAt).toBe(approvedPerm?.resolvedAt);

    // Settled PR cards are immutable: a later settlePrCard call must not overwrite resolution.
    const conflictUrl = 'https://github.com/LodyAI/Lody/pull/103';
    await domain.syncPrCard({
      sessionId,
      botId,
      prUrl: conflictUrl,
      title: 'Merge PR #103',
      headSha: 'ccc11111',
    });
    const closedConflict = await domain.settlePrCard({
      sessionId,
      prUrl: conflictUrl,
      outcome: 'conflict',
    });
    expect(closedConflict?.status).toBe('closed');
    expect(closedConflict?.resolution?.status).toBe('conflict');
    now.value = 3_000;
    const afterMergedObs = await domain.settlePrCard({
      sessionId,
      prUrl: conflictUrl,
      outcome: 'merged',
      settledBy: 'github',
      finalHeadSha: 'ccc99999',
    });
    expect(afterMergedObs?.status).toBe('closed');
    expect(afterMergedObs?.resolution?.status).toBe('conflict');
    expect(afterMergedObs?.resolvedAt).toBe(closedConflict?.resolvedAt);
  });

  it('syncPrObservations trips human_takeover on external push and clears awaitingPush on expected push', async () => {
    const now = { value: 10_000 };
    const { domain, manager } = await createHarness(now);
    const prUrl = 'https://github.com/LodyAI/Lody/pull/310';
    const prKey = buildWatchedPrKey('LodyAI/Lody', 310);

    await upsertBotWatchedPrInRepo(
      manager.repo,
      workspaceId,
      botId as BotId,
      prKey,
      (): BotWatchedPrDoc => ({
        v: 1,
        key: prKey,
        botId: botId as BotId,
        sourceSessionId: sessionId,
        repoFullName: 'LodyAI/Lody',
        prNumber: 310,
        url: prUrl,
        status: 'open',
        headSha: 'aaa1111',
        watchGuard: createDefaultBotPrWatchGuard({ awaitingPush: true }),
        watchedAt: 1000,
        updatedAt: 1000,
      })
    );

    // Expected push clears awaitingPush while keeping watch active.
    now.value = 11_000;
    await domain.syncPrObservations({
      sessionId,
      botId,
      observations: [{ url: prUrl, status: 'open', headSha: 'bbb2222', mergeState: 'c' }],
    });
    const afterExpected = (
      await readBotWatchedPrsFromRepo(manager.repo, workspaceId, botId as BotId)
    )[prKey];
    expect(afterExpected?.headSha).toBe('bbb2222');
    expect(afterExpected?.watchGuard?.enabled).toBe(true);
    expect(afterExpected?.watchGuard?.awaitingPush).toBe(false);

    // Unexpected external push trips human_takeover pause.
    now.value = 12_000;
    await domain.syncPrObservations({
      sessionId,
      botId,
      observations: [{ url: prUrl, status: 'open', headSha: 'ccc3333', mergeState: 'c' }],
    });
    const afterHumanPush = (
      await readBotWatchedPrsFromRepo(manager.repo, workspaceId, botId as BotId)
    )[prKey];
    expect(afterHumanPush?.headSha).toBe('ccc3333');
    expect(afterHumanPush?.watchGuard?.enabled).toBe(false);
    expect(afterHumanPush?.watchGuard?.pausedReason).toBe('human_takeover');
  });
});
