import { describe, expect, it } from 'vitest';
import type { BotId, SessionId } from '@lody/shared';
import {
  createBotOwnerProofSigner,
  verifyBotOwnerProof,
  type BotOwnerSealedCall,
} from '../src/bot-owner-proof';

const NOW = 1_000_000;
const base64Url = (text: string): string =>
  btoa(text).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');

const operation = {
  sessionId: 'home' as SessionId,
  action: {
    kind: 'reject' as const,
    toBotId: 'bot:primary:ws:alice' as BotId,
    requestId: 'req-1',
  },
};

async function setup(subjectUserId = 'alice') {
  let identity: Record<string, unknown> = {};
  const sign = createBotOwnerProofSigner({
    workspaceId: 'ws',
    signal: new AbortController().signal,
    getLoginToken: () => 'login',
    now: () => NOW,
    issueIdentity: async ({ callerDeviceId, popPublicKey }) => {
      identity = {
        popPublicKey,
        subjectUserId,
        callerDeviceId,
        authGeneration: '3f0c6a52-6a3f-4c0e-9d0e-0b7f6f1d2c3a',
        expiresAt: NOW + 600_000,
      };
      const payload = base64Url(JSON.stringify({ ...identity, workspaceId: 'ws' }));
      return {
        callerDeviceId,
        authGeneration: identity.authGeneration,
        grantToken: `rpc-identity-v1.${payload}.${'A'.repeat(43)}`,
        expiresAt: identity.expiresAt,
      };
    },
  });
  const ownerProof = await sign({
    workspaceId: 'ws',
    machineId: 'host',
    requestId: 'rpc-1',
    runtimeNonce: 'nonce',
    method: 'machine/bot-requests',
    operation,
  });
  if (!ownerProof) throw new Error('expected an owner proof');
  const verify = (
    overrides: { method?: BotOwnerSealedCall['method']; requestId?: string; reqId?: string } = {}
  ) =>
    verifyBotOwnerProof({
      workspaceId: 'ws',
      machineId: 'host',
      expectedOwnerUserId: 'alice',
      requestId: overrides.requestId ?? 'rpc-1',
      runtimeNonce: 'nonce',
      ownerSessionId: 'home',
      ...({
        method: overrides.method ?? 'machine/bot-requests',
        operation: {
          ...operation,
          action: { ...operation.action, requestId: overrides.reqId ?? 'req-1' },
          ownerProof,
        },
      } as BotOwnerSealedCall),
      authorize: async () => ({ ...identity, allowed: true, replyKey: identity.popPublicKey }),
      signal: new AbortController().signal,
      now: () => NOW,
    });
  return { verify };
}

describe('Bot owner proofs', () => {
  it('admits the owner for exactly the decision that was signed', async () => {
    const { verify } = await setup();
    await expect(verify()).resolves.toEqual({ ok: true, subjectUserId: 'alice' });
    await expect(verify({ reqId: 'req-2' })).resolves.toMatchObject({ ok: false });
    await expect(verify({ requestId: 'rpc-2' })).resolves.toMatchObject({ ok: false });
  });

  it('never lets a proof for one Bot method authorize the other', async () => {
    const { verify } = await setup();
    await expect(verify({ method: 'machine/bot-triggers' })).resolves.toMatchObject({ ok: false });
  });

  it('refuses another member of the workspace', async () => {
    const { verify } = await setup('bob');
    await expect(verify()).resolves.toEqual({
      ok: false,
      error: 'Only the Bot owner can act on incoming collaboration requests',
    });
  });
});
