import { sha256 } from '@noble/hashes/sha2.js';
import { pqSignatureWasmActive } from './pq-signature-wasm';
import { XWING_HPKE_WASM_BASE64 } from './xwing-hpke-wasm.generated';

/**
 * Fixed RFC 9180 Base HPKE (X-Wing 0x647A / HKDF-SHA256 / ChaCha20Poly1305)
 * compiled from Rust (`wasm/xwing-hpke`, using `hpke 0.15` + RustCrypto
 * `ml-kem`/`x-wing` + `zeroize`). Rejects non-contributory X25519 inputs.
 *
 * Not injectable: loaded from the embedded bytes or provided at bundle time by
 * `./cloudflare` (where runtime compilation is forbidden). Used only after it
 * passes known-answer checks; otherwise calls return `undefined` and callers
 * fail closed (there is no pure-JS fallback for private-key operations).
 */
type Exports = {
  readonly memory: WebAssembly.Memory;
  xwing_input(length: number): number;
  xwing_output_ptr(): number;
  xwing_wipe(): void;
  xwing_pk_ok(): number;
  xwing_derive_pk(): number;
  xwing_seal(infoLength: number, aadLength: number): number;
  xwing_open(infoLength: number, aadLength: number): number;
};

let loaded: Exports | null | undefined;
let compiledModule: WebAssembly.Module | undefined;
let provided: WebAssembly.Module | undefined;
let enabled = true;

const SEED_LEN = 32;
const PK_LEN = 1216;
const ENC_LEN = 1120;
const PT_LEN = 32;
const CT_LEN = 48;
const EKM_LEN = 64;

const KNOWN = {
  seedHex: '42'.repeat(SEED_LEN),
  ekmHex: '24'.repeat(EKM_LEN),
  ptHex: '11'.repeat(PT_LEN),
  info: new TextEncoder().encode('lody-e2ee/hpke-epoch/v2\0'),
  aad: new TextEncoder().encode('lody-e2ee xwing kat'),
  pkSha256: '7d710330a772125b75ce0175d359fb345afef6fa87a47596ccd75116ffb61056',
  encSha256: '1129e77dc115b00189de124f5e31f7ce083167c4cd9168a16c4de0b6f1f6be45',
  ctHex:
    '124669424faef19922b1d6a04dee728ec51eccb68d6a46b6fed5253e50a059fec6b7729da179a40ecc9895d68a9b0c77',
};

/** Tests only: the known-answer expectations checked at module load. */
export const XWING_HPKE_KNOWN_ANSWERS = KNOWN;

function decodeBase64(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const fromHex = (value: string) => {
  const bytes = new Uint8Array(value.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(value.slice(2 * i, 2 * i + 2), 16);
  return bytes;
};

const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

const invoke = (fn: Function, ...args: number[]): number =>
  Number(Reflect.apply(fn, undefined, args) as unknown);

function hpkeExports(value: WebAssembly.Exports): Exports | null {
  const {
    memory,
    xwing_input,
    xwing_output_ptr,
    xwing_wipe,
    xwing_pk_ok,
    xwing_derive_pk,
    xwing_seal,
    xwing_open,
  } = value;
  return memory instanceof WebAssembly.Memory &&
    typeof xwing_input === 'function' &&
    typeof xwing_output_ptr === 'function' &&
    typeof xwing_wipe === 'function' &&
    typeof xwing_pk_ok === 'function' &&
    typeof xwing_derive_pk === 'function' &&
    typeof xwing_seal === 'function' &&
    typeof xwing_open === 'function'
    ? {
        memory,
        xwing_input: (length) => invoke(xwing_input, length),
        xwing_output_ptr: () => invoke(xwing_output_ptr),
        xwing_wipe: () => {
          Reflect.apply(xwing_wipe, undefined, []);
        },
        xwing_pk_ok: () => invoke(xwing_pk_ok),
        xwing_derive_pk: () => invoke(xwing_derive_pk),
        xwing_seal: (infoLen, aadLen) => invoke(xwing_seal, infoLen, aadLen),
        xwing_open: (infoLen, aadLen) => invoke(xwing_open, infoLen, aadLen),
      }
    : null;
}

function discardTrapped(exports: Exports): void {
  new Uint8Array(exports.memory.buffer).fill(0);
  if (loaded === exports) {
    loaded = undefined;
  }
}

function runWithOutput(
  exports: Exports,
  parts: readonly Uint8Array[],
  outLen: number,
  run: () => number
): Uint8Array<ArrayBuffer> | null {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  let trapped = false;
  try {
    const ptr = exports.xwing_input(total);
    const dst = new Uint8Array(exports.memory.buffer, ptr, total);
    let offset = 0;
    for (const part of parts) {
      dst.set(part, offset);
      offset += part.length;
    }
    const ok = run() === 1;
    if (!ok) return null;
    const outPtr = exports.xwing_output_ptr();
    const out = new Uint8Array(outLen);
    out.set(new Uint8Array(exports.memory.buffer, outPtr, outLen));
    return out;
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) {
      trapped = true;
      discardTrapped(exports);
    }
    throw error;
  } finally {
    if (!trapped) {
      try {
        exports.xwing_wipe();
      } catch (error) {
        if (error instanceof WebAssembly.RuntimeError) {
          discardTrapped(exports);
        }
        throw error;
      }
    }
  }
}

function runBool(exports: Exports, parts: readonly Uint8Array[], run: () => number): boolean {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  let trapped = false;
  try {
    const ptr = exports.xwing_input(total);
    const dst = new Uint8Array(exports.memory.buffer, ptr, total);
    let offset = 0;
    for (const part of parts) {
      dst.set(part, offset);
      offset += part.length;
    }
    return run() === 1;
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) {
      trapped = true;
      discardTrapped(exports);
    }
    throw error;
  } finally {
    if (!trapped) {
      try {
        exports.xwing_wipe();
      } catch (error) {
        if (error instanceof WebAssembly.RuntimeError) {
          discardTrapped(exports);
        }
        throw error;
      }
    }
  }
}

function passesKnownAnswers(exports: Exports): boolean {
  const seed = fromHex(KNOWN.seedHex);
  const ekm = fromHex(KNOWN.ekmHex);
  const pt = fromHex(KNOWN.ptHex);
  try {
    const pk = runWithOutput(exports, [seed], PK_LEN, () => exports.xwing_derive_pk());
    if (!pk || toHex(sha256(pk)) !== KNOWN.pkSha256) return false;
    if (!runBool(exports, [pk], () => exports.xwing_pk_ok())) return false;

    const badLowOrder = pk.slice();
    badLowOrder.fill(0, 1184);
    if (runBool(exports, [badLowOrder], () => exports.xwing_pk_ok())) return false;

    const badMod = pk.slice();
    badMod[0] = 0xff;
    badMod[1] = 0x0f;
    if (runBool(exports, [badMod], () => exports.xwing_pk_ok())) return false;

    const sealed = runWithOutput(
      exports,
      [pk, ekm, pt, KNOWN.info, KNOWN.aad],
      ENC_LEN + CT_LEN,
      () => exports.xwing_seal(KNOWN.info.length, KNOWN.aad.length)
    );
    if (!sealed) return false;
    const enc = sealed.subarray(0, ENC_LEN);
    const ct = sealed.subarray(ENC_LEN);
    if (toHex(sha256(enc)) !== KNOWN.encSha256 || toHex(ct) !== KNOWN.ctHex) return false;

    const opened = runWithOutput(exports, [seed, enc, ct, KNOWN.info, KNOWN.aad], PT_LEN, () =>
      exports.xwing_open(KNOWN.info.length, KNOWN.aad.length)
    );
    if (!opened || toHex(opened) !== KNOWN.ptHex) return false;

    const badAad = KNOWN.aad.map((b, i) => (i === 0 ? b ^ 1 : b));
    if (
      runWithOutput(exports, [seed, enc, ct, KNOWN.info, badAad], PT_LEN, () =>
        exports.xwing_open(KNOWN.info.length, badAad.length)
      ) !== null
    )
      return false;

    const nonContribEnc = enc.slice();
    nonContribEnc.fill(0, 1088);
    if (
      runWithOutput(exports, [seed, nonContribEnc, ct, KNOWN.info, KNOWN.aad], PT_LEN, () =>
        exports.xwing_open(KNOWN.info.length, KNOWN.aad.length)
      ) !== null
    )
      return false;

    return true;
  } catch {
    return false;
  } finally {
    seed.fill(0);
    ekm.fill(0);
    pt.fill(0);
  }
}

function instance(): Exports | null {
  if (!enabled) return null;
  if (loaded === undefined) {
    loaded = null;
    try {
      const module =
        provided ??
        (compiledModule ??= new WebAssembly.Module(decodeBase64(XWING_HPKE_WASM_BASE64)));
      const exports = hpkeExports(new WebAssembly.Instance(module).exports);
      loaded = exports && passesKnownAnswers(exports) ? exports : null;
    } catch {
      loaded = null;
    }
  }
  return loaded;
}

/**
 * Internal to the `./cloudflare` entry, which passes the packaged module its
 * bundler compiled. Ignored once a module is in use; replaces a failed load.
 */
export function provideXWingHpkeWasmModule(module: WebAssembly.Module): void {
  if (loaded) return;
  provided = module;
  loaded = undefined;
}

/** Whether fixed X-Wing HPKE runs in WebAssembly here (false: unavailable, callers fail closed). */
export function xwingHpkeWasmActive(): boolean {
  return instance() !== null;
}

/**
 * Capability check for whether WebAssembly private-key cryptography (X-Wing HPKE
 * and PQ signature) is available in this runtime. Returns `false` when WebAssembly
 * is absent or disallowed (for example iOS Lockdown Mode or a CSP without WASM
 * execution) and no precompiled module was provided via `@lody/e2ee-core/cloudflare`.
 * Encrypted workspaces fail closed when false; callers with a versioned v1
 * transition (such as `rpc-secret` in ordinary workspaces) use this to negotiate.
 */
export function isWebAssemblyCryptoAvailable(): boolean {
  return xwingHpkeWasmActive() && pqSignatureWasmActive();
}

/** Derive a 1216-byte X-Wing public key from a 32-byte seed, or undefined without WASM. */
export function wasmXWingDerivePublicKey(
  seed: Uint8Array
): Uint8Array<ArrayBuffer> | null | undefined {
  const exports = instance();
  if (!exports) return undefined;
  if (seed.length !== SEED_LEN) return null;
  return runWithOutput(exports, [seed], PK_LEN, () => exports.xwing_derive_pk());
}

/** Validate a 1216-byte X-Wing public key, or undefined without WASM. */
export function wasmXWingPublicKeyValid(pk: Uint8Array): boolean | undefined {
  const exports = instance();
  if (!exports) return undefined;
  if (pk.length !== PK_LEN) return false;
  return runBool(exports, [pk], () => exports.xwing_pk_ok());
}

/** Seal a 32-byte epoch key with X-Wing HPKE Base mode, or undefined without WASM. */
export function wasmXWingSeal(
  pk: Uint8Array,
  ekm: Uint8Array,
  info: Uint8Array,
  aad: Uint8Array,
  plaintext: Uint8Array
):
  | { readonly enc: Uint8Array<ArrayBuffer>; readonly ct: Uint8Array<ArrayBuffer> }
  | null
  | undefined {
  const exports = instance();
  if (!exports) return undefined;
  if (pk.length !== PK_LEN || ekm.length !== EKM_LEN || plaintext.length !== PT_LEN) return null;
  const sealed = runWithOutput(exports, [pk, ekm, plaintext, info, aad], ENC_LEN + CT_LEN, () =>
    exports.xwing_seal(info.length, aad.length)
  );
  if (!sealed) return null;
  return {
    enc: sealed.slice(0, ENC_LEN),
    ct: sealed.slice(ENC_LEN),
  };
}

/** Open a 48-byte X-Wing HPKE Base ciphertext to a 32-byte plaintext, or undefined without WASM. */
export function wasmXWingOpen(
  seed: Uint8Array,
  enc: Uint8Array,
  info: Uint8Array,
  aad: Uint8Array,
  ct: Uint8Array
): Uint8Array<ArrayBuffer> | null | undefined {
  const exports = instance();
  if (!exports) return undefined;
  if (seed.length !== SEED_LEN || enc.length !== ENC_LEN || ct.length !== CT_LEN) return null;
  return runWithOutput(exports, [seed, enc, ct, info, aad], PT_LEN, () =>
    exports.xwing_open(info.length, aad.length)
  );
}

/** Tests only: disable WebAssembly X-Wing HPKE to exercise fail-closed handling. Not exported by any public entry. */
export function setXWingHpkeWasmEnabled(value: boolean): void {
  enabled = value;
}

/** Tests only: forget the loaded module so the next call loads again. */
export function resetXWingHpkeWasmForTests(): void {
  loaded = undefined;
  compiledModule = undefined;
  provided = undefined;
}

/**
 * Tests only: inspect the active WASM instance's memory and optionally inject a trap
 * into its next `xwing_open` call (after executing the real op, before wipe). Not exported
 * by any public entry.
 */
export function inspectXWingHpkeWasmForTests(): {
  readonly memory: WebAssembly.Memory;
  readonly trapNextOpen: (trap: () => never) => void;
} | null {
  const exports = instance();
  if (!exports) return null;
  return {
    memory: exports.memory,
    trapNextOpen: (trap) => {
      const original = exports.xwing_open;
      exports.xwing_open = (infoLen, aadLen) => {
        original(infoLen, aadLen);
        return trap();
      };
    },
  };
}
