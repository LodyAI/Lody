import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  Flock,
  LoroDoc,
  REPO_ROOT,
  appendSessionUserTurn,
  cliReq,
  createGitFixtureRepo,
  getFreePort,
  getParityTarget,
  resolveRustBinary,
  sleep,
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
const LoroStreamsCrdt = streamsLoro.StreamsCrdt;
const createLoroDocAdapter = streamsLoro.createLoroDocAdapter;
const FlockStreamsCrdt = streamsFlock.StreamsCrdt;
const createFlockAdapter = streamsFlock.createFlockAdapter;

function resolveRrBinary(): { bin: string | null; explicitMissing: string | null } {
  const explicit = process.env.LODY_RR_BIN?.trim();
  if (explicit) {
    return fs.existsSync(explicit)
      ? { bin: explicit, explicitMissing: null }
      : { bin: null, explicitMissing: explicit };
  }
  const probe = spawnSync('which', ['rr'], { encoding: 'utf8' });
  const candidate = probe.status === 0 ? probe.stdout.trim() : '';
  if (candidate && fs.existsSync(candidate)) {
    return { bin: candidate, explicitMissing: null };
  }
  return { bin: null, explicitMissing: null };
}

const OFFLINE_NODE_RUNTIME_SHAS: Record<string, string> = {
  'linux:arm64': '439e9c438acdf6a6ffe47418da709153d66c4bed812e30a473faacb107dd2791',
  'linux:x64': '5848553868b402d3fabb5b09270649977780a390f832155721025a08b5104455',
  'darwin:arm64': 'd38bd5e5a2ddce6bbb5ce45e46e208337da4d51fffe611e567fd32073d6439f6',
  'darwin:x64': '525c9b29bb0263d687de60a4cec0e2a6db876a8eb032369e5795eca71e7c358e',
  'win32:arm64': 'a9427139595156ef484e1fb08957676e09d4232368dd1743a2a9f93f3d241b14',
  'win32:x64': 'dcc60d59a0746999f99064a01c020445d54d84228c691cdbf25b49ac3b59150a',
};

function seedOfflineNodeRuntimeFixture(dataDir: string): void {
  const sha = OFFLINE_NODE_RUNTIME_SHAS[`${process.platform}:${process.arch}`];
  if (!sha) return;
  const runtimeDir = path.join(dataDir, 'runtimes', 'node', sha);
  const nodeBin =
    process.platform === 'win32'
      ? path.join(runtimeDir, 'node.exe')
      : path.join(runtimeDir, 'bin', 'node');
  const npxScript =
    process.platform === 'win32'
      ? path.join(runtimeDir, 'node_modules', 'npm', 'bin', 'npx-cli.js')
      : path.join(runtimeDir, 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js');
  fs.mkdirSync(path.dirname(nodeBin), { recursive: true });
  fs.mkdirSync(path.dirname(npxScript), { recursive: true });
  if (!fs.existsSync(nodeBin)) {
    if (process.platform === 'win32') {
      fs.copyFileSync(process.execPath, nodeBin);
    } else {
      try {
        fs.symlinkSync(process.execPath, nodeBin);
      } catch {
        fs.writeFileSync(nodeBin, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
      }
    }
  }
  fs.writeFileSync(npxScript, '// offline test npx-cli stub\n');
  fs.writeFileSync(path.join(runtimeDir, '.lody-ready'), `${sha}\n`);
}

function readDaemonDoctorJson(dataDir: string, homeDir: string, platform: 'local' | 'cloud'): any {
  const rustLody = resolveRustBinary('lody');
  const out = execFileSync(rustLody, ['doctor', '--daemon', '--json'], {
    cwd: REPO_ROOT,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: homeDir,
      LODY_DATA_DIR: dataDir,
      LODY_PLATFORM: platform,
    },
    encoding: 'utf8',
  });
  return JSON.parse(out);
}

test('09.1 Selfhost local Riverrun (rr) + control proxy + scripted ACP + 401 refresh + doctor + clean shutdown', async (t) => {
  const { bin: rrBin, explicitMissing } = resolveRrBinary();
  if (explicitMissing) {
    assert.fail(`LODY_RR_BIN does not exist: ${explicitMissing}`);
  }
  if (!rrBin) {
    t.skip('LODY_RR_BIN is unset and rr is not on PATH; skipping live Riverrun selfhost sub-block');
    return;
  }

  const target = getParityTarget();
  const scriptedAcpBin = resolveRustBinary('lody-scripted-acp');
  assert.ok(fs.existsSync(scriptedAcpBin), `lody-scripted-acp missing at ${scriptedAcpBin}`);

  const rrPort = await getFreePort();
  const rrOrigin = `http://127.0.0.1:${rrPort}`;
  let rrStdout = '';
  let rrStderr = '';
  const rrChild = spawn(rrBin, ['serve', '-l', `127.0.0.1:${rrPort}`], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  rrChild.stdout?.on('data', (d) => {
    rrStdout += d.toString('utf8');
  });
  rrChild.stderr?.on('data', (d) => {
    rrStderr += d.toString('utf8');
  });

  const wsId = `ws-rr-${crypto.randomUUID().slice(0, 8)}`;
  const userId = 'u-rr-owner';
  const machineId = crypto.randomUUID();
  const cliToken = 'rr-cli-tok-1';
  let blockTodayWrites = false;
  let armOne401 = false;
  let rejected401Count = 0;

  let fakeCloud: Awaited<ReturnType<typeof startFakeCloudServer>> | null = null;
  let daemon: Awaited<ReturnType<typeof startDaemon>> | null = null;
  let remoteMetaCrdt: any = null;
  let remoteMfCrdt: any = null;
  let remoteSessCrdt: any = null;
  let preservedTmpRoot: string | null = null;

  try {
    await waitUntil(
      async () => {
        try {
          const res = await fetch(`${rrOrigin}/readyz/node`);
          return res.status === 200;
        } catch {
          return false;
        }
      },
      'rr /readyz/node',
      15_000,
      50
    );

    fakeCloud = await startFakeCloudServer({
      workspaceId: wsId,
      userId,
      cliToken,
      durableStreamsUpstreamUrl: rrOrigin,
      hooks: {
        convex: (name, args: any) =>
          name === 'github:listWorkspaceRepositoriesForCliToken' &&
          args.workspaceId === wsId &&
          args.requesterUserId === userId &&
          args.enabledOnly === true
            ? {
                valid: true,
                repositories: [
                  {
                    id: 1,
                    name: 'Example',
                    fullName: 'Fixture/Example',
                    private: false,
                    defaultBranch: 'main',
                  },
                ],
              }
            : undefined,
      },
      onAuthorizeDsRequest: ({ authorization, method, url }) => {
        if (
          blockTodayWrites &&
          method === 'POST' &&
          url.includes(encodeURIComponent(`${wsId}:td:`))
        )
          return 'unavailable';
        if (armOne401 && authorization === 'Bearer parity-cloud-streams-token') {
          armOne401 = false;
          rejected401Count += 1;
          return 'unauthorized';
        }
        return 'allow';
      },
    });

    const remoteAuth = async () => 'remote-test-token';
    const ensureRrStream = async (streamUrl: string) => {
      const resp = await fetch(streamUrl, {
        method: 'PUT',
        headers: {
          'content-type': 'application/octet-stream',
          authorization: 'Bearer remote-test-token',
        },
      });
      assert.ok(
        resp.status === 200 || resp.status === 201 || resp.status === 409,
        `PUT ${streamUrl} failed: ${resp.status}`
      );
    };
    const remoteMetaFlock = new Flock('remote-rr-meta');
    const remoteMetaUrl = `${fakeCloud.baseUrl}/ds/lody/${encodeURIComponent(`${wsId}:meta`)}`;
    await ensureRrStream(remoteMetaUrl);
    remoteMetaCrdt = new FlockStreamsCrdt({
      streamUrl: remoteMetaUrl,
      adapter: createFlockAdapter(remoteMetaFlock),
      auth: remoteAuth,
    });
    await remoteMetaCrdt.join();
    const machineRoomId = `machine-${machineId}`;
    remoteMetaFlock.set(['e', machineRoomId], true);
    remoteMetaFlock.set(['m', machineRoomId, 'id'], machineId);
    remoteMetaFlock.set(['m', machineRoomId, 'name'], 'SelfhostRrMachine');
    remoteMetaFlock.set(['m', machineRoomId, 'userId'], userId);
    await remoteMetaCrdt.syncBarrier?.();

    const tmpRoot = fs.mkdtempSync('/tmp/lp-');
    preservedTmpRoot = tmpRoot;
    const repoDir = createGitFixtureRepo(tmpRoot);
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    git(repoDir, 'checkout', '-q', 'feature/parity');
    git(
      repoDir,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-m',
      'feature only'
    );
    git(repoDir, 'checkout', '-q', 'main');
    const acpEventLog = path.join(tmpRoot, 'scripted-acp.events.jsonl');
    const remoteMfFlock = new Flock('remote-rr-mf');
    const remoteMfUrl = `${fakeCloud.baseUrl}/ds/lody/${encodeURIComponent(`${wsId}:mf:${machineId}`)}`;
    await ensureRrStream(remoteMfUrl);
    remoteMfCrdt = new FlockStreamsCrdt({
      streamUrl: remoteMfUrl,
      adapter: createFlockAdapter(remoteMfFlock),
      auth: remoteAuth,
    });
    await remoteMfCrdt.join();
    const agentType = 'scripted-acp-rr';
    remoteMfFlock.set(['agentConfig', 'cfg-rr-scripted'], {
      id: 'cfg-rr-scripted',
      machineId,
      cliType: 'custom',
      agentType,
      name: 'Scripted ACP RR',
      env: {},
      customAcp: {
        command: scriptedAcpBin,
        args: ['--event-log', acpEventLog],
      },
    });
    await remoteMfCrdt.syncBarrier?.();

    daemon = await startDaemon({
      tmpRoot,
      target,
      platform: 'cloud',
      extraEnv: {
        LODY_AUTH_URL: fakeCloud.baseUrl,
        LODY_AUTH_SITE_URL: fakeCloud.baseUrl,
        LODY_RUNTIME_BASE_URL: fakeCloud.baseUrl,
        LODY_SERVER_URL: fakeCloud.baseUrl,
        LODY_LORO_STREAMS_WS_ENABLED: 'false',
      },
      beforeStart: ({ dataDir, homeDir }) => {
        git(
          homeDir,
          'config',
          '--file',
          '.gitconfig',
          'url.' + repoDir + '.insteadOf',
          'https://github.com/fixture/example.git'
        );
        git(homeDir, 'config', '--file', '.gitconfig', 'protocol.https.allow', 'never');
        fs.writeFileSync(path.join(dataDir, 'machine-id'), `${machineId}\n`);
        seedOfflineNodeRuntimeFixture(dataDir);
        fs.writeFileSync(
          path.join(dataDir, 'credentials.json'),
          JSON.stringify({
            version: 3,
            token: cliToken,
            user: { id: userId, email: 'rr@lody.test', name: 'RR User' },
            machine: { machineId, machineName: 'LocalOverrideIgnored' },
            createdAt: new Date().toISOString(),
          })
        );
      },
    });
    preservedTmpRoot = daemon.tmpRoot;

    await waitUntil(
      () =>
        fakeCloud!.requests.some(
          (r) => r.convexPath && r.convexPath.includes('upsertMachineRegistrationFromCliToken')
        ),
      'cloud machine registration',
      15_000
    );

    const encodedMetaId = encodeURIComponent(`${wsId}:meta`);
    await waitUntil(
      () =>
        fakeCloud!.requests.some(
          (r) =>
            r.proxiedToRr &&
            r.url.includes(encodedMetaId) &&
            (r.method === 'POST' || r.method === 'PUT')
        ) && remoteMetaFlock.get(['m', machineRoomId, 'cliVersion']),
      'meta synced via real rr',
      15_000
    );
    assert.equal(remoteMetaFlock.get(['m', machineRoomId, 'name']), 'SelfhostRrMachine');

    const addProjectRes = await daemon.projectControl({
      type: 'local-project/add',
      machineId,
      rootPath: repoDir,
      workspace: wsId,
    });
    assert.equal(addProjectRes.json?.ok, true);
    const localProjectId = addProjectRes.json.result.localProjectId;
    assert.ok(localProjectId);

    const sid = crypto.randomUUID();
    const roomId = `session-${sid}`;
    const remoteSessDoc = new LoroDoc();
    const remoteSessUrl = `${fakeCloud.baseUrl}/ds/lody/${encodeURIComponent(`${wsId}:s:${sid}`)}`;
    await ensureRrStream(remoteSessUrl);
    remoteSessCrdt = new LoroStreamsCrdt({
      streamUrl: remoteSessUrl,
      adapter: createLoroDocAdapter(remoteSessDoc),
      auth: remoteAuth,
    });
    await remoteSessCrdt.join();

    const turn1Id = 'rr-turn-perm-1';
    appendSessionUserTurn(
      remoteSessDoc,
      sid,
      turn1Id,
      'Approve edit [SCRIPTED:PERMISSION:Edit scripted.txt]',
      { userId, agentType }
    );
    await remoteSessCrdt.syncBarrier?.();

    remoteMetaFlock.set(['e', roomId], true);
    remoteMetaFlock.set(['m', roomId, 'id'], sid);
    remoteMetaFlock.set(['m', roomId, 'machineId'], machineId);
    remoteMetaFlock.set(['m', roomId, 'userId'], userId);
    remoteMetaFlock.set(['m', roomId, 'cliType'], 'custom');
    remoteMetaFlock.set(['m', roomId, 'agentType'], agentType);
    remoteMetaFlock.set(['m', roomId, 'agentConfigId'], 'cfg-rr-scripted');
    remoteMetaFlock.set(['m', roomId, 'isArchived'], false);
    remoteMetaFlock.set(['m', roomId, 'createdAt'], new Date().toISOString());
    remoteMetaFlock.set(['m', roomId, 'status'], { type: 'initializing' });
    remoteMetaFlock.set(['m', roomId, 'historyBackend'], 'loro');
    remoteMetaFlock.set(['m', roomId, 'latestUserMsgId'], turn1Id);
    remoteMetaFlock.set(['m', roomId, 'project'], {
      type: 'local',
      id: localProjectId,
      name: 'rr-repo',
      path: repoDir,
    });
    await remoteMetaCrdt.syncBarrier?.();

    const permMatch = await waitUntil(
      () => {
        const json = remoteSessDoc.toJSON() as any;
        const hist: any[] = Array.isArray(json.history) ? json.history : [];
        const asst = hist.find((h) => h.role === 'assistant' && h.userTurnId === turn1Id);
        const tc = asst?.items?.find(
          (i: any) => i.type === 'tool_call' && i.permissionRequest && !i.permissionRequest.outcome
        );
        return tc ? { asstIdx: hist.indexOf(asst), itemIdx: asst.items.indexOf(tc) } : null;
      },
      'pending permissionRequest synced through rr',
      20_000
    );

    const histList = remoteSessDoc.getList('history');
    const asstMap = histList.get(permMatch.asstIdx) as any;
    const itemsList = asstMap.get('items');
    const tcMap = itemsList.get(permMatch.itemIdx);
    const existingPerm = tcMap.get('permissionRequest');
    const existingObj =
      typeof existingPerm?.toJSON === 'function' ? existingPerm.toJSON() : existingPerm;
    tcMap.set('permissionRequest', {
      ...existingObj,
      outcome: { outcome: 'selected', optionId: 'allow-once' },
    });
    remoteSessDoc.commit();
    await remoteSessCrdt.syncBarrier?.();

    const turn1Done = await waitUntil(
      () => {
        const json = remoteSessDoc.toJSON() as any;
        const hist: any[] = Array.isArray(json.history) ? json.history : [];
        return (
          hist.find(
            (h) => h.role === 'assistant' && h.userTurnId === turn1Id && h.finished === true
          ) ?? null
        );
      },
      'turn 1 completes after permission approval via rr',
      20_000
    );

    if (target === 'rust') {
      const host = daemon;
      const date = '2026-12-15';
      const callMcp = async (name: string, args: Record<string, unknown>) => {
        const response = await host.requestUds(
          host.runInfo.controlSocketPath,
          'POST',
          '/mcp-control',
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name,
              arguments: args,
            },
          },
          {
            'x-lody-local-token': host.runInfo.token,
            'x-lody-local-control': '1',
            'x-lody-mcp-session-id': sid,
            'x-lody-mcp-workspace-id': wsId,
            'x-lody-mcp-machine-id': machineId,
            'x-lody-mcp-workdir-b64': Buffer.from(host.tmpRoot).toString('base64url'),
          },
          { timeoutMs: 15000 }
        );
        assert.equal(response.status, 200);
        const result = JSON.parse(response.json.result.content[0].text);
        assert.ok(!response.json.result.isError, result.code);
        return result;
      };
      const stateRes = await host.getState();
      const hasPreviewWorker =
        fs.existsSync(
          path.join(path.dirname(resolveRustBinary('lody')), 'lody-preview-worker.mjs')
        ) || stateRes.json?.webPreview === true;
      if (hasPreviewWorker) {
        await waitUntil(
          () =>
            (remoteMetaFlock.get(['m', machineRoomId, 'protocolCapabilities']) as any)
              ?.previewControl === 2,
          'worker advertises previewControl v2 via rr',
          10000
        );
        const http = await import('node:http');
        const server = http.createServer((_req, res) => {
          res.setHeader('content-type', 'text/html');
          res.end('<html><body>rr-preview-ready</body></html>');
        });
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        try {
          const port = (server.address() as import('node:net').AddressInfo).port;
          const target = { protocol: 'http', host: '127.0.0.1', port };
          const rpc = async (method: string, args: Record<string, unknown>) => {
            const res = await host.controlPost('/machine-rpc', {
              method,
              machineId,
              workspaceId: wsId,
              params: { sessionId: sid, requestedByUserId: userId, ...args },
            });
            assert.equal(res.status, 200, method);
            assert.equal(res.json.result?.success, true, res.json.result?.error ?? method);
            return res.json.result;
          };
          const report = await callMcp('lody_report_preview_candidate', target);
          assert.equal(report.ok, true);
          await waitUntil(
            () =>
              (remoteSessDoc.toJSON() as any).preview?.candidate?.target?.port === port &&
              (remoteMetaFlock.get(['m', roomId, 'previewCandidate']) as any)?.status ===
                'available',
            'preview candidate and summary via rr',
            15000
          );
          const { endpoint } = await rpc('session/preview-endpoint-acquire', { target });
          const url = new URL(endpoint.viewerUrl);
          const body = await new Promise<string>((resolve, reject) => {
            http
              .get(
                {
                  host: '127.0.0.1',
                  port: url.port,
                  path: url.pathname + url.search,
                  headers: { host: url.host },
                },
                (res) => {
                  let content = '';
                  res.on('data', (chunk) => {
                    content += chunk;
                  });
                  res.on('end', () => resolve(content));
                }
              )
              .on('error', reject);
          });
          assert.ok(body.includes('rr-preview-ready'));
          await rpc('session/preview-endpoint-release', { endpointId: endpoint.endpointId });
          await rpc('session/preview-status', {});
          const stream = (key: string) =>
            new URL('/ds/lody/' + encodeURIComponent(wsId + ':rpc:' + key), remoteMetaUrl).href;
          const headers = {
            'content-type': 'application/json',
            authorization: 'Bearer ' + (await remoteAuth()),
          };
          const reply = stream('res:preview');
          const created = await fetch(reply, { method: 'PUT', headers });
          assert.ok(created.ok || created.status === 409);
          const id = crypto.randomUUID();
          const command = {
            id,
            jsonrpc: '2.0',
            rpcVersion: '1',
            machineId,
            workspaceId: wsId,
            method: 'session/preview-create',
            params: { sessionId: sid, requestedByUserId: userId, target },
            expiresAt: Date.now() + 60000,
            replyTo: wsId + ':rpc:res:preview',
          };
          const post = await fetch(stream('req:' + machineId), {
            method: 'POST',
            headers,
            body: JSON.stringify(command),
          });
          assert.ok(post.ok, 'workspace preview request');
          const response = await waitUntil(
            async () => {
              const res = await fetch(reply + '?offset=-1', { headers });
              if (!res.ok) return null;
              const text = await res.text();
              return text ? JSON.parse(text).find((r: any) => r.id === id) : null;
            },
            'preview response via workspace RPC',
            10000
          );
          assert.equal(response.result?.error, 'user_confirmation_required');
          await rpc('session/preview-revoke', {});
        } finally {
          server.close();
        }
      }
      const callToday = async (action: string, args: Record<string, unknown>) => {
        const result = await callMcp(action === 'read' ? 'lody_today' : 'lody_today_edit', {
          action,
          arguments: action === 'edit' ? args : { date, ...args },
        });
        assert.equal(result.ok, true, result.error);
        return result;
      };
      const proposal = {
        requestId: 'rr-schedule',
        title: 'Daily summary',
        prompt: 'Summarize updates',
        rule: { kind: 'daily', hour: 9, minute: 30 },
      };
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await callMcp('lody_schedule', { action: 'propose', arguments: proposal });
        assert.equal(result.ok, true);
      }
      const card = await waitUntil(
        () =>
          (remoteSessDoc.toJSON() as any).history?.find(
            (entry: any) => entry.id === 'schedule-proposal-rr-schedule'
          ) ?? null,
        'schedule confirmation card via rr',
        10000
      );
      assert.equal(card.role, 'system');
      assert.equal(card.items[0].name, 'schedule_proposal');
      assert.equal(card.items[0].meta.proposalId, proposal.requestId);
      assert.equal(card.items[0].meta.prompt, proposal.prompt);
      assert.deepEqual(card.items[0].meta.rule, proposal.rule);
      assert.equal(card.items[0].meta.outcome, undefined);

      const docId = `today-${encodeURIComponent(userId)}-${date}`;
      const streamUrl = `${fakeCloud.baseUrl}/ds/lody/${encodeURIComponent(`${wsId}:td:${encodeURIComponent(userId)}:${date}`)}`;
      assert.equal((await callToday('read', {})).exists, false);
      const added = await callToday('add', { text: 'from Rust' });
      assert.equal(added.docId, docId);
      assert.equal(added.sync, 'synced');
      await waitUntil(
        () => remoteMetaFlock.get(['m', docId, 'date']) === date,
        'Today meta via rr',
        10000
      );
      assert.equal(remoteMetaFlock.get(['m', docId, 'userId']), userId);
      assert.equal(remoteMetaFlock.get(['e', docId]), true);
      const page = new LoroDoc();
      const peer = new LoroStreamsCrdt({
        streamUrl,
        adapter: createLoroDocAdapter(page),
        auth: remoteAuth,
      });
      try {
        await peer.join();
        const text = page.getTree('outline').roots()[0].data.get('text') as any;
        assert.equal(text.toString(), 'from Rust');
        text.insert(9, ' + TS');
        page.commit();
        await peer.syncBarrier?.();
        const read = await callToday('read', {});
        assert.equal(read.nodes[0].text, 'from Rust + TS');
        const ref = added.createdLinks[0];
        blockTodayWrites = true;
        const pending = await callToday('edit', {
          ref,
          text: 'pending edit',
          expectText: 'from Rust + TS',
        });
        assert.equal(pending.sync, 'pending');
        blockTodayWrites = false;
        const retry = await callToday('edit', {
          ref,
          text: 'recovered',
          expectText: 'pending edit',
        });
        assert.equal(retry.sync, 'synced');
        await waitUntil(() => text.toString() === 'recovered', 'Today edit after outage', 10000);
      } finally {
        await peer.close();
      }

      const automation = (command: Record<string, unknown>) =>
        callMcp('lody_automation', { command });
      await automation({
        type: 'run',
        command: '/bin/echo',
        args: ['rr-run-marker'],
        reason: 'rr fixture',
      });
      await automation({
        type: 'register',
        key: 'rr-register',
        intervalMs: 1000,
        program:
          'async ({ctx}) => { await ctx.exec("/bin/echo", ["ready"]); return {resumeText: "[SCRIPTED:EDIT:rr-register.txt:resumed]"} }',
      });
      const turns = await waitUntil(
        () => {
          const history: any[] = (remoteSessDoc.toJSON() as any).history ?? [];
          const users = history.filter((h) => h.role === 'user' && h.inputConfig?._lodyAutomation);
          if (users.length < 2) return null;
          return users.every((u) =>
            history.some((h) => h.role === 'assistant' && h.userTurnId === u.id && h.finished)
          )
            ? users
            : null;
        },
        'run and register resume on the same session and sync assistant replies',
        20_000
      );
      assert.equal(turns.length, 2);
      assert.ok(turns.every((t) => t.inputConfig.agentConfigId === 'cfg-rr-scripted'));
      assert.ok(turns.some((t) => t.inputConfig.prompt.includes('rr-run-marker')));
      assert.equal(fs.readFileSync(path.join(repoDir, 'rr-register.txt'), 'utf8'), 'resumed');
      await waitUntil(
        async () => {
          const { items } = await automation({ type: 'activities' });
          return turns.every((t) =>
            items.some(
              (i: any) => i.sessionId === sid && i.turnId === t.id && i.state === 'settled'
            )
          );
        },
        'automation receipts settle for the synchronized turns',
        20_000,
        250
      );

      const delegated = await callMcp('lody_session_create', {
        operationId: 'rr-child-operation',
        prompt: 'rr-child-marker',
        agentConfigId: 'cfg-rr-scripted',
        machineId,
        workContext: { kind: 'chat' },
      });
      assert.equal(delegated.id, 'rr-child-operation');
      const receipts = await waitUntil(
        () => {
          const history: any[] = (remoteSessDoc.toJSON() as any).history ?? [];
          const replies = history.filter(
            (h) => h.role === 'user' && h.inputConfig?.prompt?.includes('rr-child-operation')
          );
          return history.some(
            (h) => h.role === 'assistant' && h.userTurnId === replies[0]?.id && h.finished
          )
            ? replies
            : null;
        },
        'delegated child result wakes parent and syncs the response',
        20_000
      );
      assert.equal(receipts.length, 1);
      assert.match(receipts[0].inputConfig.prompt, /status=succeeded/);
      assert.match(receipts[0].inputConfig.prompt, /Echo: rr-child-marker/);
    }

    const turn1Text = (turn1Done.items ?? [])
      .filter((i: any) => i.type === 'text')
      .map((i: any) => String(i.text ?? ''))
      .join('');
    assert.ok(
      turn1Text.includes('Permission outcome: allow-once'),
      `unexpected text: ${turn1Text}`
    );
    const tcDone = (turn1Done.items ?? []).find((i: any) => i.type === 'tool_call');
    assert.ok(tcDone, 'expected persisted tool_call item');
    assert.equal(tcDone.status, 'completed');
    assert.equal(tcDone.rawOutput?.ok, true);
    assert.equal(tcDone.rawOutput?.outcome, 'allow-once');
    assert.equal(tcDone._meta?.claudeCode?.toolResponse?.toolName, 'Edit');
    assert.equal(tcDone._meta?.claudeCode?.toolResponse?.filePath, 'scripted.txt');
    assert.equal(tcDone._meta?.claudeCode?.toolResponse?.numLines, 7);
    assert.equal(tcDone._meta?.claudeCode?.toolResponse?.success, true);

    const liveDoctor = readDaemonDoctorJson(daemon.dataDir, daemon.homeDir, 'cloud');
    assert.equal(liveDoctor.status, 'online');
    assert.equal(liveDoctor.process?.daemonLive, true);
    assert.equal(liveDoctor.endpoint?.reachable, true);
    assert.deepEqual(liveDoctor.staleLocks, []);

    const genBefore401 = fakeCloud.tokenGeneration();
    armOne401 = true;
    const turn2Id = 'rr-turn-401-recovery-2';
    appendSessionUserTurn(remoteSessDoc, sid, turn2Id, '[SCRIPTED:TOOL_META:post401]', {
      userId,
      agentType,
    });
    await remoteSessCrdt.syncBarrier?.();
    remoteMetaFlock.set(['m', roomId, 'latestUserMsgId'], turn2Id);
    await remoteMetaCrdt.syncBarrier?.();

    const turn2Done = await waitUntil(
      () => {
        const json = remoteSessDoc.toJSON() as any;
        const hist: any[] = Array.isArray(json.history) ? json.history : [];
        return (
          hist.find(
            (h) => h.role === 'assistant' && h.userTurnId === turn2Id && h.finished === true
          ) ?? null
        );
      },
      'turn 2 completes after 401 token refresh recovery via rr',
      20_000
    );
    assert.ok(rejected401Count >= 1, 'expected at least one injected 401 rejection');
    assert.ok(
      fakeCloud.tokenGeneration() > genBefore401,
      `expected token refresh generation > ${genBefore401}, got ${fakeCloud.tokenGeneration()}`
    );
    const tc2 = (turn2Done.items ?? []).find((i: any) => i.type === 'tool_call');
    assert.equal(tc2?.rawOutput?.label, 'post401');
    assert.equal(tc2?._meta?.claudeCode?.toolResponse?.file?.filePath, 'src/lib.rs');

    const encodedSessId = encodeURIComponent(`${wsId}:s:${sid}`);
    assert.ok(
      fakeCloud.requests.some(
        (r) => r.proxiedToRr && r.url.includes(encodedSessId) && r.method === 'POST'
      ),
      'expected durable session stream writes proxied to rr'
    );

    const ghId = crypto.randomUUID();
    const ghDoc = new LoroDoc();
    const ghUrl = fakeCloud.baseUrl + '/ds/lody/' + encodeURIComponent(wsId + ':s:' + ghId);
    await ensureRrStream(ghUrl);
    const ghStream = new LoroStreamsCrdt({
      streamUrl: ghUrl,
      adapter: createLoroDocAdapter(ghDoc),
      auth: remoteAuth,
    });
    try {
      await ghStream.join();
      appendSessionUserTurn(ghDoc, ghId, 'gh-edit', '[SCRIPTED:EDIT:proof.txt:worktree]', {
        userId,
        agentType,
      });
      await ghStream.syncBarrier?.();
      const room = 'session-' + ghId;
      remoteMetaFlock.set(['e', room], true);
      for (const [key, value] of Object.entries({
        id: ghId,
        machineId,
        userId,
        cliType: 'custom',
        agentType,
        agentConfigId: 'cfg-rr-scripted',
        createdAt: new Date().toISOString(),
        status: { type: 'initializing' },
        historyBackend: 'loro',
        latestUserMsgId: 'gh-edit',
        project: { kind: 'github', repoFullName: 'Fixture/Example', branch: 'feature/parity' },
      }))
        remoteMetaFlock.set(['m', room, key], value);
      await remoteMetaCrdt.syncBarrier?.();
      const wt = path.join(
        daemon.dataDir,
        'repos',
        'github---fixture---example',
        'worktrees',
        ghId
      );
      await waitUntil(
        () =>
          (ghDoc.toJSON() as any).history?.find(
            (entry: any) => entry.role === 'assistant' && entry.finished
          ),
        'GitHub turn completes via rr',
        30000
      );
      assert.equal(fs.readFileSync(path.join(wt, 'proof.txt'), 'utf8'), 'worktree');
      assert.equal(git(wt, 'rev-parse', 'HEAD'), git(repoDir, 'rev-parse', 'feature/parity'));
      const branch = git(wt, 'branch', '--show-current');
      assert.equal(branch, 'session/' + ghId.slice(0, 8));
      await waitUntil(
        () =>
          remoteMetaFlock.get(['m', room, 'branchName']) === branch &&
          remoteMetaFlock.get(['m', room, 'baseBranch']) === 'feature/parity' &&
          remoteMetaFlock.get(['m', room, 'isWorktree']) === true,
        'GitHub worktree metadata synced through rr',
        15000
      );
    } finally {
      await ghStream.close();
    }

    const runJsonPath = path.join(daemon.dataDir, 'run', 'daemon.json');
    const savedDataDir = daemon.dataDir;
    const savedHomeDir = daemon.homeDir;
    const stopRes = await daemon.stop({ preserveTmp: true });
    daemon = null;
    assert.equal(stopRes.exitCode, 0, `expected exitCode 0, got ${stopRes.exitCode}`);
    assert.equal(
      fs.existsSync(runJsonPath),
      false,
      'daemon.json must be removed on clean shutdown'
    );

    const offlineDoctor = readDaemonDoctorJson(savedDataDir, savedHomeDir, 'cloud');
    assert.equal(offlineDoctor.status, 'offline');
    assert.equal(offlineDoctor.process?.daemonLive, false);

    const restarted = await startDaemon({
      target,
      platform: 'cloud',
      tmpRoot: preservedTmpRoot,
      homeDir: savedHomeDir,
      dataDir: savedDataDir,
      extraEnv: {
        LODY_AUTH_URL: fakeCloud.baseUrl,
        LODY_AUTH_SITE_URL: fakeCloud.baseUrl,
        LODY_SERVER_URL: fakeCloud.baseUrl,
        LODY_LORO_STREAMS_WS_ENABLED: 'false',
      },
    });
    daemon = restarted;
    const restartHealth = await restarted.getHealthz(true);
    assert.equal(restartHealth.status, 200);
    const workingDir = path.join(
      savedDataDir,
      'repos',
      'github---fixture---example',
      'worktrees',
      ghId
    );
    const original = git(workingDir, 'rev-parse', 'HEAD');
    fs.renameSync(repoDir, repoDir + '-offline');
    const followUp = new LoroDoc();
    const followStream = new LoroStreamsCrdt({
      streamUrl: ghUrl,
      adapter: createLoroDocAdapter(followUp),
      auth: remoteAuth,
    });
    try {
      await followStream.join();
      appendSessionUserTurn(followUp, ghId, 'gh-reopen', '[SCRIPTED:EDIT:resume.txt:reopened]', {
        userId,
        agentType,
      });
      await followStream.syncBarrier?.();
      remoteMetaFlock.set(['m', 'session-' + ghId, 'latestUserMsgId'], 'gh-reopen');
      await remoteMetaCrdt.syncBarrier?.();
      await waitUntil(
        () =>
          (followUp.toJSON() as any).history?.find(
            (entry: any) =>
              entry.role === 'assistant' && entry.userTurnId === 'gh-reopen' && entry.finished
          ),
        'GitHub resume after restart',
        20000
      );
      assert.equal(git(workingDir, 'rev-parse', 'HEAD'), original);
      assert.equal(fs.readFileSync(path.join(workingDir, 'proof.txt'), 'utf8'), 'worktree');
      assert.equal(fs.readFileSync(path.join(workingDir, 'resume.txt'), 'utf8'), 'reopened');
    } finally {
      await followStream.close();
    }
    const restartStop = await restarted.stop({ preserveTmp: true });
    daemon = null;
    assert.equal(restartStop.exitCode, 0);
    assert.equal(
      fs.existsSync(runJsonPath),
      false,
      'daemon.json must be removed after restart stop'
    );
  } finally {
    await remoteSessCrdt?.close().catch(() => {});
    await remoteMfCrdt?.close().catch(() => {});
    await remoteMetaCrdt?.close().catch(() => {});
    if (daemon) {
      await daemon.stop({ preserveTmp: true }).catch(() => {});
    }
    if (fakeCloud) {
      await fakeCloud.close().catch(() => {});
    }
    if (!rrChild.killed && rrChild.exitCode === null) {
      rrChild.kill('SIGTERM');
      await Promise.race([
        new Promise<void>((resolve) => rrChild.once('exit', () => resolve())),
        sleep(3_000).then(() => {
          if (rrChild.exitCode === null) rrChild.kill('SIGKILL');
        }),
      ]);
    }
    if (preservedTmpRoot) {
      fs.rmSync(preservedTmpRoot, { recursive: true, force: true });
    }
    void rrStdout;
    void rrStderr;
  }
});

test('09.2 fake-cloud supports direction=backward framed reads and immediate long-poll wakeup', async () => {
  const { StreamsClient } = await import(
    path.join(REPO_ROOT, 'apps/cli/node_modules/@loro-dev/streams-client/dist/index.js')
  );
  const fakeCloud = await startFakeCloudServer({
    workspaceId: 'ws-fc-reg',
    userId: 'u-fc-reg',
    cliToken: 'tok-fc-reg',
  });
  try {
    const streamId = 'ws-fc-reg:roost:sess-1';
    const streamUrlEncoded = `${fakeCloud.baseUrl}/ds/lody/${encodeURIComponent(streamId)}`;
    const streamUrlRawColon = `${fakeCloud.baseUrl}/ds/lody/${streamId}`;

    const putRes = await fetch(streamUrlEncoded, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
    });
    assert.ok(putRes.ok);

    const payloads = ['first-record', 'second-record', 'third-record'];
    for (const text of payloads) {
      const postRes = await fetch(streamUrlEncoded, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: Buffer.from(text, 'utf8'),
      });
      assert.equal(postRes.status, 204);
    }

    const client = new StreamsClient({
      url: streamUrlEncoded,
      headers: () => ({ authorization: 'Bearer tok-fc-reg' }),
    });
    const page1 = await client.readBackward({ limitBytes: 18 });
    assert.equal(page1.ok, true, JSON.stringify(page1));
    assert.equal(page1.result.frames.length, 1);
    assert.equal(Buffer.from(page1.result.frames[0].data).toString('utf8'), 'third-record');
    assert.equal(page1.result.atStart, false);

    const page2 = await client.readBackward({ before: page1.result.prevOffset, limitBytes: 64 });
    assert.equal(page2.ok, true, JSON.stringify(page2));
    assert.deepEqual(
      page2.result.frames.map((f: any) => Buffer.from(f.data).toString('utf8')),
      ['first-record', 'second-record']
    );
    assert.equal(page2.result.atStart, true);

    const rpcStreamEncoded = `${fakeCloud.baseUrl}/ds/lody/${encodeURIComponent('ws-fc-reg:rpc:req:m1')}`;
    const rpcStreamRawColon = `${fakeCloud.baseUrl}/ds/lody/ws-fc-reg:rpc:req:m1`;
    const headRes = await fetch(rpcStreamEncoded, { method: 'HEAD' });
    assert.equal(headRes.status, 200);

    const t0 = performance.now();
    const pollPromise = fetch(`${rpcStreamEncoded}?offset=-1&live=long-poll`);
    await sleep(40);
    const putAfterHead = await fetch(rpcStreamRawColon, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([{ id: 'rpc-1' }]),
    });
    assert.equal(putAfterHead.status, 200);
    const pollRes = await pollPromise;
    assert.equal(pollRes.status, 200);
    assert.equal(await pollRes.text(), JSON.stringify([{ id: 'rpc-1' }]));
    assert.ok(
      performance.now() - t0 < 2_000,
      `long-poll wakeup took ${Math.round(performance.now() - t0)}ms`
    );

    const nextOffset = pollRes.headers.get('stream-next-offset');
    assert.ok(nextOffset);
    const t1 = performance.now();
    const poll2Promise = fetch(`${rpcStreamRawColon}?offset=${nextOffset}&live=long-poll`);
    await sleep(40);
    const postAppend = await fetch(rpcStreamEncoded, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.from('wake-post', 'utf8'),
    });
    assert.equal(postAppend.status, 204);
    const poll2Res = await poll2Promise;
    assert.equal(poll2Res.status, 200);
    assert.equal(await poll2Res.text(), 'wake-post');
    assert.ok(
      performance.now() - t1 < 2_000,
      `second long-poll wakeup took ${Math.round(performance.now() - t1)}ms`
    );
    void streamUrlRawColon;
  } finally {
    await fakeCloud.close();
  }
});

test('09.3 Rust MCP Today/Page full edit & sync roundtrip with independent TS peer over fake-cloud', async (t) => {
  if ((process.env.LODY_PARITY_TARGET ?? 'rust') !== 'rust') {
    t.skip('Rust-only MCP Today/Page sync E2E');
    return;
  }

  const wsId = `ws-today-sync-${crypto.randomUUID().slice(0, 8)}`;
  const userId = 'u-today-owner';
  const machineId = crypto.randomUUID();
  const cliToken = 'lody_cli_today_tok';
  let blockTodayWrites = false;

  const fakeCloud = await startFakeCloudServer({
    workspaceId: wsId,
    userId,
    cliToken,
    onAuthorizeDsRequest: ({ method, url }) => {
      if (
        blockTodayWrites &&
        method === 'POST' &&
        url.includes(encodeURIComponent(`${wsId}:td:`))
      ) {
        return 'unavailable';
      }
      return 'allow';
    },
  });

  let daemon: DaemonHandle | null = null;
  let remoteMetaCrdt: any = null;
  let tsSeedPeer: any = null;
  let rustPagePeer: any = null;

  try {
    daemon = await startDaemon({
      target: 'rust',
      platform: 'cloud',
      startupTimeoutMs: 40_000,
      extraEnv: {
        LODY_AUTH_URL: fakeCloud.baseUrl,
        LODY_AUTH_SITE_URL: fakeCloud.baseUrl,
        LODY_SERVER_URL: fakeCloud.baseUrl,
        LODY_LORO_STREAMS_WS_ENABLED: 'false',
      },
      beforeStart: ({ dataDir }) => {
        fs.writeFileSync(path.join(dataDir, 'machine-id'), `${machineId}\n`, 'utf8');
        fs.writeFileSync(
          path.join(dataDir, 'credentials.json'),
          JSON.stringify({
            version: 3,
            token: cliToken,
            user: { id: userId, email: 'today@lody.test', name: 'Today Owner' },
            machine: { machineId, machineName: 'today-rust-host' },
            createdAt: new Date().toISOString(),
          }),
          'utf8'
        );
      },
    });

    const remoteAuth = () => 'parity-cloud-streams-token';
    const metaUrl = `${fakeCloud.baseUrl}/ds/lody/${encodeURIComponent(`${wsId}:meta`)}`;
    const remoteMetaFlock = new Flock('ts-today-peer');
    remoteMetaCrdt = new FlockStreamsCrdt({
      streamUrl: metaUrl,
      adapter: createFlockAdapter(remoteMetaFlock),
      auth: remoteAuth,
    });
    await remoteMetaCrdt.join();

    const waitForDaemonMeta = async (predicate: (localMeta: Flock) => boolean, label: string) => {
      await waitUntil(
        async () => {
          const dp = await daemon!.connectDataPlane();
          try {
            const joined = await dp.join(wsId, 'daemon-meta-ready', { scope: 'meta' });
            const localMeta = new Flock('daemon-meta-ready');
            if (joined.payload?.bundle) localMeta.importJson(joined.payload.bundle);
            return predicate(localMeta);
          } finally {
            dp.close();
          }
        },
        label,
        15_000
      );
    };

    // Seed a session in Meta so MCP session scope is valid, then wait for the receiver daemon
    // itself to ingest that Meta update from fake-cloud before invoking /mcp-control.
    const sid = crypto.randomUUID();
    const room = `session-${sid}`;
    remoteMetaFlock.set(['e', room], true);
    remoteMetaFlock.set(['m', room, 'id'], sid);
    remoteMetaFlock.set(['m', room, 'machineId'], machineId);
    remoteMetaFlock.set(['m', room, 'userId'], userId);
    remoteMetaFlock.set(['m', room, 'isArchived'], false);
    remoteMetaFlock.set(['m', room, 'createdAt'], new Date().toISOString());
    remoteMetaFlock.set(['m', room, 'status'], { type: 'running' });
    await remoteMetaCrdt.syncBarrier?.();
    await waitForDaemonMeta(
      (localMeta) =>
        localMeta.get(['m', room, 'id']) === sid &&
        localMeta.get(['m', room, 'machineId']) === machineId &&
        (localMeta.get(['m', room, 'status']) as any)?.type === 'running',
      'Rust daemon ingested active invoking session Meta from fake-cloud'
    );

    const callTodayRaw = async (
      tool: 'lody_today' | 'lody_today_edit',
      action: string,
      args: Record<string, unknown>
    ) => {
      const response = await daemon!.requestUds(
        daemon!.runInfo.controlSocketPath,
        'POST',
        '/mcp-control',
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: tool, arguments: { action, arguments: args } },
        },
        {
          'x-lody-local-token': daemon!.runInfo.token,
          'x-lody-local-control': '1',
          'x-lody-mcp-session-id': sid,
          'x-lody-mcp-workspace-id': wsId,
          'x-lody-mcp-machine-id': machineId,
          'x-lody-mcp-workdir-b64': Buffer.from(daemon!.tmpRoot).toString('base64url'),
        },
        { timeoutMs: 15_000 }
      );
      assert.equal(response.status, 200, JSON.stringify(response));
      return JSON.parse(response.json.result.content[0].text);
    };

    const callToday = async (
      tool: 'lody_today' | 'lody_today_edit',
      action: string,
      args: Record<string, unknown>
    ) => {
      const result = await callTodayRaw(tool, action, args);
      assert.equal(result.ok, true, JSON.stringify(result));
      return result;
    };

    // 1. Independent TS peer creates a Today page first (2026-12-14) -> Rust list/read/search reads it back.
    const tsDate = '2026-12-14';
    const tsDocId = `today-${encodeURIComponent(userId)}-${tsDate}`;
    const tsStreamUrl = `${fakeCloud.baseUrl}/ds/lody/${encodeURIComponent(`${wsId}:td:${encodeURIComponent(userId)}:${tsDate}`)}`;
    const { LoroText } = cliReq('loro-crdt');
    const tsDoc = new LoroDoc();
    const tsTree = tsDoc.getTree('outline');
    tsTree.enableFractionalIndex(4);
    const tsNode = tsTree.createNode();
    const tsText = tsNode.data.setContainer('text', new LoroText());
    tsText.insert(0, 'Seed from TS peer');
    tsNode.data.set('todo', 'todo');
    tsDoc.commit();
    tsSeedPeer = new LoroStreamsCrdt({
      streamUrl: tsStreamUrl,
      adapter: createLoroDocAdapter(tsDoc),
      auth: remoteAuth,
    });
    await tsSeedPeer.join();
    await tsSeedPeer.syncBarrier?.();
    await waitUntil(
      () =>
        fakeCloud.requests.some(
          (r) =>
            (r.method === 'POST' || r.method === 'PUT') &&
            r.url.includes(encodeURIComponent(`${wsId}:td:${encodeURIComponent(userId)}:${tsDate}`))
        ),
      'TS peer published Today page stream to fake-cloud',
      10_000
    );
    remoteMetaFlock.set(['e', tsDocId], true);
    remoteMetaFlock.set(['m', tsDocId, 'userId'], userId);
    remoteMetaFlock.set(['m', tsDocId, 'date'], tsDate);
    await remoteMetaCrdt.syncBarrier?.();
    await waitForDaemonMeta(
      (localMeta) =>
        localMeta.get(['e', tsDocId]) === true &&
        localMeta.get(['m', tsDocId, 'date']) === tsDate &&
        localMeta.get(['m', tsDocId, 'userId']) === userId,
      'Rust daemon ingested TS-seeded Today page Meta from fake-cloud'
    );

    const listed = await callToday('lody_today', 'list', {
      from: '2026-12-14',
      to: '2026-12-15',
      nonEmpty: true,
    });
    assert.ok(
      listed.entries.some((e: any) => e.docId === tsDocId),
      `expected TS page in list: ${JSON.stringify(listed)}`
    );
    const readTs = await callToday('lody_today', 'read', { date: tsDate });
    assert.equal(readTs.exists, true);
    assert.equal(readTs.nodes.length, 1);
    assert.equal(readTs.nodes[0].text, 'Seed from TS peer');
    assert.equal(readTs.nodes[0].todo, 'open');

    const searched = await callToday('lody_today', 'search', {
      date: tsDate,
      query: 'Seed from TS',
      todo: 'open',
    });
    assert.equal(searched.hits.length, 1);
    assert.equal(searched.hits[0].text, 'Seed from TS peer');

    // 2. Rust creates a nested outline page (2026-12-15) -> independent TS peer reads back exact tree.
    const rustDate = '2026-12-15';
    const rustDocId = `today-${encodeURIComponent(userId)}-${rustDate}`;
    const rustStreamUrl = `${fakeCloud.baseUrl}/ds/lody/${encodeURIComponent(`${wsId}:td:${encodeURIComponent(userId)}:${rustDate}`)}`;
    const outlineAdd = await callToday('lody_today_edit', 'add', {
      date: rustDate,
      outline: true,
      text: '- [ ] Plan\n  - [ ] Step 1\n  - [x] Step 2\n- [ ] Ship',
    });
    assert.equal(outlineAdd.docId, rustDocId);
    assert.equal(outlineAdd.sync, 'synced');
    assert.equal(outlineAdd.createdIds.length, 4);
    const [planId, step1Id, step2Id, shipId] = outlineAdd.createdIds as string[];

    const peerDoc = new LoroDoc();
    rustPagePeer = new LoroStreamsCrdt({
      streamUrl: rustStreamUrl,
      adapter: createLoroDocAdapter(peerDoc),
      auth: remoteAuth,
    });
    await rustPagePeer.join();

    const readPeerTree = () => {
      const tree = peerDoc.getTree('outline');
      return tree.roots().map((r: any) => ({
        id: String(r.id),
        text: String(r.data.get('text')?.toString() ?? ''),
        todo: r.data.get('todo'),
        children: (r.children() ?? []).map((c: any) => ({
          id: String(c.id),
          text: String(c.data.get('text')?.toString() ?? ''),
          todo: c.data.get('todo'),
        })),
      }));
    };

    await waitUntil(
      () => readPeerTree().length === 2,
      'Independent TS peer received nested outline from Rust',
      10_000
    );
    const initialTree = readPeerTree();
    assert.equal(initialTree[0].text, 'Plan');
    assert.equal(initialTree[0].todo, 'todo');
    assert.deepEqual(
      initialTree[0].children.map((c: any) => [c.text, c.todo]),
      [
        ['Step 1', 'todo'],
        ['Step 2', 'done'],
      ]
    );
    assert.equal(initialTree[1].text, 'Ship');
    assert.equal(initialTree[1].todo, 'todo');

    // 3. edit with expectText conflict fails, valid edit succeeds and syncs to TS peer.
    const conflictEdit = await callTodayRaw('lody_today_edit', 'edit', {
      date: rustDate,
      ref: shipId,
      text: 'Wrong',
      expectText: 'Not Ship',
    });
    assert.equal(conflictEdit.ok, false);

    const validEdit = await callToday('lody_today_edit', 'edit', {
      date: rustDate,
      ref: shipId,
      text: 'Ship v1',
      expectText: 'Ship',
    });
    assert.equal(validEdit.sync, 'synced');
    await waitUntil(
      () => readPeerTree().some((r: any) => r.text === 'Ship v1'),
      'TS peer observed edited node text',
      10_000
    );

    // 4. todo mutations (done, clear) sync to TS peer.
    await callToday('lody_today_edit', 'todo', {
      date: rustDate,
      refs: [step1Id],
      mode: 'done',
    });
    await callToday('lody_today_edit', 'todo', {
      date: rustDate,
      refs: [step2Id],
      mode: 'clear',
    });
    await waitUntil(
      () => {
        const kids = readPeerTree()[0]?.children ?? [];
        return kids[0]?.todo === 'done' && kids[1]?.todo === undefined;
      },
      'TS peer observed todo done/clear mutations',
      10_000
    );

    // 5. move: reorder Ship v1 before Plan, then move Plan after Ship v1 (same-parent move).
    await callToday('lody_today_edit', 'move', {
      date: rustDate,
      refs: [shipId],
      before: planId,
    });
    await waitUntil(
      () =>
        readPeerTree()
          .map((r: any) => r.text)
          .join(',') === 'Ship v1,Plan',
      'TS peer observed move before',
      10_000
    );

    await callToday('lody_today_edit', 'move', {
      date: rustDate,
      refs: [shipId],
      after: planId,
    });
    await waitUntil(
      () =>
        readPeerTree()
          .map((r: any) => r.text)
          .join(',') === 'Plan,Ship v1',
      'TS peer observed move after',
      10_000
    );

    // 6. rm: non-recursive rejected on parent with children; recursive deletes subtree and syncs to TS peer.
    const rmBlocked = await callTodayRaw('lody_today_edit', 'rm', {
      date: rustDate,
      refs: [planId],
    });
    assert.equal(rmBlocked.ok, false);

    const rmOk = await callToday('lody_today_edit', 'rm', {
      date: rustDate,
      refs: [planId],
      recursive: true,
    });
    assert.equal(rmOk.sync, 'synced');
    await waitUntil(
      () =>
        readPeerTree()
          .map((r: any) => r.text)
          .join(',') === 'Ship v1',
      'TS peer observed recursive subtree deletion',
      10_000
    );

    // 7. Outage -> pending -> recovery -> synced
    blockTodayWrites = true;
    const pendingEdit = await callToday('lody_today_edit', 'edit', {
      date: rustDate,
      ref: shipId,
      text: 'Ship pending',
      expectText: 'Ship v1',
    });
    assert.equal(pendingEdit.sync, 'pending');

    blockTodayWrites = false;
    const recoveredEdit = await callToday('lody_today_edit', 'edit', {
      date: rustDate,
      ref: shipId,
      text: 'Ship synced',
      expectText: 'Ship pending',
    });
    assert.equal(recoveredEdit.sync, 'synced');
    await waitUntil(
      () => readPeerTree()[0]?.text === 'Ship synced',
      'TS peer observed recovered edit after outage',
      10_000
    );
  } finally {
    await rustPagePeer?.close().catch(() => {});
    await tsSeedPeer?.close().catch(() => {});
    await remoteMetaCrdt?.close().catch(() => {});
    if (daemon) {
      await daemon.stop().catch(() => {});
    }
    await fakeCloud.close().catch(() => {});
  }
});
