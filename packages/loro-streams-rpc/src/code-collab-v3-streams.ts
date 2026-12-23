import { deriveCodeCollabV2ContentKeyId } from '@lody/shared';
import {
  CODE_COLLAB_V3_MAX_MESSAGE_BYTES,
  CodeCollabV3ErrorResponseSchema,
  CodeCollabV3SessionIdSchema,
  CodeCollabV3StreamsRequestProofSchema,
  CodeCollabV3TrustedRemoteContextSchema,
  buildCodeCollabV3PopSigningInput,
  canonicalCodeCollabV3Json,
  codeCollabV3Utf8ByteLength,
  isCodeCollabV3RemoteMethod,
  resolveSupportedCodeCollabV3StreamsCapabilities,
  type CodeCollabV3DiffReadRequest,
  type CodeCollabV3DiffReadResponse,
  type CodeCollabV3DiffRequest,
  type CodeCollabV3DiffResponse,
  type CodeCollabV3ErrorResponse,
  type CodeCollabV3QueryRequest,
  type CodeCollabV3QueryResponse,
  type CodeCollabV3ReadRequest,
  type CodeCollabV3ReadResponse,
  type CodeCollabV3RemoteMethod,
  type CodeCollabV3SaveRequest,
  type CodeCollabV3StreamsAuthKind,
  type CodeCollabV3StreamsCapabilities,
  type CodeCollabV3StreamsRequestProof,
  type CodeCollabV3TrustedRemoteContext,
} from '@lody/shared/code-collab-v3';

const JSON_RPC_VERSION = '2.0';
const utf8Encoder = new TextEncoder();

const DEFAULT_REMOTE_ACCEPT_ENCODINGS = ['raw', 'gzip'] as const;

const V3_DIFF_BODY_FIELDS = new Set([
  'path',
  'paths',
  'focusPath',
  'comparisonId',
  'inlineBudgetBytes',
  'knownKeys',
  'acceptEncodings',
]);

function bytesToBase64Url(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url');
  }
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.byteLength, i + 0x8000)));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function bytesToLowerHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function skipJsonWs(bytes: Uint8Array, start: number): number {
  let i = start;
  while (i < bytes.length) {
    const b = bytes[i];
    if (b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0a) {
      i += 1;
    } else {
      break;
    }
  }
  return i;
}

function scanJsonValueEnd(bytes: Uint8Array, start: number): number | null {
  if (start >= bytes.length) return null;
  const first = bytes[start];
  if (first === 0x7b || first === 0x5b) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < bytes.length; i += 1) {
      const b = bytes[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (b === 0x5c) {
          escaped = true;
        } else if (b === 0x22) {
          inString = false;
        }
      } else if (b === 0x22) {
        inString = true;
      } else if (b === 0x7b || b === 0x5b) {
        depth += 1;
      } else if (b === 0x7d || b === 0x5d) {
        depth -= 1;
        if (depth === 0) return i + 1;
        if (depth < 0) return null;
      }
    }
    return null;
  }
  if (first === 0x22) {
    let escaped = false;
    for (let i = start + 1; i < bytes.length; i += 1) {
      const b = bytes[i];
      if (escaped) {
        escaped = false;
      } else if (b === 0x5c) {
        escaped = true;
      } else if (b === 0x22) {
        return i + 1;
      }
    }
    return null;
  }
  let i = start;
  while (i < bytes.length) {
    const b = bytes[i];
    if (
      b === 0x20 ||
      b === 0x09 ||
      b === 0x0d ||
      b === 0x0a ||
      b === 0x2c ||
      b === 0x5d ||
      b === 0x7d
    ) {
      break;
    }
    i += 1;
  }
  return i > start ? i : null;
}

export function splitTopLevelJsonItemByteLengths(bytes: Uint8Array): number[] | null {
  const start = skipJsonWs(bytes, 0);
  if (start >= bytes.length) return [];
  const first = bytes[start];
  if (first === 0x7b) {
    const end = scanJsonValueEnd(bytes, start);
    if (end === null) return null;
    const trailing = skipJsonWs(bytes, end);
    if (trailing !== bytes.length) return null;
    return [end - start];
  }
  if (first === 0x5b) {
    const lengths: number[] = [];
    let i = skipJsonWs(bytes, start + 1);
    if (i < bytes.length && bytes[i] === 0x5d) {
      const trailing = skipJsonWs(bytes, i + 1);
      return trailing === bytes.length ? lengths : null;
    }
    while (i < bytes.length) {
      const elemStart = skipJsonWs(bytes, i);
      const elemEnd = scanJsonValueEnd(bytes, elemStart);
      if (elemEnd === null) return null;
      lengths.push(elemEnd - elemStart);
      i = skipJsonWs(bytes, elemEnd);
      if (i >= bytes.length) return null;
      if (bytes[i] === 0x2c) {
        i += 1;
      } else if (bytes[i] === 0x5d) {
        const trailing = skipJsonWs(bytes, i + 1);
        return trailing === bytes.length ? lengths : null;
      } else {
        return null;
      }
    }
    return null;
  }
  return null;
}

export async function computeCodeCollabV3IntentDigest(params: unknown): Promise<string> {
  const canonical = canonicalCodeCollabV3Json(params);
  const input = utf8Encoder.encode(`lody.code-collab-v3.intent.v1\0${canonical}`);
  const digest = await crypto.subtle.digest('SHA-256', input);
  return `sha256:${bytesToLowerHex(new Uint8Array(digest))}`;
}

export type CodeCollabV3StreamsProofSignContext = {
  /** Local callback only. The key never becomes a field of the wire proof. */
  readonly bindReplyKey?: (key: CryptoKey) => void;
  /** Seal all save fields before signing. Only the per-request encryption key leaves the signer. */
  readonly sealSave?: (key: CryptoKey) => Promise<string>;
  readonly method: CodeCollabV3RemoteMethod;
  readonly requiredKind: CodeCollabV3StreamsAuthKind;
  readonly workspaceId: string;
  readonly machineId: string;
  readonly sessionId: string;
  readonly ownerSessionId: string;
  readonly requestId: string;
  readonly replyTo: string;
  readonly expiresAt: number;
  readonly intentDigest: string;
};

export type CodeCollabV3StreamsProofSigner = (
  ctx: CodeCollabV3StreamsProofSignContext
) => Promise<CodeCollabV3StreamsRequestProof | null>;

/**
 * Short-lived backend-issued grant attested to the caller device's Ed25519 public key.
 * `grantToken` alone is NOT usable as a bearer token because every request also requires
 * a fresh Ed25519 `popSignature` from the device's private key.
 */
export type CodeCollabV3StreamsGrantLease = {
  readonly replyRootKey: CryptoKey;
  readonly kind: CodeCollabV3StreamsAuthKind;
  readonly authGeneration: string;
  readonly grantToken: string;
  readonly expiresAt: number;
};

export type CodeCollabV3ReadIdentity = {
  readonly workspaceId: string;
  readonly callerDeviceId: string;
  readonly popPublicKey: string;
};

type CodeCollabV3IdentityOptions = {
  readonly workspaceId: string;
  readonly signal: AbortSignal;
  readonly issueIdentity: (
    input: CodeCollabV3ReadIdentity,
    signal: AbortSignal
  ) => Promise<unknown>;
  readonly onGeneration: (generation: string) => void;
  readonly now?: () => number;
};

/** One instance per admitted workspace and login. Only public device material goes to
 * the issuer. Neither a session nor a machine belongs in this identity cache. */
export function createEd25519CodeCollabV3ReadProofSigner(options: CodeCollabV3IdentityOptions) {
  return createEd25519CodeCollabV3IdentityProofSigner({ ...options, allowSave: false });
}

export function createEd25519CodeCollabV3IdentityProofSigner({
  allowSave,
  workspaceId,
  signal,
  issueIdentity,
  onGeneration,
  now = Date.now,
}: CodeCollabV3IdentityOptions & { readonly allowSave: boolean }): CodeCollabV3StreamsProofSigner {
  const callerDeviceId = crypto.randomUUID();
  let lease: CodeCollabV3StreamsGrantLease | undefined;
  let pending: Promise<CodeCollabV3StreamsGrantLease | null> | undefined;
  let device: Promise<CodeCollabV3StreamsProofSigner> | undefined;
  signal.addEventListener(
    'abort',
    () => {
      lease = pending = device = undefined;
    },
    { once: true }
  );

  async function issue(popPublicKey: string): Promise<CodeCollabV3StreamsGrantLease | null> {
    const localDeadline = now() + 900_000;
    const attempt = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    const cancelled = new Promise<null>((resolve) => {
      attempt.addEventListener('abort', () => resolve(null), { once: true });
    });
    const grant = await Promise.race([
      issueIdentity({ workspaceId, callerDeviceId, popPublicKey }, attempt),
      cancelled,
    ]);
    if (
      attempt.aborted ||
      !grant ||
      typeof grant !== 'object' ||
      !('callerDeviceId' in grant) ||
      grant.callerDeviceId !== callerDeviceId ||
      !('replyRootKey' in grant) ||
      typeof grant.replyRootKey !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/u.test(grant.replyRootKey) ||
      !('authGeneration' in grant) ||
      !('grantToken' in grant) ||
      !('expiresAt' in grant) ||
      typeof grant.expiresAt !== 'number' ||
      !Number.isSafeInteger(grant.expiresAt) ||
      grant.replyRootKey === grant.grantToken ||
      grant.replyRootKey === grant.authGeneration ||
      grant.expiresAt > now() + 905_000 ||
      grant.expiresAt <= now() + 5_000
    )
      return null;
    const token = CodeCollabV3StreamsRequestProofSchema.shape.grantToken.safeParse(
      grant.grantToken
    );
    const generation = CodeCollabV3StreamsRequestProofSchema.shape.authGeneration.safeParse(
      grant.authGeneration
    );
    if (!token.success || !generation.success || generation.data !== grant.authGeneration)
      return null;
    const rawKey = Uint8Array.from(
      atob(grant.replyRootKey.replace(/-/g, '+').replace(/_/g, '/') + '='),
      (c) => c.charCodeAt(0)
    );
    if (bytesToBase64Url(rawKey) !== grant.replyRootKey) return null;
    const replyRootKey = await crypto.subtle.importKey(
      'raw',
      rawKey,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    if (attempt.aborted) return null;
    lease = {
      replyRootKey,
      kind: 'session-read-pop-v1',
      grantToken: token.data,
      authGeneration: generation.data,
      expiresAt: Math.min(localDeadline, grant.expiresAt),
    };
    onGeneration(lease.authGeneration);
    return lease;
  }
  async function prepareDevice() {
    const key = (await crypto.subtle.generateKey('Ed25519', false, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const popPublicKey = bytesToBase64Url(
      new Uint8Array(await crypto.subtle.exportKey('raw', key.publicKey))
    );
    return createEd25519CodeCollabV3ProofSigner({
      callerDeviceId,
      privateKey: key.privateKey,
      getGrant: async (ctx) => {
        if (signal.aborted || ctx.expiresAt <= now()) return null;
        if (!lease || lease.expiresAt <= now() + 5_000) {
          pending ??= issue(popPublicKey).finally(() => {
            pending = undefined;
          });
          if (!(await pending)) return null;
        }
        // The cached identity proves device ownership only. Host checks access separately.
        return lease ? { ...lease, kind: ctx.requiredKind } : null;
      },
      isCurrent: (ctx, grant) =>
        !signal.aborted &&
        lease?.replyRootKey === grant.replyRootKey &&
        now() < Math.min(ctx.expiresAt, grant.expiresAt),
    });
  }
  return async (ctx) => {
    if (
      signal.aborted ||
      ctx.workspaceId !== workspaceId ||
      (ctx.method === 'code-collab/v3-save'
        ? !allowSave || ctx.requiredKind !== 'machine-write-pop-v1' || !ctx.sealSave
        : ctx.requiredKind !== 'session-read-pop-v1') ||
      !Number.isSafeInteger(ctx.expiresAt) ||
      ctx.expiresAt <= now() ||
      !isCodeCollabV3RemoteMethod(ctx.method) ||
      [workspaceId, ctx.machineId, ctx.sessionId, ctx.ownerSessionId].some((id) => {
        const parsed = CodeCollabV3SessionIdSchema.safeParse(id);
        return !parsed.success || parsed.data !== id;
      })
    )
      return null;
    const request = { ...ctx };
    device ??= prepareDevice().catch((error: unknown) => {
      device = undefined;
      throw error;
    });
    return (await device)(request);
  };
}

export function createEd25519CodeCollabV3ProofSigner(options: {
  readonly callerDeviceId: string;
  readonly privateKey: CryptoKey;
  readonly isCurrent?: (
    ctx: CodeCollabV3StreamsProofSignContext,
    grant: CodeCollabV3StreamsGrantLease
  ) => boolean;
  readonly getGrant: (
    ctx: CodeCollabV3StreamsProofSignContext
  ) => Promise<CodeCollabV3StreamsGrantLease | null>;
}): CodeCollabV3StreamsProofSigner {
  return async (ctx) => {
    const grant = await options.getGrant(ctx);
    if (!grant || options.isCurrent?.(ctx, grant) === false) return null;
    if (ctx.requiredKind === 'machine-write-pop-v1' && grant.kind !== 'machine-write-pop-v1') {
      return null;
    }
    const keyBytes = await crypto.subtle.sign(
      'HMAC',
      grant.replyRootKey,
      utf8Encoder.encode(`lody.rpc.machine.v1\0${ctx.machineId}`)
    );
    let intentDigest = ctx.intentDigest;
    if (ctx.method === 'code-collab/v3-save') {
      if (!ctx.sealSave || grant.kind !== 'machine-write-pop-v1' || ctx.requiredKind !== grant.kind)
        return null;
      const kdf = await crypto.subtle.importKey(
        'raw',
        keyBytes,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
      );
      const saveKey = await crypto.subtle.sign(
        'HMAC',
        kdf,
        utf8Encoder.encode(`lody.rpc.machine.save.v1\0${ctx.requestId}`)
      );
      intentDigest = await ctx.sealSave(
        await crypto.subtle.importKey('raw', saveKey, 'AES-GCM', false, ['encrypt'])
      );
    }
    const signingInput = buildCodeCollabV3PopSigningInput({
      kind: grant.kind,
      callerDeviceId: options.callerDeviceId,
      workspaceId: ctx.workspaceId,
      machineId: ctx.machineId,
      sessionId: ctx.sessionId,
      ownerSessionId: ctx.ownerSessionId,
      authGeneration: grant.authGeneration,
      requestId: ctx.requestId,
      method: ctx.method,
      replyTo: ctx.replyTo,
      expiresAt: ctx.expiresAt,
      intentDigest,
    });
    const sigBuf = await crypto.subtle.sign(
      'Ed25519',
      options.privateKey,
      signingInput.buffer.slice(
        signingInput.byteOffset,
        signingInput.byteOffset + signingInput.byteLength
      ) as ArrayBuffer
    );
    if (options.isCurrent?.(ctx, grant) === false) return null;
    const proof: CodeCollabV3StreamsRequestProof = {
      version: 1,
      kind: grant.kind,
      callerDeviceId: options.callerDeviceId,
      authGeneration: grant.authGeneration,
      requestId: ctx.requestId,
      replyTo: ctx.replyTo,
      expiresAt: ctx.expiresAt,
      intentDigest,
      grantToken: grant.grantToken,
      popSignature: bytesToBase64Url(new Uint8Array(sigBuf)),
    };
    const parsed = CodeCollabV3StreamsRequestProofSchema.safeParse(proof);
    if (!parsed.success) return null;
    if (ctx.bindReplyKey) {
      const replyKey = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, [
        'decrypt',
      ]);
      if (options.isCurrent?.(ctx, grant) === false) return null;
      ctx.bindReplyKey(replyKey);
    }
    return parsed.data;
  };
}

export function isValidPlainStreamsCodeCollabV3ReplyTo(
  replyTo: string,
  workspaceId: string,
  machineId: string
): boolean {
  const prefix = `${workspaceId}:rpc:res:`;
  if (!replyTo.startsWith(prefix)) return false;
  const rest = replyTo.slice(prefix.length);
  if (!rest) return false;
  const parts = rest.split(':');
  let nonce: string;
  if (parts.length === 1) {
    nonce = parts[0]!;
  } else if (parts.length === 2 && parts[0] === machineId) {
    nonce = parts[1]!;
  } else {
    return false;
  }
  return nonce.length >= 1 && nonce.length <= 128 && /^[A-Za-z0-9_-]+$/u.test(nonce);
}

/**
 * Computes exact plain-Streams `code-collab-v2-content-envelope` request byte length
 * `H + floor(((P + 16) * 4 + 2) / 3)` before sealing (specs/code-collab-v3.md §2).
 */
export function createPlainStreamsCodeCollabV3RequestMeasurer(args: {
  readonly id: string;
  readonly method: CodeCollabV3RemoteMethod;
  readonly rpcVersion: string;
  readonly workspaceId: string;
  readonly machineId: string;
  readonly sentAt: number;
  readonly expiresAt: number;
  readonly replyTo: string;
  readonly ownerSessionId: string;
}): (innerPayload: {
  readonly v3Proof: CodeCollabV3StreamsRequestProof;
  readonly params: unknown;
}) => number {
  const normalizedOwner = args.ownerSessionId.trim();
  const keyId = deriveCodeCollabV2ContentKeyId(normalizedOwner);
  const fixedEnvelopeBytes = codeCollabV3Utf8ByteLength(
    JSON.stringify({
      jsonrpc: JSON_RPC_VERSION,
      id: args.id,
      method: args.method,
      rpcVersion: args.rpcVersion,
      workspaceId: args.workspaceId,
      machineId: args.machineId,
      replyTo: args.replyTo,
      sentAt: args.sentAt,
      expiresAt: args.expiresAt,
      params: {
        type: 'code-collab-v2-content-envelope',
        keyVersion: 1,
        algorithm: 'AES-256-GCM',
        ownerSessionId: normalizedOwner,
        keyId,
        iv: '0'.repeat(16),
        ciphertext: '',
      },
    })
  );
  return (innerPayload): number => {
    const plaintextBytes = codeCollabV3Utf8ByteLength(JSON.stringify(innerPayload));
    const ciphertextBytes = plaintextBytes + 16;
    const base64UrlChars = Math.floor((ciphertextBytes * 4 + 2) / 3);
    return fixedEnvelopeBytes + base64UrlChars;
  };
}

export type PlainStreamsCodeCollabV3RpcClientLike = {
  requestCodeCollabV3Query: (options: {
    readonly params: CodeCollabV3QueryRequest;
    readonly ownerSessionId?: string;
    readonly signProof: CodeCollabV3StreamsProofSigner;
    readonly timeoutMs?: number;
  }) => Promise<CodeCollabV3QueryResponse | null>;
  requestCodeCollabV3Read: (options: {
    readonly params: CodeCollabV3ReadRequest;
    readonly ownerSessionId?: string;
    readonly signProof: CodeCollabV3StreamsProofSigner;
    readonly timeoutMs?: number;
  }) => Promise<CodeCollabV3ReadResponse | null>;
  requestCodeCollabV3Diff: (options: {
    readonly params: CodeCollabV3DiffRequest;
    readonly ownerSessionId?: string;
    readonly signProof: CodeCollabV3StreamsProofSigner;
    readonly timeoutMs?: number;
  }) => Promise<CodeCollabV3DiffResponse | null>;
  requestCodeCollabV3DiffRead: (options: {
    readonly params: CodeCollabV3DiffReadRequest;
    readonly ownerSessionId?: string;
    readonly signProof: CodeCollabV3StreamsProofSigner;
    readonly timeoutMs?: number;
  }) => Promise<CodeCollabV3DiffReadResponse | null>;
  requestCodeCollabV3Remote: (options: {
    readonly method: CodeCollabV3RemoteMethod;
    readonly params: Record<string, unknown>;
    readonly isRevoked?: () => boolean;
    readonly ownerSessionId?: string;
    readonly signProof: CodeCollabV3StreamsProofSigner;
    readonly timeoutMs?: number;
  }) => Promise<unknown>;
};

export type PlainStreamsCodeCollabV3TransportOptions = {
  readonly client: PlainStreamsCodeCollabV3RpcClientLike;
  readonly ownerSessionId: string;
  /**
   * Returns the trusted remote `{ hostInstance, capabilityGeneration, capabilities }`
   * obtained from a verified target snapshot. Never sends local `code-collab/v3-context`
   * over plain Streams.
   */
  readonly getTrustedRemoteContext: () =>
    | CodeCollabV3TrustedRemoteContext
    | null
    | Promise<CodeCollabV3TrustedRemoteContext | null>;
  readonly signProof: CodeCollabV3StreamsProofSigner;
  readonly allowSave?: boolean;
  readonly isRevoked?: () => boolean;
  readonly onContextMismatch?: () => void | Promise<void>;
  readonly defaultTimeoutMs?: number;
};

type OmitContext<T> = T extends unknown ? Omit<T, 'hostInstance' | 'capabilityGeneration'> : never;

export type PlainStreamsCodeCollabV3Transport = {
  readonly getSupportedCapabilities: () => Promise<CodeCollabV3StreamsCapabilities | null>;
  readonly query: (
    params: OmitContext<CodeCollabV3QueryRequest>,
    options?: { readonly timeoutMs?: number }
  ) => Promise<CodeCollabV3QueryResponse | null>;
  readonly diff: (
    params: OmitContext<CodeCollabV3DiffRequest>,
    options?: { readonly timeoutMs?: number }
  ) => Promise<CodeCollabV3DiffResponse | null>;
  readonly read: (
    params: OmitContext<CodeCollabV3ReadRequest>,
    options?: { readonly timeoutMs?: number }
  ) => Promise<CodeCollabV3ReadResponse | null>;
  readonly diffRead: (
    params: OmitContext<CodeCollabV3DiffReadRequest>,
    options?: { readonly timeoutMs?: number }
  ) => Promise<CodeCollabV3DiffReadResponse | null>;
  readonly save: (
    params: OmitContext<CodeCollabV3SaveRequest>,
    options?: { readonly timeoutMs?: number }
  ) => Promise<unknown>;
};

function admittedStreamsCapabilities(
  allowSave: boolean | undefined,
  caps: CodeCollabV3StreamsCapabilities
): CodeCollabV3StreamsCapabilities {
  if (allowSave === true) return caps;
  const { codeCollabV3StreamsSave: _omitSave, ...readOnly } = caps;
  return readOnly;
}

function capabilitySatisfiesRequest(
  caps: CodeCollabV3StreamsCapabilities,
  method: CodeCollabV3RemoteMethod,
  params: Record<string, unknown>
): boolean {
  switch (method) {
    case 'code-collab/v3-query':
      if (params.kind === 'file') {
        return caps.codeCollabV3StreamsFiles === 1;
      }
      return caps.codeCollabV3StreamsBrowse === 1 || caps.codeCollabV3StreamsFiles === 1;
    case 'code-collab/v3-diff':
      for (const key of Object.keys(params)) {
        if (V3_DIFF_BODY_FIELDS.has(key)) {
          return caps.codeCollabV3StreamsDiff === 1;
        }
      }
      return caps.codeCollabV3StreamsDiffList === 1 || caps.codeCollabV3StreamsDiff === 1;
    case 'code-collab/v3-read':
      return caps.codeCollabV3StreamsFiles === 1;
    case 'code-collab/v3-diff-read':
      return caps.codeCollabV3StreamsDiff === 1;
    case 'code-collab/v3-save':
      return caps.codeCollabV3StreamsSave === 1 && caps.codeCollabV3StreamsFiles === 1;
  }
}

export function createPlainStreamsCodeCollabV3Transport(
  options: PlainStreamsCodeCollabV3TransportOptions
): PlainStreamsCodeCollabV3Transport {
  const resolveVerifiedContext = async (): Promise<CodeCollabV3TrustedRemoteContext | null> => {
    const raw = await options.getTrustedRemoteContext();
    if (!raw) return null;
    const parsed = CodeCollabV3TrustedRemoteContextSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  };

  const runMethod = async <TResp>(
    method: CodeCollabV3RemoteMethod,
    rawParams: Record<string, unknown>,
    hasCursor: boolean,
    invoke: (ctx: CodeCollabV3TrustedRemoteContext) => Promise<TResp | null>
  ): Promise<TResp | CodeCollabV3ErrorResponse | null> => {
    if (!isCodeCollabV3RemoteMethod(method)) {
      return { status: 'error', code: 'invalid_request' };
    }
    if ('deltaFrom' in rawParams || 'responseFormat' in rawParams) {
      return { status: 'error', code: 'invalid_request' };
    }
    if (options.isRevoked?.()) {
      return { status: 'error', code: 'permission_denied' };
    }

    let currentCtx = await resolveVerifiedContext();
    if (!currentCtx) {
      return null;
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const caps = admittedStreamsCapabilities(
        options.allowSave,
        resolveSupportedCodeCollabV3StreamsCapabilities(currentCtx.capabilities)
      );
      if (!capabilitySatisfiesRequest(caps, method, rawParams)) {
        return null;
      }
      if (options.isRevoked?.()) {
        return { status: 'error', code: 'permission_denied' };
      }

      const result = await invoke(currentCtx);
      if (options.isRevoked?.()) {
        return { status: 'error', code: 'permission_denied' };
      }
      if (result === null) {
        return { status: 'error', code: 'unavailable', retryable: true };
      }

      const error = CodeCollabV3ErrorResponseSchema.safeParse(result);
      if (error.success && error.data.code === 'context_mismatch') {
        await options.onContextMismatch?.();
        if (
          attempt === 0 &&
          !hasCursor &&
          (method === 'code-collab/v3-query' || method === 'code-collab/v3-diff') &&
          !['ifRevision', 'seekCursor', 'comparisonId', 'knownDigest'].some(
            (key) => rawParams[key] !== undefined
          )
        ) {
          const next = await resolveVerifiedContext();
          if (
            next &&
            (currentCtx.hostInstance !== next.hostInstance ||
              currentCtx.capabilityGeneration !== next.capabilityGeneration)
          ) {
            currentCtx = next;
            continue;
          }
        }
        return { status: 'error', code: 'context_mismatch' };
      }
      return result;
    }
    return { status: 'error', code: 'unavailable' };
  };

  return {
    getSupportedCapabilities: async () => {
      const ctx = await resolveVerifiedContext();
      if (!ctx) return null;
      return admittedStreamsCapabilities(
        options.allowSave,
        resolveSupportedCodeCollabV3StreamsCapabilities(ctx.capabilities)
      );
    },

    query: async (params, callOptions) =>
      (await runMethod(
        'code-collab/v3-query',
        params as Record<string, unknown>,
        'cursor' in params && params.cursor !== undefined,
        async (ctx) => {
          const withDefaults =
            params.kind === 'file' && params.acceptEncodings === undefined
              ? { ...params, acceptEncodings: [...DEFAULT_REMOTE_ACCEPT_ENCODINGS] }
              : params;
          return await options.client.requestCodeCollabV3Query({
            params: {
              ...withDefaults,
              hostInstance: ctx.hostInstance,
              capabilityGeneration: ctx.capabilityGeneration,
            } as CodeCollabV3QueryRequest,
            ownerSessionId: options.ownerSessionId,
            signProof: options.signProof,
            timeoutMs: callOptions?.timeoutMs ?? options.defaultTimeoutMs,
          });
        }
      )) as CodeCollabV3QueryResponse | null,

    diff: async (params, callOptions) =>
      (await runMethod(
        'code-collab/v3-diff',
        params as Record<string, unknown>,
        'cursor' in params && params.cursor !== undefined,
        async (ctx) => {
          const hasDetailOrInline =
            params.path !== undefined ||
            params.paths !== undefined ||
            params.focusPath !== undefined ||
            params.inlineBudgetBytes !== undefined;
          const withDefaults =
            hasDetailOrInline && params.acceptEncodings === undefined
              ? { ...params, acceptEncodings: [...DEFAULT_REMOTE_ACCEPT_ENCODINGS] }
              : params;
          return await options.client.requestCodeCollabV3Diff({
            params: {
              ...withDefaults,
              hostInstance: ctx.hostInstance,
              capabilityGeneration: ctx.capabilityGeneration,
            },
            ownerSessionId: options.ownerSessionId,
            signProof: options.signProof,
            timeoutMs: callOptions?.timeoutMs ?? options.defaultTimeoutMs,
          });
        }
      )) as CodeCollabV3DiffResponse | null,

    read: async (params, callOptions) =>
      (await runMethod(
        'code-collab/v3-read',
        params as Record<string, unknown>,
        false,
        async (ctx) => {
          const withDefaults =
            params.acceptEncodings === undefined
              ? { ...params, acceptEncodings: [...DEFAULT_REMOTE_ACCEPT_ENCODINGS] }
              : params;
          return await options.client.requestCodeCollabV3Read({
            params: {
              ...withDefaults,
              hostInstance: ctx.hostInstance,
              capabilityGeneration: ctx.capabilityGeneration,
            },
            ownerSessionId: options.ownerSessionId,
            signProof: options.signProof,
            timeoutMs: callOptions?.timeoutMs ?? options.defaultTimeoutMs,
          });
        }
      )) as CodeCollabV3ReadResponse | null,

    diffRead: async (params, callOptions) =>
      (await runMethod(
        'code-collab/v3-diff-read',
        params as Record<string, unknown>,
        false,
        async (ctx) => {
          const withDefaults =
            params.acceptEncodings === undefined
              ? { ...params, acceptEncodings: [...DEFAULT_REMOTE_ACCEPT_ENCODINGS] }
              : params;
          return await options.client.requestCodeCollabV3DiffRead({
            params: {
              ...withDefaults,
              hostInstance: ctx.hostInstance,
              capabilityGeneration: ctx.capabilityGeneration,
            },
            ownerSessionId: options.ownerSessionId,
            signProof: options.signProof,
            timeoutMs: callOptions?.timeoutMs ?? options.defaultTimeoutMs,
          });
        }
      )) as CodeCollabV3DiffReadResponse | null,

    save: async (params, callOptions) =>
      await runMethod(
        'code-collab/v3-save',
        params,
        false,
        async (ctx) =>
          await options.client.requestCodeCollabV3Remote({
            method: 'code-collab/v3-save',
            isRevoked: options.isRevoked,
            params: {
              ...params,
              hostInstance: ctx.hostInstance,
              capabilityGeneration: ctx.capabilityGeneration,
            },
            ownerSessionId: options.ownerSessionId,
            signProof: options.signProof,
            timeoutMs: callOptions?.timeoutMs ?? options.defaultTimeoutMs,
          })
      ),
  };
}

export { CODE_COLLAB_V3_MAX_MESSAGE_BYTES };
