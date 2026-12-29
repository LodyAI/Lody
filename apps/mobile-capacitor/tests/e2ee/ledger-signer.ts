import { sha256 } from '@noble/hashes/sha2.js';
import type { BrowserDevice } from '@lody/e2ee-core/adapters/browser-crypto';
import { makeDeviceKeySigner } from '@lody/e2ee-core/protocol';

/**
 * A synthetic test device's scoped ledger signer. Its signature seed is derived from
 * the transport key, so distinct test devices never share a P-384 key (admission
 * rejects reused component keys).
 */
export const ledgerSignerFor = (device: BrowserDevice) =>
  makeDeviceKeySigner({
    signatureSeed: sha256(device.publicKey.toBytes()),
    encryptionPublicKey: device.enc.toBytes(),
    transportPublicKey: device.publicKey.toBytes(),
  });
