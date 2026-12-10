import { readFileSync } from 'node:fs';
import { mkdtemp, rm, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createSessionShareSecret,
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
  const envelope = await encryptShareDeliveryForRequest(
    { deliveryXWingPublicKey: first.xwingPublicKey },
    'request',
    'https://share.test',
    'a'.repeat(64),
    xwingSealedBoxPort
  );
  expect(await decryptShareDelivery(persisted, xwingSealedBoxPort, 'request', envelope)).toBe(
    'a'.repeat(64)
  );
  expect((await readdir(directory)).length).toBe(1);
  if (process.platform !== 'win32') {
    const files = await readdir(directory);
    expect((await stat(join(directory, files[0] ?? 'missing'))).mode & 0o777).toBe(0o600);
  }
  expect((await loadShareDeliveryKey('other-account', directory)).xwingPublicKey).not.toBe(
    first.xwingPublicKey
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
      if (accepted) expect(request.deliveryXWingPublicKey).toBe(accepted.deliveryXWingPublicKey);
      accepted = request;
      return { requestId: request.requestId, shareRequestId: 'record', status: 'confirmed' };
    },
    getResult: async (request) => ({
      requestId: 'request',
      shareRequestId: 'record',
      status: 'published',
      shareId: 'share',
      delivery: await encryptShareDeliveryForRequest(
        request,
        'record',
        'https://share.test',
        secret,
        xwingSealedBoxPort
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

const noWasm: XWingSealedBoxPort = {
  ...xwingSealedBoxPort,
  available: async () => false,
  generate: async () => {
    throw new Error('WebAssembly unavailable');
  },
};

it('never delivers the reader secret outside X-Wing, even when the key is missing', async () => {
  // A server that hides the X-Wing key, or an approver without WebAssembly, must fail closed
  // rather than fall back to the retired RSA-2048 delivery.
  const key = await loadShareDeliveryKey('scope', directory);
  const secret = createSessionShareSecret();
  await expect(
    encryptShareDeliveryForRequest({}, 'request', 'https://share.test', secret, xwingSealedBoxPort)
  ).rejects.toThrow('must be updated');
  await expect(
    encryptShareDeliveryForRequest(
      { deliveryXWingPublicKey: key.xwingPublicKey },
      'request',
      'https://share.test',
      secret,
      noWasm
    )
  ).rejects.toThrow('WebAssembly');
  await expect(
    decryptShareDelivery(key, xwingSealedBoxPort, 'request', {
      version: 1,
      origin: 'https://share.test',
      ciphertext: 'b'.repeat(512),
    } as never)
  ).rejects.toThrow();
  // A CLI without WebAssembly cannot request a share at all.
  await expect(
    requestSessionShare(
      {
        request: async () => {
          throw new Error('Unexpected submission');
        },
        getResult: async () => {
          throw new Error('Unexpected retrieval');
        },
      },
      input,
      'alice',
      undefined,
      { keyDirectory: join(directory, 'no-wasm'), box: noWasm }
    )
  ).rejects.toThrow('WebAssembly unavailable');
});

it('binds delivery to the request ID and origin', async () => {
  const key = await loadShareDeliveryKey('scope', directory);
  const secret = 'b'.repeat(64);
  const envelope = await encryptShareDeliveryForRequest(
    { deliveryXWingPublicKey: key.xwingPublicKey },
    'request',
    'https://share.test',
    secret,
    xwingSealedBoxPort
  );
  expect(await decryptShareDelivery(key, xwingSealedBoxPort, 'request', envelope)).toBe(secret);
  await expect(decryptShareDelivery(key, xwingSealedBoxPort, 'other', envelope)).rejects.toThrow();
  await expect(
    decryptShareDelivery(key, xwingSealedBoxPort, 'request', {
      ...envelope,
      origin: 'https://evil.test',
    })
  ).rejects.toThrow();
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
    const key = { xwingPublicKey: c.xwingPublicKey, xwingSeed: c.xwingSeed };
    expect(
      await decryptShareDelivery(key, xwingSealedBoxPort, c.shareRequestId, c.envelope),
      c.name
    ).toBe(c.secret);
    await expect(
      decryptShareDelivery(key, xwingSealedBoxPort, c.callerRetryRequestId, c.envelope),
      `${c.name}:retry-id-rejected`
    ).rejects.toThrow();
  }

  for (const c of vector.invalidCases) {
    const key = { xwingPublicKey: c.xwingPublicKey, xwingSeed: c.xwingSeed };
    await expect(
      decryptShareDelivery(key, xwingSealedBoxPort, c.decryptRequestId, c.envelope),
      c.name
    ).rejects.toThrow();
  }
});
