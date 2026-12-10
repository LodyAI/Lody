import { z } from 'zod';

export const RPC_SECRET_PUBLIC_KEY_TYPE = 'rpc-secret-public-key-v1';
export const RPC_SECRET_ENVELOPE_TYPE = 'rpc-secret-envelope-v1';
export const RPC_SECRET_ALGORITHM = 'ECDH-P256-AES-256-GCM';

const Base64UrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(16_384)
  .regex(/^[A-Za-z0-9_-]+$/);

export const RpcSecretEcPublicJwkSchema = z
  .object({
    kty: z.literal('EC'),
    crv: z.literal('P-256'),
    x: Base64UrlSchema.max(128),
    y: Base64UrlSchema.max(128),
  })
  .strict();
export type RpcSecretEcPublicJwk = z.infer<typeof RpcSecretEcPublicJwkSchema>;

export const RpcSecretPublicKeySchema = z
  .object({
    type: z.literal(RPC_SECRET_PUBLIC_KEY_TYPE),
    algorithm: z.literal(RPC_SECRET_ALGORITHM),
    keyId: Base64UrlSchema.max(128),
    publicKey: RpcSecretEcPublicJwkSchema,
  })
  .strict();
export type RpcSecretPublicKey = z.infer<typeof RpcSecretPublicKeySchema>;

export function createRpcSecretEnvelopeSchema(maxCiphertextChars: number) {
  return z
    .object({
      type: z.literal(RPC_SECRET_ENVELOPE_TYPE),
      algorithm: z.literal(RPC_SECRET_ALGORITHM),
      keyId: Base64UrlSchema.max(128),
      ephemeralPublicKey: RpcSecretEcPublicJwkSchema,
      iv: Base64UrlSchema.max(64),
      ciphertext: z
        .string()
        .trim()
        .min(1)
        .max(maxCiphertextChars)
        .regex(/^[A-Za-z0-9_-]+$/),
    })
    .strict();
}

export const RpcSecretEnvelopeSchema = createRpcSecretEnvelopeSchema(16_384);
export type RpcSecretEnvelope = z.infer<typeof RpcSecretEnvelopeSchema>;

/**
 * `rpc-secret` v2: X-Wing HPKE (post-quantum hybrid) instead of P-256 ECDH.
 *
 * v1 above stays byte for byte as shipped, because released clients and
 * machines parse it strictly. Each direction uses the version of the public key
 * it encrypts to; a party only issues a v2 key when its peer negotiated v2
 * (machine capability `rpcSecretV2`, or an explicit `rpcSecretVersion: 2`
 * request field that is sent only to machines advertising that capability).
 *
 * Wire layout (JSON, base64url without padding):
 * - public key: `{ type: 'rpc-secret-public-key-v2', algorithm: 'XWING-HPKE-CHACHA20POLY1305',
 *   keyId, publicKey }`, `publicKey` = the 1216-byte X-Wing public key.
 * - envelope: `{ type: 'rpc-secret-envelope-v2', algorithm, keyId, sealed }`, `sealed` = an
 *   `@lody/e2ee-core/protocol` X-Wing sealed box: `enc (1120) || wrappedKey (48) ||
 *   ChaCha20-Poly1305(plaintext) (len + 16)`.
 * - HPKE info: UTF-8 `lody-machine-rpc-secret/v2\0`.
 * - AAD (HPKE and the payload AEAD): UTF-8 `rpc-secret-envelope-v2\0<keyId>\0<context>`,
 *   so each envelope authenticates its own version label, its `keyId` and the call
 *   site's context string (the same context v1 binds at that site).
 */
export const RPC_SECRET_PUBLIC_KEY_V2_TYPE = 'rpc-secret-public-key-v2';
export const RPC_SECRET_ENVELOPE_V2_TYPE = 'rpc-secret-envelope-v2';
export const RPC_SECRET_V2_ALGORITHM = 'XWING-HPKE-CHACHA20POLY1305';
/** base64url length of a 1216-byte X-Wing public key. */
const XWING_PUBLIC_KEY_BASE64URL_LENGTH = 1622;
/**
 * v1 allows 16,384 ciphertext characters; v2 keeps that plaintext capacity plus its
 * 1,184-byte overhead. `sealed` is therefore not derived from the shared base64url
 * schema, whose 16,384-character cap would still apply alongside a larger `max`.
 */
export const RPC_SECRET_V2_MAX_SEALED_CHARS = 16_384 + 1_600;

export const RpcSecretPublicKeyV2Schema = z
  .object({
    type: z.literal(RPC_SECRET_PUBLIC_KEY_V2_TYPE),
    algorithm: z.literal(RPC_SECRET_V2_ALGORITHM),
    keyId: Base64UrlSchema.max(128),
    publicKey: z
      .string()
      .length(XWING_PUBLIC_KEY_BASE64URL_LENGTH)
      .regex(/^[A-Za-z0-9_-]+$/),
  })
  .strict();
export type RpcSecretPublicKeyV2 = z.infer<typeof RpcSecretPublicKeyV2Schema>;

export const RpcSecretEnvelopeV2Schema = z
  .object({
    type: z.literal(RPC_SECRET_ENVELOPE_V2_TYPE),
    algorithm: z.literal(RPC_SECRET_V2_ALGORITHM),
    keyId: Base64UrlSchema.max(128),
    sealed: z
      .string()
      .trim()
      .min(1579)
      .max(RPC_SECRET_V2_MAX_SEALED_CHARS)
      .regex(/^[A-Za-z0-9_-]+$/),
  })
  .strict();
export type RpcSecretEnvelopeV2 = z.infer<typeof RpcSecretEnvelopeV2Schema>;

/** Either version; used where a field may carry the key of whichever version was negotiated. */
export const AnyRpcSecretPublicKeySchema = z.discriminatedUnion('type', [
  RpcSecretPublicKeySchema,
  RpcSecretPublicKeyV2Schema,
]);
export type AnyRpcSecretPublicKey = z.infer<typeof AnyRpcSecretPublicKeySchema>;
export const AnyRpcSecretEnvelopeSchema = z.discriminatedUnion('type', [
  RpcSecretEnvelopeSchema,
  RpcSecretEnvelopeV2Schema,
]);
export type AnyRpcSecretEnvelope = z.infer<typeof AnyRpcSecretEnvelopeSchema>;

export function createAnyRpcSecretEnvelopeSchema(maxCiphertextChars: number) {
  return z.discriminatedUnion('type', [
    createRpcSecretEnvelopeSchema(maxCiphertextChars),
    RpcSecretEnvelopeV2Schema.extend({
      sealed: z
        .string()
        .trim()
        .min(1579)
        .max(maxCiphertextChars + (RPC_SECRET_V2_MAX_SEALED_CHARS - 16_384))
        .regex(/^[A-Za-z0-9_-]+$/),
    }),
  ]);
}

/**
 * Whether the hosted backend accepts v2 in what it validates or signs: an
 * `rpc-secret` v2 `responseKey` in automation and preview-control intents, and
 * `deliveryXWingPublicKey` / share delivery version 2. Enabled by default now
 * that the hosted backend validators (`#4591`) are deployed in production.
 * Machines without `rpcSecretV2` and clients without X-Wing still fall back to
 * v1; direct client-to-machine flows negotiate through `rpcSecretV2` directly.
 */
export const HOSTED_BACKEND_ACCEPTS_RPC_SECRET_V2 = true;

export type RpcSecretVersion = 1 | 2;
export const RpcSecretVersionSchema = z.union([z.literal(1), z.literal(2)]);
export const rpcSecretKeyVersion = (key: AnyRpcSecretPublicKey): RpcSecretVersion =>
  key.type === RPC_SECRET_PUBLIC_KEY_V2_TYPE ? 2 : 1;
