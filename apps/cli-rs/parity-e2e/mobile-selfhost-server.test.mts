import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Agent, fetch as undiciFetch } from 'undici';
import type Ws from '../../cli/node_modules/@types/ws/index.d.ts';
import type { MachinePairingCreateResponse } from '../../../packages/shared/src/machine-pairing.ts';
import {
  DS_WS_SUBPROTOCOL_V1_1,
  decodeServerFrame,
  encodeClientFrame,
} from '../../cli/node_modules/@loro-dev/streams-client/dist/index.js';
import { assertProcessGone } from './e2ee-e2e-lib.mts';
import {
  EphemeralStore,
  presenceShared,
  Flock,
  LoroDoc,
  REPO_ROOT,
  appendSessionUserTurn,
  createTinyPngBuffer,
  getFreePort,
  waitUntil,
} from './harness.mts';
import { ensureDevTlsCerts, startMobileSelfhostServer } from './mobile-selfhost-server.mts';

for (const key of [
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'node_use_env_proxy',
  'NODE_USE_ENV_PROXY',
  'PORTLESS_URL',
]) {
  delete process.env[key];
}

const { WebSocket } = createRequire(import.meta.url)('../../cli/node_modules/ws') as typeof Ws;
const streamsLoro = await import(
  join(REPO_ROOT, 'apps/cli/node_modules/@loro-dev/streams-crdt/dist/loro.js')
);
const streamsFlock = await import(
  join(REPO_ROOT, 'apps/cli/node_modules/@loro-dev/streams-crdt/dist/flock.js')
);

const sha256Hex = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

test(
  'mobile selfhost HTTPS/WSS server + real sqlite-riverrun + real lody daemon + lody-scripted-acp E2E',
  { timeout: 120_000 },
  async (t) => {
    const certDir = mkdtempSync(join(tmpdir(), 'lody-mobile-certs-'));
    const readyDir = mkdtempSync(join(tmpdir(), 'lody-mobile-ready-'));
    const readyFile = join(readyDir, 'ready.json');
    t.after(() => {
      rmSync(certDir, { recursive: true, force: true });
      rmSync(readyDir, { recursive: true, force: true });
    });

    const firstCert = ensureDevTlsCerts(certDir);
    assert.ok(existsSync(firstCert.caCertPath));
    const cacheStart = performance.now();
    const cachedCert = ensureDevTlsCerts(certDir);
    const cacheMs = performance.now() - cacheStart;
    assert.equal(cachedCert.method, 'cached');
    assert.ok(cacheMs < 50, `Expected cached cert check <50ms, took ${cacheMs}ms`);

    const server = await startMobileSelfhostServer({
      port: 0,
      certDir,
      readyFile,
      buildIfMissing: false,
    });
    const daemonPid = server.readyInfo.daemonPid;
    assert.ok(daemonPid, 'Expected daemonPid to be non-null');
    assert.ok(existsSync(readyFile), 'Expected readyFile to be written');
    const readyFileJson = JSON.parse(readFileSync(readyFile, 'utf8'));
    assert.equal(readyFileJson.ready, true);
    assert.equal(readyFileJson.httpsOrigin, server.httpsOrigin);
    assert.equal(readyFileJson.wsOrigin, server.wsOrigin);

    const caPem = readFileSync(server.caCertPath!, 'utf8');
    const tlsAgent = new Agent({ connect: { ca: caPem } });
    const closedAgent = new Agent();
    t.after(async () => {
      await tlsAgent.destroy();
      await closedAgent.destroy();
    });

    const httpsFetch = (pathOrUrl: string, init: Record<string, unknown> = {}) => {
      const target = pathOrUrl.startsWith('http') ? pathOrUrl : `${server.httpsOrigin}${pathOrUrl}`;
      return undiciFetch(target, {
        ...init,
        dispatcher: tlsAgent,
      } as Parameters<typeof undiciFetch>[1]) as unknown as Promise<Response>;
    };

    try {
      await assert.rejects(
        () =>
          undiciFetch(`${server.httpsOrigin}/.well-known/lody-configuration`, {
            dispatcher: closedAgent,
          }),
        (err: unknown) => {
          const e = err as { message?: string; cause?: { message?: string; code?: string } };
          const text = `${e?.message ?? ''} ${e?.cause?.message ?? ''} ${e?.cause?.code ?? ''}`;
          return /certificate|TLS|SSL|self-signed|unable to verify|UNABLE_TO_VERIFY/i.test(text);
        },
        'Expected HTTPS connection without CA cert to fail TLS verification'
      );

      for (const origin of [
        'capacitor://localhost',
        'lody://app',
        server.httpsOrigin,
        'https://test.localhost',
      ]) {
        const preflight = await httpsFetch('/api/auth/sign-in/email', {
          method: 'OPTIONS',
          headers: {
            origin,
            'access-control-request-method': 'POST',
            'access-control-request-headers': 'content-type,authorization',
          },
        });
        assert.equal(preflight.status, 204);
        assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
        assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');
      }

      for (const origin of [
        'https://outside.example',
        'http://test.localhost.example',
        'https://notlocalhost',
        'https://outside.example/path.localhost',
      ]) {
        const denied = await httpsFetch('/api/auth/sign-in/email', {
          method: 'OPTIONS',
          headers: { origin, 'access-control-request-method': 'POST' },
        });
        assert.equal(denied.headers.get('access-control-allow-origin'), null);
        assert.equal(denied.headers.get('access-control-allow-credentials'), null);
      }

      const wellKnownRes = await httpsFetch('/.well-known/lody-configuration');
      assert.equal(wellKnownRes.status, 200);
      const wellKnown = (await wellKnownRes.json()) as {
        schemaVersion: number;
        controlApiUrl: string;
        authIssuerUrl: string;
        streamsSyncUrl: string;
      };
      assert.equal(wellKnown.schemaVersion, 1);
      assert.equal(wellKnown.controlApiUrl, server.httpsOrigin);
      assert.equal(wellKnown.authIssuerUrl, server.httpsOrigin);
      assert.equal(wellKnown.streamsSyncUrl, server.httpsOrigin);

      const signInRes = await httpsFetch('/api/auth/sign-in/email', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'capacitor://localhost',
        },
        body: JSON.stringify({
          email: server.readyInfo.testAccount.email,
          password: server.readyInfo.testAccount.password,
        }),
      });
      assert.equal(signInRes.status, 200);
      assert.equal(signInRes.headers.get('access-control-allow-origin'), 'capacitor://localhost');
      const setCookieHeader = signInRes.headers.get('set-cookie') ?? '';
      assert.ok(setCookieHeader.includes('better-auth.session_token='));
      const sessionCookie = setCookieHeader.split(';')[0]!;
      const signInBody = (await signInRes.json()) as {
        token: string;
        user: { id: string; email: string };
        session: { id: string; token: string };
      };
      assert.ok(signInBody.token);
      assert.equal(signInBody.user.id, server.readyInfo.testAccount.userId);
      const bearerHeaders = { authorization: `Bearer ${signInBody.token}` };

      const workspaceId = server.readyInfo.workspaceId;
      const memberPage = `/api/auth/organization/list-members?organizationId=${workspaceId}&limit=100&offset=`;
      assert.equal((await httpsFetch(memberPage + '0')).status, 401);
      const page = await httpsFetch(memberPage + '0', { headers: bearerHeaders });
      assert.equal(page.status, 200);
      const { members, total } = (await page.json()) as { members: unknown[]; total: number };
      assert.equal(total, 1);
      assert.equal(members.length, total);
      assert.partialDeepStrictEqual(members[0], {
        organizationId: workspaceId,
        userId: signInBody.user.id,
        role: 'owner',
        user: { id: signInBody.user.id, email: signInBody.user.email },
      });
      const nextPage = await httpsFetch(memberPage + '1', { headers: bearerHeaders });
      assert.deepEqual(await nextPage.json(), { members: [], total: 1 });

      const createPairing = (token?: string, target = workspaceId) =>
        httpsFetch('/api/cli/machine-pairing/create', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ workspaceId: target }),
        });
      assert.equal((await createPairing()).status, 401);
      assert.equal((await createPairing(signInBody.token, '')).status, 400);
      assert.equal(
        (await createPairing(signInBody.token, server.readyInfo.e2eeWorkspaceId)).status,
        403
      );
      const beforeCreate = Date.now();
      const created = await createPairing(signInBody.token);
      assert.equal(created.status, 200);
      const pairing = (await created.json()) as MachinePairingCreateResponse;
      assert.match(pairing.token, /^lody_pair_[A-Za-z0-9_-]{43}$/);
      assert.ok(pairing.request.id);
      assert.equal(pairing.request.status, 'pending');
      const createdAt = pairing.request.expiresAt - 30 * 60 * 1000;
      assert.ok(createdAt >= beforeCreate && createdAt <= Date.now());

      const sessBearer = await httpsFetch('/api/auth/get-session', { headers: bearerHeaders });
      assert.equal(sessBearer.status, 200);
      assert.equal(
        ((await sessBearer.json()) as { user: { id: string } }).user.id,
        signInBody.user.id
      );

      const sessCookie = await httpsFetch('/api/auth/get-session', {
        headers: { cookie: sessionCookie },
      });
      assert.equal(sessCookie.status, 200);
      assert.equal(
        ((await sessCookie.json()) as { user: { id: string } }).user.id,
        signInBody.user.id
      );

      const orgListRes = await httpsFetch('/api/auth/organization/list', {
        headers: bearerHeaders,
      });
      assert.equal(orgListRes.status, 200);
      const orgList = (await orgListRes.json()) as Array<{ id: string; contentMode: string }>;
      assert.ok(
        orgList.some((o) => o.id === server.readyInfo.workspaceId && o.contentMode === 'plaintext')
      );
      assert.ok(
        orgList.some((o) => o.id === server.readyInfo.e2eeWorkspaceId && o.contentMode === 'e2ee')
      );

      const fullOrgRes = await httpsFetch('/api/auth/organization/get-full-organization', {
        headers: bearerHeaders,
      });
      assert.equal(fullOrgRes.status, 200);
      assert.equal(((await fullOrgRes.json()) as { id: string }).id, server.readyInfo.workspaceId);

      const orgCreateRes = await httpsFetch('/api/auth/organization/create', {
        method: 'POST',
        headers: { ...bearerHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Created Org', slug: 'created-org' }),
      });
      assert.equal(orgCreateRes.status, 200);
      const createdOrg = (await orgCreateRes.json()) as { id: string; slug: string };
      assert.equal(createdOrg.slug, 'created-org');

      const setActiveRes = await httpsFetch('/api/auth/organization/set-active', {
        method: 'POST',
        headers: { ...bearerHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ organizationId: server.readyInfo.workspaceId }),
      });
      assert.equal(setActiveRes.status, 200);
      assert.equal(
        ((await setActiveRes.json()) as { id: string }).id,
        server.readyInfo.workspaceId
      );

      const convexTokenRes = await httpsFetch('/api/auth/convex/token', { headers: bearerHeaders });
      assert.equal(convexTokenRes.status, 200);
      const convexJwt = ((await convexTokenRes.json()) as { token: string }).token;
      const jwtParts = convexJwt.split('.');
      assert.equal(jwtParts.length, 3);
      const jwtClaims = JSON.parse(Buffer.from(jwtParts[1]!, 'base64url').toString('utf8')) as {
        sub: string;
      };
      assert.equal(jwtClaims.sub, server.readyInfo.testAccount.userId);

      const convex = async <T = unknown,>(
        kind: 'query' | 'mutation' | 'action',
        path: string,
        args: Record<string, unknown> = {}
      ): Promise<T> => {
        const res = await httpsFetch(`/api/${kind}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${convexJwt}` },
          body: JSON.stringify({ path, args: [args], format: 'convex_encoded_json' }),
        });
        assert.equal(res.status, 200, `${path} returned ${res.status}`);
        const payload = (await res.json()) as { status: string; value: T };
        assert.equal(payload.status, 'success', JSON.stringify(payload));
        return payload.value;
      };

      const pairingArgs = { requestId: pairing.request.id };
      const readPairing = () => convex('query', 'machinePairing:getRequest', pairingArgs);
      assert.deepEqual(await readPairing(), pairing.request);
      assert.deepEqual(await convex('mutation', 'machinePairing:cancelRequest', pairingArgs), {
        success: true,
      });
      assert.deepEqual(await readPairing(), { ...pairing.request, status: 'cancelled' });
      const second = await createPairing(signInBody.token);
      assert.equal(second.status, 200);
      const pending = (await second.json()) as MachinePairingCreateResponse;
      assert.notEqual(pending.token, pairing.token);
      const pendingArgs = { requestId: pending.request.id };
      assert.deepEqual(
        await convex('query', 'machinePairing:getRequest', pendingArgs),
        pending.request
      );

      const visibleMachines = await convex<Array<{ machineId: string }>>(
        'query',
        'machines:listVisibleMachines',
        { workspaceId: server.readyInfo.workspaceId }
      );
      assert.ok(
        visibleMachines.some((m) => m.machineId === server.readyInfo.machineId),
        `Expected machine ${server.readyInfo.machineId} in ${JSON.stringify(visibleMachines)}`
      );

      const visibleProjects = await convex<Array<{ localProjectId: string }>>(
        'query',
        'localProjects:listVisibleLocalProjects',
        { workspaceId: server.readyInfo.workspaceId }
      );
      assert.ok(visibleProjects.some((p) => p.localProjectId === server.readyInfo.localProjectId));

      assert.deepEqual(
        await convex('query', 'e2eeWorkspaces:describe', {
          workspaceId: server.readyInfo.workspaceId,
        }),
        {
          workspaceId: server.readyInfo.workspaceId,
          contentMode: 'plaintext',
          contentModeVersion: 1,
        }
      );
      const e2eeDesc = await convex<{ contentMode: string; genesisHash: string }>(
        'query',
        'e2eeWorkspaces:describe',
        { workspaceId: server.readyInfo.e2eeWorkspaceId }
      );
      assert.equal(e2eeDesc.contentMode, 'e2ee');
      assert.ok(e2eeDesc.genesisHash);

      assert.deepEqual(await convex('query', 'nativeEngine:getSwitch'), { disabled: false });
      assert.deepEqual(await convex('query', 'pushSubscriptions:configuration'), {
        selfHostedEnabled: false,
      });
      assert.equal(
        (
          await convex<{ status: string; organizationId: string }>(
            'query',
            'auth:getWorkspaceAccessBySlug',
            { slug: server.readyInfo.workspaceSlug }
          )
        ).organizationId,
        server.readyInfo.workspaceId
      );

      const vaultId = 'vault-selfhost-test';
      const entryId = 'aa'.repeat(32);
      const dummyCipher = 'bb'.repeat(96);
      assert.deepEqual(await convex('query', 'e2eeRecoveryVault:hasAccountVault'), {
        exists: false,
      });
      await convex('mutation', 'e2eeRecoveryVault:putImmutable', {
        vaultId,
        entry: { entryId, revision: 1, ciphertext: dummyCipher },
      });
      const readBack = await convex<{ entryId: string; ciphertext: string }>(
        'query',
        'e2eeRecoveryVault:readEntry',
        { vaultId, entryId }
      );
      assert.equal(readBack.ciphertext, dummyCipher);

      const pairingLookupId = 'cc'.repeat(16);
      const submitRes = await convex<{ status: string }>('mutation', 'e2eeAccountPairing:submit', {
        lookupId: pairingLookupId,
        requestHex: 'dd'.repeat(32),
        requestTagHex: 'ee'.repeat(32),
        direction: 'requester-shows',
        deviceName: 'iPhone Simulator',
        expiresAt: Date.now() + 60_000,
        workspaces: [
          { workspaceId: server.readyInfo.e2eeWorkspaceId, genesisHash: e2eeDesc.genesisHash },
        ],
      });
      assert.equal(submitRes.status, 'pending');
      const pendingList = await convex<Array<{ deviceName: string }>>(
        'query',
        'e2eeAccountPairing:pending'
      );
      assert.equal(pendingList.length, 1);

      const streamsTokRes = await httpsFetch('/api/loro-streams/token', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${convexJwt}` },
        body: JSON.stringify({ workspaceId: server.readyInfo.workspaceId }),
      });
      assert.equal(streamsTokRes.status, 200);
      const streamsTok = (await streamsTokRes.json()) as {
        token: string;
        gatewayBaseUrl: string;
      };
      assert.equal(streamsTok.gatewayBaseUrl, server.httpsOrigin);

      const remoteAuth = async () => streamsTok.token;

      const connectNative = (token: string) =>
        new WebSocket(`${server.wsOrigin}/ds/ws`, DS_WS_SUBPROTOCOL_V1_1, {
          ca: caPem,
          headers: { authorization: `Bearer ${token}` },
        });
      const invalid = connectNative('invalid-streams-credential');
      try {
        await assert.rejects(once(invalid, 'open', { signal: AbortSignal.timeout(5000) }), /401/);
      } finally {
        invalid.terminate();
      }
      const native = connectNative(streamsTok.token);
      try {
        const frames = on(native, 'message', { signal: AbortSignal.timeout(20000) });
        const nextFrame = async () => {
          const { value } = await frames.next();
          assert.ok(value);
          return decodeServerFrame(new Uint8Array(value[0]), true);
        };
        const ack = await nextFrame();
        assert.equal(ack.type, 'auth_ok');
        assert.equal(ack.reqId, 0);
        const joined = nextFrame();
        native.send(
          encodeClientFrame(
            {
              type: 'eph_join',
              alias: 1,
              stream: `lody/${server.readyInfo.workspaceId}:meta`,
              channel: 'presence',
              noEcho: true,
            },
            true
          )
        );
        assert.equal((await joined).type, 'eph_join_ok');
        const presence = new EphemeralStore(presenceShared.LODY_PRESENCE_TTL_MS);
        try {
          for (;;) {
            const frame = await nextFrame();
            assert.equal(frame.type, 'eph_data');
            if (!frame.payload.length) continue;
            presence.apply(frame.payload);
            const states = presenceShared.parseLodyPresenceStates(presence.getAllStates());
            if (
              presenceShared
                .collectOnlineMachineIdsFromPresence(states, Date.now())
                .has(server.readyInfo.machineId)
            )
              break;
          }
        } finally {
          presence.destroy();
          await frames.return?.();
        }
      } finally {
        native.terminate();
      }

      const wsTest = new WebSocket(`${server.wsOrigin}/ds/ws`, DS_WS_SUBPROTOCOL_V1_1, {
        ca: caPem,
        rejectUnauthorized: true,
      });
      try {
        await once(wsTest, 'open', { signal: AbortSignal.timeout(5000) });
        const authReplyPromise = once(wsTest, 'message', { signal: AbortSignal.timeout(5000) });
        wsTest.send(encodeClientFrame({ type: 'auth', reqId: 1, token: streamsTok.token }, true));
        const [authRaw] = (await authReplyPromise) as [Buffer];
        const authFrame = decodeServerFrame(new Uint8Array(authRaw), true);
        assert.equal(authFrame.type, 'auth_ok');

        const joinReplyPromise = once(wsTest, 'message', { signal: AbortSignal.timeout(5000) });
        wsTest.send(
          encodeClientFrame(
            {
              type: 'join',
              alias: 1,
              stream: `lody/${server.readyInfo.workspaceId}:meta`,
              offsetMode: 'tail',
              noEcho: true,
              headOnly: true,
            },
            true
          )
        );
        const [joinRaw] = (await joinReplyPromise) as [Buffer];
        const joinFrame = decodeServerFrame(new Uint8Array(joinRaw), true);
        assert.equal(joinFrame.type, 'join_ok');

        const closedPromise = once(wsTest, 'close', { signal: AbortSignal.timeout(5000) });
        wsTest.send(
          encodeClientFrame(
            {
              type: 'join',
              alias: 2,
              stream: `lody-ec/${server.readyInfo.e2eeWorkspaceId}:meta`,
              offsetMode: 'tail',
              noEcho: true,
              headOnly: true,
            },
            true
          )
        );
        await closedPromise;
      } finally {
        wsTest.terminate();
      }

      const wsId = server.readyInfo.workspaceId;
      const sid = randomUUID();
      const roomId = `session-${sid}`;
      const nonce = randomBytes(12).toString('hex');
      const promptText = `Mobile selfhost HTTPS turn [NONCE:${nonce}]`;

      const sessStreamUrl = `${server.httpsOrigin}/ds/lody/${encodeURIComponent(`${wsId}:s:${sid}`)}`;
      const putSess = await httpsFetch(sessStreamUrl, {
        method: 'PUT',
        headers: {
          'content-type': 'application/octet-stream',
          authorization: `Bearer ${streamsTok.token}`,
        },
      });
      assert.ok(putSess.ok || putSess.status === 409);
      await putSess.arrayBuffer();

      const sessDoc = new LoroDoc();
      const sessCrdt = new streamsLoro.StreamsCrdt({
        streamUrl: sessStreamUrl,
        adapter: streamsLoro.createLoroDocAdapter(sessDoc),
        auth: remoteAuth,
        fetch: (input: string, init?: RequestInit) =>
          httpsFetch(input, init as Record<string, unknown>),
      });
      await sessCrdt.join();

      const metaStreamUrl = `${server.httpsOrigin}/ds/lody/${encodeURIComponent(`${wsId}:meta`)}`;
      const metaFlock = new Flock('mobile-test-meta');
      const metaCrdt = new streamsFlock.StreamsCrdt({
        streamUrl: metaStreamUrl,
        adapter: streamsFlock.createFlockAdapter(metaFlock),
        auth: remoteAuth,
        fetch: (input: string, init?: RequestInit) =>
          httpsFetch(input, init as Record<string, unknown>),
      });
      await metaCrdt.join();

      const turnId = `turn-${nonce}`;
      appendSessionUserTurn(sessDoc, sid, turnId, promptText, {
        userId: server.readyInfo.testAccount.userId,
        agentType: server.readyInfo.agentType,
      });
      assert.equal((await sessCrdt.sync()).ok, true);

      metaFlock.set(['e', roomId], true);
      metaFlock.set(['m', roomId, 'id'], sid);
      metaFlock.set(['m', roomId, 'machineId'], server.readyInfo.machineId);
      metaFlock.set(['m', roomId, 'userId'], server.readyInfo.testAccount.userId);
      metaFlock.set(['m', roomId, 'cliType'], 'custom');
      metaFlock.set(['m', roomId, 'agentType'], server.readyInfo.agentType);
      metaFlock.set(['m', roomId, 'agentConfigId'], server.readyInfo.agentConfigId);
      metaFlock.set(['m', roomId, 'isArchived'], false);
      metaFlock.set(['m', roomId, 'createdAt'], new Date().toISOString());
      metaFlock.set(['m', roomId, 'status'], { type: 'initializing' });
      metaFlock.set(['m', roomId, 'historyBackend'], 'loro');
      metaFlock.set(['m', roomId, 'latestUserMsgId'], turnId);
      metaFlock.set(['m', roomId, 'project'], {
        type: 'local',
        id: server.readyInfo.localProjectId,
        name: 'sample-repo',
        path: server.projectDir,
      });
      assert.equal((await metaCrdt.sync()).ok, true);

      const assistantReply = await waitUntil(
        async () => {
          await sessCrdt.sync();
          const json = sessDoc.toJSON() as {
            history?: Array<{
              role?: string;
              userTurnId?: string;
              finished?: boolean;
              items?: Array<{ type?: string; text?: string }>;
            }>;
          };
          const hist = Array.isArray(json.history) ? json.history : [];
          return (
            hist.find(
              (h) => h.role === 'assistant' && h.userTurnId === turnId && h.finished === true
            ) ?? null
          );
        },
        'daemon + lody-scripted-acp assistant reply via HTTPS Riverrun',
        25_000
      );

      const replyText = (assistantReply.items ?? [])
        .filter((i) => i.type === 'text')
        .map((i) => i.text ?? '')
        .join('');
      assert.ok(
        replyText.includes(nonce),
        `Expected scripted-acp reply to echo runtime nonce ${nonce}, got: ${replyText}`
      );

      await sessCrdt.close?.();
      await metaCrdt.close?.();
      sessDoc.free();
      metaFlock.free?.();

      const stateBeforeReset = (await (await httpsFetch('/__state')).json()) as {
        daemon: { online: boolean };
        sessions: Array<{ id: string; latestAssistantText: string | null }>;
        canaryViolationCount: number;
      };
      assert.equal(stateBeforeReset.daemon.online, true);
      assert.equal(stateBeforeReset.canaryViolationCount, 0);
      assert.ok(
        stateBeforeReset.sessions.some(
          (s) => s.id === sid && s.latestAssistantText?.includes(nonce)
        ),
        `Expected /__state to show session ${sid} with nonce ${nonce}`
      );

      const pngBytes = createTinyPngBuffer();
      const imgForm = new FormData();
      imgForm.set('sessionId', sid);
      imgForm.set('file', new Blob([new Uint8Array(pngBytes)], { type: 'image/png' }), 'shot.png');
      const imgUpRes = await httpsFetch(`/api/workspaces/${wsId}/session-images/upload`, {
        method: 'POST',
        headers: bearerHeaders,
        body: imgForm,
      });
      assert.equal(imgUpRes.status, 200);
      const imgUpJson = (await imgUpRes.json()) as {
        image: { imageId: string; sizeBytes: number };
      };
      assert.equal(imgUpJson.image.sizeBytes, pngBytes.length);

      const imgDownRes = await httpsFetch(
        `/api/workspaces/${wsId}/session-images/${sid}/${imgUpJson.image.imageId}`,
        { headers: bearerHeaders }
      );
      assert.equal(imgDownRes.status, 200);
      assert.deepEqual(Buffer.from(await imgDownRes.arrayBuffer()), pngBytes);

      const thumbRes = await httpsFetch(
        `/api/workspaces/${wsId}/session-images/${sid}/${imgUpJson.image.imageId}/thumbnail?width=256`,
        { headers: bearerHeaders }
      );
      assert.equal(thumbRes.status, 200);
      assert.deepEqual(Buffer.from(await thumbRes.arrayBuffer()), pngBytes);

      const fileBytes = randomBytes(512);
      const fileSha = sha256Hex(fileBytes);
      const fileUpRes = await httpsFetch(`/api/workspaces/${wsId}/session-files/upload`, {
        method: 'POST',
        headers: {
          ...bearerHeaders,
          'content-type': 'application/octet-stream',
          'x-session-id': sid,
          'x-file-name': encodeURIComponent('payload.bin'),
          'x-file-mime-type': 'application/octet-stream',
          'x-file-sha256': fileSha,
          'x-file-size-bytes': String(fileBytes.length),
          'x-file-text-preview': 'false',
        },
        body: fileBytes,
      });
      assert.equal(fileUpRes.status, 200);
      const fileUpJson = (await fileUpRes.json()) as { file: { fileId: string } };
      const fileDownRes = await httpsFetch(
        `/api/workspaces/${wsId}/session-files/${sid}/${fileUpJson.file.fileId}`,
        { headers: bearerHeaders }
      );
      assert.equal(fileDownRes.status, 200);
      assert.deepEqual(Buffer.from(await fileDownRes.arrayBuffer()), fileBytes);

      const mpBytes = randomBytes(1024);
      const mpSha = sha256Hex(mpBytes);
      const mpCreateRes = await httpsFetch(
        `/api/workspaces/${wsId}/session-files/multipart/create`,
        {
          method: 'POST',
          headers: {
            ...bearerHeaders,
            'x-session-id': sid,
            'x-file-name': encodeURIComponent('multi.bin'),
            'x-file-mime-type': 'application/octet-stream',
            'x-file-sha256': mpSha,
            'x-file-size-bytes': String(mpBytes.length),
            'x-file-text-preview': 'false',
          },
        }
      );
      assert.equal(mpCreateRes.status, 200);
      const { uploadId, fileId: mpFileId } = (await mpCreateRes.json()) as {
        uploadId: string;
        fileId: string;
      };
      const part1 = mpBytes.subarray(0, 512);
      const part2 = mpBytes.subarray(512);
      const p1Res = await httpsFetch(
        `/api/workspaces/${wsId}/session-files/multipart/${uploadId}/part/1`,
        { method: 'PUT', headers: bearerHeaders, body: part1 }
      );
      const p2Res = await httpsFetch(
        `/api/workspaces/${wsId}/session-files/multipart/${uploadId}/part/2`,
        { method: 'PUT', headers: bearerHeaders, body: part2 }
      );
      assert.equal(p1Res.status, 200);
      assert.equal(p2Res.status, 200);
      const { etag: etag1 } = (await p1Res.json()) as { etag: string };
      const { etag: etag2 } = (await p2Res.json()) as { etag: string };
      const mpCompleteRes = await httpsFetch(
        `/api/workspaces/${wsId}/session-files/multipart/${uploadId}/complete`,
        {
          method: 'POST',
          headers: { ...bearerHeaders, 'content-type': 'application/json' },
          body: JSON.stringify({
            parts: [
              { partNumber: 1, etag: etag1 },
              { partNumber: 2, etag: etag2 },
            ],
          }),
        }
      );
      assert.equal(mpCompleteRes.status, 200);
      const mpDownRes = await httpsFetch(
        `/api/workspaces/${wsId}/session-files/${sid}/${mpFileId}`,
        {
          headers: bearerHeaders,
        }
      );
      assert.equal(mpDownRes.status, 200);
      assert.deepEqual(Buffer.from(await mpDownRes.arrayBuffer()), mpBytes);

      for (let i = 1; i < 5; i++) {
        assert.equal((await createPairing(signInBody.token)).status, 200);
      }
      assert.equal((await createPairing(signInBody.token)).status, 429);
      const resetStart = performance.now();
      const resetRes = await httpsFetch('/__reset', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const resetElapsedMs = performance.now() - resetStart;
      assert.equal(resetRes.status, 200);
      assert.equal(await readPairing(), null);
      assert.equal(await convex('query', 'machinePairing:getRequest', pendingArgs), null);
      assert.equal((await createPairing(signInBody.token)).status, 200);
      assert.ok(resetElapsedMs < 500, `Expected POST /__reset <500ms, took ${resetElapsedMs}ms`);

      const stateAfterReset = (await (await httpsFetch('/__state')).json()) as {
        daemon: { online: boolean };
        sessions: unknown[];
        attachments: { imagesCount: number; filesCount: number; multipartUploadsCount: number };
        canaryViolationCount: number;
        recentErrors: unknown[];
      };
      assert.equal(stateAfterReset.daemon.online, true);
      assert.deepEqual(stateAfterReset.sessions, []);
      assert.deepEqual(stateAfterReset.attachments, {
        imagesCount: 0,
        filesCount: 0,
        multipartUploadsCount: 0,
      });
      assert.equal(stateAfterReset.canaryViolationCount, 0);
      assert.deepEqual(stateAfterReset.recentErrors, []);

      const hardStart = performance.now();
      const hardRes = await httpsFetch('/__reset', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hard: true }),
      });
      assert.equal(hardRes.status, 200);
      assert.ok(performance.now() - hardStart < 500);
      const sessAfterHard = await httpsFetch('/api/auth/get-session', { headers: bearerHeaders });
      assert.equal(await sessAfterHard.json(), null);

      const signUpRes = await httpsFetch('/api/auth/sign-up/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'fresh@lody.local',
          password: 'fresh-password-123',
          name: 'Fresh User',
        }),
      });
      assert.equal(signUpRes.status, 200);
      const signUpJson = (await signUpRes.json()) as { token: string; user: { email: string } };
      assert.equal(signUpJson.user.email, 'fresh@lody.local');
      assert.equal((await createPairing(signUpJson.token)).status, 403);
      const foreignPage = await httpsFetch(memberPage + '0', {
        headers: { authorization: `Bearer ${signUpJson.token}` },
      });
      assert.equal(foreignPage.status, 404);
      const signOutRes = await httpsFetch('/api/auth/sign-out', {
        method: 'POST',
        headers: { authorization: `Bearer ${signUpJson.token}` },
      });
      assert.equal(signOutRes.status, 200);
      const sessAfterSignOut = await httpsFetch('/api/auth/get-session', {
        headers: { authorization: `Bearer ${signUpJson.token}` },
      });
      assert.equal(await sessAfterSignOut.json(), null);
    } finally {
      await server.close();
    }

    assertProcessGone(daemonPid);
  }
);

for (const mode of ['direct', 'portless', 'flags'] as const) {
  test(
    `mobile-selfhost-server CLI --http-only (${mode}) publishes ready JSON and cleans up on SIGTERM`,
    { timeout: 60_000 },
    async (t) => {
      const readyDir = mkdtempSync(join(tmpdir(), 'lody-mobile-cli-ready-'));
      const readyFile = join(readyDir, 'ready.json');
      t.after(() => rmSync(readyDir, { recursive: true, force: true }));

      const port = await getFreePort();
      const origin =
        mode === 'direct'
          ? `http://127.0.0.1:${port}`
          : mode === 'portless'
            ? 'https://feat-s1.lody-selfhost.localhost:1355'
            : 'http://override.localhost:1355';
      const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), HOME: readyDir };
      delete env.PORTLESS_CA_CERT;
      const args: string[] = [];
      let caPath: string | null = null;
      if (mode !== 'direct') {
        env.PORTLESS_URL = 'https://feat-s1.lody-selfhost.localhost:1355/';
        mkdirSync(join(readyDir, '.portless'));
        if (mode === 'flags') {
          env.PORT = '0';
          env.PORTLESS_CA_CERT = join(readyDir, 'custom.pem');
          args.push('--port', String(port), '--public-url', origin + '/');
        }
        caPath = env.PORTLESS_CA_CERT ?? join(readyDir, '.portless', 'ca.pem');
        writeFileSync(caPath, 'fixture');
      }
      const child = spawn(
        process.execPath,
        [
          '--no-use-env-proxy',
          '--import',
          './apps/electron/scripts/node-test-ts-resolve.mjs',
          './apps/cli-rs/parity-e2e/mobile-selfhost-server.mts',
          ...args,
          '--http-only',
          '--ready-file',
          readyFile,
        ],
        {
          cwd: REPO_ROOT,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );

      let stdout = '';
      let stderr = '';
      child.stdout?.setEncoding('utf8').on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr?.setEncoding('utf8').on('data', (chunk) => {
        stderr += chunk;
      });

      let daemonPid: number | null = null;
      try {
        const readyLine = await waitUntil(
          () => {
            const line = stdout
              .split(/\r?\n/)
              .map((l) => l.trim())
              .find((l) => l.startsWith('{"ready":true'));
            return line ? JSON.parse(line) : null;
          },
          'CLI ready JSON on stdout',
          30_000
        );

        assert.equal(readyLine.ready, true);
        assert.equal(readyLine.httpsOrigin, origin);
        assert.equal(readyLine.wsOrigin, origin.replace(/^http/, 'ws'));
        assert.equal(readyLine.caCertPath, caPath);
        daemonPid = readyLine.daemonPid;
        assert.ok(daemonPid);
        assert.deepEqual(JSON.parse(readFileSync(readyFile, 'utf8')), readyLine);

        const local = `http://127.0.0.1:${port}`;
        const config = await fetch(`${local}/.well-known/lody-configuration`);
        assert.equal(config.status, 200);
        const discovery = (await config.json()) as Record<string, string>;
        assert.equal(discovery.controlApiUrl, origin);
        assert.equal(discovery.authIssuerUrl, origin);
        assert.equal(discovery.streamsSyncUrl, origin);
        const token = await fetch(`${local}/api/loro-streams/token`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-lody-public-origin': 'https://outside.example',
          },
          body: JSON.stringify({ workspaceId: readyLine.workspaceId }),
        });
        assert.equal(token.status, 200);
        assert.equal(((await token.json()) as { gatewayBaseUrl: string }).gatewayBaseUrl, origin);
        const preflight = await fetch(`${local}/api/auth/sign-in/email`, {
          method: 'OPTIONS',
          headers: { origin, 'access-control-request-method': 'POST' },
        });
        assert.equal(preflight.status, 204);
        assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
        assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');
        const stateResp = await fetch(`${local}/__state`);
        assert.equal(stateResp.status, 200);
        const stateJson = (await stateResp.json()) as { daemon: { online: boolean } };
        assert.equal(stateJson.daemon.online, true);

        child.kill('SIGTERM');
        const exitCode = await waitUntil(
          () => (child.exitCode !== null ? String(child.exitCode) : null),
          'CLI exit after SIGTERM',
          15_000
        );
        assert.equal(Number(exitCode), 0, `Expected clean exit code 0, got ${exitCode}\n${stderr}`);
        assertProcessGone(daemonPid);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
        if (daemonPid) {
          try {
            process.kill(daemonPid, 'SIGKILL');
          } catch {
            /* empty */
          }
        }
      }
    }
  );
}

test('client creation publishes the verified workspace to both mobile directories', async (t) => {
  const certDir = mkdtempSync(join(tmpdir(), 'lody-mobile-create-'));
  t.after(() => rmSync(certDir, { recursive: true, force: true }));
  const server = await startMobileSelfhostServer({
    port: 0,
    certDir,
    startDaemon: false,
    seedE2ee: false,
  });
  t.after(() => server.close());
  const dispatcher = new Agent({ connect: { ca: readFileSync(server.caCertPath!, 'utf8') } });
  t.after(() => dispatcher.close());
  const call = async (path: string, body?: unknown, bearer?: string) => {
    const response = await undiciFetch(server.httpsOrigin + path, {
      dispatcher,
      headers: {
        'content-type': 'application/json',
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
    assert.equal(response.status, 200, path);
    return response.json();
  };
  const { email, password, userId } = server.readyInfo.testAccount;
  const login = (await call('/api/auth/sign-in/email', { email, password })) as { token: string };
  const jwt = (await call('/api/auth/convex/token', undefined, login.token)) as { token: string };
  const list = async () =>
    (await call('/api/auth/organization/list', undefined, login.token)) as Array<{
      id: string;
      name: string;
      contentMode: string;
      genesisHash?: string;
    }>;
  const members = async () =>
    (await call('/api/query', { path: 'e2eeMembers:workspaces', args: [{}] }, jwt.token)) as {
      value: Array<{ id: string; name: string; genesisHash: string }>;
    };
  assert.deepEqual((await members()).value, []);
  assert.equal(
    (await list()).some((org) => org.contentMode === 'e2ee'),
    false
  );
  const vector = JSON.parse(
    readFileSync(join(REPO_ROOT, 'packages/e2ee-core/test/ledger-v2-vector.json'), 'utf8')
  );
  const create = (genesisRecordHex: string) =>
    call(
      '/api/action',
      {
        path: 'e2eeWorkspaces:create',
        args: [
          {
            name: 'Mobile creation',
            slug: 'mobile-creation',
            accountId: userId,
            requestId: 'mobile-create',
            developerMode: true,
            genesisRecordHex,
            deviceCredentialHash: sha256Hex(Buffer.alloc(32)),
          },
        ],
      },
      jwt.token
    );
  const result = await create(vector.records[0]);
  assert.deepEqual(await create(vector.records[0]), result);
  const { e2eeWorkspaceId } = server.readyInfo;
  for (const rows of [await list(), (await members()).value]) {
    const encrypted = rows.filter((org) => org.id === e2eeWorkspaceId);
    assert.equal(encrypted.length, 1);
    assert.equal(encrypted[0]!.name, 'Mobile creation');
    assert.equal(encrypted[0]!.genesisHash, vector.recordHashes[0]);
  }
});

test('--split-origins separates Convex, site and worker HTTPS routes', async (t) => {
  const certDir = mkdtempSync(join(tmpdir(), 'lody-split-'));
  t.after(() => rmSync(certDir, { recursive: true, force: true }));
  const server = await startMobileSelfhostServer({
    splitOrigins: true,
    certDir,
    port: 0,
    startDaemon: false,
    seedE2ee: false,
  });
  t.after(() => server.close());
  const dispatcher = new Agent({ connect: { ca: readFileSync(server.caCertPath!, 'utf8') } });
  t.after(() => dispatcher.close());
  const { convexUrl, siteUrl, workerUrl, testAccount, workspaceId } = server.readyInfo;
  assert.equal(new Set([convexUrl, siteUrl, workerUrl]).size, 3);
  const discovery = await undiciFetch(convexUrl + '/.well-known/lody-configuration', {
    dispatcher,
  });
  assert.partialDeepStrictEqual(await discovery.json(), {
    controlApiUrl: convexUrl,
    siteOrigin: siteUrl,
    streamsSyncUrl: workerUrl,
  });
  const post = (url: string, body: unknown, bearer?: string) =>
    undiciFetch(url, {
      dispatcher,
      method: 'POST',
      body: JSON.stringify(body),
      headers: {
        'content-type': 'application/json',
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
    });
  const mutation = await post(siteUrl + '/api/mutation', {});
  assert.equal(mutation.status, 410);
  assert.equal(await mutation.text(), 'Mutation proxy is disabled');
  for (const path of ['/api/query', '/api/action']) {
    assert.equal((await post(siteUrl + path, {})).status, 403);
  }
  const { email, password } = testAccount;
  const login = await post(siteUrl + '/api/auth/sign-in/email', { email, password });
  const { token } = (await login.json()) as { token: string };
  const jwt = await undiciFetch(siteUrl + '/api/auth/convex/token', {
    dispatcher,
    headers: { authorization: `Bearer ${token}` },
  });
  const query = await post(
    convexUrl + '/api/query',
    {
      path: 'e2eeMembers:workspaces',
      args: [{}],
    },
    ((await jwt.json()) as { token: string }).token
  );
  assert.equal(query.status, 200);
  assert.partialDeepStrictEqual(await query.json(), { value: [] });
  const upload = await undiciFetch(
    workerUrl + `/api/workspaces/${workspaceId}/session-images/upload`,
    {
      dispatcher,
      method: 'POST',
      body: new Uint8Array(createTinyPngBuffer()),
      headers: {
        authorization: `Bearer ${token}`,
        'x-session-id': 'session',
        'x-file-mime-type': 'image/png',
      },
    }
  );
  assert.equal(upload.status, 200);
  assert.partialDeepStrictEqual(await upload.json(), { image: { type: 'image' } });
});
