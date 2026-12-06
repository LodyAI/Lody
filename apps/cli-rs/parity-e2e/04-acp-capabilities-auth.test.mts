import assert from 'node:assert/strict';
import test from 'node:test';
import {
  Flock,
  createMockAcpV2Script,
  localSessionControl,
  startDaemon,
  waitUntil,
} from './harness.mts';

test('04.1 machine/ping, machine/status, machine/dsh-providers, machine/acp-binary-status satisfy wire contracts', async () => {
  const daemon = await startDaemon();
  try {
    const mid = daemon.machineId;
    const wsId = daemon.workspaceId;

    const ping = await daemon.sessionControl({
      type: 'machine/ping',
      machineId: mid,
      workspaceId: wsId,
      requestId: 'ping-1',
    });
    assert.equal(ping.status, 200);
    assert.equal(localSessionControl.isLocalSessionControlResponse(ping.final), true, JSON.stringify(ping.final));
    assert.equal(ping.final.type, 'machine/ping_response');
    assert.equal(ping.final.success, true);

    const status = await daemon.sessionControl({
      type: 'machine/status',
      machineId: mid,
      workspaceId: wsId,
    });
    assert.equal(status.status, 200);
    assert.equal(localSessionControl.isLocalSessionControlResponse(status.final), true, JSON.stringify(status.final));
    assert.equal(status.final.type, 'machine/status_response');

    const dsh = await daemon.sessionControl({
      type: 'machine/dsh-providers',
      machineId: mid,
    });
    assert.equal(dsh.status, 200);
    assert.equal(localSessionControl.isLocalSessionControlResponse(dsh.final), true, JSON.stringify(dsh.final));
    assert.equal(dsh.final.type, 'machine/dsh-providers_response');

    const binStatus = await daemon.sessionControl({
      type: 'machine/acp-binary-status',
      machineId: mid,
      workspaceId: wsId,
      agentType: 'codex',
    });
    assert.equal(binStatus.status, 200);
    assert.equal(
      localSessionControl.isLocalSessionControlResponse(binStatus.final),
      true,
      JSON.stringify(binStatus.final)
    );
    assert.equal(binStatus.final.type, 'machine/acp-binary-status_response');
  } finally {
    await daemon.stop();
  }
});

test('04.2 machine/acp-capabilities-refresh & machine/acp-authenticate (V2 elicitation + per-model configOptions)', async () => {
  const daemon = await startDaemon();
  const dp = await daemon.connectDataPlane();
  try {
    const mid = daemon.machineId;
    const wsId = daemon.workspaceId;
    const mockV2Path = createMockAcpV2Script(daemon.tmpRoot);
    const mfDocId = `${wsId}:mf:${mid}`;
    const mfRoom = { scope: 'flock-doc' as const, flockDocId: mfDocId };
    await dp.join(wsId, 'peer-acp', mfRoom);

    const mfFlock = new Flock('peer-acp');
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
    dp.sendUpdate(wsId, 'peer-acp', mfRoom, { kind: 'flock-json', bundle: mfFlock.exportJson() });

    const dpCheck = await daemon.connectDataPlane();
    try {
      await waitUntil(async () => {
        const j = await dpCheck.join(wsId, 'peer-check-acp', mfRoom);
        const f = new Flock('peer-check-acp');
        if (j.payload?.bundle) f.importJson(j.payload.bundle);
        return Boolean(f.get(['agentConfig', 'cfg-parity-v2']));
      }, 'agentConfig persisted to machine flock');
    } finally {
      dpCheck.close();
    }

    const refresh = await daemon.sessionControl(
      {
        type: 'machine/acp-capabilities-refresh',
        machineId: mid,
        workspaceId: wsId,
        configId: 'cfg-parity-v2',
        force: true,
      },
      { stream: true }
    );
    assert.equal(refresh.status, 200);
    const refreshFinal = refresh.frames.find((f) => f.type === 'machine/acp-capabilities-refresh_response');
    assert.ok(refreshFinal, `missing refresh response: ${JSON.stringify(refresh.frames)}`);
    assert.equal(
      localSessionControl.isLocalSessionControlResponse(refreshFinal),
      true,
      JSON.stringify(refreshFinal)
    );
    assert.equal(refreshFinal.success, true, JSON.stringify(refreshFinal));
    assert.ok(refreshFinal.models.some((m: any) => m.modelId === 'v2-pro'));
    assert.ok(refreshFinal.configOptions.some((o: any) => o.id === 'reasoning_effort'));
    assert.ok(refreshFinal.configOptions.some((o: any) => o.id === 'fast-mode'));

    // Verify per-model capabilities persisted to machine flock
    await waitUntil(() => {
      const merged = new Flock('peer-verify-mf');
      for (const m of dp.messages) {
        if (m.type === 'update' && m.room?.flockDocId === mfDocId && m.payload?.kind === 'flock-json') {
          merged.importJson(m.payload.bundle);
        }
      }
      const cap = merged.get(['acpCapability', 'cfg-parity-v2']) as any;
      return cap?.models?.some((m: any) => m.modelId === 'v2-pro');
    }, 'acpCapability written to machine flock');

    // Interactive V2 auth/login + elicitation/create + submit-input
    let submitted = false;
    const progressFrames: any[] = [];
    const authRes = await daemon.sessionControl(
      {
        type: 'machine/acp-authenticate',
        machineId: mid,
        workspaceId: wsId,
        requestId: 'parity-auth-1',
        action: 'start',
        configId: 'cfg-parity-v2',
        methodId: 'token-v2',
      },
      {
        stream: true,
        onFrame: (frame) => {
          progressFrames.push(frame);
          if (
            frame?.type === 'machine/acp-authentication-progress' &&
            frame?.status === 'input-required' &&
            frame?.interactionId &&
            !submitted
          ) {
            submitted = true;
            void daemon.sessionControl({
              type: 'machine/acp-authenticate',
              machineId: mid,
              workspaceId: wsId,
              requestId: 'parity-auth-submit-1',
              action: 'submit-input',
              authenticationRequestId: 'parity-auth-1',
              interactionId: frame.interactionId,
              authenticationInput: JSON.stringify({ action: 'accept', content: { token: 'secret-ok' } }),
            });
          }
        },
      }
    );
    const authFinal = authRes.frames.find((f) => f.type === 'machine/acp-authenticate_response');
    assert.ok(authFinal, `missing auth response: ${JSON.stringify(authRes.frames)}`);
    assert.equal(
      localSessionControl.isLocalSessionControlResponse(authFinal),
      true,
      JSON.stringify(authFinal)
    );
    assert.equal(authFinal.success, true, JSON.stringify(authFinal));
    assert.equal(authFinal.disposition, 'authenticated');
    assert.ok(progressFrames.some((f) => f.status === 'input-required'));
  } finally {
    dp.close();
    await daemon.stop();
  }
});
