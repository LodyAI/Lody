import { createCipheriv, createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { z } from 'zod';
import type { CloudAccessPort } from '@lody/platform';
import type { SessionId } from '@lody/shared';
import {
  buildCodeCollabV3PopSigningInput,
  CodeCollabV3StreamsRequestEnvelopeSchema,
  CodeCollabV3CommonRoutingFieldsSchema,
  type CodeCollabV3RemoteMethod,
} from '@lody/shared/code-collab-v3';
import {
  computeCodeCollabV3IntentDigest,
  decryptCodeCollabV2RpcPayload,
  isValidPlainStreamsCodeCollabV3ReplyTo,
  type LoroStreamsRpcRequest,
} from '@lody/loro-streams-rpc';
import type { CodeCollabV3Reader } from './v3-reader';

type Authorize = NonNullable<CloudAccessPort['authorizeCollabRead']>;
type Request = Extract<LoroStreamsRpcRequest, { method: CodeCollabV3RemoteMethod }>;
const key = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/u)
  .refine((s) => Buffer.from(s, 'base64url').toString('base64url') === s);
const identity = z.object({
  popPublicKey: key,
  subjectUserId: z.string().min(1),
  callerDeviceId: z.string().min(1),
  authGeneration: z.uuid(),
  expiresAt: z.number().int().positive().safe(),
});
const verdict = identity.extend({ allowed: z.literal(true), replyKey: key }).strict();
type Grant = z.infer<typeof verdict>;

type Target = {
  ownerSessionId: string;
  sessionOwnerUserId?: string;
  localProjectId?: string;
  workspaceRoot: string;
};
type Host = {
  workspaceId: string;
  machineId: string;
  userId: string;
  now: () => number;
  active: () => boolean;
  target: (id: SessionId, rootId: string) => Promise<Target>;
  authorize: Authorize;
  reader: CodeCollabV3Reader;
};

// Each instance belongs to one ordinary workspace, machine and credential lifetime.
// Only the server verdict grants access. The token's public key is a preflight filter.
export function createStreamsReadHost(host: Host) {
  const grants = new Map<string, Grant>();
  const pending = new Map<string, Promise<Grant | null>>();
  const seen = new Map<string, number>();
  const misses: number[] = [];
  async function grantFor(
    cacheKey: string,
    input: Parameters<Authorize>[0],
    claims: z.infer<typeof identity>,
    signal: AbortSignal
  ) {
    const now = host.now();
    const hit = grants.get(cacheKey);
    if (hit && hit.expiresAt > now) return hit;
    const inflight = pending.get(cacheKey);
    if (inflight) return inflight;
    while (misses.length && misses[0]! <= now - 60000) misses.shift();
    if (misses.length >= 120 || pending.size >= 16) return null;
    misses.push(now);
    const work = host.authorize(input, signal).then((raw) => {
      const parsed = verdict.safeParse(raw);
      if (!parsed.success || signal.aborted || !host.active()) return null;
      const grant = parsed.data;
      if (
        grant.subjectUserId !== host.userId ||
        grant.subjectUserId !== claims.subjectUserId ||
        grant.callerDeviceId !== input.callerDeviceId ||
        grant.authGeneration !== input.authGeneration ||
        grant.popPublicKey !== claims.popPublicKey
      )
        return null;
      grant.expiresAt = Math.min(grant.expiresAt, claims.expiresAt, now + 120000);
      if (grant.expiresAt <= host.now()) return null;
      for (const [k, v] of grants) if (v.expiresAt <= host.now()) grants.delete(k);
      if (grants.size >= 512) grants.delete(grants.keys().next().value!);
      grants.set(cacheKey, grant);
      return grant;
    });
    pending.set(cacheKey, work);
    try {
      return await work;
    } finally {
      pending.delete(cacheKey);
    }
  }
  return async (request: Request, signal: AbortSignal) => {
    const { workspaceId, machineId, method, replyTo, id, expiresAt } = request;
    const now = host.now();
    if (
      signal.aborted ||
      !host.active() ||
      workspaceId !== host.workspaceId ||
      machineId !== host.machineId ||
      method === 'code-collab/v3-save' ||
      expiresAt <= now ||
      expiresAt > now + 120000 ||
      !isValidPlainStreamsCodeCollabV3ReplyTo(replyTo, workspaceId, machineId)
    )
      return null;
    const body = CodeCollabV3StreamsRequestEnvelopeSchema.safeParse(
      await decryptCodeCollabV2RpcPayload(request.params)
    );
    if (!body.success) return null;
    const { v3Proof: proof, params } = body.data;
    const { sessionId, rootId } = CodeCollabV3CommonRoutingFieldsSchema.parse(params);
    const ownerSessionId = request.params.ownerSessionId;
    if (
      proof.kind !== 'session-read-pop-v1' ||
      proof.requestId !== id ||
      proof.replyTo !== replyTo ||
      proof.expiresAt !== expiresAt ||
      proof.intentDigest !== (await computeCodeCollabV3IntentDigest(params))
    )
      return null;
    const { callerDeviceId, authGeneration, grantToken, popSignature } = proof;
    const parts = /^rpc-identity-v1\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]{43}$/u.exec(grantToken);
    if (!parts) return null;
    const token = identity
      .extend({ workspaceId: z.string() })
      .parse(JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')));
    if (
      token.workspaceId !== workspaceId ||
      token.callerDeviceId !== callerDeviceId ||
      token.authGeneration !== authGeneration ||
      token.subjectUserId !== host.userId ||
      token.expiresAt <= now ||
      token.expiresAt > now + 900000
    )
      return null;
    const signature = Buffer.from(popSignature, 'base64url');
    if (
      signature.length !== 64 ||
      signature.toString('base64url') !== popSignature ||
      !verify(
        null,
        buildCodeCollabV3PopSigningInput({
          ...proof,
          workspaceId,
          machineId,
          sessionId,
          ownerSessionId,
          method,
        }),
        createPublicKey({
          key: { kty: 'OKP', crv: 'Ed25519', x: token.popPublicKey },
          format: 'jwk',
        }),
        signature
      )
    )
      return null;
    if ((seen.get(id) ?? 0) > now) return null;
    const target = await host.target(sessionId as SessionId, rootId);
    if (target.ownerSessionId !== ownerSessionId) return null;
    const input = {
      workspaceId,
      machineId,
      sessionId,
      ownerSessionId,
      sessionOwnerUserId: target.sessionOwnerUserId,
      localProjectId: target.localProjectId,
      callerDeviceId,
      authGeneration,
      grantToken,
    };
    const principal = createHash('sha256')
      .update(JSON.stringify([input, target.workspaceRoot]))
      .digest('hex');
    const grant = await grantFor(principal, input, token, signal);
    if (!grant) return null;
    const beforeSend = async () => {
      const current = await host.target(sessionId as SessionId, rootId);
      if (
        !host.active() ||
        signal.aborted ||
        host.now() >= Math.min(expiresAt, grant.expiresAt) ||
        JSON.stringify(current) !== JSON.stringify(target)
      )
        throw new Error('permission_denied');
    };
    await beforeSend();
    for (const [key, until] of seen) if (until <= host.now()) seen.delete(key);
    if (seen.has(id) || seen.size >= 4096) return null;
    seen.set(id, expiresAt);
    const payload = await host.reader.run(method, params, principal, target, { remote: true });
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', Buffer.from(grant.replyKey, 'base64url'), iv);
    cipher.setAAD(Buffer.from('lody.rpc.reply.v1\0' + popSignature));
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(payload), 'utf8'),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return {
      result: {
        ...request.params,
        iv: iv.toString('base64url'),
        ciphertext: ciphertext.toString('base64url'),
      },
      beforeSend,
    };
  };
}
