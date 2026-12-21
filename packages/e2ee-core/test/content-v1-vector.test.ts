import { Effect, Result } from 'effect';
import { describe, expect, it } from 'vitest';
import * as Bytes from '../src/internal/foundation/bytes';
import {
  CONTENT_OVERHEAD_BYTES,
  contentAad,
  encodeContentHeader,
  parseContentFrame,
  type ContentPurpose,
  type ContentScope,
} from '../src/internal/foundation/content-format';
import { verifyContentSignature } from '../src/internal/foundation/signature';
import {
  deriveContentKey,
  disposeContentKey,
  exportContentKey,
  openContentAead,
} from '../src/internal/crypto/content';
import vector from './content-v1-vector.json';

const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const params = vector.params;
const epochKey = Result.getOrThrow(Bytes.epochKey(fromHex(params.epochKey)));
const owner = {
  deviceId: params.ownerDeviceId,
  signingPublicKey: fromHex(params.ownerSigningPublicKey),
};
const machine = {
  deviceId: params.machineDeviceId,
  signingPublicKey: fromHex(params.machineSigningPublicKey),
};

interface FrameCase {
  readonly key: string;
  readonly headerPrefix: string;
  readonly aad: string;
  readonly nonce: string;
  readonly plaintext: string;
  readonly ciphertextAndTag: string;
  readonly signature: string;
  readonly frame: string;
}

const scopeOf = (purpose: ContentPurpose, resource: string): ContentScope => ({
  genesis: params.genesis,
  epoch: params.orgEpoch,
  docEpoch: 0,
  resource,
  purpose,
});

/** Checks every derived byte string of one independent frame, then verifies and opens it. */
async function checkFrame(
  scope: ContentScope,
  signer: typeof owner,
  row: FrameCase,
  additionalData: Uint8Array | undefined,
  continuationOffset?: string
) {
  const header = Result.getOrThrow(
    encodeContentHeader({
      ...scope,
      docEpoch: 0,
      signerDeviceId: signer.deviceId,
      ...(continuationOffset === undefined ? {} : { continuationOffset }),
    })
  );
  expect(toHex(header)).toBe(row.headerPrefix);
  expect(toHex(Result.getOrThrow(contentAad(scope, header, additionalData)))).toBe(row.aad);
  const key = Result.getOrThrow(deriveContentKey(epochKey, scope));
  try {
    expect(toHex(Result.getOrThrow(exportContentKey(key, scope)))).toBe(row.key);
    const frame = fromHex(row.frame);
    expect(row.frame).toBe(row.headerPrefix + row.nonce + row.ciphertextAndTag + row.signature);
    const metadata = await Effect.runPromise(
      verifyContentSignature(frame, scope, signer, additionalData)
    );
    expect(metadata.signerDeviceId).toBe(signer.deviceId);
    const parsed = Result.getOrThrow(parseContentFrame(frame, scope.purpose));
    const plaintext = Result.getOrThrow(
      openContentAead(
        key,
        {
          ...scope,
          docEpoch: 0,
          signerDeviceId: metadata.signerDeviceId,
          ...(metadata.continuationOffset === undefined
            ? {}
            : { continuationOffset: metadata.continuationOffset }),
        },
        parsed.nonce,
        parsed.ciphertext,
        additionalData
      )
    );
    expect(toHex(plaintext)).toBe(row.plaintext);
  } finally {
    disposeContentKey(key);
  }
}

describe('content frame v1 independent vector (formats-v1 §11-§12)', () => {
  it('derives, verifies and opens every purpose with and without additional data', async () => {
    expect(vector.contentCases).toHaveLength(13);
    for (const row of vector.contentCases) {
      const purpose = row.purpose.replace(/-empty-plaintext$/, '') as ContentPurpose;
      expect(row.purposeCode).toBeGreaterThan(0);
      await checkFrame(
        scopeOf(purpose, row.resource),
        owner,
        row,
        row.additionalData ? fromHex(row.additionalData) : undefined,
        'continuationOffset' in row ? (row.continuationOffset as string) : undefined
      );
    }
  });

  it('verifies the RPC request from the owner and every response kind from the machine', async () => {
    const rpc = vector.rpc;
    await checkFrame(scopeOf('rpc-request', rpc.resource), owner, rpc.request, undefined);
    for (const response of Object.values(rpc.responses))
      await checkFrame(scopeOf('rpc-response', rpc.resource), machine, response, undefined);
  });

  it('verifies the Roost update bound to its LSCE header', async () => {
    const roost = vector.roost;
    await checkFrame(
      scopeOf('roost-update', roost.resource),
      owner,
      roost,
      fromHex(roost.additionalData)
    );
    const prefix = fromHex(roost.lscePrefix);
    expect(roost.lscePrefix).toBe('4c53434502010001000003');
    expect(toHex(fromHex(roost.additionalData))).toBe(
      toHex(new TextEncoder().encode('loro-streams-crdt-payload-protection/v2\0')) + toHex(prefix)
    );
    expect(roost.lsceEnvelope).toBe(roost.lscePrefix + roost.frame);
    const framed = fromHex(roost.lsceFramedMessage);
    expect(new DataView(framed.buffer).getUint32(0, false)).toBe(framed.length - 4);
    expect(toHex(framed.subarray(4))).toBe(roost.lsceEnvelope);
    const items = roost.items.map(fromHex);
    expect(roost.clearBatch).toBe(roost.plaintext);
    expect(fromHex(roost.clearBatch).length).toBe(
      items.reduce((sum, item) => sum + 4 + item.length, 0)
    );
    expect(
      Result.isFailure(
        encodeContentHeader({
          ...scopeOf('roost-update', roost.resource),
          docEpoch: 0,
          signerDeviceId: owner.deviceId,
          continuationOffset: '0_1',
        })
      )
    ).toBe(true);
  });

  it('rejects every content-layer counterexample before or at AEAD open', async () => {
    const purposes: Record<number, ContentPurpose> = {
      1: 'doc-update',
      2: 'doc-snapshot',
      9: 'rpc-response',
    };
    // Enforced above the content frame: the streams snapshot offset ceiling and the RPC request digest.
    const otherLayer = [
      'snapshot-offset-over-3918b-sdk-limit',
      'rpc-response-request-digest-mismatch',
    ];
    expect(vector.invalidCases.map((row) => row.name)).toEqual(expect.arrayContaining(otherLayer));
    expect(4096 - CONTENT_OVERHEAD_BYTES - 3).toBe(3918);
    for (const row of vector.invalidCases) {
      if (otherLayer.includes(row.name)) continue;
      const scope = scopeOf(purposes[row.purposeCode]!, row.resource);
      const signer = scope.purpose === 'rpc-response' ? machine : owner;
      const additionalData = row.additionalData ? fromHex(row.additionalData) : undefined;
      const frame = fromHex(row.frame!);
      const verified = await Effect.runPromise(
        Effect.result(verifyContentSignature(frame, scope, signer, additionalData))
      );
      if (Result.isFailure(verified)) continue;
      const key = Result.getOrThrow(deriveContentKey(epochKey, scope));
      try {
        const parsed = Result.getOrThrow(parseContentFrame(frame, scope.purpose));
        const opened = openContentAead(
          key,
          { ...scope, docEpoch: 0, signerDeviceId: signer.deviceId },
          parsed.nonce,
          parsed.ciphertext,
          additionalData
        );
        expect(Result.isFailure(opened), row.name).toBe(true);
      } finally {
        disposeContentKey(key);
      }
    }
  });
});
