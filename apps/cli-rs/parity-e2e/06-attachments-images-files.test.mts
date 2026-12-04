import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  Flock,
  LoroDoc,
  appendSessionUserTurn,
  createGitFixtureRepo,
  createMockAcpV2Script,
  createTinyPngBuffer,
  localSessionControl,
  startDaemon,
  waitUntil,
} from './harness.mts';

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
    dp.sendUpdate(wsId, 'peer-att1', { scope: 'meta' }, { kind: 'flock-json', bundle: meta.exportJson() });
    await dp.join(wsId, 'peer-att1', { scope: 'doc', docId: roomId });
    const pngBytes = createTinyPngBuffer();
    const pngPath = path.join(daemon.tmpRoot, 'input-image.png');
    fs.writeFileSync(pngPath, pngBytes);

    const txtPath = path.join(daemon.tmpRoot, 'notes.txt');
    fs.writeFileSync(txtPath, 'Parity file attachment content\n', 'utf8');

    // 1. session/image-prepare-local via base64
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
    assert.equal(localSessionControl.isLocalSessionControlResponse(prepB64.final), true, JSON.stringify(prepB64.final));
    assert.equal(prepB64.final.type, 'session/image-prepare-local_response');
    assert.equal(prepB64.final.success, true, JSON.stringify(prepB64.final));
    assert.equal(prepB64.final.image.imageId, imageId1);
    assert.equal(prepB64.final.image.transport, 'local');
    assert.equal(prepB64.final.image.sizeBytes, pngBytes.length);

    // 2. session/image-resolve-local resolves exact bytes on disk
    const resolved = await daemon.sessionControl({
      type: 'session/image-resolve-local',
      machineId: mid,
      workspaceId: wsId,
      sessionId: sid,
      image: prepB64.final.image,
    });
    assert.equal(resolved.status, 200);
    assert.equal(localSessionControl.isLocalSessionControlResponse(resolved.final), true, JSON.stringify(resolved.final));
    assert.equal(resolved.final.type, 'session/image-resolve-local_response');
    assert.equal(resolved.final.success, true, JSON.stringify(resolved.final));
    assert.ok(fs.existsSync(resolved.final.path), `resolved path missing: ${resolved.final.path}`);
    assert.deepEqual(fs.readFileSync(resolved.final.path), pngBytes);

    // 3. session/image-prepare-local via file path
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

    // 4. session/attachment-prepare (file & image)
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
    assert.equal(localSessionControl.isLocalSessionControlResponse(attFile.final), true, JSON.stringify(attFile.final));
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

    // 5. session/file-send-local
    const fileSend = await daemon.sessionControl({
      type: 'session/file-send-local',
      machineId: mid,
      workspaceId: wsId,
      sessionId: sid,
      paths: [txtPath],
    });
    assert.equal(fileSend.status, 200);
    assert.equal(localSessionControl.isLocalSessionControlResponse(fileSend.final), true, JSON.stringify(fileSend.final));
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
    const mockV2Path = createMockAcpV2Script(daemon.tmpRoot);
    const repoDir = createGitFixtureRepo(daemon.tmpRoot);

    const addRes = await daemon.projectControl({
      type: 'local-project/add',
      machineId: mid,
      rootPath: repoDir,
      workspace: wsId,
    });
    assert.equal(addRes.status, 200);
    const localProjectId = addRes.json.result.localProjectId as string;

    const mfRoom = { scope: 'flock-doc' as const, flockDocId: `${wsId}:mf:${mid}` };
    await dp.join(wsId, 'peer-att', mfRoom);
    const mfFlock = new Flock('peer-att');
    mfFlock.set(['agentConfig', 'cfg-parity-v2'], {
      id: 'cfg-parity-v2',
      machineId: mid,
      cliType: 'custom',
      agentType: 'mock-parity-v2',
      name: 'Mock Parity V2',
      description: 'Mock Parity V2 Agent',
      env: {},
      customAcp: { command: process.execPath, args: [mockV2Path] },
    });
    dp.sendUpdate(wsId, 'peer-att', mfRoom, { kind: 'flock-json', bundle: mfFlock.exportJson() });

    const dpCheck = await daemon.connectDataPlane();
    try {
      await waitUntil(async () => {
        const j = await dpCheck.join(wsId, 'peer-att-chk', mfRoom);
        const f = new Flock('peer-att-chk');
        if (j.payload?.bundle) f.importJson(j.payload.bundle);
        return Boolean(f.get(['agentConfig', 'cfg-parity-v2']));
      }, 'agentConfig persisted');
    } finally {
      dpCheck.close();
    }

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
      inputBlocks: [
        { type: 'text', text: 'Inspect attached screenshot' },
        imageBlock,
      ],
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
    dp.sendUpdate(wsId, 'peer-att', { scope: 'meta' }, { kind: 'flock-json', bundle: meta.exportJson() });

    const assistant = await waitUntil(
      () => {
        const merged = new LoroDoc();
        for (const m of dp.messages) {
          if (m.type === 'update' && m.room?.scope === 'doc' && m.room?.docId === roomId && m.payload?.dataBase64) {
            merged.import(Buffer.from(m.payload.dataBase64, 'base64'));
          }
        }
        const hist: any[] = (merged.toJSON() as any).history ?? [];
        return hist.find((h) => h.role === 'assistant' && h.userTurnId === turnId && h.finished === true) ?? null;
      },
      'assistant reply received for image prompt',
      25_000
    );
    const replyText = (assistant.items ?? [])
      .filter((i: any) => i.type === 'text')
      .map((i: any) => i.text)
      .join('');
    assert.ok(replyText.includes('images=1'), `expected ACP prompt to receive images=1, got: ${replyText}`);
  } finally {
    dp.close();
    await daemon.stop();
  }
});
