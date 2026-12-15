import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  Flock,
  LoroDoc,
  REPO_ROOT,
  appendSessionUserTurn,
  createGitFixtureRepo,
  createMockAcpV2Script,
  registerMockAcpV2,
  createTinyPngBuffer,
  localSessionControl,
  startDaemon,
  waitUntil,
  type DaemonHandle,
} from './harness.mts';
import { startFakeCloudServer } from './fake-cloud.mts';

test('06.1 session/image-prepare-local, session/image-resolve-local, session/attachment-prepare & session/file-send-local', async () => {
  const daemon = await startDaemon();
  const dp = await daemon.connectDataPlane();
  try {
    const mid = daemon.machineId;
    const wsId = daemon.workspaceId;
    const sid = crypto.randomUUID();
    const roomId = `session-${sid}`;
    await dp.join(wsId, 'peer-att1', { scope: 'meta' });
    const meta = new Flock('peer-att1');
    meta.set(['e', roomId], true);
    meta.set(['m', roomId, 'id'], sid);
    meta.set(['m', roomId, 'machineId'], mid);
    meta.set(['m', roomId, 'userId'], daemon.userId);
    meta.set(['m', roomId, 'cliType'], 'custom');
    meta.set(['m', roomId, 'agentType'], 'mock-parity-v2');
    meta.set(['m', roomId, 'isArchived'], false);
    meta.set(['m', roomId, 'createdAt'], new Date().toISOString());
    meta.set(['m', roomId, 'status'], { type: 'idle' });
    meta.set(['m', roomId, 'historyBackend'], 'loro');
    dp.sendUpdate(
      wsId,
      'peer-att1',
      { scope: 'meta' },
      { kind: 'flock-json', bundle: meta.exportJson() }
    );
    await dp.join(wsId, 'peer-att1', { scope: 'doc', docId: roomId });
    const pngBytes = createTinyPngBuffer();
    const pngPath = path.join(daemon.tmpRoot, 'input-image.png');
    fs.writeFileSync(pngPath, pngBytes);

    const txtPath = path.join(daemon.tmpRoot, 'notes.txt');
    fs.writeFileSync(txtPath, 'Parity file attachment content\n', 'utf8');

    const imageId1 = crypto.randomUUID();
    const prepB64 = await daemon.sessionControl({
      type: 'session/image-prepare-local',
      machineId: mid,
      workspaceId: wsId,
      sessionId: sid,
      imageId: imageId1,
      source: { base64: pngBytes.toString('base64') },
      fileName: 'pasted.png',
      mimeType: 'image/png',
    });
    assert.equal(prepB64.status, 200);
    assert.equal(
      localSessionControl.isLocalSessionControlResponse(prepB64.final),
      true,
      JSON.stringify(prepB64.final)
    );
    assert.equal(prepB64.final.type, 'session/image-prepare-local_response');
    assert.equal(prepB64.final.success, true, JSON.stringify(prepB64.final));
    assert.equal(prepB64.final.image.imageId, imageId1);
    assert.equal(prepB64.final.image.transport, 'local');
    assert.equal(prepB64.final.image.sizeBytes, pngBytes.length);

    const resolved = await daemon.sessionControl({
      type: 'session/image-resolve-local',
      machineId: mid,
      workspaceId: wsId,
      sessionId: sid,
      image: prepB64.final.image,
    });
    assert.equal(resolved.status, 200);
    assert.equal(
      localSessionControl.isLocalSessionControlResponse(resolved.final),
      true,
      JSON.stringify(resolved.final)
    );
    assert.equal(resolved.final.type, 'session/image-resolve-local_response');
    assert.equal(resolved.final.success, true, JSON.stringify(resolved.final));
    assert.ok(fs.existsSync(resolved.final.path), `resolved path missing: ${resolved.final.path}`);
    assert.deepEqual(fs.readFileSync(resolved.final.path), pngBytes);

    const imageId2 = crypto.randomUUID();
    const prepPath = await daemon.sessionControl({
      type: 'session/image-prepare-local',
      machineId: mid,
      workspaceId: wsId,
      sessionId: sid,
      imageId: imageId2,
      source: { path: pngPath },
      fileName: 'from-path.png',
      mimeType: 'image/png',
    });
    assert.equal(prepPath.status, 200);
    assert.equal(prepPath.final.success, true, JSON.stringify(prepPath.final));

    const attFile = await daemon.sessionControl({
      type: 'session/attachment-prepare',
      machineId: mid,
      workspaceId: wsId,
      sessionId: sid,
      path: txtPath,
      kind: 'file',
      fileName: 'notes.txt',
      mimeType: 'text/plain',
    });
    assert.equal(attFile.status, 200);
    assert.equal(
      localSessionControl.isLocalSessionControlResponse(attFile.final),
      true,
      JSON.stringify(attFile.final)
    );
    assert.equal(attFile.final.type, 'session/attachment-prepare_response');
    assert.equal(attFile.final.success, true, JSON.stringify(attFile.final));

    const attImg = await daemon.sessionControl({
      type: 'session/attachment-prepare',
      machineId: mid,
      workspaceId: wsId,
      sessionId: sid,
      path: pngPath,
      kind: 'image',
      fileName: 'input-image.png',
      mimeType: 'image/png',
    });
    assert.equal(attImg.status, 200);
    assert.equal(attImg.final.success, true, JSON.stringify(attImg.final));

    const fileSend = await daemon.sessionControl({
      type: 'session/file-send-local',
      machineId: mid,
      workspaceId: wsId,
      sessionId: sid,
      paths: [txtPath],
    });
    assert.equal(fileSend.status, 200);
    assert.equal(
      localSessionControl.isLocalSessionControlResponse(fileSend.final),
      true,
      JSON.stringify(fileSend.final)
    );
    assert.equal(fileSend.final.type, 'session/file-send-local_response');
    assert.equal(fileSend.final.success, true, JSON.stringify(fileSend.final));
    assert.equal(fileSend.final.files.length, 1);
    assert.equal(fileSend.final.files[0].fileName, 'notes.txt');
  } finally {
    dp.close();
    await daemon.stop();
  }
});

test('06.2 End-to-end prompt dispatch delivers locally prepared image block to ACP session/prompt', async () => {
  const daemon = await startDaemon();
  const dp = await daemon.connectDataPlane();
  try {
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

    await registerMockAcpV2(daemon, dp);

    const sid = crypto.randomUUID();
    const imageId = crypto.randomUUID();
    const pngBytes = createTinyPngBuffer();
    const prep = await daemon.sessionControl({
      type: 'session/image-prepare-local',
      machineId: mid,
      workspaceId: wsId,
      sessionId: sid,
      imageId,
      source: { base64: pngBytes.toString('base64') },
      fileName: 'screenshot.png',
      mimeType: 'image/png',
    });
    assert.equal(prep.final.success, true, JSON.stringify(prep.final));
    const preparedImage = prep.final.image;

    const roomId = `session-${sid}`;
    const sessionRoom = { scope: 'doc' as const, docId: roomId };
    await dp.join(wsId, 'peer-att', { scope: 'meta' });
    await dp.join(wsId, 'peer-att', sessionRoom);

    const doc = new LoroDoc();
    const turnId = 'turn-img-1';
    const imageBlock = { type: 'image', ...preparedImage };
    appendSessionUserTurn(doc, sid, turnId, 'Inspect attached screenshot', {
      userId: daemon.userId,
      modelId: 'v2-pro',
      modeId: 'agent',
      extraItems: [imageBlock],
      inputBlocks: [{ type: 'text', text: 'Inspect attached screenshot' }, imageBlock],
    });
    dp.sendUpdate(wsId, 'peer-att', sessionRoom, {
      kind: 'doc-update',
      dataBase64: Buffer.from(doc.export({ mode: 'snapshot' })).toString('base64'),
    });

    const meta = new Flock('peer-att');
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
      'peer-att',
      { scope: 'meta' },
      { kind: 'flock-json', bundle: meta.exportJson() }
    );

    const assistant = await waitUntil(
      () => {
        const merged = new LoroDoc();
        for (const m of dp.messages) {
          if (
            m.type === 'update' &&
            m.room?.scope === 'doc' &&
            m.room?.docId === roomId &&
            m.payload?.dataBase64
          ) {
            merged.import(Buffer.from(m.payload.dataBase64, 'base64'));
          }
        }
        const hist: any[] = (merged.toJSON() as any).history ?? [];
        return (
          hist.find(
            (h) => h.role === 'assistant' && h.userTurnId === turnId && h.finished === true
          ) ?? null
        );
      },
      'assistant reply received for image prompt',
      25_000
    );
    const replyText = (assistant.items ?? [])
      .filter((i: any) => i.type === 'text')
      .map((i: any) => i.text)
      .join('');
    assert.ok(
      replyText.includes('images=1'),
      `expected ACP prompt to receive images=1, got: ${replyText}`
    );
  } finally {
    dp.close();
    await daemon.stop();
  }
});

test('06.3 Cross-machine Rust MCP image attachments (lody_session_create, lody_session_chat, lody_upload) deliver exact bytes to independent receiver', async (t) => {
  if ((process.env.LODY_PARITY_TARGET ?? 'rust') !== 'rust') {
    t.skip('Rust-only MCP cross-machine image attachment E2E');
    return;
  }

  const wsId = `ws-img-xm-${crypto.randomUUID().slice(0, 8)}`;
  const userId = 'user-img-xm';
  const cliToken = 'lody_cli_img_xm_tok';
  const fakeCloud = await startFakeCloudServer({ workspaceId: wsId, userId, cliToken });

  const startCloudNode = async (
    label: string,
    machineId: string,
    extraEnv: Record<string, string> = {}
  ): Promise<DaemonHandle> =>
    startDaemon({
      target: 'rust',
      platform: 'cloud',
      startupTimeoutMs: 40_000,
      extraEnv: {
        LODY_AUTH_URL: fakeCloud.baseUrl,
        LODY_AUTH_SITE_URL: fakeCloud.baseUrl,
        LODY_SERVER_URL: fakeCloud.baseUrl,
        LODY_LORO_STREAMS_WS_ENABLED: 'false',
        ...extraEnv,
      },
      beforeStart: ({ dataDir }) => {
        fs.writeFileSync(path.join(dataDir, 'machine-id'), `${machineId}\n`, 'utf8');
        fs.writeFileSync(
          path.join(dataDir, 'credentials.json'),
          JSON.stringify({
            version: 3,
            token: cliToken,
            user: { id: userId, email: 'img-xm@lody.test', name: 'Image XM User' },
            machine: { machineId, machineName: label },
            createdAt: new Date().toISOString(),
          }),
          'utf8'
        );
      },
    });

  const machineA = crypto.randomUUID();
  const machineB = crypto.randomUUID();
  let daemonA: DaemonHandle | null = null;
  let daemonB: DaemonHandle | null = null;
  let dpA: Awaited<ReturnType<DaemonHandle['connectDataPlane']>> | null = null;
  let dpB: Awaited<ReturnType<DaemonHandle['connectDataPlane']>> | null = null;

  let promptLogB = '';
  try {
    daemonA = await startCloudNode('sender-machine', machineA);
    promptLogB = path.join(daemonA.tmpRoot, 'receiver-prompts.jsonl');
    daemonB = await startCloudNode('receiver-machine', machineB, {
      PARITY_ACP_PROMPT_LOG_PATH: promptLogB,
    });
    dpA = await daemonA.connectDataPlane();
    dpB = await daemonB.connectDataPlane();

    const repoB = createGitFixtureRepo(daemonB.tmpRoot);
    const addProjB = await daemonB.projectControl({
      type: 'local-project/add',
      machineId: machineB,
      rootPath: repoB,
      workspace: wsId,
    });
    assert.equal(addProjB.status, 200);
    const localProjectIdB = addProjB.json.result.localProjectId as string;

    const mockScriptB = createMockAcpV2Script(daemonB.tmpRoot);
    await registerMockAcpV2(
      { ...daemonB, workspaceId: wsId },
      dpB,
      [{ id: 'cfg-xm-v2', name: 'Mock XM V2', args: [mockScriptB] }],
      { mode: 'rpc' }
    );

    // Start a held active session on Machine A so MCP calls run inside a real active Turn.
    const repoA = createGitFixtureRepo(daemonA.tmpRoot);
    const addProjA = await daemonA.projectControl({
      type: 'local-project/add',
      machineId: machineA,
      rootPath: repoA,
      workspace: wsId,
    });
    assert.equal(addProjA.status, 200);
    const localProjectIdA = addProjA.json.result.localProjectId as string;
    const mockScriptA = createMockAcpV2Script(daemonA.tmpRoot);
    await registerMockAcpV2(
      { ...daemonA, workspaceId: wsId },
      dpA,
      [{ id: 'cfg-caller-v2', name: 'Caller Mock V2', args: [mockScriptA] }],
      { mode: 'rpc' }
    );

    const callerSid = crypto.randomUUID();
    const callerRoom = `session-${callerSid}`;
    const callerWorkdir = repoA;
    await dpA.join(wsId, 'peer-caller', { scope: 'meta' });
    await dpA.join(wsId, 'peer-caller', { scope: 'doc', docId: callerRoom });
    const callerDoc = new LoroDoc();
    appendSessionUserTurn(callerDoc, callerSid, 'caller-turn-1', 'HOLD_FOR_CANCEL', {
      userId,
      agentType: 'mock-parity-v2',
    });
    dpA.sendUpdate(
      wsId,
      'peer-caller',
      { scope: 'doc', docId: callerRoom },
      {
        kind: 'doc-update',
        dataBase64: Buffer.from(callerDoc.export({ mode: 'snapshot' })).toString('base64'),
      }
    );
    const callerMeta = new Flock('peer-caller');
    callerMeta.set(['e', callerRoom], true);
    callerMeta.set(['m', callerRoom, 'id'], callerSid);
    callerMeta.set(['m', callerRoom, 'machineId'], machineA);
    callerMeta.set(['m', callerRoom, 'userId'], userId);
    callerMeta.set(['m', callerRoom, 'cliType'], 'custom');
    callerMeta.set(['m', callerRoom, 'agentType'], 'mock-parity-v2');
    callerMeta.set(['m', callerRoom, 'agentConfigId'], 'cfg-caller-v2');
    callerMeta.set(['m', callerRoom, 'isArchived'], false);
    callerMeta.set(['m', callerRoom, 'createdAt'], new Date().toISOString());
    callerMeta.set(['m', callerRoom, 'status'], { type: 'initializing' });
    callerMeta.set(['m', callerRoom, 'historyBackend'], 'loro');
    callerMeta.set(['m', callerRoom, 'latestUserMsgId'], 'caller-turn-1');
    callerMeta.set(['m', callerRoom, 'project'], {
      type: 'local',
      id: localProjectIdA,
      name: 'caller-repo',
      path: repoA,
    });
    dpA.sendUpdate(
      wsId,
      'peer-caller',
      { scope: 'meta' },
      { kind: 'flock-json', bundle: callerMeta.exportJson() }
    );
    await waitUntil(
      () => {
        const merged = new LoroDoc();
        for (const m of dpA!.messages) {
          if (
            m.type === 'update' &&
            m.room?.scope === 'doc' &&
            m.room?.docId === callerRoom &&
            m.payload?.dataBase64
          ) {
            merged.import(Buffer.from(m.payload.dataBase64, 'base64'));
          }
        }
        const hist: any[] = (merged.toJSON() as any).history ?? [];
        return hist.some((e) =>
          (e.items ?? []).some((i: any) => String(i.text ?? '').includes('HOLDING_TURN'))
        );
      },
      'Machine A caller session active turn holding',
      20_000
    );

    // Wait for Machine A to see Machine B's machine flock in fake-cloud.
    await waitUntil(
      () =>
        fakeCloud.requests.some((r) =>
          r.url.includes(encodeURIComponent(`${wsId}:mf:${machineB}`))
        ),
      'Machine B machine flock published to fake-cloud',
      20_000
    );

    const callMcpA = async (name: string, args: Record<string, unknown>) => {
      const response = await daemonA!.requestUds(
        daemonA!.runInfo.controlSocketPath,
        'POST',
        '/mcp-control',
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        },
        {
          'x-lody-local-token': daemonA!.runInfo.token,
          'x-lody-local-control': '1',
          'x-lody-mcp-session-id': callerSid,
          'x-lody-mcp-workspace-id': wsId,
          'x-lody-mcp-machine-id': machineA,
          'x-lody-mcp-workdir-b64': Buffer.from(callerWorkdir).toString('base64url'),
        },
        { timeoutMs: 25_000 }
      );
      assert.equal(response.status, 200, JSON.stringify(response));
      return JSON.parse(response.json.result.content[0].text);
    };

    const streamsLoro = await import(
      path.join(REPO_ROOT, 'apps/cli/node_modules/@loro-dev/streams-crdt/dist/loro.js')
    );
    const LoroStreamsCrdt = streamsLoro.StreamsCrdt;
    const createLoroDocAdapter = streamsLoro.createLoroDocAdapter;

    const readStreamDoc = async (sid: string): Promise<any[]> => {
      const doc = new LoroDoc();
      const streamUrl = `${fakeCloud.baseUrl}/ds/lody/${encodeURIComponent(`${wsId}:s:${sid}`)}`;
      const crdt = new LoroStreamsCrdt({
        streamUrl,
        adapter: createLoroDocAdapter(doc),
        auth: () => 'parity-cloud-streams-token',
      });
      try {
        await crdt.join();
        return ((doc.toJSON() as any).history ?? []) as any[];
      } catch {
        return [];
      } finally {
        await crdt.close().catch(() => {});
      }
    };

    // 1. Cross-machine lody_session_create with PNG attachment (Machine A -> Machine B)
    const createPng = Buffer.concat([createTinyPngBuffer(), Buffer.from('CREATE-MARKER')]);
    fs.writeFileSync(path.join(callerWorkdir, 'create-shot.png'), createPng);

    const createRes = await callMcpA('lody_session_create', {
      operationId: `op-img-create-${crypto.randomUUID().slice(0, 8)}`,
      machineId: machineB,
      agentConfigId: 'cfg-xm-v2',
      workContext: { kind: 'local', localProjectId: localProjectIdB },
      prompt: 'Inspect cross-machine create image',
      attachments: ['create-shot.png'],
    });
    assert.ok(createRes.items?.[0]?.target?.sessionId, JSON.stringify(createRes));
    const targetSid = createRes.items[0].target.sessionId as string;
    const createTurnId = createRes.items[0].target.userTurnId as string;

    // Wait for Machine B's mock ACP agent to finish the turn and assert exact image bytes received!
    const createPromptEntry = await waitUntil(
      () => {
        if (!fs.existsSync(promptLogB)) return null;
        const lines = fs
          .readFileSync(promptLogB, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l));
        return lines.find((l) => l.text?.includes('Inspect cross-machine create image')) ?? null;
      },
      'Machine B ACP received cross-machine create image prompt',
      30_000
    );
    const createImgBlock = createPromptEntry.blocks.find((b: any) => b.type === 'image');
    assert.ok(
      createImgBlock,
      `expected image block on Machine B: ${JSON.stringify(createPromptEntry)}`
    );
    assert.deepEqual(
      Buffer.from(createImgBlock.data, 'base64'),
      createPng,
      'Machine B ACP must receive exact PNG bytes uploaded by Machine A'
    );

    // Independent receiver reads back the session stream and downloads exact PNG bytes from relay!
    const createHist = await waitUntil(
      async () => {
        const hist = await readStreamDoc(targetSid);
        const done = hist.find(
          (e) => e.role === 'assistant' && e.userTurnId === createTurnId && e.finished === true
        );
        return done ? hist : null;
      },
      'Independent receiver observed completed cross-machine create turn',
      25_000
    );
    const createUserEntry = createHist.find((e) => e.role === 'user' && e.id === createTurnId);
    assert.ok(createUserEntry, 'user turn missing in synced history');
    const createUserImg = (createUserEntry.items ?? []).find((i: any) => i.type === 'image');
    assert.ok(
      createUserImg?.imageId,
      `user turn items must preserve image block: ${JSON.stringify(createUserEntry.items)}`
    );
    const createDlRes = await fetch(
      `${fakeCloud.baseUrl}/api/workspaces/${encodeURIComponent(wsId)}/session-images/${encodeURIComponent(createUserImg.storageSessionId ?? targetSid)}/${encodeURIComponent(createUserImg.imageId)}`,
      { headers: { authorization: `Bearer ${cliToken}` } }
    );
    assert.equal(createDlRes.status, 200);
    assert.deepEqual(Buffer.from(await createDlRes.arrayBuffer()), createPng);

    // 2. Cross-machine lody_session_chat with a second PNG attachment (Machine A -> Machine B)
    const chatPng = Buffer.concat([createTinyPngBuffer(), Buffer.from('CHAT-MARKER')]);
    fs.writeFileSync(path.join(callerWorkdir, 'chat-shot.png'), chatPng);

    const chatRes = await callMcpA('lody_session_chat', {
      operationId: `op-img-chat-${crypto.randomUUID().slice(0, 8)}`,
      sessionId: targetSid,
      prompt: 'Inspect cross-machine chat image',
      attachments: ['chat-shot.png'],
    });
    assert.ok(chatRes.items?.[0]?.target?.userTurnId, JSON.stringify(chatRes));
    const chatTurnId = chatRes.items[0].target.userTurnId as string;

    const chatPromptEntry = await waitUntil(
      () => {
        const lines = fs
          .readFileSync(promptLogB, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l));
        return lines.find((l) => l.text?.includes('Inspect cross-machine chat image')) ?? null;
      },
      'Machine B ACP received cross-machine chat image prompt',
      30_000
    );
    const chatImgBlock = chatPromptEntry.blocks.find((b: any) => b.type === 'image');
    assert.ok(
      chatImgBlock,
      `expected image block on Machine B chat: ${JSON.stringify(chatPromptEntry)}`
    );
    assert.deepEqual(Buffer.from(chatImgBlock.data, 'base64'), chatPng);

    const chatHist = await waitUntil(
      async () => {
        const hist = await readStreamDoc(targetSid);
        const done = hist.find(
          (e) => e.role === 'assistant' && e.userTurnId === chatTurnId && e.finished === true
        );
        return done ? hist : null;
      },
      'Independent receiver observed completed cross-machine chat turn',
      25_000
    );
    const chatUserEntry = chatHist.find((e) => e.role === 'user' && e.id === chatTurnId);
    const chatUserImg = (chatUserEntry?.items ?? []).find((i: any) => i.type === 'image');
    assert.ok(
      chatUserImg?.imageId,
      `chat user turn items must preserve image block: ${JSON.stringify(chatUserEntry?.items)}`
    );
    const chatDlRes = await fetch(
      `${fakeCloud.baseUrl}/api/workspaces/${encodeURIComponent(wsId)}/session-images/${encodeURIComponent(chatUserImg.storageSessionId ?? targetSid)}/${encodeURIComponent(chatUserImg.imageId)}`,
      { headers: { authorization: `Bearer ${cliToken}` } }
    );
    assert.equal(chatDlRes.status, 200);
    assert.deepEqual(Buffer.from(await chatDlRes.arrayBuffer()), chatPng);

    // 3. lody_upload(kind="images") on Machine A -> independent receiver reads image_group + exact bytes
    const uploadPng = Buffer.concat([createTinyPngBuffer(), Buffer.from('UPLOAD-MARKER')]);
    fs.writeFileSync(path.join(callerWorkdir, 'agent-upload.png'), uploadPng);
    const uploadRes = await daemonA!.requestUds(
      daemonA!.runInfo.controlSocketPath,
      'POST',
      '/mcp-control',
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'lody_upload',
          arguments: { kind: 'images', paths: ['agent-upload.png'] },
        },
      },
      {
        'x-lody-local-token': daemonA!.runInfo.token,
        'x-lody-local-control': '1',
        'x-lody-mcp-session-id': callerSid,
        'x-lody-mcp-workspace-id': wsId,
        'x-lody-mcp-machine-id': machineA,
        'x-lody-mcp-workdir-b64': Buffer.from(callerWorkdir).toString('base64url'),
      },
      { timeoutMs: 15_000 }
    );
    assert.equal(uploadRes.status, 200);
    assert.equal(uploadRes.json.result.isError, false, JSON.stringify(uploadRes.json));

    const uploadedImageRef = await waitUntil(
      async () => {
        const hist = await readStreamDoc(callerSid);
        for (const entry of hist) {
          for (const item of entry.items ?? []) {
            if (item.type === 'image_group' && item.images?.[0]?.imageId) {
              return item.images[0];
            }
          }
        }
        return null;
      },
      'Independent receiver observed lody_upload image_group in synced session doc',
      15_000
    );
    const uploadDlRes = await fetch(
      `${fakeCloud.baseUrl}/api/workspaces/${encodeURIComponent(wsId)}/session-images/${encodeURIComponent(uploadedImageRef.storageSessionId ?? callerSid)}/${encodeURIComponent(uploadedImageRef.imageId)}`,
      { headers: { authorization: `Bearer ${cliToken}` } }
    );
    assert.equal(uploadDlRes.status, 200);
    assert.deepEqual(Buffer.from(await uploadDlRes.arrayBuffer()), uploadPng);
  } finally {
    dpA?.close();
    dpB?.close();
    if (daemonA) await daemonA.stop().catch(() => {});
    if (daemonB) await daemonB.stop().catch(() => {});
    await fakeCloud.close().catch(() => {});
  }
});
