import { Effect } from 'effect';
import { InstalledEpochHistory } from '../../internal/keys/installed-keys';
import { VerifiedLedger } from '../../internal/ledger/verified-ledger';
import { makeStreamsUpdateBinding } from '../../internal/content/streams';
import { DeviceIdentity, WorkspaceScope } from '../../services/workspace';
import type { PrivateSessionKeyring } from '../../internal/private-session/content';

export { makeStreamsUpdateBinding };

/** Options of {@link streamsDocumentBinding}. */
export interface StreamsDocumentBindingOptions {
  /** Borrow a private session's installed reading keys for this resource. */
  readonly privateSession?: PrivateSessionKeyring;
  /** Stable logical document id (not a transport URL). */
  readonly resource: string;
  readonly model: 'loro' | 'flock' | 'roost';
  /** A number pins writes to that epoch; `'current'` selects the genuine current epoch per seal. */
  readonly writeEpoch: number | 'current';
}

/**
 * The payload-protection binding a current catalog `@loro-dev/streams-crdt` document uses
 * to seal updates (header 3) and Loro/Flock snapshots (header 4; `roost` rejects snapshots),
 * wired to this composition's services: the device signer, the verified
 * ledger and installed epoch keys (including recovered history).
 *
 * Every seal checks current write permission before encryption and again after
 * signing; every open verifies the historical signature before requesting a
 * key and the AEAD after. Snapshot reads additionally require the signer to be
 * a current writer, including after decryption; old update reads remain valid.
 * `openAuthenticated` additionally returns the verified historical author; its
 * owned plaintext must be cleared by the caller. Neither open grants execution
 * authority, and a snapshot signer is not the origin of every embedded turn.
 * Lives in the caller's Scope, which awaits active
 * operations on close. See {@link makeStreamsUpdateBinding} for the callback form.
 *
 * Requires `WorkspaceScope`, `DeviceIdentity`, `VerifiedLedger` and
 * `InstalledEpochHistory`.
 *
 * @category Loro Streams adapters
 */
export const streamsDocumentBinding = Effect.fnUntraced(function* (
  options: StreamsDocumentBindingOptions
) {
  const { genesis } = yield* WorkspaceScope;
  const { ledgerSigner } = yield* DeviceIdentity;
  const ledger = yield* VerifiedLedger;
  const history = yield* InstalledEpochHistory;
  return yield* makeStreamsUpdateBinding({
    ...options,
    genesis,
    signer: ledgerSigner,
    ledger: () => ledger.current(),
    readEpochKey: (epoch) => history.read(epoch),
  });
});
