import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  randomBytes,
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha3_256, shake256 } from '@noble/hashes/sha3.js';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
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
  inspectXWingHpkeWasmForTests,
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
import boundary from './pq-boundary-vector.json';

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

  it.each(boundary.mlkem768PublicKeys)(
    'checks the ML-KEM-768 half of a public key, $name: valid = $valid',
    (v) => {
      const x25519BasePoint = new Uint8Array(32);
      x25519BasePoint[0] = 9;
      const key = new Uint8Array([...fromHex(v.ek), ...x25519BasePoint]);
      expect(wasmXWingPublicKeyValid(key)).toBe(v.valid);
      expect(Result.isSuccess(encryptionPublicKey(key))).toBe(v.valid);
    }
  );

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

  it('leaves no seed, expanded key, ekm, shared secret, HPKE key-schedule value, or plaintext in module memory after xwing_wipe', () => {
    const XWING_LABEL = Buffer.from('\\.//^\\');
    const SUITE_ID = Buffer.from([0x48, 0x50, 0x4b, 0x45, 0x64, 0x7a, 0x00, 0x01, 0x00, 0x03]);
    const HPKE_V1 = Buffer.from('HPKE-v1');
    const STACK_LIMIT = 1024 * 1024;

    const hmacSha256 = (key: Buffer, data: Buffer) =>
      createHmac('sha256', key).update(data).digest();
    const hkdfExtract = (salt: Buffer, ikm: Buffer) =>
      hmacSha256(salt.length ? salt : Buffer.alloc(32), ikm);
    const hkdfExpand = (prk: Buffer, infoBytes: Buffer, size: number) => {
      let block: Buffer = Buffer.alloc(0);
      const chunks: Buffer[] = [];
      for (let counter = 1; counter <= Math.ceil(size / 32); counter++) {
        block = hmacSha256(prk, Buffer.concat([block, infoBytes, Buffer.from([counter])]));
        chunks.push(block);
      }
      return Buffer.concat(chunks).subarray(0, size);
    };
    const labeledExtract = (salt: Buffer, label: string, ikm: Buffer) =>
      hkdfExtract(salt, Buffer.concat([HPKE_V1, SUITE_ID, Buffer.from(label), ikm]));
    const labeledExpand = (prk: Buffer, label: string, infoBytes: Buffer, size: number) => {
      const lengthPrefix = Buffer.alloc(2);
      lengthPrefix.writeUInt16BE(size, 0);
      return hkdfExpand(
        prk,
        Buffer.concat([lengthPrefix, HPKE_V1, SUITE_ID, Buffer.from(label), infoBytes]),
        size
      );
    };
    const x25519Dh = (skRaw: Uint8Array, pkRaw: Uint8Array) =>
      diffieHellman({
        privateKey: createPrivateKey({
          key: Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), skRaw]),
          format: 'der',
          type: 'pkcs8',
        }),
        publicKey: createPublicKey({
          key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), pkRaw]),
          format: 'der',
          type: 'spki',
        }),
      });

    const wasmModule = new WebAssembly.Module(readFileSync(packagedWasm));
    const instantiate = () =>
      new WebAssembly.Instance(wasmModule).exports as Record<string, Function> & {
        memory: WebAssembly.Memory;
      };
    const run = (
      ex: Record<string, Function> & { memory: WebAssembly.Memory },
      parts: Uint8Array[],
      op: () => number
    ) => {
      const total = parts.reduce((sum, part) => sum + part.length, 0);
      const at = ex.xwing_input!(total) as number;
      let offset = at;
      for (const part of parts) {
        new Uint8Array(ex.memory.buffer).set(part, offset);
        offset += part.length;
      }
      expect(op()).toBe(1);
    };
    const readOut = (
      ex: Record<string, Function> & { memory: WebAssembly.Memory },
      len: number
    ) => {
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
    const info = Buffer.from('lody-e2ee/hpke-epoch/v2\0');
    const aad = Buffer.from('lody-xwing-mem-aad');

    const setupEx = instantiate();
    run(setupEx, [seed], () => setupEx.xwing_derive_pk!() as number);
    const pk = readOut(setupEx, 1216);
    run(
      setupEx,
      [pk, ekm, pt, info, aad],
      () => setupEx.xwing_seal!(info.length, aad.length) as number
    );
    const sealed = readOut(setupEx, 1120 + 48);
    const enc = sealed.subarray(0, 1120);
    const ct = sealed.subarray(1120);

    const expanded = shake256(seed, { dkLen: 96 });
    const mlkemD = expanded.slice(0, 32);
    const mlkemZ = expanded.slice(32, 64);
    const x25519Sk = expanded.slice(64, 96);
    const { publicKey: pkM } = ml_kem768.keygen(expanded.slice(0, 64));
    expect(Buffer.from(pkM)).toEqual(Buffer.from(pk.subarray(0, 1184)));
    const { sharedSecret: mlkemSs } = ml_kem768.encapsulate(pkM, ekm.slice(0, 32));
    const pkX = pk.subarray(1184, 1216);
    const ctX = enc.subarray(1088, 1120);
    const x25519Ss = x25519Dh(x25519Sk, ctX);
    const xwingSs = Buffer.from(
      sha3_256(Buffer.concat([mlkemSs, x25519Ss, ctX, pkX, XWING_LABEL]))
    );
    const keyScheduleContext = Buffer.concat([
      Buffer.from([0x00]),
      labeledExtract(Buffer.alloc(0), 'psk_id_hash', Buffer.alloc(0)),
      labeledExtract(Buffer.alloc(0), 'info_hash', info),
    ]);
    const hpkeSecret = labeledExtract(xwingSs, 'secret', Buffer.alloc(0));
    const hpkeKey = labeledExpand(hpkeSecret, 'key', keyScheduleContext, 32);
    const hpkeBaseNonce = labeledExpand(hpkeSecret, 'base_nonce', keyScheduleContext, 12);
    const hpkeExporter = labeledExpand(hpkeSecret, 'exp', keyScheduleContext, 32);

    const secrets: Record<string, Uint8Array> = {
      seed,
      mlkemD,
      mlkemZ,
      x25519Sk,
      ekmMlkem: ekm.slice(0, 32),
      ekmX25519: ekm.slice(32, 64),
      mlkemSs,
      x25519Ss,
      xwingSs,
      hpkeSecret,
      hpkeKey,
      hpkeBaseNonce,
      hpkeExporter,
      pt,
    };

    const presentIn = (slice: Buffer) =>
      Object.keys(secrets).filter((name) => slice.includes(Buffer.from(secrets[name]!)));

    const verifyOp = (
      expectedInStackBeforeWipe: readonly string[],
      exec: (ex: Record<string, Function> & { memory: WebAssembly.Memory }) => void
    ) => {
      const ex = instantiate();
      exec(ex);
      const outPtr = ex.xwing_output_ptr!() as number;
      expect(outPtr).toBeGreaterThanOrEqual(STACK_LIMIT);
      const stackBefore = Buffer.from(ex.memory.buffer).subarray(0, STACK_LIMIT);
      const foundInStack = presentIn(stackBefore);
      for (const name of expectedInStackBeforeWipe) {
        expect(foundInStack).toContain(name);
      }
      ex.xwing_wipe!();
      expect(presentIn(Buffer.from(ex.memory.buffer))).toEqual([]);
    };

    verifyOp(['seed', 'mlkemD', 'mlkemZ'], (ex) => {
      run(ex, [seed], () => ex.xwing_derive_pk!() as number);
      expect(readOut(ex, 1216)).toEqual(pk);
    });

    verifyOp(
      [
        'ekmMlkem',
        'ekmX25519',
        'mlkemSs',
        'xwingSs',
        'hpkeSecret',
        'hpkeKey',
        'hpkeBaseNonce',
        'hpkeExporter',
      ],
      (ex) => {
        run(ex, [pk, ekm, pt, info, aad], () => ex.xwing_seal!(info.length, aad.length) as number);
        expect(readOut(ex, 1120 + 48)).toEqual(sealed);
      }
    );

    verifyOp(
      [
        'mlkemD',
        'mlkemZ',
        'x25519Sk',
        'mlkemSs',
        'x25519Ss',
        'xwingSs',
        'hpkeSecret',
        'hpkeKey',
        'hpkeBaseNonce',
        'hpkeExporter',
        'pt',
      ],
      (ex) => {
        run(
          ex,
          [seed, enc, ct, info, aad],
          () => ex.xwing_open!(info.length, aad.length) as number
        );
        expect(readOut(ex, 32)).toEqual(pt);
      }
    );
  });

  it('zeroes linear memory and discards the instance on a WASM trap, then re-instantiates cleanly', () => {
    const unreachableWasm = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60, 0x00, 0x00, 0x03,
      0x02, 0x01, 0x00, 0x07, 0x08, 0x01, 0x04, 0x74, 0x72, 0x61, 0x70, 0x00, 0x00, 0x0a, 0x05,
      0x01, 0x03, 0x00, 0x00, 0x0b,
    ]);
    const triggerWasmTrap = (
      new WebAssembly.Instance(new WebAssembly.Module(unreachableWasm)).exports as {
        trap: () => never;
      }
    ).trap;

    const k = vector.xwing;
    const sk = fromHex(k.skR);
    const enc = fromHex(k.enc);
    const info = fromHex(k.info);
    const aad = fromHex(k.aad);
    const ct = fromHex(k.ct);
    const pt = fromHex(k.pt);

    const before = inspectXWingHpkeWasmForTests();
    expect(before).not.toBeNull();
    const trappedMemory = before!.memory;
    expect(new Uint8Array(trappedMemory.buffer).some((b) => b !== 0)).toBe(true);

    before!.trapNextOpen(triggerWasmTrap);
    expect(() => wasmXWingOpen(sk, enc, info, aad, ct)).toThrow(WebAssembly.RuntimeError);

    expect(new Uint8Array(trappedMemory.buffer).every((b) => b === 0)).toBe(true);

    expect(wasmXWingOpen(sk, enc, info, aad, ct)).toEqual(pt);
    const after = inspectXWingHpkeWasmForTests();
    expect(after).not.toBeNull();
    expect(after!.memory).not.toBe(trappedMemory);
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
