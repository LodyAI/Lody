/**
 * `@lody/e2ee-core/cloudflare` — for Cloudflare Workers (workerd), which forbid
 * compiling WebAssembly from bytes at runtime. Import this entry once in the
 * Worker: the bundler (wrangler) compiles the packaged WebAssembly modules at
 * deploy time, and core uses them after its known-answer checks. Without this
 * entry, public-data Ed25519 verification still runs in pure JS (slower), while
 * X-Wing HPKE fails closed because it has no pure-JS fallback, and the
 * post-quantum signature-key module (no JS fallback) compiles from its embedded
 * bytes or fails closed. Other runtimes do not need it.
 *
 * @module
 */
import ed25519 from '../../wasm/ed25519-strict/ed25519_strict.wasm';
import pqSignature from '../../wasm/pq-signature/pq_signature.wasm';
import xwingHpke from '../../wasm/xwing-hpke/xwing_hpke.wasm';
import {
  ed25519WasmActive as activeEd25519,
  provideEd25519WasmModule,
} from '../internal/foundation/ed25519-wasm';
import {
  providePqSignatureWasmModule,
  pqSignatureWasmActive as activePqSignature,
} from '../internal/crypto/pq-signature-wasm';
import {
  isWebAssemblyCryptoAvailable as webAssemblyCryptoAvailable,
  provideXWingHpkeWasmModule,
  xwingHpkeWasmActive as activeXWingHpke,
} from '../internal/crypto/xwing-hpke-wasm';

provideEd25519WasmModule(ed25519);
provideXWingHpkeWasmModule(xwingHpke);
providePqSignatureWasmModule(pqSignature);

/** Whether strict Ed25519 verification runs in WebAssembly in this isolate (false: the pure-JS fallback is in use). */
export const ed25519WasmActive = (): boolean => activeEd25519();

/** Whether fixed X-Wing HPKE runs in WebAssembly in this isolate (false: unavailable, private-key operations fail closed). */
export const xwingHpkeWasmActive = (): boolean => activeXWingHpke();

/** Whether the post-quantum signature-key module (ML-DSA-65, P-384 derivation) runs in this isolate (false: those operations fail closed). */
export const pqSignatureWasmActive = (): boolean => activePqSignature();

/** Whether WebAssembly private-key cryptography (X-Wing HPKE) is available in this isolate. */
export const isWebAssemblyCryptoAvailable = (): boolean => webAssemblyCryptoAvailable();
