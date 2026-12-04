import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Effect, Result } from 'effect';
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import * as Protocol from '@lody/e2ee-core/protocol';
import { makeNodeE2eeCustody } from '@lody/e2ee-core/adapters/node-custody';
import {
  XWING_HPKE_WASM_BASE64,
  XWING_HPKE_WASM_SHA256,
} from '../src/internal/crypto/xwing-hpke-wasm.generated';
import {
  provideXWingHpkeWasmModule,
  resetXWingHpkeWasmForTests,
  setXWingHpkeWasmEnabled,
  wasmXWingDerivePublicKey,
  wasmXWingOpen,
  wasmXWingPublicKeyValid,
  wasmXWingSeal,
  xwingHpkeWasmActive,
} from '../src/internal/crypto/xwing-hpke-wasm';
import { encryptionPublicKey } from '../src/internal/foundation/bytes';
import {
  deriveXWingPublicKey,
  openXWingHpkeBase,
  sealXWingHpkeBase,
} from '../src/internal/crypto/xwing';
import vector from './hpke-vector.json';

const fromHex = (value: string) => new Uint8Array(Buffer.from(value, 'hex'));
const packagedWasm = new URL('../wasm/xwing-hpke/xwing_hpke.wasm', import.meta.url);

afterEach(() => {
  setXWingHpkeWasmEnabled(true);
  resetXWingHpkeWasmForTests();
});

describe('WebAssembly X-Wing HPKE', () => {
  it('reports through the protocol entry whether X-Wing WebAssembly is active', () => {
    expect(Protocol.xwingHpkeWasmActive()).toBe(true);
    expect(Protocol.isWebAssemblyCryptoAvailable()).toBe(true);
    resetXWingHpkeWasmForTests();
    setXWingHpkeWasmEnabled(false);
    expect(Protocol.xwingHpkeWasmActive()).toBe(false);
    expect(Protocol.isWebAssemblyCryptoAvailable()).toBe(false);
    setXWingHpkeWasmEnabled(true);
    resetXWingHpkeWasmForTests();
    expect(Protocol.xwingHpkeWasmActive()).toBe(true);
    expect(Protocol.isWebAssemblyCryptoAvailable()).toBe(true);
  });

  it('embeds and packages the exact module recorded by its build', () => {
    const bytes = Buffer.from(XWING_HPKE_WASM_BASE64, 'base64');
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(XWING_HPKE_WASM_SHA256);
    expect(readFileSync(packagedWasm)).toEqual(bytes);
    expect(wasmXWingPublicKeyValid(new Uint8Array(1216))).toBe(false);
  });

  it('matches independent KAT vectors on key derivation, validation, sealing, opening, and rejections', () => {
    const k = vector.xwing;
    const info = fromHex(k.info);
    const aad = fromHex(k.aad);
    const pt = fromHex(k.pt);
    const sk = fromHex(k.skR);
    const ekm = fromHex(k.ikmE);

    const pkWasm = wasmXWingDerivePublicKey(sk)!;
    expect(Buffer.from(pkWasm).toString('hex')).toBe(k.pkR);
    expect(wasmXWingPublicKeyValid(pkWasm)).toBe(true);
    expect(Result.isSuccess(encryptionPublicKey(pkWasm))).toBe(true);

    const sealedWasm = wasmXWingSeal(pkWasm, ekm, info, aad, pt)!;
    expect(Buffer.from(sealedWasm.enc).toString('hex')).toBe(k.enc);
    expect(Buffer.from(sealedWasm.ct).toString('hex')).toBe(k.ct);
    expect(wasmXWingOpen(sk, sealedWasm.enc, info, aad, sealedWasm.ct)).toEqual(pt);

    for (let i = 0; i < 4; i++) {
      const seed = new Uint8Array(randomBytes(32));
      const randEkm = new Uint8Array(randomBytes(64));
      const randPt = new Uint8Array(randomBytes(32));
      const wPk = wasmXWingDerivePublicKey(seed)!;
      const wSeal = wasmXWingSeal(wPk, randEkm, info, aad, randPt)!;
      expect(wasmXWingOpen(seed, wSeal.enc, info, aad, wSeal.ct)).toEqual(randPt);
    }

    const badMod = pkWasm.slice();
    badMod[0] = 0x01;
    badMod[1] = 0x0d;
    expect(wasmXWingPublicKeyValid(badMod)).toBe(false);
    expect(Result.isSuccess(encryptionPublicKey(badMod))).toBe(false);
    expect(wasmXWingSeal(badMod, ekm, info, aad, pt)).toBeNull();

    const lowPk = pkWasm.slice();
    lowPk.fill(0, 1184, 1216);
    expect(wasmXWingPublicKeyValid(lowPk)).toBe(false);
    expect(Result.isSuccess(encryptionPublicKey(lowPk))).toBe(false);
    const lowEnc = sealedWasm.enc.slice();
    lowEnc.fill(0, 1088, 1120);
    expect(wasmXWingOpen(sk, lowEnc, info, aad, sealedWasm.ct)).toBeNull();
  });

  it('fails closed when compiling WASM from bytes is forbidden, and accepts an injected module', () => {
    const compiled = new WebAssembly.Module(readFileSync(packagedWasm));
    const Original = WebAssembly.Module;
    const k = vector.xwing;
    resetXWingHpkeWasmForTests();
    (WebAssembly as { Module: unknown }).Module = function () {
      throw new WebAssembly.CompileError('Wasm code generation disallowed by embedder');
    };
    try {
      expect(xwingHpkeWasmActive()).toBe(false);
      expect(Protocol.isWebAssemblyCryptoAvailable()).toBe(false);
      expect(deriveXWingPublicKey(fromHex(k.skR))).toBeUndefined();
      expect(
        sealXWingHpkeBase(
          fromHex(k.pkR),
          fromHex(k.ikmE),
          fromHex(k.info),
          fromHex(k.aad),
          fromHex(k.pt)
        )
      ).toBeUndefined();
      expect(
        openXWingHpkeBase(
          fromHex(k.skR),
          fromHex(k.enc),
          fromHex(k.info),
          fromHex(k.aad),
          fromHex(k.ct)
        )
      ).toBeUndefined();

      provideXWingHpkeWasmModule(compiled);
      expect(xwingHpkeWasmActive()).toBe(true);
      expect(Protocol.isWebAssemblyCryptoAvailable()).toBe(true);
      const sealed = sealXWingHpkeBase(
        fromHex(k.pkR),
        fromHex(k.ikmE),
        fromHex(k.info),
        fromHex(k.aad),
        fromHex(k.pt)
      )!;
      expect(Buffer.from(sealed.ct).toString('hex')).toBe(k.ct);
      const opened = openXWingHpkeBase(
        fromHex(k.skR),
        sealed.enc,
        fromHex(k.info),
        fromHex(k.aad),
        sealed.ct
      )!;
      expect(Buffer.from(opened).toString('hex')).toBe(k.pt);
    } finally {
      (WebAssembly as { Module: unknown }).Module = Original;
      resetXWingHpkeWasmForTests();
    }
  });

  it('distinguishes wasm-unavailable from invalid input in recovery identity and node custody', async () => {
    const binding = {
      genesis: '01'.repeat(32),
      membershipId: '02'.repeat(16),
      generation: 1,
      trust: {
        source: 'test',
        genesisRecord: new Uint8Array([1, 2, 3]),
        head: '03'.repeat(32),
        length: 1,
      },
    };
    const pkg = await Effect.runPromise(Protocol.generateRecoveryPackage(binding));
    setXWingHpkeWasmEnabled(false);
    try {
      const genErr = await Effect.runPromise(
        Effect.flip(Protocol.generateRecoveryPackage(binding))
      );
      expect(genErr).toMatchObject({ _tag: 'RecoveryVaultError', code: 'wasm-unavailable' });

      const importErr = await Effect.runPromise(Effect.flip(Protocol.importRecoveryIdentity(pkg)));
      expect(importErr).toMatchObject({ _tag: 'RecoveryVaultError', code: 'wasm-unavailable' });

      const dir = mkdtempSync(join(tmpdir(), 'lody-wasm-custody-'));
      try {
        const custodyErr = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const custody = yield* makeNodeE2eeCustody({
                directory: dir,
                wrapper: {
                  protection: 'os-keystore',
                  wrap: async (value) => new TextEncoder().encode(value),
                  unwrap: async (value) => ({
                    result: new TextDecoder().decode(value),
                    shouldReEncrypt: false,
                  }),
                },
              });
              return yield* Effect.flip(custody.prepareDevice('personal'));
            })
          )
        );
        expect(custodyErr).toMatchObject({
          _tag: 'NodeE2eeCustodyError',
          code: 'wasm-unavailable',
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      Protocol.wipeRecoveryPackage(pkg);
    }
  });
});

describe('X-Wing sealed box (rpc-secret v2 and share delivery v2)', () => {
  const info = new TextEncoder().encode('lody-test-box/v1\0');
  const aad = new TextEncoder().encode('bound context');
  const ok = <A>(result: Result.Result<A, Protocol.XWingSealedBoxError>): A => {
    if (Result.isFailure(result)) throw result.failure;
    return result.success;
  };
  const code = (result: Result.Result<unknown, Protocol.XWingSealedBoxError>) =>
    Result.isFailure(result) ? result.failure.code : 'ok';

  it('opens with the seed and the exact info and aad, and follows the documented layout', () => {
    const key = ok(Protocol.generateXWingSealedBoxKey());
    expect(key.publicKey.byteLength).toBe(Protocol.XWING_SEALED_BOX_PUBLIC_KEY_BYTES);
    expect(Buffer.from(key.publicKey)).toEqual(Buffer.from(wasmXWingDerivePublicKey(key.seed)!));
    const plaintext = new TextEncoder().encode('https://viewer.example/secret#'.repeat(300));
    const sealed = ok(Protocol.sealXWingSealedBox(key.publicKey, info, aad, plaintext));
    expect(sealed.byteLength).toBe(plaintext.byteLength + Protocol.XWING_SEALED_BOX_OVERHEAD_BYTES);
    expect(Buffer.from(ok(Protocol.openXWingSealedBox(key.seed, info, aad, sealed)))).toEqual(
      Buffer.from(plaintext)
    );

    const cek = wasmXWingOpen(
      key.seed,
      sealed.subarray(0, 1120),
      info,
      aad,
      sealed.subarray(1120, 1168)
    )!;
    expect(cek.byteLength).toBe(32);
    expect(
      Buffer.from(chacha20poly1305(cek, new Uint8Array(12), aad).decrypt(sealed.subarray(1168)))
    ).toEqual(Buffer.from(plaintext));

    const other = ok(Protocol.generateXWingSealedBoxKey());
    expect(code(Protocol.openXWingSealedBox(other.seed, info, aad, sealed))).toBe('open-failed');
    expect(code(Protocol.openXWingSealedBox(key.seed, aad, aad, sealed))).toBe('open-failed');
    expect(code(Protocol.openXWingSealedBox(key.seed, info, info, sealed))).toBe('open-failed');
    const tampered = new Uint8Array(sealed);
    tampered[tampered.length - 1] ^= 1;
    expect(code(Protocol.openXWingSealedBox(key.seed, info, aad, tampered))).toBe('open-failed');
    expect(code(Protocol.sealXWingSealedBox(new Uint8Array(1216), info, aad, plaintext))).toBe(
      'invalid-input'
    );
  });

  it('has no JavaScript fallback: without WebAssembly every operation is unavailable', () => {
    const key = ok(Protocol.generateXWingSealedBoxKey());
    const sealed = ok(Protocol.sealXWingSealedBox(key.publicKey, info, aad, new Uint8Array(3)));
    setXWingHpkeWasmEnabled(false);
    resetXWingHpkeWasmForTests();
    expect(Protocol.xwingSealedBoxAvailable()).toBe(false);
    expect(code(Protocol.generateXWingSealedBoxKey())).toBe('unavailable');
    expect(code(Protocol.sealXWingSealedBox(key.publicKey, info, aad, new Uint8Array(3)))).toBe(
      'unavailable'
    );
    expect(code(Protocol.openXWingSealedBox(key.seed, info, aad, sealed))).toBe('unavailable');
  });
});
