import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shake256 } from '@noble/hashes/sha3.js';
import { afterEach, describe, expect, it } from 'vitest';
import { Effect, Result } from 'effect';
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

  it('leaves no seed, expanded key, ekm, or plaintext in module memory after xwing_wipe', () => {
    const ex = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(packagedWasm)))
      .exports as Record<string, Function> & { memory: WebAssembly.Memory };
    const run = (parts: Uint8Array[], op: () => number) => {
      const total = parts.reduce((sum, part) => sum + part.length, 0);
      const at = ex.xwing_input!(total) as number;
      let offset = at;
      for (const part of parts) {
        new Uint8Array(ex.memory.buffer).set(part, offset);
        offset += part.length;
      }
      expect(op()).toBe(1);
    };
    const readOut = (len: number) => {
      const ptr = ex.xwing_output_ptr!() as number;
      return new Uint8Array(ex.memory.buffer, ptr, len).slice();
    };
    const seed = new Uint8Array(createHash('sha256').update('lody-xwing-mem-seed').digest());
    const ekm = new Uint8Array(
      Buffer.concat([
        createHash('sha256').update('lody-xwing-mem-ekm-0').digest(),
        createHash('sha256').update('lody-xwing-mem-ekm-1').digest(),
      ])
    );
    const pt = new Uint8Array(createHash('sha256').update('lody-xwing-mem-pt').digest());
    const info = new TextEncoder().encode('lody-e2ee/hpke-epoch/v2\0');
    const aad = new TextEncoder().encode('lody-xwing-mem-aad');
    const expanded = shake256(seed, { dkLen: 96 });
    const secrets: Record<string, Uint8Array> = {
      seed,
      mlkemD: expanded.slice(0, 32),
      mlkemZ: expanded.slice(32, 64),
      x25519Sk: expanded.slice(64, 96),
      ekmMlkem: ekm.slice(0, 32),
      ekmX25519: ekm.slice(32, 64),
      pt,
    };
    const present = () => {
      const memory = Buffer.from(ex.memory.buffer);
      return Object.keys(secrets).filter((name) => memory.includes(Buffer.from(secrets[name]!)));
    };

    run([seed], () => ex.xwing_derive_pk!() as number);
    const pk = readOut(1216);
    run([pk, ekm, pt, info, aad], () => ex.xwing_seal!(info.length, aad.length) as number);
    const sealed = readOut(1120 + 48);
    const enc = sealed.subarray(0, 1120);
    const ct = sealed.subarray(1120);
    run([seed, enc, ct, info, aad], () => ex.xwing_open!(info.length, aad.length) as number);
    expect(readOut(32)).toEqual(pt);

    // Before wipe, secrets remain in dead stack frames / output buffer.
    expect(present().length).toBeGreaterThan(0);
    ex.xwing_wipe!();
    expect(present()).toEqual([]);
  });
});
