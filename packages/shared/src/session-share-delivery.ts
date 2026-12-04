import { z } from 'zod';

export { HOSTED_BACKEND_ACCEPTS_RPC_SECRET_V2 } from './rpc-secret';

// Only a 32-byte reader secret is encrypted. Both versions bind request and origin
// (v1 OAEP label, v2 AAD) to prevent envelope substitution.
const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
const bytes = (value: string) =>
  Uint8Array.from(value.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
export const ShareDeliveryPublicKeySchema = z.string().regex(/^[a-f0-9]{588}$/);
export const ShareDeliveryEnvelopeV1Schema = z
  .object({
    version: z.literal(1),
    origin: z.string().url().max(2048),
    ciphertext: z.string().regex(/^[a-f0-9]{512}$/),
  })
  .strict();

/**
 * Version 2: X-Wing HPKE (post-quantum hybrid) instead of RSA-2048 OAEP.
 *
 * - Key: the requesting CLI's 1216-byte X-Wing public key, lowercase hex (2,432 characters),
 *   sent beside the RSA key while version 1 clients exist.
 * - `sealed`: an `@lody/e2ee-core/protocol` X-Wing sealed box over the 64-character hex reader
 *   secret: `enc (1120) || wrappedKey (48) || ChaCha20-Poly1305(secret) (80)` = 1,248 bytes,
 *   lowercase hex (2,496 characters).
 * - HPKE info: UTF-8 `lody-share-delivery/v2\0`.
 * - AAD: UTF-8 `JSON.stringify(['lody-share-delivery-v2', requestId, origin])`, the version 1
 *   request ID and origin binding with the version label.
 */
export const ShareDeliveryXWingPublicKeySchema = z.string().regex(/^[a-f0-9]{2432}$/);
export const ShareDeliveryEnvelopeV2Schema = z
  .object({
    version: z.literal(2),
    origin: z.string().url().max(2048),
    sealed: z.string().regex(/^[a-f0-9]{2496}$/),
  })
  .strict();
export const ShareDeliveryEnvelopeSchema = z.discriminatedUnion('version', [
  ShareDeliveryEnvelopeV1Schema,
  ShareDeliveryEnvelopeV2Schema,
]);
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
export type ShareDeliveryKey = { publicKey: string; privateKey: string };
/** The version 2 half of a CLI's request keys; the seed is the private key, lowercase hex. */
export type ShareDeliveryXWingKey = { xwingPublicKey: string; xwingSeed: string };
const v2Info = new TextEncoder().encode('lody-share-delivery/v2\0');
const v2Aad = (requestId: string, origin: string) =>
  new TextEncoder().encode(JSON.stringify(['lody-share-delivery-v2', requestId, origin]));
const secretPattern = /^[a-f0-9]{64}$/;
const algorithm = { name: 'RSA-OAEP', hash: 'SHA-256' };
const label = (requestId: string, origin: string) =>
  new TextEncoder().encode(JSON.stringify(['lody-share-delivery-v1', requestId, origin]));

export async function createShareDeliveryKey(): Promise<ShareDeliveryKey> {
  const pair = await crypto.subtle.generateKey(
    {
      ...algorithm,
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
    },
    true,
    ['encrypt', 'decrypt']
  );
  return {
    publicKey: ShareDeliveryPublicKeySchema.parse(
      hex(await crypto.subtle.exportKey('spki', pair.publicKey))
    ),
    privateKey: hex(await crypto.subtle.exportKey('pkcs8', pair.privateKey)),
  };
}

export async function encryptShareDelivery(
  publicKey: string,
  requestId: string,
  origin: string,
  secret: string
): Promise<ShareDeliveryEnvelope> {
  if (!/^[a-f0-9]{64}$/.test(secret)) throw new Error('Invalid share credential');
  const key = await crypto.subtle.importKey(
    'spki',
    bytes(ShareDeliveryPublicKeySchema.parse(publicKey)),
    algorithm,
    false,
    ['encrypt']
  );
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'RSA-OAEP', label: label(requestId, origin) },
    key,
    new TextEncoder().encode(secret)
  );
  return ShareDeliveryEnvelopeV1Schema.parse({ version: 1, origin, ciphertext: hex(ciphertext) });
}

/** Creates the version 2 key a request carries beside its RSA key. Throws without WebAssembly. */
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
 * Encrypts the reader secret for a request: version 2 when the request offers an X-Wing key and
 * this client has WebAssembly, otherwise version 1 to the RSA key every request still carries.
 */
export async function encryptShareDeliveryForRequest(
  request: { deliveryPublicKey: string; deliveryXWingPublicKey?: string },
  requestId: string,
  origin: string,
  secret: string,
  box: XWingSealedBoxPort
): Promise<ShareDeliveryEnvelope> {
  if (!request.deliveryXWingPublicKey || !(await box.available()))
    return await encryptShareDelivery(request.deliveryPublicKey, requestId, origin, secret);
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

/** Opens either version; version 2 needs the request's X-Wing key and a working sealed box. */
export async function decryptShareDelivery(
  privateKey: string,
  requestId: string,
  envelope: ShareDeliveryEnvelope,
  xwing?: { key: ShareDeliveryXWingKey; box: XWingSealedBoxPort }
): Promise<string> {
  const parsed = ShareDeliveryEnvelopeSchema.parse(envelope);
  if (parsed.version === 2) {
    if (!xwing) throw new Error('Share delivery key does not support version 2');
    const seed = bytes(xwing.key.xwingSeed);
    let opened: Uint8Array | undefined;
    let secret: string;
    try {
      opened = await xwing.box.open(
        seed,
        v2Info,
        v2Aad(requestId, parsed.origin),
        bytes(parsed.sealed)
      );
      secret = new TextDecoder().decode(opened);
    } finally {
      seed.fill(0);
      opened?.fill(0);
    }
    if (!secretPattern.test(secret)) throw new Error('Invalid share delivery');
    return secret;
  }
  const key = await crypto.subtle.importKey('pkcs8', bytes(privateKey), algorithm, false, [
    'decrypt',
  ]);
  const plaintext = await crypto.subtle.decrypt(
    { name: 'RSA-OAEP', label: label(requestId, parsed.origin) },
    key,
    bytes(parsed.ciphertext)
  );
  const secret = new TextDecoder().decode(plaintext);
  if (!/^[a-f0-9]{64}$/.test(secret)) throw new Error('Invalid share delivery');
  return secret;
}
