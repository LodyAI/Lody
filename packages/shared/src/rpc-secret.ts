import { z } from 'zod';

const Base64UrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(16_384)
  .regex(/^[A-Za-z0-9_-]+$/);

/**
 * `rpc-secret`: X-Wing HPKE (post-quantum hybrid). The wire labels keep `v2`;
 * the P-256 `v1` format no longer exists. A peer without the `rpcSecretV2`
 * machine capability cannot take part.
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
 *   site's context string.
 */
export const RPC_SECRET_PUBLIC_KEY_V2_TYPE = 'rpc-secret-public-key-v2';
export const RPC_SECRET_ENVELOPE_V2_TYPE = 'rpc-secret-envelope-v2';
export const RPC_SECRET_V2_ALGORITHM = 'XWING-HPKE-CHACHA20POLY1305';
/** base64url length of a 1216-byte X-Wing public key. */
const XWING_PUBLIC_KEY_BASE64URL_LENGTH = 1622;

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

/**
 * No length limit on `sealed`: results carry agent catalogs, automations and diffs that grow
 * with use, and the transport already bounds a frame.
 */
export const RpcSecretEnvelopeV2Schema = z
  .object({
    type: z.literal(RPC_SECRET_ENVELOPE_V2_TYPE),
    algorithm: z.literal(RPC_SECRET_V2_ALGORITHM),
    keyId: Base64UrlSchema.max(128),
    sealed: z
      .string()
      .trim()
      .min(1579)
      .regex(/^[A-Za-z0-9_-]+$/),
  })
  .strict();
export type RpcSecretEnvelopeV2 = z.infer<typeof RpcSecretEnvelopeV2Schema>;
