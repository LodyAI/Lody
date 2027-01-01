import { afterEach, describe, expect, it } from 'vitest';
import { LoroRepo } from 'loro-repo';
import {
  getSessionRoomId,
  type MachineId,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import type { Logger } from '@/utils/logger';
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
  return { domain, inbox };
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

    const generic = await inbox.handleAction(sessionId, { kind: 'dismiss', cardId: card!.id });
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

  it('reconciles open PR cards from live poller observations without creating unsolicited cards', async () => {
    const now = { value: 1_000 };
    const { domain } = await createHarness(now);
    const trackedUrl = 'https://github.com/LodyAI/Lody/pull/77';
    const untrackedUrl = 'https://github.com/LodyAI/Lody/pull/99';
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

    // Dirty conflict observation originating from child session strips merge & escalates blocking.
    now.value = 2_000;
    const conflictRes = await domain.syncPrObservations({
      sessionId: childSessionId,
      botId,
      observations: [
        { url: trackedUrl, status: 'open', headSha: 'sha11111', mergeState: 'd' },
        { url: untrackedUrl, status: 'open', headSha: 'sha99999', mergeState: 'c' },
      ],
    });
    expect(conflictRes).toEqual({ updated: 1, settled: 0 });

    // Clean observation restores merge action and clears auto conflict summary.
    now.value = 3_000;
    const cleanRes = await domain.syncPrObservations({
      sessionId: childSessionId,
      botId,
      observations: [{ url: trackedUrl, status: 'open', headSha: 'sha22222', mergeState: 'c' }],
    });
    expect(cleanRes).toEqual({ updated: 1, settled: 0 });

    // Merged observation settles the coordinator-filed card.
    now.value = 4_000;
    const mergedRes = await domain.syncPrObservations({
      sessionId: childSessionId,
      botId,
      observations: [{ url: trackedUrl, status: 'merged', headSha: 'sha22222', mergeState: 'c' }],
    });
    expect(mergedRes).toEqual({ updated: 0, settled: 1 });

    // Repeated observation is a no-op once settled.
    now.value = 5_000;
    const noopRes = await domain.syncPrObservations({
      sessionId: childSessionId,
      botId,
      observations: [{ url: trackedUrl, status: 'merged', headSha: 'sha22222', mergeState: 'c' }],
    });
    expect(noopRes).toEqual({ updated: 0, settled: 0 });
  });

  it('keeps approve_pr-only cards merge-free, clears blocking on behind, and settles merged PRs with newer SHA as github', async () => {
    const now = { value: 1_000 };
    const { domain, inbox } = await createHarness(now);
    const approveOnlyUrl = 'https://github.com/LodyAI/Lody/pull/101';
    const mergeAfterPushUrl = 'https://github.com/LodyAI/Lody/pull/102';

    await domain.syncPrCard({
      sessionId,
      botId,
      prUrl: approveOnlyUrl,
      title: 'Approve PR #101',
      headSha: 'aaa11111',
      actions: ['approve_pr'],
    });
    await domain.syncPrObservations({
      sessionId,
      botId,
      observations: [{ url: approveOnlyUrl, status: 'open', headSha: 'aaa11111', mergeState: 'd' }],
    });
    await domain.syncPrObservations({
      sessionId,
      botId,
      observations: [{ url: approveOnlyUrl, status: 'open', headSha: 'aaa11111', mergeState: 'h' }],
    });
    let cards = await inbox.readCards();
    const approveCard = cards.find((c) => c.subject?.url === approveOnlyUrl)!;
    expect(approveCard.urgency).toBe('important');
    expect(approveCard.subject?.actions).toEqual(['approve_pr']);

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
    expect(settledRes).toEqual({ updated: 0, settled: 1 });
    cards = await inbox.readCards();
    const mergedCard = cards.find((c) => c.subject?.url === mergeAfterPushUrl)!;
    expect(mergedCard.status).toBe('resolved');
    expect(mergedCard.resolution?.settledBy).toBe('github');
    expect(mergedCard.subject?.headSha).toBe('bbb99999');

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
});
