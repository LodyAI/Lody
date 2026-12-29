import {
  RPC_SECRET_ENVELOPE_V2_TYPE,
  RPC_SECRET_PUBLIC_KEY_V2_TYPE,
  RPC_SECRET_V2_ALGORITHM,
  RpcSecretEnvelopeV2Schema,
  RpcSecretPublicKeyV2Schema,
  machineSupportsRpcSecretV2,
  type MachineProtocolCapabilities,
  type RpcSecretEnvelopeV2,
  type RpcSecretPublicKeyV2,
} from '@lody/shared';
import type { XWingSealedBoxPort } from '@lody/shared/session-share-delivery';
import { Result } from 'effect';
import type { z } from 'zod';

const getCryptoOrThrow = (): Crypto => {
  const crypto = globalThis.crypto;
  if (!crypto?.subtle || !crypto.getRandomValues) {
    throw new Error('WebCrypto is required for secret-safe Machine RPC input.');
  }
  return crypto;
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

/** A request-scoped recipient of sealed machine secrets. */
export type RpcSecretRecipient = {
  readonly publicKey: RpcSecretPublicKeyV2;
  decrypt(
    envelope: RpcSecretEnvelopeV2,
    context: string,
    schema?: z.ZodType<RpcSecretEnvelopeV2>
  ): Promise<string>;
  /**
   * Zeroes the X-Wing seed; later `decrypt` calls reject. Idempotent. Owners call it
   * when the request that created the key completes, fails or expires.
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

/** The user-facing refusal for a peer that cannot take part in `rpc-secret`. */
export const RPC_SECRET_PEER_UPDATE_MESSAGE =
  'This feature needs the newer secret exchange. Update Lody on that machine, then try again.';

/**
 * Throws `rpc_secret_peer_unsupported` unless the machine advertises `rpcSecretV2`
 * and this runtime has WebAssembly. There is no older exchange to fall back to.
 */
export const requireRpcSecretPeer = async (
  capabilities: MachineProtocolCapabilities | null | undefined
): Promise<void> => {
  if (!machineSupportsRpcSecretV2({ protocolCapabilities: capabilities ?? undefined })) {
    throw new Error(`rpc_secret_peer_unsupported: ${RPC_SECRET_PEER_UPDATE_MESSAGE}`);
  }
  if (!(await rpcSecretV2Available())) {
    throw new Error(
      'e2ee_wasm_unavailable: This feature needs WebAssembly, which is unavailable in this runtime.'
    );
  }
};

/** Refuses a request from a client that predates the X-Wing exchange. */
export const requireRpcSecretRequestVersion = (version: 2 | undefined): void => {
  if (version !== 2) {
    throw new Error(`rpc_secret_peer_unsupported: ${RPC_SECRET_PEER_UPDATE_MESSAGE}`);
  }
};

const randomKeyId = (): string => {
  const keyIdBytes = new Uint8Array(16);
  getCryptoOrThrow().getRandomValues(keyIdBytes);
  return bytesToBase64Url(keyIdBytes);
};

export const createRpcSecretRecipient = async (): Promise<RpcSecretRecipient> => {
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
    async decrypt(envelope, context, schema = RpcSecretEnvelopeV2Schema) {
      if (disposed) throw new Error('Machine RPC secret recipient was disposed.');
      const parsed = schema.parse(envelope);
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
 * Encrypt to a recipient key. Pass a narrower `schema` (for example a larger
 * ciphertext limit) to validate the produced envelope.
 */
export const encryptRpcSecret = async (
  recipientPublicKey: RpcSecretPublicKeyV2,
  plaintext: string,
  context: string,
  schema: z.ZodType<RpcSecretEnvelopeV2> = RpcSecretEnvelopeV2Schema
): Promise<RpcSecretEnvelopeV2> => {
  const recipient = RpcSecretPublicKeyV2Schema.parse(recipientPublicKey);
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
