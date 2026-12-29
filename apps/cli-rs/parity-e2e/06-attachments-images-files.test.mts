import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  Flock,
  getParityTarget,
  cliReq,
  localIpc,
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
  const traceDir = fs.mkdtempSync('/tmp/lp-img-trace-');
  const promptLog = path.join(traceDir, 'prompts.jsonl');
  const daemon = await startDaemon({ extraEnv: { PARITY_ACP_PROMPT_LOG_PATH: promptLog } });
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
    const jpegBytes = Buffer.from('ffd8ffe000104a4649460001', 'hex');
    const prep = await daemon.sessionControl({
      type: 'session/image-prepare-local',
      machineId: mid,
      workspaceId: wsId,
      sessionId: sid,
      imageId,
      source: { base64: jpegBytes.toString('base64') },
      fileName: 'qq.png',
      mimeType: 'image/png',
    });
    assert.equal(prep.final.success, true, JSON.stringify(prep.final));
    const preparedImage = prep.final.image;
    assert.equal(preparedImage.mimeType, 'image/jpeg');

    const roomId = `session-${sid}`;
    const sessionRoom = { scope: 'doc' as const, docId: roomId };
    await dp.join(wsId, 'peer-att', { scope: 'meta' });
    await dp.join(wsId, 'peer-att', sessionRoom);

    const doc = new LoroDoc();
    const turnId = 'turn-img-1';
    // Simulate a legacy stored turn whose declared mimeType is still stale `image/png`.
    const imageBlock = { type: 'image', ...preparedImage, mimeType: 'image/png' };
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
    const traced = fs
      .readFileSync(promptLog, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const tracedImage = traced
      .flatMap((entry: any) => entry.blocks ?? [])
      .find((b: any) => b.type === 'image');
    assert.equal(tracedImage?.mimeType, 'image/jpeg');
  } finally {
    dp.close();
    await daemon.stop();
    fs.rmSync(traceDir, { recursive: true, force: true });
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

test('06.4 Rust Code Collab v3 serves TS clients before any FI request and keeps legacy RPC usable', async (t) => {
  if (getParityTarget() !== 'rust') return t.skip('Only the Rust daemon serves v3');
  const shared = path.join(REPO_ROOT, 'packages/shared/src');
  const { LocalMachineRpcRequestSchema, LocalMachineRpcResponseSchema } = await import(
    path.join(shared, 'local-machine-rpc.ts')
  );
  const v3 = await import(path.join(shared, 'code-collab-v3.ts'));
  const daemon = await startDaemon();
  try {
    const { machineId, workspaceId, runInfo } = daemon;
    const sessionId = crypto.randomUUID();
    const root = createGitFixtureRepo(daemon.tmpRoot);
    const project = await daemon.projectControl({
      type: 'local-project/add',
      machineId,
      workspaceId,
      rootPath: root,
    });
    assert.equal(project.status, 200);
    const created = await daemon.sessionControl({
      type: 'session/create',
      workspaceId,
      sessionId,
      userTurnId: crypto.randomUUID(),
      project: {
        kind: 'local',
        localProjectId: project.json.result.localProjectId,
        useWorktree: false,
      },
      acpSessionConfig: {
        cliType: 'custom',
        customAcp: { command: process.execPath, args: [createMockAcpV2Script(daemon.tmpRoot)] },
        prompt: 'Read fixture',
      },
    });
    assert.equal(created.final.success, true);
    const names = ['hello.ts', 'two.ts', 'three.ts'];
    for (const name of names)
      fs.writeFileSync(path.join(root, 'src', name), 'export const value = 7;\n');

    const endpoint = { machineId, workspaceId, ownerSessionId: sessionId };
    const client = localIpc.makeLocalControlClientSocket({
      socketPath: runInfo.controlSocketPath,
      token: runInfo.token,
    });
    const { Effect } = cliReq('effect');
    const rpc = async (method: string, params: Record<string, unknown>) => {
      const request = LocalMachineRpcRequestSchema.parse({ ...endpoint, method, params });
      assert.ok(Buffer.byteLength(JSON.stringify(request)) <= 262144);
      const response = await Effect.runPromise(client.machineRpc(request));
      assert.ok(Buffer.byteLength(JSON.stringify(response)) <= 262144);
      const parsed = LocalMachineRpcResponseSchema.parse(response);
      assert.equal(parsed.ok, true);
      return parsed.result;
    };
    const ctx = v3.CodeCollabV3ContextResponseSchema.parse(
      await rpc('code-collab/v3-context', { sessionId })
    );
    assert.equal(ctx.status, 'ok');
    assert.equal(ctx.capabilities.codeCollabV3LocalBrowse, 1);

    assert.equal(ctx.capabilities.codeCollabV3LocalDiffList, 1);
    assert.equal(ctx.capabilities.codeCollabV3LocalFiles, 1);
    assert.equal(ctx.capabilities.codeCollabV3LocalDiff, 1);
    assert.equal(ctx.capabilities.codeCollabV3LocalSave, 1);
    const common = {
      sessionId,
      rootId: 'main',
      hostInstance: ctx.hostInstance,
      capabilityGeneration: ctx.capabilityGeneration,
    };
    const dir = { ...common, kind: 'dir', path: 'src', limit: 1 };
    const query = async (params: Record<string, unknown>) =>
      v3.CodeCollabV3QueryResponseSchema.parse(await rpc('code-collab/v3-query', params));
    const first = await query(dir);
    assert.equal(first.status, 'ok');
    assert.equal(first.entries.length, 1);
    assert.ok(first.nextCursor);
    const second = await query({ ...dir, cursor: first.nextCursor });
    assert.equal(second.status, 'ok');
    assert.deepEqual(await query({ ...dir, cursor: first.nextCursor }), second);
    const third = await query({ ...dir, cursor: second.nextCursor });
    assert.equal(third.nextCursor, null);
    assert.equal(third.coverage, 'complete');
    assert.deepEqual(
      [first, second, third].flatMap((page) => page.entries.map((row) => row.name)).sort(),
      names.sort()
    );
    const stale = await query({
      ...dir,
      hostInstance: ctx.hostInstance.replace(/^./, (s: string) => (s === '0' ? '1' : '0')),
    });
    assert.equal(stale.code, 'context_mismatch');
    const check = { ...common, kind: 'check', paths: ['src/hello.ts', 'src/missing.ts'], limit: 1 };
    const checked = await query(check);
    assert.deepEqual(checked.entries, [{ index: 0, kind: 'file' }]);
    assert.ok(checked.nextCursor);
    assert.deepEqual((await query({ ...check, cursor: checked.nextCursor })).entries, [
      { index: 1, kind: 'missing' },
    ]);
    assert.equal((await query({ ...check, ifRevision: checked.revision })).status, 'unchanged');
    const search = await query({ ...common, kind: 'search', q: 'hello.ts', limit: 1 });
    assert.equal(search.entries[0].path, 'src/hello.ts');
    const wrongQuery = await query({ ...dir, path: '', cursor: first.nextCursor });
    assert.equal(wrongQuery.code, 'stale');
    const diff = { ...common, source: { kind: 'current', scope: 'uncommitted' }, limit: 1 };
    const changes = async (cursor?: string) =>
      v3.CodeCollabV3DiffResponseSchema.parse(
        await rpc('code-collab/v3-diff', { ...diff, ...(cursor ? { cursor } : {}) })
      );
    const head = await changes();
    assert.equal(head.consistency, 'snapshot');
    assert.equal(head.entries.length, 1);
    assert.ok(head.nextCursor);
    const next = await changes(head.nextCursor);
    assert.equal(next.comparisonId, head.comparisonId);
    assert.notEqual(next.entries[0].path, head.entries[0].path);
    const refresh = async () =>
      v3.CodeCollabV3DiffResponseSchema.parse(
        await rpc('code-collab/v3-diff', { ...diff, ifRevision: head.revision })
      );
    assert.deepEqual(await refresh(), { status: 'unchanged', revision: head.revision });
    fs.appendFileSync(path.join(root, next.entries[0].path), '// changed on page two\n');
    const reread = await refresh();
    assert.equal(reread.status, 'ok');
    assert.notEqual(reread.revision, head.revision);
    assert.notEqual(reread.comparisonId, head.comparisonId);
    const expiredTurn = v3.CodeCollabV3DiffResponseSchema.parse(
      await rpc('code-collab/v3-diff', {
        ...common,
        source: { kind: 'turn', turnId: crypto.randomUUID() },
      })
    );
    assert.equal(expiredTurn.code, 'turn_unavailable');
    const decodeRaw = (blocks: { data: string }[]) =>
      Buffer.concat(blocks.map(({ data }) => Buffer.from(data, 'base64')));
    const sha = (data: Buffer) =>
      'sha256:' + crypto.createHash('sha256').update(data).digest('hex');
    const relative = 'src/hello.ts';
    const absolute = path.join(root, relative);
    const checkedRpc = async (
      method: string,
      params: Record<string, unknown>,
      validate: (request: unknown, response: unknown) => any
    ) => {
      const raw = await rpc(method, params);
      const result = validate(params, raw);
      if (!result.success) {
        assert.fail(
          method +
            ' ' +
            (params.op ?? params.kind ?? '') +
            ' invalid response ' +
            JSON.stringify(result.error.issues).slice(-1100)
        );
      }
      return result.data;
    };
    {
      const details = await checkedRpc(
        'code-collab/v3-diff',
        { ...common, source: diff.source, path: relative, comparisonId: reread.comparisonId },
        v3.safeParseCodeCollabV3DiffResponseForRequest
      );
      assert.equal(details.status, 'ok');
      const inlined = await checkedRpc(
        'code-collab/v3-diff',
        {
          ...common,
          source: diff.source,
          path: relative,
          inlineBudgetBytes: 65536,
          acceptEncodings: ['raw', 'gzip'],
        },
        v3.safeParseCodeCollabV3DiffResponseForRequest
      );
      assert.ok(inlined.details[0].inlinePatch);
      const { base, head: target } = details.details[0];
      const sides = await checkedRpc(
        'code-collab/v3-diff-read',
        {
          ...common,
          comparisonId: details.comparisonId,
          reads: [base, target].map((side) => ({
            handle: side.handle,
            offset: 0,
            length: side.rawBytes,
          })),
        },
        v3.safeParseCodeCollabV3DiffReadResponseForRequest
      );
      assert.equal(sides.nextIndex, null);
      const decoded = sides.results.map(({ blocks }: { blocks: { data: string }[] }) =>
        decodeRaw(blocks)
      );
      assert.equal(decoded[0].toString(), 'export const greeting = "hello-parity";\n');
      assert.deepEqual(decoded[1], fs.readFileSync(absolute));
      assert.deepEqual(decoded.map(sha), [base.digest, target.digest]);
    }
    {
      const inspect = async (params = {}) =>
        checkedRpc(
          'code-collab/v3-query',
          { ...common, kind: 'file', path: relative, requireDigest: true, ...params },
          v3.safeParseCodeCollabV3QueryResponseForRequest
        );
      const base = (await inspect()).file;
      assert.equal(base.digest, sha(fs.readFileSync(absolute)));
      assert.equal((await inspect({ knownDigest: base.digest })).status, 'unchanged');
      const saveId = crypto.randomBytes(16).toString('hex');
      const save = (params: Record<string, unknown>) =>
        checkedRpc(
          'code-collab/v3-save',
          { ...common, saveId, ...params },
          v3.safeParseCodeCollabV3SaveResponseForRequest
        );
      const bytes = Buffer.from('\ufeff' + '行🌏\r\n'.repeat(32000));
      const intent = {
        path: relative,
        baseVersion: base.version,
        baseDigest: base.digest,
        format: { encoding: 'utf8', bom: true, eol: 'crlf' },
        rawBytes: bytes.length,
        newDigest: sha(bytes),
      };
      const begin = await save({ op: 'begin', ...intent, maxBlockBytes: 65536 });
      assert.equal(begin.status, 'ok');
      const { uploadId, blockBytes } = begin;
      for (let start = 0; start < bytes.length; start += blockBytes) {
        const part = bytes.subarray(start, start + blockBytes);
        const put = await save({
          op: 'put',
          uploadId,
          index: start / blockBytes,
          blockDigest: sha(part),
          data: part.toString('base64'),
        });
        assert.equal(put.accepted, true);
      }
      const progress = await save({ op: 'status' });
      assert.equal(progress.status, 'uploading');
      assert.equal(progress.uploadId, uploadId);
      const bits = Buffer.from(progress.receivedBitmap, 'base64');
      for (let i = 0; i < Math.ceil(bytes.length / blockBytes); i++)
        assert.ok(bits[i >> 3] & (1 << (i & 7)));
      assert.equal(sha(fs.readFileSync(absolute)), base.digest);
      const receipt = await save({ op: 'commit', uploadId });
      assert.equal(receipt.status, 'ok');
      assert.equal(receipt.digest, sha(bytes));
      assert.deepEqual(await save({ op: 'status' }), receipt);
      assert.deepEqual(fs.readFileSync(absolute), bytes);
      const refreshed = await inspect({
        inlineBudgetBytes: 98304,
        inlineRange: { offset: 0, length: 8192 },
      });
      assert.equal(refreshed.file.digest, receipt.digest);
      assert.equal(refreshed.file.version, receipt.version);
      assert.deepEqual(decodeRaw(refreshed.inlineBlocks), bytes.subarray(0, 8192));
      assert.equal(refreshed.nextOffset ?? null, null);
      const initialBlock = await inspect({ inlineBudgetBytes: 98304 });
      assert.deepEqual(decodeRaw(initialBlock.inlineBlocks), bytes.subarray(0, 65536));
      assert.equal(initialBlock.nextOffset ?? null, null);
      const incomplete = await inspect({
        inlineBudgetBytes: 98304,
        inlineRange: { offset: 8192, length: 262144 },
      });
      assert.equal(incomplete.nextOffset, 8192 + 65536);
      assert.deepEqual(
        decodeRaw(incomplete.inlineBlocks),
        bytes.subarray(8192, incomplete.nextOffset)
      );
      const read = (handle: string, offset: number, length: number) =>
        checkedRpc(
          'code-collab/v3-read',
          { ...common, handle, offset, length },
          v3.safeParseCodeCollabV3ReadResponseForRequest
        );
      const range = await read(refreshed.file.handle, 8192, 262144);
      assert.equal(range.status, 'ok');
      assert.ok(range.nextOffset > 8192 && range.nextOffset < 8192 + 262144);
      const part = decodeRaw(range.blocks);
      assert.deepEqual(part, bytes.subarray(8192, range.nextOffset));
      const compressed = await checkedRpc(
        'code-collab/v3-read',
        {
          ...common,
          handle: refreshed.file.handle,
          offset: 8192,
          length: 262144,
          acceptEncodings: ['raw', 'gzip'],
        },
        v3.safeParseCodeCollabV3ReadResponseForRequest
      );
      assert.equal(compressed.status, 'ok');
      assert.equal(compressed.nextOffset, null);
      const { gunzipSync } = await import('node:zlib');
      let cursor = 8192;
      for (const block of compressed.blocks) {
        assert.equal(block.encoding, 'gzip');
        assert.equal(block.offset, cursor);
        assert.equal(block.version, receipt.version);
        const decoded = gunzipSync(Buffer.from(block.data, 'base64'), { maxOutputLength: 65536 });
        assert.equal(decoded.length, block.rawLength);
        assert.equal(sha(decoded), block.blockDigest);
        assert.deepEqual(decoded, bytes.subarray(cursor, cursor + decoded.length));
        cursor += decoded.length;
      }
      assert.equal(cursor, 8192 + 262144);
      const replacement = Buffer.from('new draft\n');
      const conflict = await save({
        ...intent,
        op: 'single',
        saveId: crypto.randomBytes(16).toString('hex'),
        format: { encoding: 'utf8' },
        newDigest: sha(replacement),
        rawBytes: replacement.length,
        data: replacement.toString('base64'),
      });
      assert.equal(conflict.status, 'conflict');
      assert.equal(conflict.diskDigest, receipt.digest);
      assert.equal('diskText' in conflict, false);
      assert.deepEqual(fs.readFileSync(absolute), bytes);
      fs.writeFileSync(absolute, 'external edit\n');
      assert.deepEqual(await save({ op: 'commit', uploadId }), receipt);
      const after = await read(conflict.diskRef.handle, 0, 8);
      assert.equal(after.status, 'error');
      assert.equal(after.code, 'stale');
      assert.equal(fs.readFileSync(absolute, 'utf8'), 'external edit\n');
    }

    {
      const emptyFile = 'src/empty.ts';
      fs.writeFileSync(path.join(root, emptyFile), '');
      const empty = await checkedRpc(
        'code-collab/v3-diff',
        { ...common, source: diff.source, path: emptyFile, inlineBudgetBytes: 65536 },
        v3.safeParseCodeCollabV3DiffResponseForRequest
      );
      assert.equal(empty.status, 'ok');
      assert.equal(empty.details[0].base, null);
      assert.equal(empty.details[0].head.rawBytes, 0);
    }
    {
      const lines = Array.from({ length: 240 }, (_, i) => i + '-' + 'x'.repeat(512));
      fs.writeFileSync(absolute, lines.join('\n') + '\n');
      const request = { ...common, source: diff.source, path: relative, limit: 1 };
      const page = (params: Record<string, unknown>) =>
        checkedRpc('code-collab/v3-diff', params, v3.safeParseCodeCollabV3DiffResponseForRequest);
      let current = await page(request);
      const { comparisonId } = current;
      const additions: string[] = [];
      for (let index = 0; ; index++) {
        assert.ok(index < 10);
        assert.equal(current.status, 'ok');
        assert.equal(current.comparisonId, comparisonId);
        const { segments, nextCursor } = current.details[0].patch;
        assert.equal(segments.length, 1);
        const [segment] = segments;
        assert.equal(segment.segmentIndex, index);
        const body = await checkedRpc(
          'code-collab/v3-diff-read',
          {
            ...common,
            comparisonId,
            reads: [{ handle: segment.handle, offset: 0, length: segment.rawBytes }],
            acceptEncodings: ['raw'],
          },
          v3.safeParseCodeCollabV3DiffReadResponseForRequest
        );
        const bytes = decodeRaw(body.results[0].blocks);
        assert.equal(sha(bytes), segment.digest);
        for (const line of bytes.toString().split('\n')) {
          if (/^\+\d+-/.test(line)) additions.push(line.slice(1));
        }
        if (!nextCursor) {
          assert.ok(index > 0);
          break;
        }
        const continuation = { ...request, comparisonId, cursor: nextCursor };
        current = await page(continuation);
        assert.deepEqual(await page(continuation), current);
      }
      assert.deepEqual(additions, lines);
    }
    const legacy = await rpc('code-collab/list-dir', { sessionId, path: 'src' });
    assert.deepEqual(legacy.entries.map((row) => row.name).sort(), [...names, 'empty.ts'].sort());
  } finally {
    await daemon.stop();
  }
});
