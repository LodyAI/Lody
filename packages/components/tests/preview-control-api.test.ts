import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PreviewControlIntent } from '@lody/shared';
import { installCloudHttpPort } from '../src/lib/cloud-http-port';
import { mintPreviewControlProof } from '../src/lib/preview-control-api';
import { mintAutomationControlProof } from '../src/lib/automation-control-api';

const intent: PreviewControlIntent = {
  workspaceId: 'workspace',
  machineId: 'machine',
  sessionId: 'session',
  requesterUserId: 'owner',
  runtimeNonce: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  operation: { action: 'status', renewEndpointId: 'endpoint' },
};
const proof = {
  runtimeNonce: intent.runtimeNonce,
  requestId: intent.requestId,
  requestToken: 'signed-operation',
};
const mint = (tok: string | null, i = intent) => mintPreviewControlProof(i, tok);
let uninstall: (() => void) | undefined;
const installAuth = () =>
  (uninstall = installCloudHttpPort({ authBaseUrl: 'https://auth.test', serverBaseUrl: null }));
const stubSigned = (expectedUrl: string, expectedBody: Record<string, unknown>) =>
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    expect(url.href).toBe(expectedUrl);
    const req = new Request(url, init);
    expect(req.headers.get('Authorization')).toBe('Bearer private-session');
    expect(await req.json()).toEqual(expectedBody);
    return Response.json({ requesterUserId: 'owner', requestToken: 'signed-operation' });
  });
const stubOther = () =>
  vi.stubGlobal('fetch', async () =>
    Response.json({ requesterUserId: 'other', requestToken: 't' })
  );

afterEach(() => {
  uninstall?.();
  uninstall = undefined;
  vi.unstubAllGlobals();
});

it('requests an automation proof for the authenticated user and exact operation', async () => {
  installAuth();
  const { createRpcSecretRecipient } = await import('@lody/loro-streams-rpc');
  const responseKey = (await createRpcSecretRecipient()).publicKey;
  const auto = { ...intent, responseKey, operation: { type: 'settings' as const } };
  const { requesterUserId: _u, ...body } = auto;
  stubSigned('https://auth.test/api/session-automation/request-token', body);
  expect(await mintAutomationControlProof(auto, 'private-session')).toEqual(proof);
  stubOther();
  await expect(mintAutomationControlProof(auto, 'private-session')).rejects.toThrow(
    'identity changed'
  );
});

describe('preview control proof minting', () => {
  it('keeps credentials on authenticated HTTP, returns narrow proof, and fails closed', async () => {
    vi.stubGlobal('fetch', () => {
      throw new Error('Unexpected cloud request');
    });
    await expect(mint('session')).rejects.toThrow();
    installAuth();
    const { requesterUserId: _u, ...body } = intent;
    stubSigned('https://auth.test/api/session-preview/request-token', body);
    expect(await mint('private-session')).toEqual(proof);
    await expect(mint(null)).rejects.toThrow('Sign in');
    stubOther();
    await expect(mint('session')).rejects.toThrow('identity changed');
    vi.stubGlobal('fetch', async () => new Response('private diagnostic', { status: 503 }));
    await expect(mint('session')).rejects.toThrow('Preview authorization failed (503)');
  });
});

it('validates simulator intents locally and diagnoses older services without retrying', async () => {
  installAuth();
  const { PreviewControlIntentSchema } = await import('@lody/shared');
  const { createRpcSecretRecipient } = await import('@lody/loro-streams-rpc');
  const responseKey = (await createRpcSecretRecipient()).publicKey;
  const op = {
    action: 'ios-simulator' as const,
    command: { action: 'list' as const },
    responseKey,
  };
  const sim = { ...intent, operation: op };
  const calls: unknown[] = [];
  vi.stubGlobal('fetch', async (_url: URL, init: RequestInit) => {
    const req = JSON.parse(String(init.body));
    expect(PreviewControlIntentSchema.parse({ ...req, requesterUserId: 'owner' })).toEqual(sim);
    calls.push(req);
    return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
  });
  await expect(mint('session', sim)).rejects.toThrow('Update the connected Cloud backend');
  expect(calls).toHaveLength(1);
  await expect(mint('session', { ...sim, runtimeNonce: 'invalid' })).rejects.toThrow();
  expect(calls).toHaveLength(1);
});
