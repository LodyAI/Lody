import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  EphemeralStore,
  Flock,
  LoroDoc,
  REPO_ROOT,
  appendSessionUserTurn,
  createGitFixtureRepo,
  createMockAcpV2Script,
  machineMonitorShared,
  presenceShared,
  startDaemon,
  waitUntil,
} from './harness.mts';
import { startFakeCloudServer } from './fake-cloud.mts';

const streamsLoro = await import(
  path.join(REPO_ROOT, 'apps/cli/node_modules/@loro-dev/streams-crdt/dist/loro.js')
);
const streamsFlock = await import(
  path.join(REPO_ROOT, 'apps/cli/node_modules/@loro-dev/streams-crdt/dist/flock.js')
);

test('08.1 Cloud mode connects to remote Loro Streams without backend-profile.json: online presence, preserves cloud machine name, remote machine-monitor sampling & remote turn dispatch', async () => {
  const wsId = `ws-cloud-${crypto.randomUUID().slice(0, 8)}`;
  const userId = 'user-cloud-parity-1';
  const machineId = crypto.randomUUID();
  const cloudMachineName = 'Leon Studio MacBook (Cloud Preserved)';
  const cliToken = 'lody_cli_parity_cloud_token';

  const fakeCloud = await startFakeCloudServer({
    workspaceId: wsId,
    userId,
    cliToken,
  });

  const metaStreamUrl = `${fakeCloud.baseUrl}/ds/lody/${encodeURIComponent(`${wsId}:meta`)}`;
  const presenceStreamUrl = presenceShared.toLodyPresenceStreamUrl(metaStreamUrl);
  const monitorStreamUrl = machineMonitorShared.toLodyMachineMonitorStreamUrl(metaStreamUrl);
  const authFn = async () => 'parity-cloud-streams-token';

  let remoteMetaCrdt: any = null;
  let remoteMetaSub: any = null;
  let remotePresenceCrdt: any = null;
  let remotePresenceSub: any = null;
  let remoteMonitorCrdt: any = null;
  let remoteMonitorSub: any = null;
  let remoteMfCrdt: any = null;
  let remoteMfSub: any = null;
  let remoteSessCrdt: any = null;
  let remoteSessSub: any = null;
  let daemon: Awaited<ReturnType<typeof startDaemon>> | null = null;

  try {
    // Pre-seed remote cloud `meta` Flock with an existing custom machine name BEFORE the daemon boots!
    const remoteMetaFlock = new Flock('remote-peer-meta');
    remoteMetaCrdt = new streamsFlock.StreamsCrdt({
      streamUrl: metaStreamUrl,
      adapter: streamsFlock.createFlockAdapter(remoteMetaFlock),
      auth: authFn,
    });
    remoteMetaSub = await remoteMetaCrdt.join();
    const machineRoomId = `machine-${machineId}`;
    remoteMetaFlock.set(['e', machineRoomId], true);
    remoteMetaFlock.set(['m', machineRoomId, 'id'], machineId);
    remoteMetaFlock.set(['m', machineRoomId, 'name'], cloudMachineName);
    remoteMetaFlock.set(['m', machineRoomId, 'userId'], userId);
    await remoteMetaCrdt.syncBarrier?.();

    // Remote peer joins presence stream
    const remotePresenceStore = new EphemeralStore(presenceShared.LODY_PRESENCE_TTL_MS);
    remotePresenceCrdt = new streamsLoro.EphemeralStreamCrdt({
      streamUrl: presenceStreamUrl,
      adaptor: streamsLoro.EphemeralStoreAdaptor(remotePresenceStore),
      auth: authFn,
    });
    remotePresenceSub = await remotePresenceCrdt.join();

    // Remote peer joins machine-monitor stream
    const remoteMonitorStore = new EphemeralStore(machineMonitorShared.LODY_MACHINE_MONITOR_STATE_TTL_MS);
    remoteMonitorCrdt = new streamsLoro.EphemeralStreamCrdt({
      streamUrl: monitorStreamUrl,
      adaptor: streamsLoro.EphemeralStoreAdaptor(remoteMonitorStore),
      auth: authFn,
    });
    remoteMonitorSub = await remoteMonitorCrdt.join();

    daemon = await startDaemon({
      platform: 'cloud',
      extraEnv: {
        LODY_AUTH_URL: fakeCloud.baseUrl,
        LODY_AUTH_SITE_URL: fakeCloud.baseUrl,
        LODY_SERVER_URL: fakeCloud.baseUrl,
        LODY_LORO_STREAMS_WS_ENABLED: 'false',
      },
      beforeStart: ({ dataDir }) => {
        // Seed machine-id + credentials.json ONLY (explicitly NO backend-profile.json!)
        fs.writeFileSync(path.join(dataDir, 'machine-id'), `${machineId}\n`, 'utf8');
        fs.writeFileSync(
          path.join(dataDir, 'credentials.json'),
          JSON.stringify(
            {
              version: 3,
              token: cliToken,
              user: { id: userId, email: 'parity@lody.test', name: 'Parity Cloud User' },
              machine: { machineId, machineName: cloudMachineName },
              createdAt: new Date().toISOString(),
            },
            null,
            2
          ),
          'utf8'
        );
      },
    });

    assert.equal(daemon.machineId, machineId, 'daemon must honor persisted cloud machineId');

    // Assertion 1 (Bug #1): Remote peer sees this machine ONLINE in remote Cloud Presence!
    await waitUntil(() => {
      const parsed = presenceShared.parseLodyPresenceStates(remotePresenceStore.getAllStates());
      const onlineIds = presenceShared.collectOnlineMachineIdsFromPresence(parsed, Date.now());
      return onlineIds.has(machineId);
    }, 'remote peer sees cloud daemon ONLINE in remote presence stream', 20_000);

    // Assertion 2 (Bug #2): Remote peer renames machine in remote `meta` Flock -> syncs to daemon ->
    // restart daemon -> renamed cloud machine name is PRESERVED (not overwritten with hostname/IP)!
    await waitUntil(
      () => remoteMetaFlock.get(['m', machineRoomId, 'id']) === machineId,
      'remote meta flock synced with daemon initial registration'
    );
    remoteMetaFlock.set(['m', machineRoomId, 'name'], cloudMachineName);
    await waitUntil(async () => {
      const dp = await daemon!.connectDataPlane();
      try {
        const joined = await dp.join(wsId, 'peer-chk-name', { scope: 'meta' });
        const f = new Flock('peer-chk-name');
        if (joined.payload?.bundle) f.importJson(joined.payload.bundle);
        return f.get(['m', machineRoomId, 'name']) === cloudMachineName;
      } finally {
        dp.close();
      }
    }, 'remote rename synced into daemon local meta flock', 15_000);

    const savedTmp = daemon.tmpRoot;
    const savedHome = daemon.homeDir;
    const savedData = daemon.dataDir;
    await daemon.stop({ preserveTmp: true });

    const reqCountBeforeRestart = fakeCloud.requests.length;
    daemon = await startDaemon({
      platform: 'cloud',
      tmpRoot: savedTmp,
      homeDir: savedHome,
      dataDir: savedData,
      extraEnv: {
        LODY_AUTH_URL: fakeCloud.baseUrl,
        LODY_AUTH_SITE_URL: fakeCloud.baseUrl,
        LODY_SERVER_URL: fakeCloud.baseUrl,
        LODY_LORO_STREAMS_WS_ENABLED: 'false',
      },
    });
    assert.equal(daemon.machineId, machineId, 'daemon must preserve machineId across cloud restart');

    await waitUntil(() => {
      const recent = fakeCloud.requests.slice(reqCountBeforeRestart);
      return (
        recent.some((r) => r.method === 'POST' && r.url.includes('ephemeral=presence')) &&
        recent.some((r) => r.method === 'GET' && r.url.includes('ephemeral=machine-monitor'))
      );
    }, 'restarted cloud daemon connected to remote presence and machine-monitor', 20_000);

    assert.equal(
      remoteMetaFlock.get(['m', machineRoomId, 'name']),
      cloudMachineName,
      `cloud machine name was overwritten after restart! got: ${String(remoteMetaFlock.get(['m', machineRoomId, 'name']))}`
    );

    // Assertion 3 (Bug #3): Remote peer publishes observer lease on remote machine-monitor stream -> receives live MachineMonitorSnapshot!
    const obsKey = machineMonitorShared.getMachineMonitorObserverKey(machineId, 'remote-obs-1');
    const nowMs = Date.now();
    remoteMonitorStore.set(obsKey, {
      kind: 'observer',
      protocolVersion: 1,
      machineId,
      observerId: 'remote-obs-1',
      updatedAtMs: nowMs,
      expiresAtMs: nowMs + 60_000,
      forceSampleAtMs: nowMs,
    });

    const snapshot = await waitUntil(() => {
      const parsed = machineMonitorShared.parseMachineMonitorStates(remoteMonitorStore.getAllStates());
      return (
        (Object.values(parsed).find(
          (s: any) => s?.kind === 'snapshot' && s.machineId === machineId
        ) as any) ?? null
      );
    }, 'remote peer receives live MachineMonitorSnapshot over remote Loro Streams', 20_000);
    assert.equal(snapshot.machineId, machineId);
    assert.equal(snapshot.protocolVersion, 1);
    assert.ok(snapshot.cpuLogicalCores >= 1, `expected cpuLogicalCores >= 1, got: ${JSON.stringify(snapshot)}`);
    assert.ok(snapshot.effectiveMemoryBytes > 0, `expected effectiveMemoryBytes > 0, got: ${JSON.stringify(snapshot)}`);

    // Assertion 4: Remote peer dispatches a session turn purely over remote Loro Streams and receives the assistant reply!
    const mockV2Path = createMockAcpV2Script(daemon.tmpRoot);
    const repoDir = createGitFixtureRepo(daemon.tmpRoot);
    const addRes = await daemon.projectControl({
      type: 'local-project/add',
      machineId,
      rootPath: repoDir,
      workspace: wsId,
    });
    assert.equal(addRes.status, 200, JSON.stringify(addRes.json));
    const localProjectId = addRes.json.result.localProjectId as string;

    const mfStreamUrl = `${fakeCloud.baseUrl}/ds/lody/${encodeURIComponent(`${wsId}:mf:${machineId}`)}`;
    const remoteMfFlock = new Flock('remote-peer-mf');
    remoteMfCrdt = new streamsFlock.StreamsCrdt({
      streamUrl: mfStreamUrl,
      adapter: streamsFlock.createFlockAdapter(remoteMfFlock),
      auth: authFn,
    });
    remoteMfSub = await remoteMfCrdt.join();
    remoteMfFlock.set(['agentConfig', 'cfg-cloud-v2'], {
      id: 'cfg-cloud-v2',
      machineId,
      cliType: 'custom',
      agentType: 'mock-parity-v2',
      name: 'Cloud Mock V2',
      description: 'Cloud Mock V2 Agent',
      env: {},
      customAcp: { command: process.execPath, args: [mockV2Path] },
    });
    await remoteMfCrdt.syncBarrier?.();

    const sid = crypto.randomUUID();
    const roomId = `session-${sid}`;
    const sessStreamUrl = `${fakeCloud.baseUrl}/ds/lody/${encodeURIComponent(`${wsId}:s:${sid}`)}`;
    const remoteSessDoc = new LoroDoc();
    remoteSessCrdt = new streamsLoro.StreamsCrdt({
      streamUrl: sessStreamUrl,
      adapter: streamsLoro.createLoroDocAdapter(remoteSessDoc),
      auth: authFn,
    });
    remoteSessSub = await remoteSessCrdt.join();
    appendSessionUserTurn(remoteSessDoc, sid, 'cloud-turn-1', 'Hello from Remote Cloud Peer', {
      userId,
      modelId: 'v2-pro',
      modeId: 'agent',
      configOptionValues: { reasoning_effort: 'high', 'fast-mode': 'fast' },
    });
    await remoteSessCrdt.syncBarrier?.();

    remoteMetaFlock.set(['e', roomId], true);
    remoteMetaFlock.set(['m', roomId, 'id'], sid);
    remoteMetaFlock.set(['m', roomId, 'machineId'], machineId);
    remoteMetaFlock.set(['m', roomId, 'userId'], userId);
    remoteMetaFlock.set(['m', roomId, 'cliType'], 'custom');
    remoteMetaFlock.set(['m', roomId, 'agentType'], 'mock-parity-v2');
    remoteMetaFlock.set(['m', roomId, 'agentConfigId'], 'cfg-cloud-v2');
    remoteMetaFlock.set(['m', roomId, 'isArchived'], false);
    remoteMetaFlock.set(['m', roomId, 'createdAt'], new Date().toISOString());
    remoteMetaFlock.set(['m', roomId, 'status'], { type: 'initializing' });
    remoteMetaFlock.set(['m', roomId, 'historyBackend'], 'loro');
    remoteMetaFlock.set(['m', roomId, 'latestUserMsgId'], 'cloud-turn-1');
    remoteMetaFlock.set(['m', roomId, 'project'], {
      type: 'local',
      id: localProjectId,
      name: 'cloud-repo',
      path: repoDir,
    });
    await remoteMetaCrdt.syncBarrier?.();

    const cloudReply = await waitUntil(() => {
      const hist: any[] = (remoteSessDoc.toJSON() as any).history ?? [];
      return hist.find((h) => h.role === 'assistant' && h.userTurnId === 'cloud-turn-1' && h.finished === true) ?? null;
    }, 'remote peer receives finished assistant reply via remote Loro Streams', 25_000);
    const replyText = (cloudReply.items ?? [])
      .filter((i: any) => i.type === 'text')
      .map((i: any) => i.text)
      .join('');
    assert.ok(
      replyText.includes('Hello from Remote Cloud Peer') && replyText.includes('effort=high'),
      `unexpected remote cloud reply: ${replyText}`
    );
  } finally {
    remoteSessSub?.unsubscribe?.();
    await remoteSessCrdt?.close?.().catch?.(() => {});
    remoteMfSub?.unsubscribe?.();
    await remoteMfCrdt?.close?.().catch?.(() => {});
    remoteMonitorSub?.unsubscribe?.();
    await remoteMonitorCrdt?.close?.().catch?.(() => {});
    remotePresenceSub?.unsubscribe?.();
    await remotePresenceCrdt?.close?.().catch?.(() => {});
    remoteMetaSub?.unsubscribe?.();
    await remoteMetaCrdt?.close?.().catch?.(() => {});
    if (daemon) await daemon.stop();
    await fakeCloud.close();
  }
});
