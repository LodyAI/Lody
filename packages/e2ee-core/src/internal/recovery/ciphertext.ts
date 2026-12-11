import { encode } from '@ipld/dag-cbor';
import { sha256 } from '@noble/hashes/sha2.js';
import { Data } from 'effect';
import { bytesEqual } from '../foundation/cbor';

/** A recovery vault operation failed; `code` names the reason, never secret material. */
export class RecoveryVaultError extends Data.TaggedError('RecoveryVaultError')<{
  readonly code:
    | 'invalid-input'
    | 'random-unavailable'
    | 'authentication'
    | 'rollback'
    | 'conflict'
    | 'storage'
    | 'missing'
    | 'closed'
    | 'unauthorized'
    | 'pending'
    | 'prf-unavailable'
    /** Removing it would leave no way to open the vault. */
    | 'last-method'
    | 'wasm-unavailable'
    /** The recovery file names a different service than the signed-in client's locator. */
    | 'locator-mismatch';
}> {}
export const vaultError = (code: RecoveryVaultError['code']) => new RecoveryVaultError({ code });
export const MAX_VAULT_BYTES = 256 * 1024;
export const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (v) => v.toString(16).padStart(2, '0')).join('');
export const digest = (bytes: Uint8Array) => hex(sha256(bytes));
export const fromHex = (value: string, size = 32) => {
  if (typeof value !== 'string' || value.length !== size * 2 || !/^[0-9a-f]+$/.test(value))
    throw vaultError('invalid-input');
  return Uint8Array.from(value.match(/../g)!, (v) => parseInt(v, 16));
};
export const canonical = (value: unknown): Uint8Array => {
  const bytes = encode(value);
  if (bytes.length > MAX_VAULT_BYTES) throw vaultError('invalid-input');
  return bytes;
};

/** The service sees only these opaque fields. Purpose and predecessor stay inside
 * an independently authenticated encrypted header, never SQL/DTO columns. */
export interface VaultCiphertext {
  readonly entryId: string;
  readonly revision: number;
  readonly body: Uint8Array;
}
/** Validate and copy a vault ciphertext. */
export function ownCiphertext(input: VaultCiphertext): VaultCiphertext {
  if (
    typeof input !== 'object' ||
    input === null ||
    typeof input.entryId !== 'string' ||
    typeof input.revision !== 'number' ||
    !(input.body instanceof Uint8Array)
  )
    throw vaultError('invalid-input');
  fromHex(input.entryId);
  if (
    !Number.isSafeInteger(input.revision) ||
    input.revision < 0 ||
    input.body.length < 80 ||
    input.body.length > MAX_VAULT_BYTES
  )
    throw vaultError('invalid-input');
  return Object.freeze({
    entryId: input.entryId,
    revision: input.revision,
    body: new Uint8Array(input.body),
  });
}
/** Byte-for-byte equality of two vault ciphertexts. */
export const sameCiphertext = (a: VaultCiphertext, b: VaultCiphertext) =>
  a.entryId === b.entryId && a.revision === b.revision && bytesEqual(a.body, b.body);
/** Digest naming a vault ciphertext. */
export const ciphertextDigest = (value: VaultCiphertext) =>
  digest(canonical([value.entryId, value.revision, value.body]));
