import { createLocalCloudPort, type CloudNotificationsPort } from '@lody/platform';
import type { CloudPort, CloudGithubTokenManager } from '@lody/platform';
import { StreamsClient } from '@loro-dev/streams-client';
import { createLoroStreamsTokenProviderLegacy } from '@lody/shared';
import * as httpTransport from '../src/utils/http-transport';
import {
  CloudE2eeDeviceRevoked,
  isCloudE2eeMemberRemoved,
  isCloudE2eeDeviceRevoked,
} from '../src/lib/cloud-e2ee-errors';
import { Effect, Exit, Scope } from 'effect';
import type { Logger } from '../src/utils/logger';
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  encryptedAttachmentPath,
  getSessionFileDownloadApiPath,
  readEncryptedAttachment,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import { SessionAttachmentTransfer } from '../src/lib/session-attachment-transfer';
import { downloadSessionImageForPrompt } from '../src/lib/session-image-download';
import { encryptedRuntimeCloudPort } from '../src/lib/e2ee/runtime-cloud-port';
import {
  createCommandAttachmentTransfer,
  mintCliSessionHistoryReadProof,
  canReadSessionForCliRequester,
  createCloudE2eePort,
  createCloudSessionSharingPort,
  createCloudStreamsTokenPort,
} from '../src/lib/cloud-cli-port';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('blocks StreamsClient HTTP on credential denial and resumes authenticated reads after rotation', async () => {
  let credential: string | null = null;
  const issuerCredentials: Array<string | null> = [];
  const gatewayCredentials: Array<string | null> = [];
  const provider = createLoroStreamsTokenProviderLegacy({
    endpoint: 'https://fixture.convex.cloud/api/loro-streams/token',
    workspaceId: 'workspace',
    authToken: () => credential,
    storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    fetchImpl: async (_url, init) => {
      const auth = new Headers(init?.headers).get('Authorization');
      issuerCredentials.push(auth);
      return auth === 'Bearer denied'
        ? new Response(null, { status: 401 })
        : Response.json({ token: 'valid-jwt', expiresIn: 900 });
    },
  });
  const client = new StreamsClient({
    url: 'https://streams.example.com/ds/bucket/stream',
    auth: provider.createAuthCallback(),
    retry: { maxAttempts: 0 },
    fetch: async (_url, init) => {
      gatewayCredentials.push(new Headers(init?.headers).get('Authorization'));
      return new Response(null, {
        headers: { 'Content-Type': 'application/octet-stream', 'Stream-Next-Offset': '0' },
      });
    },
  });
  try {
    expect((await client.head()).ok).toBe(false);
    expect(issuerCredentials).toEqual([]);
    credential = 'denied';
    expect((await client.head()).ok).toBe(false);
    expect((await client.head()).ok).toBe(false);
    expect(issuerCredentials).toEqual(['Bearer denied']);
    expect(gatewayCredentials).toEqual([]);
    credential = 'valid';
    expect((await client.head()).ok).toBe(true);
    expect(gatewayCredentials).toEqual(['Bearer valid-jwt']);
  } finally {
    await provider.close();
  }
});

it('preserves the client retry key and separate server ID through the real HTTP result parser', async () => {
  const requests = new Map<string, string>();
  vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    expect(body.path).toBe('sessionSharing:requestFromCli');
    const { requestId } = body.args[0] as { requestId: string };
    if (!requests.has(requestId)) requests.set(requestId, `server-${requests.size + 1}`);
    return Response.json({
      status: 'success',
      value: { requestId, shareRequestId: requests.get(requestId), status: 'pending' },
    });
  });
  const port = createCloudSessionSharingPort({
    authBaseUrl: 'https://share-fixture.convex.cloud',
    token: 'synthetic-cli-token',
  });
  const input = {
    workspaceId: 'workspace',
    requestId: 'client-retry-key',
    requesterUserId: 'alice',
    sourceSessionId: 'root',
    sourceTurnId: 'turn',
    sessionIds: ['root'],
    purpose: 'Share for review',
    deliveryXWingPublicKey: 'd'.repeat(2432),
  };
  const first = await port.request(input);
  expect(first).toEqual({
    requestId: 'client-retry-key',
    shareRequestId: 'server-1',
    status: 'pending',
  });
  expect(await port.request({ ...input, requestId: first.requestId })).toEqual(first);
  expect(requests.size).toBe(1);
});

it('keeps local workspace attachments local inside a cloud process', () => {
  vi.stubEnv('LODY_PLATFORM', 'cloud');
  try {
    expect(createCommandAttachmentTransfer('', true)).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
  }
});

it('official native Streams token port supplies the shared kernel and cancels owned HTTP on Scope close', async () => {
  vi.stubEnv('LODY_HTTP_TRANSPORT', 'default');
  let start!: () => void;
  let end!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const ended = new Promise<void>((resolve) => {
    end = resolve;
  });
  let signal: AbortSignal | null | undefined;
  let authorization: string | null = null;
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    trace: () => {},
    success: () => {},
    setLevel: () => {},
    child: () => logger,
    close: async () => {},
  };
  vi.stubGlobal('fetch', (_url: unknown, init: RequestInit) => {
    signal = init.signal;
    authorization = new Headers(init.headers).get('Authorization');
    start();
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener(
        'abort',
        () => {
          end();
          reject(new DOMException('fixture aborted', 'AbortError'));
        },
        { once: true }
      );
    });
  });
  const port = createCloudStreamsTokenPort({
    token: 'synthetic-cli-token',
    authBaseUrl: 'https://fixture.convex.cloud',
    logger,
  });
  try {
    const running = Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const provider = yield* port.createTokenProvider({ workspaceId: 'workspace' });
          yield* Effect.forkChild(provider.getToken());
          yield* Effect.promise(() => started);
          yield* provider.close;
        })
      )
    );
    await started;
    await ended;
    await running;
    expect(authorization).toBe('Bearer synthetic-cli-token');
    expect(signal?.aborted).toBe(true);
    await port.closeLegacy();
    expect(() => port.createTokenProviderLegacy({ workspaceId: 'workspace' })).toThrow('closed');
  } finally {
    vi.unstubAllEnvs();
  }
});

it('workspace Streams borrowers share one kernel; a closed borrower ends only its own reads', async () => {
  vi.stubEnv('LODY_HTTP_TRANSPORT', 'default');
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    trace: () => {},
    success: () => {},
    setLevel: () => {},
    child: () => logger,
    close: async () => {},
  };
  type Pending = { respond: (token: string) => void; aborted: Promise<void>; workspaceId: string };
  const requests: Pending[] = [];
  const waiters: Array<{ count: number; resolve: () => void }> = [];
  const requestCount = (count: number) =>
    new Promise<void>((resolve) => {
      if (requests.length >= count) resolve();
      else waiters.push({ count, resolve });
    });
  vi.stubGlobal('fetch', (_url: unknown, init: RequestInit) => {
    let aborted!: () => void;
    const pending: Pending = {
      respond: () => {},
      aborted: new Promise<void>((resolve) => (aborted = resolve)),
      workspaceId: (JSON.parse(init.body as string) as { workspaceId: string }).workspaceId,
    };
    const response = new Promise<Response>((resolve, reject) => {
      pending.respond = (token) => resolve(Response.json({ token, expiresIn: 3600 }));
      init.signal?.addEventListener(
        'abort',
        () => {
          aborted();
          reject(new DOMException('fixture aborted', 'AbortError'));
        },
        { once: true }
      );
    });
    requests.push(pending);
    for (const waiter of waiters) if (requests.length >= waiter.count) waiter.resolve();
    return response;
  });
  const port = createCloudStreamsTokenPort({
    token: 'synthetic-cli-token',
    authBaseUrl: 'https://fixture.convex.cloud',
    logger,
  });
  try {
    // Durable/presence borrow natively; Machine RPC borrows through the Legacy facade.
    const durableScope = Effect.runSync(Scope.make());
    const durable = await Effect.runPromise(
      Scope.provide(port.createTokenProvider({ workspaceId: 'workspace' }), durableScope)
    );
    const rpc = port.createTokenProviderLegacy({ workspaceId: 'workspace' });
    const other = port.createTokenProviderLegacy({ workspaceId: 'other' });

    const durableRead = Effect.runPromise(durable.getToken());
    const rpcRead = rpc.getToken();
    const otherRead = other.getToken();
    await requestCount(2);
    expect(requests.map((request) => request.workspaceId).sort()).toEqual(['other', 'workspace']);

    // The durable transport detaches mid-refresh: its own read ends, the shared request survives.
    const durableClosed = Effect.runPromise(Scope.close(durableScope, Exit.void));
    await expect(durableRead).rejects.toBeDefined();
    await durableClosed;
    const shared = requests.find((request) => request.workspaceId === 'workspace')!;
    shared.respond('jwt-workspace');
    await expect(rpcRead).resolves.toBe('jwt-workspace');
    requests.find((request) => request.workspaceId === 'other')!.respond('jwt-other');
    await expect(otherRead).resolves.toBe('jwt-other');

    // A later borrower of the same workspace reuses the cached token.
    const reattached = port.createTokenProviderLegacy({ workspaceId: 'workspace' });
    await expect(reattached.getToken()).resolves.toBe('jwt-workspace');
    expect(requests).toHaveLength(2);

    // The last borrower's close ends the kernel; a pending refresh is aborted with it.
    rpc.invalidate('manual');
    const refresh = reattached.getToken();
    await requestCount(3);
    await rpc.close();
    await reattached.close();
    await requests[2]!.aborted;
    await expect(refresh).rejects.toBeDefined();
    await other.close();
    await port.closeLegacy();
  } finally {
    vi.unstubAllEnvs();
  }
});

it('a borrower joining a terminally rejected workspace kernel gets one fresh admission', async () => {
  vi.stubEnv('LODY_HTTP_TRANSPORT', 'default');
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    trace: () => {},
    success: () => {},
    setLevel: () => {},
    child: () => logger,
    close: async () => {},
  };
  let accessAllowed = false;
  let requests = 0;
  vi.stubGlobal('fetch', async () => {
    requests++;
    return accessAllowed
      ? Response.json({ token: 'jwt-restored', expiresIn: 3600 })
      : new Response(null, { status: 403 });
  });
  const port = createCloudStreamsTokenPort({
    token: 'synthetic-cli-token',
    authBaseUrl: 'https://fixture.convex.cloud',
    logger,
  });
  try {
    // Machine RPC keeps its lease while workspace access is revoked.
    const rpc = port.createTokenProviderLegacy({ workspaceId: 'workspace' });
    await expect(rpc.getToken()).rejects.toBeDefined();
    // The terminal answer still fences the existing borrower without new requests.
    await expect(rpc.getToken()).rejects.toBeDefined();
    expect(requests).toBe(1);

    // Access is restored and durable sync reattaches through a new borrower.
    accessAllowed = true;
    const scope = Effect.runSync(Scope.make());
    const durable = await Effect.runPromise(
      Scope.provide(port.createTokenProvider({ workspaceId: 'workspace' }), scope)
    );
    await expect(Effect.runPromise(durable.getToken())).resolves.toBe('jwt-restored');
    await expect(rpc.getToken()).resolves.toBe('jwt-restored');
    expect(requests).toBe(2);

    await Effect.runPromise(Scope.close(scope, Exit.void));
    await rpc.close();
    await port.closeLegacy();
  } finally {
    vi.unstubAllEnvs();
  }
});

describe('shared Streams kernel after a failed response-body release', () => {
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    trace: () => {},
    success: () => {},
    setLevel: () => {},
    child: () => logger,
    close: async () => {},
  };
  // The first token response is a 503 whose body cancellation rejects: the kernel
  // records a release failure. Later responses succeed.
  const failingReleaseThenRecovered = () => {
    vi.stubEnv('LODY_HTTP_TRANSPORT', 'default');
    let requests = 0;
    vi.stubGlobal('fetch', async () => {
      requests++;
      if (requests === 1)
        return new Response(
          new ReadableStream({
            cancel: () => Promise.reject(new Error('synthetic body release failure')),
          }),
          { status: 503 }
        );
      return Response.json({ token: 'jwt-recovered', expiresIn: 3600 });
    });
    const port = createCloudStreamsTokenPort({
      token: 'synthetic-cli-token',
      authBaseUrl: 'https://fixture.convex.cloud',
      logger,
    });
    return { port, requests: () => requests };
  };

  afterEach(() => vi.unstubAllEnvs());

  it('lets the next durable reattach recover the kernel while Machine RPC keeps its lease', async () => {
    const { port, requests } = failingReleaseThenRecovered();
    const rpc = port.createTokenProviderLegacy({ workspaceId: 'workspace' });
    await expect(rpc.getToken()).rejects.toBeDefined();

    // Durable sync reattaches; its first read drives the shared cleanup.
    const scope = Effect.runSync(Scope.make());
    const durable = await Effect.runPromise(
      Scope.provide(port.createTokenProvider({ workspaceId: 'workspace' }), scope)
    );
    await expect(Effect.runPromise(durable.getToken())).resolves.toBe('jwt-recovered');
    expect(requests()).toBe(2);
    // The long-lived Machine RPC borrower recovers with it.
    await expect(rpc.getToken()).resolves.toBe('jwt-recovered');
    expect((await Effect.runPromise(durable.health)).state).toBe('open');

    await Effect.runPromise(Scope.close(scope, Exit.void));
    await rpc.close();
    await port.closeLegacy();
  });

  it('finishes a failed last close through retryCleanup without releasing a lease twice', async () => {
    const { port, requests } = failingReleaseThenRecovered();
    const durable = port.createTokenProviderLegacy({ workspaceId: 'workspace' });
    await expect(durable.getToken()).rejects.toBeDefined();
    await expect(durable.close()).rejects.toBeDefined();
    // Retrying cleanup finishes the kernel close; the same close then succeeds.
    await durable.retryCleanup();
    await expect(durable.close()).resolves.toBeUndefined();

    // The retired kernel is gone: a new borrower gets a fresh kernel and token.
    const next = port.createTokenProviderLegacy({ workspaceId: 'workspace' });
    await expect(next.getToken()).resolves.toBe('jwt-recovered');
    expect(requests()).toBe(2);
    await next.close();
    await port.closeLegacy();
  });

  it('does not interrupt another borrower when cleanup is retried on a healthy kernel', async () => {
    vi.stubEnv('LODY_HTTP_TRANSPORT', 'default');
    let respond!: () => void;
    const requested = new Promise<void>((started) => {
      vi.stubGlobal(
        'fetch',
        () =>
          new Promise<Response>((resolve) => {
            respond = () => resolve(Response.json({ token: 'jwt-shared', expiresIn: 3600 }));
            started();
          })
      );
    });
    const port = createCloudStreamsTokenPort({
      token: 'synthetic-cli-token',
      authBaseUrl: 'https://fixture.convex.cloud',
      logger,
    });
    const rpc = port.createTokenProviderLegacy({ workspaceId: 'workspace' });
    const durable = port.createTokenProviderLegacy({ workspaceId: 'workspace' });
    const rpcRead = rpc.getToken();
    await requested;
    // A durable reattach retries cleanup of its previous provider before closing it.
    await durable.retryCleanup();
    await durable.close();
    respond();
    await expect(rpcRead).resolves.toBe('jwt-shared');
    await rpc.close();
    await port.closeLegacy();
  });
});

it('applies the shared session and turn quotas on a paired machine from its device credential', async () => {
  const { createCloudE2eeMachinePort } = await import('../src/lib/cloud-cli-port');
  const { CloudE2eeDeviceRevoked } = await import('../src/lib/cloud-e2ee-errors');
  const { evaluateSessionCreateQuota, evaluateSessionTurnQuota, isBillingQuotaExempt } =
    await import('@lody/shared');
  type Client = NonNullable<Parameters<typeof createCloudE2eeMachinePort>[0]['client']>;
  vi.stubEnv('LODY_PLATFORM', 'cloud');
  const workspaceId = 'synthetic-workspace',
    credential = 'a2'.repeat(32);
  let answer: unknown = { valid: true, effectivePlanTier: 'free', checkoutPending: false };
  const asked: unknown[] = [];
  const client: Client = {
    // A connected client answers the one-shot subscription immediately.
    onUpdate: ((_ref: unknown, args: unknown, listener: (value: unknown) => void) => {
      asked.push(args);
      listener(answer);
      return () => {};
    }) as unknown as Client['onUpdate'],
    query: (() => new Promise(() => {})) as Client['query'],
    close: async () => {},
  };
  const port = createCloudE2eeMachinePort({
    accountId: 'synthetic-machine-owner',
    workspaceId,
    genesisHash: 'ab'.repeat(32),
    machineId: 'machine',
    credential,
    authBaseUrl: 'https://synthetic.convex.cloud',
    serverBaseUrl: 'https://relay.synthetic.test',
    logger: { debug() {}, info() {}, warn() {}, error() {}, trace() {} } as unknown as Logger,
    client,
  });
  try {
    const billing = port.billing;
    if (!billing) throw new Error('expected a paired machine billing port');
    const free = await billing.getWorkspaceEntitlement(workspaceId);
    // The device credential, never an account API key, authenticates the read.
    expect(asked).toEqual([{ workspaceId, credential, machineId: 'machine' }]);
    expect(evaluateSessionCreateQuota({ ...free, sessionCount: 199 }).allowed).toBe(true);
    expect(evaluateSessionCreateQuota({ ...free, sessionCount: 200 })).toMatchObject({
      allowed: false,
      reason: 'limit_reached',
    });
    expect(evaluateSessionTurnQuota(free).allowed).toBe(true);
    expect(evaluateSessionTurnQuota({ ...free, checkoutPending: true })).toMatchObject({
      allowed: false,
      reason: 'checkout_pending',
    });
    answer = { valid: true, effectivePlanTier: 'plus', checkoutPending: false };
    expect(isBillingQuotaExempt(await billing.getWorkspaceEntitlement(workspaceId))).toBe(true);
    // A revoked device credential gets no plan.
    answer = { valid: false, reason: 'e2ee_device_revoked' };
    await expect(billing.getWorkspaceEntitlement(workspaceId)).rejects.toBeInstanceOf(
      CloudE2eeDeviceRevoked
    );
    answer = { valid: false, reason: 'e2ee_machine_pairing_unauthorized' };
    await expect(billing.getWorkspaceEntitlement(workspaceId)).rejects.toThrow(
      'e2ee_machine_service_revoked_pair_again'
    );
    // Only the paired workspace is ever asked about.
    asked.length = 0;
    await expect(billing.getWorkspaceEntitlement('other-workspace')).rejects.toThrow(
      'e2ee_binding_conflict'
    );
    expect(asked).toEqual([]);
  } finally {
    await port.dispose?.();
    vi.unstubAllEnvs();
  }
});

it('bounds a paired machine entitlement read while disconnected so the quota can fail open', async () => {
  const { createCloudE2eeMachinePort } = await import('../src/lib/cloud-cli-port');
  type Client = NonNullable<Parameters<typeof createCloudE2eeMachinePort>[0]['client']>;
  vi.stubEnv('LODY_PLATFORM', 'cloud');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const subscriptions = { opened: 0, released: 0 };
  // A disconnected WebSocket: neither a one-shot query nor a subscription ever answers.
  const client: Client = {
    onUpdate: (() => {
      subscriptions.opened += 1;
      return () => {
        subscriptions.released += 1;
      };
    }) as unknown as Client['onUpdate'],
    query: (() => new Promise(() => {})) as Client['query'],
    close: async () => {},
  };
  const port = createCloudE2eeMachinePort({
    accountId: 'synthetic-machine-owner',
    workspaceId: 'synthetic-workspace',
    genesisHash: 'ab'.repeat(32),
    machineId: 'machine',
    credential: 'a3'.repeat(32),
    authBaseUrl: 'https://synthetic.convex.cloud',
    serverBaseUrl: 'https://relay.synthetic.test',
    logger: { debug() {}, info() {}, warn() {}, error() {}, trace() {} } as unknown as Logger,
    client,
  });
  try {
    const billing = port.billing;
    if (!billing) throw new Error('expected a paired machine billing port');
    const read = billing.getWorkspaceEntitlement('synthetic-workspace');
    const settled = expect(read).rejects.toThrow('e2ee_billing_entitlement_timeout');
    await vi.advanceTimersByTimeAsync(10_000);
    await settled;
    // Only this read's subscription is released; the shared client stays open.
    expect(subscriptions).toEqual({ opened: 1, released: 1 });
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});

it('runs the paired machine port with only one encrypted workspace and a revocable service credential', async () => {
  const { createCloudE2eeMachinePort } = await import('../src/lib/cloud-cli-port');
  type Client = NonNullable<Parameters<typeof createCloudE2eeMachinePort>[0]['client']>;
  vi.stubEnv('LODY_PLATFORM', 'cloud');
  vi.stubEnv('LODY_HTTP_TRANSPORT', 'default');
  let deliver: ((value: unknown) => void) | undefined;
  const account = 'synthetic-machine-owner',
    workspaceId = 'synthetic-workspace',
    credential = 'a1'.repeat(32);
  const client: Client = {
    onUpdate: ((_ref: unknown, _args: unknown, listener: (value: unknown) => void) => {
      deliver = listener;
      return () => {
        deliver = undefined;
      };
    }) as Client['onUpdate'],
    query: (async () => ({
      status: 'authorized',
      userId: account,
      workspaces: [
        {
          id: workspaceId,
          name: 'Synthetic',
          slug: null,
          role: 'member',
          contentMode: 'e2ee',
          genesisHash: 'ab'.repeat(32),
        },
      ],
    })) as Client['query'],
    close: async () => {
      deliver = undefined;
    },
  };
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    trace: () => {},
    success: () => {},
    setLevel: () => {},
    setDebug: () => {},
    child: () => logger,
    close: async () => {},
  };
  const packets: Record<string, unknown>[] = [];
  const relayBase = 'https://paired-relay.test';
  const attachmentToken = 'ce'.repeat(32);
  const objects = new Map<string, Uint8Array>();
  let revoked = false;
  vi.stubGlobal('fetch', async (url: unknown, init: RequestInit) => {
    if (String(url).startsWith(relayBase)) {
      const headers = new Headers(init.headers);
      expect(headers.get('Authorization')).toBe(`Bearer ${attachmentToken}`);
      expect(String(url)).toMatch(/\/session-encrypted-(files|images)\//);
      if (revoked) return new Response(null, { status: 403 });
      if (init.method !== 'POST') {
        const id = String(url).split('/').at(-1)!;
        return new Response(objects.get(id) as Uint8Array<ArrayBuffer>);
      }
      expect(headers.get('x-file-name')).toBe('attachment.bin');
      expect(headers.get('x-file-mime-type')).toBe('application/octet-stream');
      const bytes = new Uint8Array(init.body as ArrayBuffer);
      const fileId = `opaque-${objects.size}`;
      objects.set(fileId, bytes);
      return Response.json({
        file: {
          type: 'file',
          fileId,
          fileName: 'attachment.bin',
          mimeType: 'application/octet-stream',
          sizeBytes: bytes.length,
          sha256: headers.get('x-file-sha256'),
          textPreview: false,
          transport: 'r2',
          uploadedAt: 1,
        },
      });
    }
    const body = JSON.parse(String(init.body));
    packets.push(body);
    if (body.path === 'e2eeContent:contentStreamsToken') {
      expect(body.args).toEqual([{ workspaceId, credential }]);
      return Response.json({
        status: 'success',
        value: {
          token: 'protected-streams-token',
          attachmentToken,
          bucketId: 'encrypted-bucket',
          gatewayBaseUrl: 'https://streams.test',
          expiresIn: 900,
          expiresAt: 900_000,
        },
      });
    }
    return Response.json({
      status: 'success',
      value: {
        workspaceId,
        genesisHash: 'ab'.repeat(32),
        checkpoint: { headHash: 'cd'.repeat(32), length: 1 },
        startIndex: 0,
        recordsHex: ['00'],
        position: 'position',
        nextCursor: null,
      },
    });
  });
  const port = createCloudE2eeMachinePort({
    accountId: account,
    workspaceId,
    genesisHash: 'ab'.repeat(32),
    machineId: 'machine',
    credential,
    authBaseUrl: 'https://synthetic.convex.cloud',
    serverBaseUrl: relayBase,
    logger,
    client,
  });
  const states: unknown[] = [];
  const stop = port.access.watchWorkspaceAccess(
    (state) => states.push(state),
    (error) => {
      throw error;
    }
  );
  try {
    for (const name of [
      'streamsTokens',
      'notifications',
      'usage',
      'githubTokens',
      'bugReports',
      'sessionSharing',
      'prAssociation',
      'remotePreview',
    ] as const)
      expect(port[name]).toBeNull();
    expect(port.attachmentUpload).toEqual({ serverBaseUrl: relayBase });
    // The encrypted workspace runtime keeps only the relay URL its encrypted attachments need.
    const runtimePort = encryptedRuntimeCloudPort(port);
    expect(runtimePort.attachmentUpload).toEqual({ serverBaseUrl: relayBase });
    expect(runtimePort.githubTokens).toBeNull();
    const authorized = {
      status: 'authorized',
      userId: account,
      workspaces: [
        {
          id: workspaceId,
          name: 'Synthetic',
          slug: null,
          role: 'member',
          contentMode: 'e2ee',
          genesisHash: 'ab'.repeat(32),
        },
      ],
    };
    deliver?.(authorized);
    expect(states).toEqual([authorized]);
    expect(await port.e2ee!.getHistory({ workspaceId, credential })).toMatchObject({ workspaceId });
    expect(packets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'e2eeWorkspaces:history',
          args: [expect.objectContaining({ workspaceId, credential })],
        }),
        expect.objectContaining({
          path: 'e2eeWorkspaces:reportDeviceProfile',
          args: [
            expect.objectContaining({
              workspaceId,
              credential,
              profile: expect.objectContaining({
                client: 'daemon',
                name: expect.any(String),
                os: expect.any(String),
                osVersion: expect.any(String),
                appVersion: expect.any(String),
              }),
            }),
          ],
        }),
      ])
    );
    await port.e2ee!.readEpochGroup!({
      workspaceId,
      credential,
      key: {
        genesis: 'ab'.repeat(32),
        epoch: 1,
        recordHash: 'cd'.repeat(32),
        commitment: 'ef'.repeat(32),
      },
    });
    expect(packets.at(-1)).toMatchObject({
      path: 'e2eeEpochStaging:readGroup',
      args: [expect.objectContaining({ workspaceId, credential })],
    });
    expect(() =>
      port.e2ee!.readEpochGroup!({
        workspaceId: 'other',
        credential,
        key: {
          genesis: 'ab'.repeat(32),
          epoch: 1,
          recordHash: 'cd'.repeat(32),
          commitment: 'ef'.repeat(32),
        },
      })
    ).toThrow('e2ee_binding_conflict');
    expect(JSON.stringify(packets)).not.toContain('cliToken');
    expect(() => port.e2ee!.getHistory({ workspaceId: 'other', credential })).toThrow(
      'e2ee_binding_conflict'
    );
    const token = async () => {
      const result = await port.e2ee!.getContentToken({ workspaceId, credential });
      if (!result.attachmentToken) throw new Error('e2ee_attachment_unavailable');
      return result.attachmentToken;
    };
    const transfer = new SessionAttachmentTransfer(
      credential,
      runtimePort.attachmentUpload!.serverBaseUrl,
      { token }
    );
    const scope = {
      workspaceId: workspaceId as WorkspaceId,
      sessionId: 'paired-session' as SessionId,
    };
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'paired-attachments-'));
    try {
      const plaintext = Buffer.alloc(4 * 1024 * 1024 + 3, 0x61);
      const filePath = path.join(directory, 'private.txt');
      await fs.writeFile(filePath, plaintext);
      const file = await transfer.validateSessionFileUploadPath(filePath);
      const uploaded = await transfer.uploadValidatedSessionFile({ ...scope, file });
      expect(uploaded.encryption!.parts).toHaveLength(2);
      const received: Uint8Array[] = [];
      for await (const bytes of readEncryptedAttachment({
        ...scope,
        encryption: uploaded.encryption!,
        fetchPart: async (id) =>
          fetch(
            new URL(
              encryptedAttachmentPath(
                getSessionFileDownloadApiPath(scope.workspaceId, scope.sessionId, id)
              ),
              runtimePort.attachmentUpload!.serverBaseUrl
            ),
            { headers: { Authorization: `Bearer ${await token()}` } }
          ),
      }))
        received.push(bytes);
      // Compare multi-megabyte payloads byte-for-byte without the generic matcher
      // traversing millions of individual Buffer entries on CI.
      expect(Buffer.concat(received).equals(plaintext)).toBe(true);
      expect(
        Buffer.from(objects.get(uploaded.fileId)!).equals(plaintext.subarray(0, 4 * 1024 * 1024))
      ).toBe(false);
      const imageBytes = Buffer.from([137, 80, 78, 71, 1, 2, 3]);
      const imagePath = path.join(directory, 'private.png');
      await fs.writeFile(imagePath, imageBytes);
      const image = await transfer.uploadSessionImageFile({
        ...scope,
        file: await transfer.validateSessionImageUploadPath(imagePath),
      });
      const download = () =>
        downloadSessionImageForPrompt({
          ...scope,
          imageId: image.imageId,
          encryption: image.encryption,
          expectedMimeType: image.mimeType,
          serverBaseUrl: runtimePort.attachmentUpload!.serverBaseUrl,
          token: credential,
          attachmentToken: token,
        });
      expect((await download()).bytes).toEqual(imageBytes);
      revoked = true;
      await expect(download()).rejects.toThrow('Encrypted attachment unavailable');
      await expect(transfer.uploadValidatedSessionFile({ ...scope, file })).rejects.toThrow('403');
      expect(JSON.stringify(packets)).not.toContain('cliToken');
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
    deliver?.({ status: 'unauthorized', reason: 'Machine revoked; pair again' });
    expect(states.at(-1)).toEqual({
      status: 'unauthorized',
      reason: 'Machine revoked; pair again',
    });
    stop();
    expect(deliver).toBeUndefined();
  } finally {
    stop();
    await port.dispose();
    vi.unstubAllEnvs();
  }
});

it('reads retained execution originals from the admitted encrypted stream with its device credential', async () => {
  vi.stubEnv('LODY_HTTP_TRANSPORT', 'default');
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    trace: () => {},
    success: () => {},
    setLevel: () => {},
    child: () => logger,
    close: async () => {},
  };
  const message = Uint8Array.of(9, 8, 7);
  const grants: unknown[] = [];
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    if (url.hostname === 'execution-fixture.convex.cloud') {
      const body = JSON.parse(String(init.body));
      expect(body.path).toBe('e2eeContent:contentStreamsToken');
      grants.push(body.args[0]);
      return Response.json({
        status: 'success',
        value: {
          token: 'content-token',
          bucketId: 'encrypted-bucket',
          gatewayBaseUrl: 'https://streams-fixture.example',
          expiresIn: 300,
          expiresAt: 2000000000000,
        },
      });
    }
    expect(url.pathname).toBe('/ds/encrypted-bucket/workspace%3As%3Asession');
    expect(url.searchParams.get('direction')).toBe('backward');
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer content-token');
    return new Response(Uint8Array.from([1, 0, 3, ...message]), {
      headers: {
        'Content-Type': 'application/vnd.loro-streams.frames',
        'Stream-Prev-Offset': '00000000000000000000',
        'Stream-End-Offset': '00000000000000000003',
        'Stream-At-Start': 'true',
        'Stream-At-Retained-Start': 'true',
      },
    });
  });
  try {
    const port = createCloudE2eePort({
      authBaseUrl: 'https://execution-fixture.convex.cloud',
      logger,
    });
    expect(
      await port.readExecutionOriginPage!(
        { workspaceId: 'workspace', credential: 'device-credential', docId: 'session-session' },
        new AbortController().signal
      )
    ).toEqual({ messages: [message], before: '00000000000000000000', atStart: true });
    expect(grants).toEqual([{ workspaceId: 'workspace', credential: 'device-credential' }]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('an execution original read is never routed beyond its own grant, even while another grant offers Tokyo', async () => {
  vi.stubEnv('LODY_HTTP_TRANSPORT', 'default');
  const pilot = (await import(
    /* @vite-ignore */ new URL(
      '../node_modules/@loro-dev/streams-client/dist/lody-pilot.js',
      import.meta.url
    ).href
  )) as {
    streamsRoutes: {
      measure: (base: string) => Promise<number>;
      refresh(): Promise<void> | undefined;
      reset(): void;
    };
    managedGatewayFor: (origin: string) => string;
    configureLodyStreamsRoutes: (grant: object, owner: object) => unknown;
    releaseLodyStreamsRoutes: (owner: object) => void;
  };
  const gateway = pilot.managedGatewayFor('https://write-a.streams-api-x.loro.dev');
  const tokyo = 'https://tokyo-streams.lody.ai';
  pilot.streamsRoutes.measure = async (base) => (base === tokyo ? 40 : 400);
  const logger = { child: () => logger } as unknown as Logger;
  for (const method of ['debug', 'info', 'warn', 'error', 'trace', 'success', 'setLevel'])
    (logger as unknown as Record<string, () => void>)[method] = () => {};
  const reads: string[] = [];
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    if (url.hostname === 'execution-routes.convex.cloud') {
      return Response.json({
        status: 'success',
        value: {
          token: 'content-token',
          bucketId: 'lody-ec',
          gatewayBaseUrl: gateway,
          expiresIn: 300,
          expiresAt: 2000000000000,
        },
      });
    }
    reads.push(url.origin);
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer content-token');
    return new Response(Uint8Array.from([1, 0, 3, 9, 8, 7]), {
      headers: {
        'Content-Type': 'application/vnd.loro-streams.frames',
        'Stream-Prev-Offset': '00000000000000000000',
        'Stream-End-Offset': '00000000000000000003',
        'Stream-At-Start': 'true',
        'Stream-At-Retained-Start': 'true',
      },
    });
  });
  // Another workspace in this process holds a grant that offers Tokyo.
  const other = {};
  pilot.configureLodyStreamsRoutes(
    { gatewayBaseUrl: gateway, routeCandidates: ['tokyo'], expiresAtMs: Date.now() + 3_600_000 },
    other
  );
  await pilot.streamsRoutes.refresh();
  try {
    const port = createCloudE2eePort({
      authBaseUrl: 'https://execution-routes.convex.cloud',
      logger,
    });
    await port.readExecutionOriginPage!(
      { workspaceId: 'workspace', credential: 'device-credential', docId: 'session-session' },
      new AbortController().signal
    );
    expect(reads).toEqual([gateway]);
  } finally {
    pilot.releaseLodyStreamsRoutes(other);
    pilot.streamsRoutes.reset();
    vi.unstubAllEnvs();
  }
});

it.each(['e2ee_member_removed', 'e2ee_device_revoked', 'temporary_network_failure'] as const)(
  'brands only fixed credential endpoint confirmation (%s)',
  async (code) => {
    vi.stubEnv('LODY_HTTP_TRANSPORT', 'default');
    const logger: Logger = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      trace: () => {},
      success: () => {},
      setLevel: () => {},
      child: () => logger,
      close: async () => {},
    };
    vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      expect(body.path).toBe('e2eeContent:contentStreamsToken');
      expect(body.args[0]).toMatchObject({
        workspaceId: 'workspace',
        credential: 'synthetic-device-credential',
      });
      return Response.json({
        status: 'error',
        errorMessage: 'e2ee_member_removed',
        errorData: { code },
      });
    });
    try {
      const port = createCloudE2eePort({
        authBaseUrl: 'https://credential-fixture.convex.cloud',
        logger,
      });
      const failure = await port.readExecutionOriginPage!(
        {
          workspaceId: 'workspace',
          credential: 'synthetic-device-credential',
          docId: 'session-session',
        },
        new AbortController().signal
      ).catch((cause: unknown) => cause);
      expect(isCloudE2eeMemberRemoved(failure)).toBe(code === 'e2ee_member_removed');
      expect(isCloudE2eeDeviceRevoked(new Error('SDK wrapper', { cause: failure }))).toBe(
        code === 'e2ee_device_revoked'
      );
    } finally {
      vi.unstubAllEnvs();
    }
  }
);

it.each(['e2ee_member_removed', 'e2ee_device_revoked', 'temporary_network_failure'] as const)(
  'brands exact ledger history refusals (%s)',
  async (code) => {
    vi.stubEnv('LODY_HTTP_TRANSPORT', 'default');
    const logger: Logger = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      trace: () => {},
      success: () => {},
      setLevel: () => {},
      child: () => logger,
      close: async () => {},
    };
    vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      expect(body.path).toBe('e2eeWorkspaces:history');
      expect(body.args[0]).toMatchObject({
        workspaceId: 'workspace',
        credential: 'synthetic-device-credential',
      });
      return Response.json({
        status: 'error',
        errorMessage: 'e2ee_device_revoked',
        errorData: { code },
      });
    });
    const e2ee = createCloudE2eePort({
      authBaseUrl: 'https://history-fixture.convex.cloud',
      logger,
    });
    const failure = await e2ee
      .getHistory({ workspaceId: 'workspace', credential: 'synthetic-device-credential' })
      .catch((cause: unknown) => cause);
    try {
      expect(isCloudE2eeMemberRemoved(failure)).toBe(code === 'e2ee_member_removed');
      expect(isCloudE2eeDeviceRevoked(failure)).toBe(code === 'e2ee_device_revoked');
    } finally {
      vi.unstubAllEnvs();
    }
  }
);

it.each([false, true])(
  'carries the source machine and exact target scope only over authenticated HTTPS (edit=%s)',
  async (edit) => {
    vi.spyOn(httpTransport, 'getCliHttpFetch').mockImplementation(() => globalThis.fetch);
    const input = {
      token: 'synthetic-cli',
      authBaseUrl: 'https://fixture.convex.cloud',
      logger: { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger,
      workspaceId: 'workspace',
      machineId: 'target',
      sessionId: 'tab',
      sourceMachineId: 'source',
      rootSessionId: 'root',
      sessionOwnerUserId: 'owner',
      localProjectId: 'project',
      requester: { userId: 'reader', machineId: 'source' },
      edit,
      requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      intentDigest: 'ab'.repeat(32),
    };
    vi.stubGlobal('fetch', async (url: unknown, init: RequestInit) => {
      expect(String(url)).toContain(edit ? '/request-edit-token-cli' : '/request-token-cli');
      expect(init.headers).toMatchObject({ Authorization: 'Bearer synthetic-cli' });
      expect(JSON.parse(init.body as string)).toEqual({
        workspaceId: 'workspace',
        machineId: 'target',
        sessionId: 'tab',
        sourceMachineId: 'source',
        rootSessionId: 'root',
        sessionOwnerUserId: 'owner',
        localProjectId: 'project',
        requester: input.requester,
        ...(edit ? { requestId: input.requestId, intentDigest: input.intentDigest } : {}),
      });
      return Response.json({ requestToken: 'signed-dual-principal-proof' });
    });
    expect(await mintCliSessionHistoryReadProof(input)).toBe('signed-dual-principal-proof');
  }
);

it('refuses remote history authorization without an injected endpoint before any network work', async () => {
  vi.spyOn(httpTransport, 'getCliHttpFetch').mockImplementation(() => {
    throw new Error('Missing configuration must not start HTTP');
  });
  const target = {
    token: 'synthetic-cli',
    workspaceId: 'workspace',
    machineId: 'remote',
    sessionId: 'session',
    rootSessionId: 'session',
    sourceMachineId: 'source',
    requester: { userId: 'reader', machineId: 'source' },
  };
  expect(await canReadSessionForCliRequester(target)).toBe(false);
  await expect(mintCliSessionHistoryReadProof({ ...target, logger: {} as Logger })).rejects.toThrow(
    'Cloud history authorization is unavailable'
  );
  await expect(
    mintCliSessionHistoryReadProof({ ...target, logger: {} as Logger, edit: true })
  ).rejects.toThrow('Cloud history authorization is unavailable');
});

describe('CLI E2EE Round 2 optimizations', () => {
  const logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    trace: () => {},
    success: () => {},
    setLevel: () => {},
    child: () => logger,
    close: async () => {},
  } as unknown as Logger;
  const genesis = '11'.repeat(32);
  const recipient = '22'.repeat(32);
  const sender = '33'.repeat(32);
  const slot = { genesis, epoch: 1, recipient };

  it('primes self mailbox status from fetch(includeSlot), invalidates on report, coalesces batchStatus, and falls back on older backends', async () => {
    vi.spyOn(httpTransport, 'getCliHttpFetch').mockImplementation(() => globalThis.fetch);
    for (const deployed of [true, false]) {
      const calls: Array<{ path: string; args: Record<string, unknown> }> = [];
      let reported = false;
      const slotStatus = { ...slot, revision: 1, status: 'EnvelopeStored' as const };
      const afterReport = { ...slot, revision: 2, status: 'InstallationReported' as const };
      vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as {
          path: string;
          args: [Record<string, unknown>];
        };
        const args = body.args[0] ?? {};
        calls.push({ path: body.path, args });
        if (body.path === 'e2eeMailbox:fetch') {
          if (args.includeSlot && !deployed) {
            return Response.json({
              status: 'error',
              errorMessage:
                'ArgumentValidationError: Object contains extra field `includeSlot` that is not in the validator.',
            });
          }
          return Response.json({
            status: 'success',
            value: {
              items: [{ sender, frameHex: '01020304' }],
              next: null,
              ...(deployed ? { slot: slotStatus } : {}),
            },
          });
        }
        if (body.path === 'e2eeMailbox:batchStatus') {
          if (!deployed) {
            return Response.json({
              status: 'error',
              errorMessage: 'Could not find public function for "e2eeMailbox:batchStatus"',
            });
          }
          const slots = args.slots as Array<typeof slot>;
          return Response.json({
            status: 'success',
            value: slots.map((item) => ({ ...item, revision: 1, status: 'NeedsEnvelope' })),
          });
        }
        if (body.path === 'e2eeMailbox:status') {
          const item = args.slot as typeof slot;
          if (item.recipient === recipient) {
            return Response.json({ status: 'success', value: reported ? afterReport : slotStatus });
          }
          return Response.json({
            status: 'success',
            value: { ...item, revision: 1, status: 'NeedsEnvelope' },
          });
        }
        if (body.path === 'e2eeMailbox:report') {
          reported = true;
          return Response.json({ status: 'success', value: null });
        }
        throw new Error(`unexpected path ${body.path}`);
      });

      const e2ee = createCloudE2eePort({
        authBaseUrl: 'https://mailbox-round2.convex.cloud',
        logger,
      });
      const fetched = await e2ee.mailboxCall('fetch', {
        workspaceId: 'ws',
        credential: 'cred',
        epoch: 1,
        cursor: null,
        limit: 10,
      });
      expect(fetched.items).toHaveLength(1);
      for (let i = 0; i < 4; i++) {
        expect(
          await e2ee.mailboxCall('status', { workspaceId: 'ws', credential: 'cred', slot })
        ).toEqual(slotStatus);
      }
      await e2ee.mailboxCall('report', {
        workspaceId: 'ws',
        credential: 'cred',
        reportHex: '0a0b',
      });
      expect(
        await e2ee.mailboxCall('status', { workspaceId: 'ws', credential: 'cred', slot })
      ).toEqual(afterReport);

      const peerA = { genesis, epoch: 2, recipient: 'aa'.repeat(32) };
      const peerB = { genesis, epoch: 2, recipient: 'bb'.repeat(32) };
      const [statusA, statusB] = await Promise.all([
        e2ee.mailboxCall('status', { workspaceId: 'ws', credential: 'cred', slot: peerA }),
        e2ee.mailboxCall('status', { workspaceId: 'ws', credential: 'cred', slot: peerB }),
      ]);
      expect(statusA.recipient).toBe(peerA.recipient);
      expect(statusB.recipient).toBe(peerB.recipient);

      // Next fetch/batch after fallback does not resend includeSlot or batchStatus.
      await e2ee.mailboxCall('fetch', {
        workspaceId: 'ws',
        credential: 'cred',
        epoch: 1,
        cursor: null,
        limit: 10,
      });
      const peerC = { genesis, epoch: 3, recipient: 'cc'.repeat(32) };
      const peerD = { genesis, epoch: 3, recipient: 'dd'.repeat(32) };
      await Promise.all([
        e2ee.mailboxCall('status', { workspaceId: 'ws', credential: 'cred', slot: peerC }),
        e2ee.mailboxCall('status', { workspaceId: 'ws', credential: 'cred', slot: peerD }),
      ]);

      if (deployed) {
        expect(calls.map((c) => c.path)).toEqual([
          'e2eeMailbox:fetch',
          'e2eeMailbox:report',
          'e2eeMailbox:status',
          'e2eeMailbox:batchStatus',
          'e2eeMailbox:fetch',
          'e2eeMailbox:batchStatus',
        ]);
      } else {
        expect(
          calls.filter((c) => c.path === 'e2eeMailbox:fetch').map((c) => c.args.includeSlot ?? null)
        ).toEqual([true, null, null]);
        expect(calls.filter((c) => c.path === 'e2eeMailbox:batchStatus')).toHaveLength(1);
        expect(calls.filter((c) => c.path === 'e2eeMailbox:status')).toHaveLength(6);
      }
      vi.unstubAllGlobals();
    }
  });

  it('consumes inline bootstrap from completeMachinePairing inside registerMachineAccess and falls back when unsupported', async () => {
    vi.spyOn(httpTransport, 'getCliHttpFetch').mockImplementation(() => globalThis.fetch);
    vi.stubEnv('LODY_PLATFORM', 'cloud');
    try {
      const { createCloudE2eeMachinePort } = await import('../src/lib/cloud-cli-port');
      type Client = NonNullable<Parameters<typeof createCloudE2eeMachinePort>[0]['client']>;
      const bootstrapSnapshot = {
        status: 'authorized' as const,
        userId: 'acc1',
        workspaces: [
          {
            id: 'ws1',
            name: 'Workspace',
            slug: null,
            role: 'member',
            contentMode: 'e2ee' as const,
            genesisHash: genesis,
          },
        ],
      };
      const mutationFlags: Array<boolean | null> = [];
      vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as {
          path: string;
          args: [Record<string, unknown>];
        };
        const args = body.args[0] ?? {};
        expect(body.path).toBe('e2eeMachinePairing:complete');
        mutationFlags.push((args.includeBootstrap as boolean | undefined) ?? null);
        return Response.json({
          status: 'success',
          value: {
            pairingSessionId: 'ab'.repeat(16),
            status: 'ready',
            expiresAt: Date.now() + 60_000,
            material: null,
            location: null,
            bootstrap: bootstrapSnapshot,
          },
        });
      });

      const queryCalls: unknown[] = [];
      const fakeClient: Client = {
        onUpdate: () => Object.assign(() => {}, { getCallCount: () => 0 }) as never,
        query: async (ref, args) => {
          queryCalls.push({ ref, args });
          return bootstrapSnapshot;
        },
        close: async () => {},
      };

      const e2ee = createCloudE2eePort({
        authBaseUrl: 'https://pairing-round2.convex.cloud',
        logger,
      });
      await e2ee.completeMachinePairing!({
        workspaceId: 'ws1',
        credential: 'cred-1',
        pairingSessionId: 'ab'.repeat(16),
      });
      const machinePort = createCloudE2eeMachinePort({
        accountId: 'acc1',
        workspaceId: 'ws1',
        genesisHash: genesis,
        machineId: 'machine-1',
        credential: 'cred-1',
        authBaseUrl: 'https://pairing-round2.convex.cloud',
        serverBaseUrl: 'https://server-round2.example',
        logger,
        client: fakeClient,
      });
      // First registerMachineAccess uses the inline bootstrap snapshot -> 0 queries.
      await machinePort.access.registerMachineAccess({
        workspaceId: 'ws1',
        machineId: 'machine-1',
      });
      expect(queryCalls).toHaveLength(0);
      // Single-use cache: a subsequent registerMachineAccess queries bootstrap normally.
      await machinePort.access.registerMachineAccess({
        workspaceId: 'ws1',
        machineId: 'machine-1',
      });
      expect(queryCalls).toHaveLength(1);
      expect(mutationFlags).toEqual([true]);

      // Fallback test on older backend rejecting includeBootstrap.
      const legacyFlags: Array<boolean | null> = [];
      vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as {
          path: string;
          args: [Record<string, unknown>];
        };
        const args = body.args[0] ?? {};
        legacyFlags.push((args.includeBootstrap as boolean | undefined) ?? null);
        if (args.includeBootstrap) {
          return Response.json({
            status: 'error',
            errorMessage:
              'ArgumentValidationError: Object contains extra field `includeBootstrap` that is not in the validator.',
          });
        }
        return Response.json({ status: 'success', value: null });
      });
      const legacyE2ee = createCloudE2eePort({
        authBaseUrl: 'https://pairing-legacy.convex.cloud',
        logger,
      });
      await legacyE2ee.completeMachinePairing!({
        workspaceId: 'ws1',
        credential: 'cred-2',
        pairingSessionId: 'cd'.repeat(16),
      });
      await legacyE2ee.completeMachinePairing!({
        workspaceId: 'ws1',
        credential: 'cred-2',
        pairingSessionId: 'cd'.repeat(16),
      });
      expect(legacyFlags).toEqual([true, null, null]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('recovers from transient HTTP 502/503/504 gateway blips while immediately surfacing 401/403/560 and e2ee_* refusals without retry', async () => {
    vi.spyOn(httpTransport, 'getCliHttpFetch').mockImplementation(
      () => ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args)) as typeof fetch
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const e2ee = createCloudE2eePort({
        authBaseUrl: 'https://retry-test.convex.cloud',
        logger,
      });

      // Recovers after 2 transient 502/503 blips.
      let attempts = 0;
      vi.stubGlobal('fetch', async () => {
        attempts += 1;
        if (attempts === 1) return new Response('bad gateway', { status: 502 });
        if (attempts === 2) return new Response('service unavailable', { status: 503 });
        return Response.json({
          status: 'success',
          value: { ...slot, revision: 1, status: 'NeedsEnvelope' },
        });
      });
      const pending = e2ee.mailboxCall('status', { workspaceId: 'ws', credential: 'cred', slot });
      await vi.advanceTimersByTimeAsync(60);
      await vi.advanceTimersByTimeAsync(150);
      await expect(pending).resolves.toMatchObject({ status: 'NeedsEnvelope', revision: 1 });
      expect(attempts).toBe(3);

      // Immediately surfaces 401, 403, 560 (device revoked), and e2ee_* bodies inside 503 without retrying.
      const nonRetryable: Array<{ status: number; body: string; expectedError: unknown }> = [
        { status: 401, body: 'unauthorized', expectedError: /unauthorized/i },
        { status: 403, body: 'forbidden', expectedError: /forbidden/i },
        {
          status: 560,
          body: JSON.stringify({
            status: 'error',
            errorMessage: 'device revoked',
            errorData: { code: 'e2ee_device_revoked' },
          }),
          expectedError: CloudE2eeDeviceRevoked,
        },
        {
          status: 503,
          body: JSON.stringify({ code: 'e2ee_device_unauthorized' }),
          expectedError: /e2ee_device_unauthorized/i,
        },
      ];
      for (const [index, testCase] of nonRetryable.entries()) {
        let count = 0;
        vi.stubGlobal('fetch', async () => {
          count += 1;
          return new Response(testCase.body, { status: testCase.status });
        });
        const freshSlot = { genesis, epoch: 1, recipient: String(index + 4).repeat(64) };
        const call =
          testCase.status === 560
            ? e2ee.getHistory({ workspaceId: 'ws', credential: 'cred' })
            : e2ee.mailboxCall('status', {
                workspaceId: 'ws',
                credential: 'cred',
                slot: freshSlot,
              });
        if (typeof testCase.expectedError === 'function') {
          await expect(call).rejects.toBeInstanceOf(testCase.expectedError as never);
        } else {
          await expect(call).rejects.toThrow(testCase.expectedError as RegExp);
        }
        expect(count).toBe(1);
      }

      // Caller abort stops retry immediately without waiting for second attempt.
      let abortedAttempts = 0;
      const controller = new AbortController();
      vi.stubGlobal('fetch', async () => {
        abortedAttempts += 1;
        return new Response('gateway timeout', { status: 504 });
      });
      const abortedCall = e2ee.readExecutionOriginPage(
        { workspaceId: 'ws', credential: 'cred', docId: 'doc-1' },
        controller.signal
      );
      await vi.advanceTimersByTimeAsync(10);
      controller.abort(new Error('caller_aborted'));
      await expect(abortedCall).rejects.toBeDefined();
      expect(abortedAttempts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

it('keeps E2EE GitHub tokens account-bound while removing hosted PR/session sinks', async () => {
  const requests: unknown[] = [];
  const app = {
    token: 'fixture-app-token',
    tokenSource: 'app' as const,
    rateLimitScope: 'github:installation:7',
  };
  const manager = {
    getAppTokenInfoForRepo: async (repo: string) => {
      requests.push({ kind: 'app', repo });
      return app;
    },
    getAppTokenForRepo: async (repo: string) => {
      requests.push({ kind: 'app', repo });
      return app.token;
    },
    getWriteTokenInfoForRepo: async (repo: string, context: { requesterUserId: string }) => {
      if (context.requesterUserId !== 'account') throw new Error('cross-account delegation');
      requests.push({ kind: 'operation', repo, context });
      return app;
    },
    shutdown: async () => {},
  } as unknown as CloudGithubTokenManager;
  const port = encryptedRuntimeCloudPort(
    {
      ...createLocalCloudPort({ identity: { userId: 'account' }, workspaces: [] }),
      githubTokens: { createTokenManager: () => manager },
      prAssociation: {
        associatePullRequest: async () => {
          throw new Error('decrypted PR egress');
        },
      },
      sessionSharing: {},
      notifications: null,
    } as unknown as CloudPort,
    'account'
  );
  expect(port.prAssociation).toBeNull();
  expect(port.sessionSharing).toBeNull();
  expect(port.notifications).toBeNull();
  const tokens = port.githubTokens!.createTokenManager('workspace');
  await expect(
    tokens.getWriteTokenInfoForRepo('owner/repo', {
      requesterUserId: 'account',
      machineId: 'machine',
    })
  ).resolves.toEqual(app);
  const foreign = { requesterUserId: 'other-account', machineId: 'machine' };
  await expect(tokens.getCredentialPolicy(foreign)).resolves.toEqual({ personalEnabled: false });
  await expect(
    tokens.getCredentialCandidate('owner/repo', foreign, 'personal')
  ).resolves.toMatchObject({ available: false });
  await expect(tokens.getWriteTokenInfoForRepo('owner/repo', foreign)).resolves.toEqual(app);
  expect(requests).toEqual([
    {
      kind: 'operation',
      repo: 'owner/repo',
      context: { requesterUserId: 'account', machineId: 'machine' },
    },
    { kind: 'app', repo: 'owner/repo' },
  ]);
  await tokens.shutdown();
});

it('encrypted runtime notifications are sealed, own-account only, and never carry plaintext', async () => {
  const delivered: Array<Record<string, unknown>> = [];
  const notifications: CloudNotificationsPort = {
    notifySessionCompleted: async (input) => {
      delivered.push({ method: 'completed', ...input });
    },
    notifyPermissionRequested: async (input) => {
      delivered.push({ method: 'permission', ...input });
    },
    recordPermissionRequested: async (input) => {
      delivered.push({ method: 'record', ...input });
    },
    resolvePermissionRequested: async (input) => {
      delivered.push({ method: 'resolve', ...input });
    },
    syncLiveActivitySummary: async (input) => {
      delivered.push({ method: 'summary', ...input });
      return { sent: true, ended: false };
    },
  };
  const base = {
    ...createLocalCloudPort({ identity: { userId: 'account' }, workspaces: [] }),
    notifications,
  };
  const sealer = vi.fn(async (plaintext: Uint8Array) => plaintext.slice().reverse());
  const port = encryptedRuntimeCloudPort(base, undefined, sealer);
  const secret = {
    sessionTitle: 'SECRET-TITLE',
    toolTitle: 'SECRET-TOOL',
    toolKind: 'SECRET-KIND',
    pullRequests: [{ number: 1, status: 'open' }],
    presentation: {
      kind: 'conversation' as const,
      conversationTitle: 'Fix login',
      replyPreview: 'SECRET-REPLY',
    },
  };
  const input = {
    ...secret,
    userId: 'account',
    sessionId: 'session' as SessionId,
    occurrenceId: 'turn',
    workspaceId: 'workspace' as WorkspaceId,
    workspaceSlug: 'workspace',
    requestId: 'request',
    toolCallId: 'tool',
  };
  for (const userId of ['other', 'account']) {
    const target = { ...input, userId };
    await port.notifications!.notifySessionCompleted(target);
    await port.notifications!.notifyPermissionRequested(target);
    await port.notifications!.recordPermissionRequested(target);
    await port.notifications!.resolvePermissionRequested(target);
    const summary = await port.notifications!.syncLiveActivitySummary({
      ...target,
      activityId: 'activity',
      totalCount: 1,
      updatedAt: 1,
      statusCounts: { permission: 1, question: 0, running: 0, unread: 0 },
      items: [],
    });
    expect(summary).toEqual({ sent: false, reason: 'e2ee_unsupported' });
  }
  expect(delivered.map(({ method, userId }) => [method, userId])).toEqual([
    ['completed', 'account'],
    ['permission', 'account'],
    ['record', 'account'],
    ['resolve', 'account'],
  ]);
  const wire = JSON.stringify(delivered);
  for (const text of ['SECRET-TITLE', 'SECRET-TOOL', 'SECRET-KIND', 'SECRET-REPLY', 'Fix login'])
    expect(wire).not.toContain(text);
  expect(delivered[0]!.sealed).toMatchObject({ eventId: 'turn:session:turn' });
  expect(delivered[1]!.sealed).toMatchObject({ eventId: 'request:session:request:tool' });
  expect(delivered[2]!.sealed).toBeUndefined();
  expect(new TextDecoder().decode(sealer.mock.calls[0]![0])).toContain('SECRET-REPLY');
  expect(port.streamsTokens).toBeNull();
  expect(port.prAssociation).toBeNull();
  expect(port.sessionSharing).toBeNull();
  expect(port.bugReports).toBeNull();
  await expect(port.remotePreview!.verifyControl({} as never)).rejects.toThrow('unavailable');
});

it('encrypted runtime sends no push when it cannot seal', async () => {
  const completed = vi.fn(async () => {});
  const port = encryptedRuntimeCloudPort({
    ...createLocalCloudPort({ identity: { userId: 'account' }, workspaces: [] }),
    notifications: {
      notifySessionCompleted: completed,
      notifyPermissionRequested: completed,
      recordPermissionRequested: completed,
      resolvePermissionRequested: completed,
      syncLiveActivitySummary: async () => ({ sent: true, ended: false }),
    },
  });
  await port.notifications!.notifySessionCompleted({
    userId: 'account',
    sessionId: 's' as SessionId,
    occurrenceId: 't',
    workspaceId: 'w' as WorkspaceId,
    workspaceSlug: 'w',
    sessionTitle: 'SECRET',
  });
  expect(completed).not.toHaveBeenCalled();
});

it('encryptedRuntimeCloudPort closes legacy access mutations and bugReports while preserving paired machine access and partial ports', async () => {
  const unsubscribe = vi.fn();
  const watchWorkspaceAccess = vi.fn(() => unsubscribe);
  const legacyRegister = vi.fn(async () => {
    throw new Error('Unauthorized');
  });
  const legacyVerify = vi.fn(async () => ({ allowed: true as const }));
  const legacyResolve = vi.fn(async () => ({ id: 'u1', name: 'Alice' }));
  const legacyPort = {
    ...createLocalCloudPort({ identity: { userId: 'account' }, workspaces: [] }),
    bugReports: { submit: vi.fn(async () => ({ ok: true as const })) },
    access: {
      watchWorkspaceAccess,
      registerMachineAccess: legacyRegister,
      verifyMachineAccess: legacyVerify,
      resolveWorkspaceUser: legacyResolve,
    },
  } as unknown as CloudPort;
  const wrapped = encryptedRuntimeCloudPort(legacyPort, 'account');
  expect(wrapped.bugReports).toBeNull();
  const stopWatching = wrapped.access.watchWorkspaceAccess(
    () => {},
    () => {}
  );
  expect(watchWorkspaceAccess).toHaveBeenCalledTimes(1);
  stopWatching();
  expect(unsubscribe).toHaveBeenCalledTimes(1);
  await wrapped.access.registerMachineAccess({
    workspaceId: 'ws-1' as WorkspaceId,
    machineId: 'machine-1' as MachineId,
  });
  expect(legacyRegister).not.toHaveBeenCalled();
  expect(
    await wrapped.access.verifyMachineAccess({
      workspaceId: 'ws-1' as WorkspaceId,
      requesterUserId: 'account',
    })
  ).toEqual({ allowed: false, reason: 'not_visible' });
  expect(legacyVerify).not.toHaveBeenCalled();
  expect(
    await wrapped.access.resolveWorkspaceUser({
      workspaceId: 'ws-1' as WorkspaceId,
      userId: 'u1',
    })
  ).toBeNull();
  expect(legacyResolve).not.toHaveBeenCalled();

  const pairedRegister = vi.fn(async () => {});
  const pairedWrapped = encryptedRuntimeCloudPort({
    ...legacyPort,
    e2eeMachineScope: { workspaceId: 'ws-1', genesisHash: 'ab'.repeat(32) },
    access: { ...legacyPort.access, registerMachineAccess: pairedRegister },
  });
  expect(pairedWrapped.bugReports).toBeNull();
  await pairedWrapped.access.registerMachineAccess({
    workspaceId: 'ws-1' as WorkspaceId,
    machineId: 'machine-1' as MachineId,
  });
  expect(pairedRegister).toHaveBeenCalledTimes(1);
  expect(
    await pairedWrapped.access.resolveWorkspaceUser({
      workspaceId: 'ws-1' as WorkspaceId,
      userId: 'u1',
    })
  ).toEqual({ id: 'u1', name: 'Alice' });

  const partialWrapped = encryptedRuntimeCloudPort({
    bugReports: { submit: vi.fn(async () => ({ ok: true as const })) },
    githubTokens: null,
  } as unknown as CloudPort);
  expect(partialWrapped.access).toBeUndefined();
  expect(partialWrapped.bugReports).toBeNull();
});

it('createCloudE2eePort.createContentTokenProvider parses shardHostSuffix and never hydrates rpcOnly tokens from localStorage', async () => {
  vi.stubEnv('LODY_HTTP_TRANSPORT', 'default');
  const { createCloudE2eePort } = await import('../src/lib/cloud-cli-port');
  const originalFetch = globalThis.fetch;
  const storageMap = new Map<string, string>();
  const hadLocalStorage = Object.prototype.hasOwnProperty.call(globalThis, 'localStorage');
  const previousDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v);
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
    },
  });
  try {
    const requestedScopes: Array<boolean | undefined> = [];
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        args?: Array<{ rpcOnly?: boolean }>;
      };
      const rpcOnly = body.args?.[0]?.rpcOnly;
      requestedScopes.push(rpcOnly);
      return Response.json({
        status: 'success',
        value: {
          token: rpcOnly ? 'rpc-only-jwt' : 'full-content-jwt',
          bucketId: 'lody-ec',
          gatewayBaseUrl: 'https://streams.example.test',
          shardHostSuffix: 'streams.example.test',
          routeCandidates: ['tokyo'],
          expiresIn: 480,
          expiresAt: Date.now() + 480_000,
        },
      });
    }) as typeof fetch;

    const e2eePort = createCloudE2eePort({
      authBaseUrl: 'https://synthetic.convex.cloud',
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never,
    });
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const rpcProvider = yield* e2eePort.createContentTokenProvider!({
            workspaceId: 'ws-e2ee',
            credential: 'cred-1',
            rpcOnly: true,
          });
          const rpcToken = yield* rpcProvider.getToken();
          const contentProvider = yield* e2eePort.createContentTokenProvider!({
            workspaceId: 'ws-e2ee',
            credential: 'cred-1',
          });
          const contentToken = yield* contentProvider.getToken();
          return {
            rpcToken,
            contentToken,
            bucketId: contentProvider.getBucketId(),
            shardHostSuffix: contentProvider.getShardHostSuffix(),
          };
        })
      )
    );
    expect(result).toEqual({
      rpcToken: 'rpc-only-jwt',
      contentToken: 'full-content-jwt',
      bucketId: 'lody-ec',
      shardHostSuffix: 'streams.example.test',
    });
    expect(requestedScopes).toEqual([true, undefined]);
    expect(storageMap.size).toBe(0);
    // The server route switch survives the CLI's content grant parser.
    const grant = await e2eePort.getContentToken!({ workspaceId: 'ws-e2ee', credential: 'cred-1' });
    expect(grant.routeCandidates).toEqual(['tokyo']);
  } finally {
    globalThis.fetch = originalFetch;
    if (hadLocalStorage && previousDescriptor) {
      Object.defineProperty(globalThis, 'localStorage', previousDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'localStorage');
    }
    vi.unstubAllEnvs();
  }
});

it('createCloudRemoteMachinePairingClaim preserves HTTP status and terminal codes so 4xx never retries while 503 does', async () => {
  vi.stubEnv('LODY_PLATFORM', 'cloud');
  vi.stubEnv('LODY_HTTP_TRANSPORT', 'default');
  const { createCloudRemoteMachinePairingClaim } = await import('../src/lib/cloud-cli-port');
  const { isTransientHttpStatus } = await import('../src/lib/cloud-e2ee-errors');
  const originalFetch = globalThis.fetch;
  try {
    const cases: Array<[number, string | null, string, boolean]> = [
      [401, JSON.stringify({ code: 'http_401' }), 'http_401', false],
      [403, JSON.stringify({ code: 'http_403' }), 'http_403', false],
      [409, null, 'e2ee_pairing_conflict_create_new_command', false],
      [410, null, 'e2ee_pairing_expired_create_new_command', false],
      [503, 'unavailable', 'e2ee_pairing_unavailable_retry_same_command', true],
    ];
    for (const [status, body, expectedMessage, expectedTransient] of cases) {
      globalThis.fetch = (async () =>
        new Response(body, {
          status,
          headers: body?.startsWith('{') ? { 'Content-Type': 'application/json' } : undefined,
        })) as typeof fetch;
      const claim = createCloudRemoteMachinePairingClaim({
        ingressUrl: 'https://ingress.invalid',
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never,
      });
      const err = await claim('{}', new AbortController().signal).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toBe(expectedMessage);
      expect((err as { status?: number }).status).toBe(status);
      expect(isTransientHttpStatus((err as { status?: number }).status)).toBe(expectedTransient);
    }
  } finally {
    globalThis.fetch = originalFetch;
    vi.unstubAllEnvs();
  }
});
