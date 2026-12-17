# `lody-xwing-hpke` WebAssembly module

Fixed RFC 9180 Base HPKE (`X-Wing 0x647A` / `HKDF-SHA256` / `ChaCha20Poly1305`) compiled to `wasm32-unknown-unknown` for `@lody/e2ee-core`.

## Reproducible build requirements

- **Toolchain (`rust-toolchain.toml`)**: `rustup` honoring stable Rust `1.95.0`, `profile = "minimal"`, `components = ["rust-src"]`, and `targets = ["wasm32-unknown-unknown"]`.
  - The `rust-src` component is required: omitting it changes sysroot path remapping and alters the emitted `.wasm` bytes.
- **Build environment**: clean `CARGO_ENCODED_RUSTFLAGS` and `RUSTFLAGS` (no caller-supplied flags that alter codegen), building with `--locked` against `Cargo.lock`.
- **Host support**: verified byte-for-byte reproducible across macOS (`aarch64-apple-darwin`) and Linux hosts when built with the pinned `1.95.0` toolchain and `rust-src` component.

## Commands

```bash
# Rebuild xwing_hpke.wasm and src/internal/crypto/xwing-hpke-wasm.generated.ts
node packages/e2ee-core/wasm/xwing-hpke/build.mjs

# Verify byte-for-byte reproducibility against committed artifacts
node packages/e2ee-core/wasm/xwing-hpke/build.mjs --check
```
