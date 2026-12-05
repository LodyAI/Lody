/**
 * UNSTABLE. Internal building blocks re-exported for this repository's tests
 * and the E2EE Lab. Not covered by any compatibility promise; anything here may
 * change or disappear in any release. Applications use `@lody/e2ee-core`,
 * `/services`, `/protocol`, `/host` or `/adapters/*` instead.
 *
 * @module
 */
export * from '../protocol';
export { makeAdmissionGate } from './lifecycle';
export { deliverEpochEnvelope } from './keys/delivery';
export { isHash, isBytes, fromHex, validSlot, validContext } from './keys/reports';
export { keyId } from './foundation/identifiers';
export {
  bytesEqual,
  decodeSnapshotCbor,
  encodeSnapshotCbor,
  MAX_RECORD_BYTES,
} from './foundation/cbor';
export { disposeEpochKey, copyEpochKeyBytes } from './foundation/epoch-key';
/** Tests only: turn the strict Ed25519 WebAssembly verifier off to exercise the Web Crypto fallback. */
export { setEd25519WasmEnabled } from './foundation/ed25519-wasm';
/** Tests only: turn the X-Wing HPKE WebAssembly backend off to exercise fail-closed handling. */
export { setXWingHpkeWasmEnabled, resetXWingHpkeWasmForTests } from './crypto/xwing-hpke-wasm';
/** Internal/Lab only: mint an opaque X-Wing encryption handle from a 32-byte seed. */
export { createEncryptionHandle } from './foundation/encryption-handle';
/** Internal/Lab only: derive a 1216-byte X-Wing public key from a 32-byte seed. */
export { deriveXWingPublicKey } from './crypto/xwing';
/** Internal/Lab only: an unscoped post-quantum signer with an explicit `close`, for synthetic fixtures. */
export { openDeviceKeySigner } from './crypto/device-signer';
export {
  openSqliteStore,
  openSqliteConnection,
  makeSqliteLedgerPin,
} from '../adapters/node-sqlite/store';
export * from './testing';
export { createRecoveryVault, openRecoveryVault, openRecoveryVaultWithPasskey } from './recovery';
