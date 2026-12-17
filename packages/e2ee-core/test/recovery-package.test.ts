import { deviceByTransportKey } from '@lody/e2ee-core/protocol';
import { createHmac } from 'node:crypto';
import { Deferred, Effect, Exit, Fiber, Result, Scope } from 'effect';
import { describe, expect, it, vi } from 'vitest';

// Probe: record every CBOR decode input/output and encode output so the test can
// observe the temporaries that hold decrypted package secrets.
const probe = vi.hoisted(() => ({
  inputs: [] as Uint8Array[],
  decoded: [] as unknown[],
  encoded: [] as Uint8Array[],
}));
vi.mock('@ipld/dag-cbor', async (original) => {
  const actual = await original<typeof import('@ipld/dag-cbor')>();
  return {
    ...actual,
    decode: (bytes: Uint8Array) => {
      probe.inputs.push(bytes);
      const value = actual.decode(bytes);
      probe.decoded.push(value);
      return value;
    },
    encode: (value: unknown) => {
      const bytes = actual.encode(value);
      probe.encoded.push(bytes);
      return bytes;
    },
  };
});

import {
  canonical,
  ciphertextDigest,
  decryptVault,
  encryptVault,
  type VaultCiphertext,
} from '../src/internal/recovery/crypto';
import { deriveRecoveryAccessCredential } from '../src/internal/recovery/credential';
import {
  disposeRecoveryIdentity,
  generateRecoveryPackage,
  importRecoveryIdentity,
} from '../src/internal/recovery/identity';
import vaultVector from './recovery-vault-vector.json';
import {
  useCanonicalSecret,
  vaultPrfInput,
  verifiedPasskeyPrf,
} from '../src/internal/recovery/crypto';
import {
  createRecoveryVault,
  openRecoveryVault,
  openRecoveryVaultWithPasskey,
  ownRecoveryPackage,
  parseRecoveryFile,
  wipeRecoveryPackage,
  type RecoveryPrivatePackage,
  type RecoveryVaultLocalStore,
  type RecoveryVaultStore,
} from '../src/internal/recovery/vault';

const memoryStores = () => {
  const entries = new Map<string, VaultCiphertext>();
  const local = new Map<string, Uint8Array>();
  let index: VaultCiphertext | null = null;
  const store: RecoveryVaultStore = {
    putImmutable: (_vault, entry) => Effect.sync(() => void entries.set(entry.entryId, entry)),
    readEntry: (_vault, id) => Effect.sync(() => entries.get(id) ?? null),
    readIndex: () => Effect.sync(() => index),
    compareAndSwapIndex: (_vault, _expected, next) =>
      Effect.sync(() => {
        index = next;
        return 'Committed' as const;
      }),
    deleteUnreferenced: (_vault, id) => Effect.sync(() => void entries.delete(id)),
  };
  const journal: RecoveryVaultLocalStore = {
    read: (key) => Effect.sync(() => local.get(key) ?? null),
    compareAndSwap: (key, _expected, next) =>
      Effect.sync(() => {
        local.set(key, new Uint8Array(next));
        return 'Committed' as const;
      }),
    list: (prefix) =>
      Effect.sync(() =>
        [...local].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value }))
      ),
  };
  return { store, local: journal };
};

const contains = (haystack: Uint8Array, needle: Uint8Array) =>
  Buffer.from(haystack).includes(Buffer.from(needle));
const seedOf = (pkcs8: Uint8Array) => pkcs8.slice(16, 48);
const privateLeaves = (value: unknown): Uint8Array[] =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (
        ['signatureSeed', 'transportPrivate', 'encryptionPrivate', 'credentialSecret'] as const
      ).flatMap((field) => {
        const leaf = (value as Record<string, unknown>)[field];
        return leaf instanceof Uint8Array ? [leaf] : [];
      })
    : [];
const resetProbe = () => {
  probe.inputs.length = 0;
  probe.decoded.length = 0;
  probe.encoded.length = 0;
};
/** Every probed temporary is wiped: decoded private fields are all zero and no
 * decode input or re-encoding still holds either private seed. */
const expectWiped = (seeds: readonly Uint8Array[]) => {
  const leaves = probe.decoded.flatMap(privateLeaves);
  expect(leaves.length).toBeGreaterThan(0);
  for (const leaf of leaves) expect(leaf.every((byte) => byte === 0)).toBe(true);
  for (const bytes of [...probe.inputs, ...probe.encoded])
    for (const seed of seeds) expect(contains(bytes, seed)).toBe(false);
};

describe('recovery package plaintext ownership', () => {
  it('reads another workspace while a package fetch is pending and drains the admitted read on close', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const stores = memoryStores();
          const entered = Deferred.makeUnsafe<void>();
          const release = Deferred.makeUnsafe<void>();
          let blockedId = '';
          const originalRead = stores.store.readEntry;
          stores.store.readEntry = (vaultId, entryId) =>
            Effect.gen(function* () {
              if (entryId === blockedId) {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
              }
              return yield* originalRead(vaultId, entryId);
            });
          const scope = yield* Scope.make();
          const { vault, recoveryFile } = yield* createRecoveryVault({
            locator: 'abc',
            ...stores,
          }).pipe(Scope.provide(scope));
          const refs = [];
          for (const genesis of ['11', '22']) {
            const bundle = yield* generateRecoveryPackage({
              genesis: genesis.repeat(32),
              membershipId: '33'.repeat(16),
              generation: 0,
              trust: {
                source: 'synthetic',
                genesisRecord: new Uint8Array(64).fill(3),
                head: '44'.repeat(32),
                length: 1,
              },
            });
            refs.push(yield* vault.upload(bundle));
            wipeRecoveryPackage(bundle);
          }
          // Observe only synthetic V copies at the byte-buffer boundary. This
          // supplies an explicit signal that close has stopped read admission.
          const parsed = parseRecoveryFile(recoveryFile);
          const wrapped = (yield* stores.store.readEntry(vault.vaultId, vault.vaultId))!;
          const expectedMaster = decryptVault(parsed.unlock, vault.vaultId, wrapped, 'file-wrap');
          parsed.unlock.fill(0);
          const copies: Uint8Array[] = [];
          let parentMaster: Uint8Array | undefined;
          const closed = Deferred.makeUnsafe<void>();
          const slice = Uint8Array.prototype.slice;
          const fill = Uint8Array.prototype.fill;
          const sliceProbe = vi
            .spyOn(Uint8Array.prototype, 'slice')
            .mockImplementation(function (this: Uint8Array, start, end) {
              const copy = slice.call(this, start, end);
              if (
                this.length === expectedMaster.length &&
                this.every((v, i) => v === expectedMaster[i])
              ) {
                parentMaster = this;
                copies.push(copy);
              }
              return copy;
            });
          const fillProbe = vi
            .spyOn(Uint8Array.prototype, 'fill')
            .mockImplementation(function (this: Uint8Array, value, start, end) {
              const result = fill.call(this, value, start, end);
              if (this === parentMaster && value === 0) Deferred.doneUnsafe(closed, Effect.void);
              return result;
            });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              sliceProbe.mockRestore();
              fillProbe.mockRestore();
              expectedMaster.fill(0);
            })
          );
          blockedId = refs[0].entryId;
          const first = yield* vault.readEntry(refs[0]).pipe(Effect.forkChild);
          yield* Deferred.await(entered);
          // B must decrypt before A's network promise is allowed to settle.
          const second = yield* vault.readEntry(refs[1]);
          expect(second.genesis).toBe('22'.repeat(32));
          wipeRecoveryPackage(second);
          const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
          yield* Deferred.await(closed);
          expect(closing.pollUnsafe()).toBeUndefined();
          expect(copies).toHaveLength(2);
          expect(copies[0].some((v) => v !== 0)).toBe(true);
          expect(copies[1].every((v) => v === 0)).toBe(true);
          const duringClose = yield* Effect.result(vault.readEntry(refs[1]));
          expect(Result.isFailure(duringClose) ? duringClose.failure : null).toMatchObject({
            code: 'closed',
          });
          yield* Deferred.succeed(release, undefined);
          const late = yield* Fiber.join(first);
          expect(late.genesis).toBe('11'.repeat(32));
          wipeRecoveryPackage(late);
          yield* Fiber.join(closing);
          expect(copies.every((copy) => copy.every((v) => v === 0))).toBe(true);
          const refused = yield* Effect.result(vault.readEntry(refs[1]));
          expect(Result.isFailure(refused) ? refused.failure : null).toMatchObject({
            code: 'closed',
          });
          recoveryFile.fill(0);
        })
      )
    );
  });

  it('wipes decoded secrets when readEntry or readCandidate rejects an invalid package, and returns owned copies on success', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const stores = memoryStores();
          const { vault, recoveryFile } = yield* createRecoveryVault({
            locator: 'https://synthetic.invalid/vault',
            ...stores,
          });
          const file = parseRecoveryFile(recoveryFile);
          const wrapped = (yield* stores.store.readEntry(vault.vaultId, vault.vaultId))!;
          const master = decryptVault(file.unlock, vault.vaultId, wrapped, 'file-wrap');
          const bundle = yield* generateRecoveryPackage({
            genesis: '11'.repeat(32),
            membershipId: '22'.repeat(16),
            generation: 0,
            trust: {
              source: 'synthetic',
              genesisRecord: new Uint8Array(64).fill(3),
              head: '33'.repeat(32),
              length: 1,
            },
          });
          const seeds = [
            seedOf(bundle.transportPrivate),
            bundle.signatureSeed.slice(),
            bundle.encryptionPrivate.slice(),
            bundle.credentialSecret.slice(),
          ];
          const withPublic = new Uint8Array([
            0x30,
            0x51,
            0x02,
            0x01,
            0x01,
            ...bundle.transportPrivate.slice(5, 48),
            0x81,
            0x21,
            0x00,
            ...bundle.transportPublic,
          ]);
          const wrongOidSigning = new Uint8Array(bundle.transportPrivate);
          wrongOidSigning[11] = 0x6e;
          const { formatVersion: _omitted, ...unversioned } = bundle;
          const invalid: Record<string, unknown> = {
            'missing version': unversioned,
            'other version': { ...bundle, formatVersion: 1 },
            'v2 with public key': { ...bundle, transportPrivate: withPublic },
            'wrong OID': { ...bundle, transportPrivate: wrongOidSigning },
            'short transport encoding': {
              ...bundle,
              transportPrivate: bundle.transportPrivate.slice(0, 47),
            },
            'short signature seed': {
              ...bundle,
              signatureSeed: bundle.signatureSeed.slice(0, 31),
            },
            'uppercase device id': { ...bundle, deviceId: bundle.deviceId.toUpperCase() },
            'long encryption encoding': {
              ...bundle,
              encryptionPrivate: new Uint8Array([...bundle.encryptionPrivate, 0]),
            },
            'short credential secret': {
              ...bundle,
              credentialSecret: bundle.credentialSecret.slice(0, 31),
            },
          };
          const seal = (value: unknown, entryId: string) => {
            const plain = canonical(value);
            const entry = encryptVault(
              master,
              vault.vaultId,
              { entryId, revision: 0, previous: null, purpose: 'workspace-entry' },
              plain
            );
            plain.fill(0);
            return entry;
          };
          let n = 0;
          for (const [name, value] of Object.entries(invalid)) {
            const entryId = (++n).toString(16).padStart(64, '0');
            const entry = seal(value, entryId);
            yield* stores.store.putImmutable(vault.vaultId, entry);
            const ref = {
              genesis: bundle.genesis,
              membershipId: bundle.membershipId,
              generation: 0,
              entryId,
              digest: ciphertextDigest(entry),
              retired: false,
            };
            resetProbe();
            const read = yield* Effect.result(vault.readEntry(ref));
            expect(Result.isFailure(read), name).toBe(true);
            if (Result.isFailure(read))
              expect(read.failure, name).toMatchObject({ code: 'invalid-input' });
            expectWiped(seeds);
            resetProbe();
            const candidate = yield* Effect.result(vault.readCandidate(entryId));
            expect(Result.isFailure(candidate), name).toBe(true);
            expectWiped(seeds);
          }

          const ref = yield* vault.upload(bundle);
          resetProbe();
          const read: RecoveryPrivatePackage = yield* vault.readEntry(ref);
          expect(read.formatVersion).toBe(2);
          expect(read.signatureSeed).toEqual(bundle.signatureSeed);
          expect(read.transportPrivate).toEqual(bundle.transportPrivate);
          expect(read.encryptionPrivate).toEqual(bundle.encryptionPrivate);
          expectWiped(seeds);
          resetProbe();
          const candidate = (yield* vault.readCandidate(ref.entryId))!;
          expect(candidate.reference).toEqual(ref);
          expect(candidate.value.signatureSeed).toEqual(bundle.signatureSeed);
          expectWiped(seeds);
          wipeRecoveryPackage(read);
          wipeRecoveryPackage(candidate.value);
          wipeRecoveryPackage(bundle);
          master.fill(0);
        })
      )
    );
  });
});

// Independent Python vector (test/generate-recovery-vault-vector.py).
const hexBytes = (value: string) => Uint8Array.from(Buffer.from(value, 'hex'));
const vectorPackage = (): RecoveryPrivatePackage => ({
  ...vaultVector.package,
  formatVersion: 2,
  signatureSeed: hexBytes(vaultVector.package.signatureSeed),
  transportPublic: hexBytes(vaultVector.package.transportPublic),
  encryptionPublic: hexBytes(vaultVector.package.encryptionPublic),
  transportPrivate: hexBytes(vaultVector.package.transportPrivate),
  encryptionPrivate: hexBytes(vaultVector.package.encryptionPrivate),
  credentialSecret: hexBytes(vaultVector.package.credentialSecret),
  trust: {
    ...vaultVector.package.trust,
    genesisRecord: hexBytes(vaultVector.package.trust.genesisRecord),
  },
});

describe('recovery access credential', () => {
  it('derives the pinned credential and hash from independent credentialSecret, genesis and membershipId', () => {
    const input = vectorPackage();
    const derived = deriveRecoveryAccessCredential(input);
    expect(Buffer.from(derived.credential).toString('hex')).toBe(
      vaultVector.recoveryCredential.credential
    );
    expect(Buffer.from(derived.credentialHash).toString('hex')).toBe(
      vaultVector.recoveryCredential.credentialHash
    );
    // The caller's package is borrowed, never wiped or changed.
    expect(input.credentialSecret).toEqual(vectorPackage().credentialSecret);
    // Decoupled from signing key material so signature migrations keep credentials stable.
    const differentSigning = deriveRecoveryAccessCredential({
      ...input,
      transportPublic: new Uint8Array(32).fill(9),
      signatureSeed: new Uint8Array(32).fill(9),
    });
    expect(differentSigning.credentialHash).toEqual(derived.credentialHash);
    const otherGenesis = deriveRecoveryAccessCredential({ ...input, genesis: '23'.repeat(32) });
    expect(otherGenesis.credentialHash).not.toEqual(derived.credentialHash);
    const otherMembership = deriveRecoveryAccessCredential({
      ...input,
      membershipId: '89'.repeat(16),
    });
    expect(otherMembership.credentialHash).not.toEqual(derived.credentialHash);
  });

  it('refuses a malformed credential secret or non-RFC 8410 signing key', () => {
    const input = vectorPackage();
    expect(() =>
      deriveRecoveryAccessCredential({
        ...input,
        credentialSecret: input.credentialSecret.slice(0, 31),
      })
    ).toThrow(expect.objectContaining({ code: 'invalid-input' }));
    expect(() =>
      deriveRecoveryAccessCredential({
        ...input,
        transportPrivate: input.transportPrivate.slice(0, 47),
      })
    ).toThrow(expect.objectContaining({ code: 'invalid-input' }));
    for (const extended of [
      { ...input, transportSeed: new Uint8Array(32) },
      { ...input, trust: { ...input.trust, endpoint: 'https://other.example' } },
    ])
      expect(() => ownRecoveryPackage(extended as RecoveryPrivatePackage)).toThrow(
        expect.objectContaining({ code: 'invalid-input' })
      );
  });
});

describe('recovery access credential lifetime', () => {
  // Probe: record every Uint8Array constructed while deriving, so library and
  // local temporaries (OKM, PRK, HMAC pads, hash blocks) can be inspected.
  const recordAllocations = <A>(work: () => A) => {
    const allocated: Uint8Array[] = [];
    const Original = globalThis.Uint8Array;
    globalThis.Uint8Array = new Proxy(Original, {
      construct(target, args, newTarget) {
        const value = Reflect.construct(target, args, newTarget) as Uint8Array;
        allocated.push(value);
        return value;
      },
    });
    try {
      return { result: work(), allocated };
    } catch (error) {
      return { error, allocated };
    } finally {
      globalThis.Uint8Array = Original;
    }
  };
  const holds = (buffer: Uint8Array, secret: Uint8Array) =>
    Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength).includes(Buffer.from(secret));
  // Independent node:crypto values for the pinned vector.
  const prk = createHmac('sha256', hexBytes(vaultVector.package.genesis))
    .update(hexBytes(vaultVector.package.credentialSecret))
    .digest();
  const credential = hexBytes(vaultVector.recoveryCredential.credential);

  it('leaves no credential or PRK in any temporary after success, and the returned copy is usable', () => {
    const input = vectorPackage();
    const { result, allocated } = recordAllocations(() => deriveRecoveryAccessCredential(input));
    expect(Buffer.from(result!.credential).toString('hex')).toBe(
      vaultVector.recoveryCredential.credential
    );
    expect(Buffer.from(result!.credentialHash).toString('hex')).toBe(
      vaultVector.recoveryCredential.credentialHash
    );
    expect(allocated.length).toBeGreaterThan(0);
    for (const buffer of allocated) {
      expect(holds(buffer, prk)).toBe(false);
      if (buffer.buffer !== result!.credential.buffer)
        expect(holds(buffer, credential)).toBe(false);
    }
    result!.credential.fill(0);
    wipeRecoveryPackage(input);
    for (const buffer of allocated) expect(holds(buffer, credential)).toBe(false);
  });

  it('leaves no credential or PRK after a refused derivation', () => {
    const input = { ...vectorPackage(), credentialSecret: new Uint8Array(31).fill(9) };
    const { error, allocated } = recordAllocations(() => deriveRecoveryAccessCredential(input));
    expect(error).toMatchObject({ code: 'invalid-input' });
    for (const buffer of allocated) {
      expect(holds(buffer, prk)).toBe(false);
      expect(holds(buffer, credential)).toBe(false);
    }
  });
});

describe('independently encoded recovery vault', () => {
  const bytes = (value: string) => new Uint8Array(Buffer.from(value, 'hex'));
  const hexOf = (value: Uint8Array) => Buffer.from(value).toString('hex');
  const entry = (value: { entryId: string; revision: number; body: string }): VaultCiphertext => ({
    entryId: value.entryId,
    revision: value.revision,
    body: bytes(value.body),
  });
  const v = vaultVector;
  const expectedPackage = {
    ...v.package,
    signatureSeed: bytes(v.package.signatureSeed),
    transportPublic: bytes(v.package.transportPublic),
    encryptionPublic: bytes(v.package.encryptionPublic),
    transportPrivate: bytes(v.package.transportPrivate),
    encryptionPrivate: bytes(v.package.encryptionPrivate),
    credentialSecret: bytes(v.package.credentialSecret),
    trust: { ...v.package.trust, genesisRecord: bytes(v.package.trust.genesisRecord) },
  };
  const populated = (index: VaultCiphertext) =>
    Effect.gen(function* () {
      const stores = memoryStores();
      for (const wrap of [v.fileWrap, v.prfWrap, v.workspaceEntry])
        yield* stores.store.putImmutable(v.vaultId, entry(wrap));
      yield* stores.store.compareAndSwapIndex(v.vaultId, null, index, []);
      return stores;
    });
  const failureCode = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.flip,
      Effect.map((error) => (error as { code?: string }).code)
    );

  it('a disposed recovery identity can no longer sign ledger records or device objects, even through effects built before dispose', async () => {
    const { importRecoveryIdentity, disposeRecoveryIdentity } =
      await import('../src/internal/recovery/identity');
    const identity = await Effect.runPromise(importRecoveryIdentity(vectorPackage()));
    const borrowed = identity.ledgerSigner;
    const message = new TextEncoder().encode('after dispose');
    const domain = new TextEncoder().encode('lody-e2ee/test/v1\0');
    expect((await Effect.runPromise(borrowed.signDevice(domain, message))).length).toBe(96);
    // Built while open, run only after dispose (as a retry would).
    const pending = [
      borrowed.signDevice(domain, message),
      borrowed.signControl(domain, message),
    ] as const;
    await Effect.runPromise(disposeRecoveryIdentity(identity));
    for (const effect of [
      ...pending,
      borrowed.signDevice(domain, message),
      borrowed.signControl(domain, message),
    ])
      expect(await Effect.runPromise(failureCode(effect as Effect.Effect<unknown, unknown>))).toBe(
        'closed'
      );
  });

  it('imports R only when the package seeds reproduce its deviceId and public keys', async () => {
    const { importRecoveryIdentity, disposeRecoveryIdentity } =
      await import('../src/internal/recovery/identity');
    const attempt = (value: RecoveryPrivatePackage) =>
      Effect.runPromise(
        Effect.result(
          Effect.acquireUseRelease(
            importRecoveryIdentity(value),
            (identity) => Effect.succeed(hexOf(identity.deviceId)),
            disposeRecoveryIdentity
          )
        )
      );
    // The independent generator derived this deviceId with dilithium-py and OpenSSL P-384.
    expect(await attempt(vectorPackage())).toEqual(Result.succeed(v.package.deviceId));
    const otherSeed = vectorPackage();
    otherSeed.signatureSeed.fill(0x57);
    for (const changed of [
      { ...vectorPackage(), deviceId: '00'.repeat(32) },
      otherSeed,
      { ...vectorPackage(), transportPublic: new Uint8Array(32).fill(9) },
    ]) {
      const result = await attempt(changed);
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result))
        expect(result.failure).toMatchObject({ code: 'authentication' });
    }
  });

  it('keeps the recovery file, every wrap and the package bytes', () => {
    // Created outside this codebase; a failure means existing vaults stop opening.
    const file = bytes(v.recoveryFile);
    expect(parseRecoveryFile(file)).toEqual({
      vaultId: v.vaultId,
      locator: v.locator,
      unlock: bytes(v.unlock),
    });
    expect(hexOf(canonical(['vault-v1', 1, v.vaultId, v.locator, bytes(v.unlock)]))).toBe(
      v.recoveryFile
    );
    expect(vaultPrfInput()).toEqual(bytes(v.prfInput));
    for (const [wrap, secret, purpose] of [
      [v.fileWrap, v.unlock, 'file-wrap'],
      [v.prfWrap, v.prfOutput, 'prf-wrap'],
    ] as const) {
      expect(ciphertextDigest(entry(wrap))).toBe(wrap.digest);
      expect(decryptVault(bytes(secret), v.vaultId, entry(wrap), purpose)).toEqual(bytes(v.master));
    }
    const plain = decryptVault(
      bytes(v.master),
      v.vaultId,
      entry(v.workspaceEntry),
      'workspace-entry'
    );
    expect(plain).toEqual(bytes(v.workspaceEntry.plaintext));
    const owned = useCanonicalSecret(plain, (value) =>
      ownRecoveryPackage(value as RecoveryPrivatePackage)
    );
    expect(owned).toEqual(expectedPackage);
    expect(hexOf(canonical(owned))).toBe(v.workspaceEntry.plaintext);
    for (const index of [v.indexFirst, v.index]) {
      expect(ciphertextDigest(entry(index))).toBe(index.digest);
      expect(decryptVault(bytes(v.master), v.vaultId, entry(index), 'index')).toEqual(
        bytes(index.plaintext)
      );
    }
  });

  it('opens with the recovery file and with the passkey, and reads the index and package', () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const byFile = yield* openRecoveryVault({
            ...(yield* populated(entry(v.index))),
            recoveryFile: bytes(v.recoveryFile),
            locator: v.locator,
          });
          const index = yield* byFile.readIndex();
          expect(index.value).toEqual(v.expectedIndex);
          expect(yield* byFile.readEntry(v.expectedIndex.entries[0]!)).toEqual(expectedPackage);
          const prf = yield* verifiedPasskeyPrf({
            credentialId: v.credentialId,
            userVerified: true,
            extension: { results: { first: bytes(v.prfOutput).slice().buffer } },
          });
          const byPasskey = yield* openRecoveryVaultWithPasskey({
            ...(yield* populated(entry(v.index))),
            vaultId: v.vaultId,
            locator: v.locator,
            credential: prf,
          });
          expect((yield* byPasskey.readIndex()).value).toEqual(v.expectedIndex);
        })
      )
    ));

  it('refuses a recovery file naming another service before any vault read', () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const stores = yield* populated(entry(v.index));
          const reads: string[] = [];
          const store: RecoveryVaultStore = {
            ...stores.store,
            readEntry: (vaultId, entryId) => {
              reads.push(entryId);
              return stores.store.readEntry(vaultId, entryId);
            },
            readIndex: (vaultId) => {
              reads.push('index');
              return stores.store.readIndex(vaultId);
            },
          };
          const open = (locator: string) =>
            failureCode(
              openRecoveryVault({ ...stores, store, recoveryFile: bytes(v.recoveryFile), locator })
            );
          for (const locator of ['https://lody.ai', `${v.locator}/`, 'legacy-account-id'])
            expect(yield* open(locator)).toBe('locator-mismatch');
          expect(yield* open('')).toBe('invalid-input');
          expect(reads).toEqual([]);
        })
      )
    ));

  it.each(v.negative.recoveryFiles)('refuses a recovery file with $name', (vector) => {
    expect(() => parseRecoveryFile(bytes(vector.hex))).toThrow();
  });

  it.each(v.negative.ciphertexts)('refuses a ciphertext with $name', (vector) => {
    expect(() =>
      decryptVault(
        bytes(vector.secret),
        vector.vaultId,
        entry(vector.entry),
        vector.purpose as 'file-wrap' | 'prf-wrap'
      )
    ).toThrow(expect.objectContaining({ code: 'authentication' }));
  });

  it.each(v.negative.packages)('refuses a package with $name', (vector) => {
    expect(() =>
      useCanonicalSecret(bytes(vector.hex), (value) =>
        ownRecoveryPackage(value as RecoveryPrivatePackage)
      )
    ).toThrow();
  });

  it.each(v.negative.indexes)('refuses an index with $name', (vector) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const vault = yield* openRecoveryVault({
            ...(yield* populated(entry(vector.entry))),
            recoveryFile: bytes(v.recoveryFile),
            locator: v.locator,
          });
          expect(yield* failureCode(vault.readIndex())).toBe(vector.code);
        })
      )
    )
  );
});

describe('recovery admission during an undelivered epoch', () => {
  it.each([
    'complete',
    'missing',
    'corrupt',
    'intermediate',
    'zero-missing',
    'storage-failure',
    'readback-failure',
    'native-failure',
    'unavailable',
    'checkpoint',
  ] as const)('restores only authenticated committed keys: %s', async (mode) => {
    const { envelopeFixture } = await import('./keys/fixture');
    const { Bytes, makeWorkspaceRecovery } = await import('@lody/e2ee-core');
    const {
      prepareDeviceAdmission,
      prepareLedgerCommand,
      signLedgerRecord,
      verifyLedger,
      hashRecordBytes,
      prepareEpochEnvelope,
      commitEpochKey,
      sealHistoryPacket,
    } = await import('@lody/e2ee-core/protocol');
    const { HpkePrimitiveError } = await import('../src/internal/crypto/hpke');
    const { importRecoveryIdentity } = await import('../src/internal/recovery/identity');
    const { copyEpochKeyBytes, disposeEpochKey } =
      await import('../src/internal/foundation/epoch-key');
    const { encodeCbor } = await import('../src/internal/foundation/cbor');
    const { deriveXWingPublicKey } = await import('../src/internal/crypto/xwing');
    const { prepareLedgerRecord: prepareRecord } = await import('@lody/e2ee-core/protocol');
    const ok = Result.getOrThrow;
    const f = envelopeFixture();
    if (mode === 'checkpoint') {
      const { testDevice, admitDeviceOperation } = await import('./ledger-devices');
      for (let n = 110; f.records().length < 127; n++) {
        const device = testDevice(n);
        f.append(
          admitDeviceOperation(device, {
            genesis: f.context.genesis.toBytes(),
            membershipId: new Uint8Array(16).fill(10),
            kind: 'personal',
          })
        );
        if (f.records().length < 127) f.append([5, device.deviceId.toBytes()]);
      }
    }
    const records: Uint8Array[] = f.records();
    const view = () =>
      ok(
        verifyLedger({
          anchor: f.context.genesis,
          records,
          checkpoint: { head: hashRecordBytes(records.at(-1)!), length: records.length },
        })
      );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const stores = memoryStores();
          const { vault } = yield* createRecoveryVault({ locator: 'recovery-test', ...stores });
          const bundle = yield* generateRecoveryPackage({
            genesis: Buffer.from(f.context.genesis.toBytes()).toString('hex'),
            membershipId: '0a'.repeat(16),
            generation: 0,
            trust: {
              source: 'synthetic',
              genesisRecord: records[0]!,
              head: Buffer.from(view().head.toBytes()).toString('hex'),
              length: view().length,
            },
          });
          const identity = yield* importRecoveryIdentity(bundle);
          const reference = yield* vault.upload(bundle);
          yield* vault.reserve(reference);
          wipeRecoveryPackage(bundle);
          const { command: admit } = yield* prepareDeviceAdmission({
            genesis: f.context.genesis,
            membershipId: ok(Bytes.membershipId(new Uint8Array(16).fill(10))),
            kind: 'recovery',
            signer: identity.ledgerSigner,
          });
          records.push(
            yield* signLedgerRecord(
              ok(prepareLedgerCommand(view(), f.owner.deviceId, admit)),
              f.owner.ledgerSigner
            )
          );
          const envelopes = new Map<number, Uint8Array>();
          const keys = [f.secret, ok(Bytes.epochKey(new Uint8Array(32).fill(0x72)))];
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              keys.forEach(disposeEpochKey);
            })
          );
          envelopes.set(
            0,
            yield* prepareEpochEnvelope({
              context: { ...f.context, recipient: ok(Bytes.deviceId(identity.deviceId)) },
              key: keys[0]!,
              signer: f.owner.ledgerSigner,
              ledger: () => Effect.sync(view),
            })
          );
          if (mode !== 'zero-missing') {
            const op = [
              7,
              1,
              ok(commitEpochKey(f.context.genesis, 1, keys[1]!)).toBytes(),
              ok(
                sealHistoryPacket({
                  genesis: f.context.genesis,
                  epoch: 1,
                  currentKey: keys[1]!,
                  previousKey: keys[0]!,
                })
              ),
            ];
            // Use the ordinary record preparer so the fixture publication is fully verified.
            const body = ok(
              encodeCbor([
                view().head.toBytes(),
                f.owner.deviceId.toBytes(),
                op as import('../src/internal/foundation/cbor').CborValue,
              ])
            );
            records.push(
              yield* signLedgerRecord(ok(prepareRecord(view(), body)), f.owner.ledgerSigner)
            );
            if (mode !== 'missing') {
              const frame = yield* prepareEpochEnvelope({
                context: {
                  ...f.context,
                  epoch: ok(Bytes.epochNumber(1)),
                  recipient: ok(Bytes.deviceId(identity.deviceId)),
                },
                key: keys[1]!,
                signer: f.owner.ledgerSigner,
                ledger: () => Effect.sync(view),
              });
              if (mode === 'corrupt') frame[frame.length - 1] ^= 1;
              envelopes.set(1, frame);
            }
          } else envelopes.clear();
          if (mode === 'intermediate') {
            const next = ok(Bytes.epochKey(new Uint8Array(32).fill(0x73)));
            keys.push(next);
            const body = ok(
              encodeCbor([
                view().head.toBytes(),
                f.owner.deviceId.toBytes(),
                [
                  7,
                  2,
                  ok(commitEpochKey(f.context.genesis, 2, next)).toBytes(),
                  ok(
                    sealHistoryPacket({
                      genesis: f.context.genesis,
                      epoch: 2,
                      currentKey: next,
                      previousKey: keys[1]!,
                    })
                  ),
                ],
              ])
            );
            records.push(
              yield* signLedgerRecord(ok(prepareRecord(view(), body)), f.owner.ledgerSigner)
            );
          }
          if (mode === 'unavailable') envelopes.clear();
          const installed = new Map<number, Uint8Array>();
          const workflow = yield* makeWorkspaceRecovery({
            vault,
            local: stores.local,
            genesis: f.context.genesis,
            membershipId: ok(Bytes.membershipId(new Uint8Array(16).fill(10))),
            personalSigner: f.owner.ledgerSigner,
            ledger: () => Effect.sync(view),
            trust: {
              source: 'synthetic',
              genesisRecord: records[0]!,
              head: Buffer.from(view().head.toBytes()).toString('hex'),
              length: view().length,
            },
            submitOriginal: () => Effect.die('restore cannot use personal submission'),
            fetchCurrentEnvelope: (_recipient, epoch, _identity, credential) =>
              mode === 'native-failure'
                ? Effect.suspend(() => {
                    credential.fill(0);
                    return Effect.fail(new HpkePrimitiveError({ code: 'native-unavailable' }));
                  })
                : Effect.sync(() => {
                    credential.fill(0);
                    const frame = envelopes.get(epoch);
                    return frame ? { sender: f.owner.deviceId, frame } : { pending: true as const };
                  }),
            installed: {
              saveAndReload: (epoch, key) =>
                mode === 'storage-failure'
                  ? Effect.fail(new Error('disk unavailable'))
                  : Effect.sync(() => {
                      installed.set(epoch, copyEpochKeyBytes(key));
                    }),
              read: (epoch) =>
                Effect.sync(() =>
                  ok(
                    Bytes.epochKey(
                      mode === 'readback-failure'
                        ? new Uint8Array(32).fill(99)
                        : installed.get(epoch)!
                    )
                  )
                ),
            },
          });
          const personal = {
            ...f.ed(23).signer,
            encryptionPublicKey: f.ed(23).encryptionPublicKey,
            ledgerSigner: f.ed(23).ledgerSigner,
          };
          const restore = () =>
            workflow.restoreFromRecovery({
              personal,
              submitOriginalAsRecovery: (record, _r, credential) =>
                Effect.sync(() => {
                  credential.fill(0);
                  records.push(record);
                  view();
                  return { outcome: 'Committed' as const, record };
                }),
            });
          const result = yield* Effect.result(restore());
          const admitted = !!deviceByTransportKey(
            view().inspectState(),
            personal.publicKey.toBytes()
          );
          if (['storage-failure', 'readback-failure', 'native-failure'].includes(mode)) {
            expect(Result.isFailure(result)).toBe(true);
            expect(admitted).toBe(false);
            return;
          }
          const restored = ok(result);
          if (mode === 'unavailable' || mode === 'zero-missing') {
            expect(restored.outcome).toBe('Pending');
            expect(admitted).toBe(false);
            if (mode === 'zero-missing') {
              expect(installed.size).toBe(0);
              const beforeAdmission = records.length;
              envelopes.set(
                0,
                yield* prepareEpochEnvelope({
                  context: { ...f.context, recipient: ok(Bytes.deviceId(identity.deviceId)) },
                  key: f.secret,
                  signer: f.owner.ledgerSigner,
                  ledger: () => Effect.sync(view),
                })
              );
              expect(yield* restore()).toMatchObject({
                outcome: 'Committed',
                epoch: 0,
                partialEpochKey: false,
              });
              expect([...installed.keys()]).toEqual([0]);
              expect(records.length).toBe(beforeAdmission + 1);
              yield* restore();
              expect(records.length).toBe(beforeAdmission + 1);
            }
            return;
          }
          const complete = mode === 'complete' || mode === 'checkpoint';
          expect(restored.outcome).toBe('Committed');
          expect(admitted).toBe(true);
          expect(restored.partialEpochKey).toBe(!complete);
          expect(restored.epoch).toBe(complete || mode === 'intermediate' ? 1 : 0);
          expect([...installed.keys()].sort()).toEqual(
            complete || mode === 'intermediate' ? [0, 1] : [0]
          );
          if (mode === 'checkpoint') {
            const { decodeRecord } = yield* Effect.promise(
              () => import('@lody/e2ee-core/protocol')
            );
            const checkpoint = ok(decodeRecord(records[129]!)).body;
            expect(checkpoint.type === 'ordinary' && checkpoint.operation.type).toBe('checkpoint');
            expect(
              checkpoint.type === 'ordinary' &&
                Buffer.from(checkpoint.signer.toBytes()).equals(
                  Buffer.from(identity.ledgerSigner.deviceId)
                )
            ).toBe(true);
            expect(records).toHaveLength(131);
          }
        })
      )
    );
  });

  it('bounds vault reads and diagnostic journal flushes during setup while keeping read-after-write and CAS conflict safety', async () => {
    const { envelopeFixture } = await import('./keys/fixture');
    const { makeWorkspaceRecovery } = await import('../src/internal/recovery/workspace');
    const { Bytes, hashRecordBytes, verifyLedger, prepareEpochEnvelope } =
      await import('@lody/e2ee-core/protocol');
    const { copyEpochKeyBytes } = await import('../src/internal/foundation/epoch-key');
    const ok = Result.getOrThrow;
    const f = envelopeFixture();
    const records: Uint8Array[] = [...f.records()];
    const view = () =>
      ok(
        verifyLedger({
          anchor: f.context.genesis,
          records,
          checkpoint: { head: hashRecordBytes(records.at(-1)!), length: records.length },
        })
      );
    const stores = memoryStores();
    let entryReads = 0;
    let indexReads = 0;
    let journalWrites = 0;
    const baseStore = stores.store;
    const baseLocal = stores.local;
    const countedStore: RecoveryVaultStore = {
      ...baseStore,
      readEntry: (vaultId, entryId) =>
        Effect.suspend(() => {
          entryReads++;
          return baseStore.readEntry(vaultId, entryId);
        }),
      readIndex: (vaultId) =>
        Effect.suspend(() => {
          indexReads++;
          return baseStore.readIndex(vaultId);
        }),
      compareAndSwapIndex: (vaultId, expected, next, refs) =>
        Effect.gen(function* () {
          const current = yield* baseStore.readIndex(vaultId);
          const matches =
            expected === null
              ? current === null
              : current !== null &&
                current.revision === expected.revision &&
                ciphertextDigest(current) === expected.digest;
          if (!matches) return 'Conflict' as const;
          return yield* baseStore.compareAndSwapIndex(vaultId, expected, next, refs);
        }),
    };
    const countedLocal: RecoveryVaultLocalStore = {
      ...baseLocal,
      compareAndSwap: (key, expected, next) =>
        Effect.suspend(() => {
          if (key.includes('/workspace/')) journalWrites++;
          return baseLocal.compareAndSwap(key, expected, next);
        }),
    };
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { vault, recoveryFile } = yield* createRecoveryVault({
            locator: 'synthetic',
            store: countedStore,
            local: countedLocal,
          });
          recoveryFile.fill(0);
          entryReads = 0;
          indexReads = 0;
          journalWrites = 0;
          const installed = new Map<number, Uint8Array>();
          const workflow = yield* makeWorkspaceRecovery({
            vault,
            local: countedLocal,
            genesis: f.context.genesis,
            membershipId: ok(Bytes.membershipId(new Uint8Array(16).fill(10))),
            personalSigner: f.owner.ledgerSigner,
            ledger: () => Effect.sync(view),
            trust: {
              source: 'synthetic',
              genesisRecord: records[0]!,
              head: Buffer.from(view().head.toBytes()).toString('hex'),
              length: view().length,
            },
            submitOriginal: (record) =>
              Effect.sync(() => {
                records.push(record);
                return { outcome: 'Committed' as const, record };
              }),
            fetchCurrentEnvelope: (recipient, epoch, _identity, credential) =>
              Effect.gen(function* () {
                credential.fill(0);
                const frame = yield* prepareEpochEnvelope({
                  context: { ...f.context, epoch: ok(Bytes.epochNumber(epoch)), recipient },
                  key: f.secret,
                  signer: f.owner.ledgerSigner,
                  ledger: () => Effect.sync(view),
                });
                return { sender: f.owner.deviceId, frame };
              }),
            installed: {
              saveAndReload: (epoch, key) =>
                Effect.sync(() => {
                  installed.set(epoch, copyEpochKeyBytes(key));
                }),
              read: (epoch) => Effect.sync(() => ok(Bytes.epochKey(installed.get(epoch)!))),
            },
          });
          const result = yield* workflow.setup();
          expect(result.outcome).toBe('Committed');
          expect(result.status.recoverable).toBe(true);
          expect(entryReads).toBe(1);
          expect(indexReads).toBe(2);
          expect(journalWrites).toBe(5);

          const staleBefore = yield* vault.readIndex();
          const competing = yield* generateRecoveryPackage({
            genesis: Buffer.from(new Uint8Array(32).fill(0x22)).toString('hex'),
            membershipId: '22'.repeat(16),
            generation: 0,
            trust: {
              source: 'synthetic',
              genesisRecord: records[0]!,
              head: Buffer.from(view().head.toBytes()).toString('hex'),
              length: view().length,
            },
          });
          const competingRef = yield* vault.upload(competing);
          wipeRecoveryPackage(competing);
          expect((yield* vault.reserve(competingRef)).outcome).toBe('Committed');

          const nextPkg = yield* generateRecoveryPackage({
            genesis: Buffer.from(new Uint8Array(32).fill(0x33)).toString('hex'),
            membershipId: '33'.repeat(16),
            generation: 0,
            trust: {
              source: 'synthetic',
              genesisRecord: records[0]!,
              head: Buffer.from(view().head.toBytes()).toString('hex'),
              length: view().length,
            },
          });
          const nextRef = yield* vault.upload(nextPkg);
          wipeRecoveryPackage(nextPkg);
          const conflict = yield* vault.reserve(nextRef, staleBefore);
          expect(conflict.outcome).toBe('Conflict');
        })
      )
    );
  });

  it('disposes and wipes imported X-Wing recovery handles when cancelled during importRecoveryIdentity', async () => {
    const { envelopeFixture } = await import('./keys/fixture');
    const { Bytes, makeWorkspaceRecovery } = await import('@lody/e2ee-core');
    const { hashRecordBytes, verifyLedger } = await import('@lody/e2ee-core/protocol');
    const { validateRecoveryPackage } = await import('../src/internal/recovery/identity');
    const { openEncryptionHandleCountForTests } =
      await import('../src/internal/foundation/encryption-handle');
    const ok = Result.getOrThrow;
    const f = envelopeFixture();
    const records = f.records();
    const view = () =>
      ok(
        verifyLedger({
          anchor: f.context.genesis,
          records,
          checkpoint: { head: hashRecordBytes(records.at(-1)!), length: records.length },
        })
      );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const stores = memoryStores();
          const { vault } = yield* createRecoveryVault({ locator: 'cancel-test', ...stores });
          const bundle = yield* generateRecoveryPackage({
            genesis: Buffer.from(f.context.genesis.toBytes()).toString('hex'),
            membershipId: '0a'.repeat(16),
            generation: 0,
            trust: {
              source: 'synthetic',
              genesisRecord: records[0]!,
              head: Buffer.from(view().head.toBytes()).toString('hex'),
              length: view().length,
            },
          });
          const reference = yield* vault.upload(bundle);
          yield* vault.reserve(reference);

          const interceptSecondImport = () => {
            const subtle = globalThis.crypto.subtle;
            const original = subtle.importKey.bind(subtle);
            let entered!: () => void;
            let release!: () => void;
            const paused = new Promise<void>((resolve) => {
              entered = resolve;
            });
            const gate = new Promise<void>((resolve) => {
              release = resolve;
            });
            let blocked = false;
            subtle.importKey = (async (...args: Parameters<SubtleCrypto['importKey']>) => {
              if (!blocked && args[0] === 'pkcs8' && args[3] === false) {
                blocked = true;
                entered();
                await gate;
              }
              return await original(...args);
            }) as SubtleCrypto['importKey'];
            return {
              paused,
              release,
              restore: () => {
                subtle.importKey = original;
                release();
              },
            };
          };

          const beforeValidate = openEncryptionHandleCountForTests();
          const hook1 = interceptSecondImport();
          try {
            const fiber = yield* Effect.forkChild(validateRecoveryPackage(bundle));
            yield* Effect.promise(() => hook1.paused);
            expect(openEncryptionHandleCountForTests()).toBe(beforeValidate + 1);
            const interrupting = yield* Effect.forkChild(Fiber.interrupt(fiber));
            yield* Effect.yieldNow;
            hook1.release();
            yield* Fiber.await(interrupting);
            const exit = yield* Fiber.await(fiber);
            expect(Exit.hasInterrupts(exit)).toBe(true);
            expect(openEncryptionHandleCountForTests()).toBe(beforeValidate);
          } finally {
            hook1.restore();
          }

          const workflow = yield* makeWorkspaceRecovery({
            vault,
            local: stores.local,
            genesis: f.context.genesis,
            membershipId: ok(Bytes.membershipId(new Uint8Array(16).fill(10))),
            personalSigner: f.owner.ledgerSigner,
            ledger: () => Effect.sync(view),
            trust: {
              source: 'synthetic',
              genesisRecord: records[0]!,
              head: Buffer.from(view().head.toBytes()).toString('hex'),
              length: view().length,
            },
            submitOriginal: () => Effect.die('unexpected submit'),
            fetchCurrentEnvelope: () => Effect.die('unexpected fetch'),
            installed: {
              saveAndReload: () => Effect.void,
              read: () => Effect.die('unexpected read'),
            },
          });
          const beforeUseIdentity = openEncryptionHandleCountForTests();
          const hook2 = interceptSecondImport();
          try {
            const fiber = yield* Effect.forkChild(
              workflow.restoreFromRecovery({
                personal: {
                  ...f.owner.signer,
                  encryptionPublicKey: ok(Bytes.encryptionPublicKey(bundle.encryptionPublic)),
                  ledgerSigner: f.owner.ledgerSigner,
                },
                submitOriginalAsRecovery: () => Effect.die('unexpected submit'),
              })
            );
            const reached = yield* Effect.race(
              Effect.promise(() => hook2.paused).pipe(Effect.as('paused' as const)),
              Fiber.await(fiber).pipe(Effect.map((early) => ({ early })))
            );
            expect(reached).toBe('paused');
            expect(openEncryptionHandleCountForTests()).toBe(beforeUseIdentity + 1);
            const interrupting = yield* Effect.forkChild(Fiber.interrupt(fiber));
            yield* Effect.yieldNow;
            hook2.release();
            yield* Fiber.await(interrupting);
            const exit = yield* Fiber.await(fiber);
            expect(Exit.hasInterrupts(exit)).toBe(true);
            expect(openEncryptionHandleCountForTests()).toBe(beforeUseIdentity);
          } finally {
            hook2.restore();
            wipeRecoveryPackage(bundle);
          }
        })
      )
    );
  });

  it('generates and imports a recovery package without WebCrypto Ed25519 support', async () => {
    const originalGenerateKey = crypto.subtle.generateKey.bind(crypto.subtle);
    crypto.subtle.generateKey = ((algorithm: unknown, ...rest: unknown[]) => {
      const name =
        typeof algorithm === 'string'
          ? algorithm
          : typeof algorithm === 'object' && algorithm && 'name' in algorithm
            ? String((algorithm as { name?: unknown }).name)
            : '';
      if (name === 'Ed25519') {
        return Promise.reject(new DOMException('Ed25519 unsupported', 'NotSupportedError'));
      }
      return (originalGenerateKey as (...args: unknown[]) => Promise<unknown>)(algorithm, ...rest);
    }) as typeof crypto.subtle.generateKey;
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const pkg = yield* generateRecoveryPackage({
            genesis: '11'.repeat(32),
            membershipId: '22'.repeat(16),
            generation: 1,
            trust: {
              source: 'synthetic',
              genesisRecord: new Uint8Array([1, 2, 3]),
              head: '33'.repeat(32),
              length: 1,
            },
          });
          try {
            expect(pkg.formatVersion).toBe(2);
            expect(pkg.transportPrivate.length).toBe(48);
            expect(pkg.transportPublic.length).toBe(32);
            const identity = yield* importRecoveryIdentity(pkg);
            try {
              expect(identity.publicKey.toBytes()).toEqual(pkg.transportPublic);
            } finally {
              yield* disposeRecoveryIdentity(identity);
            }
          } finally {
            wipeRecoveryPackage(pkg);
          }
        })
      );
    } finally {
      crypto.subtle.generateKey = originalGenerateKey;
    }
  });
});
