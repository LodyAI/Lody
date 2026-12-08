import { Effect, Result } from 'effect';
import { deriveXWingPublicKey } from '../crypto/xwing';
import { xwingHpkeWasmActive } from '../crypto/xwing-hpke-wasm';
import * as Bytes from './bytes';
import { ContentError } from './errors';

type HandleState = {
  readonly publicHandle: CryptoKey;
  readonly publicKey: Bytes.EncryptionPublicKey;
  readonly seed: Uint8Array<ArrayBuffer>;
  readonly active: Set<Promise<void>>;
  closed: boolean;
};

const handles = new WeakMap<CryptoKey, HandleState>();
let openHandles = 0;
const fail = (code: string) => new ContentError({ code });

/** Test-only observer of live (unwiped) in-isolate X-Wing encryption handles. */
export function openEncryptionHandleCountForTests(): number {
  return openHandles;
}

const opaqueHandle = (type: KeyType) =>
  Object.freeze({
    type,
    extractable: false,
    algorithm: Object.freeze({ name: 'X-Wing' }),
    usages: Object.freeze(type === 'private' ? ['decapsulateBits'] : []),
  }) as unknown as CryptoKey;

/** Opaque in-isolate X-Wing encryption handle with explicit drain-and-wipe lifecycle. */
export interface ManagedEncryptionKeyPair {
  readonly enc: Bytes.EncryptionPublicKey;
  readonly encryption: Readonly<CryptoKeyPair>;
  readonly close: Effect.Effect<void>;
  /** Adapter helper: drains active HPKE leases and wipes the owned seed without Effect.run*. */
  readonly closeAsync: () => Promise<void>;
}

/**
 * Create an opaque, non-exportable in-isolate X-Wing encryption handle from a
 * 32-byte seed. Copies the seed; caller still wipes its own input buffer.
 * `close` refuses new borrows, awaits active HPKE operations, and wipes the seed.
 */
export function createEncryptionHandle(
  seedInput: Uint8Array
): Result.Result<ManagedEncryptionKeyPair, ContentError> {
  if (!(seedInput instanceof Uint8Array) || seedInput.length !== 32) {
    return Result.fail(fail('invalid-private-key'));
  }
  if (!xwingHpkeWasmActive()) {
    return Result.fail(fail('wasm-unavailable'));
  }
  const seed = new Uint8Array(seedInput);
  const derived = deriveXWingPublicKey(seed);
  if (!derived) {
    seed.fill(0);
    return Result.fail(fail('invalid-private-key'));
  }
  const parsed = Bytes.encryptionPublicKey(derived);
  if (Result.isFailure(parsed)) {
    seed.fill(0);
    return Result.fail(fail('invalid-private-key'));
  }
  const privateHandle = opaqueHandle('private');
  const publicHandle = opaqueHandle('public');
  const state: HandleState = {
    publicHandle,
    publicKey: parsed.success,
    seed,
    active: new Set(),
    closed: false,
  };
  handles.set(privateHandle, state);
  openHandles++;
  let closing: Promise<void> | undefined;
  const closeAsync = () => {
    state.closed = true;
    return (closing ??= Promise.all([...state.active]).then(() => {
      state.seed.fill(0);
      openHandles--;
    }));
  };
  const close = Effect.uninterruptible(Effect.promise(closeAsync));
  return Result.succeed(
    Object.freeze({
      enc: parsed.success,
      encryption: Object.freeze({ privateKey: privateHandle, publicKey: publicHandle }),
      close,
      closeAsync,
    })
  );
}

/**
 * Internal lease for `openEpochKeyHpke`: returns the live seed buffer and public key
 * only for handles minted by `createEncryptionHandle` in this isolate. Shape-compatible
 * or closed handles fail closed.
 */
export function borrowEncryptionSeed(pair: CryptoKeyPair):
  | {
      readonly seed: Uint8Array<ArrayBuffer>;
      readonly publicKey: Bytes.EncryptionPublicKey;
      readonly release: () => void;
    }
  | undefined {
  const state = handles.get(pair.privateKey);
  if (!state) return undefined;
  if (state.closed || state.publicHandle !== pair.publicKey) {
    throw fail('closed-or-invalid-key');
  }
  let settle!: () => void;
  const pending = new Promise<void>((resolve) => {
    settle = resolve;
  });
  state.active.add(pending);
  let released = false;
  return {
    seed: state.seed,
    publicKey: state.publicKey,
    release() {
      if (released) return;
      released = true;
      state.active.delete(pending);
      settle();
    },
  };
}
