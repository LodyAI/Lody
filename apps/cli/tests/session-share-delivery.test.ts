import { readFileSync } from 'node:fs';
import { mkdtemp, rm, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createSessionShareSecret,
  encryptShareDelivery,
  encryptShareDeliveryForRequest,
  decryptShareDelivery,
  type SessionShareRequestInput,
  type XWingSealedBoxPort,
} from '@lody/shared/session-sharing';
import { xwingSealedBoxPort } from '@lody/loro-streams-rpc';
import type { CloudSessionSharingPort } from '@lody/platform';
import { loadShareDeliveryKey, requestSessionShare } from '../src/lib/session-share-delivery';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'lody-share-delivery-'));
  vi.stubEnv('LODY_DATA_DIR', directory);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  await rm(directory, { recursive: true, force: true });
});

it('atomically retains one recipient across concurrent callers and process-style reloads', async () => {
  const [first, second] = await Promise.all([
    loadShareDeliveryKey('scope', directory),
    loadShareDeliveryKey('scope', directory),
  ]);
  expect(second).toEqual(first);
  const persisted = await loadShareDeliveryKey('scope', directory);
  const envelope = await encryptShareDelivery(
    first.publicKey,
    'request',
    'https://share.test',
    'a'.repeat(64)
  );
  expect(await decryptShareDelivery(persisted.privateKey, 'request', envelope)).toBe(
    'a'.repeat(64)
  );
  expect((await readdir(directory)).length).toBe(1);
  if (process.platform !== 'win32') {
    const files = await readdir(directory);
    expect((await stat(join(directory, files[0] ?? 'missing'))).mode & 0o777).toBe(0o600);
  }
  expect((await loadShareDeliveryKey('other-account', directory)).publicKey).not.toBe(
    first.publicKey
  );
});

const input = {
  workspaceId: 'workspace',
  requesterUserId: 'alice',
  sourceSessionId: 'session',
  sourceTurnId: 'turn',
  requestId: 'request',
  sessionIds: ['session'],
  purpose: 'Share for review',
};

it('returns the full URL and reuses the recipient when a later turn resumes', async () => {
  let accepted: SessionShareRequestInput | undefined;
  const secret = createSessionShareSecret();
  const port: CloudSessionSharingPort = {
    request: async (request) => {
      if (accepted) expect(request.deliveryPublicKey).toBe(accepted.deliveryPublicKey);
      accepted = request;
      return { requestId: request.requestId, shareRequestId: 'record', status: 'confirmed' };
    },
    getResult: async (request) => ({
      requestId: 'request',
      shareRequestId: 'record',
      status: 'published',
      shareId: 'share',
      delivery: await encryptShareDelivery(
        request.deliveryPublicKey,
        'record',
        'https://share.test',
        secret
      ),
    }),
  };
  const first = await requestSessionShare(port, input, 'alice');
  expect(first).toMatchObject({
    status: 'published',
    url: `https://share.test/s/share#access=v1.${secret}`,
  });
  expect(first).not.toHaveProperty('delivery');
  expect(accepted?.deliveryXWingPublicKey).toMatch(/^[a-f0-9]{2432}$/);
  expect(await requestSessionShare(port, { ...input, sourceTurnId: 'next-turn' }, 'alice')).toEqual(
    first
  );
});

it('returns cancellation without a credential and honors abort before submission', async () => {
  const port: CloudSessionSharingPort = {
    request: async () => ({ requestId: 'request', shareRequestId: 'record', status: 'cancelled' }),
    getResult: async () => ({
      requestId: 'request',
      shareRequestId: 'record',
      status: 'cancelled',
    }),
  };
  expect(await requestSessionShare(port, input, 'alice')).toEqual({
    requestId: 'request',
    shareRequestId: 'record',
    status: 'cancelled',
  });
  await expect(requestSessionShare(port, input, 'alice', AbortSignal.abort())).rejects.toThrow();
});

it('rejects a shared-machine account mismatch before creating keys or submitting intent', async () => {
  const port: CloudSessionSharingPort = {
    request: async () => {
      throw new Error('Unexpected submission');
    },
    getResult: async () => {
      throw new Error('Unexpected retrieval');
    },
  };
  await expect(requestSessionShare(port, input, 'bob')).rejects.toThrow(
    'active user and CLI signed-in account to match'
  );
  expect(await readdir(directory)).toEqual([]);
});

// Share delivery version 2 (X-Wing): each requesting CLI and approving client may be updated or
// released, and may or may not have WebAssembly. Released clients only know version 1.
const noWasm: XWingSealedBoxPort = {
  ...xwingSealedBoxPort,
  available: async () => false,
  generate: async () => {
    throw new Error('WebAssembly unavailable');
  },
};
const releasedClient = async (
  request: SessionShareRequestInput,
  requestId: string,
  origin: string,
  secret: string
) => await encryptShareDelivery(request.deliveryPublicKey, requestId, origin, secret);

const shareCases: Array<{
  name: string;
  cli: XWingSealedBoxPort;
  client: 'updated' | 'no-wasm' | 'released';
  hosted: boolean;
  version: 1 | 2;
}> = [
  {
    name: 'updated CLI and client',
    cli: xwingSealedBoxPort,
    client: 'updated',
    hosted: true,
    version: 2,
  },
  {
    name: 'updated client without WebAssembly',
    cli: xwingSealedBoxPort,
    client: 'no-wasm',
    hosted: true,
    version: 1,
  },
  {
    name: 'released client',
    cli: xwingSealedBoxPort,
    client: 'released',
    hosted: true,
    version: 1,
  },
  {
    name: 'updated CLI without WebAssembly',
    cli: noWasm,
    client: 'updated',
    hosted: true,
    version: 1,
  },
  {
    name: 'hosted backend not yet accepting X-Wing',
    cli: xwingSealedBoxPort,
    client: 'updated',
    hosted: false,
    version: 1,
  },
];
it.each(shareCases)(
  'delivers the reader secret: $name',
  async ({ cli, client, hosted, version }) => {
    const secret = createSessionShareSecret();
    const requests: SessionShareRequestInput[] = [];
    const port: CloudSessionSharingPort = {
      request: async (request) => {
        requests.push(request);
        return { requestId: request.requestId, shareRequestId: 'record', status: 'confirmed' };
      },
      getResult: async () => {
        const request = requests[0]!;
        const delivery =
          client === 'released'
            ? await releasedClient(request, 'record', 'https://share.test', secret)
            : await encryptShareDeliveryForRequest(
                request,
                'record',
                'https://share.test',
                secret,
                client === 'no-wasm' ? noWasm : xwingSealedBoxPort
              );
        expect(delivery.version).toBe(version);
        return {
          requestId: 'request',
          shareRequestId: 'record',
          status: 'published',
          shareId: 'share',
          delivery,
        };
      },
    };
    const result = await requestSessionShare(port, input, 'alice', undefined, {
      box: cli,
      hostedBackendAcceptsXWing: hosted,
    });
    expect(result).toMatchObject({ url: `https://share.test/s/share#access=v1.${secret}` });
    // Every request keeps the RSA key so released clients can still deliver.
    expect(requests[0]?.deliveryPublicKey).toMatch(/^[a-f0-9]{588}$/);
    expect(requests[0]?.deliveryXWingPublicKey !== undefined).toBe(
      hosted && cli === xwingSealedBoxPort
    );
  }
);

it('keeps a request on the keys it was created with after a CLI update', async () => {
  // A key file written before version 2 holds only RSA; the resumed request must not gain a
  // second key, so the approving client delivers version 1 and the CLI still opens it.
  const scope = JSON.stringify(['alice', 'workspace', 'alice', 'session', 'request']);
  const legacy = await loadShareDeliveryKey(scope, undefined, noWasm);
  expect(legacy).not.toHaveProperty('xwingPublicKey');
  const secret = createSessionShareSecret();
  const sent: SessionShareRequestInput[] = [];
  const port: CloudSessionSharingPort = {
    request: async (request) => {
      sent.push(request);
      return { requestId: request.requestId, shareRequestId: 'record', status: 'confirmed' };
    },
    getResult: async () => ({
      requestId: 'request',
      shareRequestId: 'record',
      status: 'published',
      shareId: 'share',
      delivery: await encryptShareDeliveryForRequest(
        sent[0]!,
        'record',
        'https://share.test',
        secret,
        xwingSealedBoxPort
      ),
    }),
  };
  const result = await requestSessionShare(port, input, 'alice', undefined, {
    box: xwingSealedBoxPort,
    hostedBackendAcceptsXWing: true,
  });
  expect(sent[0]).toMatchObject({ deliveryPublicKey: legacy.publicKey });
  expect(sent[0]).not.toHaveProperty('deliveryXWingPublicKey');
  expect(result).toMatchObject({ url: `https://share.test/s/share#access=v1.${secret}` });
});

it('binds version 2 to the request ID and origin and refuses it without the X-Wing key', async () => {
  const key = await loadShareDeliveryKey('scope', directory, xwingSealedBoxPort, true);
  const request = { deliveryPublicKey: key.publicKey, deliveryXWingPublicKey: key.xwingPublicKey };
  const secret = 'b'.repeat(64);
  const envelope = await encryptShareDeliveryForRequest(
    request,
    'request',
    'https://share.test',
    secret,
    xwingSealedBoxPort
  );
  const xwing = {
    key: { xwingPublicKey: key.xwingPublicKey!, xwingSeed: key.xwingSeed! },
    box: xwingSealedBoxPort,
  };
  expect(await decryptShareDelivery(key.privateKey, 'request', envelope, xwing)).toBe(secret);
  await expect(decryptShareDelivery(key.privateKey, 'other', envelope, xwing)).rejects.toThrow();
  await expect(
    decryptShareDelivery(
      key.privateKey,
      'request',
      { ...envelope, origin: 'https://evil.test' },
      xwing
    )
  ).rejects.toThrow();
  await expect(decryptShareDelivery(key.privateKey, 'request', envelope)).rejects.toThrow(
    'version 2'
  );
});

it('cross-verifies the independent Python session-share-delivery-v2 test vector', async () => {
  const vector = JSON.parse(
    readFileSync(
      new URL(
        '../../../packages/e2ee-core/test/session-share-delivery-v2-vector.json',
        import.meta.url
      ),
      'utf8'
    )
  ) as {
    validCases: ReadonlyArray<{
      name: string;
      shareRequestId: string;
      callerRetryRequestId: string;
      origin: string;
      secret: string;
      xwingSeed: string;
      xwingPublicKey: string;
      aadUtf8: string;
      aadHex: string;
      envelope: { version: 2; origin: string; sealed: string };
    }>;
    invalidCases: ReadonlyArray<{
      name: string;
      xwingSeed: string;
      xwingPublicKey: string;
      decryptRequestId: string;
      envelope: { version: 2; origin: string; sealed: string };
    }>;
  };

  for (const c of vector.validCases) {
    expect(c.shareRequestId, c.name).not.toBe(c.callerRetryRequestId);
    expect(JSON.stringify(['lody-share-delivery-v2', c.shareRequestId, c.origin]), c.name).toBe(
      c.aadUtf8
    );
    expect(Buffer.from(c.aadUtf8, 'utf8').toString('hex'), c.name).toBe(c.aadHex);
    const xwing = {
      key: { xwingPublicKey: c.xwingPublicKey, xwingSeed: c.xwingSeed },
      box: xwingSealedBoxPort,
    };
    expect(await decryptShareDelivery('', c.shareRequestId, c.envelope, xwing), c.name).toBe(
      c.secret
    );
    await expect(
      decryptShareDelivery('', c.callerRetryRequestId, c.envelope, xwing),
      `${c.name}:retry-id-rejected`
    ).rejects.toThrow();
  }

  for (const c of vector.invalidCases) {
    const xwing = {
      key: { xwingPublicKey: c.xwingPublicKey, xwingSeed: c.xwingSeed },
      box: xwingSealedBoxPort,
    };
    await expect(
      decryptShareDelivery('', c.decryptRequestId, c.envelope, xwing),
      c.name
    ).rejects.toThrow();
  }
});
