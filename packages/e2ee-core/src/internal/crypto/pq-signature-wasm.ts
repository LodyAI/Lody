import { sha256 } from '@noble/hashes/sha2.js';
import { PQ_SIGNATURE_WASM_BASE64 } from './pq-signature-wasm.generated';

/**
 * Signature-key module compiled from Rust (`wasm/pq-signature`: RustCrypto
 * `ml-dsa`, `p384`/`crypto-bigint`, `ed25519-dalek`, `hkdf`, `zeroize`).
 *
 * It owns every secret-key derivation from the 32-byte signature seed: the
 * ML-DSA-65 seed ξ and both P-384 scalars never leave WebAssembly except as the
 * PKCS#8 that callers import into WebCrypto. There is no pure-JavaScript
 * fallback: without the module every call returns `undefined` and callers fail
 * closed. Not injectable: loaded from the embedded bytes or, for bundle-time
 * WebAssembly hosts, through {@link providePqSignatureWasmModule}. Used only
 * after it passes known-answer checks.
 */
type Exports = {
  readonly memory: WebAssembly.Memory;
  pqsig_input(length: number): number;
  pqsig_output_ptr(): number;
  pqsig_wipe(): void;
  pqsig_mldsa_public_key(): number;
  pqsig_p384_key(purpose: number): number;
  pqsig_ed25519_public_key(): number;
  pqsig_mldsa_sign(ctxLength: number): number;
  pqsig_mldsa_verify(ctxLength: number): number;
};

export const SIGNATURE_SEED_BYTES = 32;
export const MLDSA65_PUBLIC_KEY_BYTES = 1952;
export const MLDSA65_SIGNATURE_BYTES = 3309;
export const P384_PUBLIC_KEY_BYTES = 97;
export const P384_PKCS8_BYTES = 185;
export const ED25519_PUBLIC_KEY_BYTES = 32;
const RND_BYTES = 32;
const MAX_CTX_BYTES = 255;
const MAX_MESSAGE_BYTES = 65_536;

/** Which P-384 key the module derives from the signature seed. */
export type P384KeyPurpose = 'control' | 'device';
const P384_PURPOSE: Record<P384KeyPurpose, number> = { control: 0, device: 1 };

const KNOWN = {
  seedHex: '42'.repeat(SIGNATURE_SEED_BYTES),
  ctx: new TextEncoder().encode('lody-e2ee pq-signature kat'),
  message: new TextEncoder().encode('known answer'),
  mldsaPublicKeySha256: 'f745037cad706d9ea6a8662390f8626a668924dc125a57e248023f05fbf7e743',
  controlP384PublicKeySha256: 'd632f991711d9f4e6284d2793529ae0dfb2ba76f6406f7f11d37ae9e96b5ae46',
  deviceP384PublicKeySha256: '0247f275daac737a5365b1ad26dea64a88bcf3c71f8205926daaa365bae5e1df',
  ed25519PublicKeyHex: '2152f8d19b791d24453242e15f2eab6cb7cffa7b6a5ed30097960e069881db12',
  deterministicSignatureSha256: '1604c91c44c85d6a6d8d30d7b1f3134ac34cc67ab2a9918dcb4a2bdb77049e01',
};

/** Tests only: the known-answer expectations checked at module load. */
export const PQ_SIGNATURE_KNOWN_ANSWERS = KNOWN;

let loaded: Exports | null | undefined;
let provided: WebAssembly.Module | undefined;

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

function moduleExports(value: WebAssembly.Exports): Exports | null {
  const {
    memory,
    pqsig_input,
    pqsig_output_ptr,
    pqsig_wipe,
    pqsig_mldsa_public_key,
    pqsig_p384_key,
    pqsig_ed25519_public_key,
    pqsig_mldsa_sign,
    pqsig_mldsa_verify,
  } = value;
  return memory instanceof WebAssembly.Memory &&
    typeof pqsig_input === 'function' &&
    typeof pqsig_output_ptr === 'function' &&
    typeof pqsig_wipe === 'function' &&
    typeof pqsig_mldsa_public_key === 'function' &&
    typeof pqsig_p384_key === 'function' &&
    typeof pqsig_ed25519_public_key === 'function' &&
    typeof pqsig_mldsa_sign === 'function' &&
    typeof pqsig_mldsa_verify === 'function'
    ? {
        memory,
        pqsig_input: (length) => invoke(pqsig_input, length),
        pqsig_output_ptr: () => invoke(pqsig_output_ptr),
        pqsig_wipe: () => {
          Reflect.apply(pqsig_wipe, undefined, []);
        },
        pqsig_mldsa_public_key: () => invoke(pqsig_mldsa_public_key),
        pqsig_p384_key: (purpose) => invoke(pqsig_p384_key, purpose),
        pqsig_ed25519_public_key: () => invoke(pqsig_ed25519_public_key),
        pqsig_mldsa_sign: (ctxLength) => invoke(pqsig_mldsa_sign, ctxLength),
        pqsig_mldsa_verify: (ctxLength) => invoke(pqsig_mldsa_verify, ctxLength),
      }
    : null;
}

/** Copies `parts` into module memory, runs `run`, and copies `outLength` result bytes; always wipes. */
function call(
  exports: Exports,
  parts: readonly Uint8Array[],
  outLength: number,
  run: () => number
): Uint8Array<ArrayBuffer> | null {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  try {
    const ptr = exports.pqsig_input(total);
    const dst = new Uint8Array(exports.memory.buffer, ptr, total);
    let offset = 0;
    for (const part of parts) {
      dst.set(part, offset);
      offset += part.length;
    }
    if (run() !== 1) return null;
    const out = new Uint8Array(outLength);
    out.set(new Uint8Array(exports.memory.buffer, exports.pqsig_output_ptr(), outLength));
    return out;
  } finally {
    exports.pqsig_wipe();
  }
}

function passesKnownAnswers(exports: Exports): boolean {
  const seed = fromHex(KNOWN.seedHex);
  try {
    const mldsa = call(exports, [seed], MLDSA65_PUBLIC_KEY_BYTES, () =>
      exports.pqsig_mldsa_public_key()
    );
    if (!mldsa || toHex(sha256(mldsa)) !== KNOWN.mldsaPublicKeySha256) return false;
    for (const [purpose, expected] of [
      ['control', KNOWN.controlP384PublicKeySha256],
      ['device', KNOWN.deviceP384PublicKeySha256],
    ] as const) {
      const key = call(exports, [seed], P384_PUBLIC_KEY_BYTES + P384_PKCS8_BYTES, () =>
        exports.pqsig_p384_key(P384_PURPOSE[purpose])
      );
      if (!key) return false;
      const matches = toHex(sha256(key.subarray(0, P384_PUBLIC_KEY_BYTES))) === expected;
      key.fill(0);
      if (!matches) return false;
    }
    const transport = call(exports, [seed], ED25519_PUBLIC_KEY_BYTES, () =>
      exports.pqsig_ed25519_public_key()
    );
    if (!transport || toHex(transport) !== KNOWN.ed25519PublicKeyHex) return false;
    const signature = call(
      exports,
      [seed, new Uint8Array(RND_BYTES), KNOWN.ctx, KNOWN.message],
      MLDSA65_SIGNATURE_BYTES,
      () => exports.pqsig_mldsa_sign(KNOWN.ctx.length)
    );
    if (!signature || toHex(sha256(signature)) !== KNOWN.deterministicSignatureSha256) return false;
    const verify = (message: Uint8Array) =>
      call(exports, [mldsa, signature, KNOWN.ctx, message], 0, () =>
        exports.pqsig_mldsa_verify(KNOWN.ctx.length)
      ) !== null;
    if (!verify(KNOWN.message)) return false;
    const tampered = KNOWN.message.slice();
    tampered[0]! ^= 1;
    return !verify(tampered);
  } catch {
    return false;
  } finally {
    seed.fill(0);
  }
}

function instance(): Exports | null {
  if (loaded === undefined) {
    loaded = null;
    try {
      const module = provided ?? new WebAssembly.Module(decodeBase64(PQ_SIGNATURE_WASM_BASE64));
      const exports = moduleExports(new WebAssembly.Instance(module).exports);
      loaded = exports && passesKnownAnswers(exports) ? exports : null;
    } catch {
      loaded = null;
    }
  }
  return loaded;
}

/**
 * For hosts that forbid runtime compilation: supply the packaged module their
 * bundler compiled. Ignored once a module is in use; replaces a failed load.
 */
export function providePqSignatureWasmModule(module: WebAssembly.Module): void {
  if (loaded) return;
  provided = module;
  loaded = undefined;
}

/** Whether the signature-key module runs here. Without it, private-key operations fail closed. */
export function pqSignatureWasmActive(): boolean {
  return instance() !== null;
}

const seedOk = (seed: Uint8Array) => seed.length === SIGNATURE_SEED_BYTES;

/** ML-DSA-65 public key (1,952 B) for a signature seed; `undefined` without WebAssembly. */
export function wasmMlDsa65PublicKey(seed: Uint8Array): Uint8Array<ArrayBuffer> | null | undefined {
  const exports = instance();
  if (!exports) return undefined;
  if (!seedOk(seed)) return null;
  return call(exports, [seed], MLDSA65_PUBLIC_KEY_BYTES, () => exports.pqsig_mldsa_public_key());
}

/**
 * P-384 key for a signature seed: SEC1 uncompressed public point (97 B) and a
 * PKCS#8 private key that includes it (185 B, the form WebKit accepts). The
 * caller owns and must wipe `pkcs8` after importing it. `undefined` without WebAssembly.
 */
export function wasmP384Key(
  seed: Uint8Array,
  purpose: P384KeyPurpose
):
  | { readonly publicKey: Uint8Array<ArrayBuffer>; readonly pkcs8: Uint8Array<ArrayBuffer> }
  | null
  | undefined {
  const exports = instance();
  if (!exports) return undefined;
  if (!seedOk(seed)) return null;
  const out = call(exports, [seed], P384_PUBLIC_KEY_BYTES + P384_PKCS8_BYTES, () =>
    exports.pqsig_p384_key(P384_PURPOSE[purpose])
  );
  if (!out) return null;
  const result = {
    publicKey: out.slice(0, P384_PUBLIC_KEY_BYTES),
    pkcs8: out.slice(P384_PUBLIC_KEY_BYTES),
  };
  out.fill(0);
  return result;
}

/** Ed25519 transport public key (32 B) for the 32-byte transport seed; `undefined` without WebAssembly. */
export function wasmEd25519PublicKey(seed: Uint8Array): Uint8Array<ArrayBuffer> | null | undefined {
  const exports = instance();
  if (!exports) return undefined;
  if (!seedOk(seed)) return null;
  return call(exports, [seed], ED25519_PUBLIC_KEY_BYTES, () => exports.pqsig_ed25519_public_key());
}

/**
 * FIPS 204 ML-DSA.Sign with context `ctx` (at most 255 bytes) under the key
 * derived from `seed`. `rnd` is the 32-byte hedging input; all zero selects the
 * deterministic variant. `undefined` without WebAssembly.
 */
export function wasmMlDsa65Sign(
  seed: Uint8Array,
  rnd: Uint8Array,
  ctx: Uint8Array,
  message: Uint8Array
): Uint8Array<ArrayBuffer> | null | undefined {
  const exports = instance();
  if (!exports) return undefined;
  if (
    !seedOk(seed) ||
    rnd.length !== RND_BYTES ||
    ctx.length > MAX_CTX_BYTES ||
    message.length > MAX_MESSAGE_BYTES
  )
    return null;
  return call(exports, [seed, rnd, ctx, message], MLDSA65_SIGNATURE_BYTES, () =>
    exports.pqsig_mldsa_sign(ctx.length)
  );
}

/** FIPS 204 ML-DSA.Verify with context `ctx`; `undefined` without WebAssembly. */
export function wasmMlDsa65Verify(
  publicKey: Uint8Array,
  signature: Uint8Array,
  ctx: Uint8Array,
  message: Uint8Array
): boolean | undefined {
  const exports = instance();
  if (!exports) return undefined;
  if (
    publicKey.length !== MLDSA65_PUBLIC_KEY_BYTES ||
    signature.length !== MLDSA65_SIGNATURE_BYTES ||
    ctx.length > MAX_CTX_BYTES ||
    message.length > MAX_MESSAGE_BYTES
  )
    return false;
  return (
    call(exports, [publicKey, signature, ctx, message], 0, () =>
      exports.pqsig_mldsa_verify(ctx.length)
    ) !== null
  );
}

/** Tests only: forget the loaded module so the next call loads again. */
export function resetPqSignatureWasmForTests(): void {
  loaded = undefined;
  provided = undefined;
}
