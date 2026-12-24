import { Effect, Result } from 'effect';
import { sha256 } from '@noble/hashes/sha2.js';
import { DeviceIdentity } from '../../services/workspace';
import { VerifiedLedger } from '../ledger/verified-ledger';
import { InstalledEpochHistory } from '../keys/installed-keys';
import { commitEpochKey } from '../keys/history';
import {
  epochHistoryPacket,
  historicalDeviceIdentity,
  type LedgerView,
} from '../ledger/replay-view';
import { authenticateDocument, openAuthenticatedDocument, sealDocument } from '../content';
import { scopedDocumentKey, type DocumentKey } from '../content/document-key';
import { deviceId } from '../foundation/bytes';
import { ContentError } from '../foundation/errors';
import { disposeEpochKey } from '../foundation/epoch-key';
import {
  CONTENT_OVERHEAD_BYTES,
  inspectContentFrame,
  type ContentScope,
} from '../foundation/content-format';
import { keyId } from '../foundation/identifiers';
import { captureDeviceKeySigner } from '../crypto/device-signer';
import {
  borrow,
  isControl,
  domain,
  readContext,
  retain,
  validScope,
  type ReadingSecret,
  type Scope,
} from './keys';

const refused = () => new ContentError({ code: 'invalid-private-share' });
const binding = domain('workspace-share');
const resource = (scope: Scope, epoch: number): ContentScope => ({
  genesis: scope.genesis,
  epoch,
  purpose: 'doc-update',
  resource: 'private-share:' + keyId(sha256(readContext(scope))),
});

// Only the share envelope needs the current workspace epoch on publish. Its
// payload is one S, not P or U. W7 -> W8 -> W9 does not change this scope.
function withShareKey<A, E, R>(
  view: LedgerView,
  scope: ContentScope,
  use: (key: DocumentKey) => Effect.Effect<A, E, R>
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const history = yield* InstalledEpochHistory;
      const packet = yield* Effect.fromResult(epochHistoryPacket(view, scope.epoch));
      if (packet.abandoned || keyId(view.genesis.toBytes()) !== scope.genesis)
        return yield* refused();
      const leaf = yield* Effect.acquireUseRelease(
        history.read(scope.epoch),
        (key) =>
          Effect.gen(function* () {
            const commitment = yield* Effect.fromResult(
              commitEpochKey(view.genesis, scope.epoch, key)
            );
            if (!commitment.equals(packet.commitment)) return yield* refused();
            return yield* scopedDocumentKey(scope, key);
          }),
        (key) => Effect.sync(() => disposeEpochKey(key))
      );
      return yield* use(leaf);
    })
  );
}

/** After explicit approval release this cut, including future writes, to all
 * holders of the current workspace key. Persist the returned original for retry. */
export const prepareWorkspaceShare = Effect.fn(
  '@lody/e2ee-core/PrivateSessions.prepareWorkspaceShare'
)(function* (key: ReadingSecret) {
  if (isControl(key) || !borrow('read', key)) return yield* refused();
  const ledger = yield* VerifiedLedger;
  const signer = captureDeviceKeySigner((yield* DeviceIdentity).ledgerSigner);
  const view = yield* ledger.current();
  const self = yield* Effect.fromResult(deviceId(signer.deviceId));
  const author = yield* Effect.fromResult(historicalDeviceIdentity(view, self));
  if (author.kind !== 'personal' || keyId(author.memberInstance.toBytes()) !== key.scope.member)
    return yield* refused();
  const scope = resource(key.scope, view.inspectState().epoch.number);
  return yield* withShareKey(view, scope, (leaf) =>
    Effect.gen(function* () {
      const material = borrow('read', key);
      if (!material) return yield* refused();
      return yield* sealDocument({
        scope,
        documentKey: leaf,
        signer,
        plaintext: material,
        additionalData: binding,
        ledger: () =>
          ledger.current().pipe(
            Effect.mapError(refused),
            Effect.flatMap((current) =>
              current.inspectState().epoch.number === scope.epoch
                ? Effect.succeed(current)
                : Effect.fail(refused())
            )
          ),
      });
    })
  );
});

/** Open one workspace grant against an independently accepted owner and cut.
 * The caller owns the reading secret and must dispose it after use. */
export const openWorkspaceShare = Effect.fn('@lody/e2ee-core/PrivateSessions.openWorkspaceShare')(
  function* (expected: Scope, original: Uint8Array) {
    const target = Object.freeze({ ...expected });
    if (
      !validScope(target) ||
      !(original instanceof Uint8Array) ||
      original.length !== CONTENT_OVERHEAD_BYTES + 32
    )
      return yield* refused();
    const frame = new Uint8Array(original);
    const header = yield* Effect.fromResult(inspectContentFrame(frame, 'doc-update'));
    const scope = resource(target, header.epoch);
    const ledger = yield* VerifiedLedger;
    const view = yield* ledger.current();
    const proof = yield* authenticateDocument(view, scope, frame, binding);
    if (
      proof.author.kind !== 'personal' ||
      keyId(proof.author.memberInstance.toBytes()) !== target.member
    )
      return yield* refused();
    return yield* withShareKey(view, scope, (leaf) =>
      Effect.gen(function* () {
        yield* ledger.ensureCurrent(view);
        return yield* Effect.fromResult(
          Result.map(openAuthenticatedDocument(proof, leaf), (opened) =>
            retain<ReadingSecret>('read', target, opened.plaintext)
          )
        );
      })
    );
  }
);
