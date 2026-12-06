import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { Flock, startDaemon, waitUntil } from './harness.mts';

test('01.1 daemon publishes daemon.json, enforces auth on /healthz & /state, and drains cleanly on SIGTERM', async () => {
  const daemon = await startDaemon();
  try {
    assert.ok(daemon.runInfo.pid > 0, 'daemon pid must be positive');
    assert.ok(daemon.runInfo.token.length >= 16, 'daemon token must be non-empty');
    assert.ok(fs.existsSync(daemon.runInfo.socketPath), 'probe socket exists');
    assert.ok(fs.existsSync(daemon.runInfo.controlSocketPath), 'control socket exists');
    assert.ok(fs.existsSync(daemon.runInfo.dataPlaneSocketPath), 'data plane socket exists');

    const unauthHealth = await daemon.getHealthz(false);
    assert.equal(unauthHealth.status, 401, '/healthz must reject unauthenticated requests');

    const unauthState = await daemon.getState(false);
    assert.equal(unauthState.status, 401, '/state must reject unauthenticated requests');

    const health = await daemon.getHealthz(true);
    assert.equal(health.status, 200, '/healthz must return 200 with bearer token');
    assert.equal(health.json?.ok, true);

    const state = await daemon.getState(true);
    assert.equal(state.status, 200, '/state must return 200 with bearer token');
    const machineId = state.json?.machineId ?? state.json?.state?.machineId;
    assert.equal(machineId, daemon.machineId);
  } finally {
    const exit = await daemon.stop({ preserveTmp: true });
    try {
      assert.equal(exit.exitCode, 0, `expected clean exit 0 on SIGTERM, got ${JSON.stringify(exit)}`);
      assert.equal(
        fs.existsSync(path.join(daemon.dataDir, 'run', 'daemon.json')),
        false,
        'daemon.json should be cleaned up on shutdown'
      );
    } finally {
      fs.rmSync(daemon.tmpRoot, { recursive: true, force: true });
    }
  }
});

test('01.2 machineId and custom machine name in meta Flock are preserved across daemon restart', async () => {
  const tmpRoot = fs.mkdtempSync('/tmp/lp-');
  const homeDir = path.join(tmpRoot, 'h');
  const dataDir = path.join(tmpRoot, 'd');
  let firstMachineId = '';
  let workspaceId = '';

  const d1 = await startDaemon({ tmpRoot, homeDir, dataDir });
  try {
    firstMachineId = d1.machineId;
    workspaceId = d1.workspaceId;
    const dp = await d1.connectDataPlane();
    try {
      const joined = await dp.join(workspaceId, 'peer-rename', { scope: 'meta' });
      const meta = new Flock('peer-rename');
      if (joined.payload?.bundle) meta.importJson(joined.payload.bundle);
      const machineRoomId = `machine-${firstMachineId}`;
      meta.set(['m', machineRoomId, 'name'], 'Leon Custom MacBook');
      dp.sendUpdate(workspaceId, 'peer-rename', { scope: 'meta' }, {
        kind: 'flock-json',
        bundle: meta.exportJson(),
      });
      // Confirm another peer reads the renamed machine name before stopping
      const dpCheck = await d1.connectDataPlane();
      try {
        await waitUntil(async () => {
          const j = await dpCheck.join(workspaceId, 'peer-check', { scope: 'meta' });
          const f = new Flock('peer-check');
          if (j.payload?.bundle) f.importJson(j.payload.bundle);
          return f.get(['m', machineRoomId, 'name']) === 'Leon Custom MacBook';
        }, 'custom machine name persisted in meta flock');
      } finally {
        dpCheck.close();
      }
    } finally {
      dp.close();
    }
  } finally {
    await d1.stop({ preserveTmp: true });
  }

  const d2 = await startDaemon({ tmpRoot, homeDir, dataDir });
  try {
    assert.equal(d2.machineId, firstMachineId, 'machineId must persist across restarts');
    const dp2 = await d2.connectDataPlane();
    try {
      const joined2 = await dp2.join(workspaceId, 'peer-verify', { scope: 'meta' });
      const meta2 = new Flock('peer-verify');
      if (joined2.payload?.bundle) meta2.importJson(joined2.payload.bundle);
      const machineRoomId = `machine-${firstMachineId}`;
      assert.equal(
        meta2.get(['m', machineRoomId, 'name']),
        'Leon Custom MacBook',
        'daemon restart must preserve custom machine name instead of overwriting with hostname'
      );
    } finally {
      dp2.close();
    }
  } finally {
    await d2.stop();
  }
});
