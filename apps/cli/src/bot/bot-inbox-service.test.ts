import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LoroRepo } from 'loro-repo';
import {
  BOT_INBOX_CARD_VERSION,
  WORKSPACE_BOT_VERSION,
  buildAutoMergeFenceSubjectRef,
  buildSecretSubjectRef,
  createAgentInboxCardDoc,
  getBotInboxFlockDocId,
  getBotStateFlockDocId,
  getSessionRoomId,
  getWorkspaceFlockDocId,
  matchApprovedAutoMergeFence,
  normalizeBotInboxCardDoc,
  verifyWorkspaceBot,
  writeBotAutoMergeFenceToBotFlock,
  writeBotInboxCardToFlock,
  writeWorkspaceBotToFlock,
  type BotAutoMergeFenceDoc,
  type MachineId,
  type SessionId,
  type SessionMeta,
  type WorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import { SessionDocument, type LoroDocumentManager } from '@/lib/loro/doc';
import type { Logger } from '@/utils/logger';
import { composeTestSessionDoc } from '../../tests/session-doc-fixture';
import { readBotAutoMergeFencesFromRepo } from './bot-catalog';
import { BotInboxService } from './bot-inbox-service';
import { BotRecordingService } from './bot-recording-service';
import {
  deleteBotSecret,
  hasBotSecret,
  listBotSecretMetadata,
  validateBotSecretRequest,
} from './bot-secret-store';
import { isToolAllowedForBotExposure, resolveBotToolsExposureForSession } from './bot-tools-policy';
import { resolveBotInboxAttachmentInputs } from '@/mcp/bot-tools';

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

const workspaceId = 'ws-inbox-1' as WorkspaceId;
const machineId = 'machine-alice' as MachineId;
const sessionId = 'sess-alice-bot' as SessionId;
const botId = 'bot:primary:ws-inbox-1:alice' as const;

const activeCleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (activeCleanups.length > 0) await activeCleanups.pop()!();
});

async function createHarness(now: { value: number }) {
  const repo = await LoroRepo.create({});
  const { flock: workspaceFlock } = await repo.openFlockDoc(
    getBotInboxFlockDocId(workspaceId, 'alice')
  );
  const docs = new Map<SessionId, SessionDocument>();
  const manager = {
    repo,
    isEncryptedWorkspace: () => false,
    getOrCreateSessionDoc: async (id: SessionId) => {
      let doc = docs.get(id);
      if (!doc) {
        doc = new SessionDocument(repo, id, async () => {}, silentLogger);
        composeTestSessionDoc(doc);
        docs.set(id, doc);
      }
      return doc;
    },
  } as unknown as LoroDocumentManager;
  activeCleanups.push(async () => {
    for (const doc of docs.values()) await doc.destroy();
    docs.clear();
    await repo.destroy();
  });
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
  // Seed a primary Bot row so enqueueBotSessionTurn can resolve its defaults.
  const bot: WorkspaceBot = {
    v: WORKSPACE_BOT_VERSION,
    id: botId,
    kind: 'primary',
    ownerUserId: 'alice',
    name: 'Alice Assistant',
    visibility: 'private',
    machineId,
    activeSessionId: sessionId,
    createdAt: 100,
    updatedAt: 100,
    revision: 1,
  };
  const { flock: workspaceBotFlock } = await repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
  writeWorkspaceBotToFlock(workspaceBotFlock, bot);
  const service = new BotInboxService({
    workspaceId,
    machineId,
    userId: 'alice',
    manager,
    logger: silentLogger,
    now: () => now.value,
  });
  const readQueue = async (id: SessionId = sessionId) =>
    (await (await manager.getOrCreateSessionDoc(id)).getDocState())?.mq ?? [];
  return { repo, manager, service, meta, readQueue, flock: workspaceFlock, bot };
}

const decisionOptions = [
  { id: 'main', label: 'main', recommended: true },
  { id: 'develop', label: 'develop' },
];

describe('BotInboxService', () => {
  it('manages card lifecycle without moving agent engagement', async () => {
    const now = { value: 1000 };
    const h = await createHarness(now);
    const created = await h.service.manage(
      {
        action: 'create',
        kind: 'decision',
        title: 'Choose base branch',
        summary: 'Which branch should the change target?',
        options: decisionOptions,
        priority: 10,
      },
      { sessionId, meta: h.meta, bot: null }
    );
    expect(created.item?.id).toMatch(/^[A-Za-z0-9_.:-]+$/);
    expect(created.item).toMatchObject({
      kind: 'decision',
      status: 'active',
      priority: 10,
      engagementSource: 'auto',
      engagedAt: 1000,
    });
    const itemId = created.item!.id;

    const listed = await h.service.manage(
      { action: 'list' },
      { sessionId, meta: h.meta, bot: null }
    );
    expect(listed.items?.map((c) => c.id)).toEqual([itemId]);

    now.value = 2000;
    const updated = await h.service.manage(
      { action: 'update', itemId, title: 'Pick base branch', summary: 'Updated summary' },
      { sessionId, meta: h.meta, bot: null }
    );
    expect(updated.item?.title).toBe('Pick base branch');
    expect(updated.item?.engagementSource).toBe('auto');
    expect(updated.item?.engagedAt).toBe(1000);

    now.value = 2500;
    const adjusted = await h.service.manage(
      { action: 'adjust', itemId, delta: -15 },
      { sessionId, meta: h.meta, bot: null }
    );
    expect(adjusted.item?.priority).toBe(-5);
    expect(adjusted.item?.priorityChangedAt).toBe(2500);

    now.value = 3000;
    const snoozed = await h.service.manage(
      { action: 'snooze', itemId, until: 5000 },
      { sessionId, meta: h.meta, bot: null }
    );
    expect(snoozed.item?.status).toBe('snoozed');
    expect(snoozed.item?.snoozeUntil).toBe(5000);
    expect(snoozed.item?.engagementSource).toBe('auto');

    const closed = await h.service.manage(
      { action: 'close', itemId, reason: 'superseded' },
      { sessionId, meta: h.meta, bot: null }
    );
    expect(closed.item?.status).toBe('closed');
    expect(closed.item?.resolution).toMatchObject({ settledBy: 'agent', note: 'superseded' });
  });

  it('persists human resolution then wakes the root with a deterministic operation', async () => {
    const now = { value: 1000 };
    const h = await createHarness(now);
    const created = await h.service.manage(
      {
        action: 'create',
        kind: 'decision',
        title: 'Choose base branch',
        options: decisionOptions,
      },
      { sessionId, meta: h.meta, bot: null }
    );
    const cardId = created.item!.id;
    now.value = 2000;
    const resolved = await h.service.handleAction(sessionId, {
      kind: 'resolve',
      cardId,
      optionId: 'main',
      note: 'use main',
    });
    expect(resolved.ok).toBe(true);
    expect(resolved.card).toMatchObject({
      status: 'resolved',
      engagementSource: 'human',
      engagedAt: 2000,
      resolution: { optionId: 'main', note: 'use main', settledBy: 'human', resolvedAt: 2000 },
    });

    const queued = await h.readQueue();
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ operationId: `botInboxResolve:${cardId}` });
    expect(queued[0]?.task).toContain('[Inbox card answered: Choose base branch');
    expect(queued[0]?.task).toContain('selected option: main — main');
    expect(queued[0]?.task).toContain('note: use main');

    const retried = await h.service.handleAction(sessionId, {
      kind: 'resolve',
      cardId,
      optionId: 'main',
      note: 'use main',
    });
    expect(retried.ok).toBe(true);
    expect(await h.readQueue()).toHaveLength(1);

    const conflict = await h.service.handleAction(sessionId, {
      kind: 'resolve',
      cardId,
      optionId: 'develop',
    });
    expect(conflict.ok).toBe(false);
    expect(conflict.error).toMatch(/already settled/);
  });

  it('dismiss/snooze/unsnooze do not wake; domain cards reject generic resolve', async () => {
    const now = { value: 1000 };
    const h = await createHarness(now);
    const created = await h.service.manage(
      { action: 'create', kind: 'fyi', title: 'FYI', summary: 'Done' },
      { sessionId, meta: h.meta, bot: null }
    );
    const cardId = created.item!.id;
    now.value = 2000;
    const snoozed = await h.service.handleAction(sessionId, {
      kind: 'snooze',
      cardId,
      until: 5000,
    });
    expect(snoozed.ok).toBe(true);
    expect(snoozed.card?.status).toBe('snoozed');
    expect(await h.readQueue()).toHaveLength(0);
    const unsnoozed = await h.service.handleAction(sessionId, { kind: 'unsnooze', cardId });
    expect(unsnoozed.ok).toBe(true);
    expect(unsnoozed.card?.status).toBe('active');
    expect(await h.readQueue()).toHaveLength(0);

    const permission = normalizeBotInboxCardDoc({
      ...created.item,
      id: 'permission_1',
      kind: 'permission',
      status: 'active',
      options: [
        { id: 'allow', label: 'Allow', recommended: true },
        { id: 'deny', label: 'Deny' },
      ],
    })!;
    const { flock } = await h.repo.openFlockDoc(getBotInboxFlockDocId(workspaceId, 'alice'));
    writeBotInboxCardToFlock(flock as never, permission);
    const rejected = await h.service.handleAction(sessionId, {
      kind: 'resolve',
      cardId: permission.id,
      optionId: 'allow',
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toMatch(/domain inbox cards/i);

    await expect(
      h.service.manage(
        { action: 'snooze', itemId: permission.id, until: 5000 },
        { sessionId, meta: h.meta, bot: null }
      )
    ).rejects.toThrow(/domain inbox cards/i);

    await expect(
      h.service.manage(
        { action: 'create', kind: 'fyi', title: 'Routine ping', urgency: 'low' },
        { sessionId, meta: h.meta, bot: null }
      )
    ).rejects.toThrow(/low urgency/i);
  });

  it('rejects foreign owners and exposes the tool only to owner/background contexts', async () => {
    const now = { value: 1000 };
    const h = await createHarness(now);
    const created = await h.service.manage(
      { action: 'create', kind: 'fyi', title: 'FYI' },
      { sessionId, meta: h.meta, bot: null }
    );
    const cardId = created.item!.id;
    const bobSession = 'sess-bob' as SessionId;
    await h.repo.upsertDocMeta(getSessionRoomId(bobSession), {
      id: bobSession,
      machineId,
      userId: 'bob',
      createdAt: '2026-12-20T00:00:00.000Z',
      cliType: 'builtin',
      agentType: 'sorbet',
      bot: { version: 1, botId },
    } as never);
    const denied = await h.service.handleAction(bobSession, { kind: 'dismiss', cardId });
    expect(denied.ok).toBe(false);
    expect(denied.error).toMatch(/access denied/);
    expect(isToolAllowedForBotExposure('owner_primary', 'lody_bot_inbox')).toBe(true);
    expect(isToolAllowedForBotExposure('owner_specialist', 'lody_bot_inbox')).toBe(true);
    expect(isToolAllowedForBotExposure('trigger', 'lody_bot_inbox')).toBe(true);
    expect(isToolAllowedForBotExposure('channel', 'lody_bot_inbox')).toBe(true);
    expect(isToolAllowedForBotExposure('member', 'lody_bot_inbox')).toBe(false);
    expect(isToolAllowedForBotExposure('collab_request', 'lody_bot_inbox')).toBe(false);
    expect(isToolAllowedForBotExposure('none', 'lody_bot_inbox')).toBe(false);
  });

  it('allows card actions from Bot child sessions while rejecting ordinary sessions', async () => {
    const now = { value: 1000 };
    const h = await createHarness(now);
    const created = await h.service.manage(
      { action: 'create', kind: 'fyi', title: 'Child card' },
      { sessionId, meta: h.meta, bot: null }
    );
    const childSession = 'sess-alice-child' as SessionId;
    await h.repo.upsertDocMeta(getSessionRoomId(childSession), {
      id: childSession,
      machineId,
      userId: 'alice',
      openedByBotId: botId,
      createdAt: '2026-12-20T00:00:00.000Z',
      cliType: 'builtin',
      agentType: 'sorbet',
    } as never);
    const childResolution = await h.service.handleAction(childSession, {
      kind: 'dismiss',
      cardId: created.item!.id,
    });
    expect(childResolution.ok).toBe(true);

    const createdPlain = await h.service.manage(
      { action: 'create', kind: 'fyi', title: 'Plain session card' },
      { sessionId, meta: h.meta, bot: null }
    );
    const plainSession = 'sess-alice-plain' as SessionId;
    await h.repo.upsertDocMeta(getSessionRoomId(plainSession), {
      id: plainSession,
      machineId,
      userId: 'alice',
      createdAt: '2026-12-20T00:00:00.000Z',
      cliType: 'builtin',
      agentType: 'sorbet',
    } as never);
    const plainResolution = await h.service.handleAction(plainSession, {
      kind: 'dismiss',
      cardId: createdPlain.item!.id,
    });
    expect(plainResolution.ok).toBe(false);
    expect(plainResolution.error).toMatch(/access denied/);
  });

  it('supports engagedAt backdating on auto cards, keeps human engagement sticky, and skips wake on notifyAgent=false', async () => {
    const now = { value: 5_000 };
    const h = await createHarness(now);

    const created = await h.service.manage(
      {
        action: 'create',
        kind: 'freeform',
        title: 'Old ask registered late',
        engagedAt: 1_200,
      },
      { sessionId, meta: h.meta, bot: null }
    );
    expect(created.item?.engagedAt).toBe(1_200);
    expect(created.item?.engagementSource).toBe('auto');

    const adjusted = await h.service.manage(
      { action: 'adjust', itemId: created.item!.id, engagedAt: 1_500 },
      { sessionId, meta: h.meta, bot: null }
    );
    expect(adjusted.item?.engagedAt).toBe(1_500);

    await expect(
      h.service.manage(
        { action: 'adjust', itemId: created.item!.id, engagedAt: 9_999 },
        { sessionId, meta: h.meta, bot: null }
      )
    ).rejects.toThrow(/not in the future/i);

    await expect(
      h.service.manage(
        { action: 'create', kind: 'fyi', title: 'Future engagedAt', engagedAt: 9_999 },
        { sessionId, meta: h.meta, bot: null }
      )
    ).rejects.toThrow(/future/i);

    // Human snooze/unsnooze stamps sticky human engagement.
    now.value = 6_000;
    const snoozed = await h.service.handleAction(sessionId, {
      kind: 'snooze',
      cardId: created.item!.id,
      until: 10_000,
    });
    expect(snoozed.ok).toBe(true);
    expect(snoozed.card?.engagementSource).toBe('human');
    expect(snoozed.card?.engagedAt).toBe(6_000);

    await expect(
      h.service.manage(
        { action: 'adjust', itemId: created.item!.id, engagedAt: 2_000 },
        { sessionId, meta: h.meta, bot: null }
      )
    ).rejects.toThrow(/sticky/i);

    // Rule 40: replying in chat + resolving with notifyAgent=false does NOT enqueue a second wake.
    now.value = 7_000;
    const resolved = await h.service.handleAction(sessionId, {
      kind: 'resolve',
      cardId: created.item!.id,
      note: 'Already replied in chat',
      notifyAgent: false,
    });
    expect(resolved.ok).toBe(true);
    expect(resolved.card?.status).toBe('resolved');
    expect(resolved.card?.resolution?.notifyAgent).toBe(false);
    expect(await h.readQueue()).toHaveLength(0);

    // Retry from another client with default notifyAgent=true MUST still stay silent.
    const retry = await h.service.handleAction(sessionId, {
      kind: 'resolve',
      cardId: created.item!.id,
      note: 'Already replied in chat',
    });
    expect(retry.ok).toBe(true);
    expect(await h.readQueue()).toHaveLength(0);

    // Agent cannot override or close a human-snoozed card.
    const second = await h.service.manage(
      { action: 'create', kind: 'fyi', title: 'Human snooze guard' },
      { sessionId, meta: h.meta, bot: null }
    );
    await h.service.handleAction(sessionId, {
      kind: 'snooze',
      cardId: second.item!.id,
      until: 20_000,
    });
    await expect(
      h.service.manage(
        { action: 'close', itemId: second.item!.id, reason: 'agent override' },
        { sessionId, meta: h.meta, bot: null }
      )
    ).rejects.toThrow(/human-snoozed/i);
  });

  it('isolates manage() per Bot, supports update(status=active), and executes head-pinned approve_merge', async () => {
    const now = { value: 1_000 };
    const h = await createHarness(now);
    const otherBotMeta = {
      ...h.meta,
      bot: { version: 1, botId: 'bot:specialist:ws-bot-inbox:other' },
    } as SessionMeta;

    // 1. Cross-Bot isolation on list/update/close.
    const mine = await h.service.manage(
      { action: 'create', kind: 'fyi', title: 'Primary card' },
      { sessionId, meta: h.meta, bot: null }
    );
    const otherList = await h.service.manage(
      { action: 'list', state: 'all' },
      { sessionId, meta: otherBotMeta, bot: null }
    );
    expect(otherList.items).toHaveLength(0);
    await expect(
      h.service.manage(
        { action: 'update', itemId: mine.item!.id, title: 'Hijacked' },
        { sessionId, meta: otherBotMeta, bot: null }
      )
    ).rejects.toThrow(/another Bot/i);

    // 2. Agent snooze -> update(status='active') unsnoozes the card.
    const snoozed = await h.service.manage(
      { action: 'snooze', itemId: mine.item!.id, until: 10_000 },
      { sessionId, meta: h.meta, bot: null }
    );
    expect(snoozed.item?.status).toBe('snoozed');
    const reactivated = await h.service.manage(
      { action: 'update', itemId: mine.item!.id, status: 'active', summary: 'Ready again' },
      { sessionId, meta: h.meta, bot: null }
    );
    expect(reactivated.item?.status).toBe('active');
    expect(reactivated.item?.snoozeUntil).toBeUndefined();

    // 3. Human approve_merge verifies exact pinned headSha + base and merges via GitHub API.
    const { BotDomainCardService } = await import('./bot-domain-card-service');
    const domain = new BotDomainCardService({
      workspaceId,
      machineId,
      userId: 'alice',
      manager: h.manager,
      logger: silentLogger,
      now: () => now.value,
    });
    const gate = await domain.proposePrMergeCard({
      sessionId,
      botId: h.bot.id,
      prUrl: 'https://github.com/LodyAI/Lody/pull/500',
      title: 'Merge LodyAI/Lody #500',
      headSha: 'head-500-v1',
      base: 'main',
      mergeMethod: 'squash',
    });

    let liveHead = 'head-500-v2';
    const mergedCalls: Array<{ method: string; sha?: string }> = [];
    const mergeService = new BotInboxService({
      workspaceId,
      machineId,
      userId: 'alice',
      manager: h.manager,
      logger: silentLogger,
      now: () => now.value,
      resolveGitHubToken: async () => 'ghs_test_token',
      fetchPrDetails: async () => ({
        number: 500,
        title: 'PR 500',
        body: '',
        state: 'open',
        draft: false,
        merged: false,
        htmlUrl: 'https://github.com/LodyAI/Lody/pull/500',
        headRef: 'feat/500',
        headSha: liveHead,
        baseRef: 'main',
        mergeable: true,
        mergeableState: 'clean',
        additions: 10,
        deletions: 2,
        changedFiles: 1,
        author: 'alice',
        createdAt: '2027-01-01T00:00:00Z',
        updatedAt: '2027-01-01T00:00:00Z',
      }),
      mergePr: async (_token, _repo, _num, input) => {
        mergedCalls.push({ method: input.method, sha: input.sha });
        return { merged: true, sha: 'merged-sha-500', message: 'merged' };
      },
    });

    // Stale head SHA is rejected and closes the stale card without calling GitHub merge.
    const staleResult = await mergeService.handleAction(sessionId, {
      kind: 'approve_merge',
      cardId: gate.id,
      mergeMethod: 'rebase',
    });
    expect(staleResult.ok).toBe(false);
    expect(staleResult.error).toMatch(/head or base branch changed/i);
    expect(mergedCalls).toHaveLength(0);

    // Fresh merge card with matching head SHA executes GitHub merge and settles as resolved.
    now.value = 3_000;
    const gate2 = await domain.proposePrMergeCard({
      sessionId,
      botId: h.bot.id,
      prUrl: 'https://github.com/LodyAI/Lody/pull/500',
      title: 'Merge LodyAI/Lody #500',
      headSha: 'head-500-v2',
      base: 'main',
      mergeMethod: 'squash',
    });
    const okResult = await mergeService.handleAction(sessionId, {
      kind: 'approve_merge',
      cardId: gate2.id,
      mergeMethod: 'rebase',
    });
    expect(okResult.ok).toBe(true);
    expect(okResult.card?.status).toBe('resolved');
    expect(okResult.card?.resolution?.status).toBe('merged');
    expect(mergedCalls).toEqual([{ method: 'rebase', sha: 'head-500-v2' }]);
  });

  it('resolves inbox attachments from safe URLs and session history while rejecting unsafe schemes', async () => {
    const history = [
      {
        id: 't1',
        role: 'assistant',
        items: [
          {
            type: 'file',
            fileId: 'vid-1',
            fileName: 'walkthrough.mp4',
            mimeType: 'video/mp4',
            sizeBytes: 128,
            transport: 'r2',
          },
          {
            type: 'image_group',
            images: [
              {
                imageId: 'img-1',
                fileName: 'after.png',
                mimeType: 'image/png',
                sizeBytes: 64,
                width: 100,
                height: 100,
                transport: 'r2',
              },
            ],
          },
        ],
      },
    ];

    const resolved = await resolveBotInboxAttachmentInputs({
      attachments: [
        { label: 'Demo video', ref: 'https://cdn.example.com/demo.mp4' },
        { label: 'Screenshot', ref: 'image:img-1' },
        { label: 'Flow recording', ref: 'file:vid-1' },
      ],
      cwd: process.cwd(),
      workspaceId,
      sessionId,
      machineId,
      readCallerHistory: async () => history as never,
      readDelegatedTurn: async () => undefined,
    });
    expect(resolved).toEqual([
      { label: 'Demo video', ref: 'https://cdn.example.com/demo.mp4', kind: 'recording' },
      { label: 'Screenshot', ref: 'image:img-1', kind: 'image' },
      { label: 'Flow recording', ref: 'file:vid-1', kind: 'recording' },
    ]);

    expect(
      await resolveBotInboxAttachmentInputs({
        attachments: [],
        cwd: process.cwd(),
        workspaceId,
        sessionId,
        machineId,
        readCallerHistory: async () => [],
        readDelegatedTurn: async () => undefined,
      })
    ).toEqual([]);

    await expect(
      resolveBotInboxAttachmentInputs({
        attachments: [{ label: 'Bad scheme', ref: 'javascript:alert(1)' }],
        cwd: process.cwd(),
        workspaceId,
        sessionId,
        machineId,
        readCallerHistory: async () => [],
        readDelegatedTurn: async () => undefined,
      })
    ).rejects.toThrow(/Unsupported attachment URL or scheme/i);

    await expect(
      resolveBotInboxAttachmentInputs({
        attachments: [{ label: 'Cred URL', ref: 'https://user:pass@example.com/a.png' }],
        cwd: process.cwd(),
        workspaceId,
        sessionId,
        machineId,
        readCallerHistory: async () => [],
        readDelegatedTurn: async () => undefined,
      })
    ).rejects.toThrow(/Unsupported attachment URL or scheme/i);
  });

  it('exposes only lody_bot_inbox to Bot child sessions, echoes child writes to the parent Bot, and wakes the parent Bot on human resolution', async () => {
    const now = { value: 10_000 };
    const h = await createHarness(now);
    const { flock: wsFlock } = await h.repo.openFlockDoc(getWorkspaceFlockDocId(workspaceId));
    const rawBot: WorkspaceBot = {
      v: WORKSPACE_BOT_VERSION,
      id: botId,
      kind: 'primary',
      ownerUserId: 'alice',
      visibility: 'private',
      name: 'Alice Bot',
      activeSessionId: sessionId,
      machineId,
      createdAt: 100,
      updatedAt: 100,
      revision: 1,
    };
    writeWorkspaceBotToFlock(wsFlock, rawBot);
    const verifiedBot = verifyWorkspaceBot(rawBot, workspaceId)!;

    const childSessionId = 'sess-child-inbox-writer' as SessionId;
    const childMeta: SessionMeta = {
      id: childSessionId,
      machineId,
      userId: 'alice',
      title: 'Implement dark mode settings',
      openedByBotId: botId,
      createdAt: '2026-12-20T00:00:00.000Z',
      cliType: 'builtin',
      agentType: 'sorbet',
    };
    await h.repo.upsertDocMeta(getSessionRoomId(childSessionId), childMeta as never);

    // Policy: Bot child gets 'bot_child' with inbox, send_message (to parent), request_secret, and recording (never stop or memory).
    expect(resolveBotToolsExposureForSession(childMeta, verifiedBot, 'alice')).toBe('bot_child');
    expect(resolveBotToolsExposureForSession(childMeta, verifiedBot, 'bob')).toBe('none');
    expect(
      resolveBotToolsExposureForSession(childMeta, { ...verifiedBot, isArchived: true }, 'alice')
    ).toBe('none');
    expect(isToolAllowedForBotExposure('bot_child', 'lody_bot_inbox')).toBe(true);
    expect(isToolAllowedForBotExposure('bot_child', 'lody_bot_send_message')).toBe(true);
    expect(isToolAllowedForBotExposure('bot_child', 'lody_bot_request_secret')).toBe(true);
    expect(isToolAllowedForBotExposure('bot_child', 'lody_bot_recording')).toBe(true);
    expect(isToolAllowedForBotExposure('bot_child', 'lody_bot_stop')).toBe(false);
    expect(isToolAllowedForBotExposure('bot_child', 'lody_memory_read')).toBe(false);

    // Child creates a decision card directly on its owning Bot's Inbox -> echoed to parent Bot as system wake.
    const created = await h.service.manage(
      {
        action: 'create',
        kind: 'decision',
        title: 'Pick default dark theme',
        summary: 'Choose whether to follow system theme by default.',
        options: [
          { id: 'system', label: 'Follow system', recommended: true },
          { id: 'dark', label: 'Always dark' },
        ],
      },
      { sessionId: childSessionId, meta: childMeta, bot: verifiedBot }
    );
    expect(created.item).toMatchObject({
      botId,
      sourceSessionId: childSessionId,
      status: 'active',
      title: 'Pick default dark theme',
    });

    const queueAfterCreate = await h.readQueue();
    expect(queueAfterCreate).toHaveLength(1);
    expect(queueAfterCreate[0]).toMatchObject({
      operationId: `botInboxChildEcho:${created.item!.id}:create:10000`,
      author: { v: 1, kind: 'system' },
    });
    expect(queueAfterCreate[0]?.task).toContain('[Inbox child update:');
    expect(queueAfterCreate[0]?.task).toContain('Implement dark mode settings');

    // Human answers the child-created decision card -> wakes the parent Bot (never fails on child session).
    now.value = 11_000;
    const resolved = await h.service.handleAction(sessionId, {
      kind: 'resolve',
      cardId: created.item!.id,
      optionId: 'system',
    });
    expect(resolved.ok).toBe(true);
    expect(resolved.card?.status).toBe('resolved');
    const queueAfterResolve = await h.readQueue();
    expect(queueAfterResolve).toHaveLength(2);
    expect(queueAfterResolve[1]).toMatchObject({
      operationId: `botInboxResolve:${created.item!.id}`,
      author: { v: 1, kind: 'system' },
    });
  });

  it('validates secret naming rules, stores submitted secrets off-CRDT, and settles auto-merge fences on owner approval', async () => {
    expect(() =>
      validateBotSecretRequest({ variable: 'lowercase_key', purpose: 'deploy' })
    ).toThrow(/upper snake case/);
    expect(() =>
      validateBotSecretRequest({
        variable: 'LINEAR_TOKEN',
        purpose: 'linear',
        mcpServer: 'linear',
      })
    ).toThrow(/MCP_/);
    expect(
      validateBotSecretRequest({
        variable: 'MCP_LINEAR_TOKEN',
        purpose: 'Read Linear issues',
        mcpServer: 'linear',
      })
    ).toMatchObject({ variable: 'MCP_LINEAR_TOKEN', mcpServer: 'linear' });

    const now = { value: 20_000 };
    const h = await createHarness(now);

    const secretCardId = 'sec-card-1';
    const secretCard = normalizeBotInboxCardDoc(
      {
        v: BOT_INBOX_CARD_VERSION,
        id: secretCardId,
        forUserId: 'alice',
        botId,
        sourceSessionId: sessionId,
        kind: 'secret',
        status: 'active',
        priority: 8,
        isBlocking: true,
        urgency: 'blocking',
        engagementSource: 'auto',
        engagedAt: 20_000,
        title: 'Provide DEPLOY_API_KEY',
        summary: 'Needed for staging deploy hook',
        subjectRef: buildSecretSubjectRef(botId, 'DEPLOY_API_KEY'),
        createdAt: 20_000,
        updatedAt: 20_000,
      },
      secretCardId
    )!;
    const inboxFlock = (await h.repo.openFlockDoc(getBotInboxFlockDocId(workspaceId, 'alice')))
      .flock;
    writeBotInboxCardToFlock(inboxFlock, secretCard);

    const secretValue = 'super-secret-token-value-999';
    try {
      const submitted = await h.service.handleAction(sessionId, {
        kind: 'submit_secret',
        cardId: secretCardId,
        secretValue,
      });
      expect(submitted.ok).toBe(true);
      expect(submitted.card?.status).toBe('resolved');
      expect(JSON.stringify(submitted.card)).not.toContain(secretValue);
      const q = await h.readQueue();
      expect(q).toHaveLength(1);
      expect(q[0]?.task).toContain('[Secret granted: DEPLOY_API_KEY');
      expect(q[0]?.task).not.toContain(secretValue);
      expect(hasBotSecret({ workspaceId, botId, variable: 'DEPLOY_API_KEY' })).toBe(true);
      const listed = listBotSecretMetadata({ workspaceId, botId });
      expect(listed.some((item) => item.variable === 'DEPLOY_API_KEY')).toBe(true);
      expect(JSON.stringify(listed)).not.toContain(secretValue);
    } finally {
      deleteBotSecret({ workspaceId, botId, variable: 'DEPLOY_API_KEY' });
    }

    const fenceId = 'amf_test_1';
    const fenceDoc: BotAutoMergeFenceDoc = {
      v: 1,
      id: fenceId,
      botId,
      sourceSessionId: sessionId,
      repoFullName: 'LodyAI/Lody',
      baseBranch: 'main',
      mergeMethod: 'squash',
      requireChecksPass: true,
      maxLineCount: 300,
      status: 'pending',
      createdAt: 20_000,
      updatedAt: 20_000,
    };
    const stateFlock = (await h.repo.openFlockDoc(getBotStateFlockDocId(workspaceId, botId))).flock;
    writeBotAutoMergeFenceToBotFlock(stateFlock, fenceDoc);
    expect(
      matchApprovedAutoMergeFence([fenceDoc], {
        repoFullName: 'LodyAI/Lody',
        baseBranch: 'main',
        mergeMethod: 'squash',
        checksPassed: true,
        lineCount: 40,
      })
    ).toBeNull();

    const fenceCard = createAgentInboxCardDoc({
      id: `fence_${fenceId}`,
      forUserId: 'alice',
      botId,
      sourceSessionId: sessionId,
      kind: 'approval',
      title: 'Approve auto-merge: LodyAI/Lody',
      summary: 'Allow squash auto-merge into main',
      subjectRef: buildAutoMergeFenceSubjectRef(fenceId),
      createdAt: 20_000,
    });
    writeBotInboxCardToFlock(inboxFlock, fenceCard);

    now.value = 21_000;
    const approved = await h.service.handleAction(sessionId, {
      kind: 'resolve',
      cardId: fenceCard.id,
    });
    expect(approved.ok).toBe(true);
    const storedFences = await readBotAutoMergeFencesFromRepo(h.repo, workspaceId, botId);
    expect(storedFences[fenceId]?.status).toBe('approved');
    expect(
      matchApprovedAutoMergeFence(Object.values(storedFences), {
        repoFullName: 'LodyAI/Lody',
        baseBranch: 'main',
        mergeMethod: 'squash',
        checksPassed: true,
        lineCount: 120,
      })?.id
    ).toBe(fenceId);
    expect(
      matchApprovedAutoMergeFence(Object.values(storedFences), {
        repoFullName: 'LodyAI/Lody',
        baseBranch: 'main',
        mergeMethod: 'squash',
        checksPassed: true,
        lineCount: 500,
      })
    ).toBeNull();
  });

  it('tracks chaptered verification recordings with assertion validation and manifest output', async () => {
    let clock = 100_000;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-bot-rec-test-'));
    const rec = new BotRecordingService({ now: () => clock, baseTempDir: tmpDir });
    try {
      const started = await rec.start({ sessionId, title: 'Settings modal check' });
      expect(started.mode).toBe('external_video');
      expect(() =>
        rec.annotate({
          sessionId,
          recordingId: started.recordingId,
          kind: 'assertion',
          assertion: 'Too early',
          testResult: 'passed',
        })
      ).toThrow(/test_start/);

      clock = 101_500;
      rec.annotate({
        sessionId,
        recordingId: started.recordingId,
        kind: 'setup',
        description: 'Open settings page',
      });
      clock = 103_000;
      rec.annotate({
        sessionId,
        recordingId: started.recordingId,
        kind: 'test_start',
        test: 'Toggle dark mode',
      });
      clock = 104_200;
      rec.annotate({
        sessionId,
        recordingId: started.recordingId,
        kind: 'assertion',
        assertion: 'Theme updates immediately',
        testResult: 'passed',
      });
      clock = 105_000;
      const stopped = await rec.stop({
        sessionId,
        recordingId: started.recordingId,
        summary: 'Verified dark mode toggle',
      });
      expect(stopped.durationMs).toBe(5_000);
      expect(stopped.manifest.counts).toEqual({ passed: 1, failed: 0, untested: 0 });
      expect(stopped.manifest.chapters).toHaveLength(3);
      expect(fs.existsSync(stopped.manifestPath)).toBe(true);
    } finally {
      await rec.disposeAll();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
