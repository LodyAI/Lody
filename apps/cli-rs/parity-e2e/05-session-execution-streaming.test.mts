import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { InteractionResultSchema } from '../../../packages/shared/src/pending-interaction.ts';
import {
  Flock,
  LoroDoc,
  LoroMap,
  appendSessionUserTurn,
  createGitFixtureRepo,
  registerMockAcpV2,
  localSessionControl,
  startDaemon,
  waitUntil,
  type DataPlaneTestClient,
  type DaemonHandle,
} from './harness.mts';

async function registerMockAgentAndProject(daemon: DaemonHandle, dp: DataPlaneTestClient) {
  const mid = daemon.machineId;
  const wsId = daemon.workspaceId;
  const repoDir = createGitFixtureRepo(daemon.tmpRoot);

  const addRes = await daemon.projectControl({
    type: 'local-project/add',
    machineId: mid,
    rootPath: repoDir,
    workspace: wsId,
  });
  assert.equal(addRes.status, 200);
  const localProjectId = addRes.json.result.localProjectId as string;

  await registerMockAcpV2(daemon, dp, undefined, { mode: 'rpc' });
  return { localProjectId, repoDir };
}

function writeUserTurnPlain(
  doc: LoroDoc,
  sid: string,
  turnId: string,
  prompt: string,
  opts: {
    userId?: string;
    modelId?: string;
    modeId?: string;
    configOptionValues?: Record<string, unknown>;
  } = {}
) {
  appendSessionUserTurn(doc, sid, turnId, prompt, {
    userId: opts.userId,
    modelId: opts.modelId ?? 'v2-pro',
    modeId: opts.modeId ?? 'agent',
    configOptionValues: opts.configOptionValues ?? {
      reasoning_effort: 'high',
      'fast-mode': 'fast',
    },
  });
}

function mergeSessionDocFromMessages(messages: any[], roomId: string): LoroDoc {
  const doc = new LoroDoc();
  for (const m of messages) {
    if (m.type === 'update' && m.room?.scope === 'doc' && m.room?.docId === roomId) {
      if (m.payload?.kind === 'doc-update' && typeof m.payload.dataBase64 === 'string') {
        doc.import(Buffer.from(m.payload.dataBase64, 'base64'));
      }
    }
  }
  return doc;
}

function extractTextFromItems(items: any[]): string {
  if (!Array.isArray(items)) return '';
  return items
    .filter((i) => i && i.type === 'text' && typeof i.text === 'string')
    .map((i) => i.text)
    .join('');
}

test('05.1 Meta-activated session dispatch, V2 streaming, set_config_option, warm Turn 2 reuse & session/live-status', async () => {
  const daemon = await startDaemon();
  const dp = await daemon.connectDataPlane();
  try {
    const mid = daemon.machineId;
    const wsId = daemon.workspaceId;
    const { localProjectId, repoDir } = await registerMockAgentAndProject(daemon, dp);

    const sid = crypto.randomUUID();
    const roomId = `session-${sid}`;
    const sessionRoom = { scope: 'doc' as const, docId: roomId };
    await dp.join(wsId, 'peer-sess', { scope: 'meta' });
    await dp.join(wsId, 'peer-sess', sessionRoom);

    const doc = new LoroDoc();
    const turn1Id = 'turn-parity-1';
    writeUserTurnPlain(doc, sid, turn1Id, 'Hello Parity Turn 1', {
      userId: daemon.userId,
      modelId: 'v2-pro',
      modeId: 'agent',
      configOptionValues: { reasoning_effort: 'high', 'fast-mode': 'fast' },
    });
    dp.sendUpdate(wsId, 'peer-sess', sessionRoom, {
      kind: 'doc-update',
      dataBase64: Buffer.from(doc.export({ mode: 'snapshot' })).toString('base64'),
    });

    const meta = new Flock('peer-sess');
    meta.set(['e', roomId], true);
    meta.set(['m', roomId, 'id'], sid);
    meta.set(['m', roomId, 'machineId'], mid);
    meta.set(['m', roomId, 'userId'], daemon.userId);
    meta.set(['m', roomId, 'cliType'], 'custom');
    meta.set(['m', roomId, 'agentType'], 'mock-parity-v2');
    meta.set(['m', roomId, 'agentConfigId'], 'cfg-parity-v2');
    meta.set(['m', roomId, 'isArchived'], false);
    meta.set(['m', roomId, 'createdAt'], new Date().toISOString());
    meta.set(['m', roomId, 'status'], { type: 'initializing' });
    meta.set(['m', roomId, 'historyBackend'], 'loro');
    meta.set(['m', roomId, 'latestUserMsgId'], turn1Id);
    meta.set(['m', roomId, 'project'], {
      type: 'local',
      id: localProjectId,
      name: 'parity-sess-repo',
      path: repoDir,
    });
    dp.sendUpdate(wsId, 'peer-sess', { scope: 'meta' }, { kind: 'flock-json', bundle: meta.exportJson() });

    const turn1Assistant = await waitUntil(
      () => {
        const merged = mergeSessionDocFromMessages(dp.messages, roomId);
        const json = merged.toJSON() as any;
        const hist: any[] = Array.isArray(json.history) ? json.history : [];
        const asst = hist.find((h) => h.role === 'assistant' && h.userTurnId === turn1Id && h.finished === true);
        return asst ?? null;
      },
      'Turn 1 assistant reply finished in Loro session doc',
      25_000
    );

    const t1Items = Array.isArray(turn1Assistant.items) ? turn1Assistant.items : [];
    const t1Text = extractTextFromItems(t1Items);
    assert.ok(t1Items.some((i: any) => i.type === 'thought' && String(i.text).includes('Hello Parity Turn 1')));
    assert.ok(t1Items.some((i: any) => i.type === 'tool_call' && i.toolCallId === 'tc-1'));
    assert.ok(
      t1Text.includes('reply(turn=1,resumed=false,model=v2-pro,effort=high,fast=fast,images=0): Hello Parity Turn 1'),
      `unexpected Turn 1 reply: ${t1Text}`
    );

    const liveStatus = await daemon.machineRpc({
      method: 'session/live-status',
      machineId: mid,
      workspaceId: wsId,
      params: { sessionId: sid, includeActivity: true },
    });
    assert.equal(liveStatus.status, 200, JSON.stringify(liveStatus.json));
    assert.equal(liveStatus.json?.ok, true, JSON.stringify(liveStatus.json));
    assert.equal(liveStatus.json?.result?.type, 'session/live-status_response');
    assert.equal(liveStatus.json?.result?.success, true);

    const mergedBeforeT2 = mergeSessionDocFromMessages(dp.messages, roomId);
    const prevVv = mergedBeforeT2.oplogVersion();
    const turn2Id = 'turn-parity-2';
    writeUserTurnPlain(mergedBeforeT2, sid, turn2Id, 'Follow-up Turn 2', {
      userId: daemon.userId,
      modelId: 'v2-pro',
      modeId: 'agent',
      configOptionValues: { reasoning_effort: 'low', 'fast-mode': 'off' },
    });
    dp.sendUpdate(wsId, 'peer-sess', sessionRoom, {
      kind: 'doc-update',
      dataBase64: Buffer.from(mergedBeforeT2.export({ mode: 'update', from: prevVv })).toString('base64'),
    });
    meta.set(['m', roomId, 'latestUserMsgId'], turn2Id);
    dp.sendUpdate(wsId, 'peer-sess', { scope: 'meta' }, { kind: 'flock-json', bundle: meta.exportJson() });

    const turn2Assistant = await waitUntil(
      () => {
        const merged = mergeSessionDocFromMessages(dp.messages, roomId);
        const json = merged.toJSON() as any;
        const hist: any[] = Array.isArray(json.history) ? json.history : [];
        return hist.find((h) => h.role === 'assistant' && h.userTurnId === turn2Id && h.finished === true) ?? null;
      },
      'Turn 2 assistant reply finished via warm ACP session reuse',
      25_000
    );
    const t2Text = extractTextFromItems(turn2Assistant.items);
    assert.ok(
      t2Text.includes('reply(turn=2,resumed=false,model=v2-pro,effort=low,fast=off,images=0): Follow-up Turn 2'),
      `expected warm reuse turn=2 with updated configOptions, got: ${t2Text}`
    );
  } finally {
    dp.close();
    await daemon.stop();
  }
});

test('05.2 Interactive session/request_permission approval round-trip via Loro session doc', async () => {
  await exercisePermission('history');
});

for (const kind of ['approval', 'question', 'plan', 'parallel', 'stop'] as const) {
  test(`05.2 Owner can serve ${kind} before history hydration and fence duplicate or stale answers`, async () => {
    await exercisePermission(kind);
  });
}

async function exercisePermission(
  kind: 'history' | 'approval' | 'question' | 'plan' | 'parallel' | 'stop'
) {
  const daemon = await startDaemon();
  const dp = await daemon.connectDataPlane();
  try {
    const mid = daemon.machineId;
    const wsId = daemon.workspaceId;
    const { localProjectId, repoDir } = await registerMockAgentAndProject(daemon, dp);

    const sid = crypto.randomUUID();
    const roomId = `session-${sid}`;
    const sessionRoom = { scope: 'doc' as const, docId: roomId };
    await dp.join(wsId, 'peer-perm', { scope: 'meta' });
    await dp.join(wsId, 'peer-perm', sessionRoom);

    const doc = new LoroDoc();
    const turnId = 'turn-perm-1';
    writeUserTurnPlain(doc, sid, turnId, `NEED_PERMISSION ${kind}`, { userId: daemon.userId });
    dp.sendUpdate(wsId, 'peer-perm', sessionRoom, {
      kind: 'doc-update',
      dataBase64: Buffer.from(doc.export({ mode: 'snapshot' })).toString('base64'),
    });

    const meta = new Flock('peer-perm');
    meta.set(['e', roomId], true);
    meta.set(['m', roomId, 'id'], sid);
    meta.set(['m', roomId, 'machineId'], mid);
    meta.set(['m', roomId, 'userId'], daemon.userId);
    meta.set(['m', roomId, 'cliType'], 'custom');
    meta.set(['m', roomId, 'agentType'], 'mock-parity-v2');
    meta.set(['m', roomId, 'agentConfigId'], 'cfg-parity-v2');
    meta.set(['m', roomId, 'isArchived'], false);
    meta.set(['m', roomId, 'createdAt'], new Date().toISOString());
    meta.set(['m', roomId, 'status'], { type: 'initializing' });
    meta.set(['m', roomId, 'historyBackend'], 'loro');
    meta.set(['m', roomId, 'latestUserMsgId'], turnId);
    meta.set(['m', roomId, 'project'], {
      type: 'local',
      id: localProjectId,
      name: 'parity-sess-repo',
      path: repoDir,
    });
    dp.sendUpdate(
      wsId,
      'peer-perm',
      { scope: 'meta' },
      { kind: 'flock-json', bundle: meta.exportJson() }
    );

    if (kind !== 'history') {
      // A newly opened renderer has no session document. Do not inspect or
      // write the replicated history until the agent has received its answer.
      const rpc = async (reply?: Record<string, unknown>) => {
        const res = await daemon.machineRpc({
          method: reply ? 'session/respond-interaction' : 'session/list-interactions',
          machineId: mid,
          workspaceId: wsId,
          params: { sessionId: sid, ...(reply ? { reply } : {}) },
        });
        assert.equal(res.status, 200, JSON.stringify(res.json));
        assert.equal(res.json?.ok, true, JSON.stringify(res.json));
        assert.equal(res.json.result.sessionId, sid);
        InteractionResultSchema.parse(res.json.result);
        return res.json.result;
      };
      const requests = await waitUntil(
        async () => {
          const { pending } = await rpc();
          return pending.length === (kind === 'parallel' ? 2 : 1) ? pending : null;
        },
        'owner exposes the active wait',
        25_000
      );
      const pending = requests.find((item: any) => item.toolCall.toolCallId === 'tc-perm-1');
      if (kind === 'parallel') {
        const other = requests.find((item: any) => item.toolCall.toolCallId === 'tc-perm-2');
        assert.notEqual(other.interactionId, pending.interactionId);
        const response = await rpc({
          interactionId: other.interactionId,
          turnId: other.turnId,
          requestId: other.toolCall.permissionRequest.requestId,
          responseId: crypto.randomUUID(),
          outcome: { outcome: 'selected', optionId: 'reject-once' },
        });
        assert.equal(response.disposition, 'accepted');
        assert.deepEqual((await rpc()).pending, [pending]);
      }
      const { interactionId, turnId: ownerTurnId, toolCall } = pending;
      assert.ok(interactionId && ownerTurnId);
      assert.equal(
        toolCall.title,
        kind === 'question'
          ? 'Choose a database'
          : kind === 'plan'
            ? 'Approve implementation plan'
            : 'Run shell command'
      );
      if (kind === 'plan') {
        assert.equal(toolCall.kind, 'switch_mode');
        assert.equal(toolCall.rawInput.plan, 'Use Postgres');
      }
      assert.equal(toolCall.permissionRequest.options[0].optionId, 'allow-once');
      if (kind === 'question')
        assert.equal(
          toolCall.permissionRequest._meta.claudeCode.askUserQuestion.questions[0].question,
          'Which database?'
        );
      const reply = {
        interactionId,
        turnId: ownerTurnId,
        requestId: toolCall.permissionRequest.requestId,
        responseId: crypto.randomUUID(),
        outcome: {
          outcome: 'selected',
          optionId: 'allow-once',
          ...(kind === 'question'
            ? { _meta: { claudeCode: { askUserQuestion: { answers: { Database: 'Postgres' } } } } }
            : {}),
        },
      };
      assert.equal((await rpc({ ...reply, turnId: 'wrong-turn' })).disposition, 'stale');
      assert.equal(
        (await rpc({ ...reply, interactionId: crypto.randomUUID() })).disposition,
        'stale'
      );
      assert.equal(
        (await rpc({ ...reply, outcome: { outcome: 'selected', optionId: 'not-offered' } }))
          .disposition,
        'rejected'
      );
      assert.deepEqual((await rpc()).pending, [pending]);
      if (kind === 'stop') {
        const stop = await daemon.machineRpc({
          method: 'session/cancel',
          machineId: mid,
          workspaceId: wsId,
          params: { sessionId: sid, cancelId: crypto.randomUUID(), turnId: ownerTurnId },
        });
        assert.equal(stop.json?.ok, true, JSON.stringify(stop.json));
        assert.equal(stop.json.result.success, true, JSON.stringify(stop.json));
        await waitUntil(
          async () => (await rpc()).pending.length === 0,
          'stop invalidates the pending request'
        );
        assert.equal((await rpc(reply)).disposition, 'stale');
        return;
      }
      const replies = [reply, { ...reply, responseId: crypto.randomUUID() }];
      const [responses, retries] = await Promise.all([
        Promise.all(replies.map((r) => rpc(r))),
        Promise.all(replies.map((r) => rpc(r))),
      ]);
      for (const [index, response] of responses.entries()) {
        assert.equal(
          response.disposition === 'accepted',
          retries[index].disposition === 'accepted',
          'an overlapping retry sees the same accepted decision'
        );
      }
      const winner = responses.findIndex((r) => r.disposition === 'accepted');
      assert.equal(
        responses.filter((r) => r.disposition === 'accepted').length,
        1,
        JSON.stringify(responses)
      );
      assert.equal((await rpc(replies[winner])).disposition, 'accepted');
      assert.equal((await rpc(replies[1 - winner])).disposition, 'stale');
      assert.deepEqual((await rpc()).pending, []);
    } else {
      const permDoc = await waitUntil(
        () => {
          const merged = mergeSessionDocFromMessages(dp.messages, roomId);
          const json = merged.toJSON() as any;
          const hist: any[] = Array.isArray(json.history) ? json.history : [];
          const asst = hist.find((h) => h.role === 'assistant' && h.userTurnId === turnId);
          const tc = asst?.items?.find(
            (i: any) =>
              i.type === 'tool_call' && i.permissionRequest && !i.permissionRequest.outcome
          );
          return tc
            ? { merged, asstIdx: hist.indexOf(asst), itemIdx: asst.items.indexOf(tc) }
            : null;
        },
        'pending permissionRequest emitted in Loro history',
        25_000
      );

      const prevVv = permDoc.merged.oplogVersion();
      const histList = permDoc.merged.getList('history');
      const asstMap = histList.get(permDoc.asstIdx) as any;
      const itemsList = asstMap.get('items');
      const tcMap = itemsList.get(permDoc.itemIdx);
      const existingPerm = tcMap.get('permissionRequest');
      const existingObj =
        typeof existingPerm?.toJSON === 'function' ? existingPerm.toJSON() : existingPerm;
      tcMap.set('permissionRequest', {
        ...existingObj,
        outcome: { outcome: 'selected', optionId: 'allow-once' },
      });
      permDoc.merged.commit();
      dp.sendUpdate(wsId, 'peer-perm', sessionRoom, {
        kind: 'doc-update',
        dataBase64: Buffer.from(permDoc.merged.export({ mode: 'update', from: prevVv })).toString(
          'base64'
        ),
      });
    }
    const finished = await waitUntil(
      () => {
        const merged = mergeSessionDocFromMessages(dp.messages, roomId);
        const json = merged.toJSON() as any;
        const hist: any[] = Array.isArray(json.history) ? json.history : [];
        return (
          hist.find(
            (h) => h.role === 'assistant' && h.userTurnId === turnId && h.finished === true
          ) ?? null
        );
      },
      'turn completes after permission approval',
      25_000
    );
    const reply = extractTextFromItems(finished.items);
    assert.ok(
      reply.includes('Permission outcome=selected'),
      `unexpected permission reply: ${reply}`
    );
    if (kind !== 'history') {
      const tool = finished.items.find(
        (i: any) => i.type === 'tool_call' && i.toolCallId === 'tc-perm-1'
      );
      assert.equal(tool.permissionRequest.outcome.optionId, 'allow-once');
      if (kind === 'question') {
        assert.equal(
          tool.permissionRequest.outcome._meta.claudeCode.askUserQuestion.answers.Database,
          'Postgres'
        );
        assert.ok(reply.includes('answer=Postgres'), 'the provider receives the form answer');
      }
    }
  } finally {
    dp.close();
    await daemon.stop();
  }
}

test('05.3 Mid-turn cancel, message queue (mq) promotion, and cmd/archiveSession', async () => {
  const daemon = await startDaemon();
  const dp = await daemon.connectDataPlane();
  try {
    const mid = daemon.machineId;
    const wsId = daemon.workspaceId;
    const { localProjectId, repoDir } = await registerMockAgentAndProject(daemon, dp);

    const sid = crypto.randomUUID();
    const roomId = `session-${sid}`;
    const sessionRoom = { scope: 'doc' as const, docId: roomId };
    await dp.join(wsId, 'peer-cancel', { scope: 'meta' });
    await dp.join(wsId, 'peer-cancel', sessionRoom);

    const doc = new LoroDoc();
    const turn1Id = 'turn-cancel-1';
    writeUserTurnPlain(doc, sid, turn1Id, 'HOLD_FOR_CANCEL wait forever', { userId: daemon.userId });
    dp.sendUpdate(wsId, 'peer-cancel', sessionRoom, {
      kind: 'doc-update',
      dataBase64: Buffer.from(doc.export({ mode: 'snapshot' })).toString('base64'),
    });

    const meta = new Flock('peer-cancel');
    meta.set(['e', roomId], true);
    meta.set(['m', roomId, 'id'], sid);
    meta.set(['m', roomId, 'machineId'], mid);
    meta.set(['m', roomId, 'userId'], daemon.userId);
    meta.set(['m', roomId, 'cliType'], 'custom');
    meta.set(['m', roomId, 'agentType'], 'mock-parity-v2');
    meta.set(['m', roomId, 'agentConfigId'], 'cfg-parity-v2');
    meta.set(['m', roomId, 'isArchived'], false);
    meta.set(['m', roomId, 'createdAt'], new Date().toISOString());
    meta.set(['m', roomId, 'status'], { type: 'initializing' });
    meta.set(['m', roomId, 'historyBackend'], 'loro');
    meta.set(['m', roomId, 'latestUserMsgId'], turn1Id);
    meta.set(['m', roomId, 'project'], {
      type: 'local',
      id: localProjectId,
      name: 'parity-sess-repo',
      path: repoDir,
    });
    dp.sendUpdate(wsId, 'peer-cancel', { scope: 'meta' }, { kind: 'flock-json', bundle: meta.exportJson() });

    const activeAssistantTurnId = await waitUntil(
      () => {
        const merged = mergeSessionDocFromMessages(dp.messages, roomId);
        const hist: any[] = (merged.toJSON() as any).history ?? [];
        const asst = hist.find((h) => h.role === 'assistant' && h.userTurnId === turn1Id);
        const holding = Boolean(asst?.items?.some((i: any) => i.type === 'thought' && String(i.text).includes('HOLDING_TURN')));
        return holding && typeof asst?.id === 'string' ? asst.id : null;
      },
      'mock ACP streams HOLDING_TURN before cancel',
      20_000
    );

    const cancelRes = await daemon.machineRpc({
      method: 'session/cancel',
      machineId: mid,
      workspaceId: wsId,
      params: {
        sessionId: sid,
        turnId: activeAssistantTurnId,
      },
    });
    assert.equal(cancelRes.status, 200, JSON.stringify(cancelRes.json));
    assert.equal(cancelRes.json?.ok, true, JSON.stringify(cancelRes.json));
    assert.equal(cancelRes.json?.result?.success, true, JSON.stringify(cancelRes.json));

    await waitUntil(
      async () => {
        const ls = await daemon.machineRpc({
          method: 'session/live-status',
          machineId: mid,
          workspaceId: wsId,
          params: { sessionId: sid },
        });
        return ls.json?.result?.state === 'idle' || ls.json?.result?.state === 'unknown';
      },
      'session returns to idle after cancel',
      20_000
    );

    const mergedAfterCancel = mergeSessionDocFromMessages(dp.messages, roomId);
    const prevVv = mergedAfterCancel.oplogVersion();
    const mq = mergedAfterCancel.getMovableList('mq');
    const queuedTurnId = 'turn-mq-1';
    const mqItem = mq.pushContainer(new LoroMap());
    mqItem.set('task', 'Queued MQ Prompt');
    mqItem.set('userId', daemon.userId);
    mqItem.set('userTurnId', queuedTurnId);
    mqItem.set('operationId', 'op-mq-1');
    mqItem.set('timestamp', new Date().toISOString());
    const mqCfg = mqItem.setContainer('acpSessionConfig', new LoroMap());
    mqCfg.set('prompt', 'Queued MQ Prompt');
    mqCfg.set('cliType', 'custom');
    mqCfg.set('agentType', 'mock-parity-v2');
    mqCfg.set('modelId', 'v2-pro');
    mqCfg.set('modeId', 'agent');
    mergedAfterCancel.commit();
    dp.sendUpdate(wsId, 'peer-cancel', sessionRoom, {
      kind: 'doc-update',
      dataBase64: Buffer.from(mergedAfterCancel.export({ mode: 'update', from: prevVv })).toString('base64'),
    });
    meta.set(['m', roomId, 'messageQueueUpdatedAt'], Date.now());
    dp.sendUpdate(wsId, 'peer-cancel', { scope: 'meta' }, { kind: 'flock-json', bundle: meta.exportJson() });

    const mqAssistant = await waitUntil(
      () => {
        const merged = mergeSessionDocFromMessages(dp.messages, roomId);
        const json = merged.toJSON() as any;
        const hist: any[] = Array.isArray(json.history) ? json.history : [];
        return hist.find((h) => h.role === 'assistant' && h.finished === true && extractTextFromItems(h.items).includes('Queued MQ Prompt')) ?? null;
      },
      'mq item promoted and executed',
      25_000
    );
    assert.ok(extractTextFromItems(mqAssistant.items).includes('Queued MQ Prompt'));

    meta.set(['m', roomId, 'isArchived'], true);
    dp.sendUpdate(wsId, 'peer-cancel', { scope: 'meta' }, { kind: 'flock-json', bundle: meta.exportJson() });

    const dpArch = await daemon.connectDataPlane();
    try {
      await waitUntil(async () => {
        const j = await dpArch.join(wsId, 'peer-arch-chk', { scope: 'meta' });
        const f = new Flock('peer-arch-chk');
        if (j.payload?.bundle) f.importJson(j.payload.bundle);
        return f.get(['m', roomId, 'isArchived']) === true;
      }, 'archived session flag persisted in meta flock');
    } finally {
      dpArch.close();
    }

    await waitUntil(async () => {
      const termRes = await daemon.machineRpc({
        method: 'session/live-status',
        machineId: mid,
        workspaceId: wsId,
        params: { sessionId: sid },
      });
      return termRes.status === 200 && (termRes.json?.result?.state === 'idle' || termRes.json?.result?.state === 'unknown');
    }, 'archived session runtime released to idle/unknown');
  } finally {
    dp.close();
    await daemon.stop();
  }
});

async function openRoostSession(daemon: DaemonHandle, dp: DataPlaneTestClient) {
  const { machineId, userId, workspaceId } = daemon;
  const sessionId = crypto.randomUUID();
  const roomId = `session-${sessionId}`;
  const target = { machineId, workspaceId, sessionId };
  const peer = 'peer-roost';
  const room = { scope: 'meta' } as const;
  await dp.join(workspaceId, peer, room);
  const meta = new Flock(peer);
  meta.set(['e', roomId], true);
  const fields = {
    id: sessionId,
    machineId,
    userId,
    cliType: 'custom',
    agentType: 'mock-parity-v2',
    agentConfigId: 'cfg-parity-v2',
    isArchived: false,
    createdAt: new Date().toISOString(),
    status: { type: 'idle' },
    historyBackend: 'roost',
  };
  for (const [key, value] of Object.entries(fields)) meta.set(['m', roomId, key], value);
  dp.sendUpdate(workspaceId, peer, room, { kind: 'flock-json', bundle: meta.exportJson() });

  await waitUntil(async () => {
    const { status, final } = await daemon.sessionControl({
      type: 'session/history-read',
      ...target,
      query: { kind: 'readAll' },
    });
    return status === 200 && final?.success === true;
  }, 'roost session visible to session/history-read');
  return target;
}

test('05.4 Roost history RPC (read/write/subscription) & session/resume across daemon restart', async () => {
  let daemon = await startDaemon();
  let dp = await daemon.connectDataPlane();
  const tmpRoot = daemon.tmpRoot;
  const homeDir = daemon.homeDir;
  const dataDir = daemon.dataDir;
  let sid = '';
  let roomId = '';
  let localProjectId = '';
  let repoDir = '';

  try {
    const mid = daemon.machineId;
    const wsId = daemon.workspaceId;
    const setup = await registerMockAgentAndProject(daemon, dp);
    localProjectId = setup.localProjectId;
    repoDir = setup.repoDir;

    const roost = await openRoostSession(daemon, dp);
    const writeRes = await daemon.sessionControl({
      type: 'session/history-write',
      ...roost,
      operation: 'append',
      payload: {
        entry: {
          id: 'roost-turn-1',
          role: 'user',
          timestamp: new Date().toISOString(),
          status: 'handled',
          finished: true,
          items: [{ type: 'text', text: 'Roost persisted message' }],
        },
      },
    });
    assert.equal(writeRes.status, 200);
    assert.equal(localSessionControl.isLocalSessionControlResponse(writeRes.final), true, JSON.stringify(writeRes.final));
    assert.equal(writeRes.final.success, true, JSON.stringify(writeRes.final));

    const readAfter = await daemon.sessionControl({
      type: 'session/history-read',
      ...roost,
      query: { kind: 'readAll' },
    });
    assert.equal(readAfter.final.success, true);
    assert.ok(Array.isArray(readAfter.final.result));
    assert.ok(readAfter.final.result.some((r: any) => r.id === 'roost-turn-1'));

    const subId = crypto.randomUUID();
    const subFrames: any[] = [];
    const subOpenPromise = daemon.sessionControl(
      {
        type: 'session/history-subscription',
        ...roost,
        subscription: { action: 'open', id: subId },
      },
      {
        stream: true,
        onFrame: (f) => subFrames.push(f),
      }
    );
    await waitUntil(() => subFrames.length > 0, 'roost history subscription emits initial publication');
    const subClose = await daemon.sessionControl({
      type: 'session/history-subscription',
      ...roost,
      subscription: { action: 'close', id: subId },
    });
    assert.equal(subClose.status, 200);
    const subOpen = await subOpenPromise;
    assert.equal(subOpen.status, 200);

    sid = crypto.randomUUID();
    roomId = `session-${sid}`;
    const sessionRoom = { scope: 'doc' as const, docId: roomId };
    await dp.join(wsId, 'peer-resume', sessionRoom);

    const doc = new LoroDoc();
    writeUserTurnPlain(doc, sid, 'turn-res-1', 'Before Restart', { userId: daemon.userId });
    dp.sendUpdate(wsId, 'peer-resume', sessionRoom, {
      kind: 'doc-update',
      dataBase64: Buffer.from(doc.export({ mode: 'snapshot' })).toString('base64'),
    });
    const meta = new Flock('peer-resume');
    meta.set(['e', roomId], true);
    meta.set(['m', roomId, 'id'], sid);
    meta.set(['m', roomId, 'machineId'], mid);
    meta.set(['m', roomId, 'userId'], daemon.userId);
    meta.set(['m', roomId, 'cliType'], 'custom');
    meta.set(['m', roomId, 'agentType'], 'mock-parity-v2');
    meta.set(['m', roomId, 'agentConfigId'], 'cfg-parity-v2');
    meta.set(['m', roomId, 'isArchived'], false);
    meta.set(['m', roomId, 'createdAt'], new Date().toISOString());
    meta.set(['m', roomId, 'status'], { type: 'initializing' });
    meta.set(['m', roomId, 'historyBackend'], 'loro');
    meta.set(['m', roomId, 'latestUserMsgId'], 'turn-res-1');
    meta.set(['m', roomId, 'project'], {
      type: 'local',
      id: localProjectId,
      name: 'parity-sess-repo',
      path: repoDir,
    });
    dp.sendUpdate(wsId, 'peer-resume', { scope: 'meta' }, { kind: 'flock-json', bundle: meta.exportJson() });

    await waitUntil(
      () => {
        const merged = mergeSessionDocFromMessages(dp.messages, roomId);
        const hist: any[] = (merged.toJSON() as any).history ?? [];
        return hist.some((h) => h.role === 'assistant' && h.userTurnId === 'turn-res-1' && h.finished === true);
      },
      'Turn 1 completed before restart',
      25_000
    );

    dp.close();
    await daemon.stop({ preserveTmp: true });

    daemon = await startDaemon({ tmpRoot, homeDir, dataDir });
    dp = await daemon.connectDataPlane();
    const wsId2 = daemon.workspaceId;
    await dp.join(wsId2, 'peer-resume2', { scope: 'meta' });
    const joined2 = await dp.join(wsId2, 'peer-resume2', sessionRoom);
    const doc2 = new LoroDoc();
    if (joined2.payload?.dataBase64) {
      doc2.import(Buffer.from(joined2.payload.dataBase64, 'base64'));
    }
    const prevVv = doc2.oplogVersion();
    writeUserTurnPlain(doc2, sid, 'turn-res-2', 'After Restart', { userId: daemon.userId });
    dp.sendUpdate(wsId2, 'peer-resume2', sessionRoom, {
      kind: 'doc-update',
      dataBase64: Buffer.from(doc2.export({ mode: 'update', from: prevVv })).toString('base64'),
    });
    const meta2 = new Flock('peer-resume2');
    meta2.set(['m', roomId, 'latestUserMsgId'], 'turn-res-2');
    dp.sendUpdate(wsId2, 'peer-resume2', { scope: 'meta' }, { kind: 'flock-json', bundle: meta2.exportJson() });

    const resumedReply = await waitUntil(
      () => {
        const merged = new LoroDoc();
        if (joined2.payload?.dataBase64) {
          merged.import(Buffer.from(joined2.payload.dataBase64, 'base64'));
        }
        for (const m of dp.messages) {
          if (m.type === 'update' && m.room?.scope === 'doc' && m.room?.docId === roomId && m.payload?.dataBase64) {
            merged.import(Buffer.from(m.payload.dataBase64, 'base64'));
          }
        }
        const hist: any[] = (merged.toJSON() as any).history ?? [];
        return hist.find((h) => h.role === 'assistant' && h.userTurnId === 'turn-res-2' && h.finished === true) ?? null;
      },
      'Turn 2 completed via session/resume after daemon restart',
      25_000
    );
    const resumedText = extractTextFromItems(resumedReply.items);
    assert.ok(
      resumedText.includes('resumed=true') && resumedText.includes('After Restart'),
      `expected session/resume across restart, got: ${resumedText}`
    );
  } finally {
    dp.close();
    await daemon.stop();
  }
});

test('05.5 Switching configs of the same agent type hands off prior messages once and keeps the new session', async () => {
  const daemon = await startDaemon();
  const dp = await daemon.connectDataPlane();
  try {
    const { workspaceId, machineId, userId, tmpRoot } = daemon;
    const project = await daemon.projectControl({
      type: 'local-project/add',
      machineId,
      rootPath: createGitFixtureRepo(tmpRoot),
      workspace: workspaceId,
    });
    assert.equal(project.status, 200);
    const localProjectId = project.json.result.localProjectId;
    const peer = 'switch-client';
    const trace = path.join(tmpRoot, 'prompts.jsonl');
    const adapter = path.join(import.meta.dirname, 'agent-switch-acp.mjs');
    await registerMockAcpV2(
      daemon,
      dp,
      ['A', 'B'].map((agent) => ({
        id: 'cfg-' + agent,
        name: 'Mock ' + agent,
        args: [adapter, agent, trace],
      })),
      { mode: 'rpc' }
    );

    const sid = crypto.randomUUID();
    const docId = 'session-' + sid;
    const session = { scope: 'doc' as const, docId };
    const metaRoom = { scope: 'meta' as const };
    await dp.join(workspaceId, peer, metaRoom);
    await dp.join(workspaceId, peer, session);
    const meta = new Flock(peer);
    meta.set(['e', docId], true);
    const initial = {
      id: sid,
      machineId,
      userId,
      title: 'Config switch',
      cliType: 'custom',
      agentType: 'mock-parity-v2',
      agentConfigId: 'cfg-A',
      isArchived: false,
      createdAt: new Date().toISOString(),
      status: { type: 'initializing' },
      historyBackend: 'loro',
      project: { kind: 'local', localProjectId, useWorktree: false },
    };
    for (const [key, value] of Object.entries(initial)) meta.set(['m', docId, key], value);

    let doc = new LoroDoc();
    for (const [index, config] of ['cfg-A', 'cfg-B', 'cfg-B'].entries()) {
      const id = 'turn-' + (index + 1);
      const prompt = 'question-' + (index + 1);
      const from = doc.version();
      appendSessionUserTurn(doc, sid, id, prompt, {
        userId,
        inputBlocks: [{ type: 'text', text: prompt }],
      });
      const history = doc.getList('history');
      history
        .get(history.length - 1)
        .get('inputConfig')
        .set('agentConfigId', config);
      doc.commit();
      dp.sendUpdate(workspaceId, peer, session, {
        kind: 'doc-update',
        dataBase64: Buffer.from(doc.export({ mode: 'update', from })).toString('base64'),
      });
      meta.set(['m', docId, 'latestUserMsgId'], id);
      dp.sendUpdate(workspaceId, peer, metaRoom, { kind: 'flock-json', bundle: meta.exportJson() });
      doc = await waitUntil(
        async () => {
          const snapshot = await dp.join(workspaceId, 'reader', metaRoom);
          const state = new Flock('reader');
          state.importJson(snapshot.payload.bundle);
          if (state.get(['m', docId, 'lastHandledUserMsgId']) !== id) return null;
          const current = await dp.join(workspaceId, 'reader', session);
          const next = new LoroDoc();
          next.import(Buffer.from(current.payload.dataBase64, 'base64'));
          return next
            .toJSON()
            .history.some((r: any) => r.role === 'assistant' && r.userTurnId === id && r.finished)
            ? next
            : null;
        },
        'finished ' + id,
        25_000
      );
    }
    const history: any[] = doc.toJSON().history;
    assert.deepEqual(
      history.filter((r) => r.role !== 'system').map((r) => extractTextFromItems(r.items)),
      ['question-1', 'reply-A-1', 'question-2', 'reply-B-1', 'question-3', 'reply-B-2']
    );
    const prompts = readFileSync(trace, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const switches = history
      .flatMap((r) => r.items)
      .filter((item) => item.name === 'agent_switched');
    assert.deepEqual(
      {
        inputs: prompts.map(({ agent, text }) => [agent, text.match(/question-\d|reply-[AB]-\d/g)]),
        switches: switches.map(({ meta }) => [meta.fromAgentConfigId, meta.toAgentConfigId]),
      },
      {
        inputs: [
          ['A', ['question-1']],
          ['B', ['question-1', 'reply-A-1', 'question-2']],
          ['B', ['question-3']],
        ],
        switches: [['cfg-A', 'cfg-B']],
      }
    );
    assert.notEqual(prompts[0].sessionId, prompts[1].sessionId);
    assert.equal(prompts[1].sessionId, prompts[2].sessionId);
  } finally {
    dp.close();
    await daemon.stop();
  }
});

test('05.6 Roost pages preserve edited messages and Unicode text across a daemon restart', async () => {
  let daemon = await startDaemon();
  try {
    const dp = await daemon.connectDataPlane();
    const target = await openRoostSession(daemon, dp).finally(() => dp.close());
    const history = async (request: Record<string, unknown>) => {
      const { status, final } = await daemon.sessionControl({ ...target, ...request });
      assert.equal(status, 200);
      assert.equal(final?.success, true, final?.error);
      return final;
    };
    const turns = Array.from({ length: 257 }, (_, index) => {
      const time = Date.UTC(2026, 0, 1, 0, 0, index);
      return {
        id: `turn-${index}`,
        timestamp: new Date(time).toISOString(),
        finished: true,
        fileDiff: [],
        ...(index % 2 === 0
          ? { role: 'user', status: 'handled' }
          : { role: 'assistant', userTurnId: `turn-${index - 1}`, endedAt: time + 100 }),
        items: [{ type: 'text', text: `Message ${index} ${'你好🙂'.repeat(16)}` }],
      };
    });
    const write = (operation: string, payload: Record<string, unknown>) =>
      history({ type: 'session/history-write', operation, payload });
    await write('copy_history', { history: turns });
    for (const index of [1, 255]) {
      const entry = { ...turns[index], items: [{ type: 'text', text: `Edited ${index} 修改🙂` }] };
      await write('replace', { turnId: entry.id, entry });
      turns[index] = entry;
    }

    const { tmpRoot } = daemon;
    await daemon.stop({ preserveTmp: true });
    daemon = await startDaemon({ tmpRoot });
    const read = (query: Record<string, unknown>) =>
      history({ type: 'session/history-read', query });
    const all = await read({ kind: 'readAll' });
    assert.deepEqual(all.result, turns);

    let cursor: string | undefined;
    let end = turns.length;
    while (end > 0) {
      const page = await read({
        ...(cursor ? { kind: 'readOlderPage', cursor } : { kind: 'readLatestPage' }),
        limit: 64,
        withCheckpoint: true,
        cursorAddressed: true,
      });
      const { rows, hasMoreOlder } = page.result;
      assert.ok(rows.length > 0 && rows.length <= Math.min(end, 64));
      const expected = turns.slice(end - rows.length, end);
      assert.deepEqual(
        rows.map((row: { turnId: string }) => row.turnId),
        expected.map((t) => t.id)
      );
      assert.deepEqual(page.pageTurns, expected);
      end -= rows.length;
      assert.equal(hasMoreOlder, end > 0);
      cursor = page.result.cursor;
      if (end > 0) assert.ok(cursor);
    }
  } finally {
    await daemon.stop();
  }
});
