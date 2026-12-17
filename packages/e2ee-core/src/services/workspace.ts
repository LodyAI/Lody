import { Context } from 'effect';
import type * as Bytes from '../internal/foundation/bytes';
import type { DeviceKeySigner } from '../internal/crypto/device-signer';

/**
 * The encrypted workspace (Org) a Layer stack serves.
 *
 * Every durable store and workflow is bound to exactly one Org genesis. Build one
 * Layer stack per workspace; the genesis must come from an independently trusted
 * source (an invitation pin, your own creation record), never from a server reply.
 *
 * @category Workspace
 */
export class WorkspaceScope extends Context.Service<
  WorkspaceScope,
  {
    /** Hash of the Org's signed genesis record; the root of all ledger authority. */
    readonly genesis: Bytes.GenesisHash;
  }
>()('@lody/e2ee-core/WorkspaceScope') {}

/**
 * The local device's key material, supplied by the platform.
 *
 * `ledgerSigner` signs ledger records, possession evidence, envelopes, reports,
 * and content with the post-quantum / P-384 key set; its deviceId is the device
 * identity in the ledger. `signer` carries the 32-byte Ed25519 transport public
 * key (iroh endpoint identity). `encryptionKeyPair` is the X-Wing pair whose
 * public half the ledger registers for this device; it opens epoch-key envelopes.
 * The platform owns private keys: the library never generates, exports or persists
 * them, and an injected signer cannot grant authority.
 *
 * @category Workspace
 */
export class DeviceIdentity extends Context.Service<
  DeviceIdentity,
  {
    /** Borrowed device transport identity (32-byte Ed25519 public key). */
    readonly signer: { readonly publicKey: Bytes.SigningPublicKey };
    /** Borrowed post-quantum signer for ledger records; its bundle's transport key equals `signer.publicKey`. */
    readonly ledgerSigner: DeviceKeySigner;
    /** Borrowed X-Wing keys registered for this device; retain them until all admitted native work settles. */
    readonly encryptionKeyPair: CryptoKeyPair;
  }
>()('@lody/e2ee-core/DeviceIdentity') {}
