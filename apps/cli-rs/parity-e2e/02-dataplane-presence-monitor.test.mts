import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EphemeralStore,
  Flock,
  LoroDoc,
  localDataPlane,
  machineMonitorShared,
  presenceShared,
  startDaemon,
  waitUntil,
} from './harness.mts';

test('02.1 Data Plane syncs LoroDoc & Flock deltas across peers and catches up cold peers', async () => {
  const daemon = await startDaemon();
  const dpA = await daemon.connectDataPlane();
  const dpB = await daemon.connectDataPlane();
  const dpC = await daemon.connectDataPlane();
  try {
    const wsId = daemon.workspaceId;
    const room = { scope: 'doc' as const, docId: 'session-parity-sync-1' };
    await dpA.join(wsId, 'peer-A', room);
    await dpB.join(wsId, 'peer-B', room);

    const docA = new LoroDoc();
    docA.getText('content').insert(0, 'Parity sync payload!');
    docA.commit();
    dpA.sendUpdate(wsId, 'peer-A', room, {
      kind: 'doc-update',
      dataBase64: Buffer.from(docA.export({ mode: 'update' })).toString('base64'),
    });

    const updB = await waitUntil(
      () =>
        dpB.messages.find(
          (m) => m.type === 'update' && m.room?.docId === room.docId && m.payload?.kind === 'doc-update'
        ),
      'peer-B receives doc-update'
    );
    const parsedFrame = localDataPlane.LocalLoroDataPlaneServerMessageSchema.safeParse(updB);
    assert.equal(parsedFrame.success, true, 'server update frame must satisfy LocalLoroDataPlaneServerMessageSchema');

    const docB = new LoroDoc();
    docB.import(Buffer.from(updB.payload.dataBase64, 'base64'));
    assert.equal(docB.getText('content').toString(), 'Parity sync payload!');

    const joinedC = await dpC.join(wsId, 'peer-C', room);
    const docC = new LoroDoc();
    if (joinedC.payload?.dataBase64) {
      docC.import(Buffer.from(joinedC.payload.dataBase64, 'base64'));
    }
    assert.equal(docC.getText('content').toString(), 'Parity sync payload!', 'cold peer-C must catch up');

    const mfRoom = { scope: 'flock-doc' as const, flockDocId: `${wsId}:mf:${daemon.machineId}` };
    await dpA.join(wsId, 'peer-A', mfRoom);
    await dpB.join(wsId, 'peer-B', mfRoom);
    const flockA = new Flock('peer-A');
    flockA.set(['testKey', 'k1'], { hello: 'flock-parity' });
    dpA.sendUpdate(wsId, 'peer-A', mfRoom, { kind: 'flock-json', bundle: flockA.exportJson() });

    const flockUpdB = await waitUntil(
      () =>
        dpB.messages.find(
          (m) =>
            m.type === 'update' &&
            m.room?.flockDocId === mfRoom.flockDocId &&
            m.payload?.kind === 'flock-json'
        ),
      'peer-B receives flock-json update'
    );
    const flockB = new Flock('peer-B');
    flockB.importJson(flockUpdB.payload.bundle);
    assert.deepEqual(flockB.get(['testKey', 'k1']), { hello: 'flock-parity' });
  } finally {
    dpA.close();
    dpB.close();
    dpC.close();
    await daemon.stop();
  }
});

test('02.2 Data Plane registers local machine in meta Flock and broadcasts valid online EphemeralStore presence', async () => {
  const daemon = await startDaemon();
  const dp = await daemon.connectDataPlane();
  try {
    const wsId = daemon.workspaceId;
    const joined = await dp.join(wsId, 'peer-presence', { scope: 'meta' });
    const meta = new Flock('peer-presence');
    if (joined.payload?.bundle) meta.importJson(joined.payload.bundle);
    const machineRoomId = `machine-${daemon.machineId}`;
    assert.equal(meta.get(['e', machineRoomId]), true, 'machine existence row in meta flock');
    assert.equal(meta.get(['m', machineRoomId, 'id']), daemon.machineId);

    const presenceMsg = await waitUntil(
      () => dp.messages.find((m) => m.type === 'presence' && m.workspaceId === wsId && typeof m.dataBase64 === 'string'),
      'daemon broadcasts presence frame'
    );
    const store = new EphemeralStore(presenceShared.LODY_PRESENCE_TTL_MS);
    store.apply(Buffer.from(presenceMsg.dataBase64!, 'base64'));
    const parsed = presenceShared.parseLodyPresenceStates(store.getAllStates());
    const onlineIds = presenceShared.collectOnlineMachineIdsFromPresence(parsed, Date.now());
    assert.ok(onlineIds.has(daemon.machineId), `expected machine ${daemon.machineId} to be online in presence`);
  } finally {
    dp.close();
    await daemon.stop();
  }
});

test('02.3 Data Plane machine-monitor observer lease triggers live MachineMonitorSnapshot resource sampling', async () => {
  const daemon = await startDaemon();
  const dp = await daemon.connectDataPlane();
  try {
    const wsId = daemon.workspaceId;
    await dp.join(wsId, 'peer-monitor', { scope: 'meta' });

    const observerStore = new EphemeralStore(machineMonitorShared.LODY_MACHINE_MONITOR_STATE_TTL_MS);
    const nowMs = Date.now();
    const obsKey = machineMonitorShared.getMachineMonitorObserverKey(daemon.machineId, 'obs-parity-1');
    observerStore.set(obsKey, {
      kind: 'observer',
      protocolVersion: 1,
      machineId: daemon.machineId,
      observerId: 'obs-parity-1',
      updatedAtMs: nowMs,
      expiresAtMs: nowMs + 30_000,
      forceSampleAtMs: nowMs,
    });
    const encoded = Buffer.from(observerStore.encodeAll()).toString('base64');
    dp.sendMachineMonitor(wsId, 'peer-monitor', encoded);

    const snapshot = await waitUntil(() => {
      const store = new EphemeralStore(machineMonitorShared.LODY_MACHINE_MONITOR_STATE_TTL_MS);
      for (const m of dp.messages) {
        if (m.type === 'machine-monitor' && m.workspaceId === wsId && typeof m.dataBase64 === 'string') {
          try {
            store.apply(Buffer.from(m.dataBase64, 'base64'));
          } catch {}
        }
      }
      const states = machineMonitorShared.parseMachineMonitorStates(store.getAllStates());
      return Object.values(states).find(
        (s: any) => s.kind === 'snapshot' && s.machineId === daemon.machineId
      ) as any;
    }, 'live MachineMonitorSnapshot from daemon', 15_000);

    assert.equal(snapshot.protocolVersion, 1);
    assert.ok(snapshot.cpuLogicalCores >= 1, 'cpuLogicalCores must be >= 1');
    assert.ok(snapshot.effectiveMemoryBytes > 0, 'effectiveMemoryBytes must be > 0');
    assert.ok(snapshot.cliControlPlane && typeof snapshot.cliControlPlane.memoryKind === 'string');
    assert.ok(Array.isArray(snapshot.sessions));
  } finally {
    dp.close();
    await daemon.stop();
  }
});
