import {
  AnyRpcSecretEnvelopeSchema,
  AnyRpcSecretPublicKeySchema,
  RPC_SECRET_ALGORITHM,
  RPC_SECRET_ENVELOPE_V2_TYPE,
  RPC_SECRET_PUBLIC_KEY_V2_TYPE,
  RPC_SECRET_V2_ALGORITHM,
  RpcSecretEcPublicJwkSchema,
  RpcSecretEnvelopeSchema,
  RpcSecretPublicKeySchema,
  RpcSecretPublicKeyV2Schema,
  machineSupportsRpcSecretV2,
  type AnyRpcSecretEnvelope,
  type AnyRpcSecretPublicKey,
  type MachineProtocolCapabilities,
  type RpcSecretEcPublicJwk,
  type RpcSecretPublicKey,
  type RpcSecretPublicKeyV2,
  type RpcSecretVersion,
} from '@lody/shared';
import type { XWingSealedBoxPort } from '@lody/shared/session-share-delivery';
import { Result } from 'effect';
import type { z } from 'zod';

const RPC_SECRET_AAD_LABEL = 'lody-machine-rpc-secret-v1';

const getCryptoOrThrow = (): Crypto => {
  const crypto = globalThis.crypto;
  if (!crypto?.subtle || !crypto.getRandomValues) {
    throw new Error('WebCrypto is required for secret-safe Machine RPC input.');
  }
  return crypto;
};

const copyToArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
};

const bytesToBase64Url = (bytes: Uint8Array): string => {
  let binary = '';
  for (let offset = 0; offset < bytes.byteLength; offset += 0x8000) {
    const chunk = bytes.subarray(offset, Math.min(bytes.byteLength, offset + 0x8000));
    binary += String.fromCharCode(...chunk);
  }
  const base64 = typeof btoa === 'function' ? btoa(binary) : Buffer.from(bytes).toString('base64');
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
};

const base64UrlToBytes = (value: string): Uint8Array => {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
  const binary =
    typeof atob === 'function' ? atob(padded) : Buffer.from(padded, 'base64').toString('binary');
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
};

const exportPublicJwk = async (key: CryptoKey): Promise<RpcSecretEcPublicJwk> => {
  const exported = await getCryptoOrThrow().subtle.exportKey('jwk', key);
  return RpcSecretEcPublicJwkSchema.parse({
    kty: exported.kty,
    crv: exported.crv,
    x: exported.x,
    y: exported.y,
  });
};

const importPublicKey = async (jwk: RpcSecretEcPublicJwk): Promise<CryptoKey> =>
  await getCryptoOrThrow().subtle.importKey(
    'jwk',
    { ...jwk, ext: true, key_ops: [] },
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );

const deriveSecretKey = async (privateKey: CryptoKey, publicKey: CryptoKey): Promise<CryptoKey> =>
  await getCryptoOrThrow().subtle.deriveKey(
    { name: 'ECDH', public: publicKey },
    privateKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );

const buildAdditionalData = (keyId: string, context: string): Uint8Array =>
  new TextEncoder().encode(`${RPC_SECRET_AAD_LABEL}\0${keyId}\0${context}`);

const createKeyPair = async (): Promise<CryptoKeyPair> => {
  const pair = await getCryptoOrThrow().subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveKey']
  );
  if (!('privateKey' in pair)) {
    throw new Error('WebCrypto did not return an ECDH key pair.');
  }
  return pair;
};

export const getMachineAcpAuthorizationCodeSecretContext = (options: {
  workspaceId: string;
  machineId: string;
  authenticationRequestId: string;
}): string =>
  `machine/acp-authenticate\0${options.workspaceId}\0${options.machineId}\0${options.authenticationRequestId}`;

export const getMachineAcpAuthenticationInputSecretContext = (options: {
  workspaceId: string;
  machineId: string;
  authenticationRequestId: string;
  interactionId: string;
}): string =>
  `machine/acp-authenticate-input\0${options.workspaceId}\0${options.machineId}\0${options.authenticationRequestId}\0${options.interactionId}`;

/** A recipient of one negotiated version; it opens only envelopes of that version. */
export type RpcSecretRecipient<K extends AnyRpcSecretPublicKey = AnyRpcSecretPublicKey> = {
  readonly publicKey: K;
  decrypt(
    envelope: AnyRpcSecretEnvelope,
    context: string,
    schema?: z.ZodType<AnyRpcSecretEnvelope>
  ): Promise<string>;
  /**
   * Ends the recipient: v2 zeroes its X-Wing seed, v1 drops its non-extractable
   * private key. Later `decrypt` calls reject. Idempotent; owners call it when the
   * request that created the key completes, fails or expires.
   */
  dispose(): void;
};

const RPC_SECRET_V2_INFO = new TextEncoder().encode('lody-machine-rpc-secret/v2\0');
const buildV2AdditionalData = (keyId: string, context: string): Uint8Array =>
  new TextEncoder().encode(`${RPC_SECRET_ENVELOPE_V2_TYPE}\0${keyId}\0${context}`);

/**
 * Failure text for a sealed-box error. `unavailable` carries the `e2ee_wasm_unavailable`
 * code that clients already map to the WebAssembly-unavailable guidance.
 */
const sealedBoxFailure = (action: string, code: string): Error =>
  new Error(
    code === 'unavailable'
      ? `e2ee_wasm_unavailable: ${action} needs WebAssembly, which is unavailable in this runtime.`
      : `${action} failed (${code}).`
  );

type SealedBoxModule = Pick<
  typeof import('@lody/e2ee-core/protocol'),
  | 'generateXWingSealedBoxKey'
  | 'openXWingSealedBox'
  | 'sealXWingSealedBox'
  | 'xwingSealedBoxAvailable'
>;
let sealedBoxModule: Promise<SealedBoxModule> | undefined;
/**
 * Loaded on first v2 use so ordinary Machine RPC consumers never evaluate the
 * E2EE protocol module (and its embedded WebAssembly) unless they need it.
 * A failed load is not cached.
 */
const loadSealedBox = (): Promise<SealedBoxModule> =>
  (sealedBoxModule ??= import('@lody/e2ee-core/protocol').catch((error: unknown) => {
    sealedBoxModule = undefined;
    throw error;
  }));

/**
 * Whether this runtime can use `rpc-secret` v2: the X-Wing WebAssembly module
 * loads and passes its known-answer checks here. There is no JavaScript fallback.
 */
export const rpcSecretV2Available = async (): Promise<boolean> => {
  try {
    return (await loadSealedBox()).xwingSealedBoxAvailable();
  } catch {
    return false;
  }
};

/**
 * The X-Wing sealed box behind a lazy import, for `@lody/shared` callers that
 * cannot import the E2EE core themselves (session-share delivery version 2).
 */
export const xwingSealedBoxPort: XWingSealedBoxPort = {
  available: rpcSecretV2Available,
  async generate() {
    const generated = (await loadSealedBox()).generateXWingSealedBoxKey();
    if (Result.isFailure(generated))
      throw sealedBoxFailure('X-Wing key creation', generated.failure.code);
    return generated.success;
  },
  async seal(publicKey, info, aad, plaintext) {
    const sealed = (await loadSealedBox()).sealXWingSealedBox(publicKey, info, aad, plaintext);
    if (Result.isFailure(sealed)) throw sealedBoxFailure('X-Wing sealing', sealed.failure.code);
    return sealed.success;
  },
  async open(seed, info, aad, sealed) {
    const opened = (await loadSealedBox()).openXWingSealedBox(seed, info, aad, sealed);
    if (Result.isFailure(opened)) throw sealedBoxFailure('X-Wing opening', opened.failure.code);
    return opened.success;
  },
};

/**
 * The version a client uses toward one machine: v2 only when the machine
 * advertises `rpcSecretV2` and this runtime has WebAssembly; otherwise v1.
 * Decide once per business request and never retry it under the other version:
 * a released machine drops a request it cannot parse without replying.
 */
export const selectRpcSecretVersion = async (
  capabilities: MachineProtocolCapabilities | null | undefined
): Promise<RpcSecretVersion> =>
  machineSupportsRpcSecretV2({ protocolCapabilities: capabilities ?? undefined }) &&
  (await rpcSecretV2Available())
    ? 2
    : 1;

const randomKeyId = (): string => {
  const keyIdBytes = new Uint8Array(16);
  getCryptoOrThrow().getRandomValues(keyIdBytes);
  return bytesToBase64Url(keyIdBytes);
};

const createRpcSecretRecipientV1 = async (): Promise<RpcSecretRecipient<RpcSecretPublicKey>> => {
  let pair: CryptoKeyPair | undefined = await createKeyPair();
  const publicKey = RpcSecretPublicKeySchema.parse({
    type: 'rpc-secret-public-key-v1',
    algorithm: RPC_SECRET_ALGORITHM,
    keyId: randomKeyId(),
    publicKey: await exportPublicJwk(pair.publicKey),
  });

  return {
    publicKey,
    async decrypt(envelope, context, schema = RpcSecretEnvelopeSchema) {
      if (!pair) throw new Error('Machine RPC secret recipient was disposed.');
      const parsed = schema.parse(envelope);
      if (parsed.type !== 'rpc-secret-envelope-v1') {
        throw new Error('Machine RPC secret version mismatch.');
      }
      if (parsed.keyId !== publicKey.keyId) {
        throw new Error('Machine RPC secret recipient key mismatch.');
      }
      const sharedKey = await deriveSecretKey(
        pair.privateKey,
        await importPublicKey(parsed.ephemeralPublicKey)
      );
      const plaintext = await getCryptoOrThrow().subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: copyToArrayBuffer(base64UrlToBytes(parsed.iv)),
          additionalData: copyToArrayBuffer(buildAdditionalData(parsed.keyId, context)),
        },
        sharedKey,
        copyToArrayBuffer(base64UrlToBytes(parsed.ciphertext))
      );
      return new TextDecoder().decode(plaintext);
    },
    dispose() {
      pair = undefined;
    },
  };
};

const createRpcSecretRecipientV2 = async (): Promise<RpcSecretRecipient<RpcSecretPublicKeyV2>> => {
  const box = await loadSealedBox();
  const generated = box.generateXWingSealedBoxKey();
  if (Result.isFailure(generated)) {
    throw sealedBoxFailure('Machine RPC secret v2', generated.failure.code);
  }
  const seed = generated.success.seed;
  let disposed = false;
  const publicKey = RpcSecretPublicKeyV2Schema.parse({
    type: RPC_SECRET_PUBLIC_KEY_V2_TYPE,
    algorithm: RPC_SECRET_V2_ALGORITHM,
    keyId: randomKeyId(),
    publicKey: bytesToBase64Url(generated.success.publicKey),
  });
  return {
    publicKey,
    async decrypt(envelope, context, schema = AnyRpcSecretEnvelopeSchema) {
      if (disposed) throw new Error('Machine RPC secret recipient was disposed.');
      const parsed = schema.parse(envelope);
      if (parsed.type !== RPC_SECRET_ENVELOPE_V2_TYPE) {
        throw new Error('Machine RPC secret version mismatch.');
      }
      if (parsed.keyId !== publicKey.keyId) {
        throw new Error('Machine RPC secret recipient key mismatch.');
      }
      const opened = box.openXWingSealedBox(
        seed,
        RPC_SECRET_V2_INFO,
        buildV2AdditionalData(parsed.keyId, context),
        base64UrlToBytes(parsed.sealed)
      );
      if (Result.isFailure(opened)) {
        throw sealedBoxFailure('Opening a machine RPC secret', opened.failure.code);
      }
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(opened.success);
      } finally {
        opened.success.fill(0);
      }
    },
    dispose() {
      disposed = true;
      seed.fill(0);
    },
  };
};

/**
 * Create a request-scoped recipient. Version 1 (the default) is the shipped
 * P-256 format; version 2 requires WebAssembly and throws without it.
 */
export function createRpcSecretRecipient(): Promise<RpcSecretRecipient<RpcSecretPublicKey>>;
export function createRpcSecretRecipient(
  version: 1
): Promise<RpcSecretRecipient<RpcSecretPublicKey>>;
export function createRpcSecretRecipient(
  version: RpcSecretVersion
): Promise<RpcSecretRecipient<AnyRpcSecretPublicKey>>;
export async function createRpcSecretRecipient(
  version: RpcSecretVersion = 1
): Promise<RpcSecretRecipient<AnyRpcSecretPublicKey>> {
  return version === 2 ? await createRpcSecretRecipientV2() : await createRpcSecretRecipientV1();
}

/**
 * Encrypt to a recipient key; the envelope's version is the key's version.
 * The default schema accepts either version; pass a narrower one (for example
 * a larger ciphertext limit) to validate the produced envelope.
 */
export const encryptRpcSecret = async (
  recipientPublicKey: AnyRpcSecretPublicKey,
  plaintext: string,
  context: string,
  schema: z.ZodType<AnyRpcSecretEnvelope> = AnyRpcSecretEnvelopeSchema
): Promise<AnyRpcSecretEnvelope> => {
  const recipient = AnyRpcSecretPublicKeySchema.parse(recipientPublicKey);
  if (recipient.type === RPC_SECRET_PUBLIC_KEY_V2_TYPE) {
    const box = await loadSealedBox();
    const plaintextBytes = new TextEncoder().encode(plaintext);
    const sealed = box.sealXWingSealedBox(
      base64UrlToBytes(recipient.publicKey),
      RPC_SECRET_V2_INFO,
      buildV2AdditionalData(recipient.keyId, context),
      plaintextBytes
    );
    plaintextBytes.fill(0);
    if (Result.isFailure(sealed)) {
      throw sealedBoxFailure('Sealing a machine RPC secret', sealed.failure.code);
    }
    return schema.parse({
      type: RPC_SECRET_ENVELOPE_V2_TYPE,
      algorithm: RPC_SECRET_V2_ALGORITHM,
      keyId: recipient.keyId,
      sealed: bytesToBase64Url(sealed.success),
    });
  }
  const senderPair = await createKeyPair();
  const sharedKey = await deriveSecretKey(
    senderPair.privateKey,
    await importPublicKey(recipient.publicKey)
  );
  const iv = new Uint8Array(12);
  getCryptoOrThrow().getRandomValues(iv);
  const ciphertext = await getCryptoOrThrow().subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: copyToArrayBuffer(iv),
      additionalData: copyToArrayBuffer(buildAdditionalData(recipient.keyId, context)),
    },
    sharedKey,
    copyToArrayBuffer(new TextEncoder().encode(plaintext))
  );
  return schema.parse({
    type: 'rpc-secret-envelope-v1',
    algorithm: RPC_SECRET_ALGORITHM,
    keyId: recipient.keyId,
    ephemeralPublicKey: await exportPublicJwk(senderPair.publicKey),
    iv: bytesToBase64Url(iv),
    ciphertext: bytesToBase64Url(new Uint8Array(ciphertext)),
  });
};

export const getIosSimulatorViewerSecretContext = (options: {
  workspaceId: string;
  machineId: string;
  sessionId: string;
  requestId: string;
}): string =>
  JSON.stringify([
    'ios-simulator/control',
    options.workspaceId,
    options.machineId,
    options.sessionId,
    options.requestId,
  ]);

export const getAndroidEmulatorViewerSecretContext = (options: {
  workspaceId: string;
  machineId: string;
  sessionId: string;
  requestId: string;
}): string =>
  JSON.stringify([
    'android-emulator/control',
    options.workspaceId,
    options.machineId,
    options.sessionId,
    options.requestId,
  ]);

export const getAutomationResponseSecretContext = (options: {
  workspaceId: string;
  machineId: string;
  sessionId: string;
  requestId: string;
}): string =>
  JSON.stringify([
    'session/automation-control',
    options.workspaceId,
    options.machineId,
    options.sessionId,
    options.requestId,
  ]);
