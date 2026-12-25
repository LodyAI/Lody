import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import {
  Flock,
  LoroDoc,
  REPO_ROOT,
  appendSessionUserTurn,
  createGitFixtureRepo,
  getParityTarget,
  resolveRustBinary,
  startDaemon,
  waitUntil,
  type DaemonHandle,
  type DataPlaneTestClient,
} from './harness.mts';
import { startFakeCloudServer } from './fake-cloud.mts';

const { LoroStreamsMachineRpcClient, createLoroStreamsJsonStreamClient } = await import(
  path.join(REPO_ROOT, 'packages/loro-streams-rpc/src/rpc.ts')
);
const { createRpcSecretRecipient, encryptRpcSecret } = await import(
  path.join(REPO_ROOT, 'packages/loro-streams-rpc/src/rpc-secret.ts')
);

const CONFIG_ID = 'cfg-sorbet';
const API_KEY = 'parity-key-1234567890';

/** A source-tree Rust binary has no connector beside it; packaged builds do. */
const extraEnv = {
  LODY_SORBET_STDIO_ENTRY: path.join(
    REPO_ROOT,
    'apps/cli/node_modules/@sorbetai/acp/dist/stdio-cli.js'
  ),
};

/** OpenAI-compatible endpoint that only answers requests carrying the saved key. */
async function startModelEndpoint() {
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${API_KEY}`) {
      res.writeHead(401).end('{}');
      return;
    }
    if (req.url === '/v1/models') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'parity-model', object: 'model' }] }));
      return;
    }
    req.resume().on('end', () => {
      res.setHeader('content-type', 'text/event-stream');
      const chunk = (delta: object, finish: string | null) =>
        res.write(
          `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'parity-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
        );
      chunk({ role: 'assistant', content: 'PARITY_SORBET_REPLY' }, null);
      chunk({}, 'stop');
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

async function sorbet(daemon: DaemonHandle, method: string, params: object = {}) {
  const { status, json } = await daemon.machineRpc({
    method: `sorbet/${method}`,
    machineId: daemon.machineId,
    workspaceId: daemon.workspaceId,
    params,
  });
  assert.equal(status, 200, `${method}: ${JSON.stringify(json)}`);
  return json;
}

async function sorbetOk(daemon: DaemonHandle, method: string, params: object = {}) {
  const json = await sorbet(daemon, method, params);
  assert.equal(json.ok, true, `${method}: ${JSON.stringify(json)}`);
  assert.equal(json.result.type, `sorbet/${method}`);
  return json.result;
}

async function registerSorbet(daemon: DaemonHandle, workspaceId = daemon.workspaceId) {
  const { machineId } = daemon;
  const config = {
    id: CONFIG_ID,
    machineId,
    cliType: 'builtin',
    agentType: 'sorbet',
    name: 'Sorbet',
    env: {},
  };
  await waitUntil(
    async () => {
      const { json } = await daemon.machineRpc({
        method: 'machine/agent-config',
        machineId,
        workspaceId,
        params: {
          action: 'save',
          operationId: crypto.randomUUID(),
          expectedRevision: null,
          config,
        },
      });
      return json?.result?.outcome?.ok === true;
    },
    'Sorbet config saved',
    20_000
  );
}

async function signIn(daemon: DaemonHandle, providerId: string) {
  const target = {
    type: 'machine/acp-authenticate',
    machineId: daemon.machineId,
    workspaceId: daemon.workspaceId,
  };
  const requestId = crypto.randomUUID();
  let submitted = false;
  const { frames } = await daemon.sessionControl(
    {
      ...target,
      requestId,
      action: 'start',
      configId: CONFIG_ID,
      methodId: `sorbet:${providerId}:api_key`,
    },
    {
      stream: true,
      onFrame: (frame) => {
        if (frame?.status !== 'input-required' || submitted) return;
        submitted = true;
        const fieldId = frame.form.fields[0].id;
        void daemon.sessionControl({
          ...target,
          requestId: crypto.randomUUID(),
          action: 'submit-input',
          authenticationRequestId: requestId,
          interactionId: frame.interactionId,
          authenticationInput: JSON.stringify({
            action: 'accept',
            content: { [fieldId]: API_KEY },
          }),
        });
      },
    }
  );
  assert.equal(JSON.stringify(frames).includes(API_KEY), false);
  return frames.find((frame) => frame.type === 'machine/acp-authenticate_response');
}

async function runTurn(daemon: DaemonHandle, dp: DataPlaneTestClient, modelId: string) {
  const { machineId, workspaceId, userId } = daemon;
  const repoDir = createGitFixtureRepo(daemon.tmpRoot);
  const added = await daemon.projectControl({
    type: 'local-project/add',
    machineId,
    rootPath: repoDir,
    workspace: workspaceId,
  });
  const sid = crypto.randomUUID();
  const roomId = `session-${sid}`;
  const room = { scope: 'doc' as const, docId: roomId };
  await dp.join(workspaceId, 'sorbet-turn', { scope: 'meta' });
  await dp.join(workspaceId, 'sorbet-turn', room);
  const doc = new LoroDoc();
  appendSessionUserTurn(doc, sid, 'turn-1', 'Say hello', { userId, modelId, agentType: 'sorbet' });
  const inputConfig = (doc.getList('history').get(0) as any).get('inputConfig');
  inputConfig.set('cliType', 'builtin');
  inputConfig.delete('modeId');
  doc.commit();
  dp.sendUpdate(workspaceId, 'sorbet-turn', room, {
    kind: 'doc-update',
    dataBase64: Buffer.from(doc.export({ mode: 'snapshot' })).toString('base64'),
  });
  const meta = new Flock('sorbet-turn');
  meta.set(['e', roomId], true);
  for (const [key, value] of Object.entries({
    id: sid,
    machineId,
    userId,
    cliType: 'builtin',
    agentType: 'sorbet',
    agentConfigId: CONFIG_ID,
    isArchived: false,
    createdAt: new Date().toISOString(),
    status: { type: 'initializing' },
    historyBackend: 'loro',
    latestUserMsgId: 'turn-1',
    project: {
      type: 'local',
      id: added.json.result.localProjectId,
      name: 'parity-sorbet',
      path: repoDir,
    },
  }))
    meta.set(['m', roomId, key], value);
  dp.sendUpdate(
    workspaceId,
    'sorbet-turn',
    { scope: 'meta' },
    { kind: 'flock-json', bundle: meta.exportJson() }
  );
  return waitUntil(
    () => {
      const merged = new LoroDoc();
      for (const m of dp.messages) {
        if (m.type === 'update' && m.room?.docId === roomId && m.payload?.dataBase64)
          merged.import(Buffer.from(m.payload.dataBase64, 'base64'));
      }
      const history: any[] = (merged.toJSON() as any).history ?? [];
      return history.find((turn) => turn.role === 'assistant' && turn.finished === true) ?? null;
    },
    'Sorbet turn finished',
    45_000
  );
}

test('10.1 Sorbet provider saved in Settings signs in, lists its models and answers a turn', async () => {
  const endpoint = await startModelEndpoint();
  const daemon = await startDaemon({ extraEnv });
  const dp = await daemon.connectDataPlane();
  try {
    const catalog = await sorbetOk(daemon, 'credentials-list');
    assert.deepEqual(catalog.credentials, []);
    assert.ok(catalog.authenticationMethods.some((m: any) => m.id === 'sorbet:anthropic:api_key'));
    const missing = await sorbet(daemon, 'providers-list', { configId: 'cfg-absent' });
    assert.deepEqual(
      [missing.ok, missing.error],
      [false, 'Sorbet credentials configuration unavailable']
    );

    await registerSorbet(daemon);
    const machineFlock = `${daemon.workspaceId}:mf:${daemon.machineId}`;
    await dp.join(daemon.workspaceId, 'sorbet-mirror', {
      scope: 'flock-doc',
      flockDocId: machineFlock,
    });
    const { provider } = await sorbetOk(daemon, 'providers-create', {
      configId: CONFIG_ID,
      provider: {
        name: 'Parity endpoint',
        protocol: 'openai-completions',
        baseUrl: endpoint.baseUrl,
        models: [{ id: 'pinned-model', name: 'Pinned' }],
      },
    });
    const signedIn = await signIn(daemon, provider.id);
    assert.equal(signedIn?.success, true, JSON.stringify(signedIn));

    const listed = await sorbetOk(daemon, 'credentials-list', { configId: CONFIG_ID });
    assert.deepEqual(listed.credentials, [{ providerId: provider.id, type: 'api_key' }]);
    const { models } = await sorbetOk(daemon, 'models-list', {
      configId: CONFIG_ID,
      providerId: provider.id,
    });
    const discovered = models.find((m: any) => m.modelId === 'parity-model');
    assert.ok(discovered, JSON.stringify(models));
    await waitUntil(() => {
      const rows = new Flock('sorbet-mirror');
      for (const m of dp.messages) {
        if (m.type === 'update' && m.room?.flockDocId === machineFlock)
          rows.importJson(m.payload.bundle);
      }
      const mirrored = rows.get(['sorbetStore', 'providers']) as any;
      return mirrored?.providers?.some((p: any) => p.id === provider.id);
    }, 'provider mirrored for remote clients');

    const turn = await runTurn(daemon, dp, discovered.selector);
    assert.ok(JSON.stringify(turn.items).includes('PARITY_SORBET_REPLY'), JSON.stringify(turn));

    const model = { providerId: provider.id, modelId: 'parity-model' };
    const patch = {
      sandboxMode: 'workspace-read',
      defaultModel: model,
      locale: 'zh',
      tools: { search: { backend: 'walk' } },
    };
    const include = { includeLocale: true, includeTools: true };
    await sorbetOk(daemon, 'host-settings-update', { patch, ...include });
    const { settings } = await sorbetOk(daemon, 'host-settings-get', include);
    for (const [key, value] of Object.entries(patch)) assert.deepEqual(settings[key], value, key);
    const cleared = await sorbetOk(daemon, 'host-settings-update', {
      patch: { defaultModel: null },
    });
    assert.equal(cleared.settings.defaultModel, undefined);

    const edited = await sorbetOk(daemon, 'providers-update', {
      configId: CONFIG_ID,
      providerId: provider.id,
      provider: { name: 'Renamed', protocol: 'openai-completions', baseUrl: endpoint.baseUrl },
    });
    assert.deepEqual(
      [edited.provider.name, edited.provider.models.map((m: any) => m.id)],
      ['Renamed', ['pinned-model']]
    );
    await sorbetOk(daemon, 'providers-refresh', { configId: CONFIG_ID, providerId: provider.id });
    await sorbetOk(daemon, 'credentials-logout', { configId: CONFIG_ID, providerId: provider.id });
    assert.deepEqual(
      (await sorbetOk(daemon, 'credentials-list', { configId: CONFIG_ID })).credentials,
      []
    );
  } finally {
    dp.close();
    await daemon.stop();
    endpoint.close();
  }
});

test('10.4 Sorbet plugins are scanned, configured and kept in the shared store', async () => {
  const daemon = await startDaemon({ extraEnv });
  try {
    const workspace = path.join(daemon.tmpRoot, 'plugin-workspace');
    fs.mkdirSync(path.join(workspace, '.pi/extensions'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.pi/extensions/hello.ts'), 'export default () => {};');
    const entryId = 'pi:workspace:hello.ts';
    const patch = { discovery: { piWorkspace: true } };
    assert.deepEqual((await sorbetOk(daemon, 'plugins-config-update', { patch })).config, patch);

    const scanEntry = async () => {
      const { scan } = await sorbetOk(daemon, 'plugins-scan', { workspace });
      return scan.entries.find((entry: any) => entry.entryId === entryId);
    };
    assert.equal((await scanEntry())?.status, 'ready');
    const override = { enabled: true, config: { greeting: 'hi' } };
    await sorbetOk(daemon, 'plugins-entry-configure', { entryId, workspace, ...override });
    const configured = await scanEntry();
    assert.deepEqual(
      [configured.configuredEnabled, configured.effectiveEnabled, configured.config],
      [true, true, override.config]
    );
    const stored = JSON.parse(
      fs.readFileSync(path.join(daemon.dataDir, 'sorbet/plugins.json'), 'utf8')
    );
    assert.deepEqual(Object.values(stored.workspaces ?? {}), [
      { entries: { [entryId]: override } },
    ]);

    await sorbetOk(daemon, 'plugins-entry-configure', {
      entryId,
      workspace,
      enabled: null,
      clearConfig: true,
    });
    assert.deepEqual((await sorbetOk(daemon, 'plugins-config-get')).config, patch);
    const rejected = await sorbet(daemon, 'plugins-entry-configure', { entryId: '' });
    assert.deepEqual([rejected.ok, rejected.error], [false, 'Sorbet plugins operation failed']);
  } finally {
    await daemon.stop();
  }
});

test('10.2 switching the engine keeps Sorbet providers, keys and settings', async (t) => {
  const first = getParityTarget();
  const second = first === 'rust' ? 'node' : 'rust';
  const other =
    second === 'rust'
      ? resolveRustBinary('lody')
      : path.join(REPO_ROOT, 'apps/cli/dist-dev/index.js');
  if (!fs.existsSync(other)) return t.skip(`${second} daemon is not built`);
  const endpoint = await startModelEndpoint();
  let daemon = await startDaemon({ target: first, extraEnv });
  const { tmpRoot, homeDir, dataDir } = daemon;
  try {
    await registerSorbet(daemon);
    const { provider } = await sorbetOk(daemon, 'providers-create', {
      configId: CONFIG_ID,
      provider: {
        name: 'Shared endpoint',
        protocol: 'openai-completions',
        baseUrl: endpoint.baseUrl,
        models: [],
      },
    });
    assert.equal((await signIn(daemon, provider.id))?.success, true);
    await sorbetOk(daemon, 'host-settings-update', { patch: { sandboxMode: 'workspace-read' } });
    const read = async () => ({
      credentials: (await sorbetOk(daemon, 'credentials-list', { configId: CONFIG_ID }))
        .credentials,
      providers: (await sorbetOk(daemon, 'providers-list', { configId: CONFIG_ID })).providers,
      models: (
        await sorbetOk(daemon, 'models-list', { configId: CONFIG_ID, providerId: provider.id })
      ).models,
      settings: (await sorbetOk(daemon, 'host-settings-get')).settings,
    });
    const before = await read();
    assert.equal(before.credentials.length, 1);

    await daemon.stop({ preserveTmp: true });
    daemon = await startDaemon({ target: second, tmpRoot, homeDir, dataDir, extraEnv });
    assert.deepEqual(await read(), before);
    // Sorbet refuses to delete a Provider a Session references, so remove an unused one.
    const unused = await sorbetOk(daemon, 'providers-create', {
      configId: CONFIG_ID,
      provider: {
        name: 'Unused',
        protocol: 'openai-responses',
        baseUrl: endpoint.baseUrl,
        models: [],
      },
    });
    await sorbetOk(daemon, 'providers-delete', {
      configId: CONFIG_ID,
      providerId: unused.provider.id,
    });
    assert.deepEqual(await read(), before);
  } finally {
    await daemon.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    endpoint.close();
  }
});

test('10.3 another device manages Sorbet through the sealed Streams exchange', async (t) => {
  const nodeCloud = path.join(REPO_ROOT, 'apps/cli/dist/index.js');
  if (getParityTarget() === 'node' && !fs.existsSync(nodeCloud))
    return t.skip('the TS cloud build is missing');
  const workspaceId = `ws-sorbet-${crypto.randomUUID().slice(0, 8)}`;
  const userId = 'user-sorbet-parity';
  const cliToken = 'lody_cli_parity_sorbet_token';
  const machineId = crypto.randomUUID();
  const cloud = await startFakeCloudServer({ workspaceId, userId, cliToken });
  const daemon = await startDaemon({
    platform: 'cloud',
    extraEnv: {
      ...extraEnv,
      LODY_AUTH_URL: cloud.baseUrl,
      LODY_AUTH_SITE_URL: cloud.baseUrl,
      LODY_SERVER_URL: cloud.baseUrl,
      LODY_LORO_STREAMS_WS_ENABLED: 'false',
    },
    beforeStart: ({ dataDir }) => {
      fs.writeFileSync(path.join(dataDir, 'machine-id'), `${machineId}\n`);
      fs.writeFileSync(
        path.join(dataDir, 'credentials.json'),
        JSON.stringify({
          version: 3,
          token: cliToken,
          user: { id: userId, email: 'parity@lody.test', name: 'Parity' },
          machine: { machineId, machineName: 'Parity' },
          createdAt: new Date().toISOString(),
        })
      );
    },
  });
  const client = new LoroStreamsMachineRpcClient({
    workspaceId,
    machineId,
    streamClient: createLoroStreamsJsonStreamClient({
      bucketId: 'lody',
      baseUrl: cloud.baseUrl,
      getToken: async () => 'parity-cloud-streams-token',
    }),
  });
  /** The same exchange as `executeSealedMachineRpc` in the renderer. */
  const remote = async (operation: { method: string; params: object }) => {
    const requestId = crypto.randomUUID();
    const prepared = await client.requestMachineSorbetControl({
      action: 'prepare',
      requestId,
      rpcSecretVersion: 2,
    });
    assert.equal(prepared?.action, 'prepare', JSON.stringify(prepared));
    const context = JSON.stringify([
      'machine/sorbet-control',
      workspaceId,
      machineId,
      requestId,
      prepared.runtimeNonce,
    ]);
    const recipient = await createRpcSecretRecipient();
    const executed = await client.requestMachineSorbetControl({
      action: 'execute',
      requestId,
      runtimeNonce: prepared.runtimeNonce,
      operationEnvelope: await encryptRpcSecret(
        prepared.operationPublicKey,
        JSON.stringify(operation),
        context
      ),
      responseKey: recipient.publicKey,
    });
    if (executed?.action !== 'execute') return executed;
    return JSON.parse(await recipient.decrypt(executed.resultEnvelope, context)).result;
  };
  try {
    await registerSorbet(daemon, workspaceId);
    await client.start();
    const provider = {
      name: 'Remote endpoint',
      protocol: 'openai-responses',
      baseUrl: 'https://remote-endpoint.invalid/v1',
      models: [],
    };
    const created = await remote({
      method: 'sorbet/providers-create',
      params: { configId: CONFIG_ID, provider },
    });
    assert.equal(created?.type, 'sorbet/providers-create', JSON.stringify(created));
    const listed = await remote({
      method: 'sorbet/providers-list',
      params: { configId: CONFIG_ID },
    });
    assert.deepEqual(listed.providers, [{ ...provider, id: created.provider.id }]);
    const refused = await remote({
      method: 'sorbet/providers-list',
      params: { configId: 'cfg-absent' },
    });
    assert.notEqual(refused?.type, 'sorbet/providers-list');
    const rpcTraffic = [...cloud.streams]
      .filter(([key]) => decodeURIComponent(key).includes(':rpc:'))
      .flatMap(([, stream]) => stream.bodies.map((body) => Buffer.from(body).toString()))
      .join();
    assert.ok(rpcTraffic.includes('machine/sorbet-control'));
    assert.equal(rpcTraffic.includes('remote-endpoint'), false);
  } finally {
    client.stop();
    await daemon.stop();
    await cloud.close();
  }
});
