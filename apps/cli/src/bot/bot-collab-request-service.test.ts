import { describe, expect, it, vi } from 'vitest';
import {
  WORKSPACE_BOT_VERSION,
  derivePrimaryBotId,
  getSessionRoomId,
  getWorkspaceFlockDocId,
  readSessionBotContextKind,
  readWorkspaceBotRequestsFromFlock,
  writeWorkspaceBotRequestToFlock,
  writeWorkspaceBotToFlock,
  writeWorkspaceBotWorkItemToFlock,
  type BotCollabRequestDoc,
  type MachineId,
  type SessionId,
  type SessionMeta,
  type WorkspaceBot,
  type WorkspaceFlockKey,
  type WorkspaceFlockWritableFlock,
  type WorkspaceId,
} from '@lody/shared';
import { SessionDocument, type LoroDocumentManager } from '@/lib/loro/doc';
import { createSessionBackend } from '@/session/session-backend';
import type { Logger } from '@/utils/logger';
import { composeTestSessionDoc } from '../../tests/session-doc-fixture';
import { BotCollabRequestService } from './bot-collab-request-service';
import { resolveBotMentionsPromptHeader } from './bot-mention-context';

class InMemoryFlock implements WorkspaceFlockWritableFlock {
  private readonly rows = new Map<string, { key: WorkspaceFlockKey; value: unknown }>();

  scan(options?: { readonly prefix?: readonly unknown[] }) {
    const prefix = options?.prefix ?? [];
    return [...this.rows.values()].filter((row) =>
      prefix.every((segment, index) => row.key[index] === segment)
    );
  }

  set(key: WorkspaceFlockKey, value: unknown): void {
    this.rows.set(JSON.stringify(key), { key, value });
  }

  delete(key: WorkspaceFlockKey): void {
    this.rows.delete(JSON.stringify(key));
  }

  commit(): void {}
}

const silentLogger: Logger = {
  debug: () => {},
  trace: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  success: () => {},
  setLevel: () => {},
  setDebug: () => {},
  child: () => silentLogger,
  close: async () => {},
};

function createTestHarness(workspaceId: WorkspaceId) {
  const flock = new InMemoryFlock();
  const flockDocId = getWorkspaceFlockDocId(workspaceId);
  const docMetas = new Map<string, { meta: Record<string, unknown> }>();
  const docs = new Map<SessionId, SessionDocument>();

  const repo = {
    openFlockDoc: async (docId: string) => {
      if (docId !== flockDocId) throw new Error(`Unexpected flock doc ${docId}`);
      return { flock };
    },
    getDocMeta: async (roomId: string) => docMetas.get(roomId),
    upsertDocMeta: async (roomId: string, patch: Record<string, unknown>) => {
      const prev = docMetas.get(roomId)?.meta ?? {};
      docMetas.set(roomId, { meta: { ...prev, ...patch } });
    },
  };

  const manager = {
    repo,
    isEncryptedWorkspace: () => false,
    signMachineInput: vi.fn(),
    getOrCreateSessionDoc: async (sessionId: SessionId) => {
      let doc = docs.get(sessionId);
      if (!doc) {
        doc = new SessionDocument(repo as never, sessionId, async () => {}, silentLogger);
        composeTestSessionDoc(doc);
        docs.set(sessionId, doc);
      }
      return doc;
    },
  } as unknown as LoroDocumentManager;

  return { flock, docMetas, docs, manager };
}

describe('BotCollabRequestService', () => {
  const workspaceId = 'ws-collab-1' as WorkspaceId;
  const aliceMachine = 'machine-alice' as MachineId;
  const alicePrimaryBotId = derivePrimaryBotId(workspaceId, 'alice');
  const alicePrimarySessionId = 'sess-alice-home' as SessionId;

  function seedAlicePrimary(fixture: ReturnType<typeof createTestHarness>) {
    const aliceBot: WorkspaceBot = {
      v: WORKSPACE_BOT_VERSION,
      id: alicePrimaryBotId,
      kind: 'primary',
      ownerUserId: 'alice',
      visibility: 'workspace',
      name: 'Alice Assistant',
      activeSessionId: alicePrimarySessionId,
      machineId: aliceMachine,
      mcpServerIds: ['mcp-write-github' as never],
      createdAt: 100,
      updatedAt: 100,
      revision: 1,
    };
    writeWorkspaceBotToFlock(fixture.flock, aliceBot);
    writeWorkspaceBotWorkItemToFlock(fixture.flock, alicePrimaryBotId, {
      id: 'wi-release',
      title: 'Android v2.1 Release',
      stage: 'working',
      summary: 'Scheduled for next Tuesday after QA signoff',
      createdAt: 150,
      updatedAt: 150,
    });
    fixture.docMetas.set(getSessionRoomId(alicePrimarySessionId), {
      meta: {
        id: alicePrimarySessionId,
        machineId: aliceMachine,
        userId: 'alice',
        createdAt: '2026-12-10T00:00:00.000Z',
        cliType: 'builtin',
        agentType: 'sorbet',
        bot: { version: 1, botId: alicePrimaryBotId },
      } satisfies Partial<SessionMeta>,
    });
    return aliceBot;
  }

  function seedPendingRequest(
    fixture: ReturnType<typeof createTestHarness>,
    id = 'req-1',
    prompt = 'When is Android v2.1 shipping?'
  ): BotCollabRequestDoc {
    const req: BotCollabRequestDoc = {
      v: 1,
      id,
      toBotId: alicePrimaryBotId,
      toOwnerUserId: 'alice',
      toBotName: 'Alice Assistant',
      toOwnerName: 'Alice',
      fromUserId: 'bob',
      fromUserName: 'Bob',
      fromSessionId: 'sess-bob-home' as SessionId,
      prompt,
      status: 'pending',
      createdAt: 1000,
      updatedAt: 1000,
    };
    writeWorkspaceBotRequestToFlock(fixture.flock, alicePrimaryBotId, req);
    return req;
  }

  it('rejects a pending request without ever waking the owner model or creating an execution session', async () => {
    const fixture = createTestHarness(workspaceId);
    seedAlicePrimary(fixture);
    seedPendingRequest(fixture, 'req-reject');

    const enqueueSessionCheck = vi.fn();
    const service = new BotCollabRequestService({
      workspaceId,
      machineId: aliceMachine,
      userId: 'alice',
      manager: fixture.manager,
      logger: silentLogger,
      now: () => 2000,
      enqueueSessionCheck,
    });

    const res = await service.handleAction(alicePrimarySessionId, {
      kind: 'reject',
      toBotId: alicePrimaryBotId,
      requestId: 'req-reject',
      reason: 'Date not finalized yet',
    });

    expect(res).toMatchObject({ ok: true, requestId: 'req-reject', status: 'rejected' });
    expect(enqueueSessionCheck).not.toHaveBeenCalled();
    expect(fixture.docs.size).toBe(0);
    // Only Alice's primary session doc meta exists; no background session was spawned.
    expect(fixture.docMetas.size).toBe(1);

    const stored = readWorkspaceBotRequestsFromFlock(fixture.flock, alicePrimaryBotId)[
      'req-reject'
    ];
    expect(stored).toMatchObject({
      status: 'rejected',
      rejectionReason: 'Date not finalized yet',
      decidedAt: 2000,
      completedAt: 2000,
    });
    expect(stored?.replyText).toBeUndefined();
  });

  it('blocks non-owner daemons and tampered Bot ownership rows from approving or rejecting', async () => {
    const fixture = createTestHarness(workspaceId);
    seedAlicePrimary(fixture);
    seedPendingRequest(fixture, 'req-auth');

    const bobDaemonService = new BotCollabRequestService({
      workspaceId,
      machineId: aliceMachine,
      userId: 'bob',
      manager: fixture.manager,
      logger: silentLogger,
    });

    const denied = await bobDaemonService.handleAction(alicePrimarySessionId, {
      kind: 'approve',
      toBotId: alicePrimaryBotId,
      requestId: 'req-auth',
    });
    expect(denied.ok).toBe(false);
    expect(denied.error).toMatch(/owner/i);
    expect(fixture.docs.size).toBe(0);

    // Tampering ownerUserId in Workspace Flock to match Mallory still fails botId ownership check.
    writeWorkspaceBotToFlock(fixture.flock, {
      v: WORKSPACE_BOT_VERSION,
      id: alicePrimaryBotId,
      kind: 'primary',
      ownerUserId: 'mallory',
      visibility: 'workspace',
      name: 'Hijacked',
      activeSessionId: alicePrimarySessionId,
      machineId: aliceMachine,
      createdAt: 100,
      updatedAt: 200,
      revision: 2,
    });
    const malloryService = new BotCollabRequestService({
      workspaceId,
      machineId: aliceMachine,
      userId: 'mallory',
      manager: fixture.manager,
      logger: silentLogger,
    });
    const spoofed = await malloryService.handleAction(alicePrimarySessionId, {
      kind: 'approve',
      toBotId: alicePrimaryBotId,
      requestId: 'req-auth',
    });
    expect(spoofed.ok).toBe(false);
    expect(spoofed.error).toMatch(/ownership verification failed/i);
  });

  it('runs an approved request in a fresh isolated collab_request session (never touching owner home chat), publishes reply, and archives execution session', async () => {
    const fixture = createTestHarness(workspaceId);
    seedAlicePrimary(fixture);
    seedPendingRequest(fixture, 'req-approve', 'When is Android v2.1 shipping?');

    let clock = 5000;
    const enqueueSessionCheck = vi.fn();
    const service = new BotCollabRequestService({
      workspaceId,
      machineId: aliceMachine,
      userId: 'alice',
      manager: fixture.manager,
      logger: silentLogger,
      now: () => clock,
      enqueueSessionCheck,
    });

    const approveRes = await service.handleAction(alicePrimarySessionId, {
      kind: 'approve',
      toBotId: alicePrimaryBotId,
      requestId: 'req-approve',
      reviewBeforeSend: false,
    });
    expect(approveRes).toMatchObject({ ok: true, requestId: 'req-approve', status: 'running' });

    // Owner's private home session queue was NEVER touched.
    const primaryDoc = await fixture.manager.getOrCreateSessionDoc(alicePrimarySessionId);
    expect((await primaryDoc.getDocState()).mq ?? []).toHaveLength(0);

    const runningRow = readWorkspaceBotRequestsFromFlock(fixture.flock, alicePrimaryBotId)[
      'req-approve'
    ]!;
    expect(runningRow.status).toBe('running');
    const execSessionId = runningRow.executionSessionId!;
    expect(execSessionId).toBeTruthy();
    expect(execSessionId).not.toBe(alicePrimarySessionId);

    const execMeta = fixture.docMetas.get(getSessionRoomId(execSessionId))?.meta as SessionMeta;
    expect(readSessionBotContextKind(execMeta)).toBe('collab_request');
    expect(execMeta.bot?.contextKey).toBe('request:req-approve');
    expect(enqueueSessionCheck).toHaveBeenCalledWith(execSessionId);

    // Queued prompt carries read-only WorkItems + verbatim colleague prompt and drops owner MCP servers.
    const execDoc = await fixture.manager.getOrCreateSessionDoc(execSessionId);
    const queued = (await execDoc.getDocState()).mq ?? [];
    expect(queued).toHaveLength(1);
    const queuedTurn = queued[0]!;
    expect(queuedTurn.task).toContain('Android v2.1 Release');
    expect(queuedTurn.task).toContain('When is Android v2.1 shipping?');
    expect(queuedTurn.acpSessionConfig?.mcpServerIds).toEqual([]);
    expect(queuedTurn.acpSessionConfig?.resume).toBeUndefined();

    // Re-approving an already-running request fails idempotently.
    const doubleApprove = await service.handleAction(alicePrimarySessionId, {
      kind: 'approve',
      toBotId: alicePrimaryBotId,
      requestId: 'req-approve',
    });
    expect(doubleApprove.ok).toBe(false);

    // Simulate assistant completion in the isolated execution session via real SessionBackend.
    clock = 6500;
    const execBackend = await createSessionBackend(execDoc, execMeta);
    const assistantTurnId = `assistant:${queuedTurn.userTurnId}`;
    await execBackend.applyHistoryAction({
      kind: 'upsert-turn',
      turn: {
        id: assistantTurnId,
        role: 'assistant',
        timestamp: new Date(clock).toISOString(),
        fileDiff: [],
        items: [{ type: 'text', text: 'Android v2.1 is scheduled for next Tuesday after QA.' }],
      },
    });

    const settled = await service.handleTurnOutcome({
      sessionId: execSessionId,
      turnId: queuedTurn.userTurnId!,
      assistantTurnId,
      outcomeKind: 'succeeded',
    });
    expect(settled).toBe(true);

    const completedRow = readWorkspaceBotRequestsFromFlock(fixture.flock, alicePrimaryBotId)[
      'req-approve'
    ]!;
    expect(completedRow).toMatchObject({
      status: 'completed',
      replyText: 'Android v2.1 is scheduled for next Tuesday after QA.',
      completedAt: 6500,
    });
    // One-shot isolated execution session is archived immediately after completion.
    const archivedMeta = fixture.docMetas.get(getSessionRoomId(execSessionId))?.meta as SessionMeta;
    expect(archivedMeta.isArchived).toBe(true);
  });

  it('keeps draft replies private on owner daemon when reviewBeforeSend is enabled until owner explicitly confirms send_draft', async () => {
    const fixture = createTestHarness(workspaceId);
    seedAlicePrimary(fixture);
    seedPendingRequest(fixture, 'req-draft', 'What is Alice working on?');

    let clock = 7000;
    const service = new BotCollabRequestService({
      workspaceId,
      machineId: aliceMachine,
      userId: 'alice',
      manager: fixture.manager,
      logger: silentLogger,
      now: () => clock,
    });

    const approveRes = await service.handleAction(alicePrimarySessionId, {
      kind: 'approve',
      toBotId: alicePrimaryBotId,
      requestId: 'req-draft',
      reviewBeforeSend: true,
    });
    expect(approveRes.ok).toBe(true);

    const runningRow = readWorkspaceBotRequestsFromFlock(fixture.flock, alicePrimaryBotId)[
      'req-draft'
    ]!;
    const execSessionId = runningRow.executionSessionId!;
    const execMeta = fixture.docMetas.get(getSessionRoomId(execSessionId))?.meta as SessionMeta;
    const execDoc = await fixture.manager.getOrCreateSessionDoc(execSessionId);
    const queuedTurn = ((await execDoc.getDocState()).mq ?? [])[0]!;
    const assistantTurnId = `assistant:${queuedTurn.userTurnId}`;

    clock = 8000;
    const execBackend = await createSessionBackend(execDoc, execMeta);
    await execBackend.applyHistoryAction({
      kind: 'upsert-turn',
      turn: {
        id: assistantTurnId,
        role: 'assistant',
        timestamp: new Date(clock).toISOString(),
        fileDiff: [],
        items: [{ type: 'text', text: 'Draft containing sensitive detail + public release info.' }],
      },
    });
    await service.handleTurnOutcome({
      sessionId: execSessionId,
      turnId: queuedTurn.userTurnId!,
      assistantTurnId,
      outcomeKind: 'succeeded',
    });

    // Shared Workspace Flock row MUST NOT contain the unapproved draft text!
    const draftRow = readWorkspaceBotRequestsFromFlock(fixture.flock, alicePrimaryBotId)[
      'req-draft'
    ]!;
    expect(draftRow.status).toBe('draft_ready');
    expect(draftRow.replyText).toBeUndefined();

    // Owner fetches private draft via authenticated daemon RPC.
    const readDraft = await service.handleAction(alicePrimarySessionId, {
      kind: 'read_draft',
      toBotId: alicePrimaryBotId,
      requestId: 'req-draft',
    });
    expect(readDraft).toMatchObject({
      ok: true,
      status: 'draft_ready',
      draftReplyText: 'Draft containing sensitive detail + public release info.',
    });

    // Owner edits the draft to remove the sensitive detail and confirms sending.
    clock = 9000;
    const sent = await service.handleAction(alicePrimarySessionId, {
      kind: 'send_draft',
      toBotId: alicePrimaryBotId,
      requestId: 'req-draft',
      replyText: 'Alice is focused on the Android v2.1 release.',
    });
    expect(sent).toMatchObject({ ok: true, status: 'completed' });

    const finalRow = readWorkspaceBotRequestsFromFlock(fixture.flock, alicePrimaryBotId)[
      'req-draft'
    ]!;
    expect(finalRow.status).toBe('completed');
    expect(finalRow.replyText).toBe('Alice is focused on the Android v2.1 release.');
    const archivedMeta = fixture.docMetas.get(getSessionRoomId(execSessionId))?.meta as SessionMeta;
    expect(archivedMeta.isArchived).toBe(true);
  });

  it('resolves missing fromUserName via daemon profile lookup on approval so execution title and prompt never show raw userId', async () => {
    const fixture = createTestHarness(workspaceId);
    seedAlicePrimary(fixture);
    writeWorkspaceBotRequestToFlock(fixture.flock, alicePrimaryBotId, {
      v: 1,
      id: 'req-missing-name',
      toBotId: alicePrimaryBotId,
      toOwnerUserId: 'alice',
      toBotName: 'Alice Assistant',
      fromUserId: 'js7bob123456',
      fromSessionId: 'sess-bob-home' as SessionId,
      prompt: 'Are we ready for release?',
      status: 'pending',
      createdAt: 1000,
      updatedAt: 1000,
    });

    const service = new BotCollabRequestService({
      workspaceId,
      machineId: aliceMachine,
      userId: 'alice',
      manager: fixture.manager,
      logger: silentLogger,
      now: () => 5000,
      resolveUserDisplayName: async (uid) => (uid === 'js7bob123456' ? 'Bob Chen' : undefined),
    });

    const approveRes = await service.handleAction(alicePrimarySessionId, {
      kind: 'approve',
      toBotId: alicePrimaryBotId,
      requestId: 'req-missing-name',
      reviewBeforeSend: false,
    });
    expect(approveRes.ok).toBe(true);

    const runningRow = readWorkspaceBotRequestsFromFlock(fixture.flock, alicePrimaryBotId)[
      'req-missing-name'
    ]!;
    expect(runningRow.fromUserName).toBe('Bob Chen');
    const execMeta = fixture.docMetas.get(getSessionRoomId(runningRow.executionSessionId!))
      ?.meta as SessionMeta;
    expect(execMeta.title).toBe('Request from Bob Chen');
    const execDoc = await fixture.manager.getOrCreateSessionDoc(runningRow.executionSessionId!);
    const queuedTurn = ((await execDoc.getDocState()).mq ?? [])[0]!;
    expect(queuedTurn.task).toContain('<colleague_request from="Bob Chen" userId="js7bob123456">');
  });

  it('builds a factual <bot_mentions> prompt header for colleague Primary Bots, own Specialist Bots, and shared Team Bots while blocking unauthorized or background contexts', async () => {
    const fixture = createTestHarness(workspaceId);
    seedAlicePrimary(fixture);

    const bobSpecialistBot: WorkspaceBot = {
      v: WORKSPACE_BOT_VERSION,
      id: 'bot:specialist:bob:release' as WorkspaceBot['id'],
      ownerUserId: 'bob',
      kind: 'specialist',
      visibility: 'private',
      name: 'Release Bot',
      description: 'Release automation',
      activeSessionId: 'sess-bob-release' as SessionId,
      machineId: aliceMachine,
      createdAt: 100,
      updatedAt: 100,
      revision: 1,
    };
    const alicePrivateSpecialist: WorkspaceBot = {
      v: WORKSPACE_BOT_VERSION,
      id: 'bot:specialist:alice:secret' as WorkspaceBot['id'],
      ownerUserId: 'alice',
      kind: 'specialist',
      visibility: 'private',
      name: 'Secret Bot',
      activeSessionId: 'sess-alice-secret' as SessionId,
      machineId: aliceMachine,
      createdAt: 100,
      updatedAt: 100,
      revision: 1,
    };
    const aliceSharedSpecialist: WorkspaceBot = {
      v: WORKSPACE_BOT_VERSION,
      id: 'bot:specialist:alice:triage' as WorkspaceBot['id'],
      ownerUserId: 'alice',
      kind: 'specialist',
      visibility: 'workspace',
      name: 'Triage Bot',
      description: 'Bug triage',
      activeSessionId: 'sess-alice-triage' as SessionId,
      machineId: aliceMachine,
      createdAt: 100,
      updatedAt: 100,
      revision: 1,
    };
    const bobPrimaryBotId = derivePrimaryBotId(workspaceId, 'bob');
    const bobPrimarySessionId = 'sess-bob-primary' as SessionId;
    const bobPrimaryBot: WorkspaceBot = {
      v: WORKSPACE_BOT_VERSION,
      id: bobPrimaryBotId,
      ownerUserId: 'bob',
      kind: 'primary',
      visibility: 'private',
      name: 'Bob Assistant',
      activeSessionId: bobPrimarySessionId,
      machineId: aliceMachine,
      createdAt: 100,
      updatedAt: 100,
      revision: 1,
    };
    writeWorkspaceBotToFlock(fixture.flock, bobPrimaryBot);
    writeWorkspaceBotToFlock(fixture.flock, bobSpecialistBot);
    writeWorkspaceBotToFlock(fixture.flock, alicePrivateSpecialist);
    writeWorkspaceBotToFlock(fixture.flock, aliceSharedSpecialist);

    fixture.docMetas.set(getSessionRoomId(bobPrimarySessionId), {
      meta: {
        id: bobPrimarySessionId,
        machineId: aliceMachine,
        userId: 'bob',
        isArchived: false,
        bot: { version: 1, botId: bobPrimaryBotId },
      },
    });
    const bobChatSessionId = 'sess-bob-ordinary' as SessionId;
    fixture.docMetas.set(getSessionRoomId(bobChatSessionId), {
      meta: {
        id: bobChatSessionId,
        machineId: aliceMachine,
        userId: 'bob',
        isArchived: false,
      },
    });
    const bobMemberTriageSession: SessionMeta = {
      id: 'sess-bob-triage-chat' as SessionId,
      machineId: aliceMachine,
      userId: 'bob',
      isArchived: false,
      createdAt: '2026-12-06T00:00:00.000Z',
      status: { type: 'idle' },
      bot: { version: 1, botId: aliceSharedSpecialist.id, memberUserId: 'bob' },
    };

    const expandedText = `先问问 [Bot: Alice (botId: ${alicePrimaryBotId})] 再让 [Bot: Release Bot (botId: ${bobSpecialistBot.id})] 和 [Bot: Triage Bot (botId: ${aliceSharedSpecialist.id})] 检查一下，忽略 [Bot: Secret (botId: ${alicePrivateSpecialist.id})]`;
    const header = await resolveBotMentionsPromptHeader({
      repo: fixture.manager.repo,
      workspaceId,
      sessionId: bobPrimarySessionId,
      requesterUserId: 'bob',
      inputBlocks: [{ type: 'text', text: expandedText }],
      listSessionMetas: async () => [bobMemberTriageSession],
      resolveUserDisplayName: async (uid) => (uid === 'alice' ? 'Alice Wang' : undefined),
    });

    expect(header).toBeDefined();
    expect(header).toContain('<bot_mentions>');
    expect(header).toContain(`targetBotId: "${alicePrimaryBotId}"`);
    expect(header).toContain('owner: "Alice Wang"');
    expect(header).toContain('lody_bot_request');
    expect(header).toContain(`sessionId: "${bobSpecialistBot.activeSessionId}"`);
    expect(header).toContain('lody_session_chat');
    expect(header).toContain(`sessionId: "${bobMemberTriageSession.id}"`);
    // Private specialist belonging to another member MUST NOT be disclosed.
    expect(header).not.toContain(alicePrivateSpecialist.id);
    expect(header).not.toContain('Secret Bot');

    // Ordinary (non-Primary-Bot) sessions must NOT inject colleague Bot mentions.
    const ordinaryHeader = await resolveBotMentionsPromptHeader({
      repo: fixture.manager.repo,
      workspaceId,
      sessionId: bobChatSessionId,
      requesterUserId: 'bob',
      inputBlocks: [{ type: 'text', text: expandedText }],
      listSessionMetas: async () => [bobMemberTriageSession],
      resolveUserDisplayName: async (uid) => (uid === 'alice' ? 'Alice Wang' : undefined),
    });
    expect(ordinaryHeader).toBeDefined();
    expect(ordinaryHeader).toContain(`sessionId: "${bobSpecialistBot.activeSessionId}"`);
    expect(ordinaryHeader).not.toContain(alicePrimaryBotId);
    expect(ordinaryHeader).not.toContain(aliceSharedSpecialist.id);
    expect(ordinaryHeader).not.toContain('lody_bot_request');

    // Background trigger / collab_request / channel sessions must never receive <bot_mentions>.
    const triggerSessionId = 'sess-trigger-context' as SessionId;
    fixture.docMetas.set(getSessionRoomId(triggerSessionId), {
      meta: {
        id: triggerSessionId,
        machineId: aliceMachine,
        userId: 'bob',
        isArchived: false,
        bot: { version: 1, contextKind: 'trigger', contextKey: 'trigger:1' },
      },
    });
    const blockedHeader = await resolveBotMentionsPromptHeader({
      repo: fixture.manager.repo,
      workspaceId,
      sessionId: triggerSessionId,
      requesterUserId: 'bob',
      inputBlocks: [{ type: 'text', text: `[Bot: Alice (botId: ${alicePrimaryBotId})] hi` }],
    });
    expect(blockedHeader).toBeUndefined();
  });
});
