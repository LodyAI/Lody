import { z } from 'zod';
import {
  BotTriggersOwnerProofSchema,
  MachineBotRequestsOperationSchema,
  MachineBotTriggersOperationSchema,
  type BotTriggersOwnerProof,
  type MachineBotRequestsOperation,
  type MachineBotRequestsSealedOperation,
  type MachineBotTriggersOperation,
  type MachineBotTriggersSealedOperation,
} from '@lody/shared';
import { canonicalCodeCollabV3Json } from '@lody/shared/code-collab-v3';

/**
 * Each owner-only Bot method signs under its own domains, so a proof minted for one
 * can never authorize the other.
 */
const PROOF_PURPOSES = {
  'machine/bot-triggers': {
    intentDomain: 'lody.bot-triggers.intent.v1\0',
    ownerPopDomain: 'lody.bot-triggers.owner-pop.v1\0',
    parse: (operation: unknown) => MachineBotTriggersOperationSchema.parse(operation),
    denied: 'Only the Bot owner can manage connectors',
  },
  'machine/bot-requests': {
    intentDomain: 'lody.bot-requests.intent.v1\0',
    ownerPopDomain: 'lody.bot-requests.owner-pop.v1\0',
    parse: (operation: unknown) => MachineBotRequestsOperationSchema.parse(operation),
    denied: 'Only the Bot owner can act on incoming collaboration requests',
  },
} as const;
export type BotOwnerProofMethod = keyof typeof PROOF_PURPOSES;
const MAX_PROOF_TTL_MS = 120_000;
const MAX_GRANT_TTL_MS = 905_000;
const GRANT_REFRESH_LEEWAY_MS = 5_000;
const utf8Encoder = new TextEncoder();

const toBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/gu, '-')
    .replace(/\//gu, '_')
    .replace(/=+$/u, '');

const fromBase64Url = (value: string): Uint8Array<ArrayBuffer> => {
  const padded =
    value.replace(/-/gu, '+').replace(/_/gu, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
};

const toArrayBufferBytes = (text: string): Uint8Array<ArrayBuffer> => {
  const encoded = utf8Encoder.encode(text);
  const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  out.set(encoded);
  return out;
};

const Base64Url32Schema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/u)
  .refine((v) => toBase64Url(fromBase64Url(v)) === v);

const IdentityClaimsSchema = z.object({
  popPublicKey: Base64Url32Schema,
  subjectUserId: z.string().min(1),
  callerDeviceId: z.string().min(1),
  authGeneration: z.string().uuid(),
  expiresAt: z.number().int().positive().safe(),
});

const IdentityIssueResponseSchema = z.object({
  callerDeviceId: z.string().min(1),
  authGeneration: BotTriggersOwnerProofSchema.shape.authGeneration,
  grantToken: BotTriggersOwnerProofSchema.shape.grantToken,
  expiresAt: z.number().int().positive().safe(),
});

const GrantTokenPayloadSchema = IdentityClaimsSchema.extend({ workspaceId: z.string().min(1) });
const AuthorizationVerdictSchema = IdentityClaimsSchema.extend({
  allowed: z.literal(true),
  replyKey: Base64Url32Schema,
}).strict();

export async function computeBotTriggersIntentDigest(
  operation: MachineBotTriggersOperation | MachineBotRequestsOperation,
  method: BotOwnerProofMethod = 'machine/bot-triggers'
): Promise<string> {
  const purpose = PROOF_PURPOSES[method];
  const normalized = purpose.parse(operation);
  const digest = await crypto.subtle.digest(
    'SHA-256',
    toArrayBufferBytes(`${purpose.intentDomain}${canonicalCodeCollabV3Json(normalized)}`)
  );
  return `sha256:${Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')}`;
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
  readonly method?: BotOwnerProofMethod;
}): Uint8Array<ArrayBuffer> {
  return toArrayBufferBytes(
    `${PROOF_PURPOSES[args.method ?? 'machine/bot-triggers'].ownerPopDomain}${JSON.stringify([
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
}

export type BotTriggersOwnerProofSignContext = {
  readonly workspaceId: string;
  readonly machineId: string;
  readonly requestId: string;
  readonly runtimeNonce: string;
} & (
  | {
      readonly method?: 'machine/bot-triggers';
      readonly operation: MachineBotTriggersOperation;
    }
  | { readonly method: 'machine/bot-requests'; readonly operation: MachineBotRequestsOperation }
);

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
 * device key and signs operation-bound PoP proofs for ordinary Streams `machine/bot-triggers`
 * and `machine/bot-requests`.
 */
export function createBotTriggersOwnerProofSigner(options: {
  readonly workspaceId: string;
  readonly signal: AbortSignal;
  readonly getLoginToken: () => string | null;
  readonly issueIdentity: (
    input: {
      readonly workspaceId: string;
      readonly callerDeviceId: string;
      readonly popPublicKey: string;
    },
    loginToken: string,
    signal: AbortSignal
  ) => Promise<unknown>;
  readonly now?: () => number;
}): BotTriggersOwnerProofSigner {
  const { workspaceId, signal, getLoginToken, issueIdentity, now = Date.now } = options;
  const callerDeviceId = crypto.randomUUID();
  let keyPair: Promise<{ privateKey: CryptoKey; popPublicKey: string }> | undefined;
  let lease: IdentityGrantLease | undefined;
  let pending:
    | { readonly loginToken: string; readonly promise: Promise<IdentityGrantLease | null> }
    | undefined;

  signal.addEventListener(
    'abort',
    () => {
      lease = pending = keyPair = undefined;
    },
    { once: true }
  );

  const ensureKeyPair = () =>
    (keyPair ??= (async () => {
      const pair = (await crypto.subtle.generateKey('Ed25519', false, [
        'sign',
        'verify',
      ])) as CryptoKeyPair;
      const popPublicKey = toBase64Url(
        new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
      );
      return { privateKey: pair.privateKey, popPublicKey };
    })().catch((err: unknown) => {
      keyPair = undefined;
      throw err;
    }));

  const issueGrant = async (
    loginToken: string,
    popPublicKey: string
  ): Promise<IdentityGrantLease | null> => {
    const attempt = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    const cancelled = new Promise<null>((r) =>
      attempt.addEventListener('abort', () => r(null), { once: true })
    );
    const raw = await Promise.race([
      issueIdentity({ workspaceId, callerDeviceId, popPublicKey }, loginToken, attempt).catch(
        () => null
      ),
      cancelled,
    ]);
    if (attempt.aborted || getLoginToken() !== loginToken || signal.aborted) return null;
    const parsed = IdentityIssueResponseSchema.safeParse(raw);
    if (
      !parsed.success ||
      parsed.data.callerDeviceId !== callerDeviceId ||
      parsed.data.expiresAt > now() + MAX_GRANT_TTL_MS ||
      parsed.data.expiresAt <= now() + GRANT_REFRESH_LEEWAY_MS
    ) {
      return null;
    }
    lease = {
      loginToken,
      grantToken: parsed.data.grantToken,
      authGeneration: parsed.data.authGeneration,
      expiresAt: Math.min(now() + 900_000, parsed.data.expiresAt),
    };
    return lease;
  };

  return async (ctx) => {
    if (signal.aborted || ctx.workspaceId !== workspaceId) return null;
    const loginToken = getLoginToken();
    if (!loginToken) {
      lease = undefined;
      return null;
    }
    if (lease && lease.loginToken !== loginToken) lease = undefined;
    const { privateKey, popPublicKey } = await ensureKeyPair();
    if (!lease || lease.expiresAt <= now() + GRANT_REFRESH_LEEWAY_MS) {
      if (!pending || pending.loginToken !== loginToken) {
        const promise = issueGrant(loginToken, popPublicKey).finally(() => {
          if (pending?.promise === promise) pending = undefined;
        });
        pending = { loginToken, promise };
      }
      if (!(await pending.promise)) return null;
    }
    if (!lease || lease.loginToken !== loginToken || signal.aborted) return null;
    const expiresAt = Math.min(lease.expiresAt, now() + MAX_PROOF_TTL_MS);
    if (expiresAt <= now()) return null;
    const signingInput = buildBotTriggersOwnerPopSigningInput({
      workspaceId: ctx.workspaceId,
      machineId: ctx.machineId,
      sessionId: ctx.operation.sessionId,
      requestId: ctx.requestId,
      runtimeNonce: ctx.runtimeNonce,
      callerDeviceId,
      authGeneration: lease.authGeneration,
      expiresAt,
      intentDigest: await computeBotTriggersIntentDigest(ctx.operation, ctx.method),
      method: ctx.method,
    });
    const sigBytes = new Uint8Array(await crypto.subtle.sign('Ed25519', privateKey, signingInput));
    return BotTriggersOwnerProofSchema.parse({
      callerDeviceId,
      authGeneration: lease.authGeneration,
      grantToken: lease.grantToken,
      expiresAt,
      popSignature: toBase64Url(sigBytes),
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
 * 1. Preflights `grantToken` claims (`workspaceId`, `subjectUserId === expectedOwnerUserId`, expiry).
 * 2. Verifies the Ed25519 `popSignature` over the operation-bound input (`requestId`, `runtimeNonce`, `intentDigest`).
 * 3. Confirms online backend attestation via `authorize` (`/api/rpc/authorize-session-read`) and re-checks bindings.
 */
export async function verifyBotTriggersOwnerProof(args: {
  readonly workspaceId: string;
  readonly machineId: string;
  readonly expectedOwnerUserId: string;
  readonly requestId: string;
  readonly runtimeNonce: string;
  readonly ownerSessionId: string;
  readonly localProjectId?: string;
  readonly method?: BotOwnerProofMethod;
  readonly operation: MachineBotTriggersSealedOperation | MachineBotRequestsSealedOperation;
  readonly authorize: BotTriggersOwnerAuthorizer;
  readonly signal: AbortSignal;
  readonly now?: () => number;
}): Promise<
  | { readonly ok: true; readonly subjectUserId: string }
  | { readonly ok: false; readonly error: string }
> {
  const method = args.method ?? 'machine/bot-triggers';
  const deny = { ok: false as const, error: PROOF_PURPOSES[method].denied };
  const now = (args.now ?? Date.now)();
  if (args.signal.aborted) return deny;

  const { ownerProof: proof, sessionId, action } = args.operation;
  if (proof.expiresAt <= now || proof.expiresAt > now + MAX_PROOF_TTL_MS) return deny;

  const match = /^rpc-identity-v1\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]{43}$/u.exec(proof.grantToken);
  if (!match) return deny;

  let token: z.infer<typeof GrantTokenPayloadSchema>;
  try {
    const parsed = GrantTokenPayloadSchema.safeParse(
      JSON.parse(new TextDecoder().decode(fromBase64Url(match[1]!)))
    );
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
    const sigBytes = fromBase64Url(proof.popSignature);
    if (sigBytes.length !== 64 || toBase64Url(sigBytes) !== proof.popSignature) return deny;
    const signingInput = buildBotTriggersOwnerPopSigningInput({
      workspaceId: args.workspaceId,
      machineId: args.machineId,
      sessionId,
      requestId: args.requestId,
      runtimeNonce: args.runtimeNonce,
      callerDeviceId: proof.callerDeviceId,
      authGeneration: proof.authGeneration,
      expiresAt: proof.expiresAt,
      intentDigest: await computeBotTriggersIntentDigest(
        { sessionId, action } as MachineBotTriggersOperation | MachineBotRequestsOperation,
        method
      ),
      method,
    });
    const verifyKey = await crypto.subtle.importKey(
      'raw',
      fromBase64Url(token.popPublicKey),
      'Ed25519',
      false,
      ['verify']
    );
    if (!(await crypto.subtle.verify('Ed25519', verifyKey, sigBytes, signingInput))) return deny;
  } catch {
    return deny;
  }

  const rawVerdict = await args
    .authorize(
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
    )
    .catch(() => null);
  if (args.signal.aborted) return deny;

  const parsedVerdict = AuthorizationVerdictSchema.safeParse(rawVerdict);
  if (!parsedVerdict.success) return deny;
  const grant = parsedVerdict.data;
  const verifiedAt = (args.now ?? Date.now)();
  if (
    grant.subjectUserId !== args.expectedOwnerUserId ||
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
