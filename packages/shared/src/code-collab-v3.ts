import { z } from 'zod';
import { CodeCollabV2TextFormatSchema } from './code-collab';
import { SessionFileRootIdSchema } from './project-path';

export const CODE_COLLAB_V3_MAX_MESSAGE_BYTES = 262_144;
export const CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES = 65_536;
export const CODE_COLLAB_V3_MAX_READ_LENGTH = 262_144;
export const CODE_COLLAB_V3_MAX_BLOCKS_PER_RESPONSE = 16;
export const CODE_COLLAB_V3_MAX_DIFF_BATCH_PATHS = 16;
export const CODE_COLLAB_V3_MAX_DIFF_READS = 16;
export const CODE_COLLAB_V3_MAX_KNOWN_KEYS = 16;
export const CODE_COLLAB_V3_MAX_SAVE_BLOCKS = 640;
export const CODE_COLLAB_V3_MAX_BITMAP_BYTES = 80;
export const CODE_COLLAB_V3_MAX_TEXT_BYTES = 10 * 1024 * 1024;
export const CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES = 5 * 1024 * 1024;
export const CODE_COLLAB_V3_MAX_FILE_READ_BYTES = 100 * 1024 * 1024;
export const CODE_COLLAB_V3_MAX_DIFF_BLOB_BYTES = 10 * 1024 * 1024;
export const CODE_COLLAB_V3_MAX_TEXT_SAVE_BYTES = CODE_COLLAB_V3_MAX_TEXT_BYTES;
export const CODE_COLLAB_V3_MAX_READ_WINDOWS = 160;
export const CODE_COLLAB_V3_MAX_FILE_READ_WINDOWS = Math.ceil(
  CODE_COLLAB_V3_MAX_FILE_READ_BYTES / CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES
);
export const CODE_COLLAB_V3_DEFAULT_LIMIT = 64;
export const CODE_COLLAB_V3_MAX_LIMIT = 128;
export const CODE_COLLAB_V3_MAX_CHECK_PATHS = 128;
export const CODE_COLLAB_V3_MAX_TOKEN_LENGTH = 256;
export const CODE_COLLAB_V3_MAX_PATH_UTF8_BYTES = 4096;
export const CODE_COLLAB_V3_MAX_QUERY_UTF8_BYTES = 512;

export const CODE_COLLAB_V3_REMOTE_METHODS = [
  'code-collab/v3-query',
  'code-collab/v3-read',
  'code-collab/v3-diff',
  'code-collab/v3-diff-read',
  'code-collab/v3-save',
] as const;
export type CodeCollabV3RemoteMethod = (typeof CODE_COLLAB_V3_REMOTE_METHODS)[number];

export const CODE_COLLAB_V3_METHODS = [
  'code-collab/v3-context',
  ...CODE_COLLAB_V3_REMOTE_METHODS,
] as const;
export type CodeCollabV3Method = (typeof CODE_COLLAB_V3_METHODS)[number];

export function isCodeCollabV3Method(method: string): method is CodeCollabV3Method {
  return (CODE_COLLAB_V3_METHODS as readonly string[]).includes(method);
}

export function isCodeCollabV3RemoteMethod(method: string): method is CodeCollabV3RemoteMethod {
  return (CODE_COLLAB_V3_REMOTE_METHODS as readonly string[]).includes(method);
}

const utf8Encoder = new TextEncoder();

export function codeCollabV3Utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

export function measureCodeCollabV3MessageBytes(message: unknown): number {
  const encoded = JSON.stringify(message);
  if (typeof encoded !== 'string') {
    throw new Error('Code Collab v3 message must serialize to JSON');
  }
  return codeCollabV3Utf8ByteLength(encoded);
}

export function exceedsCodeCollabV3MessageLimit(message: unknown): boolean {
  return measureCodeCollabV3MessageBytes(message) > CODE_COLLAB_V3_MAX_MESSAGE_BYTES;
}

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/u;

function isValidRelativeSegments(value: string): boolean {
  if (
    value.includes('\0') ||
    CONTROL_CHARS_RE.test(value) ||
    value.startsWith('/') ||
    value.includes('\\') ||
    /^[A-Za-z]:/u.test(value)
  ) {
    return false;
  }
  return value.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

export const CodeCollabV3HostInstanceSchema = z.string().regex(/^[0-9a-f]{32}$/u);
export const CodeCollabV3CapabilityGenerationSchema = z
  .number()
  .int()
  .min(1)
  .max(Number.MAX_SAFE_INTEGER);
export const CodeCollabV3OpaqueTokenSchema = z.string().regex(/^[\x21-\x7e]{1,256}$/u);

const identifierSchema = z
  .string()
  .refine(
    (value) => !CONTROL_CHARS_RE.test(value),
    'Identifier must not contain control characters'
  )
  .refine(
    (value) => codeCollabV3Utf8ByteLength(value) <= CODE_COLLAB_V3_MAX_TOKEN_LENGTH,
    'Identifier exceeds 256 UTF-8 bytes'
  )
  .trim()
  .min(1);

export const CodeCollabV3SessionIdSchema = identifierSchema;

export const CodeCollabV3RootIdSchema = SessionFileRootIdSchema.refine(
  (value) => codeCollabV3Utf8ByteLength(value) <= CODE_COLLAB_V3_MAX_TOKEN_LENGTH,
  'Root ID exceeds maximum length'
);

export const CodeCollabV3LimitSchema = z.number().int().min(1).max(CODE_COLLAB_V3_MAX_LIMIT);

export const CodeCollabV3DirPathSchema = z
  .string()
  .refine(
    (value) => codeCollabV3Utf8ByteLength(value) <= CODE_COLLAB_V3_MAX_PATH_UTF8_BYTES,
    'Path exceeds 4096 UTF-8 bytes'
  )
  .refine(
    (value) => value === '' || isValidRelativeSegments(value),
    'Path must be empty or a valid workspace-relative path'
  );

export const CodeCollabV3RelativePathSchema = z
  .string()
  .min(1)
  .refine(
    (value) => codeCollabV3Utf8ByteLength(value) <= CODE_COLLAB_V3_MAX_PATH_UTF8_BYTES,
    'Path exceeds 4096 UTF-8 bytes'
  )
  .refine(isValidRelativeSegments, 'Path must be a valid workspace-relative path');

export const CodeCollabV3DirEntryNameSchema = z
  .string()
  .min(1)
  .refine(
    (value) => codeCollabV3Utf8ByteLength(value) <= CODE_COLLAB_V3_MAX_PATH_UTF8_BYTES,
    'Entry name exceeds 4096 UTF-8 bytes'
  )
  .refine(
    (value) =>
      !value.includes('/') &&
      !value.includes('\\') &&
      !value.includes('\0') &&
      !CONTROL_CHARS_RE.test(value) &&
      value !== '.' &&
      value !== '..',
    'Entry name must be a single path segment'
  );

export const CodeCollabV3SearchQuerySchema = z
  .string()
  .refine((value) => !value.includes('\0'), 'Search query must not contain NUL')
  .refine(
    (value) => codeCollabV3Utf8ByteLength(value) <= CODE_COLLAB_V3_MAX_QUERY_UTF8_BYTES,
    'Search query exceeds 512 UTF-8 bytes'
  );

const CodeCollabV3PositiveVersionSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

const CODE_COLLAB_V3_FORBIDDEN_CAPABILITY_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const CodeCollabV3LocalCapabilitiesSchema = z.preprocess(
  (value, ctx) => {
    if (value && typeof value === 'object') {
      for (const key of CODE_COLLAB_V3_FORBIDDEN_CAPABILITY_KEYS) {
        if (Object.prototype.hasOwnProperty.call(value, key)) {
          ctx.addIssue({ code: 'custom', message: 'Reserved capability key is not allowed' });
          return z.NEVER;
        }
      }
    }
    return value;
  },
  z.record(CodeCollabV3OpaqueTokenSchema, CodeCollabV3PositiveVersionSchema)
);
export type CodeCollabV3LocalCapabilities = z.infer<typeof CodeCollabV3LocalCapabilitiesSchema>;

export function resolveSupportedCodeCollabV3LocalCapabilities(
  capabilities: CodeCollabV3LocalCapabilities
): {
  codeCollabV3LocalBrowse?: 1;
  codeCollabV3LocalDiffList?: 1;
  codeCollabV3LocalFiles?: 1;
  codeCollabV3LocalDiff?: 1;
  codeCollabV3LocalSave?: 1;
  codeCollabV3LocalBinary?: 1;
} {
  return {
    ...(capabilities.codeCollabV3LocalBrowse === 1 ? { codeCollabV3LocalBrowse: 1 as const } : {}),
    ...(capabilities.codeCollabV3LocalDiffList === 1
      ? { codeCollabV3LocalDiffList: 1 as const }
      : {}),
    ...(capabilities.codeCollabV3LocalFiles === 1 ? { codeCollabV3LocalFiles: 1 as const } : {}),
    ...(capabilities.codeCollabV3LocalDiff === 1 ? { codeCollabV3LocalDiff: 1 as const } : {}),
    ...(capabilities.codeCollabV3LocalSave === 1 ? { codeCollabV3LocalSave: 1 as const } : {}),
    ...(capabilities.codeCollabV3LocalBinary === 1 ? { codeCollabV3LocalBinary: 1 as const } : {}),
  };
}

export type CodeCollabV3StreamsCapabilities = {
  codeCollabV3StreamsBrowse?: 1;
  codeCollabV3StreamsDiffList?: 1;
  codeCollabV3StreamsFiles?: 1;
  codeCollabV3StreamsDiff?: 1;
  codeCollabV3StreamsSave?: 1;
};

export function resolveSupportedCodeCollabV3StreamsCapabilities(
  capabilities: CodeCollabV3LocalCapabilities
): CodeCollabV3StreamsCapabilities {
  const hasFiles = capabilities.codeCollabV3StreamsFiles === 1;
  const hasDiff = capabilities.codeCollabV3StreamsDiff === 1;
  const hasBrowse = hasFiles || capabilities.codeCollabV3StreamsBrowse === 1;
  const hasDiffList = hasDiff || capabilities.codeCollabV3StreamsDiffList === 1;
  const hasSave = hasFiles && capabilities.codeCollabV3StreamsSave === 1;
  return {
    ...(hasBrowse ? { codeCollabV3StreamsBrowse: 1 as const } : {}),
    ...(hasDiffList ? { codeCollabV3StreamsDiffList: 1 as const } : {}),
    ...(hasFiles ? { codeCollabV3StreamsFiles: 1 as const } : {}),
    ...(hasDiff ? { codeCollabV3StreamsDiff: 1 as const } : {}),
    ...(hasSave ? { codeCollabV3StreamsSave: 1 as const } : {}),
  };
}

export const CodeCollabV3TrustedRemoteContextSchema = z
  .object({
    hostInstance: CodeCollabV3HostInstanceSchema,
    capabilityGeneration: CodeCollabV3CapabilityGenerationSchema,
    capabilities: CodeCollabV3LocalCapabilitiesSchema,
  })
  .strict();
export type CodeCollabV3TrustedRemoteContext = z.infer<
  typeof CodeCollabV3TrustedRemoteContextSchema
>;

export const CODE_COLLAB_V3_STREAMS_AUTH_MAX_TOKEN_BYTES = 8_192;

export const CodeCollabV3StreamsAuthKindSchema = z.enum([
  'session-read-pop-v1',
  'machine-write-pop-v1',
]);
export type CodeCollabV3StreamsAuthKind = z.infer<typeof CodeCollabV3StreamsAuthKindSchema>;

export const CodeCollabV3Sha256DigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/u);

/**
 * Per-request Proof-of-Possession proof carried inside the plain-Streams
 * `code-collab-v2-content-envelope`. Because the `ownerSessionId`-derived bootstrap
 * content key is observable by workspace participants who know `ownerSessionId`,
 * replayable bearer tokens are forbidden; every request binds calling device,
 * workspace, target machine, session, owner, auth generation, requestId, replyTo,
 * expiresAt, and canonical intentDigest with a fresh Ed25519 `popSignature`.
 */
export const CodeCollabV3StreamsRequestProofSchema = z
  .object({
    version: z.literal(1),
    kind: CodeCollabV3StreamsAuthKindSchema,
    callerDeviceId: identifierSchema,
    authGeneration: identifierSchema,
    requestId: identifierSchema,
    replyTo: identifierSchema,
    expiresAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    intentDigest: CodeCollabV3Sha256DigestSchema,
    grantToken: z
      .string()
      .min(1)
      .refine(
        (value) => !CONTROL_CHARS_RE.test(value),
        'Grant token must not contain control characters'
      )
      .refine(
        (value) => codeCollabV3Utf8ByteLength(value) <= CODE_COLLAB_V3_STREAMS_AUTH_MAX_TOKEN_BYTES,
        'Grant token exceeds 8192 UTF-8 bytes'
      ),
    popSignature: z
      .string()
      .min(1)
      .max(256)
      .regex(/^[A-Za-z0-9_-]+$/u),
  })
  .strict();
export type CodeCollabV3StreamsRequestProof = z.infer<typeof CodeCollabV3StreamsRequestProofSchema>;

export const CodeCollabV3StreamsRequestEnvelopeSchema = z
  .object({
    v3Proof: CodeCollabV3StreamsRequestProofSchema,
    params: z.record(z.string(), z.unknown()),
  })
  .strict();
export type CodeCollabV3StreamsRequestEnvelope = z.infer<
  typeof CodeCollabV3StreamsRequestEnvelopeSchema
>;

export function canonicalCodeCollabV3Json(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalCodeCollabV3Json(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalCodeCollabV3Json(obj[k])}`)
    .join(',')}}`;
}

/**
 * Canonical UTF-8 signing input for Ed25519 Proof-of-Possession on plain Streams v3.
 * Must match Rust `build_pop_signing_input` byte-for-byte.
 */
export function buildCodeCollabV3PopSigningInput(args: {
  readonly kind: CodeCollabV3StreamsAuthKind;
  readonly callerDeviceId: string;
  readonly workspaceId: string;
  readonly machineId: string;
  readonly sessionId: string;
  readonly ownerSessionId: string;
  readonly authGeneration: string;
  readonly requestId: string;
  readonly method: CodeCollabV3RemoteMethod;
  readonly replyTo: string;
  readonly expiresAt: number;
  readonly intentDigest: string;
}): Uint8Array {
  return utf8Encoder.encode(
    `lody.code-collab-v3.pop.v1\0${args.kind}\0${args.callerDeviceId}\0${args.workspaceId}\0${args.machineId}\0${args.sessionId}\0${args.ownerSessionId}\0${args.authGeneration}\0${args.requestId}\0${args.method}\0${args.replyTo}\0${args.expiresAt}\0${args.intentDigest}`
  );
}

export const CodeCollabV3CommonRoutingFieldsSchema = z
  .object({
    sessionId: CodeCollabV3SessionIdSchema,
    rootId: CodeCollabV3RootIdSchema,
    hostInstance: CodeCollabV3HostInstanceSchema,
    capabilityGeneration: CodeCollabV3CapabilityGenerationSchema,
  })
  .passthrough();

export const CodeCollabV3ErrorCodeSchema = z.enum([
  'stale',
  'context_mismatch',
  'invalid_request',
  'permission_denied',
  'busy',
  'budget_too_small',
  'unavailable',
  'turn_unavailable',
  'handle_expired',
  'file_not_found',
  'not_found',
  'too_large',
  'unsupported_binary',
  'binary_file',
  'invalid_encoding',
  'invalid_utf8',
  'unsupported_encoding',
  'path_conflict',
  'line_out_of_range',
  'range_out_of_bounds',
  'digest_mismatch',
  'upload_expired',
  'missing_blocks',
  'intent_mismatch',
  'quota_exceeded',
  'unsupported_before_dispatch',
]);
export type CodeCollabV3ErrorCode = z.infer<typeof CodeCollabV3ErrorCodeSchema>;

export const CodeCollabV3ErrorResponseSchema = z
  .object({
    status: z.literal('error'),
    code: CodeCollabV3ErrorCodeSchema,
    hostInstance: CodeCollabV3HostInstanceSchema.optional(),
    capabilityGeneration: CodeCollabV3CapabilityGenerationSchema.optional(),
    capabilities: CodeCollabV3LocalCapabilitiesSchema.optional(),
    retryable: z.boolean().optional(),
    retryAfterMs: z.number().int().nonnegative().safe().optional(),
    index: z.number().int().nonnegative().safe().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (
      val.code !== 'context_mismatch' &&
      (val.hostInstance !== undefined ||
        val.capabilityGeneration !== undefined ||
        val.capabilities !== undefined)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Context fields are only allowed on context_mismatch errors',
      });
    }
  });
export type CodeCollabV3ErrorResponse = z.infer<typeof CodeCollabV3ErrorResponseSchema>;

export const CodeCollabV3UnchangedResponseSchema = z
  .object({
    status: z.literal('unchanged'),
    revision: CodeCollabV3OpaqueTokenSchema,
  })
  .strict();
export type CodeCollabV3UnchangedResponse = z.infer<typeof CodeCollabV3UnchangedResponseSchema>;

export const CodeCollabV3ItemTooLargeEntrySchema = z
  .object({
    error: z.literal('item_too_large'),
    itemId: CodeCollabV3OpaqueTokenSchema,
  })
  .strict();
export type CodeCollabV3ItemTooLargeEntry = z.infer<typeof CodeCollabV3ItemTooLargeEntrySchema>;

export const CodeCollabV3CoverageSchema = z.enum(['partial', 'complete', 'limited']);
export type CodeCollabV3Coverage = z.infer<typeof CodeCollabV3CoverageSchema>;
export const CodeCollabV3ConsistencySchema = z.enum(['live', 'snapshot']);
export type CodeCollabV3Consistency = z.infer<typeof CodeCollabV3ConsistencySchema>;

export type CodeCollabV3Sha256Digest = z.infer<typeof CodeCollabV3Sha256DigestSchema>;

export const CodeCollabV3SaveIdSchema = z.string().regex(/^[0-9a-f]{32}$/u);
export type CodeCollabV3SaveId = z.infer<typeof CodeCollabV3SaveIdSchema>;

export const CodeCollabV3BlockEncodingSchema = z.enum(['raw', 'gzip', 'zstd']);
export type CodeCollabV3BlockEncoding = z.infer<typeof CodeCollabV3BlockEncodingSchema>;

export const CodeCollabV3AcceptEncodingsSchema = z
  .array(CodeCollabV3BlockEncodingSchema)
  .min(1)
  .max(3)
  .refine((values) => new Set(values).size === values.length, 'acceptEncodings must not duplicate')
  .refine((values) => values.includes('raw'), 'acceptEncodings must include raw');
export type CodeCollabV3AcceptEncodings = z.infer<typeof CodeCollabV3AcceptEncodingsSchema>;

const PADDED_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

export function isValidCodeCollabV3Base64(value: string): boolean {
  return value.length % 4 === 0 && PADDED_BASE64_RE.test(value);
}

export function codeCollabV3Base64DecodedByteLength(value: string): number | null {
  if (!isValidCodeCollabV3Base64(value)) return null;
  if (value.length === 0) return 0;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

type Base64Globals = {
  Buffer?: {
    from(
      bytes: ArrayBufferLike,
      offset: number,
      length: number
    ): { toString(encoding: 'base64'): string };
    from(encoded: string, encoding: 'base64'): Uint8Array;
  };
};

export function encodeCodeCollabV3Base64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return '';
  const buffer = (globalThis as Base64Globals).Buffer;
  if (buffer) {
    return buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.byteLength)));
  }
  return btoa(binary);
}

export function decodeCodeCollabV3Base64(value: string): Uint8Array {
  if (!isValidCodeCollabV3Base64(value)) {
    throw new Error('Invalid standard padded base64');
  }
  if (value.length === 0) return new Uint8Array(0);
  const buffer = (globalThis as Base64Globals).Buffer;
  if (buffer) {
    const buf = buffer.from(value, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/** LSB-first bitmap helper for `save(status)` receivedBitmap. */
export function isCodeCollabV3BitmapBitSet(bitmap: Uint8Array, index: number): boolean {
  if (!Number.isInteger(index) || index < 0) return false;
  const byteIndex = index >> 3;
  if (byteIndex >= bitmap.byteLength) return false;
  return (bitmap[byteIndex]! & (1 << (index & 7))) !== 0;
}

export function encodeCodeCollabV3Bitmap(
  totalBlocks: number,
  receivedIndices: Iterable<number>
): string {
  const byteLength = Math.ceil(Math.max(0, totalBlocks) / 8);
  const bitmap = new Uint8Array(byteLength);
  for (const index of receivedIndices) {
    if (!Number.isInteger(index) || index < 0 || index >= totalBlocks) continue;
    bitmap[index >> 3]! |= 1 << (index & 7);
  }
  return encodeCodeCollabV3Base64(bitmap);
}

/** Verifies exact bitmap byte length and that all unused trailing bits in the last byte are zero. */
export function validateCodeCollabV3ReceivedBitmap(
  bitmap: Uint8Array,
  totalBlocks: number
): boolean {
  if (
    !Number.isInteger(totalBlocks) ||
    totalBlocks < 0 ||
    totalBlocks > CODE_COLLAB_V3_MAX_SAVE_BLOCKS
  ) {
    return false;
  }
  const expectedBytes = Math.ceil(totalBlocks / 8);
  if (bitmap.byteLength !== expectedBytes || bitmap.byteLength > CODE_COLLAB_V3_MAX_BITMAP_BYTES) {
    return false;
  }
  const remainderBits = totalBlocks % 8;
  if (remainderBits !== 0 && bitmap.byteLength > 0) {
    const lastByte = bitmap[bitmap.byteLength - 1]!;
    const unusedMask = ~((1 << remainderBits) - 1) & 0xff;
    if ((lastByte & unusedMask) !== 0) {
      return false;
    }
  }
  return true;
}

const NonNegativeSafeIntSchema = z.number().int().nonnegative().safe();
const BoundedTextRawBytesSchema = z.number().int().min(0).max(CODE_COLLAB_V3_MAX_TEXT_BYTES);
const BoundedFileReadRawBytesSchema = z
  .number()
  .int()
  .min(0)
  .max(CODE_COLLAB_V3_MAX_FILE_READ_BYTES);
const BoundedDiffRawBytesSchema = z.number().int().min(0).max(CODE_COLLAB_V3_MAX_DIFF_BLOB_BYTES);
const PositiveSafeIntSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

export const CodeCollabV3InlineBudgetBytesSchema = z
  .number()
  .int()
  .min(0)
  .max(CODE_COLLAB_V3_MAX_MESSAGE_BYTES);

export const CodeCollabV3InlineRangeSchema = z
  .object({
    offset: NonNegativeSafeIntSchema,
    length: z.number().int().min(1).max(CODE_COLLAB_V3_MAX_READ_LENGTH),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.offset + val.length > Number.MAX_SAFE_INTEGER) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['length'],
        message: 'Range offset + length exceeds MAX_SAFE_INTEGER',
      });
    }
  });
export type CodeCollabV3InlineRange = z.infer<typeof CodeCollabV3InlineRangeSchema>;

export const CodeCollabV3KnownKeySchema = z
  .string()
  .regex(/^(?:sha256:[0-9a-f]{64}|git:(?:[0-9a-f]{40}|[0-9a-f]{64}))$/u);

export const CodeCollabV3KnownKeysSchema = z
  .array(CodeCollabV3KnownKeySchema)
  .max(CODE_COLLAB_V3_MAX_KNOWN_KEYS)
  .refine((keys) => new Set(keys).size === keys.length, 'knownKeys must be distinct');

export const CodeCollabV3BlockSchema = z
  .object({
    version: CodeCollabV3OpaqueTokenSchema,
    offset: NonNegativeSafeIntSchema,
    rawLength: z.number().int().min(1).max(CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES),
    totalBytes: BoundedFileReadRawBytesSchema,
    encoding: CodeCollabV3BlockEncodingSchema,
    encodedLength: z.number().int().min(1).max(CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES),
    blockDigest: CodeCollabV3Sha256DigestSchema,
    data: z.string(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.offset + val.rawLength > val.totalBytes) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['rawLength'],
        message: 'Block range exceeds totalBytes',
      });
    }
    if (val.encoding === 'raw' && val.encodedLength !== val.rawLength) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['encodedLength'],
        message: 'raw block encodedLength must equal rawLength',
      });
    }
    const decodedLen = codeCollabV3Base64DecodedByteLength(val.data);
    if (decodedLen === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['data'],
        message: 'Block data must be standard padded base64',
      });
    } else if (decodedLen !== val.encodedLength) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['data'],
        message: 'Decoded block data length must equal encodedLength',
      });
    }
  });
export type CodeCollabV3Block = z.infer<typeof CodeCollabV3BlockSchema>;

export const CodeCollabV3BlocksSchema = z
  .array(CodeCollabV3BlockSchema)
  .max(CODE_COLLAB_V3_MAX_BLOCKS_PER_RESPONSE)
  .superRefine((blocks, ctx) => {
    let totalRaw = 0;
    for (let i = 0; i < blocks.length; i += 1) {
      totalRaw += blocks[i]!.rawLength;
      if (totalRaw > CODE_COLLAB_V3_MAX_READ_LENGTH) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [i],
          message: 'Total rawLength across blocks exceeds 262,144 bytes',
        });
        break;
      }
    }
  });

const CodeCollabV3CommonRequestFields = {
  sessionId: CodeCollabV3SessionIdSchema,
  rootId: CodeCollabV3RootIdSchema,
  hostInstance: CodeCollabV3HostInstanceSchema,
  capabilityGeneration: CodeCollabV3CapabilityGenerationSchema,
};

export const CodeCollabV3ContextRequestSchema = z
  .object({
    sessionId: CodeCollabV3SessionIdSchema,
  })
  .strict();
export type CodeCollabV3ContextRequest = z.infer<typeof CodeCollabV3ContextRequestSchema>;

export const CodeCollabV3ContextOkSchema = z
  .object({
    status: z.literal('ok'),
    hostInstance: CodeCollabV3HostInstanceSchema,
    capabilityGeneration: CodeCollabV3CapabilityGenerationSchema,
    capabilities: CodeCollabV3LocalCapabilitiesSchema,
  })
  .strict();
export type CodeCollabV3ContextOk = z.infer<typeof CodeCollabV3ContextOkSchema>;

export const CodeCollabV3ContextResponseSchema = z.discriminatedUnion('status', [
  CodeCollabV3ContextOkSchema,
  CodeCollabV3ErrorResponseSchema,
]);
export type CodeCollabV3ContextResponse = z.infer<typeof CodeCollabV3ContextResponseSchema>;

const CodeCollabV3ListCommonRequestFields = {
  sessionId: CodeCollabV3SessionIdSchema,
  rootId: CodeCollabV3RootIdSchema,
  hostInstance: CodeCollabV3HostInstanceSchema,
  capabilityGeneration: CodeCollabV3CapabilityGenerationSchema,
  limit: CodeCollabV3LimitSchema.optional(),
  cursor: CodeCollabV3OpaqueTokenSchema.optional(),
  ifRevision: CodeCollabV3OpaqueTokenSchema.optional(),
};

function rejectCursorWithIfRevision(
  val: { cursor?: string; ifRevision?: string },
  ctx: z.RefinementCtx
): void {
  if (val.cursor !== undefined && val.ifRevision !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['ifRevision'],
      message: 'ifRevision cannot be combined with cursor',
    });
  }
}

export const CodeCollabV3QueryDirRequestSchema = z
  .object({
    ...CodeCollabV3ListCommonRequestFields,
    kind: z.literal('dir'),
    path: CodeCollabV3DirPathSchema,
  })
  .strict();

export const CodeCollabV3QuerySearchRequestSchema = z
  .object({
    ...CodeCollabV3ListCommonRequestFields,
    kind: z.literal('search'),
    q: CodeCollabV3SearchQuerySchema,
  })
  .strict();

export const CodeCollabV3QueryCheckRequestSchema = z
  .object({
    ...CodeCollabV3ListCommonRequestFields,
    kind: z.literal('check'),
    paths: z.array(CodeCollabV3RelativePathSchema).min(1).max(CODE_COLLAB_V3_MAX_CHECK_PATHS),
  })
  .strict();

export const CodeCollabV3QueryFileRequestSchema = z
  .object({
    ...CodeCollabV3CommonRequestFields,
    kind: z.literal('file'),
    path: CodeCollabV3RelativePathSchema,
    knownDigest: CodeCollabV3Sha256DigestSchema.optional(),
    requireDigest: z.boolean().optional(),
    locateLine: PositiveSafeIntSchema.optional(),
    seekCursor: CodeCollabV3OpaqueTokenSchema.optional(),
    acceptEncodings: CodeCollabV3AcceptEncodingsSchema.optional(),
    inlineBudgetBytes: CodeCollabV3InlineBudgetBytesSchema.optional(),
    inlineRange: CodeCollabV3InlineRangeSchema.optional(),
    knownKeys: CodeCollabV3KnownKeysSchema.optional(),
  })
  .strict();
export type CodeCollabV3QueryFileRequest = z.infer<typeof CodeCollabV3QueryFileRequestSchema>;

export const CodeCollabV3QueryRequestSchema = z
  .discriminatedUnion('kind', [
    CodeCollabV3QueryDirRequestSchema,
    CodeCollabV3QuerySearchRequestSchema,
    CodeCollabV3QueryCheckRequestSchema,
    CodeCollabV3QueryFileRequestSchema,
  ])
  .superRefine((val, ctx) => {
    if (val.kind !== 'file') {
      rejectCursorWithIfRevision(val, ctx);
      return;
    }
    if (val.seekCursor !== undefined && val.locateLine === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['seekCursor'],
        message: 'seekCursor requires locateLine',
      });
    }
    if (val.locateLine !== undefined) {
      if (val.knownDigest !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['knownDigest'],
          message: 'locateLine cannot be combined with knownDigest',
        });
      }
      if ((val.inlineBudgetBytes ?? 0) > 0 || val.inlineRange !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['inlineBudgetBytes'],
          message: 'locateLine cannot request inline blocks',
        });
      }
    }
    if (val.inlineRange !== undefined && (val.inlineBudgetBytes ?? 0) === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['inlineRange'],
        message: 'inlineRange requires a positive inlineBudgetBytes',
      });
    }
  });
export type CodeCollabV3QueryRequest = z.infer<typeof CodeCollabV3QueryRequestSchema>;

const CodeCollabV3OkPageBaseFields = {
  status: z.literal('ok'),
  revision: CodeCollabV3OpaqueTokenSchema,
  nextCursor: CodeCollabV3OpaqueTokenSchema.nullable(),
  coverage: CodeCollabV3CoverageSchema,
  limitedReason: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .refine(
      (value) => !CONTROL_CHARS_RE.test(value),
      'limitedReason must not contain control characters'
    )
    .optional(),
  consistency: CodeCollabV3ConsistencySchema,
};

export const CodeCollabV3QueryDirEntrySchema = z.union([
  z
    .object({
      name: CodeCollabV3DirEntryNameSchema,
      kind: z.enum(['dir', 'file', 'symlink', 'special']),
    })
    .strict(),
  CodeCollabV3ItemTooLargeEntrySchema,
]);
export type CodeCollabV3QueryDirEntry = z.infer<typeof CodeCollabV3QueryDirEntrySchema>;

export const CodeCollabV3QuerySearchEntrySchema = z.union([
  z
    .object({
      path: CodeCollabV3RelativePathSchema,
      score: z.number().int().safe(),
    })
    .strict(),
  CodeCollabV3ItemTooLargeEntrySchema,
]);
export type CodeCollabV3QuerySearchEntry = z.infer<typeof CodeCollabV3QuerySearchEntrySchema>;

export const CodeCollabV3QueryCheckEntrySchema = z.union([
  z
    .object({
      index: z
        .number()
        .int()
        .min(0)
        .max(CODE_COLLAB_V3_MAX_CHECK_PATHS - 1),
      kind: z.enum(['file', 'dir', 'missing', 'unavailable']),
    })
    .strict(),
  CodeCollabV3ItemTooLargeEntrySchema,
]);
export type CodeCollabV3QueryCheckEntry = z.infer<typeof CodeCollabV3QueryCheckEntrySchema>;

function hasItemTooLargeEntry(entries: readonly Record<string, unknown>[]): boolean {
  return entries.some((entry) => 'error' in entry && entry.error === 'item_too_large');
}

function validateOkPageInvariants(
  val: {
    coverage: 'partial' | 'complete' | 'limited';
    nextCursor: string | null;
    limitedReason?: string;
    entries: readonly Record<string, unknown>[];
  },
  ctx: z.RefinementCtx
): void {
  if (val.coverage === 'complete' && val.nextCursor !== null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['nextCursor'],
      message: 'complete coverage requires nextCursor to be null',
    });
  }
  if (val.coverage === 'partial' && val.nextCursor === null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['nextCursor'],
      message: 'partial coverage requires a non-null nextCursor',
    });
  }
  if (val.coverage === 'limited' && val.limitedReason === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['limitedReason'],
      message: 'limited coverage requires limitedReason',
    });
  }
  if (val.coverage !== 'limited' && val.limitedReason !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['limitedReason'],
      message: 'limitedReason is only allowed when coverage is limited',
    });
  }
  if (val.coverage !== 'limited' && hasItemTooLargeEntry(val.entries)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['coverage'],
      message: 'item_too_large requires limited coverage',
    });
  }
}

export const CodeCollabV3QueryDirOkSchema = z
  .object({
    ...CodeCollabV3OkPageBaseFields,
    entries: z.array(CodeCollabV3QueryDirEntrySchema).max(CODE_COLLAB_V3_MAX_LIMIT),
  })
  .strict()
  .superRefine(validateOkPageInvariants);

export const CodeCollabV3QuerySearchOkSchema = z
  .object({
    ...CodeCollabV3OkPageBaseFields,
    entries: z.array(CodeCollabV3QuerySearchEntrySchema).max(CODE_COLLAB_V3_MAX_LIMIT),
    order: z.enum(['discovery', 'ranked']),
    rankProfile: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .refine(
        (value) => !CONTROL_CHARS_RE.test(value),
        'rankProfile must not contain control characters'
      ),
  })
  .strict()
  .superRefine(validateOkPageInvariants);

export const CodeCollabV3QueryCheckOkSchema = z
  .object({
    ...CodeCollabV3OkPageBaseFields,
    entries: z.array(CodeCollabV3QueryCheckEntrySchema).max(CODE_COLLAB_V3_MAX_LIMIT),
  })
  .strict()
  .superRefine(validateOkPageInvariants);

export const CodeCollabV3FileDescriptorSchema = z
  .object({
    handle: CodeCollabV3OpaqueTokenSchema,
    version: CodeCollabV3OpaqueTokenSchema,
    rawBytes: BoundedFileReadRawBytesSchema,
    kind: z.enum(['text', 'binary']),
    format: CodeCollabV2TextFormatSchema.optional(),
    digest: CodeCollabV3Sha256DigestSchema.optional(),
    blockBytes: z.number().int().min(1).max(CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.kind === 'text' && val.rawBytes > CODE_COLLAB_V3_MAX_TEXT_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['rawBytes'],
        message: 'Text preview rawBytes exceeds 10 MiB limit',
      });
    }
  });
export type CodeCollabV3FileDescriptor = z.infer<typeof CodeCollabV3FileDescriptorSchema>;

export const CodeCollabV3QueryFileOkSchema = z
  .object({
    status: z.literal('ok'),
    file: CodeCollabV3FileDescriptorSchema,
    inlineBlocks: CodeCollabV3BlocksSchema.optional(),
    nextOffset: NonNegativeSafeIntSchema.nullable().optional(),
  })
  .strict();
export type CodeCollabV3QueryFileOk = z.infer<typeof CodeCollabV3QueryFileOkSchema>;

export const CodeCollabV3QueryFileLocateFoundSchema = z
  .object({
    status: z.literal('ok'),
    version: CodeCollabV3OpaqueTokenSchema,
    line: PositiveSafeIntSchema,
    offset: NonNegativeSafeIntSchema,
  })
  .strict();

export const CodeCollabV3QueryFileLocateSeekSchema = z
  .object({
    status: z.literal('ok'),
    version: CodeCollabV3OpaqueTokenSchema,
    seekCursor: CodeCollabV3OpaqueTokenSchema,
  })
  .strict();

export const CodeCollabV3QueryFileLocateOutOfBoundsSchema = z
  .object({
    status: z.literal('ok'),
    version: CodeCollabV3OpaqueTokenSchema,
    outOfBounds: z.literal(true),
  })
  .strict();

export const CodeCollabV3QueryFileUnchangedSchema = z
  .object({
    status: z.literal('unchanged'),
    version: CodeCollabV3OpaqueTokenSchema,
  })
  .strict();
export type CodeCollabV3QueryFileUnchanged = z.infer<typeof CodeCollabV3QueryFileUnchangedSchema>;

export const CodeCollabV3QueryFileResponseSchema = z.union([
  CodeCollabV3QueryFileOkSchema,
  CodeCollabV3QueryFileLocateFoundSchema,
  CodeCollabV3QueryFileLocateSeekSchema,
  CodeCollabV3QueryFileLocateOutOfBoundsSchema,
  CodeCollabV3QueryFileUnchangedSchema,
  CodeCollabV3ErrorResponseSchema,
]);
export type CodeCollabV3QueryFileResponse = z.infer<typeof CodeCollabV3QueryFileResponseSchema>;

export const CodeCollabV3QueryDirResponseSchema = z.discriminatedUnion('status', [
  CodeCollabV3QueryDirOkSchema,
  CodeCollabV3UnchangedResponseSchema,
  CodeCollabV3ErrorResponseSchema,
]);
export type CodeCollabV3QueryDirResponse = z.infer<typeof CodeCollabV3QueryDirResponseSchema>;

export const CodeCollabV3QuerySearchResponseSchema = z.discriminatedUnion('status', [
  CodeCollabV3QuerySearchOkSchema,
  CodeCollabV3UnchangedResponseSchema,
  CodeCollabV3ErrorResponseSchema,
]);
export type CodeCollabV3QuerySearchResponse = z.infer<typeof CodeCollabV3QuerySearchResponseSchema>;

export const CodeCollabV3QueryCheckResponseSchema = z.discriminatedUnion('status', [
  CodeCollabV3QueryCheckOkSchema,
  CodeCollabV3UnchangedResponseSchema,
  CodeCollabV3ErrorResponseSchema,
]);
export type CodeCollabV3QueryCheckResponse = z.infer<typeof CodeCollabV3QueryCheckResponseSchema>;

export const CodeCollabV3QueryResponseSchema = z.union([
  CodeCollabV3QueryDirOkSchema,
  CodeCollabV3QuerySearchOkSchema,
  CodeCollabV3QueryCheckOkSchema,
  CodeCollabV3QueryFileOkSchema,
  CodeCollabV3QueryFileLocateFoundSchema,
  CodeCollabV3QueryFileLocateSeekSchema,
  CodeCollabV3QueryFileLocateOutOfBoundsSchema,
  CodeCollabV3UnchangedResponseSchema,
  CodeCollabV3QueryFileUnchangedSchema,
  CodeCollabV3ErrorResponseSchema,
]);
export type CodeCollabV3QueryResponse = z.infer<typeof CodeCollabV3QueryResponseSchema>;

function validateUnchangedAgainstRequest<T extends { status: string; revision?: string }>(
  request: { ifRevision?: string },
  parsed:
    | { readonly success: true; readonly data: T }
    | { readonly success: false; readonly error: z.ZodError }
) {
  if (!parsed.success) return parsed;
  if (
    parsed.data.status === 'unchanged' &&
    (typeof request.ifRevision !== 'string' || parsed.data.revision !== request.ifRevision)
  ) {
    return {
      success: false as const,
      error: new z.ZodError([
        {
          code: z.ZodIssueCode.custom,
          path: ['revision'],
          message:
            request.ifRevision === undefined
              ? 'unchanged response requires request.ifRevision'
              : 'unchanged response revision must match request.ifRevision',
        },
      ]),
    };
  }
  return parsed;
}

function zodCustomFailure(path: (string | number)[], message: string) {
  return {
    success: false as const,
    error: new z.ZodError([{ code: z.ZodIssueCode.custom, path, message }]),
  };
}

function validateContiguousBlocks(input: {
  readonly blocks: readonly CodeCollabV3Block[];
  readonly startOffset: number;
  readonly maxLength: number;
  readonly expectedVersion?: string;
  readonly expectedTotalBytes?: number;
  readonly allowedEncodings: readonly CodeCollabV3BlockEncoding[];
  readonly nextOffset: number | null;
  readonly pathPrefix: (string | number)[];
}): { readonly success: true } | { readonly success: false; readonly error: z.ZodError } {
  const {
    blocks,
    startOffset,
    maxLength,
    expectedVersion,
    expectedTotalBytes,
    allowedEncodings,
    nextOffset,
    pathPrefix,
  } = input;
  const allowed = new Set<CodeCollabV3BlockEncoding>(allowedEncodings);
  if (blocks.length === 0) {
    if (nextOffset !== null) {
      return zodCustomFailure(
        [...pathPrefix, 'nextOffset'],
        'Empty block response must have nextOffset: null'
      );
    }
    return { success: true };
  }
  const version = expectedVersion ?? blocks[0]!.version;
  const totalBytes = expectedTotalBytes ?? blocks[0]!.totalBytes;
  const rangeEnd = Math.min(totalBytes, startOffset + maxLength);
  let cursor = startOffset;
  let totalRaw = 0;
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    if (!allowed.has(block.encoding)) {
      return zodCustomFailure(
        [...pathPrefix, i, 'encoding'],
        `Encoding '${block.encoding}' was not requested in acceptEncodings`
      );
    }
    if (block.version !== version) {
      return zodCustomFailure(
        [...pathPrefix, i, 'version'],
        'Block version does not match expected file version'
      );
    }
    if (block.totalBytes !== totalBytes) {
      return zodCustomFailure(
        [...pathPrefix, i, 'totalBytes'],
        'Block totalBytes does not match expected totalBytes'
      );
    }
    if (block.offset !== cursor) {
      return zodCustomFailure(
        [...pathPrefix, i, 'offset'],
        'Blocks must be contiguous starting at requested offset'
      );
    }
    cursor += block.rawLength;
    totalRaw += block.rawLength;
    if (cursor > rangeEnd || totalRaw > CODE_COLLAB_V3_MAX_READ_LENGTH) {
      return zodCustomFailure(
        [...pathPrefix, i, 'rawLength'],
        'Block exceeds requested range or 262,144-byte raw limit'
      );
    }
  }
  if (nextOffset !== null) {
    if (nextOffset !== cursor || nextOffset <= startOffset || nextOffset >= rangeEnd) {
      return zodCustomFailure(
        [...pathPrefix, 'nextOffset'],
        'nextOffset must advance strictly within the requested range'
      );
    }
  } else if (cursor !== rangeEnd) {
    return zodCustomFailure(
      [...pathPrefix, 'nextOffset'],
      'nextOffset: null is only valid when the requested range or EOF is reached'
    );
  }
  return { success: true };
}

export function safeParseCodeCollabV3QueryResponseForRequest(
  request: CodeCollabV3QueryRequest,
  raw: unknown
) {
  if (request.kind === 'dir') {
    return validateUnchangedAgainstRequest(
      request,
      CodeCollabV3QueryDirResponseSchema.safeParse(raw)
    );
  }
  if (request.kind === 'search') {
    return validateUnchangedAgainstRequest(
      request,
      CodeCollabV3QuerySearchResponseSchema.safeParse(raw)
    );
  }
  if (request.kind === 'file') {
    const parsed = CodeCollabV3QueryFileResponseSchema.safeParse(raw);
    if (!parsed.success) return parsed;
    const data = parsed.data;
    if (data.status === 'error') return parsed;
    if (request.locateLine !== undefined) {
      if (data.status !== 'ok' || 'file' in data) {
        return zodCustomFailure(
          ['status'],
          'locateLine request expects a locateLine response or error'
        );
      }
      if ('line' in data && data.line !== request.locateLine) {
        return zodCustomFailure(['line'], 'locateLine response line must match requested line');
      }
      return parsed;
    }
    if (data.status === 'unchanged') {
      if (request.knownDigest === undefined) {
        return zodCustomFailure(['status'], 'unchanged file response requires request.knownDigest');
      }
      return parsed;
    }
    if (!('file' in data)) {
      return zodCustomFailure(
        ['file'],
        'Non-locateLine file query must return a file descriptor, unchanged, or error'
      );
    }
    if (request.requireDigest === true && data.file.digest === undefined) {
      return zodCustomFailure(['file', 'digest'], 'requireDigest: true requires file.digest');
    }
    const allowChunkedBinaryLimit =
      request.requireDigest === false &&
      request.knownDigest === undefined &&
      (request.knownKeys === undefined || request.knownKeys.length === 0);
    if (
      data.file.kind === 'binary' &&
      data.file.rawBytes >
        (allowChunkedBinaryLimit
          ? CODE_COLLAB_V3_MAX_FILE_READ_BYTES
          : CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES)
    ) {
      return zodCustomFailure(
        ['file', 'rawBytes'],
        allowChunkedBinaryLimit
          ? 'Binary file rawBytes exceeds 100 MiB chunked read limit'
          : 'Binary preview rawBytes exceeds 5 MiB limit'
      );
    }
    const allowedEncodings = request.acceptEncodings ?? (['raw'] as const);
    const inlineAllowed = (request.inlineBudgetBytes ?? 0) > 0;
    if (data.inlineBlocks !== undefined) {
      if (!inlineAllowed && data.inlineBlocks.length > 0) {
        return zodCustomFailure(
          ['inlineBlocks'],
          'inlineBlocks are not allowed when inlineBudgetBytes is omitted or 0'
        );
      }
      const startOffset = request.inlineRange?.offset ?? 0;
      const maxLength = request.inlineRange?.length ?? CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES;
      const nextOffset = data.nextOffset ?? null;
      const blockCheck = validateContiguousBlocks({
        blocks: data.inlineBlocks,
        startOffset,
        maxLength,
        expectedVersion: data.file.version,
        expectedTotalBytes: data.file.rawBytes,
        allowedEncodings,
        nextOffset,
        pathPrefix: ['inlineBlocks'],
      });
      if (!blockCheck.success) return blockCheck;
    } else if (data.nextOffset !== undefined) {
      return zodCustomFailure(['nextOffset'], 'nextOffset requires inlineBlocks');
    }
    return parsed;
  }
  const parsed = validateUnchangedAgainstRequest(
    request,
    CodeCollabV3QueryCheckResponseSchema.safeParse(raw)
  );
  if (!parsed.success) return parsed;
  if (parsed.data.status === 'ok') {
    for (const entry of parsed.data.entries) {
      if ('index' in entry && entry.index >= request.paths.length) {
        return zodCustomFailure(['entries'], 'Check entry index out of bounds for requested paths');
      }
    }
  }
  return parsed;
}

export const CodeCollabV3ReadRequestSchema = z
  .object({
    ...CodeCollabV3CommonRequestFields,
    handle: CodeCollabV3OpaqueTokenSchema,
    offset: NonNegativeSafeIntSchema,
    length: z.number().int().min(1).max(CODE_COLLAB_V3_MAX_READ_LENGTH),
    acceptEncodings: CodeCollabV3AcceptEncodingsSchema.optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.offset + val.length > Number.MAX_SAFE_INTEGER) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['length'],
        message: 'Read offset + length exceeds MAX_SAFE_INTEGER',
      });
    }
  });
export type CodeCollabV3ReadRequest = z.infer<typeof CodeCollabV3ReadRequestSchema>;

export const CodeCollabV3ReadOkSchema = z
  .object({
    status: z.literal('ok'),
    blocks: CodeCollabV3BlocksSchema,
    nextOffset: NonNegativeSafeIntSchema.nullable(),
  })
  .strict();
export type CodeCollabV3ReadOk = z.infer<typeof CodeCollabV3ReadOkSchema>;

export const CodeCollabV3ReadResponseSchema = z.discriminatedUnion('status', [
  CodeCollabV3ReadOkSchema,
  CodeCollabV3ErrorResponseSchema,
]);
export type CodeCollabV3ReadResponse = z.infer<typeof CodeCollabV3ReadResponseSchema>;

export function safeParseCodeCollabV3ReadResponseForRequest(
  request: CodeCollabV3ReadRequest,
  raw: unknown
) {
  const parsed = CodeCollabV3ReadResponseSchema.safeParse(raw);
  if (!parsed.success || parsed.data.status !== 'ok') return parsed;
  const check = validateContiguousBlocks({
    blocks: parsed.data.blocks,
    startOffset: request.offset,
    maxLength: request.length,
    allowedEncodings: request.acceptEncodings ?? (['raw'] as const),
    nextOffset: parsed.data.nextOffset,
    pathPrefix: ['blocks'],
  });
  return check.success ? parsed : check;
}

export const CodeCollabV3DiffSourceSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('current'),
      scope: z.enum(['branch', 'uncommitted']).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('turn'),
      turnId: identifierSchema,
    })
    .strict(),
]);
export type CodeCollabV3DiffSource = z.infer<typeof CodeCollabV3DiffSourceSchema>;

export const CodeCollabV3DiffRequestSchema = z
  .object({
    ...CodeCollabV3ListCommonRequestFields,
    source: CodeCollabV3DiffSourceSchema,
    comparisonId: CodeCollabV3OpaqueTokenSchema.optional(),
    focusPath: CodeCollabV3RelativePathSchema.optional(),
    path: CodeCollabV3RelativePathSchema.optional(),
    paths: z
      .array(CodeCollabV3RelativePathSchema)
      .min(1)
      .max(CODE_COLLAB_V3_MAX_DIFF_BATCH_PATHS)
      .refine((items) => new Set(items).size === items.length, 'paths must be distinct')
      .optional(),
    inlineBudgetBytes: CodeCollabV3InlineBudgetBytesSchema.optional(),
    knownKeys: CodeCollabV3KnownKeysSchema.optional(),
    acceptEncodings: CodeCollabV3AcceptEncodingsSchema.optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    rejectCursorWithIfRevision(val, ctx);
    const hasInline = (val.inlineBudgetBytes ?? 0) > 0;
    if (val.path !== undefined && val.paths !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['paths'],
        message: 'paths cannot be combined with path',
      });
    }
    if (val.path !== undefined && val.focusPath !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['focusPath'],
        message: 'focusPath cannot be combined with path',
      });
    }
    if (val.paths !== undefined) {
      if (val.comparisonId === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['comparisonId'],
          message: 'paths batch detail request requires comparisonId',
        });
      }
      if (val.focusPath !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['focusPath'],
          message: 'paths cannot be combined with focusPath',
        });
      }
      if (hasInline || val.knownKeys !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['inlineBudgetBytes'],
          message: 'paths batch detail request cannot request inline payloads',
        });
      }
    }
    if (val.ifRevision !== undefined) {
      if (val.path !== undefined || val.paths !== undefined || hasInline) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ifRevision'],
          message: 'ifRevision cannot be combined with path, paths, or inline options',
        });
      }
    }
    if (hasInline) {
      if (val.cursor !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['inlineBudgetBytes'],
          message: 'inlineBudgetBytes cannot be combined with cursor',
        });
      }
      if (val.path === undefined && val.focusPath === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['inlineBudgetBytes'],
          message: 'inlineBudgetBytes requires path or focusPath',
        });
      }
    }
    if (val.path === undefined && val.paths === undefined && val.comparisonId !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['comparisonId'],
        message: 'List-mode diff cannot take comparisonId',
      });
    }
  });
export type CodeCollabV3DiffRequest = z.infer<typeof CodeCollabV3DiffRequestSchema>;

export const CodeCollabV3DiffSideDescriptorSchema = z
  .object({
    handle: CodeCollabV3OpaqueTokenSchema,
    version: CodeCollabV3OpaqueTokenSchema,
    rawBytes: BoundedDiffRawBytesSchema,
    digest: CodeCollabV3Sha256DigestSchema,
    blockBytes: z.number().int().min(1).max(CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES),
    format: CodeCollabV2TextFormatSchema.optional(),
  })
  .strict();
export type CodeCollabV3DiffSideDescriptor = z.infer<typeof CodeCollabV3DiffSideDescriptorSchema>;

export const CodeCollabV3DiffPatchSegmentDescriptorSchema = z
  .object({
    comparisonId: CodeCollabV3OpaqueTokenSchema.optional(),
    path: CodeCollabV3RelativePathSchema.optional(),
    handle: CodeCollabV3OpaqueTokenSchema,
    version: CodeCollabV3OpaqueTokenSchema,
    segmentIndex: NonNegativeSafeIntSchema,
    oldStartLine: NonNegativeSafeIntSchema,
    oldLineCount: NonNegativeSafeIntSchema,
    newStartLine: NonNegativeSafeIntSchema,
    newLineCount: NonNegativeSafeIntSchema,
    skippedLines: NonNegativeSafeIntSchema.optional(),
    rawBytes: BoundedDiffRawBytesSchema,
    blockBytes: z.number().int().min(1).max(CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES),
    digest: CodeCollabV3Sha256DigestSchema,
    continued: z.boolean().optional(),
  })
  .strict();
export type CodeCollabV3DiffPatchSegmentDescriptor = z.infer<
  typeof CodeCollabV3DiffPatchSegmentDescriptorSchema
>;

export const CodeCollabV3DiffPatchStatusSchema = z.enum([
  'deferred',
  'available',
  'too_large',
  'not_changed',
  'unavailable',
]);
export type CodeCollabV3DiffPatchStatus = z.infer<typeof CodeCollabV3DiffPatchStatusSchema>;

export const CodeCollabV3DiffPatchDescriptorSchema = z
  .object({
    status: CodeCollabV3DiffPatchStatusSchema,
    segments: z
      .array(CodeCollabV3DiffPatchSegmentDescriptorSchema)
      .max(CODE_COLLAB_V3_MAX_LIMIT)
      .optional(),
    nextCursor: CodeCollabV3OpaqueTokenSchema.nullable().optional(),
  })
  .strict();
export type CodeCollabV3DiffPatchDescriptor = z.infer<typeof CodeCollabV3DiffPatchDescriptorSchema>;

export const CodeCollabV3DiffInlineSideBlocksSchema = z
  .object({
    side: z.enum(['base', 'head']),
    blocks: CodeCollabV3BlocksSchema,
    nextOffset: NonNegativeSafeIntSchema.nullable().optional(),
  })
  .strict();
export type CodeCollabV3DiffInlineSideBlocks = z.infer<
  typeof CodeCollabV3DiffInlineSideBlocksSchema
>;

export const CodeCollabV3DiffInlinePatchSchema = z
  .object({
    segment: CodeCollabV3DiffPatchSegmentDescriptorSchema,
    blocks: CodeCollabV3BlocksSchema,
  })
  .strict();
export type CodeCollabV3DiffInlinePatch = z.infer<typeof CodeCollabV3DiffInlinePatchSchema>;

export const CodeCollabV3DiffFileDetailSchema = z
  .object({
    path: CodeCollabV3RelativePathSchema,
    previousPath: CodeCollabV3RelativePathSchema.optional(),
    status: z
      .enum(['ok', 'binary', 'missing', 'too_large', 'not_changed', 'unavailable'])
      .optional(),
    base: CodeCollabV3DiffSideDescriptorSchema.nullable(),
    head: CodeCollabV3DiffSideDescriptorSchema.nullable(),
    patch: CodeCollabV3DiffPatchDescriptorSchema.optional(),
    inlineBlocks: CodeCollabV3DiffInlineSideBlocksSchema.optional(),
    inlinePatch: CodeCollabV3DiffInlinePatchSchema.optional(),
  })
  .strict();
export type CodeCollabV3DiffFileDetail = z.infer<typeof CodeCollabV3DiffFileDetailSchema>;

export const CodeCollabV3DiffEntrySchema = z.union([
  z
    .object({
      path: CodeCollabV3RelativePathSchema,
      previousPath: CodeCollabV3RelativePathSchema.optional(),
      status: z.enum(['ok', 'binary', 'missing', 'too_large', 'unavailable']),
      add: z.number().int().nonnegative().safe().optional(),
      del: z.number().int().nonnegative().safe().optional(),
      version: CodeCollabV3OpaqueTokenSchema.optional(),
    })
    .strict(),
  CodeCollabV3ItemTooLargeEntrySchema,
]);
export type CodeCollabV3DiffEntry = z.infer<typeof CodeCollabV3DiffEntrySchema>;

const CodeCollabV3DiffBaseTitleSchema = z
  .string()
  .trim()
  .min(1)
  .max(1024)
  .refine(
    (value) => !value.includes('\0') && !CONTROL_CHARS_RE.test(value),
    'base must not contain control characters'
  );

export const CodeCollabV3DiffOkSchema = z
  .object({
    ...CodeCollabV3OkPageBaseFields,
    consistency: z.literal('snapshot'),
    entries: z.array(CodeCollabV3DiffEntrySchema).max(CODE_COLLAB_V3_MAX_LIMIT),
    comparisonId: CodeCollabV3OpaqueTokenSchema,
    base: CodeCollabV3DiffBaseTitleSchema.optional(),
    focusDetail: CodeCollabV3DiffFileDetailSchema.optional(),
  })
  .strict()
  .superRefine(validateOkPageInvariants);
export type CodeCollabV3DiffOk = z.infer<typeof CodeCollabV3DiffOkSchema>;

export const CodeCollabV3DiffDetailsOkSchema = z
  .object({
    status: z.literal('ok'),
    comparisonId: CodeCollabV3OpaqueTokenSchema,
    base: CodeCollabV3DiffBaseTitleSchema.optional(),
    details: z.array(CodeCollabV3DiffFileDetailSchema).max(CODE_COLLAB_V3_MAX_DIFF_BATCH_PATHS),
    nextCursor: CodeCollabV3OpaqueTokenSchema.nullable(),
  })
  .strict();
export type CodeCollabV3DiffDetailsOk = z.infer<typeof CodeCollabV3DiffDetailsOkSchema>;

export const CodeCollabV3DiffResponseSchema = z.union([
  CodeCollabV3DiffOkSchema,
  CodeCollabV3DiffDetailsOkSchema,
  CodeCollabV3UnchangedResponseSchema,
  CodeCollabV3ErrorResponseSchema,
]);
export type CodeCollabV3DiffResponse = z.infer<typeof CodeCollabV3DiffResponseSchema>;

function validateDiffInlineBlocks(
  detail: CodeCollabV3DiffFileDetail,
  inlineAllowed: boolean,
  allowedEncodings: readonly CodeCollabV3BlockEncoding[],
  pathPrefix: (string | number)[]
):
  | { readonly success: true; readonly blockCount: number; readonly rawBytes: number }
  | { readonly success: false; readonly error: z.ZodError } {
  let blockCount = 0;
  let rawBytes = 0;
  if (detail.inlineBlocks !== undefined) {
    if (!inlineAllowed) {
      return zodCustomFailure(
        [...pathPrefix, 'inlineBlocks'],
        'inlineBlocks are not allowed when inlineBudgetBytes is omitted or 0'
      );
    }
    const sideInline = detail.inlineBlocks;
    const descriptor = sideInline.side === 'base' ? detail.base : detail.head;
    if (!descriptor) {
      return zodCustomFailure(
        [...pathPrefix, 'inlineBlocks'],
        `inlineBlocks side '${sideInline.side}' has no matching descriptor`
      );
    }
    const check = validateContiguousBlocks({
      blocks: sideInline.blocks,
      startOffset: 0,
      maxLength: Math.max(1, descriptor.rawBytes),
      expectedVersion: descriptor.version,
      expectedTotalBytes: descriptor.rawBytes,
      allowedEncodings,
      nextOffset: sideInline.nextOffset ?? null,
      pathPrefix: [...pathPrefix, 'inlineBlocks', 'blocks'],
    });
    if (!check.success) return check;
    blockCount += sideInline.blocks.length;
    for (const b of sideInline.blocks) rawBytes += b.rawLength;
  }
  if (detail.inlinePatch !== undefined) {
    if (!inlineAllowed) {
      return zodCustomFailure(
        [...pathPrefix, 'inlinePatch'],
        'inlinePatch is not allowed when inlineBudgetBytes is omitted or 0'
      );
    }
    const seg = detail.inlinePatch.segment;
    const check = validateContiguousBlocks({
      blocks: detail.inlinePatch.blocks,
      startOffset: 0,
      maxLength: Math.max(1, seg.rawBytes),
      expectedVersion: seg.version,
      expectedTotalBytes: seg.rawBytes,
      allowedEncodings,
      nextOffset: null,
      pathPrefix: [...pathPrefix, 'inlinePatch', 'blocks'],
    });
    if (!check.success) return check;
    blockCount += detail.inlinePatch.blocks.length;
    for (const b of detail.inlinePatch.blocks) rawBytes += b.rawLength;
  }
  if (
    blockCount > CODE_COLLAB_V3_MAX_BLOCKS_PER_RESPONSE ||
    rawBytes > CODE_COLLAB_V3_MAX_READ_LENGTH
  ) {
    return zodCustomFailure(
      pathPrefix,
      'Inline diff blocks exceed per-response block count or 262,144-byte raw limit'
    );
  }
  return { success: true, blockCount, rawBytes };
}

export function safeParseCodeCollabV3DiffResponseForRequest(
  request: CodeCollabV3DiffRequest,
  raw: unknown
) {
  const isDetailMode = request.path !== undefined || request.paths !== undefined;
  const parsed = validateUnchangedAgainstRequest(
    request,
    CodeCollabV3DiffResponseSchema.safeParse(raw)
  );
  if (!parsed.success) return parsed;
  const data = parsed.data;
  if (data.status !== 'ok') return parsed;

  if (request.comparisonId !== undefined && data.comparisonId !== request.comparisonId) {
    return zodCustomFailure(
      ['comparisonId'],
      'Response comparisonId must match requested comparisonId'
    );
  }
  const inlineAllowed = (request.inlineBudgetBytes ?? 0) > 0;
  const allowedEncodings = request.acceptEncodings ?? (['raw'] as const);

  if (isDetailMode) {
    if (!('details' in data)) {
      return zodCustomFailure(['details'], 'path/paths diff request expects details response');
    }
    if (request.path !== undefined) {
      if (data.details.length > 1) {
        return zodCustomFailure(['details'], 'Single-path diff request returned multiple details');
      }
      if (data.details[0] && data.details[0].path !== request.path) {
        return zodCustomFailure(
          ['details', 0, 'path'],
          'Detail path does not match requested path'
        );
      }
    }
    if (request.paths !== undefined) {
      if (data.details.length > request.paths.length) {
        return zodCustomFailure(
          ['details'],
          'Batch diff response returned more details than requested'
        );
      }
      for (let i = 0; i < data.details.length; i += 1) {
        if (data.details[i]!.path !== request.paths[i]) {
          return zodCustomFailure(
            ['details', i, 'path'],
            'Batch diff details must be an ordered prefix of requested paths'
          );
        }
      }
    }
    let totalBlocks = 0;
    let totalRaw = 0;
    for (let i = 0; i < data.details.length; i += 1) {
      const check = validateDiffInlineBlocks(
        data.details[i]!,
        inlineAllowed && request.path !== undefined,
        allowedEncodings,
        ['details', i]
      );
      if (!check.success) return check;
      totalBlocks += check.blockCount;
      totalRaw += check.rawBytes;
      if (
        totalBlocks > CODE_COLLAB_V3_MAX_BLOCKS_PER_RESPONSE ||
        totalRaw > CODE_COLLAB_V3_MAX_READ_LENGTH
      ) {
        return zodCustomFailure(
          ['details'],
          'Combined inline diff blocks exceed per-response limits'
        );
      }
    }
    return parsed;
  }

  if (!('entries' in data)) {
    return zodCustomFailure(['entries'], 'List-mode diff request expects entries page response');
  }
  if (data.focusDetail !== undefined) {
    if (request.focusPath === undefined || data.focusDetail.path !== request.focusPath) {
      return zodCustomFailure(['focusDetail'], 'focusDetail requires matching request.focusPath');
    }
    const check = validateDiffInlineBlocks(data.focusDetail, inlineAllowed, allowedEncodings, [
      'focusDetail',
    ]);
    if (!check.success) return check;
  }
  return parsed;
}

export const CodeCollabV3DiffReadItemSchema = z
  .object({
    handle: CodeCollabV3OpaqueTokenSchema,
    offset: NonNegativeSafeIntSchema,
    length: z.number().int().min(1).max(CODE_COLLAB_V3_MAX_READ_LENGTH),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.offset + val.length > Number.MAX_SAFE_INTEGER) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['length'],
        message: 'Read offset + length exceeds MAX_SAFE_INTEGER',
      });
    }
  });
export type CodeCollabV3DiffReadItem = z.infer<typeof CodeCollabV3DiffReadItemSchema>;

export const CodeCollabV3DiffReadRequestSchema = z
  .object({
    ...CodeCollabV3CommonRequestFields,
    comparisonId: CodeCollabV3OpaqueTokenSchema,
    reads: z
      .array(CodeCollabV3DiffReadItemSchema)
      .min(1)
      .max(CODE_COLLAB_V3_MAX_DIFF_READS)
      .superRefine((reads, ctx) => {
        let total = 0;
        for (let i = 0; i < reads.length; i += 1) {
          total += reads[i]!.length;
          if (total > CODE_COLLAB_V3_MAX_READ_LENGTH) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [i, 'length'],
              message: 'Total requested length across diff-read items exceeds 262,144 bytes',
            });
            break;
          }
        }
      }),
    acceptEncodings: CodeCollabV3AcceptEncodingsSchema.optional(),
  })
  .strict();
export type CodeCollabV3DiffReadRequest = z.infer<typeof CodeCollabV3DiffReadRequestSchema>;

export const CodeCollabV3DiffReadResultItemErrorSchema = z
  .object({
    code: CodeCollabV3ErrorCodeSchema,
    retryable: z.boolean().optional(),
  })
  .strict();

export const CodeCollabV3DiffReadResultItemSchema = z
  .object({
    index: z
      .number()
      .int()
      .min(0)
      .max(CODE_COLLAB_V3_MAX_DIFF_READS - 1),
    blocks: CodeCollabV3BlocksSchema.optional(),
    nextOffset: NonNegativeSafeIntSchema.nullable().optional(),
    error: CodeCollabV3DiffReadResultItemErrorSchema.optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const hasError = val.error !== undefined;
    const hasBlocks = val.blocks !== undefined;
    const hasNextOffset = val.nextOffset !== undefined;
    if (hasError && (hasBlocks || hasNextOffset)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['error'],
        message: 'diff-read result item cannot contain both error and blocks/nextOffset',
      });
    }
    if (!hasError && (!hasBlocks || !hasNextOffset)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['blocks'],
        message: 'diff-read result item must contain either error or both blocks and nextOffset',
      });
    }
  });
export type CodeCollabV3DiffReadResultItem = z.infer<typeof CodeCollabV3DiffReadResultItemSchema>;

export const CodeCollabV3DiffReadOkSchema = z
  .object({
    status: z.literal('ok'),
    results: z
      .array(CodeCollabV3DiffReadResultItemSchema)
      .min(1)
      .max(CODE_COLLAB_V3_MAX_DIFF_READS),
    nextIndex: z
      .number()
      .int()
      .min(0)
      .max(CODE_COLLAB_V3_MAX_DIFF_READS - 1)
      .nullable(),
  })
  .strict();
export type CodeCollabV3DiffReadOk = z.infer<typeof CodeCollabV3DiffReadOkSchema>;

export const CodeCollabV3DiffReadResponseSchema = z.discriminatedUnion('status', [
  CodeCollabV3DiffReadOkSchema,
  CodeCollabV3ErrorResponseSchema,
]);
export type CodeCollabV3DiffReadResponse = z.infer<typeof CodeCollabV3DiffReadResponseSchema>;

export function safeParseCodeCollabV3DiffReadResponseForRequest(
  request: CodeCollabV3DiffReadRequest,
  raw: unknown
) {
  const parsed = CodeCollabV3DiffReadResponseSchema.safeParse(raw);
  if (!parsed.success || parsed.data.status !== 'ok') return parsed;
  const { results, nextIndex } = parsed.data;
  if (results.length > request.reads.length) {
    return zodCustomFailure(['results'], 'diff-read returned more results than requested reads');
  }
  const allowedEncodings = request.acceptEncodings ?? (['raw'] as const);
  let totalBlocks = 0;
  let totalRaw = 0;
  for (let i = 0; i < results.length; i += 1) {
    const item = results[i]!;
    if (item.index !== i) {
      return zodCustomFailure(
        ['results', i, 'index'],
        'diff-read results must be ordered sequentially starting at index 0'
      );
    }
    const isLast = i === results.length - 1;
    if (item.blocks !== undefined) {
      const reqItem = request.reads[i]!;
      const blockCheck = validateContiguousBlocks({
        blocks: item.blocks,
        startOffset: reqItem.offset,
        maxLength: reqItem.length,
        allowedEncodings,
        nextOffset: item.nextOffset ?? null,
        pathPrefix: ['results', i, 'blocks'],
      });
      if (!blockCheck.success) return blockCheck;
      if (!isLast && item.nextOffset !== null) {
        return zodCustomFailure(
          ['results', i, 'nextOffset'],
          'Only the last diff-read result item may be a short read'
        );
      }
      totalBlocks += item.blocks.length;
      for (const b of item.blocks) totalRaw += b.rawLength;
      if (
        totalBlocks > CODE_COLLAB_V3_MAX_BLOCKS_PER_RESPONSE ||
        totalRaw > CODE_COLLAB_V3_MAX_READ_LENGTH
      ) {
        return zodCustomFailure(
          ['results', i, 'blocks'],
          'Combined diff-read blocks exceed per-response limits'
        );
      }
    }
  }
  const last = results[results.length - 1]!;
  const lastIsShortRead = last.error === undefined && last.nextOffset !== null;
  if (lastIsShortRead) {
    if (nextIndex !== last.index) {
      return zodCustomFailure(
        ['nextIndex'],
        'Short-read diff-read response must set nextIndex to the short-read item index'
      );
    }
  } else if (results.length < request.reads.length) {
    if (nextIndex !== results.length) {
      return zodCustomFailure(
        ['nextIndex'],
        'Incomplete diff-read batch must set nextIndex to the first unprocessed item'
      );
    }
  } else if (nextIndex !== null) {
    return zodCustomFailure(['nextIndex'], 'Completed diff-read batch must set nextIndex to null');
  }
  return parsed;
}

export const CodeCollabV3SaveSingleRequestSchema = z
  .object({
    ...CodeCollabV3CommonRequestFields,
    op: z.literal('single'),
    saveId: CodeCollabV3SaveIdSchema,
    path: CodeCollabV3RelativePathSchema,
    baseVersion: CodeCollabV3OpaqueTokenSchema,
    baseDigest: CodeCollabV3Sha256DigestSchema,
    newDigest: CodeCollabV3Sha256DigestSchema,
    rawBytes: z.number().int().min(0).max(CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES),
    format: CodeCollabV2TextFormatSchema.optional(),
    data: z.string(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const decodedLen = codeCollabV3Base64DecodedByteLength(val.data);
    if (decodedLen === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['data'],
        message: 'Save data must be standard padded base64',
      });
    } else if (decodedLen !== val.rawBytes) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['data'],
        message: 'Decoded save data length must equal rawBytes',
      });
    }
  });
export type CodeCollabV3SaveSingleRequest = z.infer<typeof CodeCollabV3SaveSingleRequestSchema>;

export const CodeCollabV3SaveBeginRequestSchema = z
  .object({
    ...CodeCollabV3CommonRequestFields,
    op: z.literal('begin'),
    saveId: CodeCollabV3SaveIdSchema,
    path: CodeCollabV3RelativePathSchema,
    baseVersion: CodeCollabV3OpaqueTokenSchema,
    baseDigest: CodeCollabV3Sha256DigestSchema,
    newDigest: CodeCollabV3Sha256DigestSchema,
    rawBytes: z.number().int().min(0).max(CODE_COLLAB_V3_MAX_TEXT_SAVE_BYTES),
    format: CodeCollabV2TextFormatSchema.optional(),
    maxBlockBytes: z.number().int().min(1).max(CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES),
  })
  .strict();
export type CodeCollabV3SaveBeginRequest = z.infer<typeof CodeCollabV3SaveBeginRequestSchema>;

export const CodeCollabV3SavePutRequestSchema = z
  .object({
    ...CodeCollabV3CommonRequestFields,
    op: z.literal('put'),
    saveId: CodeCollabV3SaveIdSchema,
    uploadId: CodeCollabV3OpaqueTokenSchema,
    index: z
      .number()
      .int()
      .min(0)
      .max(CODE_COLLAB_V3_MAX_SAVE_BLOCKS - 1),
    data: z.string(),
    blockDigest: CodeCollabV3Sha256DigestSchema,
  })
  .strict()
  .superRefine((val, ctx) => {
    const decodedLen = codeCollabV3Base64DecodedByteLength(val.data);
    if (decodedLen === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['data'],
        message: 'Save put data must be standard padded base64',
      });
    } else if (decodedLen < 1 || decodedLen > CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['data'],
        message: 'Decoded save put data must be between 1 and 65,536 bytes',
      });
    }
  });
export type CodeCollabV3SavePutRequest = z.infer<typeof CodeCollabV3SavePutRequestSchema>;

export const CodeCollabV3SaveStatusRequestSchema = z
  .object({
    ...CodeCollabV3CommonRequestFields,
    op: z.literal('status'),
    saveId: CodeCollabV3SaveIdSchema,
  })
  .strict();
export type CodeCollabV3SaveStatusRequest = z.infer<typeof CodeCollabV3SaveStatusRequestSchema>;

export const CodeCollabV3SaveCommitRequestSchema = z
  .object({
    ...CodeCollabV3CommonRequestFields,
    op: z.literal('commit'),
    saveId: CodeCollabV3SaveIdSchema,
    uploadId: CodeCollabV3OpaqueTokenSchema,
  })
  .strict();
export type CodeCollabV3SaveCommitRequest = z.infer<typeof CodeCollabV3SaveCommitRequestSchema>;

export const CodeCollabV3SaveAbortRequestSchema = z
  .object({
    ...CodeCollabV3CommonRequestFields,
    op: z.literal('abort'),
    saveId: CodeCollabV3SaveIdSchema,
    uploadId: CodeCollabV3OpaqueTokenSchema,
  })
  .strict();
export type CodeCollabV3SaveAbortRequest = z.infer<typeof CodeCollabV3SaveAbortRequestSchema>;

export const CodeCollabV3SaveRequestSchema = z.discriminatedUnion('op', [
  CodeCollabV3SaveSingleRequestSchema,
  CodeCollabV3SaveBeginRequestSchema,
  CodeCollabV3SavePutRequestSchema,
  CodeCollabV3SaveStatusRequestSchema,
  CodeCollabV3SaveCommitRequestSchema,
  CodeCollabV3SaveAbortRequestSchema,
]);
export type CodeCollabV3SaveRequest = z.infer<typeof CodeCollabV3SaveRequestSchema>;

export const CodeCollabV3SaveConflictReasonSchema = z.enum([
  'digest_mismatch',
  'file_deleted',
  'path_changed',
  'path_conflict',
  'too_large',
  'binary_file',
  'invalid_utf8',
]);
export type CodeCollabV3SaveConflictReason = z.infer<typeof CodeCollabV3SaveConflictReasonSchema>;

export const CodeCollabV3SaveConflictDiskStateSchema = z.enum([
  'readable_text',
  'readable',
  'deleted',
  'too_large',
  'binary',
  'invalid_encoding',
  'invalid_utf8',
  'path_conflict',
  'not_regular_file',
  'unavailable',
]);
export type CodeCollabV3SaveConflictDiskState = z.infer<
  typeof CodeCollabV3SaveConflictDiskStateSchema
>;

export const CodeCollabV3SaveConflictDiskRefSchema = z
  .object({
    handle: CodeCollabV3OpaqueTokenSchema,
    version: CodeCollabV3OpaqueTokenSchema,
    rawBytes: BoundedTextRawBytesSchema,
    kind: z.enum(['text', 'binary']).optional(),
    format: CodeCollabV2TextFormatSchema.optional(),
    digest: CodeCollabV3Sha256DigestSchema.optional(),
    blockBytes: z.number().int().min(1).max(CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES),
  })
  .strict();
export type CodeCollabV3SaveConflictDiskRef = z.infer<typeof CodeCollabV3SaveConflictDiskRefSchema>;

export const CodeCollabV3SaveConflictResponseSchema = z
  .object({
    status: z.literal('conflict'),
    reason: CodeCollabV3SaveConflictReasonSchema,
    baseDigest: CodeCollabV3Sha256DigestSchema,
    diskDigest: CodeCollabV3Sha256DigestSchema.optional(),
    diskState: CodeCollabV3SaveConflictDiskStateSchema,
    diskRef: CodeCollabV3SaveConflictDiskRefSchema.optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (
      val.diskRef !== undefined &&
      val.diskState !== 'readable_text' &&
      val.diskState !== 'readable'
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['diskRef'],
        message: 'diskRef is only allowed when diskState is readable_text or readable',
      });
    }
  });
export type CodeCollabV3SaveConflictResponse = z.infer<
  typeof CodeCollabV3SaveConflictResponseSchema
>;

export const CodeCollabV3SaveCommitOkSchema = z
  .object({
    status: z.literal('ok'),
    version: CodeCollabV3OpaqueTokenSchema,
    digest: CodeCollabV3Sha256DigestSchema,
    rawBytes: BoundedTextRawBytesSchema,
  })
  .strict();
export type CodeCollabV3SaveCommitOk = z.infer<typeof CodeCollabV3SaveCommitOkSchema>;

export const CodeCollabV3SaveBeginOkSchema = z
  .object({
    status: z.literal('ok'),
    uploadId: CodeCollabV3OpaqueTokenSchema,
    blockBytes: z.number().int().min(1).max(CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES),
    expiresAt: NonNegativeSafeIntSchema,
  })
  .strict();
export type CodeCollabV3SaveBeginOk = z.infer<typeof CodeCollabV3SaveBeginOkSchema>;

export const CodeCollabV3SavePutOkSchema = z
  .object({
    status: z.literal('ok'),
    index: z
      .number()
      .int()
      .min(0)
      .max(CODE_COLLAB_V3_MAX_SAVE_BLOCKS - 1),
    accepted: z.literal(true),
  })
  .strict();
export type CodeCollabV3SavePutOk = z.infer<typeof CodeCollabV3SavePutOkSchema>;

export const CodeCollabV3SaveUploadingStatusSchema = z
  .object({
    status: z.literal('uploading'),
    uploadId: CodeCollabV3OpaqueTokenSchema,
    blockBytes: z.number().int().min(1).max(CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES),
    expiresAt: NonNegativeSafeIntSchema,
    receivedBitmap: z.string().refine((value) => {
      const len = codeCollabV3Base64DecodedByteLength(value);
      return len !== null && len <= CODE_COLLAB_V3_MAX_BITMAP_BYTES;
    }, 'receivedBitmap must be standard padded base64 of at most 80 bytes'),
  })
  .strict();
export type CodeCollabV3SaveUploadingStatus = z.infer<typeof CodeCollabV3SaveUploadingStatusSchema>;

export const CodeCollabV3SaveCommittingStatusSchema = z
  .object({ status: z.literal('committing') })
  .strict();

export const CodeCollabV3SaveAbortedStatusSchema = z
  .object({
    status: z.literal('aborted'),
    uploadId: CodeCollabV3OpaqueTokenSchema.optional(),
  })
  .strict();

export const CodeCollabV3SaveUploadExpiredStatusSchema = z
  .object({ status: z.literal('upload_expired') })
  .strict();

export const CodeCollabV3SaveContentMatchesStatusSchema = z
  .object({
    status: z.literal('content_matches'),
    version: CodeCollabV3OpaqueTokenSchema.optional(),
    digest: CodeCollabV3Sha256DigestSchema.optional(),
    rawBytes: BoundedTextRawBytesSchema.optional(),
  })
  .strict();

export const CodeCollabV3SaveUnknownStatusSchema = z
  .object({ status: z.literal('unknown') })
  .strict();

export const CodeCollabV3SaveResponseSchema = z.union([
  CodeCollabV3SaveCommitOkSchema,
  CodeCollabV3SaveBeginOkSchema,
  CodeCollabV3SavePutOkSchema,
  CodeCollabV3SaveConflictResponseSchema,
  CodeCollabV3SaveUploadingStatusSchema,
  CodeCollabV3SaveCommittingStatusSchema,
  CodeCollabV3SaveAbortedStatusSchema,
  CodeCollabV3SaveUploadExpiredStatusSchema,
  CodeCollabV3SaveContentMatchesStatusSchema,
  CodeCollabV3SaveUnknownStatusSchema,
  CodeCollabV3ErrorResponseSchema,
]);
export type CodeCollabV3SaveResponse = z.infer<typeof CodeCollabV3SaveResponseSchema>;

export function safeParseCodeCollabV3SaveResponseForRequest(
  request: CodeCollabV3SaveRequest,
  raw: unknown
) {
  const parsed = CodeCollabV3SaveResponseSchema.safeParse(raw);
  if (!parsed.success) return parsed;
  const data = parsed.data;
  if (data.status === 'error') return parsed;

  switch (request.op) {
    case 'single': {
      if (data.status === 'ok' && 'version' in data) {
        if (data.digest !== request.newDigest || data.rawBytes !== request.rawBytes) {
          return zodCustomFailure(
            ['digest'],
            'single save ok receipt must match requested newDigest and rawBytes'
          );
        }
        return parsed;
      }
      if (data.status === 'conflict') {
        if (data.baseDigest !== request.baseDigest) {
          return zodCustomFailure(
            ['baseDigest'],
            'conflict baseDigest must match requested baseDigest'
          );
        }
        return parsed;
      }
      return zodCustomFailure(['status'], 'single save expects ok receipt, conflict, or error');
    }
    case 'begin': {
      if (data.status === 'ok' && 'uploadId' in data) {
        if (data.blockBytes > request.maxBlockBytes) {
          return zodCustomFailure(
            ['blockBytes'],
            'Negotiated blockBytes cannot exceed requested maxBlockBytes'
          );
        }
        const blockCount =
          request.rawBytes === 0 ? 0 : Math.ceil(request.rawBytes / data.blockBytes);
        if (blockCount > CODE_COLLAB_V3_MAX_SAVE_BLOCKS) {
          return zodCustomFailure(
            ['blockBytes'],
            'Negotiated blockBytes exceeds 640-block upload limit'
          );
        }
        return parsed;
      }
      if (data.status === 'conflict') {
        if (data.baseDigest !== request.baseDigest) {
          return zodCustomFailure(
            ['baseDigest'],
            'conflict baseDigest must match requested baseDigest'
          );
        }
        return parsed;
      }
      return zodCustomFailure(
        ['status'],
        'begin save expects ok upload session, conflict, or error'
      );
    }
    case 'put': {
      if (data.status === 'ok' && 'accepted' in data) {
        if (data.index !== request.index) {
          return zodCustomFailure(['index'], 'put response index must match requested index');
        }
        return parsed;
      }
      return zodCustomFailure(['status'], 'put save expects ok acknowledgement or error');
    }
    case 'commit': {
      if ((data.status === 'ok' && 'version' in data) || data.status === 'conflict') {
        return parsed;
      }
      return zodCustomFailure(['status'], 'commit save expects ok receipt, conflict, or error');
    }
    case 'status': {
      if (
        data.status === 'uploading' ||
        data.status === 'committing' ||
        (data.status === 'ok' && 'version' in data) ||
        data.status === 'conflict' ||
        data.status === 'aborted' ||
        data.status === 'upload_expired' ||
        data.status === 'content_matches' ||
        data.status === 'unknown'
      ) {
        return parsed;
      }
      return zodCustomFailure(['status'], 'Invalid response shape for save status');
    }
    case 'abort': {
      if (
        data.status === 'aborted' ||
        data.status === 'committing' ||
        (data.status === 'ok' && 'version' in data) ||
        data.status === 'conflict' ||
        data.status === 'upload_expired' ||
        data.status === 'content_matches' ||
        data.status === 'unknown'
      ) {
        return parsed;
      }
      return zodCustomFailure(['status'], 'Invalid response shape for save abort');
    }
  }
}
