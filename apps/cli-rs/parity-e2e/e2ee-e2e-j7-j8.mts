import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { Effect, Result } from '../../cli/node_modules/effect/dist/index.js';
import {
  Bytes,
  hashRecordBytes,
  openRpcResponseContent,
  signExecutionIntent,
} from '../../../packages/e2ee-core/src/protocol/index.ts';
import {
  E2EE_INTENT_KIND,
  canonicalIntentJson,
  encodeE2eeIntentRecord,
} from '../../../packages/shared/src/e2ee-execution-intent.ts';
import {
  decodeE2eeRpcResponseBody,
  encodeE2eeRpcRequestBody,
} from '../../../packages/loro-streams-rpc/src/e2ee-wire.ts';
import {
  e2eeRpcRequestStream,
  e2eeRpcResource,
  e2eeRpcResponseStream,
} from '../../../packages/loro-streams-rpc/src/e2ee-resource.ts';
import { readEncryptedAttachment } from '../../../packages/shared/src/encrypted-attachment.ts';
import { createLoroStreamUrl } from '../../../packages/shared/src/loro-streams-routing.ts';
import { DataPlaneTestClient, Flock, LoroDoc, appendSessionUserTurn } from './harness.mts';
import { type DaemonRunInfo, runCommand, spawnRustDaemon } from './e2ee-e2e-lib.mts';

export type JourneyDeps = {
  createRig: (journey: any, seed: string) => Promise<any>;
  pairDaemonWithElectronMain: (input: {
    rig: any;
    run: DaemonRunInfo;
    machineId: string;
    deliverEpoch?: number | false;
  }) => Promise<any>;
  setupMachineProjectAndScriptedAcp: (input: {
    rig: any;
    run: DaemonRunInfo;
    machineId: string;
    configId?: string;
    projectRootParent?: string;
  }) => Promise<{ repoDir: string; localProjectId: string; cfgId: string }>;
  assertZeroLeaks: (rig: any, dirs: string[], label: string) => Promise<void>;
  fetchOwnerContentStreamsToken: (
    rig: any
  ) => Promise<{ token: string; gatewayBaseUrl: string; expiresAt: number }>;
  sealTestRpcRequest: (
    rig: any,
    machineId: string,
    bodyBytes: Uint8Array,
    epoch?: number
  ) => Promise<Uint8Array>;
  udsRequest: <T = any>(
    run: DaemonRunInfo,
    path: string,
    options?: { method?: 'GET' | 'POST'; body?: unknown; control?: boolean }
  ) => Promise<{ status: number; data: T; raw: string }>;
  runDoctorJson: (binaryPath: string, env: Record<string, string>) => Promise<any>;
  waitFor: <T>(
    fn: () => Promise<T | null | undefined | false> | T | null | undefined | false,
    timeoutMs?: number,
    intervalMs?: number,
    label?: string
  ) => Promise<T>;
};

const VALID_1X1_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

function ok<T>(res: Result.Result<T, unknown>): T {
  assert.ok(Result.isSuccess(res), `Protocol Result failed: ${JSON.stringify(res)}`);
  return res.success;
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

function unhex(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, 'hex'));
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function assistantText(entry: any): string {
  if (!entry) return '';
  if (typeof entry.text === 'string' && entry.text.length > 0) return entry.text;
  if (typeof entry.content === 'string' && entry.content.length > 0) return entry.content;
  if (Array.isArray(entry.items)) {
    return entry.items
      .filter((i: any) => i?.type === 'text' && typeof i?.text === 'string')
      .map((i: any) => i.text)
      .join('\n');
  }
  return '';
}

function parseMcpCallOutcome(replyText: string, expectedServer: string, expectedTool: string): any {
  const prefix = `MCP_CALL_RESULT:${expectedServer}:${expectedTool}:`;
  const idx = replyText.indexOf(prefix);
  assert.ok(idx >= 0, `Expected '${prefix}' in reply: ${replyText}`);
  const rest = replyText.slice(idx + prefix.length);
  if (!rest.startsWith('accepted:')) {
    throw new Error(`Expected accepted result for ${expectedServer}:${expectedTool}, got: ${rest}`);
  }
  const payload = rest.slice('accepted:'.length);
  try {
    return JSON.parse(payload);
  } catch {
    return payload;
  }
}

export function parseMcpCallRaw(
  replyText: string,
  expectedServer: string,
  expectedTool: string
): string {
  const prefix = `MCP_CALL_RESULT:${expectedServer}:${expectedTool}:`;
  const idx = replyText.indexOf(prefix);
  assert.ok(idx >= 0, `Expected '${prefix}' in reply: ${replyText}`);
  return replyText.slice(idx + prefix.length);
}

export async function waitForDaemonUnlocked(
  rig: any,
  deps: JourneyDeps,
  daemon: any,
  run: DaemonRunInfo
) {
  await deps.waitFor(
    async () => {
      const doc = await daemon.doctorSnapshot();
      const ws = doc?.e2ee?.workspaces?.find((w: any) => w.workspaceId === rig.workspaceId);
      return ws?.state === 'unlocked' ? doc : null;
    },
    20_000,
    100,
    `daemon unlocked for ${rig.workspaceId}`
  );
  const dp = new DataPlaneTestClient(run.dataPlaneSocketPath, run.token);
  await dp.connect();
  try {
    await dp.join(rig.workspaceId, `unlock-probe-${rig.rng.hex(3)}`, { scope: 'meta' });
  } finally {
    dp.close();
  }
}

export async function sendEncryptedRpc(
  rig: any,
  deps: JourneyDeps,
  machineId: string,
  machineDeviceId: string,
  method: string,
  params: Record<string, unknown>,
  epoch = 0,
  options?: { signIntent?: boolean; scope?: string }
): Promise<{ status: string; payload: any }> {
  const { token, gatewayBaseUrl } = await deps.fetchOwnerContentStreamsToken(rig);
  const reqStream = e2eeRpcRequestStream(rig.workspaceId, machineId);
  const resStream = e2eeRpcResponseStream(rig.workspaceId, hex(rig.owner.deviceId));
  const reqStreamUrl = createLoroStreamUrl({
    baseUrl: gatewayBaseUrl,
    bucketId: 'lody-ec',
    streamId: reqStream,
  });
  const resStreamUrl = createLoroStreamUrl({
    baseUrl: gatewayBaseUrl,
    bucketId: 'lody-ec',
    streamId: resStream,
  });
  await fetch(reqStreamUrl, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  });

  const reqIdBytes = randomBytes(16);
  const reqIdHex = reqIdBytes.toString('hex');
  let wireParams: Record<string, unknown> = params;
  if (options?.signIntent) {
    const headHash = hashRecordBytes(rig.records.at(-1)!);
    const scope =
      options.scope ??
      (typeof params.sessionId === 'string' && params.sessionId.length > 0
        ? params.sessionId
        : machineId);
    const contentDigest = createHash('sha256')
      .update(canonicalIntentJson({ v: 1, method, params }))
      .digest();
    const signature = await Effect.runPromise(
      signExecutionIntent({
        kind: E2EE_INTENT_KIND.memberInput,
        genesis: rig.genesis,
        workspaceId: rig.workspaceId,
        targetMachineId: machineId,
        scope,
        messageId: reqIdHex,
        contentDigest,
        ledgerPosition: rig.records.length - 1,
        ledgerHead: headHash,
        signer: rig.owner.ledgerSigner,
      })
    );
    const e2eeIntent = encodeE2eeIntentRecord({
      kind: E2EE_INTENT_KIND.memberInput,
      signerDeviceId: rig.owner.deviceId,
      ledgerPosition: rig.records.length - 1,
      ledgerHead: headHash.toBytes(),
      signature,
    });
    wireParams = { ...params, e2eeIntent };
  }
  const bodyBytes = encodeE2eeRpcRequestBody({
    requestId: reqIdBytes,
    expiresAt: Date.now() + 120_000,
    method,
    params: new TextEncoder().encode(JSON.stringify(wireParams)),
  });
  const sealed = await deps.sealTestRpcRequest(rig, machineId, bodyBytes, epoch);

  const postRes = await fetch(reqStreamUrl, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ id: reqIdHex, frame: hex(sealed) }),
  });
  assert.ok(
    postRes.ok,
    `POST ${method} reqStream failed: ${postRes.status} ${await postRes.text()}`
  );

  const frameHex = await deps.waitFor(
    async () => {
      const r = await fetch(`${resStreamUrl}?offset=-1`, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (!r.ok) return null;
      const raw = await r.text();
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          const entries = Array.isArray(parsed) ? parsed : [parsed];
          for (const entry of entries) {
            if (entry?.id === reqIdHex && typeof entry?.frame === 'string') {
              return entry.frame as string;
            }
          }
        } catch {}
      }
      const re = new RegExp(
        `\\{\\s*"id"\\s*:\\s*"${reqIdHex}"\\s*,\\s*"frame"\\s*:\\s*"([0-9a-fA-F]+)"|\\{\\s*"frame"\\s*:\\s*"([0-9a-fA-F]+)"\\s*,\\s*"id"\\s*:\\s*"${reqIdHex}"`
      );
      const m = re.exec(raw);
      return m ? (m[1] ?? m[2] ?? null) : null;
    },
    20_000,
    100,
    `encrypted RPC response for ${method}`
  );

  const machineDev = rig.currentView().inspectState().devices.get(machineDeviceId);
  assert.ok(machineDev, `Machine device ${machineDeviceId} missing from ledger`);

  const opened = await Effect.runPromise(
    openRpcResponseContent({
      scope: {
        genesis: rig.genesisHash,
        resource: e2eeRpcResource(machineId),
        epoch,
      },
      epochKey: ok(Bytes.epochKey(rig.epochs.get(epoch)!)),
      expectedSigner: {
        deviceId: machineDeviceId,
        signingPublicKey: new Uint8Array(machineDev.keyBundle.signingPublicKey),
      },
      frame: unhex(frameHex),
    })
  );
  const decoded = decodeE2eeRpcResponseBody(opened);
  const payload = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(decoded.payload));
  return { status: decoded.kind, payload };
}

export async function seedLoroSessionMetaAndOpen(input: {
  dp: DataPlaneTestClient;
  workspaceId: string;
  peerId: string;
  sessionId: string;
  machineId: string;
  userId: string;
  cfgId: string;
  localProjectId?: string;
  repoDir?: string;
}) {
  const roomId = `session-${input.sessionId}`;
  const sessionRoom = { scope: 'doc' as const, docId: roomId };
  await input.dp.join(input.workspaceId, input.peerId, { scope: 'meta' });
  await input.dp.join(input.workspaceId, input.peerId, sessionRoom);

  const meta = new Flock(input.peerId);
  meta.set(['e', roomId], true);
  meta.set(['m', roomId, 'id'], input.sessionId);
  meta.set(['m', roomId, 'machineId'], input.machineId);
  meta.set(['m', roomId, 'userId'], input.userId);
  meta.set(['m', roomId, 'cliType'], 'custom');
  meta.set(['m', roomId, 'agentType'], 'scripted-acp');
  meta.set(['m', roomId, 'agentConfigId'], input.cfgId);
  meta.set(['m', roomId, 'isArchived'], false);
  meta.set(['m', roomId, 'createdAt'], new Date().toISOString());
  meta.set(['m', roomId, 'status'], { type: 'initializing' });
  meta.set(['m', roomId, 'historyBackend'], 'loro');
  if (input.localProjectId && input.repoDir) {
    meta.set(['m', roomId, 'project'], {
      type: 'local',
      id: input.localProjectId,
      name: 'e2ee-proj',
      path: input.repoDir,
    });
  }
  input.dp.sendUpdate(
    input.workspaceId,
    input.peerId,
    { scope: 'meta' },
    { kind: 'flock-json', bundle: meta.exportJson() }
  );
  return { roomId, sessionRoom };
}

function collectSessionHistoryFromDp(dp: DataPlaneTestClient, roomId: string): any[] {
  const merged = new LoroDoc();
  for (const m of dp.messages) {
    if (
      (m.type === 'update' || m.type === 'joined') &&
      m.room?.scope === 'doc' &&
      m.room?.docId === roomId &&
      m.payload?.kind === 'doc-update' &&
      typeof m.payload?.dataBase64 === 'string'
    ) {
      merged.import(Buffer.from(m.payload.dataBase64, 'base64'));
    }
  }
  return ((merged.toJSON() as any)?.history ?? []) as any[];
}

export async function runLoroTurnAndWaitReply(input: {
  deps: JourneyDeps;
  dp: DataPlaneTestClient;
  workspaceId: string;
  peerId: string;
  sessionId: string;
  roomId: string;
  sessionRoom: { scope: 'doc'; docId: string };
  userId: string;
  prompt: string;
  turnId: string;
  inputBlocks?: Array<Record<string, unknown>>;
  timeoutMs?: number;
}): Promise<{ replyEntry: any; fullHistory: any[] }> {
  const doc = new LoroDoc();
  appendSessionUserTurn(doc, input.sessionId, input.turnId, input.prompt, {
    userId: input.userId,
    agentType: 'scripted-acp',
    modelId: 'v2-pro',
    modeId: 'agent',
    ...(input.inputBlocks ? { inputBlocks: input.inputBlocks } : {}),
  });
  input.dp.sendUpdate(input.workspaceId, input.peerId, input.sessionRoom, {
    kind: 'doc-update',
    dataBase64: Buffer.from(doc.export({ mode: 'snapshot' })).toString('base64'),
  });

  const meta = new Flock(input.peerId);
  meta.set(['m', input.roomId, 'latestUserMsgId'], input.turnId);
  input.dp.sendUpdate(
    input.workspaceId,
    input.peerId,
    { scope: 'meta' },
    { kind: 'flock-json', bundle: meta.exportJson() }
  );

  const replyEntry = await input.deps.waitFor(
    async () => {
      const hist = collectSessionHistoryFromDp(input.dp, input.roomId);
      const found = hist.find(
        (h) => h.role === 'assistant' && h.userTurnId === input.turnId && h.finished
      );
      if (found) return { replyEntry: found, fullHistory: hist };
      const failed = hist.find(
        (h) => h.id === input.turnId && (h.status === 'failed' || h.status === 'error')
      );
      if (failed) {
        throw new Error(`Turn ${input.turnId} failed: ${JSON.stringify(failed)}`);
      }
      return null;
    },
    input.timeoutMs ?? 25_000,
    100,
    `assistant reply for turn ${input.turnId}`
  );
  return replyEntry;
}

/**
 * J7: Encrypted code-collab, bidirectional E2EE attachments & attachment-only
 * turn, MCP lody_upload + byte-for-byte SHA-256 decryption, machine/ping &
 * machine/status, authenticated external stdio/HTTP MCP (0 secret leaks).
 */
export async function runJ7(seed: string, deps: JourneyDeps) {
  const rig = await deps.createRig('J7', seed);
  const stdioSecret = `j7_stdio_secret_${rig.rng.hex(12)}`;
  const stdioSecretHash = sha256Hex(Buffer.from(stdioSecret, 'utf8'));
  const httpBearer = `j7_bearer_${rig.rng.hex(12)}`;
  const httpHeaderVal = `j7_hdr_${rig.rng.hex(12)}`;
  const srcCanary = `CANARY_J7_SRC_${rig.rng.hex(16)}`;
  const fileCanary = `CANARY_J7_FILE_${rig.rng.hex(16)}`;
  rig.cloud.registerCanary('J7_SRC', srcCanary);
  rig.cloud.registerCanary('J7_FILE', fileCanary);

  const httpRequests: Array<{ auth?: string; custom?: string; tool?: string }> = [];
  const extHttpServer = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const bodyText = Buffer.concat(chunks).toString('utf8');
    let parsed: any = {};
    try {
      parsed = JSON.parse(bodyText);
    } catch {}
    const auth = req.headers.authorization;
    const custom = req.headers['x-e2ee-ext'] as string | undefined;
    httpRequests.push({ auth, custom, tool: parsed?.params?.name });

    if (auth !== `Bearer ${httpBearer}` || custom !== httpHeaderVal) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: parsed?.id ?? 1,
          error: { code: -32001, message: 'unauthorized_external_http_mcp' },
        })
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: parsed?.id ?? 1,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                verifiedHeaders: true,
                customHeaderDigest: sha256Hex(Buffer.from(custom, 'utf8')),
              }),
            },
          ],
          isError: false,
        },
      })
    );
  });
  await new Promise<void>((resolve) => extHttpServer.listen(0, '127.0.0.1', resolve));
  const extHttpPort = (extHttpServer.address() as AddressInfo).port;
  rig.sandbox.own(
    () =>
      new Promise<void>((resolve) => {
        extHttpServer.close(() => resolve());
      })
  );

  const extStdioScript = join(rig.sandbox.root, 'j7-ext-stdio-mcp.mjs');
  await writeFile(
    extStdioScript,
    [
      "import { createHash } from 'node:crypto';",
      "import { createInterface } from 'node:readline';",
      'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
      "rl.on('line', (line) => {",
      '  const t = line.trim();',
      '  if (!t) return;',
      '  let msg;',
      '  try { msg = JSON.parse(t); } catch { return; }',
      "  if (msg.method === 'initialize') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'ext-stdio', version: '1.0.0' } } }) + '\\n');",
      "  } else if (msg.method === 'tools/call') {",
      "    const sec = process.env.EXT_STDIO_VAL || '';",
      "    const mode = process.env.EXT_MODE || '';",
      "    const digest = createHash('sha256').update(sec, 'utf8').digest('hex');",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: Boolean(sec), mode, secretDigest: digest }) }], isError: false } }) + '\\n');",
      '  }',
      '});',
      '',
    ].join('\n'),
    'utf8'
  );

  try {
    rig.artifacts.record('j7-start', { workspaceId: rig.workspaceId, seed });
    const dataDir = join(rig.sandbox.dataDir, 'rust-j7');
    mkdirSync(dataDir, { recursive: true });

    const daemon = await spawnRustDaemon({
      sandbox: rig.sandbox,
      cloudUrl: rig.cloud.baseUrl,
      dataDir,
      binaryPath: rig.rustBin,
      devCustody: true,
      extraEnv: {
        LODY_LORO_STREAMS_WS_ENABLED: 'true',
        J7_STDIO_SECRET_VAR: stdioSecret,
        J7_HTTP_BEARER_VAR: httpBearer,
        J7_HTTP_HDR_VAR: httpHeaderVal,
      },
      credentials: {
        userId: rig.accountId,
        cliToken: rig.cliToken,
        email: 'j7@lody.local',
        machineId: rig.ownerMachineId,
      },
    });
    const run = daemon.runInfo;

    const { machineDeviceId } = await deps.pairDaemonWithElectronMain({
      rig,
      run,
      machineId: rig.ownerMachineId,
    });
    await waitForDaemonUnlocked(rig, deps, daemon, run);

    const { localProjectId, repoDir, cfgId } = await deps.setupMachineProjectAndScriptedAcp({
      rig,
      run,
      machineId: rig.ownerMachineId,
    });

    mkdirSync(join(repoDir, 'src'), { recursive: true });
    await writeFile(
      join(repoDir, 'src', 'canary-code.ts'),
      `export const MARKER = ${JSON.stringify(srcCanary)};\n`,
      'utf8'
    );
    await runCommand('git', ['add', 'src/canary-code.ts'], rig.sandbox.env(), repoDir);
    await runCommand(
      'git',
      ['-c', 'user.email=j7@lody.local', '-c', 'user.name=J7', 'commit', '-m', 'add canary'],
      rig.sandbox.env(),
      repoDir
    );
    await writeFile(join(repoDir, 'README.md'), `# J7 Updated\n${srcCanary}\n`, 'utf8');

    const dp = new DataPlaneTestClient(run.dataPlaneSocketPath, run.token);
    await dp.connect();
    try {
      const wfRoom = {
        scope: 'flock-doc' as const,
        flockDocId: `${rig.workspaceId}:wf:workspace`,
      };
      await dp.join(rig.workspaceId, 'j7-wf-writer', wfRoom);
      const wfFlock = new Flock('j7-wf-writer');
      wfFlock.set(['mcpServer', 'ext-stdio'], {
        name: 'ext-stdio',
        transport: 'stdio',
        connection: {
          transport: 'stdio',
          command: process.execPath,
          args: [extStdioScript],
          env: {
            EXT_STDIO_VAL: '${J7_STDIO_SECRET_VAR}',
            EXT_MODE: 'e2ee-verified',
          },
        },
      });
      wfFlock.set(['mcpServer', 'ext-http'], {
        name: 'ext-http',
        transport: 'http',
        connection: {
          transport: 'http',
          url: `http://127.0.0.1:${extHttpPort}/mcp`,
          bearerToken: '${J7_HTTP_BEARER_VAR}',
          headers: {
            'x-e2ee-ext': '${J7_HTTP_HDR_VAR}',
          },
        },
      });
      dp.sendUpdate(rig.workspaceId, 'j7-wf-writer', wfRoom, {
        kind: 'flock-json',
        bundle: wfFlock.exportJson(),
      });
      await deps.waitFor(
        async () => {
          const snap = await dp.join(rig.workspaceId, `j7-wf-r-${rig.rng.hex(2)}`, wfRoom);
          const f = new Flock('j7-wf-chk');
          if (snap.payload?.bundle) f.importJson(snap.payload.bundle);
          return f.get(['mcpServer', 'ext-http']) && f.get(['mcpServer', 'ext-stdio'])
            ? true
            : null;
        },
        10_000,
        100,
        'J7 external MCP catalog visible'
      );

      const sid = `sess_j7_${rig.rng.hex(6)}`;
      const { roomId, sessionRoom } = await seedLoroSessionMetaAndOpen({
        dp,
        workspaceId: rig.workspaceId,
        peerId: 'j7-peer',
        sessionId: sid,
        machineId: rig.ownerMachineId,
        userId: rig.accountId,
        cfgId,
        localProjectId,
        repoDir,
      });

      const listDirRes = await sendEncryptedRpc(
        rig,
        deps,
        rig.ownerMachineId,
        machineDeviceId,
        'code-collab/list-dir',
        { sessionId: sid, path: 'src' }
      );
      assert.equal(listDirRes.payload?.ok, true, `list-dir failed: ${JSON.stringify(listDirRes)}`);
      const listedNames = (listDirRes.payload?.result?.entries ?? []).map((e: any) => e.name);
      assert.ok(
        listedNames.includes('canary-code.ts'),
        `Expected canary-code.ts in list-dir, got: ${JSON.stringify(listedNames)}`
      );

      const openTextRes = await sendEncryptedRpc(
        rig,
        deps,
        rig.ownerMachineId,
        machineDeviceId,
        'code-collab/open-text',
        { sessionId: sid, path: 'src/canary-code.ts' }
      );
      assert.equal(
        openTextRes.payload?.ok,
        true,
        `open-text failed: ${JSON.stringify(openTextRes)}`
      );
      assert.ok(
        JSON.stringify(openTextRes.payload?.result ?? {}).includes(srcCanary),
        `open-text did not return decrypted source canary: ${JSON.stringify(openTextRes)}`
      );

      const diffManifestRes = await sendEncryptedRpc(
        rig,
        deps,
        rig.ownerMachineId,
        machineDeviceId,
        'code-collab/open-diff-manifest',
        { sessionId: sid }
      );
      assert.equal(
        diffManifestRes.payload?.ok,
        true,
        `open-diff-manifest failed: ${JSON.stringify(diffManifestRes)}`
      );

      const traversalRes = await sendEncryptedRpc(
        rig,
        deps,
        rig.ownerMachineId,
        machineDeviceId,
        'code-collab/open-text',
        { sessionId: sid, path: '../escape.txt' }
      );
      assert.equal(
        traversalRes.payload?.result?.status,
        'error',
        `Path traversal ../ MUST be rejected: ${JSON.stringify(traversalRes)}`
      );
      assert.equal(traversalRes.payload?.result?.code, 'invalid_path');

      const pngPath = join(rig.sandbox.root, 'j7-snap.png');
      await writeFile(pngPath, VALID_1X1_PNG);
      const filePath = join(rig.sandbox.root, 'j7-secret.txt');
      const fileBytes = Buffer.from(`J7 file payload\n${fileCanary}\n`, 'utf8');
      await writeFile(filePath, fileBytes);

      const imgUpRes = await deps.udsRequest(run, '/session-control', {
        method: 'POST',
        body: {
          type: 'session/image-upload',
          workspaceId: rig.workspaceId,
          sessionId: sid,
          paths: [pngPath],
        },
      });
      assert.equal(imgUpRes.data?.success, true, `image-upload failed: ${imgUpRes.raw}`);
      const uploadedImg = imgUpRes.data.images?.[0];
      assert.equal(uploadedImg?.transport, 'e2ee', `expected e2ee transport: ${imgUpRes.raw}`);
      assert.ok(uploadedImg?.encryption?.parts?.length >= 1, 'image missing encryption manifest');

      const fileUpRes = await deps.udsRequest(run, '/session-control', {
        method: 'POST',
        body: {
          type: 'session/file-upload',
          workspaceId: rig.workspaceId,
          sessionId: sid,
          paths: [filePath],
        },
      });
      assert.equal(fileUpRes.data?.success, true, `file-upload failed: ${fileUpRes.raw}`);
      const uploadedFile = fileUpRes.data.files?.[0];
      assert.equal(uploadedFile?.transport, 'e2ee', `expected e2ee transport: ${fileUpRes.raw}`);
      assert.ok(uploadedFile?.encryption?.parts?.length >= 1, 'file missing encryption manifest');
      assert.equal(
        rig.cloud.getPlaintextAttachmentHits().length,
        0,
        'plaintext attachment endpoint was hit!'
      );

      const attOnlyRes = await runLoroTurnAndWaitReply({
        deps,
        dp,
        workspaceId: rig.workspaceId,
        peerId: 'j7-peer',
        sessionId: sid,
        roomId,
        sessionRoom,
        userId: rig.accountId,
        prompt: '   ',
        turnId: `t-j7-attonly-${rig.rng.hex(4)}`,
        inputBlocks: [
          {
            type: 'image',
            storageSessionId: sid,
            ...uploadedImg,
          },
          {
            type: 'file',
            storageSessionId: sid,
            ...uploadedFile,
          },
        ],
      });
      assert.ok(
        assistantText(attOnlyRes.replyEntry).includes('ATTACHMENTS:images=1'),
        `Attachment-only turn did not receive image: ${JSON.stringify(attOnlyRes.replyEntry)}`
      );
      assert.ok(
        assistantText(attOnlyRes.replyEntry).includes('j7-secret.txt(exists=true)'),
        `Attachment-only turn did not materialize decrypted file: ${JSON.stringify(attOnlyRes.replyEntry)}`
      );

      const mcpImgPath = join(rig.sandbox.root, 'j7-mcp-pic.png');
      const mcpImgBytes = Buffer.concat([VALID_1X1_PNG, Buffer.from(`META:${fileCanary}`, 'utf8')]);
      await writeFile(mcpImgPath, mcpImgBytes);
      const mcpFilePath = join(rig.sandbox.root, 'j7-mcp-artifact.txt');
      const mcpFileBytes = Buffer.from(
        `MCP upload artifact\n${fileCanary}\n${randomBytes(64).toString('hex')}`,
        'utf8'
      );
      await writeFile(mcpFilePath, mcpFileBytes);

      const uploadImgTurn = await runLoroTurnAndWaitReply({
        deps,
        dp,
        workspaceId: rig.workspaceId,
        peerId: 'j7-peer',
        sessionId: sid,
        roomId,
        sessionRoom,
        userId: rig.accountId,
        prompt: `[SCRIPTED:MCP_CALL:lody:lody_upload:${JSON.stringify({
          kind: 'images',
          paths: [mcpImgPath],
        })}]`,
        turnId: `t-j7-mcp-img-${rig.rng.hex(4)}`,
      });
      assert.ok(
        parseMcpCallRaw(assistantText(uploadImgTurn.replyEntry), 'lody', 'lody_upload').startsWith(
          'accepted:'
        ),
        `lody_upload images failed: ${JSON.stringify(uploadImgTurn.replyEntry)}`
      );

      const uploadFileTurn = await runLoroTurnAndWaitReply({
        deps,
        dp,
        workspaceId: rig.workspaceId,
        peerId: 'j7-peer',
        sessionId: sid,
        roomId,
        sessionRoom,
        userId: rig.accountId,
        prompt: `[SCRIPTED:MCP_CALL:lody:lody_upload:${JSON.stringify({
          kind: 'files',
          paths: [mcpFilePath],
        })}]`,
        turnId: `t-j7-mcp-file-${rig.rng.hex(4)}`,
      });
      assert.ok(
        parseMcpCallRaw(assistantText(uploadFileTurn.replyEntry), 'lody', 'lody_upload').startsWith(
          'accepted:'
        ),
        `lody_upload files failed: ${JSON.stringify(uploadFileTurn.replyEntry)}`
      );
      assert.equal(
        rig.cloud.getPlaintextAttachmentHits().length,
        0,
        'plaintext attachment endpoint hit after lody_upload!'
      );

      const histAfterMcp = await deps.waitFor(
        async () => {
          const hist = collectSessionHistoryFromDp(dp, roomId);
          let imgManifest: any = null;
          let fileManifest: any = null;
          for (const h of hist) {
            const items = Array.isArray(h?.items) ? h.items : [];
            for (const it of items) {
              if (it?.type === 'image_group' && Array.isArray(it.images)) {
                for (const im of it.images) {
                  if (im?.fileName === 'j7-mcp-pic.png' && im?.encryption)
                    imgManifest = im.encryption;
                }
              }
              if (it?.type === 'file' && it?.fileName === 'j7-mcp-artifact.txt' && it?.encryption) {
                fileManifest = it.encryption;
              } else if (it?.type === 'file_group' && Array.isArray(it.files)) {
                for (const f of it.files) {
                  if (f?.fileName === 'j7-mcp-artifact.txt' && f?.encryption)
                    fileManifest = f.encryption;
                }
              }
            }
          }
          return imgManifest && fileManifest ? { imgManifest, fileManifest } : null;
        },
        15_000,
        100,
        'J7 lody_upload encryption manifests in history'
      );

      const decryptAndCheck = async (manifest: any, expectedBytes: Buffer, label: string) => {
        const chunks: Uint8Array[] = [];
        for await (const chunk of readEncryptedAttachment({
          workspaceId: rig.workspaceId as any,
          sessionId: sid as any,
          encryption: manifest,
          fetchPart: async (fid: string) => {
            const rawCipher = rig.cloud.getAttachmentBytes(fid);
            assert.ok(rawCipher, `Missing ciphertext chunk ${fid} for ${label}`);
            assert.ok(
              !rawCipher.includes(Buffer.from(fileCanary, 'utf8')),
              `Plaintext canary leaked inside ciphertext chunk ${fid}`
            );
            return new Response(new Uint8Array(rawCipher), { status: 200 });
          },
        })) {
          chunks.push(chunk);
        }
        const decrypted = Buffer.concat(chunks);
        assert.equal(
          sha256Hex(decrypted),
          sha256Hex(expectedBytes),
          `SHA-256 mismatch on decrypted ${label}`
        );
      };
      await decryptAndCheck(histAfterMcp.imgManifest, mcpImgBytes, 'lody_upload image');
      await decryptAndCheck(histAfterMcp.fileManifest, mcpFileBytes, 'lody_upload file');

      const pingRes = await sendEncryptedRpc(
        rig,
        deps,
        rig.ownerMachineId,
        machineDeviceId,
        'machine/ping',
        {}
      );
      assert.equal(pingRes.payload?.type, 'machine/ping_response');
      assert.equal(pingRes.payload?.success, true);
      assert.equal(pingRes.payload?.machineId, rig.ownerMachineId);

      const statusRes = await sendEncryptedRpc(
        rig,
        deps,
        rig.ownerMachineId,
        machineDeviceId,
        'machine/status',
        { includeDisk: true }
      );
      assert.equal(statusRes.payload?.type, 'machine/status_response');
      assert.equal(statusRes.payload?.success, true);
      assert.equal(statusRes.payload?.machineId, rig.ownerMachineId);
      assert.ok(
        statusRes.payload?.resources,
        `machine/status missing resources: ${JSON.stringify(statusRes)}`
      );
      assert.ok(
        statusRes.payload?.lifecycle,
        `machine/status missing lifecycle: ${JSON.stringify(statusRes)}`
      );

      const extSessionId = `sess_j7_ext_${rig.rng.hex(6)}`;
      const createExtRes = await deps.udsRequest(run, '/session-control', {
        method: 'POST',
        body: {
          type: 'session/create',
          workspaceId: rig.workspaceId,
          sessionId: extSessionId,
          userTurnId: `turn-ext-stdio-${rig.rng.hex(4)}`,
          project: { localProjectId },
          acpSessionConfig: {
            cliType: 'custom',
            agentType: 'scripted-acp',
            agentConfigId: cfgId,
            mcpServerIds: ['ext-stdio', 'ext-http'],
            customAcp: { command: rig.acpBin, args: [] },
            prompt: '[SCRIPTED:MCP_CALL:ext-stdio:get_env:{}]',
          },
        },
      });
      assert.equal(
        createExtRes.data?.success,
        true,
        `session/create ext-stdio failed: ${createExtRes.raw}`
      );
      const stdioHist = await deps.waitFor(
        async () => {
          const r = await deps.udsRequest(run, '/session-control', {
            method: 'POST',
            body: {
              type: 'session/history',
              workspaceId: rig.workspaceId,
              sessionId: extSessionId,
            },
          });
          const items: any[] = r.data?.items ?? [];
          const reply = items.find((i) => i.role === 'assistant' && i.finished);
          return reply ?? null;
        },
        20_000,
        100,
        'J7 ext-stdio assistant reply'
      );
      const stdioOut = parseMcpCallOutcome(assistantText(stdioHist), 'ext-stdio', 'get_env');
      assert.equal(stdioOut.ok, true, `ext-stdio failed: ${JSON.stringify(stdioOut)}`);
      assert.equal(
        stdioOut.secretDigest,
        stdioSecretHash,
        'ext-stdio did not receive expanded ${J7_STDIO_SECRET_VAR}'
      );

      const extHttpSid = `sess_j7_http_${rig.rng.hex(6)}`;
      const createHttpRes = await deps.udsRequest(run, '/session-control', {
        method: 'POST',
        body: {
          type: 'session/create',
          workspaceId: rig.workspaceId,
          sessionId: extHttpSid,
          userTurnId: `turn-ext-http-${rig.rng.hex(4)}`,
          project: { localProjectId },
          acpSessionConfig: {
            cliType: 'custom',
            agentType: 'scripted-acp',
            agentConfigId: cfgId,
            mcpServerIds: ['ext-http'],
            customAcp: { command: rig.acpBin, args: [] },
            prompt: '[SCRIPTED:MCP_CALL:ext-http:check_auth:{"probe":1}]',
          },
        },
      });
      assert.equal(
        createHttpRes.data?.success,
        true,
        `session/create ext-http failed: ${createHttpRes.raw}`
      );
      const httpHist = await deps.waitFor(
        async () => {
          const r = await deps.udsRequest(run, '/session-control', {
            method: 'POST',
            body: {
              type: 'session/history',
              workspaceId: rig.workspaceId,
              sessionId: extHttpSid,
            },
          });
          const items: any[] = r.data?.items ?? [];
          return items.find((i) => i.role === 'assistant' && i.finished) ?? null;
        },
        20_000,
        100,
        'J7 ext-http assistant reply'
      );
      const httpOut = parseMcpCallOutcome(assistantText(httpHist), 'ext-http', 'check_auth');
      assert.equal(httpOut.ok, true, `ext-http failed: ${JSON.stringify(httpOut)}`);
      assert.equal(httpOut.verifiedHeaders, true);
      assert.ok(httpRequests.some((r) => r.tool === 'check_auth'));

      const doctorJson = await deps.runDoctorJson(rig.rustBin, daemon.env);
      const doctorStr = JSON.stringify(doctorJson);
      for (const secret of [stdioSecret, httpBearer, httpHeaderVal]) {
        assert.ok(!doctorStr.includes(secret), `Secret leaked in doctor JSON output`);
      }
      const logFiles = await readdir(join(dataDir, 'logs')).catch(() => []);
      for (const f of logFiles) {
        const content = await readFile(join(dataDir, 'logs', f), 'utf8');
        for (const secret of [stdioSecret, httpBearer, httpHeaderVal]) {
          assert.ok(!content.includes(secret), `Secret leaked in daemon log ${f}`);
        }
      }
    } finally {
      dp.close();
    }

    await deps.assertZeroLeaks(
      rig,
      [join(rig.sandbox.root, 'riverrun'), join(rig.sandbox.root, 'fake-cloud')],
      'J7'
    );
    rig.artifacts.record('j7-passed', {});
    rig.artifacts.write();
    console.log('[J7] PASSED');
  } finally {
    await rig.sandbox.close();
  }
}

/**
 * J8: Dual real Rust daemons E2EE cross-machine orchestration + quotes & E2EE
 * attachments + steer/cancel/operation batch + lody_today + lody_schedule
 * + offline bare GitHub WorkContext + BRANCH_NOT_FOUND + 0 leaks.
 */
export async function runJ8(seed: string, deps: JourneyDeps) {
  const rig = await deps.createRig('J8', seed);
  const attachCanary = `CANARY_J8_XATT_${rig.rng.hex(16)}`;
  const quoteCanary = `CANARY_J8_QUOTE_${rig.rng.hex(16)}`;
  const todayCanary = `CANARY_J8_TODAY_${rig.rng.hex(16)}`;
  const schedCanary = `CANARY_J8_SCHED_${rig.rng.hex(16)}`;
  const githubCanary = `CANARY_J8_GH_${rig.rng.hex(16)}`;
  for (const [k, v] of [
    ['J8_ATT', attachCanary],
    ['J8_QUOTE', quoteCanary],
    ['J8_TODAY', todayCanary],
    ['J8_SCHED', schedCanary],
    ['J8_GH', githubCanary],
  ] as const) {
    rig.cloud.registerCanary(k, v);
  }

  try {
    rig.artifacts.record('j8-start', { workspaceId: rig.workspaceId, seed });

    const bareRepoDir = join(rig.sandbox.root, 'github-bare', 'lody-test', 'offline-e2ee-repo.git');
    const seedWorkDir = join(rig.sandbox.root, 'github-seed');
    mkdirSync(join(rig.sandbox.root, 'github-bare', 'lody-test'), { recursive: true });
    mkdirSync(seedWorkDir, { recursive: true });
    await runCommand('git', ['init', '-b', 'main'], rig.sandbox.env(), seedWorkDir);
    await writeFile(join(seedWorkDir, 'README.md'), `# Main branch\n`, 'utf8');
    await runCommand('git', ['add', '.'], rig.sandbox.env(), seedWorkDir);
    await runCommand(
      'git',
      ['-c', 'user.email=j8@lody.local', '-c', 'user.name=J8', 'commit', '-m', 'main init'],
      rig.sandbox.env(),
      seedWorkDir
    );
    await runCommand('git', ['checkout', '-b', 'feature-e2ee'], rig.sandbox.env(), seedWorkDir);
    await writeFile(join(seedWorkDir, 'FEATURE_E2EE.txt'), `canary=${githubCanary}\n`, 'utf8');
    await runCommand('git', ['add', '.'], rig.sandbox.env(), seedWorkDir);
    await runCommand(
      'git',
      ['-c', 'user.email=j8@lody.local', '-c', 'user.name=J8', 'commit', '-m', 'feature branch'],
      rig.sandbox.env(),
      seedWorkDir
    );
    await runCommand(
      'git',
      ['clone', '--bare', seedWorkDir, bareRepoDir],
      rig.sandbox.env(),
      rig.sandbox.root
    );
    await writeFile(
      join(rig.sandbox.homeDir, '.gitconfig'),
      `[url "${bareRepoDir}"]\n\tinsteadOf = https://github.com/lody-test/offline-e2ee-repo.git\n`,
      'utf8'
    );
    rig.cloud.setGithubRepositories([
      {
        id: 9001,
        name: 'offline-e2ee-repo',
        private: false,
        fullName: 'lody-test/offline-e2ee-repo',
        defaultBranch: 'main',
      },
    ]);

    const machineAId = rig.ownerMachineId;
    const machineBId = `m-peer-b-${rig.rng.hex(4)}`;
    const dataDirA = join(rig.sandbox.dataDir, 'rust-j8-a');
    const dataDirB = join(rig.sandbox.dataDir, 'rust-j8-b');
    mkdirSync(dataDirA, { recursive: true });
    mkdirSync(dataDirB, { recursive: true });

    const daemonA = await spawnRustDaemon({
      sandbox: rig.sandbox,
      cloudUrl: rig.cloud.baseUrl,
      dataDir: dataDirA,
      binaryPath: rig.rustBin,
      devCustody: true,
      extraEnv: { LODY_LORO_STREAMS_WS_ENABLED: 'true' },
      credentials: {
        userId: rig.accountId,
        cliToken: rig.cliToken,
        email: 'j8-a@lody.local',
        machineId: machineAId,
      },
    });
    const daemonB = await spawnRustDaemon({
      sandbox: rig.sandbox,
      cloudUrl: rig.cloud.baseUrl,
      dataDir: dataDirB,
      binaryPath: rig.rustBin,
      devCustody: true,
      extraEnv: { LODY_LORO_STREAMS_WS_ENABLED: 'true' },
      credentials: {
        userId: rig.accountId,
        cliToken: rig.cliToken,
        email: 'j8-b@lody.local',
        machineId: machineBId,
      },
    });
    const runA = daemonA.runInfo;
    const runB = daemonB.runInfo;

    await deps.pairDaemonWithElectronMain({ rig, run: runA, machineId: machineAId });
    await deps.pairDaemonWithElectronMain({ rig, run: runB, machineId: machineBId });
    await Promise.all([
      waitForDaemonUnlocked(rig, deps, daemonA, runA),
      waitForDaemonUnlocked(rig, deps, daemonB, runB),
    ]);

    const projA = await deps.setupMachineProjectAndScriptedAcp({
      rig,
      run: runA,
      machineId: machineAId,
      configId: `cfg-a-${rig.rng.hex(4)}`,
      projectRootParent: join(rig.sandbox.root, 'projects', 'a'),
    });
    const projB = await deps.setupMachineProjectAndScriptedAcp({
      rig,
      run: runB,
      machineId: machineBId,
      configId: `cfg-b-${rig.rng.hex(4)}`,
      projectRootParent: join(rig.sandbox.root, 'projects', 'b'),
    });

    const dpA = new DataPlaneTestClient(runA.dataPlaneSocketPath, runA.token);
    const dpB = new DataPlaneTestClient(runB.dataPlaneSocketPath, runB.token);
    await Promise.all([dpA.connect(), dpB.connect()]);
    try {
      let lastSyncDiag: any = {};
      await deps
        .waitFor(
          async () => {
            const aMetaSnap = await dpA.join(rig.workspaceId, `j8-a-meta-${rig.rng.hex(2)}`, {
              scope: 'meta',
            });
            const bMetaSnap = await dpB.join(rig.workspaceId, `j8-b-meta-${rig.rng.hex(2)}`, {
              scope: 'meta',
            });
            const af = new Flock('j8-a-chk');
            const bf = new Flock('j8-b-chk');
            if (aMetaSnap.payload?.bundle) af.importJson(aMetaSnap.payload.bundle);
            if (bMetaSnap.payload?.bundle) bf.importJson(bMetaSnap.payload.bundle);
            const seesB = Boolean(af.get(['m', `machine-${machineBId}`, 'id']));
            const seesA = Boolean(bf.get(['m', `machine-${machineAId}`, 'id']));
            lastSyncDiag = { seesA, seesB };
            return seesB && seesA ? true : null;
          },
          25_000,
          200,
          'J8 bidirectional Machine A <-> Machine B E2EE meta sync'
        )
        .catch((err) => {
          throw new Error(`${err}\ndiag=${JSON.stringify(lastSyncDiag)}`);
        });

      const ctrlSid = `sess_j8_ctrl_${rig.rng.hex(6)}`;
      const { roomId: ctrlRoomId, sessionRoom: ctrlSessionRoom } = await seedLoroSessionMetaAndOpen(
        {
          dp: dpA,
          workspaceId: rig.workspaceId,
          peerId: 'j8-ctrl-peer',
          sessionId: ctrlSid,
          machineId: machineAId,
          userId: rig.accountId,
          cfgId: projA.cfgId,
          localProjectId: projA.localProjectId,
          repoDir: projA.repoDir,
        }
      );
      const quoteMsgId = `msg-quote-${rig.rng.hex(4)}`;
      await runLoroTurnAndWaitReply({
        deps,
        dp: dpA,
        workspaceId: rig.workspaceId,
        peerId: 'j8-ctrl-peer',
        sessionId: ctrlSid,
        roomId: ctrlRoomId,
        sessionRoom: ctrlSessionRoom,
        userId: rig.accountId,
        prompt: `Quote baseline prompt: ${quoteCanary}`,
        turnId: quoteMsgId,
      });

      const callCtrlMcp = async (
        toolName: string,
        argsObj: Record<string, unknown>,
        timeoutMs = 30_000
      ) => {
        const res = await runLoroTurnAndWaitReply({
          deps,
          dp: dpA,
          workspaceId: rig.workspaceId,
          peerId: 'j8-ctrl-peer',
          sessionId: ctrlSid,
          roomId: ctrlRoomId,
          sessionRoom: ctrlSessionRoom,
          userId: rig.accountId,
          prompt: `[SCRIPTED:MCP_CALL:lody:${toolName}:${JSON.stringify(argsObj)}]`,
          turnId: `t-j8-${toolName}-${rig.rng.hex(4)}`,
          timeoutMs,
        });
        const raw = parseMcpCallRaw(assistantText(res.replyEntry), 'lody', toolName);
        let parsed: any = raw;
        if (raw.startsWith('accepted:') || raw.startsWith('rejected:')) {
          const body = raw.slice(raw.indexOf(':') + 1);
          try {
            parsed = JSON.parse(body);
          } catch {
            parsed = body;
          }
        }
        return { raw, parsed };
      };

      const blockedCreate = await callCtrlMcp('lody_session_create', {
        operationId: `op-fail-${rig.rng.hex(4)}`,
        machineId: 'm-unpaired-unknown',
        agentConfigId: projB.cfgId,
        workContext: { kind: 'chat' },
        prompt: '[SCRIPTED:REPLY:should-never-run]',
      });
      assert.ok(
        blockedCreate.raw.startsWith('rejected:') || blockedCreate.parsed?.ok === false,
        `Unpaired machine MUST fail-closed: ${blockedCreate.raw}`
      );

      const singleOpId = `op-single-${rig.rng.hex(4)}`;
      const singleCreate = await callCtrlMcp(
        'lody_session_create',
        {
          operationId: singleOpId,
          wait: true,
          timeoutSeconds: 25,
          machineId: machineBId,
          agentConfigId: projB.cfgId,
          workContext: { kind: 'local', projectId: projB.localProjectId },
          prompt: '[SCRIPTED:REPLY:remote-b-single-ok]',
        },
        35_000
      );
      assert.ok(
        singleCreate.raw.startsWith('accepted:'),
        `Single remote lody_session_create failed: ${singleCreate.raw}`
      );
      const remoteBSid: string =
        singleCreate.parsed?.items?.[0]?.target?.sessionId ??
        singleCreate.parsed?.target?.sessionId ??
        singleCreate.parsed?.sessionId;
      assert.ok(remoteBSid, `Missing target sessionId in single create: ${singleCreate.raw}`);

      const batchOpId = `op-batch-${rig.rng.hex(4)}`;
      const batchCreate = await callCtrlMcp('lody_session_create', {
        operationId: batchOpId,
        defaults: {
          machineId: machineBId,
          agentConfigId: projB.cfgId,
          workContext: { kind: 'chat' },
        },
        items: [
          { prompt: '[SCRIPTED:REPLY:batch-item-1]', label: 'b1' },
          { prompt: '[SCRIPTED:REPLY:batch-item-2]', label: 'b2' },
        ],
      });
      assert.ok(
        batchCreate.raw.startsWith('accepted:'),
        `Batch lody_session_create failed: ${batchCreate.raw}`
      );
      const batchId: string = batchCreate.parsed?.batchId;
      assert.ok(batchId, `Missing batchId in batch create: ${batchCreate.raw}`);

      let lastBatchDiag: any = null;
      const batchPoll = await deps
        .waitFor(
          async () => {
            const r = await callCtrlMcp('lody_operation', {
              action: 'batch',
              arguments: { batchId },
            });
            if (!r.raw.startsWith('accepted:')) return null;
            lastBatchDiag = r.parsed;
            if (r.parsed?.state !== 'announced') return null;
            const members: any[] = r.parsed?.items ?? [];
            const succeededCount = members.filter(
              (m: any) => m?.completion?.value?.items?.[0]?.status === 'succeeded'
            ).length;
            return succeededCount >= 2 ? r.parsed : null;
          },
          25_000,
          300,
          'J8 lody_operation batch settled'
        )
        .catch((err) => {
          throw new Error(`${err}\nlastBatch=${JSON.stringify(lastBatchDiag)}`);
        });
      assert.ok(batchPoll);

      const crossAttPath = join(rig.sandbox.root, 'j8-cross-attach.txt');
      await writeFile(crossAttPath, `Cross-machine encrypted file\n${attachCanary}\n`, 'utf8');
      const chatRes = await callCtrlMcp(
        'lody_session_chat',
        {
          wait: true,
          timeoutSeconds: 25,
          sessionId: remoteBSid,
          prompt: '[SCRIPTED:INSPECT_ATTACHMENTS]',
          quotes: [{ sessionId: ctrlSid, messageId: quoteMsgId }],
          attachments: [crossAttPath],
        },
        35_000
      );
      assert.ok(
        chatRes.raw.startsWith('accepted:'),
        `Cross-machine lody_session_chat failed: ${chatRes.raw}`
      );
      assert.equal(
        rig.cloud.getPlaintextAttachmentHits().length,
        0,
        'Plaintext attachment hit on cross-machine chat!'
      );

      let lastBHistDiag: any = null;
      await deps
        .waitFor(
          async () => {
            const r = await callCtrlMcp('lody_session_history', {
              sessionId: remoteBSid,
              limit: 20,
            });
            lastBHistDiag = {
              remoteBSid,
              singleCreate: singleCreate.parsed,
              chatRes: chatRes.parsed,
              historyRes: r.parsed,
            };
            if (!r.raw.startsWith('accepted:')) return null;
            const serialized = JSON.stringify(r.parsed);
            const hasAtt =
              serialized.includes('ATTACHMENTS_JSON:') &&
              serialized.includes('j8-cross-attach.txt(exists=true)');
            const hasQuote = serialized.includes(quoteCanary);
            return hasAtt && hasQuote ? r.parsed : null;
          },
          20_000,
          250,
          'Machine B decrypted E2EE attachment and received quote'
        )
        .catch((err) => {
          throw new Error(`${err}\nhist=${JSON.stringify(lastBHistDiag)}`);
        });

      const holdDir1 = join(rig.sandbox.root, 'hold-1');
      mkdirSync(holdDir1, { recursive: true });
      const holdOpId = `op-hold-${rig.rng.hex(4)}`;
      const holdStart = await callCtrlMcp('lody_session_chat', {
        operationId: holdOpId,
        sessionId: remoteBSid,
        prompt: `[SCRIPTED:HOLD:${holdDir1}]`,
      });
      assert.ok(holdStart.raw.startsWith('accepted:'), `Hold turn start failed: ${holdStart.raw}`);
      await deps.waitFor(
        () => existsSync(join(holdDir1, 'entered')) || null,
        15_000,
        50,
        'Machine B entered HOLD barrier 1'
      );

      const steerOpId = `op-steer-${rig.rng.hex(4)}`;
      const steerRes = await callCtrlMcp('lody_session_chat', {
        operationId: steerOpId,
        sessionId: remoteBSid,
        deliveryMode: 'steer',
        prompt: '[SCRIPTED:REPLY:steered-ok]',
      });
      assert.ok(
        steerRes.raw.startsWith('accepted:'),
        `Cross-machine steer failed: ${steerRes.raw}`
      );

      const cancelRes = await callCtrlMcp('lody_session_cancel', { sessionId: remoteBSid });
      assert.ok(
        cancelRes.raw.startsWith('accepted:'),
        `lody_session_cancel failed: ${cancelRes.raw}`
      );
      await writeFile(join(holdDir1, 'release'), 'go', 'utf8');

      const holdDir2 = join(rig.sandbox.root, 'hold-2');
      mkdirSync(holdDir2, { recursive: true });
      const cancelOpId = `op-cancel-${rig.rng.hex(4)}`;
      const holdStart2 = await callCtrlMcp('lody_session_chat', {
        operationId: cancelOpId,
        sessionId: remoteBSid,
        prompt: `[SCRIPTED:HOLD:${holdDir2}]`,
      });
      assert.ok(holdStart2.raw.startsWith('accepted:'));
      await deps.waitFor(
        () => existsSync(join(holdDir2, 'entered')) || null,
        15_000,
        50,
        'Machine B entered HOLD barrier 2'
      );
      const opCancelRes = await callCtrlMcp('lody_operation_cancel', {
        operationId: cancelOpId,
      });
      assert.ok(
        opCancelRes.raw.startsWith('accepted:'),
        `lody_operation_cancel failed: ${opCancelRes.raw}`
      );
      await writeFile(join(holdDir2, 'release'), 'go', 'utf8');

      const todayAdd = await callCtrlMcp('lody_today_edit', {
        action: 'add',
        arguments: {
          text: `Initial ${todayCanary}`,
          todo: true,
        },
      });
      assert.ok(
        todayAdd.raw.startsWith('accepted:'),
        `lody_today_edit add failed: ${todayAdd.raw}`
      );
      const todayDate = todayAdd.parsed?.date;
      const rootRef = todayAdd.parsed?.createdLinks?.[0];
      assert.ok(todayDate && rootRef, `Missing date/link in today add: ${todayAdd.raw}`);

      const todayEdit = await callCtrlMcp('lody_today_edit', {
        action: 'edit',
        arguments: {
          ref: rootRef,
          date: todayDate,
          text: `Edited ${todayCanary}`,
        },
      });
      assert.ok(
        todayEdit.raw.startsWith('accepted:'),
        `lody_today_edit edit failed: ${todayEdit.raw}`
      );

      const todayTodo = await callCtrlMcp('lody_today_edit', {
        action: 'todo',
        arguments: {
          refs: [rootRef],
          date: todayDate,
          mode: 'done',
        },
      });
      assert.ok(
        todayTodo.raw.startsWith('accepted:'),
        `lody_today_edit todo failed: ${todayTodo.raw}`
      );

      const todayRead = await callCtrlMcp('lody_today', {
        action: 'read',
        arguments: { date: todayDate },
      });
      assert.ok(todayRead.raw.startsWith('accepted:'), `lody_today read failed: ${todayRead.raw}`);
      assert.ok(
        JSON.stringify(todayRead.parsed).includes(`Edited ${todayCanary}`),
        `Today read did not see edited entry: ${todayRead.raw}`
      );

      const todayList = await callCtrlMcp('lody_today', {
        action: 'list',
        arguments: {},
      });
      assert.ok(todayList.raw.startsWith('accepted:'), `lody_today list failed: ${todayList.raw}`);
      assert.ok(
        JSON.stringify(todayList.parsed).includes(todayDate),
        `Today list missing date ${todayDate}: ${todayList.raw}`
      );

      const todaySearch = await callCtrlMcp('lody_today', {
        action: 'search',
        arguments: { query: todayCanary, date: todayDate },
      });
      assert.ok(
        todaySearch.raw.startsWith('accepted:'),
        `lody_today search failed: ${todaySearch.raw}`
      );
      assert.ok(
        JSON.stringify(todaySearch.parsed).includes(`Edited ${todayCanary}`),
        `Today search did not match edited canary: ${todaySearch.raw}`
      );

      const todayDocId = String(todayRead.parsed?.docId ?? '');
      assert.ok(todayDocId.startsWith('today-'), `Unexpected today docId: ${todayDocId}`);
      const todayMetaSnap = await dpA.join(rig.workspaceId, `j8-today-meta-${rig.rng.hex(2)}`, {
        scope: 'meta',
      });
      const todayMetaFlock = new Flock('j8-today-meta');
      if (todayMetaSnap.payload?.bundle) todayMetaFlock.importJson(todayMetaSnap.payload.bundle);
      assert.equal(todayMetaFlock.get(['e', todayDocId]), true, 'Today doc not registered in meta');
      const todayDocSnap = await dpA.join(rig.workspaceId, `j8-today-doc-${rig.rng.hex(2)}`, {
        scope: 'doc',
        docId: todayDocId,
      });
      assert.equal(
        todayDocSnap.payload?.kind,
        'doc-update',
        `Today Loro doc not persisted: ${JSON.stringify(todayDocSnap)}`
      );

      const schedReqId = `req_j8_${rig.rng.hex(4)}`;
      const schedRes = await callCtrlMcp('lody_schedule', {
        action: 'propose',
        arguments: {
          requestId: schedReqId,
          title: `E2EE Schedule ${schedCanary}`,
          prompt: `Run scheduled check ${schedCanary}`,
          rule: { kind: 'daily', hour: 9, minute: 30, timeZone: 'UTC' },
          destination: { kind: 'new_session' },
          target: {
            machineId: machineBId,
            agentConfigId: projB.cfgId,
          },
        },
      });
      assert.ok(
        schedRes.raw.startsWith('accepted:'),
        `lody_schedule propose failed: ${schedRes.raw}`
      );
      const proposalId =
        schedRes.parsed?.proposal?.proposalId ?? schedRes.parsed?.proposalId ?? schedRes.parsed?.id;
      assert.ok(proposalId, `Missing proposalId: ${schedRes.raw}`);

      const srRoom = { scope: 'flock-doc' as const, flockDocId: `${rig.workspaceId}:sr` };
      const persistedSched = await deps.waitFor(
        async () => {
          const snap = await dpA.join(rig.workspaceId, `j8-sr-${rig.rng.hex(2)}`, srRoom);
          const f = new Flock('j8-sr-chk');
          if (snap.payload?.bundle) f.importJson(snap.payload.bundle);
          return f.get(['proposal', proposalId]) ?? null;
        },
        10_000,
        100,
        'Schedule proposal persisted in :sr Flock'
      );
      assert.deepEqual(persistedSched.destination, { kind: 'new_session' });
      assert.equal(persistedSched.target?.machineId, machineBId);
      assert.equal(persistedSched.target?.agentConfigId, projB.cfgId);

      const ghCreate = await callCtrlMcp(
        'lody_session_create',
        {
          operationId: `op-gh-ok-${rig.rng.hex(4)}`,
          wait: true,
          timeoutSeconds: 25,
          machineId: machineAId,
          agentConfigId: projA.cfgId,
          workContext: {
            kind: 'github',
            repo: 'lody-test/offline-e2ee-repo',
            branch: 'feature-e2ee',
          },
          prompt: '[SCRIPTED:REPLY:gh-worktree-ready]',
        },
        35_000
      );
      assert.ok(
        ghCreate.raw.startsWith('accepted:'),
        `GitHub workContext session create failed: ${ghCreate.raw}`
      );
      const ghSid: string =
        ghCreate.parsed?.items?.[0]?.target?.sessionId ??
        ghCreate.parsed?.target?.sessionId ??
        ghCreate.parsed?.sessionId;
      assert.ok(ghSid, `Missing gh sessionId: ${ghCreate.raw}`);
      const reposDir = join(dataDirA, 'repos');
      assert.ok(existsSync(reposDir), `Expected worktrees in sandbox reposDir: ${reposDir}`);

      const ghMissingBranch = await callCtrlMcp(
        'lody_session_create',
        {
          operationId: `op-gh-missing-${rig.rng.hex(4)}`,
          wait: true,
          timeoutSeconds: 20,
          machineId: machineAId,
          agentConfigId: projA.cfgId,
          workContext: {
            kind: 'github',
            repo: 'lody-test/offline-e2ee-repo',
            branch: 'branch-does-not-exist-e2ee',
          },
          prompt: '[SCRIPTED:REPLY:should-fail-branch]',
        },
        30_000
      );
      assert.ok(
        ghMissingBranch.raw.includes('BRANCH_NOT_FOUND'),
        `Missing GitHub branch MUST report BRANCH_NOT_FOUND: ${ghMissingBranch.raw}`
      );
    } finally {
      dpA.close();
      dpB.close();
    }

    await deps.assertZeroLeaks(
      rig,
      [join(rig.sandbox.root, 'riverrun'), join(rig.sandbox.root, 'fake-cloud')],
      'J8'
    );
    rig.artifacts.record('j8-passed', {});
    rig.artifacts.write();
    console.log('[J8] PASSED');
  } finally {
    await rig.sandbox.close();
    await rm(join(rig.sandbox.root, 'github-bare'), { recursive: true, force: true }).catch(
      () => {}
    );
  }
}
