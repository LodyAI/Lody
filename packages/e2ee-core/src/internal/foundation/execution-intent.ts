import { Effect, Result } from 'effect';
import type { DeviceKeySigner } from '../crypto/device-signer';
import { deviceSigningInput, verifyDeviceSignature } from '../crypto/p384';
import * as Bytes from './bytes';
import { ValidationError } from './errors';

const domain = new TextEncoder().encode('lody-e2ee/execution-intent/v2\0');
const MAX_FIELD_BYTES = 1024;
const kinds = new Set([1, 2, 3, 4]);

/**
 * What one execution intent v2 signature binds (formats-v1 §14.1): the message,
 * its scope, and the signer's verified ledger claim (`ledgerPosition`, `ledgerHead`).
 * Never binds a document operation, frame or epoch.
 */
export interface ExecutionIntent {
  /** 1 member input, 2 machine input, 3 schedule declaration, 4 permission response. */
  readonly kind: number;
  readonly genesis: Bytes.GenesisHash;
  readonly workspaceId: string;
  readonly targetMachineId: string;
  /** Session for inputs and permission responses, schedule for declarations. */
  readonly scope: string;
  readonly messageId: string;
  /** SHA-256 of the canonical content that will run. */
  readonly contentDigest: Uint8Array;
  /** Zero-based verified ledger position (0..2^53-1). */
  readonly ledgerPosition: number;
  /** Verified recordHash at ledgerPosition (32 bytes). */
  readonly ledgerHead: Bytes.RecordHash;
}

function executionIntentEncoding(input: ExecutionIntent) {
  return Result.gen(function* () {
    const genesis = yield* Bytes.genesisHash(input.genesis?.toBytes());
    const ledgerHead = yield* Bytes.recordHash(input.ledgerHead?.toBytes());
    if (
      !kinds.has(input.kind) ||
      !(input.contentDigest instanceof Uint8Array) ||
      input.contentDigest.length !== 32 ||
      typeof input.ledgerPosition !== 'number' ||
      !Number.isSafeInteger(input.ledgerPosition) ||
      input.ledgerPosition < 0 ||
      ((input.kind === 1 || input.kind === 2 || input.kind === 4) &&
        (typeof input.targetMachineId !== 'string' || input.targetMachineId.length === 0))
    )
      return yield* Result.fail(new ValidationError({ code: 'canonical' }));
    const fields: Uint8Array[] = [];
    for (const value of [input.workspaceId, input.targetMachineId, input.scope, input.messageId]) {
      if (typeof value !== 'string')
        return yield* Result.fail(new ValidationError({ code: 'canonical' }));
      const bytes = new TextEncoder().encode(value);
      if (bytes.length > MAX_FIELD_BYTES)
        return yield* Result.fail(new ValidationError({ code: 'canonical' }));
      const field = new Uint8Array(2 + bytes.length);
      new DataView(field.buffer).setUint16(0, bytes.length, false);
      field.set(bytes, 2);
      fields.push(field);
    }
    const positionBytes = new Uint8Array(8);
    new DataView(positionBytes.buffer).setBigUint64(0, BigInt(input.ledgerPosition), false);
    const parts = [
      Uint8Array.of(input.kind),
      genesis.toBytes(),
      ...fields,
      input.contentDigest,
      positionBytes,
      ledgerHead.toBytes(),
    ];
    const output = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      output.set(part, offset);
      offset += part.length;
    }
    return output;
  });
}

/** domain, kind:u8, genesis:32, four u16be-length UTF-8 fields, contentDigest:32, ledgerPosition:u64be, ledgerHead:32. */
export function executionIntentBytes(input: ExecutionIntent) {
  return Result.map(executionIntentEncoding(input), (encoding) =>
    deviceSigningInput(domain, encoding)
  );
}

/** Sign one execution intent v2 with this device's P-384 signing key (96-byte low-S signature). */
export const signExecutionIntent = Effect.fnUntraced(function* (
  input: ExecutionIntent & { readonly signer: DeviceKeySigner }
) {
  const encoding = yield* Effect.fromResult(executionIntentEncoding(input));
  return yield* input.signer.signDevice(domain, encoding);
});

/** Strict low-S ECDSA-P384/SHA-384 verification. Proves authorship only, never current membership. */
export function verifyExecutionIntent(
  input: ExecutionIntent,
  signingPublicKey: Uint8Array,
  signature: Uint8Array
) {
  return Result.flatMap(executionIntentEncoding(input), (encoding) =>
    verifyDeviceSignature(signingPublicKey, domain, encoding, signature)
  );
}
