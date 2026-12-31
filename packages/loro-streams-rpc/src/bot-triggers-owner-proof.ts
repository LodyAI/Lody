import { z } from 'zod';
import {
  BotTriggersOwnerProofSchema,
  MachineBotTriggersOperationSchema,
  type BotTriggersOwnerProof,
  type MachineBotTriggersOperation,
  type MachineBotTriggersSealedOperation,
} from '@lody/shared';

const BOT_TRIGGERS_INTENT_DOMAIN = 'lody.bot-triggers.intent.v1\0';
const BOT_TRIGGERS_OWNER_POP_DOMAIN = 'lody.bot-triggers.owner-pop.v1\0';
const MAX_PROOF_TTL_MS = 120_000;
const MAX_GRANT_TTL_MS = 905_000;
const GRANT_REFRESH_LEEWAY_MS = 5_000;
const utf8Encoder = new TextEncoder();

const Base64Url32Schema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/u)
  .refine((value) => bytesToBase64Url(base64UrlToBytes(value)) === value);

const IdentityClaimsSchema = z.object({
  popPublicKey: Base64Url32Schema,
  subjectUserId: z.string().min(1),
  callerDeviceId: z.string().min(1),
  authGeneration: z.string().uuid(),
  expiresAt: z.number().int().positive().safe(),
});

const GrantTokenPayloadSchema = IdentityClaimsSchema.extend({
  workspaceId: z.string().min(1),
});

const AuthorizationVerdictSchema = IdentityClaimsSchema.extend({
  allowed: z.literal(true),
  replyKey: Base64Url32Schema,
}).strict();

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/gu, '+').replace(/_/gu, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToLowerHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export async function computeBotTriggersIntentDigest(
  operation: MachineBotTriggersOperation
): Promise<string> {
  const normalized = MachineBotTriggersOperationSchema.parse(operation);
  const input = utf8Encoder.encode(`${BOT_TRIGGERS_INTENT_DOMAIN}${canonicalJson(normalized)}`);
  const digest = await crypto.subtle.digest('SHA-256', input);
  return `sha256:${bytesToLowerHex(new Uint8Array(digest))}`;
}

export function buildBotTriggersOwnerPopSigningInput(args: {
  readonly workspaceId: string;
  readonly machineId: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly runtimeNonce: string;
  readonly callerDeviceId: string;
  readonly authGeneration: string;
  readonly expiresAt: number;
  readonly intentDigest: string;
}): Uint8Array<ArrayBuffer> {
  const encoded = utf8Encoder.encode(
    `${BOT_TRIGGERS_OWNER_POP_DOMAIN}${JSON.stringify([
      args.workspaceId,
      args.machineId,
      args.sessionId,
      args.requestId,
      args.runtimeNonce,
      args.callerDeviceId,
      args.authGeneration,
      args.expiresAt,
      args.intentDigest,
    ])}`
  );
  const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  copy.set(encoded);
  return copy;
}

export type BotTriggersOwnerProofSignContext = {
  readonly workspaceId: string;
  readonly machineId: string;
  readonly requestId: string;
  readonly runtimeNonce: string;
  readonly operation: MachineBotTriggersOperation;
};

export type BotTriggersOwnerProofSigner = (
  ctx: BotTriggersOwnerProofSignContext
) => Promise<BotTriggersOwnerProof | null>;

type IdentityGrantLease = {
  readonly loginToken: string;
  readonly grantToken: string;
  readonly authGeneration: string;
  readonly expiresAt: number;
};

/**
 * Mints short-lived `/api/rpc/identity` grants bound to a non-extractable in-memory Ed25519
 * device key and signs operation-bound PoP proofs for ordinary Streams `machine/bot-triggers`.
 */
export function createBotTriggersOwnerProofSigner(options: {
  readonly workspaceId: string;
  readonly signal: AbortSignal;
  readonly getLoginToken: () => string | null;
  readonly issueIdentity: (
    input: { readonly workspaceId: string; readonly callerDeviceId: string; readonly popPublicKey: string },
    loginToken: string,
    signal: AbortSignal
  ) => Promise<unknown>;
  readonly now?: () => number;
}): BotTriggersOwnerProofSigner {
  const { workspaceId, signal, getLoginToken, issueIdentity, now = Date.now } = options;
  const callerDeviceId = crypto.randomUUID();
  let keyPairPromise: Promise<{ privateKey: CryptoKey; popPublicKey: string }> | undefined;
  let lease: IdentityGrantLease | undefined;
  let pendingGrant:
    | { readonly loginToken: string; readonly promise: Promise<IdentityGrantLease | null> }
    | undefined;

  signal.addEventListener(
    'abort',
    () => {
      lease = undefined;
      pendingGrant = undefined;
      keyPairPromise = undefined;
    },
    { once: true }
  );

  const ensureKeyPair = () => {
    keyPairPromise ??= (async () => {
      const pair = (await crypto.subtle.generateKey('Ed25519', false, [
        'sign',
        'verify',
      ])) as CryptoKeyPair;
      const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
      return { privateKey: pair.privateKey, popPublicKey: bytesToBase64Url(rawPub) };
    })().catch((error: unknown) => {
      keyPairPromise = undefined;
      throw error;
    });
    return keyPairPromise;
  };

  const issueGrant = async (
    loginToken: string,
    popPublicKey: string
  ): Promise<IdentityGrantLease | null> => {
    const attempt = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    const cancelled = new Promise<null>((resolve) => {
      attempt.addEventListener('abort', () => resolve(null), { once: true });
    });
    const raw = await Promise.race([
      issueIdentity({ workspaceId, callerDeviceId, popPublicKey }, loginToken, attempt).catch(
        () => null
      ),
      cancelled,
    ]);
    if (
      attempt.aborted ||
      !raw ||
      typeof raw !== 'object' ||
      !('callerDeviceId' in raw) ||
      raw.callerDeviceId !== callerDeviceId ||
      !('grantToken' in raw) ||
      !('authGeneration' in raw) ||
      !('expiresAt' in raw) ||
      typeof raw.expiresAt !== 'number' ||
      !Number.isSafeInteger(raw.expiresAt) ||
      raw.expiresAt > now() + MAX_GRANT_TTL_MS ||
      raw.expiresAt <= now() + GRANT_REFRESH_LEEWAY_MS
    ) {
      return null;
    }
    const grantToken = BotTriggersOwnerProofSchema.shape.grantToken.safeParse(raw.grantToken);
    const authGeneration = BotTriggersOwnerProofSchema.shape.authGeneration.safeParse(
      raw.authGeneration
    );
    if (!grantToken.success || !authGeneration.success) return null;
    if (getLoginToken() !== loginToken || signal.aborted) return null;
    const next: IdentityGrantLease = {
      loginToken,
      grantToken: grantToken.data,
      authGeneration: authGeneration.data,
      expiresAt: Math.min(now() + 900_000, raw.expiresAt),
    };
    lease = next;
    return next;
  };

  return async (ctx) => {
    if (signal.aborted || ctx.workspaceId !== workspaceId) return null;
    const loginToken = getLoginToken();
    if (!loginToken) {
      lease = undefined;
      return null;
    }
    if (lease && lease.loginToken !== loginToken) {
      lease = undefined;
    }
    const { privateKey, popPublicKey } = await ensureKeyPair();
    if (!lease || lease.expiresAt <= now() + GRANT_REFRESH_LEEWAY_MS) {
      if (!pendingGrant || pendingGrant.loginToken !== loginToken) {
        const nextPromise = issueGrant(loginToken, popPublicKey).finally(() => {
          if (pendingGrant?.promise === nextPromise) {
            pendingGrant = undefined;
          }
        });
        pendingGrant = { loginToken, promise: nextPromise };
      }
      if (!(await pendingGrant.promise)) return null;
    }
    const activeLease = lease;
    if (!activeLease || activeLease.loginToken !== loginToken || signal.aborted) return null;
    const expiresAt = Math.min(activeLease.expiresAt, now() + MAX_PROOF_TTL_MS);
    if (expiresAt <= now()) return null;
    const intentDigest = await computeBotTriggersIntentDigest(ctx.operation);
    const signingInput = buildBotTriggersOwnerPopSigningInput({
      workspaceId: ctx.workspaceId,
      machineId: ctx.machineId,
      sessionId: ctx.operation.sessionId,
      requestId: ctx.requestId,
      runtimeNonce: ctx.runtimeNonce,
      callerDeviceId,
      authGeneration: activeLease.authGeneration,
      expiresAt,
      intentDigest,
    });
    const sigBytes = new Uint8Array(await crypto.subtle.sign('Ed25519', privateKey, signingInput));
    return BotTriggersOwnerProofSchema.parse({
      callerDeviceId,
      authGeneration: activeLease.authGeneration,
      grantToken: activeLease.grantToken,
      expiresAt,
      popSignature: bytesToBase64Url(sigBytes),
    });
  };
}

export type BotTriggersOwnerAuthorizer = (
  request: {
    workspaceId: string;
    machineId: string;
    sessionId: string;
    ownerSessionId: string;
    sessionOwnerUserId?: string;
    localProjectId?: string;
    callerDeviceId: string;
    authGeneration: string;
    grantToken: string;
  },
  signal: AbortSignal
) => Promise<unknown>;

/**
 * Verifies an ordinary Streams `machine/bot-triggers` owner proof fail-closed:
 * 1. Preflight-checks `grantToken` claims (`workspaceId`, `subjectUserId === expectedOwnerUserId`, expiry).
 * 2. Verifies the Ed25519 `popSignature` over the operation-bound signing input (`requestId`, `runtimeNonce`, `intentDigest`).
 * 3. Confirms online backend attestation via `authorize` (`/api/rpc/authorize-session-read`) and re-checks owner/key bindings.
 */
export async function verifyBotTriggersOwnerProof(args: {
  readonly workspaceId: string;
  readonly machineId: string;
  readonly expectedOwnerUserId: string;
  readonly requestId: string;
  readonly runtimeNonce: string;
  readonly ownerSessionId: string;
  readonly localProjectId?: string;
  readonly operation: MachineBotTriggersSealedOperation;
  readonly authorize: BotTriggersOwnerAuthorizer;
  readonly signal: AbortSignal;
  readonly now?: () => number;
}): Promise<
  | { readonly ok: true; readonly subjectUserId: string }
  | { readonly ok: false; readonly error: string }
> {
  const deny = { ok: false as const, error: 'Only the Bot owner can manage connectors' };
  const now = (args.now ?? Date.now)();
  if (args.signal.aborted) return deny;

  const { ownerProof: proof, sessionId, action } = args.operation;
  if (proof.expiresAt <= now || proof.expiresAt > now + MAX_PROOF_TTL_MS) return deny;

  const match = /^rpc-identity-v1\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]{43}$/u.exec(proof.grantToken);
  if (!match) return deny;

  let token: z.infer<typeof GrantTokenPayloadSchema>;
  try {
    const decoded = new TextDecoder().decode(base64UrlToBytes(match[1]!));
    const parsed = GrantTokenPayloadSchema.safeParse(JSON.parse(decoded));
    if (!parsed.success) return deny;
    token = parsed.data;
  } catch {
    return deny;
  }

  if (
    token.workspaceId !== args.workspaceId ||
    token.callerDeviceId !== proof.callerDeviceId ||
    token.authGeneration !== proof.authGeneration ||
    token.subjectUserId !== args.expectedOwnerUserId ||
    token.expiresAt <= now ||
    token.expiresAt > now + MAX_GRANT_TTL_MS ||
    proof.expiresAt > token.expiresAt
  ) {
    return deny;
  }

  try {
    const sigBytes = base64UrlToBytes(proof.popSignature);
    if (sigBytes.length !== 64 || bytesToBase64Url(sigBytes) !== proof.popSignature) return deny;
    const intentDigest = await computeBotTriggersIntentDigest({ sessionId, action });
    const signingInput = buildBotTriggersOwnerPopSigningInput({
      workspaceId: args.workspaceId,
      machineId: args.machineId,
      sessionId,
      requestId: args.requestId,
      runtimeNonce: args.runtimeNonce,
      callerDeviceId: proof.callerDeviceId,
      authGeneration: proof.authGeneration,
      expiresAt: proof.expiresAt,
      intentDigest,
    });
    const publicKeyBytes = base64UrlToBytes(token.popPublicKey);
    const verifyKey = await crypto.subtle.importKey(
      'raw',
      publicKeyBytes,
      'Ed25519',
      false,
      ['verify']
    );
    const signatureValid = await crypto.subtle.verify('Ed25519', verifyKey, sigBytes, signingInput);
    if (!signatureValid) return deny;
  } catch {
    return deny;
  }

  let rawVerdict: unknown;
  try {
    rawVerdict = await args.authorize(
      {
        workspaceId: args.workspaceId,
        machineId: args.machineId,
        sessionId,
        ownerSessionId: args.ownerSessionId,
        sessionOwnerUserId: args.expectedOwnerUserId,
        ...(args.localProjectId ? { localProjectId: args.localProjectId } : {}),
        callerDeviceId: proof.callerDeviceId,
        authGeneration: proof.authGeneration,
        grantToken: proof.grantToken,
      },
      args.signal
    );
  } catch {
    return deny;
  }
  if (args.signal.aborted) return deny;

  const parsedVerdict = AuthorizationVerdictSchema.safeParse(rawVerdict);
  if (!parsedVerdict.success) return deny;
  const grant = parsedVerdict.data;
  const verifiedAt = (args.now ?? Date.now)();
  if (
    grant.subjectUserId !== args.expectedOwnerUserId ||
    grant.subjectUserId !== token.subjectUserId ||
    grant.callerDeviceId !== proof.callerDeviceId ||
    grant.authGeneration !== proof.authGeneration ||
    grant.popPublicKey !== token.popPublicKey ||
    grant.expiresAt <= verifiedAt ||
    proof.expiresAt <= verifiedAt
  ) {
    return deny;
  }

  return { ok: true, subjectUserId: grant.subjectUserId };
}
