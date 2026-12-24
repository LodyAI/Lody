import { privateRoom, parseSessionId } from './route';
import { Result } from 'effect';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { bytesEqual } from '../foundation/cbor';
import { concat } from '../foundation/concat';
import {
  type ContentScope,
  encodeContentContext,
  MAX_CONTENT_BYTES,
} from '../foundation/content-format';
import { copyEpochKeyBytes, type EpochKey } from '../foundation/epoch-key';
import { ContentError } from '../foundation/errors';
import { keyId } from '../foundation/identifiers';
import { historicalDeviceIdentity, type LedgerView } from '../ledger/replay-view';
import { deviceId } from '../foundation/bytes';
import {
  borrow,
  isControl,
  bytes,
  derive,
  failure,
  random,
  readContext,
  type ReadingSecret,
} from './keys';

const magic = Uint8Array.of(76, 80, 83, 49); // LPS1
const headerLength = magic.length + 16 + 16;
export const PRIVATE_OVERHEAD = headerLength + 24 + 16;
type Installed = { revision: number; key: ReadingSecret };
type State = {
  current: Installed;
  byId: Map<string, Installed>;
  byRevision: Map<number, string>;
};
declare const privateBinding: unique symbol;
/** Local view of verified, installed reading secrets. No network or remote head lookup. */
export interface PrivateSessionKeyring {
  readonly [privateBinding]: true;
}
const rings = new WeakMap<PrivateSessionKeyring, State>();
const keyRef = (key: ReadingSecret) => key.scope.version + key.scope.cut;

/** Borrow an installed reading key. Its owner must keep it alive while the binding uses it. */
export function keyring(
  key: ReadingSecret,
  revision: number
): Result.Result<PrivateSessionKeyring, ContentError> {
  if (!borrow('read', key) || !Number.isSafeInteger(revision) || revision < 0)
    return failure('invalid-private-install');
  const ring = Object.freeze({}) as PrivateSessionKeyring;
  const current = { revision, key };
  rings.set(ring, {
    current,
    byId: new Map([[keyRef(key), current]]),
    byRevision: new Map([[revision, keyRef(key)]]),
  });
  return Result.succeed(ring);
}

/**
 * Install only after authenticating and durably accepting a cut. Missing/pending updates
 * never reach this method. Older keys remain readable but cannot roll back the writer.
 */
export function install(
  ring: PrivateSessionKeyring,
  key: ReadingSecret,
  revision: number
): Result.Result<void, ContentError> {
  const state = rings.get(ring);
  if (!state || !borrow('read', key) || !Number.isSafeInteger(revision) || revision < 0)
    return failure('invalid-private-install');
  const old = state.current.key.scope,
    next = key.scope;
  if (
    old.genesis !== next.genesis ||
    old.member !== next.member ||
    old.machine !== next.machine ||
    old.session !== next.session ||
    isControl(key) !== isControl(state.current.key)
  )
    return failure('private-session-mismatch');
  const ref = keyRef(key),
    at = state.byRevision.get(revision),
    known = state.byId.get(ref);
  if (at !== undefined || known !== undefined) {
    const material = known && borrow('read', known.key);
    if (
      at !== ref ||
      known?.revision !== revision ||
      !material ||
      !bytesEqual(material, borrow('read', key)!)
    )
      return failure('private-session-conflict');
    return Result.succeed(undefined);
  }
  const row = { revision, key };
  state.byId.set(ref, row);
  state.byRevision.set(revision, ref);
  if (revision > state.current.revision) state.current = row;
  return Result.succeed(undefined);
}

export function checkTarget(
  ring: PrivateSessionKeyring,
  genesis: string,
  resource: string,
  model: string
) {
  const scope = rings.get(ring)?.current.key.scope;
  if (!scope || scope.genesis !== genesis) return failure('private-session-mismatch');
  const reserved = privateRoom(resource);
  if (reserved !== undefined || scope.session.startsWith('ps1_')) {
    if (
      reserved !== scope.session ||
      isControl(rings.get(ring)!.current.key) !== (model === 'loro')
    )
      return failure('private-session-mismatch');
    const route = parseSessionId(reserved);
    if (
      Result.isFailure(route) ||
      route.success.member !== scope.member ||
      route.success.machine !== scope.machine ||
      route.success.version !== scope.version
    )
      return failure('private-session-mismatch');
  }
  if (model === 'roost') {
    const match = /^roost:[^:]+:sh:(.+)$/.exec(resource);
    if (match?.[1] !== scope.session) return failure('private-session-mismatch');
  }
  return Result.succeed(undefined);
}

export function checkAuthor(ring: PrivateSessionKeyring, view: LedgerView, authorId: Uint8Array) {
  const scope = rings.get(ring)?.current.key.scope;
  const id = deviceId(authorId);
  if (!scope || Result.isFailure(id) || keyId(view.genesis.toBytes()) !== scope.genesis)
    return failure('private-session-mismatch');
  const identity = historicalDeviceIdentity(view, id.success);
  if (Result.isFailure(identity)) return failure('unauthorized');
  const author = identity.success;
  if (
    (author.kind === 'machine' && keyId(author.deviceId.toBytes()) === scope.machine) ||
    (author.kind === 'personal' && keyId(author.memberInstance.toBytes()) === scope.member)
  )
    return Result.succeed(undefined);
  return failure('unauthorized');
}

function withLeaf(
  key: ReadingSecret,
  epoch: EpochKey,
  scope: ContentScope,
  use: (leaf: Uint8Array, aad: Uint8Array) => Uint8Array
): Result.Result<Uint8Array, ContentError> {
  const secret = borrow('read', key);
  if (!secret || key.scope.genesis !== scope.genesis) return failure('invalid-private-key');
  return Result.flatMap(encodeContentContext(scope), (context) =>
    Result.try({
      try: () => {
        const aad = concat([readContext(key.scope), context]);
        const w = copyEpochKeyBytes(epoch);
        let pair: Uint8Array | undefined;
        let leaf: Uint8Array | undefined;
        try {
          pair = concat([secret, w]);
          leaf = derive(pair, 'content', aad);
          return use(leaf, aad);
        } finally {
          w.fill(0);
          pair?.fill(0);
          leaf?.fill(0);
        }
      },
      catch: () => new ContentError({ code: 'private-content-authentication-failed' }),
    })
  );
}

// Inner authenticated payload. Outer signed content and epoch commitment are unchanged.
export function sealPrivate(
  ring: PrivateSessionKeyring,
  epoch: EpochKey,
  scope: ContentScope,
  plain: Uint8Array
) {
  const key = rings.get(ring)?.current.key;
  if (!key) return failure('invalid-private-key');
  if (plain.byteLength > MAX_CONTENT_BYTES - PRIVATE_OVERHEAD) return failure('content-too-large');
  return Result.flatMap(random(24), (nonce) =>
    withLeaf(key, epoch, scope, (leaf, aad) =>
      concat([
        magic,
        bytes(key.scope.version),
        bytes(key.scope.cut),
        nonce,
        xchacha20poly1305(leaf, nonce, aad).encrypt(plain),
      ])
    )
  );
}

export function openPrivate(
  ring: PrivateSessionKeyring,
  epoch: EpochKey,
  scope: ContentScope,
  frame: Uint8Array
) {
  if (
    frame.length < PRIVATE_OVERHEAD ||
    frame.length > MAX_CONTENT_BYTES ||
    !bytesEqual(frame.subarray(0, 4), magic)
  )
    return failure('invalid-private-frame');
  const key = rings.get(ring)?.byId.get(keyId(frame.subarray(4, headerLength)))?.key;
  if (!key) return failure('missing-private-key');
  return withLeaf(key, epoch, scope, (leaf, aad) =>
    xchacha20poly1305(leaf, frame.subarray(headerLength, headerLength + 24), aad).decrypt(
      frame.subarray(headerLength + 24)
    )
  );
}
