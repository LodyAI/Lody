import { getPublicKey, hashes, sign } from '@noble/ed25519';
import { sha512 } from '@noble/hashes/sha2.js';
import { Effect, Result } from 'effect';
import * as Bytes from './bytes';
import { ContentError } from './errors';
import { createEncryptionHandle } from './encryption-handle';
import type { DeviceSigner } from './signing';
import { MAX_CONTENT_BYTES } from './content-format';

// The pinned synchronous Ed25519 implementation always uses this fixed hash.
hashes.sha512 = sha512;

/** Borrowed JS/WASM device capabilities. The Scope owns them; close drains HPKE and wipes owned private bytes. */
export interface BrowserDevice extends DeviceSigner {
  /** Derived 1216-byte X-Wing public key; its ledger admission must be established separately. */
  readonly enc: Bytes.EncryptionPublicKey;
  /** Opaque, in-isolate handles accepted by openEpochKeyHpke; these are not native WebCrypto keys. */
  readonly encryption: Readonly<CryptoKeyPair>;
  /** Stop new signing/HPKE immediately, await admitted HPKE settlement, then wipe the owned secrets. Idempotent. */
  readonly close: Effect.Effect<void>;
  /**
   * Hands a copy of the 32-byte Ed25519 seed to one native transport opener (the
   * mobile iroh endpoint, whose EndpointId is this signing key) and wipes the copy
   * after `open` settles. Purpose-limited: hosts pass only the native iroh opener;
   * never return, log or retain it. Fails once the device is closed. Close waits
   * for an admitted handoff before wiping the device's own secrets.
   */
  readonly withTransportSeed: <A>(
    open: (seed: Uint8Array) => Promise<A>
  ) => Effect.Effect<A, ContentError>;
}

const fail = (code: string) => new ContentError({ code });

/**
 * Import independent raw 32-byte Ed25519 seed and 32-byte X-Wing seed supplied by
 * the platform. Inputs are copied, never exported; caller-owned input buffers still
 * require wiping. Scope release closes/drains these capabilities. No generation,
 * persistence, KEK, pairing or membership authority is supplied here. Derive and
 * compare the returned public identities with the retained approved binding before use.
 */
export const importBrowserDevice = Effect.fnUntraced(function* (input: {
  readonly signingPrivate: Uint8Array;
  readonly encryptionPrivate: Uint8Array;
}) {
  return yield* Effect.acquireRelease(
    Effect.uninterruptible(
      Effect.try({
        try: (): BrowserDevice => {
          if (
            !(input?.signingPrivate instanceof Uint8Array) ||
            input.signingPrivate.length !== 32 ||
            !(input.encryptionPrivate instanceof Uint8Array) ||
            input.encryptionPrivate.length !== 32
          )
            throw fail('invalid-private-key');
          const signing = new Uint8Array(input.signingPrivate);
          let encryptionHandle: ReturnType<typeof createEncryptionHandle> | undefined;
          try {
            const publicKey = Result.getOrThrow(Bytes.signingPublicKey(getPublicKey(signing)));
            encryptionHandle = createEncryptionHandle(input.encryptionPrivate);
            if (Result.isFailure(encryptionHandle)) throw encryptionHandle.failure;
            const managed = encryptionHandle.success;
            const active = new Set<Promise<void>>();
            let closed = false;
            let closing: Promise<void> | undefined;
            const close = Effect.uninterruptible(
              Effect.promise(() => {
                closed = true;
                return (closing ??= Promise.all([...active, managed.closeAsync()]).then(() => {
                  signing.fill(0);
                }));
              })
            );
            return Object.freeze({
              publicKey,
              enc: managed.enc,
              encryption: managed.encryption,
              close,
              withTransportSeed: <A>(open: (seed: Uint8Array) => Promise<A>) =>
                Effect.suspend(() => {
                  if (closed) return Effect.fail(fail('closed'));
                  const copy = new Uint8Array(signing);
                  let settle!: () => void;
                  const settled = new Promise<void>((resolve) => {
                    settle = resolve;
                  });
                  active.add(settled);
                  // Uninterruptible: the native opener cannot be cancelled, so the wipe
                  // and close's drain wait for its actual settlement, and a caller's
                  // acquireRelease always receives the opened resource.
                  return Effect.uninterruptible(
                    Effect.tryPromise({
                      try: () => open(copy),
                      catch: () => fail('transport-open-failed'),
                    })
                  ).pipe(
                    Effect.ensuring(
                      Effect.sync(() => {
                        copy.fill(0);
                        active.delete(settled);
                        settle();
                      })
                    )
                  );
                }),
              sign: (message: Uint8Array) =>
                Effect.suspend(() => {
                  if (closed) return Effect.fail(fail('closed'));
                  if (!(message instanceof Uint8Array) || message.length > MAX_CONTENT_BYTES + 4096)
                    return Effect.fail(fail('signing-message-too-large'));
                  const owned = new Uint8Array(message);
                  return Effect.try({
                    try: () => {
                      try {
                        return Result.getOrThrow(Bytes.signature(sign(owned, signing)));
                      } finally {
                        owned.fill(0);
                      }
                    },
                    catch: () => fail('sign-failed'),
                  });
                }),
            });
          } catch (cause) {
            signing.fill(0);
            if (encryptionHandle && Result.isSuccess(encryptionHandle)) {
              void encryptionHandle.success.closeAsync();
            }
            throw cause;
          }
        },
        catch: (cause) => (cause instanceof ContentError ? cause : fail('invalid-private-key')),
      })
    ),
    (device) => device.close
  );
});
