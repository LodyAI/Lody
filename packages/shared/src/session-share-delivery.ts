import { z } from 'zod';

// Only a 32-byte reader secret is encrypted. The AAD binds request and origin to prevent
// envelope substitution.
const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
const bytes = (value: string) =>
  Uint8Array.from(value.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));

/**
 * Version 2: X-Wing HPKE (post-quantum hybrid). Version 1 (RSA-2048 OAEP) is retired: a client
 * never seals or opens it, so a server cannot downgrade delivery by hiding the X-Wing key.
 *
 * - Key: the requesting CLI's 1216-byte X-Wing public key, lowercase hex (2,432 characters).
 * - `sealed`: an `@lody/e2ee-core/protocol` X-Wing sealed box over the 64-character hex reader
 *   secret: `enc (1120) || wrappedKey (48) || ChaCha20-Poly1305(secret) (80)` = 1,248 bytes,
 *   lowercase hex (2,496 characters).
 * - HPKE info: UTF-8 `lody-share-delivery/v2\0`.
 * - AAD: UTF-8 `JSON.stringify(['lody-share-delivery-v2', requestId, origin])`.
 */
export const ShareDeliveryXWingPublicKeySchema = z.string().regex(/^[a-f0-9]{2432}$/);
export const ShareDeliveryEnvelopeV2Schema = z
  .object({
    version: z.literal(2),
    origin: z.string().url().max(2048),
    sealed: z.string().regex(/^[a-f0-9]{2496}$/),
  })
  .strict();
export const ShareDeliveryEnvelopeSchema = ShareDeliveryEnvelopeV2Schema;
export type ShareDeliveryEnvelope = z.infer<typeof ShareDeliveryEnvelopeSchema>;

/**
 * X-Wing sealed-box operations, injected so this module (which hosted isolates also load)
 * never imports the E2EE core or its WebAssembly. `@lody/loro-streams-rpc` provides
 * `xwingSealedBoxPort`. Every method except `available` throws when WebAssembly is missing.
 */
export type XWingSealedBoxPort = {
  available(): Promise<boolean>;
  generate(): Promise<{ seed: Uint8Array; publicKey: Uint8Array }>;
  seal(
    publicKey: Uint8Array,
    info: Uint8Array,
    aad: Uint8Array,
    plaintext: Uint8Array
  ): Promise<Uint8Array>;
  open(
    seed: Uint8Array,
    info: Uint8Array,
    aad: Uint8Array,
    sealed: Uint8Array
  ): Promise<Uint8Array>;
};
/** A CLI's request key; the seed is the private key, lowercase hex. */
export type ShareDeliveryXWingKey = { xwingPublicKey: string; xwingSeed: string };
const v2Info = new TextEncoder().encode('lody-share-delivery/v2\0');
const v2Aad = (requestId: string, origin: string) =>
  new TextEncoder().encode(JSON.stringify(['lody-share-delivery-v2', requestId, origin]));
const secretPattern = /^[a-f0-9]{64}$/;
/** Creates the key a request carries. Throws without WebAssembly. */
export async function createShareDeliveryXWingKey(
  box: XWingSealedBoxPort
): Promise<ShareDeliveryXWingKey> {
  const { seed, publicKey } = await box.generate();
  const key = {
    xwingPublicKey: ShareDeliveryXWingPublicKeySchema.parse(hex(publicKey.slice().buffer)),
    xwingSeed: hex(seed.slice().buffer),
  };
  seed.fill(0);
  return key;
}

/**
 * Seals the reader secret to the request's X-Wing key. Throws when the request has no X-Wing
 * key or this client has no WebAssembly; there is no RSA fallback.
 */
export async function encryptShareDeliveryForRequest(
  request: { deliveryXWingPublicKey?: string },
  requestId: string,
  origin: string,
  secret: string,
  box: XWingSealedBoxPort
): Promise<ShareDeliveryEnvelope> {
  if (!request.deliveryXWingPublicKey)
    throw new Error('The requesting CLI must be updated before it can receive a share link');
  if (!(await box.available())) throw new Error('Share delivery needs WebAssembly');
  if (!secretPattern.test(secret)) throw new Error('Invalid share credential');
  const plaintext = new TextEncoder().encode(secret);
  const sealed = await box.seal(
    bytes(ShareDeliveryXWingPublicKeySchema.parse(request.deliveryXWingPublicKey)),
    v2Info,
    v2Aad(requestId, origin),
    plaintext
  );
  plaintext.fill(0);
  return ShareDeliveryEnvelopeV2Schema.parse({
    version: 2,
    origin,
    sealed: hex(sealed.slice().buffer),
  });
}

export async function decryptShareDelivery(
  key: ShareDeliveryXWingKey,
  box: XWingSealedBoxPort,
  requestId: string,
  envelope: ShareDeliveryEnvelope
): Promise<string> {
  const parsed = ShareDeliveryEnvelopeSchema.parse(envelope);
  const seed = bytes(key.xwingSeed);
  let opened: Uint8Array | undefined;
  let secret: string;
  try {
    opened = await box.open(seed, v2Info, v2Aad(requestId, parsed.origin), bytes(parsed.sealed));
    secret = new TextDecoder().decode(opened);
  } finally {
    seed.fill(0);
    opened?.fill(0);
  }
  if (!secretPattern.test(secret)) throw new Error('Invalid share delivery');
  return secret;
}
