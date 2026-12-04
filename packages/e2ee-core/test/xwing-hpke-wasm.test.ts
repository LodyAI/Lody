import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import * as Protocol from '@lody/e2ee-core/protocol';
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
import { Result } from 'effect';
import {
  jsXWingDerivePublicKey,
  jsXWingOpen,
  jsXWingSeal,
} from '../src/internal/crypto/xwing-hpke-js';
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
    resetXWingHpkeWasmForTests();
    setXWingHpkeWasmEnabled(false);
    expect(Protocol.xwingHpkeWasmActive()).toBe(false);
    setXWingHpkeWasmEnabled(true);
    resetXWingHpkeWasmForTests();
    expect(Protocol.xwingHpkeWasmActive()).toBe(true);
  });

  it('embeds and packages the exact module recorded by its build', () => {
    const bytes = Buffer.from(XWING_HPKE_WASM_BASE64, 'base64');
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(XWING_HPKE_WASM_SHA256);
    expect(readFileSync(packagedWasm)).toEqual(bytes);
    expect(wasmXWingPublicKeyValid(new Uint8Array(1216))).toBe(false);
  });

  it('matches pure JS bit-for-bit on key derivation, validation, sealing, opening, and rejections', () => {
    const k = vector.xwing;
    const info = fromHex(k.info);
    const aad = fromHex(k.aad);
    const pt = fromHex(k.pt);
    const sk = fromHex(k.skR);
    const ekm = fromHex(k.ikmE);

    const pkWasm = wasmXWingDerivePublicKey(sk)!;
    const pkJs = jsXWingDerivePublicKey(sk)!;
    expect(pkWasm).toEqual(pkJs);
    expect(Buffer.from(pkWasm).toString('hex')).toBe(k.pkR);
    expect(wasmXWingPublicKeyValid(pkWasm)).toBe(true);
    expect(Result.isSuccess(encryptionPublicKey(pkWasm))).toBe(true);

    const sealedWasm = wasmXWingSeal(pkWasm, ekm, info, aad, pt)!;
    const sealedJs = jsXWingSeal(pkJs, ekm, info, aad, pt)!;
    expect(sealedWasm).toEqual(sealedJs);
    expect(Buffer.from(sealedWasm.enc).toString('hex')).toBe(k.enc);
    expect(Buffer.from(sealedWasm.ct).toString('hex')).toBe(k.ct);

    expect(wasmXWingOpen(sk, sealedJs.enc, info, aad, sealedJs.ct)).toEqual(pt);
    expect(jsXWingOpen(sk, sealedWasm.enc, info, aad, sealedWasm.ct)).toEqual(pt);

    for (let i = 0; i < 4; i++) {
      const seed = new Uint8Array(randomBytes(32));
      const randEkm = new Uint8Array(randomBytes(64));
      const randPt = new Uint8Array(randomBytes(32));
      const wPk = wasmXWingDerivePublicKey(seed)!;
      const jPk = jsXWingDerivePublicKey(seed)!;
      expect(wPk).toEqual(jPk);
      const wSeal = wasmXWingSeal(wPk, randEkm, info, aad, randPt)!;
      const jSeal = jsXWingSeal(jPk, randEkm, info, aad, randPt)!;
      expect(wSeal).toEqual(jSeal);
      expect(wasmXWingOpen(seed, jSeal.enc, info, aad, jSeal.ct)).toEqual(randPt);
      expect(jsXWingOpen(seed, wSeal.enc, info, aad, wSeal.ct)).toEqual(randPt);
    }

    const badMod = pkWasm.slice();
    badMod[0] = 0x01;
    badMod[1] = 0x0d;
    expect(wasmXWingPublicKeyValid(badMod)).toBe(false);
    expect(Result.isSuccess(encryptionPublicKey(badMod))).toBe(false);
    expect(wasmXWingSeal(badMod, ekm, info, aad, pt)).toBeNull();
    expect(jsXWingSeal(badMod, ekm, info, aad, pt)).toBeNull();

    const lowPk = pkWasm.slice();
    lowPk.fill(0, 1184, 1216);
    expect(wasmXWingPublicKeyValid(lowPk)).toBe(false);
    expect(Result.isSuccess(encryptionPublicKey(lowPk))).toBe(false);
    const lowEnc = sealedWasm.enc.slice();
    lowEnc.fill(0, 1088, 1120);
    expect(wasmXWingOpen(sk, lowEnc, info, aad, sealedWasm.ct)).toBeNull();
    expect(jsXWingOpen(sk, lowEnc, info, aad, sealedWasm.ct)).toBeNull();
  });

  it('falls back to pure JS when compiling WASM from bytes is forbidden, and accepts an injected module', () => {
    const compiled = new WebAssembly.Module(readFileSync(packagedWasm));
    const Original = WebAssembly.Module;
    const k = vector.xwing;
    resetXWingHpkeWasmForTests();
    (WebAssembly as { Module: unknown }).Module = function () {
      throw new WebAssembly.CompileError('Wasm code generation disallowed by embedder');
    };
    try {
      expect(xwingHpkeWasmActive()).toBe(false);
      expect(Buffer.from(deriveXWingPublicKey(fromHex(k.skR))!).toString('hex')).toBe(k.pkR);
      const sealed = sealXWingHpkeBase(
        fromHex(k.pkR),
        fromHex(k.ikmE),
        fromHex(k.info),
        fromHex(k.aad),
        fromHex(k.pt)
      )!;
      expect(Buffer.from(sealed.ct).toString('hex')).toBe(k.ct);
      provideXWingHpkeWasmModule(compiled);
      expect(xwingHpkeWasmActive()).toBe(true);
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

  it('opens with the seed and the exact info and aad, and with an independent HPKE implementation', () => {
    const key = ok(Protocol.generateXWingSealedBoxKey());
    expect(key.publicKey.byteLength).toBe(Protocol.XWING_SEALED_BOX_PUBLIC_KEY_BYTES);
    expect(Buffer.from(key.publicKey)).toEqual(Buffer.from(jsXWingDerivePublicKey(key.seed)!));
    const plaintext = new TextEncoder().encode('https://viewer.example/secret#'.repeat(300));
    const sealed = ok(Protocol.sealXWingSealedBox(key.publicKey, info, aad, plaintext));
    expect(sealed.byteLength).toBe(plaintext.byteLength + Protocol.XWING_SEALED_BOX_OVERHEAD_BYTES);
    expect(Buffer.from(ok(Protocol.openXWingSealedBox(key.seed, info, aad, sealed)))).toEqual(
      Buffer.from(plaintext)
    );

    // The layout is HPKE(enc || wrapped CEK) followed by ChaCha20-Poly1305 under a zero nonce.
    const cek = jsXWingOpen(
      key.seed,
      sealed.subarray(0, 1120),
      info,
      aad,
      sealed.subarray(1120, 1168)
    )!;
    expect(cek.byteLength).toBe(32);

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
