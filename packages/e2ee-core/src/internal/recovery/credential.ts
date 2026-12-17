import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { fromHex } from './crypto';
import { ownRecoveryPackage, wipeRecoveryPackage, type RecoveryPrivatePackage } from './vault';

const domain = new TextEncoder().encode('lody-e2ee/recovery-credential/v2\0');

/** R's service access credential and the SHA-256 hash registered for it. Wipe `credential` after use. */
export interface RecoveryAccessCredential {
  readonly credential: Uint8Array;
  readonly credentialHash: Uint8Array;
}

/**
 * Derive R's service access credential from its independent 32-byte
 * `credentialSecret` in the private package (decoupled from R's Ed25519 signing
 * key so future signature migrations do not affect recovery mailbox credentials):
 * HKDF-SHA256 over `credentialSecret`, salt = genesis hash, info =
 * `lody-e2ee/recovery-credential/v2\0` followed by the 16-byte membership ID.
 * The credential only authenticates R to the service; it grants no ledger
 * authority and adds nothing beyond holding R's private package.
 */
export function deriveRecoveryAccessCredential(
  input: RecoveryPrivatePackage
): RecoveryAccessCredential {
  const owned = ownRecoveryPackage(input);
  // RFC 5869 with SHA-256 and L = 32, so expand is one block: T(1) = HMAC(PRK,
  // info | 0x01). Write every intermediate into buffers owned and wiped here.
  const salt = fromHex(owned.genesis),
    membership = fromHex(owned.membershipId, 16),
    message = new Uint8Array(domain.length + membership.length + 1),
    prk = new Uint8Array(32),
    credential = new Uint8Array(32),
    credentialHash = new Uint8Array(32);
  let returned = false;
  try {
    message.set(domain);
    message.set(membership, domain.length);
    message[message.length - 1] = 1;
    hmac.create(sha256, salt).update(owned.credentialSecret).digestInto(prk);
    hmac.create(sha256, prk).update(message).digestInto(credential);
    const hasher = sha256.create();
    hasher.update(credential).digestInto(credentialHash);
    hasher.destroy();
    returned = true;
    return { credential, credentialHash };
  } finally {
    prk.fill(0);
    message.fill(0);
    membership.fill(0);
    salt.fill(0);
    if (!returned) {
      credential.fill(0);
      credentialHash.fill(0);
    }
    wipeRecoveryPackage(owned);
  }
}
