import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get as getHttps } from 'node:https';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Agent, fetch as undiciFetch } from 'undici';
import type Ws from '../../cli/node_modules/@types/ws/index.d.ts';
import type { MachinePairingCreateResponse } from '../../../packages/shared/src/machine-pairing.ts';
import { Effect, Exit, Result, Scope } from '../../cli/node_modules/effect/dist/index.js';
import { makeNodeE2eeCustody } from '../../../packages/e2ee-core/src/adapters/node-custody/index.ts';
import {
  Bytes,
  accountUserId,
  derivePairingKeys,
  encodePairingRequest,
  hashRecordBytes,
  pairingRequestTag,
  prepareLedgerCommand,
  prepareMemberJoin,
  signDeviceCredentialBinding,
  signGenesisRecord,
  signLedgerRecord,
  verifyLedger,
  type LedgerView,
} from '../../../packages/e2ee-core/src/protocol/index.ts';
import {
  encodeMemberKeyPackage,
  memberOfferCheckpoint,
  signMemberOffer,
} from '../../../packages/e2ee-client/src/member.ts';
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
  LoroList,
  LoroMap,
  LoroText,
  REPO_ROOT,
  appendSessionUserTurn,
  createTinyPngBuffer,
  getFreePort,
  waitUntil,
} from './harness.mts';
import {
  createLoroStreamsJsonStreamClient,
  LoroStreamsMachineRpcClient,
} from '../../../packages/loro-streams-rpc/src/rpc.ts';
import {
  createEd25519CodeCollabV3IdentityProofSigner,
  createPlainStreamsCodeCollabV3Transport,
} from '../../../packages/loro-streams-rpc/src/code-collab-v3-streams.ts';
import {
  CodeCollabV3TrustedRemoteContextSchema,
  CodeCollabV3QueryFileOkSchema,
  CodeCollabV3SaveBeginOkSchema,
  CodeCollabV3SaveUploadingStatusSchema,
  CodeCollabV3SaveConflictResponseSchema,
  CodeCollabV3SaveCommitOkSchema,
} from '../../../packages/shared/src/code-collab-v3.ts';
import { streamsSnapshotCodec } from '../../../packages/shared/src/streams-snapshot-codec.ts';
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
      enableCodeCollabWrites: true,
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

      const sync = new WebSocket(`${server.wsOrigin}/api/1.0.0/sync`, {
        ca: caPem,
        headers: { authorization: `Bearer ${convexJwt}` },
      });
      try {
        const frames = on(sync, 'message', { signal: AbortSignal.timeout(10000) });
        const receive = async () => {
          const { value } = await frames.next();
          assert.ok(value);
          return JSON.parse(value[0].toString());
        };
        const send = (frame: object) => sync.send(JSON.stringify(frame));
        await once(sync, 'open', { signal: AbortSignal.timeout(5000) });
        send({
          type: 'Connect',
          sessionId: randomUUID(),
          connectionCount: 0,
          lastCloseReason: null,
        });
        let version = { ts: 'AAAAAAAAAAA=', querySet: 0, identity: 0 };
        const transition = async (identity: number, querySet: number) => {
          const frame = await receive();
          assert.equal(frame.type, 'Transition');
          assert.deepEqual(frame.startVersion, version);
          assert.equal(frame.endVersion.identity, identity);
          assert.equal(frame.endVersion.querySet, querySet);
          assert.notEqual(frame.endVersion.ts, version.ts);
          version = frame.endVersion;
          return frame.modifications;
        };
        const query = async () => {
          const baseVersion = version.querySet;
          send({
            type: 'ModifyQuerySet',
            baseVersion,
            newVersion: baseVersion + 1,
            modifications: [
              {
                type: 'Add',
                queryId: baseVersion,
                udfPath: 'machinePairing:getRequest',
                args: [pendingArgs],
              },
            ],
          });
          return (await transition(version.identity, baseVersion + 1))[0].value;
        };
        assert.equal(await query(), null);
        const cancel = (requestId: number) =>
          send({
            type: 'Mutation',
            requestId,
            udfPath: 'machinePairing:cancelRequest',
            args: [pendingArgs],
          });
        cancel(0);
        const denied = await receive();
        assert.equal(denied.type, 'MutationResponse');
        assert.equal(denied.success, false);
        assert.equal(denied.ts, undefined);
        send({ type: 'Authenticate', tokenType: 'User', baseVersion: 0, value: convexJwt });
        await transition(1, 1);
        assert.deepEqual(await query(), pending.request);
        cancel(1);
        const reply = await receive();
        assert.equal(reply.type, 'MutationResponse');
        assert.equal(reply.success, true);
        await transition(1, 2);
        assert.equal(version.ts, reply.ts);
        assert.deepEqual(await query(), { ...pending.request, status: 'cancelled' });
        send({ type: 'Authenticate', tokenType: 'None', baseVersion: 1 });
        await transition(2, 3);
        assert.equal(await query(), null);
        send({ type: 'Authenticate', tokenType: 'User', baseVersion: 2, value: signInBody.token });
        const failure = await receive();
        assert.equal(failure.type, 'AuthError');
        assert.equal(failure.baseVersion, 2);
        assert.equal(failure.authUpdateAttempted, true);
        assert.equal(await query(), null);
      } finally {
        sync.terminate();
      }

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
        const frames = on(wsTest, 'message', { signal: AbortSignal.timeout(5000) });
        const nextFrame = async () => {
          const { value } = await frames.next();
          assert.ok(value);
          return decodeServerFrame(new Uint8Array(value[0]), true);
        };
        wsTest.send(encodeClientFrame({ type: 'auth', reqId: 1, token: streamsTok.token }, true));
        // Riverrun may announce the initial connection (reqId 0) before our explicit auth.
        let authFrame = await nextFrame();
        assert.equal(authFrame.type, 'auth_ok');
        if (authFrame.reqId === 0) authFrame = await nextFrame();
        assert.equal(authFrame.type, 'auth_ok');
        assert.equal(authFrame.reqId, 1);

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
        assert.equal((await nextFrame()).type, 'join_ok');
        await frames.return?.();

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

      await t.test(
        'ordinary Code Collab signs and resumes saves by default through the real Rust host',
        async () => {
          const machineId = server.readyInfo.machineId;
          const context = await waitUntil(async () => {
            const directory = await convex<
              Array<{ machineId: string; codeCollabV3StreamsContext?: unknown }>
            >('query', 'machines:listSessionAccess', { workspaceId: wsId });
            return directory.find((m) => m.machineId === machineId)?.codeCollabV3StreamsContext;
          }, 'trusted ordinary host capabilities');
          const snapshot = CodeCollabV3TrustedRemoteContextSchema.parse(context);
          assert.equal(snapshot.capabilities.codeCollabV3StreamsSave, 1);
          const stop = new AbortController();
          const client = new LoroStreamsMachineRpcClient({
            workspaceId: wsId,
            machineId,
            streamClient: createLoroStreamsJsonStreamClient({
              baseUrl: server.httpsOrigin,
              bucketId: 'lody',
              getToken: remoteAuth,
              fetchImpl: (url, init) => httpsFetch(String(url), init as Record<string, unknown>),
            }),
          });
          try {
            const transport = createPlainStreamsCodeCollabV3Transport({
              client,
              ownerSessionId: sid,
              allowSave: true,
              getTrustedRemoteContext: () => snapshot,
              signProof: createEd25519CodeCollabV3IdentityProofSigner({
                workspaceId: wsId,
                signal: stop.signal,
                allowSave: true,
                onGeneration: () => {},
                issueIdentity: async (input, signal) => {
                  const response = await httpsFetch('/api/rpc/identity', {
                    method: 'POST',
                    signal,
                    headers: { ...bearerHeaders, 'content-type': 'application/json' },
                    body: JSON.stringify(input),
                  });
                  assert.equal(response.status, 200);
                  return response.json();
                },
              }),
            });
            const target = { sessionId: sid, rootId: 'main' } as const;
            const path = 'README.md';
            const disk = join(server.projectDir, path);
            const original = readFileSync(disk);
            const digest = (bytes: Buffer) => `sha256:${sha256Hex(bytes)}` as const;
            const { file } = CodeCollabV3QueryFileOkSchema.parse(
              await transport.query({
                ...target,
                kind: 'file',
                path,
                requireDigest: true,
              })
            );
            assert.equal(file.digest, digest(original));
            const payload = Buffer.from('🚀text\r\n'.repeat(15_000));
            const request = { ...target, saveId: randomBytes(16).toString('hex') };
            const base = { baseDigest: digest(original), baseVersion: file.version };
            const { uploadId, blockBytes } = CodeCollabV3SaveBeginOkSchema.parse(
              await transport.save({
                ...request,
                ...base,
                op: 'begin',
                path,
                newDigest: digest(payload),
                rawBytes: payload.length,
                maxBlockBytes: 65536,
              })
            );
            assert.equal(blockBytes, 65536);
            const put = async (index: number) => {
              const chunk = payload.subarray(index * blockBytes, (index + 1) * blockBytes);
              assert.deepEqual(
                await transport.save({
                  ...request,
                  op: 'put',
                  uploadId,
                  index,
                  blockDigest: digest(chunk),
                  data: chunk.toString('base64'),
                }),
                { status: 'ok', index, accepted: true }
              );
            };
            await Promise.all([put(0), put(2)]);
            const status = () => transport.save({ ...request, op: 'status' });
            const staging = CodeCollabV3SaveUploadingStatusSchema.parse(await status());
            assert.equal(staging.uploadId, uploadId);
            assert.deepEqual(Buffer.from(staging.receivedBitmap, 'base64'), Buffer.from([5]));
            assert.deepEqual(readFileSync(disk), original);
            await put(1);
            const committed = CodeCollabV3SaveCommitOkSchema.parse(
              await transport.save({ ...request, op: 'commit', uploadId })
            );
            assert.equal(committed.digest, digest(payload));
            assert.deepEqual(readFileSync(disk), payload);
            assert.deepEqual(await status(), committed);
            const replacement = Buffer.from('stale draft');
            const single = (path: string) =>
              transport.save({
                ...target,
                ...base,
                path,
                op: 'single',
                saveId: randomBytes(16).toString('hex'),
                newDigest: digest(replacement),
                rawBytes: replacement.length,
                data: replacement.toString('base64'),
              });
            const conflict = CodeCollabV3SaveConflictResponseSchema.parse(await single(path));
            assert.equal(conflict.diskDigest, committed.digest);
            assert.ok(conflict.diskRef);
            assert.deepEqual(await single('.ssh/id_rsa'), {
              status: 'error',
              code: 'permission_denied',
            });
            assert.deepEqual(readFileSync(disk), payload);
            const audit = (await (await httpsFetch('/__audit/native-reads')).json()) as Record<
              string,
              number
            >;
            assert.equal(audit.issued, 1);
            assert.equal(audit.verified, 1);
            assert.equal(audit.verifiedWrites, 1);
          } finally {
            stop.abort();
            client.stop();
          }
        }
      );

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

      for (let i = 0; i < 5; i++) {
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
          } catch {}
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

test('opt-in iOS WebView CORS admits only loopback HTTPS Streams without cookie authority', async (t) => {
  const certDir = mkdtempSync(join(tmpdir(), 'lody-ios-cors-'));
  t.after(() => rmSync(certDir, { recursive: true, force: true }));
  const options = { certDir, port: 0, startDaemon: false, seedE2ee: false };
  await assert.rejects(async () => {
    const invalid = await startMobileSelfhostServer({
      ...options,
      iosWebView: true,
      httpOnly: true,
    });
    await invalid.close();
  }, /direct HTTPS/);
  for (const iosWebView of [false, true]) {
    const server = await startMobileSelfhostServer({ ...options, splitOrigins: true, iosWebView });
    t.after(() => server.close());
    const dispatcher = new Agent({ connect: { ca: readFileSync(server.caCertPath!, 'utf8') } });
    t.after(() => dispatcher.close());
    const { workerUrl, siteUrl, convexUrl } = server.readyInfo;
    const stream = '/ds/lody/missing:meta/bootstrap';
    const origin = 'https://lody.ai';
    for (const [url, from, allowed] of [
      [workerUrl + stream, origin, iosWebView],
      [workerUrl + stream, origin + '.example', false],
      [siteUrl + stream, origin, false],
      [workerUrl + '/api/auth/sign-in/email', origin, false],
      [convexUrl + '/__state', origin, false],
    ] as const) {
      const response = await undiciFetch(url, {
        dispatcher,
        method: 'OPTIONS',
        headers: {
          origin: from,
          'access-control-request-method': 'GET',
          'access-control-request-headers': 'authorization,x-loro-client,x-loro-context',
        },
      });
      assert.equal(response.status, 204);
      assert.equal(response.headers.get('access-control-allow-origin'), allowed ? origin : null);
      if (allowed) {
        const headers = response.headers
          .get('access-control-allow-headers')
          ?.toLowerCase()
          .split(', ');
        for (const name of ['authorization', 'x-loro-client', 'x-loro-context']) {
          assert.ok(headers?.includes(name), name);
        }
      }
      assert.equal(response.headers.get('access-control-allow-credentials'), null);
    }
  }
});

test('iOS peer discovery pins Streams to the selected test relay only', async (t) => {
  const certDir = mkdtempSync(join(tmpdir(), 'lody-ios-peer-'));
  t.after(() => rmSync(certDir, { recursive: true, force: true }));
  const options = { certDir, port: 0, startDaemon: false, seedE2ee: false, iosPeerPort: 18445 };
  await assert.rejects(startMobileSelfhostServer(options), /--ios-webview/);
  const server = await startMobileSelfhostServer({ ...options, iosWebView: true });
  t.after(() => server.close());
  const { httpsOrigin, iosPeerPort } = server.readyInfo;
  const peer = '127.0.0.1:' + iosPeerPort;
  for (const host of [peer, 'attacker.invalid:18445', '127.0.0.1:1234']) {
    const body = await new Promise<string>((resolve, reject) => {
      getHttps(
        httpsOrigin + '/.well-known/lody-configuration',
        {
          ca: readFileSync(server.caCertPath!),
          servername: '',
          headers: { host, 'x-lody-public-origin': 'https://untrusted.invalid' },
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => {
            data += chunk;
          });
          res.on('error', reject);
          res.on('end', () => resolve(data));
        }
      ).on('error', reject);
    });
    const config = JSON.parse(body);
    const expected = host === peer ? 'https://' + peer : httpsOrigin;
    assert.equal(config.controlApiUrl, expected);
    assert.equal(config.streamsSyncUrl, expected);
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

test('a separate Streams gateway cannot serve the Worker routes or accept traffic on its behalf', async (t) => {
  const certDir = mkdtempSync(join(tmpdir(), 'lody-streams-'));
  t.after(() => rmSync(certDir, { recursive: true, force: true }));
  const server = await startMobileSelfhostServer({
    splitOrigins: true,
    splitStreams: true,
    certDir,
    port: 0,
    startDaemon: false,
    seedE2ee: false,
  });
  t.after(() => server.close());
  const dispatcher = new Agent({ connect: { ca: readFileSync(server.caCertPath!, 'utf8') } });
  t.after(() => dispatcher.close());
  const { convexUrl, siteUrl, workerUrl, streamsUrl } = server.readyInfo;
  assert.ok(streamsUrl);
  assert.equal(new Set([convexUrl, siteUrl, workerUrl, streamsUrl]).size, 4);
  const get = (url: string) => undiciFetch(url, { dispatcher });
  const discovery = await get(convexUrl + '/.well-known/lody-configuration');
  assert.partialDeepStrictEqual(await discovery.json(), {
    streamsSyncUrl: streamsUrl,
    blobServiceUrl: workerUrl,
  });
  assert.equal((await get(workerUrl + '/ds/lody-ec/workspace:meta')).status, 404);
  assert.equal((await get(streamsUrl + '/api/auth/get-session')).status, 404);
});

async function openTestCustody(dir: string) {
  const wrappingKey = randomBytes(32);
  const scope = Effect.runSync(Scope.make());
  const custody = await Effect.runPromise(
    makeNodeE2eeCustody({
      directory: dir,
      wrapper: {
        protection: 'os-keystore',
        wrap: async (value: string) => {
          const nonce = randomBytes(12);
          const cipher = createCipheriv('aes-256-gcm', wrappingKey, nonce);
          return Buffer.concat([
            nonce,
            cipher.update(Buffer.from(value, 'utf8')),
            cipher.final(),
            cipher.getAuthTag(),
          ]);
        },
        unwrap: async (value: Uint8Array) => {
          const decipher = createDecipheriv('aes-256-gcm', wrappingKey, value.subarray(0, 12));
          decipher.setAuthTag(value.subarray(-16));
          return {
            result: Buffer.concat([
              decipher.update(value.subarray(12, -16)),
              decipher.final(),
            ]).toString('utf8'),
            shouldReEncrypt: false,
          };
        },
      },
    }).pipe(Scope.provide(scope))
  );
  return {
    custody,
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

const expectOkResult = <T,>(res: Result.Result<T, unknown>): T => {
  assert.ok(Result.isSuccess(res), `Protocol Result failed: ${JSON.stringify(res)}`);
  return res.success;
};

test(
  'multi-workspace + multi-user auth, org lifecycle, auth:*, e2eeMembers, and e2eeJoinMailbox roundtrip',
  { timeout: 60_000 },
  async (t) => {
    const server = await startMobileSelfhostServer({
      splitOrigins: true,
      startDaemon: false,
      buildIfMissing: false,
    });
    const custodyRoot = mkdtempSync(join(tmpdir(), 'lody-selfhost-multi-custody-'));
    const ownerNode = await openTestCustody(join(custodyRoot, 'owner'));
    const memberNode = await openTestCustody(join(custodyRoot, 'member'));
    const guestNode = await openTestCustody(join(custodyRoot, 'guest'));
    const ownerJoinNode = await openTestCustody(join(custodyRoot, 'owner-join'));
    t.after(async () => {
      await ownerJoinNode.close();
      await guestNode.close();
      await memberNode.close();
      await ownerNode.close();
      await server.close();
      rmSync(custodyRoot, { recursive: true, force: true });
    });

    assert.ok(server.caCertPath);
    const caPem = readFileSync(server.caCertPath);
    const dispatcher = new Agent({ connect: { ca: caPem, rejectUnauthorized: true } });
    t.after(() => dispatcher.close());

    const { convexUrl, siteUrl, testAccount } = server.readyInfo;
    const postJson = (url: string, body: unknown, bearer?: string) =>
      undiciFetch(url, {
        dispatcher,
        method: 'POST',
        body: JSON.stringify(body),
        headers: {
          'content-type': 'application/json',
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        },
      });
    const getJson = (url: string, bearer?: string) =>
      undiciFetch(url, {
        dispatcher,
        headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
      });

    const signIn = async (email: string, password: string) => {
      const res = await postJson(siteUrl + '/api/auth/sign-in/email', { email, password });
      assert.equal(res.status, 200);
      const data = (await res.json()) as {
        token: string;
        user: { id: string; name: string; email: string };
      };
      const jwtRes = await getJson(siteUrl + '/api/auth/convex/token', data.token);
      assert.equal(jwtRes.status, 200);
      const { token: jwt } = (await jwtRes.json()) as { token: string };
      return { ...data, jwt };
    };

    const signUp = async (name: string, email: string, password: string) => {
      const res = await postJson(siteUrl + '/api/auth/sign-up/email', { name, email, password });
      assert.equal(res.status, 200);
      const data = (await res.json()) as {
        token: string;
        user: { id: string; name: string; email: string };
      };
      const jwtRes = await getJson(siteUrl + '/api/auth/convex/token', data.token);
      assert.equal(jwtRes.status, 200);
      const { token: jwt } = (await jwtRes.json()) as { token: string };
      return { ...data, jwt };
    };

    const convexCall = async <T = unknown,>(
      kind: 'query' | 'mutation' | 'action',
      path: string,
      args: Record<string, unknown>,
      jwt?: string
    ): Promise<T> => {
      const res = await postJson(
        `${convexUrl}/api/${kind}`,
        { path, args: [args], format: 'convex_encoded_json' },
        jwt
      );
      const payload = (await res.json()) as {
        status?: string;
        value?: T;
        errorMessage?: string;
      };
      if (res.status !== 200 || payload.status !== 'success') {
        throw new Error(`Convex ${kind} ${path} failed (${res.status}): ${payload.errorMessage}`);
      }
      return payload.value as T;
    };

    const owner = await signIn(testAccount.email, testAccount.password);
    const runTag = randomBytes(4).toString('hex');
    const member = await signUp('Member User', `member-${runTag}@lody.dev`, 'Pass1234!');
    const guest = await signUp('Guest User', `guest-${runTag}@lody.dev`, 'Pass1234!');

    assert.notEqual(owner.user.id, member.user.id);
    assert.notEqual(member.user.id, guest.user.id);
    assert.notEqual(owner.jwt, member.jwt);
    assert.ok(
      Result.isSuccess(accountUserId(member.user.id)),
      'Sign-up ID must be Crockford base32'
    );
    assert.ok(
      Result.isSuccess(accountUserId(guest.user.id)),
      'Sign-up ID must be Crockford base32'
    );

    const updateProfileRes = await postJson(
      siteUrl + '/api/auth/update-user',
      { name: 'Member Updated' },
      member.token
    );
    assert.equal(updateProfileRes.status, 200);
    const updatedSession = (await (
      await getJson(siteUrl + '/api/auth/get-session', member.token)
    ).json()) as { user: { name: string } };
    assert.equal(updatedSession.user.name, 'Member Updated');

    const slug = `team-ws-${runTag}`;
    assert.deepEqual(
      await convexCall('query', 'auth:isWorkspaceSlugAvailable', { slug }, owner.jwt),
      { available: true }
    );
    const createOrgRes = await postJson(
      siteUrl + '/api/auth/organization/create',
      { name: 'Team Plaintext WS', slug },
      owner.token
    );
    assert.equal(createOrgRes.status, 200);
    const createdOrg = (await createOrgRes.json()) as { id: string; name: string; slug: string };
    assert.deepEqual(
      await convexCall('query', 'auth:isWorkspaceSlugAvailable', { slug }, owner.jwt),
      { available: false }
    );

    const inviteRes = await postJson(
      siteUrl + '/api/auth/organization/invite-member',
      { organizationId: createdOrg.id, email: member.user.email, role: 'member' },
      owner.token
    );
    assert.equal(inviteRes.status, 200);
    const invitation = (await inviteRes.json()) as { id: string; organizationId: string };

    const invPreview = await convexCall<{
      status: string;
      organizationName: string;
      role: string;
    }>('query', 'auth:getInvitationPreview', { invitationId: invitation.id }, member.jwt);
    assert.equal(invPreview.status, 'available');
    assert.equal(invPreview.organizationName, 'Team Plaintext WS');
    assert.equal(invPreview.role, 'member');

    const fpBeforeAccept = await convexCall<string>(
      'query',
      'auth:getMyWorkspaceMembershipFingerprint',
      {},
      member.jwt
    );
    const acceptRes = await postJson(
      siteUrl + '/api/auth/organization/accept-invitation',
      { invitationId: invitation.id },
      member.token
    );
    assert.equal(acceptRes.status, 200);

    const fpAfterAccept = await convexCall<string>(
      'query',
      'auth:getMyWorkspaceMembershipFingerprint',
      {},
      member.jwt
    );
    const guestFp = await convexCall<string>(
      'query',
      'auth:getMyWorkspaceMembershipFingerprint',
      {},
      guest.jwt
    );
    const unauthFp = await convexCall<string | null>(
      'query',
      'auth:getMyWorkspaceMembershipFingerprint',
      {}
    );
    assert.ok(typeof fpAfterAccept === 'string' && fpAfterAccept.length === 64);
    assert.notEqual(fpAfterAccept, fpBeforeAccept);
    assert.notEqual(fpAfterAccept, guestFp);
    assert.equal(unauthFp, null);

    await convexCall(
      'mutation',
      'auth:transferWorkspaceOwnership',
      { workspaceId: createdOrg.id, targetMemberId: member.user.id },
      owner.jwt
    );
    const fullOrg = (await (
      await getJson(
        `${siteUrl}/api/auth/organization/get-full-organization?organizationId=${createdOrg.id}`,
        member.token
      )
    ).json()) as { members: Array<{ userId: string; role: string }> };
    assert.equal(fullOrg.members.find((m) => m.userId === member.user.id)?.role, 'owner');

    const delOrgRes = await postJson(
      siteUrl + '/api/auth/organization/delete',
      { organizationId: createdOrg.id },
      member.token
    );
    assert.equal(delOrgRes.status, 200);
    assert.deepEqual(
      await convexCall('query', 'auth:isWorkspaceSlugAvailable', { slug }, owner.jwt),
      { available: true }
    );

    const ownerPrepared = await Effect.runPromise(ownerNode.custody.prepareDevice());
    const ownerMembershipId = expectOkResult(Bytes.membershipId(randomBytes(16)));
    const ownerAcctId = expectOkResult(accountUserId(owner.user.id));
    const epoch0Key = expectOkResult(Bytes.epochKey(randomBytes(32)));
    const { genesis, record: genesisRecord } = await Effect.runPromise(
      signGenesisRecord({
        signer: ownerPrepared.ledgerSigner,
        initialKey: epoch0Key,
        membershipId: ownerMembershipId,
        userId: ownerAcctId,
      })
    );
    const ownerDev = await Effect.runPromise(
      ownerNode.custody.retainDevice(genesis, ownerPrepared)
    );
    const ownerCred = await Effect.runPromise(
      ownerNode.custody.prepareDeviceCredential(genesis, ownerDev.deviceId)
    );
    const genesisHex = Buffer.from(genesisRecord).toString('hex');
    const genesisHashHex = Buffer.from(genesis.toBytes()).toString('hex');
    const ownerDevIdHex = Buffer.from(ownerDev.deviceId).toString('hex');
    const e2eeCreateReq = {
      developerMode: true as const,
      name: 'Second E2EE Workspace',
      slug: `e2ee-ws-${runTag}`,
      accountId: owner.user.id,
      requestId: `create-${runTag}`,
      genesisRecordHex: genesisHex,
      deviceCredentialHash: ownerCred.credentialHash,
    };
    const e2eeWs = await convexCall<{ workspaceId: string; genesisHash: string }>(
      'action',
      'e2eeWorkspaces:create',
      e2eeCreateReq,
      owner.jwt
    );
    assert.ok(e2eeWs.workspaceId);
    assert.equal(e2eeWs.genesisHash, genesisHashHex);

    const ownerDevAccess = {
      workspaceId: e2eeWs.workspaceId,
      accountId: owner.user.id,
      deviceId: ownerDevIdHex,
      credential: ownerCred.credential,
    };

    const view1: LedgerView = expectOkResult(
      verifyLedger({
        anchor: genesis,
        records: [genesisRecord],
        checkpoint: { head: hashRecordBytes(genesisRecord), length: 1 },
      })
    );
    const inviteToken = randomBytes(16).toString('hex');
    const offerExpiry = Date.now() + 300_000;
    const signedOffer = await Effect.runPromise(
      signMemberOffer(
        {
          version: 2,
          mode: 'email',
          workspaceId: e2eeWs.workspaceId,
          genesisHash: genesisHashHex,
          token: inviteToken,
          endorser: ownerDevIdHex,
          ...memberOfferCheckpoint(view1),
          expiresAt: offerExpiry,
        },
        ownerDev.ledgerSigner
      )
    );
    await convexCall(
      'mutation',
      'e2eeMembers:createInvitation',
      { ...ownerDevAccess, offer: signedOffer, email: member.user.email },
      owner.jwt
    );

    const memberPreview = await convexCall<{ status: string; workspaceName: string }>(
      'query',
      'e2eeMembers:preview',
      { token: inviteToken },
      member.jwt
    );
    assert.equal(memberPreview.status, 'available');
    assert.equal(memberPreview.workspaceName, 'Second E2EE Workspace');

    const memberPrepared = await Effect.runPromise(memberNode.custody.prepareDevice());
    const memberReqIdBytes = randomBytes(16);
    const memberReqId = expectOkResult(Bytes.requestId(memberReqIdBytes));
    const memberAcctId = expectOkResult(accountUserId(member.user.id));
    const memberJoin = await Effect.runPromise(
      prepareMemberJoin({
        genesis,
        requestId: memberReqId,
        userId: memberAcctId,
        expiresAt: offerExpiry,
        signer: memberPrepared.ledgerSigner,
      })
    );
    const memberDev = await Effect.runPromise(
      memberNode.custody.retainDevice(genesis, memberPrepared)
    );
    const memberCred = await Effect.runPromise(
      memberNode.custody.prepareDeviceCredential(genesis, memberDev.deviceId)
    );
    const bindingSig = await Effect.runPromise(
      signDeviceCredentialBinding({
        genesis,
        pairingSessionId: memberReqIdBytes,
        credentialHash: Buffer.from(memberCred.credentialHash, 'hex'),
        signer: memberDev.ledgerSigner,
      })
    );
    const keyPackageHex = encodeMemberKeyPackage({
      evidence: memberJoin.evidence,
      credentialHash: memberCred.credentialHash,
      bindingSignature: bindingSig,
    });

    const submitted = await convexCall<{ id: string; requestId: string; state: string }>(
      'mutation',
      'e2eeMembers:submit',
      { token: inviteToken, keyPackageHex },
      member.jwt
    );
    assert.equal(submitted.state, 'pending');

    const pendingList = await convexCall<{
      items: Array<{ requestId: string }>;
      invitations: unknown[];
    }>('query', 'e2eeMembers:pending', ownerDevAccess, owner.jwt);
    assert.ok(pendingList.items.some((it) => it.requestId === submitted.requestId));

    const readReq = await convexCall<{ requestId: string }>(
      'query',
      'e2eeMembers:read',
      { ...ownerDevAccess, requestId: submitted.requestId },
      owner.jwt
    );
    assert.equal(readReq.requestId, submitted.requestId);

    const capCmd = expectOkResult(
      prepareLedgerCommand(view1, expectOkResult(Bytes.deviceId(ownerDev.deviceId)), {
        _tag: 'DeclareCapabilities',
        capabilities: [1, 2],
      })
    );
    const capRecord = await Effect.runPromise(signLedgerRecord(capCmd, ownerDev.ledgerSigner));
    await convexCall(
      'action',
      'e2eeWorkspaces:appendRecord',
      {
        ...ownerDevAccess,
        requestId: `cap-${runTag}`,
        recordHex: Buffer.from(capRecord).toString('hex'),
      },
      owner.jwt
    );
    const view2: LedgerView = expectOkResult(
      verifyLedger({
        anchor: genesis,
        records: [genesisRecord, capRecord],
        checkpoint: { head: hashRecordBytes(capRecord), length: 2 },
      })
    );
    const admitCmd = expectOkResult(
      prepareLedgerCommand(view2, expectOkResult(Bytes.deviceId(ownerDev.deviceId)), {
        _tag: 'AdmitMember',
        membershipId: expectOkResult(Bytes.membershipId(memberJoin.request.requestId.toBytes())),
        request: memberJoin.request,
      })
    );
    const admitRecord = await Effect.runPromise(signLedgerRecord(admitCmd, ownerDev.ledgerSigner));
    await convexCall(
      'action',
      'e2eeWorkspaces:appendRecord',
      {
        ...ownerDevAccess,
        requestId: `admit-${runTag}`,
        recordHex: Buffer.from(admitRecord).toString('hex'),
      },
      owner.jwt
    );

    const claimRes = await convexCall<{ requestId: string; state: string }>(
      'mutation',
      'e2eeMembers:claim',
      { workspaceId: e2eeWs.workspaceId, requestId: submitted.requestId },
      member.jwt
    );
    assert.equal(claimRes.state, 'committed');
    assert.equal(claimRes.requestId, submitted.requestId);

    const memberWorkspaces = await convexCall<Array<{ id: string; role: string }>>(
      'query',
      'e2eeMembers:workspaces',
      {},
      member.jwt
    );
    assert.equal(memberWorkspaces.length, 1);
    assert.equal(memberWorkspaces[0]!.id, e2eeWs.workspaceId);

    const guestWorkspaces = await convexCall<Array<{ id: string }>>(
      'query',
      'e2eeMembers:workspaces',
      {},
      guest.jwt
    );
    assert.equal(guestWorkspaces.length, 0);

    const rejectToken = randomBytes(16).toString('hex');
    const rejectOffer = await Effect.runPromise(
      signMemberOffer(
        {
          version: 2,
          mode: 'link',
          workspaceId: e2eeWs.workspaceId,
          genesisHash: genesisHashHex,
          token: rejectToken,
          endorser: ownerDevIdHex,
          ...memberOfferCheckpoint(view1),
          expiresAt: Date.now() + 300_000,
        },
        ownerDev.ledgerSigner
      )
    );
    await convexCall(
      'mutation',
      'e2eeMembers:createInvitation',
      { ...ownerDevAccess, offer: rejectOffer },
      owner.jwt
    );
    const guestPrepared = await Effect.runPromise(guestNode.custody.prepareDevice());
    const guestReqIdBytes = randomBytes(16);
    const guestJoin = await Effect.runPromise(
      prepareMemberJoin({
        genesis,
        requestId: expectOkResult(Bytes.requestId(guestReqIdBytes)),
        userId: expectOkResult(accountUserId(guest.user.id)),
        expiresAt: rejectOffer.expiresAt,
        signer: guestPrepared.ledgerSigner,
      })
    );
    const guestDev = await Effect.runPromise(
      guestNode.custody.retainDevice(genesis, guestPrepared)
    );
    const guestCred = await Effect.runPromise(
      guestNode.custody.prepareDeviceCredential(genesis, guestDev.deviceId)
    );
    const guestPkg = encodeMemberKeyPackage({
      evidence: guestJoin.evidence,
      credentialHash: guestCred.credentialHash,
      bindingSignature: await Effect.runPromise(
        signDeviceCredentialBinding({
          genesis,
          pairingSessionId: guestReqIdBytes,
          credentialHash: Buffer.from(guestCred.credentialHash, 'hex'),
          signer: guestDev.ledgerSigner,
        })
      ),
    });
    const guestReq = await convexCall<{ requestId: string; state: string }>(
      'mutation',
      'e2eeMembers:submit',
      { token: rejectToken, keyPackageHex: guestPkg },
      guest.jwt
    );
    assert.equal(guestReq.state, 'pending');
    const rejected = await convexCall<{ state: string }>(
      'mutation',
      'e2eeMembers:reject',
      { ...ownerDevAccess, requestId: guestReq.requestId },
      owner.jwt
    );
    assert.equal(rejected.state, 'rejected');
    const retired = await convexCall<{ state: string }>(
      'mutation',
      'e2eeMembers:retire',
      { token: rejectToken, keyPackageHex: guestPkg },
      guest.jwt
    );
    assert.equal(retired.state, 'rejected');
    const revokedInv = await convexCall<{ revoked: boolean }>(
      'mutation',
      'e2eeMembers:revoke',
      { ...ownerDevAccess, token: rejectToken },
      owner.jwt
    );
    assert.equal(revokedInv.revoked, true);
    assert.deepEqual(
      await convexCall('query', 'e2eeMembers:preview', { token: rejectToken }, guest.jwt),
      { status: 'unavailable' }
    );

    const joinPrepared = await Effect.runPromise(ownerJoinNode.custody.prepareDevice());
    const joinSessionBytes = randomBytes(16);
    const joinSessionHex = Buffer.from(joinSessionBytes).toString('hex');
    const joinDev = await Effect.runPromise(
      ownerJoinNode.custody.retainDevice(genesis, joinPrepared)
    );
    const joinCred = await Effect.runPromise(
      ownerJoinNode.custody.prepareDeviceCredential(genesis, joinDev.deviceId)
    );
    const joinBegin = await convexCall<{ status: string; pairingSessionId: string }>(
      'mutation',
      'e2eeJoinMailbox:begin',
      {
        workspaceId: e2eeWs.workspaceId,
        pairingSessionId: joinSessionHex,
        genesisHash: genesisHashHex,
        signingPublicKey: Buffer.from(joinDev.publicKey.toBytes()).toString('hex'),
        credentialHash: joinCred.credentialHash,
        requestHex: Buffer.from('join-request-' + runTag).toString('hex'),
      },
      owner.jwt
    );
    assert.equal(joinBegin.status, 'pending');

    const joinStatus = await convexCall<{ status: string }>(
      'query',
      'e2eeJoinMailbox:status',
      { workspaceId: e2eeWs.workspaceId, pairingSessionId: joinSessionHex },
      owner.jwt
    );
    assert.equal(joinStatus.status, 'pending');

    const joinRead = await convexCall<{ signingPublicKey: string; requestHex: string }>(
      'query',
      'e2eeJoinMailbox:readRequest',
      { ...ownerDevAccess, pairingSessionId: joinSessionHex },
      owner.jwt
    );
    assert.equal(
      joinRead.signingPublicKey,
      Buffer.from(joinDev.publicKey.toBytes()).toString('hex')
    );

    const joinPublished = await convexCall<{ status: string }>(
      'mutation',
      'e2eeJoinMailbox:publish',
      {
        ...ownerDevAccess,
        pairingSessionId: joinSessionHex,
        invitationHex: Buffer.from('sealed-invite-' + runTag).toString('hex'),
      },
      owner.jwt
    );
    assert.equal(joinPublished.status, 'published');

    const joinClaimed = await convexCall<{
      status: string;
      publisher: string | null;
      invitationHex: string | null;
    }>(
      'query',
      'e2eeJoinMailbox:claim',
      { workspaceId: e2eeWs.workspaceId, pairingSessionId: joinSessionHex },
      owner.jwt
    );
    assert.equal(joinClaimed.status, 'published');
    assert.equal(joinClaimed.publisher, ownerDevIdHex);
    assert.equal(joinClaimed.invitationHex, Buffer.from('sealed-invite-' + runTag).toString('hex'));

    const cancelSessionHex = Buffer.from(randomBytes(16)).toString('hex');
    await convexCall(
      'mutation',
      'e2eeJoinMailbox:begin',
      {
        workspaceId: e2eeWs.workspaceId,
        pairingSessionId: cancelSessionHex,
        genesisHash: genesisHashHex,
        signingPublicKey: Buffer.from(joinDev.publicKey.toBytes()).toString('hex'),
        credentialHash: joinCred.credentialHash,
        requestHex: Buffer.from('cancel-request-' + runTag).toString('hex'),
      },
      owner.jwt
    );
    const cancelledJoin = await convexCall<{ status: string }>(
      'mutation',
      'e2eeJoinMailbox:cancel',
      { workspaceId: e2eeWs.workspaceId, pairingSessionId: cancelSessionHex },
      owner.jwt
    );
    assert.equal(cancelledJoin.status, 'cancelled');
  }
);

test(
  'e2eeAccountPairing:listPending, accountSecurityEvents:list, deviceAuth:validateCliToken, fast POST /__reset, and wire canary audit',
  { timeout: 60_000 },
  async (t) => {
    const server = await startMobileSelfhostServer({
      splitOrigins: true,
      startDaemon: false,
      buildIfMissing: false,
    });
    t.after(() => server.close());

    assert.ok(server.caCertPath);
    const caPem = readFileSync(server.caCertPath);
    const dispatcher = new Agent({ connect: { ca: caPem, rejectUnauthorized: true } });
    t.after(() => dispatcher.close());

    const { convexUrl, siteUrl, testAccount, e2eeWorkspaceId } = server.readyInfo;
    const postJson = (url: string, body: unknown, bearer?: string) =>
      undiciFetch(url, {
        dispatcher,
        method: 'POST',
        body: JSON.stringify(body),
        headers: {
          'content-type': 'application/json',
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        },
      });
    const getJson = (url: string, bearer?: string) =>
      undiciFetch(url, {
        dispatcher,
        headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
      });
    const convexCall = async <T = unknown,>(
      kind: 'query' | 'mutation' | 'action',
      path: string,
      args: Record<string, unknown>,
      jwt?: string
    ): Promise<T> => {
      const res = await postJson(
        `${convexUrl}/api/${kind}`,
        { path, args: [args], format: 'convex_encoded_json' },
        jwt
      );
      const payload = (await res.json()) as { status?: string; value?: T; errorMessage?: string };
      if (res.status !== 200 || payload.status !== 'success') {
        throw new Error(`Convex ${kind} ${path} failed (${res.status}): ${payload.errorMessage}`);
      }
      return payload.value as T;
    };

    const signInRes = await postJson(siteUrl + '/api/auth/sign-in/email', {
      email: testAccount.email,
      password: testAccount.password,
    });
    assert.equal(signInRes.status, 200);
    const { token: ownerTok } = (await signInRes.json()) as { token: string };
    const { token: ownerJwt } = (await (
      await getJson(siteUrl + '/api/auth/convex/token', ownerTok)
    ).json()) as { token: string };

    const devCodeRes = await postJson(siteUrl + '/api/auth/device/code', {
      client_id: 'lody-cli',
    });
    assert.equal(devCodeRes.status, 200);
    const devCode = (await devCodeRes.json()) as {
      device_code: string;
      user_code: string;
      verification_uri: string;
    };
    const devCheck = await getJson(
      `${siteUrl}/api/auth/device?user_code=${encodeURIComponent(devCode.user_code)}`,
      ownerTok
    );
    assert.equal(devCheck.status, 200);
    assert.partialDeepStrictEqual(await devCheck.json(), { status: 'pending' });

    const approveRes = await postJson(
      siteUrl + '/api/cli/device/approve',
      { userCode: devCode.user_code },
      ownerTok
    );
    assert.equal(approveRes.status, 200);

    const tokenRes = await postJson(siteUrl + '/api/auth/device/token', {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: devCode.device_code,
      client_id: 'lody-cli',
    });
    assert.equal(tokenRes.status, 200);
    const { access_token: cliToken } = (await tokenRes.json()) as { access_token: string };
    assert.ok(cliToken.startsWith('lody_cli_'));

    const directValidate = await postJson(siteUrl + '/api/query', {
      path: 'deviceAuth:validateCliToken',
      args: [{ token: cliToken }],
    });
    assert.equal(directValidate.status, 200);
    assert.partialDeepStrictEqual(await directValidate.json(), {
      valid: true,
      userId: testAccount.userId,
      user: { email: testAccount.email },
    });

    const invalidValidate = await postJson(siteUrl + '/api/query', {
      path: 'deviceAuth:validateCliToken',
      args: [{ token: 'bogus_cli_token' }],
    });
    assert.equal(invalidValidate.status, 200);
    assert.deepEqual(await invalidValidate.json(), { valid: false, reason: 'invalid_token' });

    const convexValidate = await convexCall<{ valid: boolean; userId: string }>(
      'query',
      'deviceAuth:validateCliToken',
      { token: cliToken }
    );
    assert.equal(convexValidate.valid, true);
    assert.equal(convexValidate.userId, testAccount.userId);

    const pairingSecret = randomBytes(16);
    const pairingKeys = expectOkResult(derivePairingKeys(pairingSecret));
    const expiresAt = Date.now() + 180_000;
    const pairingReq = {
      account: testAccount.email,
      lookupId: pairingKeys.lookupId,
      direction: 'requester-shows' as const,
      deviceName: 'Test Pairing Device',
      expiresAt,
      rows: [
        {
          genesis: randomBytes(32),
          possessionEvidence: randomBytes(16),
          credentialHash: randomBytes(32),
        },
      ],
    };
    const reqBytes = expectOkResult(encodePairingRequest(pairingReq));
    const reqTag = expectOkResult(pairingRequestTag(pairingKeys, pairingReq));
    const lookupHex = Buffer.from(pairingKeys.lookupId).toString('hex');
    const createdPairing = await convexCall<{ requestId: string; status: string }>(
      'mutation',
      'e2eeAccountPairing:submit',
      {
        lookupId: lookupHex,
        deviceName: 'Test Pairing Device',
        expiresAt,
        requestHex: Buffer.from(reqBytes).toString('hex'),
        requestTagHex: Buffer.from(reqTag).toString('hex'),
        workspaces: [{ workspaceId: e2eeWorkspaceId, genesisHash: '00'.repeat(32) }],
      },
      ownerJwt
    );
    assert.equal(createdPairing.status, 'pending');

    const pendingA = await convexCall<Array<{ requestId: string }>>(
      'query',
      'e2eeAccountPairing:pending',
      {},
      ownerJwt
    );
    const pendingB = await convexCall<Array<{ requestId: string }>>(
      'query',
      'e2eeAccountPairing:listPending',
      {},
      ownerJwt
    );
    assert.deepEqual(pendingB, pendingA);
    assert.ok(pendingB.some((p) => p.requestId === createdPairing.requestId));

    await convexCall(
      'mutation',
      'e2eeRecoveryVault:reserveReplacementVault',
      { vaultId: `vault-${randomBytes(4).toString('hex')}` },
      ownerJwt
    );
    const secPage = await convexCall<{
      events: Array<{ id: string; kind: string }>;
      nextCursor: string | null;
    }>('query', 'accountSecurityEvents:list', { limit: 10 }, ownerJwt);
    assert.ok(secPage.events.some((e) => e.kind === 'vault_replacement_reserved'));

    const canarySecret = `CANARY_MULTI_${randomBytes(6).toString('hex')}`;
    const regCanary = await postJson(convexUrl + '/__audit/canaries', {
      label: 'userPrompt',
      text: canarySecret,
    });
    assert.equal(regCanary.status, 201);

    await postJson(siteUrl + '/api/auth/update-user', { name: `Leaked ${canarySecret}` }, ownerTok);
    await postJson(
      convexUrl + '/api/mutation',
      {
        path: 'e2eeJoinMailbox:begin',
        args: [
          {
            workspaceId: e2eeWorkspaceId,
            pairingSessionId: canarySecret,
            genesisHash: '00'.repeat(32),
            signingPublicKey: '00'.repeat(32),
            credentialHash: '00'.repeat(32),
            requestHex: 'aa',
          },
        ],
        format: 'convex_encoded_json',
      },
      ownerJwt
    );

    const violationsRes = await getJson(convexUrl + '/__audit/violations');
    assert.equal(violationsRes.status, 200);
    const violations = (await violationsRes.json()) as Array<{
      label: string;
      route: string;
      surface: string;
    }>;
    assert.ok(
      violations.some((v) => v.label === 'userPrompt' && v.route.includes('update-user')),
      `Expected wire canary leak detection on /api/auth/update-user, got: ${JSON.stringify(violations)}`
    );
    assert.ok(
      violations.some((v) => v.label === 'userPrompt' && v.surface === 'body'),
      `Expected body canary violation on mutation route, got: ${JSON.stringify(violations)}`
    );

    const resetRes = await postJson(convexUrl + '/__reset', { hard: false });
    assert.equal(resetRes.status, 200);
    const resetBody = (await resetRes.json()) as { ok: boolean; resetMs: number };
    assert.equal(resetBody.ok, true);
    assert.ok(
      resetBody.resetMs < 200,
      `Expected POST /__reset < 200ms, got ${resetBody.resetMs}ms`
    );

    const postResetViolations = (await (
      await getJson(convexUrl + '/__audit/violations')
    ).json()) as unknown[];
    assert.equal(postResetViolations.length, 0);

    const afterResetSignIn = await postJson(siteUrl + '/api/auth/sign-in/email', {
      email: testAccount.email,
      password: testAccount.password,
    });
    assert.equal(afterResetSignIn.status, 200);
    const { token: freshTok } = (await afterResetSignIn.json()) as { token: string };
    const { token: freshJwt } = (await (
      await getJson(siteUrl + '/api/auth/convex/token', freshTok)
    ).json()) as { token: string };
    assert.deepEqual(await convexCall('query', 'e2eeAccountPairing:listPending', {}, freshJwt), []);
    const secAfter = await convexCall<{ events: unknown[] }>(
      'query',
      'accountSecurityEvents:list',
      { limit: 10 },
      freshJwt
    );
    assert.equal(secAfter.events.length, 0);
    assert.deepEqual(
      await (
        await postJson(siteUrl + '/api/query', {
          path: 'deviceAuth:validateCliToken',
          args: [{ token: cliToken }],
        })
      ).json(),
      { valid: false, reason: 'invalid_token' }
    );
  }
);

test(
  '--ws-daemon CLI flag and enableDaemonStreamsWs: true run real Rust daemon over /ds/ws',
  { timeout: 120_000 },
  async (t) => {
    const cliReadyDir = mkdtempSync(join(tmpdir(), 'lody-selfhost-ws-cli-'));
    const cliReadyFile = join(cliReadyDir, 'ready.json');
    const cliPort = await getFreePort();
    const cliChild = spawn(
      process.execPath,
      [
        '--no-use-env-proxy',
        '--import',
        './apps/electron/scripts/node-test-ts-resolve.mjs',
        'apps/cli-rs/parity-e2e/mobile-selfhost-server.mts',
        '--http-only',
        '--ws-daemon',
        '--port',
        String(cliPort),
        '--ready-file',
        cliReadyFile,
        '--no-daemon',
      ],
      { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    try {
      await waitUntil(
        () => (existsSync(cliReadyFile) ? JSON.parse(readFileSync(cliReadyFile, 'utf8')) : null),
        'mobile-selfhost-server --ws-daemon ready file',
        20_000
      );
      cliChild.kill('SIGTERM');
      await once(cliChild as unknown as NodeJS.EventEmitter, 'exit', {
        signal: AbortSignal.timeout(10_000),
      });
    } finally {
      if (cliChild.exitCode === null) cliChild.kill('SIGKILL');
      rmSync(cliReadyDir, { recursive: true, force: true });
    }

    const server = await startMobileSelfhostServer({
      enableDaemonStreamsWs: true,
      buildIfMissing: false,
    });
    t.after(() => server.close());

    assert.ok(server.caCertPath);
    const caPem = readFileSync(server.caCertPath);
    const tlsAgent = new Agent({ connect: { ca: caPem, rejectUnauthorized: true } });
    t.after(() => tlsAgent.close());
    const httpsFetch = (pathOrUrl: string, init: Record<string, unknown> = {}) => {
      const target = pathOrUrl.startsWith('http') ? pathOrUrl : `${server.httpsOrigin}${pathOrUrl}`;
      return undiciFetch(target, {
        ...init,
        dispatcher: tlsAgent,
      } as Parameters<typeof undiciFetch>[1]) as unknown as Promise<Response>;
    };

    const signInRes = await httpsFetch('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: server.readyInfo.testAccount.email,
        password: server.readyInfo.testAccount.password,
      }),
    });
    assert.equal(signInRes.status, 200);
    const { token: sessionToken } = (await signInRes.json()) as { token: string };
    const { token: convexJwt } = (await (
      await httpsFetch('/api/auth/convex/token', {
        headers: { authorization: `Bearer ${sessionToken}` },
      })
    ).json()) as { token: string };
    const { token: streamsToken } = (await (
      await httpsFetch('/api/loro-streams/token', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${convexJwt}` },
        body: JSON.stringify({ workspaceId: server.readyInfo.workspaceId }),
      })
    ).json()) as { token: string };

    const presenceWs = new WebSocket(`${server.wsOrigin}/ds/ws`, DS_WS_SUBPROTOCOL_V1_1, {
      ca: caPem,
      headers: { authorization: `Bearer ${streamsToken}` },
    });
    try {
      const frames = on(presenceWs, 'message', { signal: AbortSignal.timeout(20_000) });
      const nextFrame = async () => {
        const { value } = await frames.next();
        assert.ok(value);
        return decodeServerFrame(new Uint8Array(value[0]), true);
      };
      assert.equal((await nextFrame()).type, 'auth_ok');
      const joinOk = nextFrame();
      presenceWs.send(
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
      assert.equal((await joinOk).type, 'eph_join_ok');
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
          ) {
            break;
          }
        }
      } finally {
        presence.destroy();
        await frames.return?.();
      }
    } finally {
      presenceWs.terminate();
    }

    const wsId = server.readyInfo.workspaceId;
    const sid = randomUUID();
    const roomId = `session-${sid}`;
    const nonce = randomBytes(12).toString('hex');
    const sessStreamUrl = `${server.httpsOrigin}/ds/lody/${encodeURIComponent(`${wsId}:s:${sid}`)}`;
    const putSess = await httpsFetch(sessStreamUrl, {
      method: 'PUT',
      headers: {
        'content-type': 'application/octet-stream',
        authorization: `Bearer ${streamsToken}`,
      },
    });
    assert.ok(putSess.ok || putSess.status === 409);
    await putSess.arrayBuffer();

    const sessDoc = new LoroDoc();
    const sessCrdt = new streamsLoro.StreamsCrdt({
      streamUrl: sessStreamUrl,
      adapter: streamsLoro.createLoroDocAdapter(sessDoc),
      auth: async () => streamsToken,
      fetch: (input: string, init?: RequestInit) =>
        httpsFetch(input, init as Record<string, unknown>),
    });
    await sessCrdt.join();
    const metaFlock = new Flock('ws-daemon-meta');
    const metaCrdt = new streamsFlock.StreamsCrdt({
      streamUrl: `${server.httpsOrigin}/ds/lody/${encodeURIComponent(`${wsId}:meta`)}`,
      adapter: streamsFlock.createFlockAdapter(metaFlock),
      auth: async () => streamsToken,
      fetch: (input: string, init?: RequestInit) =>
        httpsFetch(input, init as Record<string, unknown>),
    });
    await metaCrdt.join();

    const turnId = `turn-${nonce}`;
    appendSessionUserTurn(sessDoc, sid, turnId, `WS daemon roundtrip [NONCE:${nonce}]`, {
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
      'daemon + scripted-acp assistant reply with LODY_LORO_STREAMS_WS_ENABLED=true',
      25_000
    );
    const replyText = (assistantReply.items ?? [])
      .filter((i) => i.type === 'text')
      .map((i) => i.text ?? '')
      .join('');
    assert.ok(replyText.includes(nonce));

    await sessCrdt.close?.();
    await metaCrdt.close?.();
    sessDoc.free();
    metaFlock.free?.();
  }
);

test('GET /__state decodes zstd-compacted Riverrun snapshots, ignores missing streams, and logs decode errors', async (t) => {
  const certDir = mkdtempSync(join(tmpdir(), 'lody-mobile-zstd-'));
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

  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((arg) => String(arg)).join(' '));
  };
  t.after(() => {
    console.warn = originalWarn;
  });

  type DiagnosticState = {
    sessions: Array<{
      id: string;
      title: string | null;
      messageCount: number;
      latestUserText: string | null;
      latestAssistantText: string | null;
    }>;
    recentErrors: Array<{ at: string; route: string; message: string }>;
  };

  const getState = async (): Promise<DiagnosticState> => {
    const resp = await undiciFetch(`${server.httpsOrigin}/__state`, { dispatcher });
    assert.equal(resp.status, 200);
    return (await resp.json()) as DiagnosticState;
  };

  const riverrunAuth = async () => 'parity-cloud-streams-token';
  const ensureRiverrunStream = async (streamUrl: string) => {
    const resp = await fetch(streamUrl, {
      method: 'PUT',
      headers: {
        'content-type': 'application/octet-stream',
        authorization: `Bearer ${await riverrunAuth()}`,
      },
    });
    assert.ok(resp.status === 200 || resp.status === 201 || resp.status === 409);
    await resp.arrayBuffer();
  };

  const assertStoredSnapshotIsZstd = async (streamUrl: string, label: string) => {
    const resp = await fetch(`${streamUrl}/snapshot`, {
      headers: { authorization: `Bearer ${await riverrunAuth()}` },
      redirect: 'follow',
    });
    assert.equal(resp.status, 200, `${label} GET /snapshot returned ${resp.status}`);
    const bytes = new Uint8Array(await resp.arrayBuffer());
    assert.ok(bytes.byteLength >= 4, `${label} snapshot unexpectedly short: ${bytes.byteLength}`);
    assert.deepEqual(
      [...bytes.subarray(0, 4)],
      [0x28, 0xb5, 0x2f, 0xfd],
      `${label} snapshot does not start with zstd frame magic`
    );
  };

  // Phase 1: missing :meta stream (404) stays silent.
  const emptyState = await getState();
  assert.deepEqual(emptyState.sessions, []);
  assert.deepEqual(emptyState.recentErrors, []);
  assert.deepEqual([...warnings], []);

  // Phase 2: zstd-compacted :meta and :s:<sid>, plus a missing :s:<missingSid>.
  const wsId = server.readyInfo.workspaceId;
  const sid = randomUUID();
  const missingSid = randomUUID();
  const corruptSid = randomUUID();
  const metaStreamUrl = `${server.riverrunOrigin}/ds/lody/${encodeURIComponent(`${wsId}:meta`)}`;
  const sessStreamUrl = `${server.riverrunOrigin}/ds/lody/${encodeURIComponent(`${wsId}:s:${sid}`)}`;
  await ensureRiverrunStream(metaStreamUrl);
  await ensureRiverrunStream(sessStreamUrl);

  const metaFlock = new Flock('zstd-test-meta');
  const metaCrdt = new streamsFlock.StreamsCrdt({
    streamUrl: metaStreamUrl,
    adapter: streamsFlock.createFlockAdapter(metaFlock),
    snapshotCodec: streamsSnapshotCodec,
    auth: riverrunAuth,
  });
  const sessDoc = new LoroDoc();
  const sessCrdt = new streamsLoro.StreamsCrdt({
    streamUrl: sessStreamUrl,
    adapter: streamsLoro.createLoroDocAdapter(sessDoc),
    snapshotCodec: streamsSnapshotCodec,
    auth: riverrunAuth,
  });
  try {
    const machineRoomId = `machine-${server.readyInfo.machineId}`;
    metaFlock.set(['e', machineRoomId], true);
    metaFlock.set(['m', machineRoomId, 'id'], server.readyInfo.machineId);
    for (const [roomSid, title] of [
      [sid, 'Compacted Session'],
      [missingSid, 'Missing Stream Session'],
    ] as const) {
      const roomId = `session-${roomSid}`;
      metaFlock.set(['e', roomId], true);
      metaFlock.set(['m', roomId, 'id'], roomSid);
      metaFlock.set(['m', roomId, 'title'], title);
      metaFlock.set(['m', roomId, 'machineId'], server.readyInfo.machineId);
      metaFlock.set(['m', roomId, 'agentType'], server.readyInfo.agentType);
    }
    assert.equal((await metaCrdt.sync()).ok, true);
    const metaSnap = await metaCrdt.uploadSnapshotForTesting();
    assert.equal(metaSnap.ok, true, `meta snapshot upload failed: ${JSON.stringify(metaSnap)}`);
    await assertStoredSnapshotIsZstd(metaStreamUrl, ':meta');

    appendSessionUserTurn(sessDoc, sid, 'turn-user-1', 'hello compacted world', {
      userId: server.readyInfo.testAccount.userId,
      agentType: server.readyInfo.agentType,
    });
    const assistantTurn = sessDoc.getList('history').pushContainer(new LoroMap());
    assistantTurn.set('id', 'turn-assistant-1');
    assistantTurn.set('role', 'assistant');
    assistantTurn.set('userTurnId', 'turn-user-1');
    assistantTurn.set('finished', true);
    const assistantItems = assistantTurn.setContainer('items', new LoroList());
    const assistantTextItem = assistantItems.pushContainer(new LoroMap());
    assistantTextItem.set('type', 'text');
    assistantTextItem.setContainer('text', new LoroText()).insert(0, 'compacted reply ok');
    sessDoc.commit();
    assert.equal((await sessCrdt.sync()).ok, true);
    const sessSnap = await sessCrdt.uploadSnapshotForTesting();
    assert.equal(sessSnap.ok, true, `session snapshot upload failed: ${JSON.stringify(sessSnap)}`);
    await assertStoredSnapshotIsZstd(sessStreamUrl, `:s:${sid}`);

    const compactedState = await getState();
    const healthy = compactedState.sessions.find((s) => s.id === sid);
    assert.ok(healthy, `Expected healthy session ${sid} in /__state`);
    assert.equal(healthy.title, 'Compacted Session');
    assert.equal(healthy.messageCount, 2);
    assert.equal(healthy.latestUserText, 'hello compacted world');
    assert.equal(healthy.latestAssistantText, 'compacted reply ok');

    const missing = compactedState.sessions.find((s) => s.id === missingSid);
    assert.ok(missing, `Expected missing-stream session ${missingSid} in /__state`);
    assert.equal(missing.messageCount, 0);
    assert.equal(missing.latestUserText, null);
    assert.equal(missing.latestAssistantText, null);

    assert.deepEqual(compactedState.recentErrors, []);
    assert.deepEqual([...warnings], []);

    // Phase 3: corrupted snapshot decode failure logs a warning and records an error
    // while keeping null semantics for the broken session and serving healthy sessions.
    const corruptStreamUrl = `${server.riverrunOrigin}/ds/lody/${encodeURIComponent(`${wsId}:s:${corruptSid}`)}`;
    await ensureRiverrunStream(corruptStreamUrl);
    const corruptDoc = new LoroDoc();
    const corruptCrdt = new streamsLoro.StreamsCrdt({
      streamUrl: corruptStreamUrl,
      adapter: streamsLoro.createLoroDocAdapter(corruptDoc),
      snapshotCodec: streamsSnapshotCodec,
      auth: riverrunAuth,
    });
    try {
      appendSessionUserTurn(corruptDoc, corruptSid, 'turn-corrupt-1', 'seed corrupt stream');
      const corruptSync = await corruptCrdt.sync();
      assert.equal(corruptSync.ok, true);
      const putCorruptSnap = await fetch(
        `${corruptStreamUrl}/snapshot/${encodeURIComponent(corruptSync.value.cursor.nextOffset)}`,
        {
          method: 'PUT',
          headers: {
            'content-type': 'application/octet-stream',
            authorization: `Bearer ${await riverrunAuth()}`,
          },
          body: new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0xff, 0xff, 0xff, 0xff]),
        }
      );
      assert.ok(
        putCorruptSnap.ok,
        `PUT corrupt snapshot failed: ${putCorruptSnap.status} ${await putCorruptSnap.text()}`
      );
    } finally {
      await corruptCrdt.close().catch(() => {});
      corruptDoc.free();
    }

    const corruptRoomId = `session-${corruptSid}`;
    metaFlock.set(['e', corruptRoomId], true);
    metaFlock.set(['m', corruptRoomId, 'id'], corruptSid);
    metaFlock.set(['m', corruptRoomId, 'title'], 'Corrupt Snapshot Session');
    metaFlock.set(['m', corruptRoomId, 'machineId'], server.readyInfo.machineId);
    metaFlock.set(['m', corruptRoomId, 'agentType'], server.readyInfo.agentType);
    assert.equal((await metaCrdt.sync()).ok, true);

    const stateWithCorrupt = await getState();
    const healthyAfter = stateWithCorrupt.sessions.find((s) => s.id === sid);
    assert.ok(healthyAfter, `Expected healthy session ${sid} after corrupt session`);
    assert.equal(healthyAfter.messageCount, 2);
    assert.equal(healthyAfter.latestAssistantText, 'compacted reply ok');

    const corrupt = stateWithCorrupt.sessions.find((s) => s.id === corruptSid);
    assert.ok(corrupt, `Expected corrupt session ${corruptSid} in /__state`);
    assert.equal(corrupt.messageCount, 0);
    assert.equal(corrupt.latestAssistantText, null);

    assert.ok(
      warnings.some((line) => line.includes('readSessionDoc') && line.includes(corruptSid)),
      `Expected console.warn for readSessionDoc ${corruptSid}, got: ${JSON.stringify(warnings)}`
    );
    assert.ok(
      stateWithCorrupt.recentErrors.some(
        (entry) =>
          entry.route === `riverrun:readSessionDoc:${corruptSid}` && entry.message.length > 0
      ),
      `Expected recentErrors entry for ${corruptSid}, got: ${JSON.stringify(stateWithCorrupt.recentErrors)}`
    );
  } finally {
    await sessCrdt.close().catch(() => {});
    await metaCrdt.close().catch(() => {});
    sessDoc.free();
    metaFlock.free?.();
  }
});

test('desktop browser /login PKCE handoff issues single-use codes and supports sign-out', async (t) => {
  const server = await startMobileSelfhostServer({
    port: 0,
    httpOnly: true,
    publicUrl: '',
    startDaemon: false,
    seedE2ee: false,
  });
  t.after(async () => {
    await server.close();
  });
  const base = server.readyInfo.convexUrl;
  const { email, password, userId } = server.readyInfo.testAccount;
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier, 'utf8').digest('base64url');
  const state = randomBytes(32).toString('base64url');

  const badMethod = await undiciFetch(
    `${base}/login?client_id=electron&desktop_channel=stable&state=${state}&code_challenge=${challenge}&code_challenge_method=plain`
  );
  assert.equal(badMethod.status, 400);

  const badChannel = await undiciFetch(
    `${base}/login?client_id=electron&desktop_channel=canary&state=${state}&code_challenge=${challenge}&code_challenge_method=S256`
  );
  assert.equal(badChannel.status, 400);

  const formRes = await undiciFetch(
    `${base}/login?client_id=electron&desktop_channel=stable&state=${state}&code_challenge=${challenge}&code_challenge_method=S256`
  );
  assert.equal(formRes.status, 200);
  const formHtml = await formRes.text();
  assert.match(formHtml, /<input[^>]*type="email"/);
  assert.match(formHtml, /<input[^>]*type="password"/);
  assert.match(formHtml, /<button[^>]*type="submit"/);
  assert.doesNotMatch(formHtml, /<script/i);
  assert.doesNotMatch(formHtml, /http-equiv="refresh"/i);

  const submit = async (submittedPassword: string) =>
    undiciFetch(`${base}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: 'electron',
        desktop_channel: 'stable',
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        email,
        password: submittedPassword,
      }).toString(),
    });

  const wrongPwRes = await submit('definitely-wrong-password');
  assert.equal(wrongPwRes.status, 401);
  const wrongPwHtml = await wrongPwRes.text();
  assert.doesNotMatch(wrongPwHtml, /data-testid="desktop-callback"/);
  assert.doesNotMatch(wrongPwHtml, /definitely-wrong-password/);

  const okLoginRes = await submit(password);
  assert.equal(okLoginRes.status, 200);
  const okHtml = await okLoginRes.text();
  assert.doesNotMatch(okHtml, /<script/i);
  assert.doesNotMatch(okHtml, /http-equiv="refresh"/i);
  assert.equal(okHtml.includes(password), false);
  const match = /data-testid="desktop-callback"\s+href="([^"]+)"/.exec(okHtml);
  assert.ok(match, 'expected desktop-callback anchor href');
  const callbackUrl = new URL(match[1].replaceAll('&amp;', '&'));
  assert.equal(callbackUrl.protocol, 'ai.lody.stable:');
  assert.equal(callbackUrl.hostname, 'auth');
  assert.equal(callbackUrl.pathname, '/callback');
  const encodedToken = new URLSearchParams(callbackUrl.hash.slice(1)).get('token');
  assert.ok(encodedToken);
  const payload = JSON.parse(Buffer.from(encodedToken, 'base64url').toString('utf8')) as {
    identifier: string;
    state: string;
  };
  assert.equal(payload.state, state);

  // Wrong verifier consumes the one-time code and cannot be retried.
  const badVerifierRes = await undiciFetch(`${base}/api/auth/electron/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      token: payload.identifier,
      state,
      code_verifier: randomBytes(32).toString('base64url'),
    }),
  });
  assert.equal(badVerifierRes.status, 400);
  const replayAfterFailRes = await undiciFetch(`${base}/api/auth/electron/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: payload.identifier, state, code_verifier: verifier }),
  });
  assert.equal(replayAfterFailRes.status, 400);

  // Fresh login exchanges once, issues session cookie, and rejects replay.
  const secondLoginRes = await submit(password);
  assert.equal(secondLoginRes.status, 200);
  const secondHtml = await secondLoginRes.text();
  const secondMatch = /data-testid="desktop-callback"\s+href="([^"]+)"/.exec(secondHtml);
  assert.ok(secondMatch);
  const secondEncoded = new URLSearchParams(
    new URL(secondMatch[1].replaceAll('&amp;', '&')).hash.slice(1)
  ).get('token');
  const secondPayload = JSON.parse(Buffer.from(secondEncoded!, 'base64url').toString('utf8')) as {
    identifier: string;
  };
  const exchangeRes = await undiciFetch(`${base}/api/auth/electron/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: secondPayload.identifier, state, code_verifier: verifier }),
  });
  assert.equal(exchangeRes.status, 200);
  const exchanged = (await exchangeRes.json()) as {
    token: string;
    user: { id: string; password?: string };
    session: { token: string; userId: string };
  };
  assert.equal(exchanged.user.id, userId);
  assert.equal(exchanged.user.password, undefined);
  assert.equal(exchanged.session.token, exchanged.token);
  const betterAuthCookie = exchangeRes.headers.get('set-better-auth-cookie');
  assert.ok(betterAuthCookie?.includes(`better-auth.session_token=${exchanged.token}`));

  const replayRes = await undiciFetch(`${base}/api/auth/electron/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: secondPayload.identifier, state, code_verifier: verifier }),
  });
  assert.equal(replayRes.status, 400);

  const cookieHeader = `better-auth.session_token=${exchanged.token}`;
  const sessionBefore = await undiciFetch(`${base}/api/auth/get-session`, {
    headers: { 'better-auth-cookie': cookieHeader },
  });
  assert.equal(sessionBefore.status, 200);
  const beforeData = (await sessionBefore.json()) as { user: { id: string } } | null;
  assert.equal(beforeData?.user.id, userId);

  const signOutRes = await undiciFetch(`${base}/api/auth/sign-out`, {
    method: 'POST',
    headers: { 'better-auth-cookie': cookieHeader },
  });
  assert.equal(signOutRes.status, 200);

  const sessionAfter = await undiciFetch(`${base}/api/auth/get-session`, {
    headers: { 'better-auth-cookie': cookieHeader },
  });
  assert.equal(sessionAfter.status, 200);
  assert.equal(await sessionAfter.json(), null);
});

test(
  'e2eeAccountPairing:decline and publish enforce pending-only transitions, ownership, idempotency, and races',
  { timeout: 60_000 },
  async (t) => {
    const server = await startMobileSelfhostServer({
      splitOrigins: true,
      startDaemon: false,
      buildIfMissing: false,
    });
    const custodyRoot = mkdtempSync(join(tmpdir(), 'lody-selfhost-pairing-custody-'));
    const ownerNode = await openTestCustody(join(custodyRoot, 'owner'));
    const otherNode = await openTestCustody(join(custodyRoot, 'other'));
    t.after(async () => {
      await otherNode.close();
      await ownerNode.close();
      rmSync(custodyRoot, { recursive: true, force: true });
      await server.close();
    });

    assert.ok(server.caCertPath);
    const caPem = readFileSync(server.caCertPath);
    const dispatcher = new Agent({ connect: { ca: caPem, rejectUnauthorized: true } });
    t.after(() => dispatcher.close());

    const { convexUrl, siteUrl, testAccount } = server.readyInfo;
    const postJson = (url: string, body: unknown, bearer?: string) =>
      undiciFetch(url, {
        dispatcher,
        method: 'POST',
        body: JSON.stringify(body),
        headers: {
          'content-type': 'application/json',
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        },
      });
    const getJson = (url: string, bearer?: string) =>
      undiciFetch(url, {
        dispatcher,
        headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
      });
    const convexRaw = async <T = unknown,>(
      kind: 'query' | 'mutation' | 'action',
      path: string,
      args: Record<string, unknown>,
      jwt?: string
    ) => {
      const res = await postJson(
        `${convexUrl}/api/${kind}`,
        { path, args: [args], format: 'convex_encoded_json' },
        jwt
      );
      const payload = (await res.json()) as {
        status?: string;
        value?: T;
        errorMessage?: string;
        errorData?: { code?: string };
      };
      return { res, payload };
    };
    const convexOk = async <T = unknown,>(
      kind: 'query' | 'mutation' | 'action',
      path: string,
      args: Record<string, unknown>,
      jwt?: string
    ): Promise<T> => {
      const { res, payload } = await convexRaw<T>(kind, path, args, jwt);
      assert.equal(res.status, 200, `${path} failed: ${payload.errorMessage}`);
      assert.equal(payload.status, 'success', `${path} status: ${payload.errorMessage}`);
      return payload.value as T;
    };
    const expectConvexError = async (
      kind: 'query' | 'mutation' | 'action',
      path: string,
      args: Record<string, unknown>,
      jwt: string,
      code: string
    ) => {
      const { res, payload } = await convexRaw(kind, path, args, jwt);
      assert.notEqual(res.status, 200, `${path} should fail with ${code}`);
      assert.equal(payload.status, 'error');
      assert.equal(payload.errorData?.code ?? payload.errorMessage, code);
    };

    const runTag = randomBytes(4).toString('hex');
    const signInRes = await postJson(siteUrl + '/api/auth/sign-in/email', {
      email: testAccount.email,
      password: testAccount.password,
    });
    assert.equal(signInRes.status, 200);
    const { token: ownerTok } = (await signInRes.json()) as { token: string };
    const { token: ownerJwt } = (await (
      await getJson(siteUrl + '/api/auth/convex/token', ownerTok)
    ).json()) as { token: string };

    const otherSignUpRes = await postJson(siteUrl + '/api/auth/sign-up/email', {
      name: 'Other User',
      email: `other-pair-${runTag}@lody.dev`,
      password: 'Pass1234!',
    });
    assert.equal(otherSignUpRes.status, 200);
    const otherUser = (await otherSignUpRes.json()) as {
      token: string;
      user: { id: string };
    };
    const { token: otherJwt } = (await (
      await getJson(siteUrl + '/api/auth/convex/token', otherUser.token)
    ).json()) as { token: string };

    const createE2eeWs = async (
      node: typeof ownerNode,
      userId: string,
      jwt: string,
      slug: string
    ) => {
      const prepared = await Effect.runPromise(node.custody.prepareDevice());
      const membershipId = expectOkResult(Bytes.membershipId(randomBytes(16)));
      const acctId = expectOkResult(accountUserId(userId));
      const initialKey = expectOkResult(Bytes.epochKey(randomBytes(32)));
      const { genesis, record } = await Effect.runPromise(
        signGenesisRecord({
          signer: prepared.ledgerSigner,
          initialKey,
          membershipId,
          userId: acctId,
        })
      );
      const dev = await Effect.runPromise(node.custody.retainDevice(genesis, prepared));
      const cred = await Effect.runPromise(
        node.custody.prepareDeviceCredential(genesis, dev.deviceId)
      );
      const ws = await convexOk<{ workspaceId: string; genesisHash: string }>(
        'action',
        'e2eeWorkspaces:create',
        {
          developerMode: true as const,
          name: slug,
          slug,
          accountId: userId,
          requestId: `req-${slug}`,
          genesisRecordHex: Buffer.from(record).toString('hex'),
          deviceCredentialHash: cred.credentialHash,
        },
        jwt
      );
      return {
        workspaceId: ws.workspaceId,
        genesisHash: ws.genesisHash,
        credential: cred.credential,
      };
    };

    const ownerWs = await createE2eeWs(
      ownerNode,
      testAccount.userId,
      ownerJwt,
      `pair-owner-${runTag}`
    );
    const otherWs = await createE2eeWs(
      otherNode,
      otherUser.user.id,
      otherJwt,
      `pair-other-${runTag}`
    );

    const submitPairing = async (
      jwt: string,
      workspace: { workspaceId: string; genesisHash: string },
      expiresAt = Date.now() + 180_000
    ) => {
      const keys = expectOkResult(derivePairingKeys(randomBytes(16)));
      const lookupId = Buffer.from(keys.lookupId).toString('hex');
      const req = {
        account: testAccount.email,
        lookupId: keys.lookupId,
        direction: 'requester-shows' as const,
        deviceName: 'Pairing Test Device',
        expiresAt,
        rows: [
          {
            genesis: Buffer.from(workspace.genesisHash, 'hex'),
            possessionEvidence: randomBytes(16),
            credentialHash: randomBytes(32),
          },
        ],
      };
      const reqHex = Buffer.from(expectOkResult(encodePairingRequest(req))).toString('hex');
      const reqTagHex = Buffer.from(expectOkResult(pairingRequestTag(keys, req))).toString('hex');
      const summary = await convexOk<{ requestId: string; status: string }>(
        'mutation',
        'e2eeAccountPairing:submit',
        {
          lookupId,
          direction: 'requester-shows',
          deviceName: 'Pairing Test Device',
          expiresAt,
          requestHex: reqHex,
          requestTagHex: reqTagHex,
          workspaces: [{ workspaceId: workspace.workspaceId, genesisHash: workspace.genesisHash }],
        },
        jwt
      );
      return { lookupId, requestId: summary.requestId, reqHex, reqTagHex, expiresAt };
    };

    // 1. Cross-user ownership checks and unsupported withdraw stays absent.
    const owned = await submitPairing(ownerJwt, ownerWs);
    await expectConvexError(
      'mutation',
      'e2eeAccountPairing:submit',
      {
        lookupId: owned.lookupId,
        requestHex: owned.reqHex,
        requestTagHex: owned.reqTagHex,
        deviceName: 'Hijack',
        expiresAt: owned.expiresAt,
        workspaces: [],
      },
      otherJwt,
      'e2ee_unauthorized'
    );
    assert.equal(
      await convexOk('query', 'e2eeAccountPairing:read', { lookupId: owned.lookupId }, otherJwt),
      null
    );
    assert.equal(
      await convexOk('query', 'e2eeAccountPairing:claim', { lookupId: owned.lookupId }, otherJwt),
      null
    );
    await expectConvexError(
      'mutation',
      'e2eeAccountPairing:decline',
      { requestId: owned.requestId },
      otherJwt,
      'e2ee_pairing_unavailable'
    );
    await expectConvexError(
      'mutation',
      'e2eeAccountPairing:publish',
      {
        lookupId: owned.lookupId,
        approvalHex: 'aa'.repeat(16),
        approvalTagHex: 'bb'.repeat(16),
        invitations: [otherWs],
      },
      otherJwt,
      'e2ee_pairing_unavailable'
    );
    const withdrawRes = await convexRaw(
      'mutation',
      'e2eeAccountPairing:withdraw',
      { lookupId: owned.lookupId },
      ownerJwt
    );
    assert.notEqual(withdrawRes.res.status, 200);
    assert.equal(withdrawRes.payload.status, 'error');
    assert.equal(withdrawRes.payload.errorData?.code, 'e2ee_unknown_account_pairing_method');
    assert.equal(
      (
        await convexOk<{ status: string }>(
          'query',
          'e2eeAccountPairing:claim',
          { lookupId: owned.lookupId },
          ownerJwt
        )
      ).status,
      'pending'
    );

    // 2. publish rejects foreign workspace, bogus credential, mismatched genesis, and bad multi-inv batch atomically.
    await expectConvexError(
      'mutation',
      'e2eeAccountPairing:publish',
      {
        lookupId: owned.lookupId,
        approvalHex: '11'.repeat(16),
        approvalTagHex: '22'.repeat(16),
        invitations: [otherWs],
      },
      ownerJwt,
      'e2ee_unauthorized'
    );
    await expectConvexError(
      'mutation',
      'e2eeAccountPairing:publish',
      {
        lookupId: owned.lookupId,
        approvalHex: '11'.repeat(16),
        approvalTagHex: '22'.repeat(16),
        invitations: [{ ...ownerWs, credential: '00'.repeat(32) }],
      },
      ownerJwt,
      'e2ee_unauthorized'
    );
    await expectConvexError(
      'mutation',
      'e2eeAccountPairing:publish',
      {
        lookupId: owned.lookupId,
        approvalHex: '11'.repeat(16),
        approvalTagHex: '22'.repeat(16),
        invitations: [{ ...ownerWs, genesisHash: 'ff'.repeat(32) }],
      },
      ownerJwt,
      'e2ee_invalid_input'
    );
    await expectConvexError(
      'mutation',
      'e2eeAccountPairing:publish',
      {
        lookupId: owned.lookupId,
        approvalHex: '11'.repeat(16),
        approvalTagHex: '22'.repeat(16),
        invitations: [ownerWs, otherWs],
      },
      ownerJwt,
      'e2ee_unauthorized'
    );

    // 3. Concurrent same-semantic publish is idempotent (single approval, single security event),
    //    conflicting publish and subsequent decline cannot overwrite approved.
    const approvalA = {
      lookupId: owned.lookupId,
      approvalHex: 'aa'.repeat(32),
      approvalTagHex: 'bb'.repeat(32),
      invitations: [ownerWs],
    };
    const sameBatch = await Promise.all([
      convexOk<{ status: string }>('mutation', 'e2eeAccountPairing:publish', approvalA, ownerJwt),
      convexOk<{ status: string }>('mutation', 'e2eeAccountPairing:publish', approvalA, ownerJwt),
    ]);
    assert.deepEqual(sameBatch, [
      { status: 'published', deliveredWorkspaces: [] },
      { status: 'published', deliveredWorkspaces: [] },
    ]);
    await expectConvexError(
      'mutation',
      'e2eeAccountPairing:publish',
      {
        lookupId: owned.lookupId,
        approvalHex: 'cc'.repeat(32),
        approvalTagHex: 'dd'.repeat(32),
        invitations: [ownerWs],
      },
      ownerJwt,
      'e2ee_pairing_unavailable'
    );
    await expectConvexError(
      'mutation',
      'e2eeAccountPairing:decline',
      { requestId: owned.requestId },
      ownerJwt,
      'e2ee_pairing_unavailable'
    );
    const claimedApproved = await convexOk<{
      status: string;
      approvals: Array<{ approvalHex: string }>;
    }>('query', 'e2eeAccountPairing:claim', { lookupId: owned.lookupId }, ownerJwt);
    assert.equal(claimedApproved.status, 'approved');
    assert.equal(claimedApproved.approvals.length, 1);
    assert.equal(claimedApproved.approvals[0]?.approvalHex, 'aa'.repeat(32));
    const secEvents = await convexOk<{ events: Array<{ kind: string }> }>(
      'query',
      'accountSecurityEvents:list',
      { limit: 20 },
      ownerJwt
    );
    assert.equal(
      secEvents.events.filter((ev) => ev.kind === 'account_pairing_published').length,
      1
    );

    // 4. Concurrent conflicting publishes allow exactly one winner.
    const raced = await submitPairing(ownerJwt, ownerWs);
    const raceResults = await Promise.allSettled([
      convexOk(
        'mutation',
        'e2eeAccountPairing:publish',
        {
          lookupId: raced.lookupId,
          approvalHex: '11'.repeat(32),
          approvalTagHex: '22'.repeat(32),
          invitations: [ownerWs],
        },
        ownerJwt
      ),
      convexOk(
        'mutation',
        'e2eeAccountPairing:publish',
        {
          lookupId: raced.lookupId,
          approvalHex: '33'.repeat(32),
          approvalTagHex: '44'.repeat(32),
          invitations: [ownerWs],
        },
        ownerJwt
      ),
    ]);
    assert.equal(raceResults.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(raceResults.filter((r) => r.status === 'rejected').length, 1);
    const claimedRace = await convexOk<{ status: string; approvals: unknown[] }>(
      'query',
      'e2eeAccountPairing:claim',
      { lookupId: raced.lookupId },
      ownerJwt
    );
    assert.equal(claimedRace.status, 'approved');
    assert.equal(claimedRace.approvals.length, 1);

    // 5. Declined is idempotent and blocks subsequent publish.
    const declined = await submitPairing(ownerJwt, ownerWs);
    assert.deepEqual(
      await convexOk(
        'mutation',
        'e2eeAccountPairing:decline',
        { requestId: declined.requestId },
        ownerJwt
      ),
      { status: 'declined' }
    );
    assert.deepEqual(
      await convexOk(
        'mutation',
        'e2eeAccountPairing:decline',
        { requestId: declined.requestId },
        ownerJwt
      ),
      { status: 'declined' }
    );
    await expectConvexError(
      'mutation',
      'e2eeAccountPairing:publish',
      {
        lookupId: declined.lookupId,
        approvalHex: '55'.repeat(32),
        approvalTagHex: '66'.repeat(32),
        invitations: [ownerWs],
      },
      ownerJwt,
      'e2ee_pairing_unavailable'
    );
    assert.equal(
      (
        await convexOk<{ status: string }>(
          'query',
          'e2eeAccountPairing:claim',
          { lookupId: declined.lookupId },
          ownerJwt
        )
      ).status,
      'declined'
    );

    // 6. Expired cannot be overwritten by decline or publish.
    const expired = await submitPairing(ownerJwt, ownerWs, Date.now() - 1_000);
    await expectConvexError(
      'mutation',
      'e2eeAccountPairing:decline',
      { requestId: expired.requestId },
      ownerJwt,
      'e2ee_pairing_unavailable'
    );
    await expectConvexError(
      'mutation',
      'e2eeAccountPairing:publish',
      {
        lookupId: expired.lookupId,
        approvalHex: '77'.repeat(32),
        approvalTagHex: '88'.repeat(32),
        invitations: [ownerWs],
      },
      ownerJwt,
      'e2ee_pairing_unavailable'
    );
    assert.equal(
      (
        await convexOk<{ status: string }>(
          'query',
          'e2eeAccountPairing:claim',
          { lookupId: expired.lookupId },
          ownerJwt
        )
      ).status,
      'expired'
    );

    // 7. Distinct lookupIds can still publish concurrently in a batch.
    const batchOne = await submitPairing(ownerJwt, ownerWs);
    const batchTwo = await submitPairing(ownerJwt, ownerWs);
    const batchOut = await Promise.all([
      convexOk(
        'mutation',
        'e2eeAccountPairing:publish',
        {
          lookupId: batchOne.lookupId,
          approvalHex: '91'.repeat(32),
          approvalTagHex: '92'.repeat(32),
          invitations: [ownerWs],
        },
        ownerJwt
      ),
      convexOk(
        'mutation',
        'e2eeAccountPairing:publish',
        {
          lookupId: batchTwo.lookupId,
          approvalHex: '93'.repeat(32),
          approvalTagHex: '94'.repeat(32),
          invitations: [ownerWs],
        },
        ownerJwt
      ),
    ]);
    assert.deepEqual(batchOut, [
      { status: 'published', deliveredWorkspaces: [] },
      { status: 'published', deliveredWorkspaces: [] },
    ]);
  }
);

test(
  'plaintext mock Loro Streams enforces 403 space_read_only on writes after mid-session member downgrade to guest',
  { timeout: 60_000 },
  async (t) => {
    const server = await startMobileSelfhostServer({
      port: 0,
      httpOnly: true,
      publicUrl: '',
      startDaemon: false,
      seedE2ee: false,
    });
    t.after(() => server.close());

    const { convexUrl: base, workspaceId, testAccount } = server.readyInfo;

    const postJson = async (
      path: string,
      body: Record<string, unknown>,
      cookie?: string
    ): Promise<{ status: number; json: Record<string, unknown> }> => {
      const res = await undiciFetch(`${base}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: base,
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      return {
        status: res.status,
        json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
      };
    };

    // Sign in owner and invite a second workspace member so we verify per-user enforcement.
    const ownerSignIn = await postJson('/api/auth/sign-in/email', {
      email: testAccount.email,
      password: testAccount.password,
    });
    assert.equal(ownerSignIn.status, 200);
    const ownerCookie = `better-auth.session_token=${String(ownerSignIn.json.token)}`;

    const peerEmail = 'peer-readonly-test@lody.local';
    const peerPassword = 'peer-password-12345';
    const peerSignUp = await postJson('/api/auth/sign-up/email', {
      email: peerEmail,
      password: peerPassword,
      name: 'Peer Member',
    });
    assert.equal(peerSignUp.status, 200);
    const peerUserId = String((peerSignUp.json.user as { id?: string }).id);
    const peerCookie = `better-auth.session_token=${String(peerSignUp.json.token)}`;

    const invite = await postJson(
      '/api/auth/organization/invite-member',
      { email: peerEmail, role: 'member', organizationId: workspaceId },
      ownerCookie
    );
    assert.equal(invite.status, 200);
    const accept = await postJson(
      '/api/auth/organization/accept-invitation',
      { invitationId: String(invite.json.id) },
      peerCookie
    );
    assert.equal(accept.status, 200);

    // Mint streams tokens for both members BEFORE the downgrade (simulating mid-session downgrade
    // with an already-cached streams token).
    const mintStreamsToken = async (cookie: string): Promise<string> => {
      const res = await undiciFetch(`${base}/api/loro-streams/token`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: base,
          cookie,
        },
        body: JSON.stringify({ workspaceId }),
      });
      assert.equal(res.status, 200);
      const payload = (await res.json()) as { token: string };
      assert.ok(payload.token);
      return payload.token;
    };

    const ownerToken = await mintStreamsToken(ownerCookie);
    const peerToken = await mintStreamsToken(peerCookie);

    const sessionStreamUrl = `${base}/ds/lody/${encodeURIComponent(`${workspaceId}:s:legacy-loro-ro`)}`;
    const rpcStreamUrl = `${base}/ds/lody/${encodeURIComponent(`${workspaceId}:rpc:req:remote-machine-1`)}`;

    // 1. Before downgrade, both owner and peer can create/append plaintext Loro streams.
    const putBefore = await undiciFetch(sessionStreamUrl, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${peerToken}`,
        'content-type': 'application/octet-stream',
      },
    });
    assert.ok(putBefore.status === 200 || putBefore.status === 201 || putBefore.status === 409);
    const rpcPutBefore = await undiciFetch(rpcStreamUrl, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${peerToken}`,
        'content-type': 'application/json',
      },
    });
    assert.ok(
      rpcPutBefore.status === 200 || rpcPutBefore.status === 201 || rpcPutBefore.status === 409
    );

    // 2. Downgrade peer mid-session to guest -> remote Loro doc and RPC writes return 403 space_read_only.
    server.clearStreamsReadOnlyRejections();
    server.setMemberRole(workspaceId, peerUserId, 'guest');

    const deniedDocPost = await undiciFetch(sessionStreamUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${peerToken}`,
        'content-type': 'application/octet-stream',
      },
      body: Buffer.from('blocked-loro-update'),
    });
    assert.equal(deniedDocPost.status, 403);
    assert.equal(deniedDocPost.headers.get('stream-error-code'), 'space_read_only');

    const deniedRpcPost = await undiciFetch(rpcStreamUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${peerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ type: 'session/queue-operation', workspaceId }),
    });
    assert.equal(deniedRpcPost.status, 403);
    assert.equal(deniedRpcPost.headers.get('stream-error-code'), 'space_read_only');

    assert.equal(server.getStreamsReadOnlyRejections().length, 2);
    assert.ok(
      server
        .getStreamsReadOnlyRejections()
        .every(
          (r) => r.workspaceId === workspaceId && r.userId === peerUserId && r.role === 'guest'
        )
    );

    // 3. Read-only peer can still read (HEAD/GET), and owner retains full write access.
    const peerRead = await undiciFetch(sessionStreamUrl, {
      method: 'HEAD',
      headers: { authorization: `Bearer ${peerToken}` },
    });
    assert.equal(peerRead.status, 200);

    const ownerWrite = await undiciFetch(sessionStreamUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'content-type': 'application/octet-stream',
      },
      body: Buffer.from('allowed-owner-update'),
    });
    assert.ok(ownerWrite.status === 200 || ownerWrite.status === 204);

    // 4. Restoring peer to member re-enables writes immediately.
    server.setMemberRole(workspaceId, peerUserId, 'member');
    const restoredWrite = await undiciFetch(rpcStreamUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${peerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ type: 'session/queue-operation', workspaceId }),
    });
    assert.ok(restoredWrite.status === 200 || restoredWrite.status === 204);
  }
);
