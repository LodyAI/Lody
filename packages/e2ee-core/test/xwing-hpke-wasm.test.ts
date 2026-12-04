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
      expect(deriveXWingPublicKey(fromHex(k.skR))).toBeNull();
      expect(
        sealXWingHpkeBase(
          fromHex(k.pkR),
          fromHex(k.ikmE),
          fromHex(k.info),
          fromHex(k.aad),
          fromHex(k.pt)
        )
      ).toBeNull();
      expect(
        openXWingHpkeBase(
          fromHex(k.skR),
          fromHex(k.enc),
          fromHex(k.info),
          fromHex(k.aad),
          fromHex(k.ct)
        )
      ).toBeNull();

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
});
