//! Signature-key primitives for `@lody/e2ee-core`: ML-DSA-65 (FIPS 204) key
//! generation from a derived seed, signing and verification with a context;
//! P-384 private-scalar derivation with PKCS#8 output for WebCrypto import; and
//! Ed25519 transport public-key derivation.
//!
//! Every secret key is derived inside this module from the caller's 32-byte
//! signature seed with HKDF-SHA-512 (no salt) under a fixed info label, so the
//! host never handles ξ or a P-384 scalar except as the PKCS#8 it imports into
//! WebCrypto.
//!
//! No wasm-bindgen: the host writes inputs into the buffer returned by
//! `pqsig_input`, invokes an operation, reads its result from
//! `pqsig_output_ptr`, and calls `pqsig_wipe` (also performed internally on the
//! input buffer after every operation).

use core::convert::Infallible;
use hkdf::Hkdf;
use ml_dsa::{
    signature::rand_core::{TryCryptoRng, TryRng},
    EncodedSignature, EncodedVerifyingKey, MlDsa65, Signature, SigningKey, VerifyingKey, B32,
};
use p384::elliptic_curve::{
    bigint::{NonZero, U384, U448},
    point::AffineCoordinates,
    PrimeField,
};
use p384::{ProjectivePoint, Scalar};
use sha2::Sha512;
use zeroize::{Zeroize, Zeroizing};

pub const SEED_LEN: usize = 32;
pub const RND_LEN: usize = 32;
pub const MLDSA_PK_LEN: usize = 1952;
pub const MLDSA_SIG_LEN: usize = 3309;
pub const P384_PK_LEN: usize = 97;
pub const P384_SCALAR_LEN: usize = 48;
pub const P384_PKCS8_LEN: usize = 185;
pub const ED25519_PK_LEN: usize = 32;
const P384_WIDE_LEN: usize = 56;
const MAX_CTX_LEN: usize = 255;
const MAX_MESSAGE_LEN: usize = 65_536;

pub const INFO_MLDSA: &[u8] = b"lody-e2ee/key/control-ml-dsa-65/v1\0";
pub const INFO_CONTROL_P384: &[u8] = b"lody-e2ee/key/control-p384/v1\0";
pub const INFO_DEVICE_P384: &[u8] = b"lody-e2ee/key/device-p384/v1\0";

/// PKCS#8 `PrivateKeyInfo` for id-ecPublicKey/secp384r1 wrapping an RFC 5915
/// `ECPrivateKey` (version 1, 48-byte scalar, no parameters, `[1]` public key),
/// byte-identical to WebCrypto's `exportKey('pkcs8')` for P-384.
const PKCS8_PREFIX: [u8; 35] = [
    0x30, 0x81, 0xb6, 0x02, 0x01, 0x00, 0x30, 0x10, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02,
    0x01, 0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x22, 0x04, 0x81, 0x9e, 0x30, 0x81, 0x9b, 0x02, 0x01,
    0x01, 0x04, 0x30,
];
const PKCS8_PUBLIC_PREFIX: [u8; 5] = [0xa1, 0x64, 0x03, 0x62, 0x00];

/// P-384 group order n minus one, big-endian.
const P384_N_MINUS_ONE: U384 = U384::from_be_hex(
    "ffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52972",
);

fn hkdf_sha512<const N: usize>(seed: &[u8; SEED_LEN], info: &[u8]) -> Zeroizing<[u8; N]> {
    // The HKDF state holds the PRK (seed-equivalent) on the stack; `pqsig_wipe` clears it.
    let hk = Hkdf::<Sha512>::new(None, seed);
    let mut out = Zeroizing::new([0u8; N]);
    hk.expand(info, out.as_mut())
        .expect("HKDF-SHA-512 output length is fixed and valid");
    out
}

fn mldsa_signing_key(seed: &[u8; SEED_LEN]) -> SigningKey<MlDsa65> {
    let xi_bytes = hkdf_sha512::<SEED_LEN>(seed, INFO_MLDSA);
    let mut xi = B32::from(*xi_bytes);
    let key = SigningKey::<MlDsa65>::from_seed(&xi);
    xi.zeroize();
    key
}

/// ML-DSA-65 public key (1,952 bytes) for the signature seed.
pub fn mldsa_public_key(seed: &[u8; SEED_LEN]) -> [u8; MLDSA_PK_LEN] {
    let key = mldsa_signing_key(seed);
    let encoded = key.expanded_key().verifying_key().encode();
    let mut out = [0u8; MLDSA_PK_LEN];
    out.copy_from_slice(&encoded);
    out
}

struct FixedRnd {
    bytes: [u8; RND_LEN],
    used: bool,
}

impl Drop for FixedRnd {
    fn drop(&mut self) {
        self.bytes.zeroize();
    }
}

impl TryRng for FixedRnd {
    type Error = Infallible;

    fn try_next_u32(&mut self) -> Result<u32, Infallible> {
        unreachable!("ML-DSA draws exactly one 32-byte rnd")
    }

    fn try_next_u64(&mut self) -> Result<u64, Infallible> {
        unreachable!("ML-DSA draws exactly one 32-byte rnd")
    }

    fn try_fill_bytes(&mut self, dst: &mut [u8]) -> Result<(), Infallible> {
        assert!(!self.used && dst.len() == RND_LEN);
        dst.copy_from_slice(&self.bytes);
        self.used = true;
        Ok(())
    }
}

impl TryCryptoRng for FixedRnd {}

/// FIPS 204 ML-DSA.Sign (Algorithm 2) with an explicit context and the
/// caller's 32-byte `rnd` (all zero selects the deterministic variant).
pub fn mldsa_sign(
    seed: &[u8; SEED_LEN],
    rnd: &[u8; RND_LEN],
    ctx: &[u8],
    message: &[u8],
) -> Option<[u8; MLDSA_SIG_LEN]> {
    if ctx.len() > MAX_CTX_LEN || message.len() > MAX_MESSAGE_LEN {
        return None;
    }
    let key = mldsa_signing_key(seed);
    let mut rng = FixedRnd {
        bytes: *rnd,
        used: false,
    };
    let signature = key
        .expanded_key()
        .sign_randomized(message, ctx, &mut rng)
        .ok()?;
    if !rng.used {
        return None;
    }
    let encoded = signature.encode();
    let mut out = [0u8; MLDSA_SIG_LEN];
    out.copy_from_slice(&encoded);
    Some(out)
}

/// FIPS 204 ML-DSA.Verify (Algorithm 3) with an explicit context.
pub fn mldsa_verify(
    public_key: &[u8; MLDSA_PK_LEN],
    signature: &[u8; MLDSA_SIG_LEN],
    ctx: &[u8],
    message: &[u8],
) -> bool {
    VerifyingKeys::new().verify(public_key, signature, ctx, message)
}

/// Expanded verifying keys kept between calls: 45 KiB each, so at most 360 KiB.
const MAX_VERIFYING_KEYS: usize = 8;

/// Expanding a key (the matrix from rho, NTT of t1) costs about as much as the rest of a
/// verification, and a ledger is signed by few devices. Entries are found by the complete
/// public key and hold public data only, so `pqsig_wipe` leaves them in place. A result is
/// never cached: every call verifies its signature.
struct VerifyingKeys(Vec<([u8; MLDSA_PK_LEN], Box<VerifyingKey<MlDsa65>>)>);

impl VerifyingKeys {
    const fn new() -> Self {
        Self(Vec::new())
    }

    /// The expanded key, moved to the front; the least recently used one makes room.
    fn get(&mut self, public_key: &[u8; MLDSA_PK_LEN]) -> &VerifyingKey<MlDsa65> {
        match self.0.iter().position(|(bytes, _)| bytes == public_key) {
            Some(at) => self.0[..=at].rotate_right(1),
            None => {
                let encoded = EncodedVerifyingKey::<MlDsa65>::from(*public_key);
                let key = Box::new(VerifyingKey::<MlDsa65>::decode(&encoded));
                self.0.truncate(MAX_VERIFYING_KEYS - 1);
                self.0.insert(0, (*public_key, key));
            }
        }
        &self.0[0].1
    }

    fn verify(
        &mut self,
        public_key: &[u8; MLDSA_PK_LEN],
        signature: &[u8; MLDSA_SIG_LEN],
        ctx: &[u8],
        message: &[u8],
    ) -> bool {
        if ctx.len() > MAX_CTX_LEN || message.len() > MAX_MESSAGE_LEN {
            return false;
        }
        let encoded_signature = EncodedSignature::<MlDsa65>::from(*signature);
        match Signature::<MlDsa65>::decode(&encoded_signature) {
            Some(sig) => self.get(public_key).verify_with_context(message, ctx, &sig),
            None => false,
        }
    }
}

static mut VERIFYING_KEYS: VerifyingKeys = VerifyingKeys::new();

/// d = (c mod (n - 1)) + 1 for the 56-byte big-endian c (FIPS 186-5 A.2.1).
fn reduce_p384_scalar(wide: &[u8; P384_WIDE_LEN]) -> Scalar {
    let mut c = U448::from_be_slice(wide);
    let modulus = NonZero::new(P384_N_MINUS_ONE.resize::<{ U448::LIMBS }>())
        .expect("n - 1 is nonzero");
    let mut reduced = c.rem(&modulus);
    let mut narrow: U384 = reduced.resize::<{ U384::LIMBS }>();
    let mut d = narrow.wrapping_add(&U384::ONE);
    let mut repr = d.to_be_bytes();
    let scalar = Scalar::from_repr(repr.into()).expect("1 <= d < n");
    c.zeroize();
    reduced.zeroize();
    narrow.zeroize();
    d.zeroize();
    repr.zeroize();
    scalar
}

/// P-384 key for the signature seed under `info`: SEC1 uncompressed public
/// point (97 bytes) and the PKCS#8 private key that includes it (185 bytes).
pub fn p384_key(seed: &[u8; SEED_LEN], info: &[u8]) -> ([u8; P384_PK_LEN], [u8; P384_PKCS8_LEN]) {
    let wide = hkdf_sha512::<P384_WIDE_LEN>(seed, info);
    let mut scalar = reduce_p384_scalar(&wide);
    drop(wide);
    let point = (ProjectivePoint::GENERATOR * scalar).to_affine();
    let mut public_key = [0u8; P384_PK_LEN];
    public_key[0] = 0x04;
    public_key[1..49].copy_from_slice(&point.x());
    public_key[49..].copy_from_slice(&point.y());
    let mut d = scalar.to_repr();
    scalar.zeroize();

    let mut pkcs8 = [0u8; P384_PKCS8_LEN];
    let mut at = 0;
    for part in [
        &PKCS8_PREFIX[..],
        &d[..],
        &PKCS8_PUBLIC_PREFIX[..],
        &public_key[..],
    ] {
        pkcs8[at..at + part.len()].copy_from_slice(part);
        at += part.len();
    }
    d.zeroize();
    debug_assert_eq!(at, P384_PKCS8_LEN);
    (public_key, pkcs8)
}

/// Ed25519 public key (RFC 8032) for a 32-byte transport seed.
pub fn ed25519_public_key(seed: &[u8; SEED_LEN]) -> [u8; ED25519_PK_LEN] {
    let key = ed25519_dalek::SigningKey::from_bytes(seed);
    key.verifying_key().to_bytes()
}

static mut IN_BUF: Vec<u8> = Vec::new();
static mut OUT_BUF: Vec<u8> = Vec::new();

#[no_mangle]
pub extern "C" fn pqsig_input(len: usize) -> *mut u8 {
    #[allow(static_mut_refs)]
    unsafe {
        IN_BUF.zeroize();
        IN_BUF.clear();
        IN_BUF.resize(len, 0);
        IN_BUF.as_mut_ptr()
    }
}

#[no_mangle]
pub extern "C" fn pqsig_output_ptr() -> *const u8 {
    #[allow(static_mut_refs)]
    unsafe {
        OUT_BUF.as_ptr()
    }
}

/// Bytes of shadow stack cleared by `pqsig_wipe`. Operations peak near 420 KiB
/// (ML-DSA-65 key generation); the wasm32 stack is 1 MiB. The peak depends on
/// `opt-level`: `test/pq-signature.test.ts` measures it against this region.
const STACK_WIPE_BYTES: usize = 512 * 1024;

/// Overwrites the stack region the operations used: PRKs, scalars, ξ-derived
/// seeds and by-value returns left in dead frames are not reachable by
/// `Zeroize` on their owners.
#[inline(never)]
fn wipe_stack() {
    // Words rather than bytes: `zeroize` does one volatile write per element.
    let mut scratch = [0u64; STACK_WIPE_BYTES / 8];
    core::hint::black_box(&mut scratch);
    scratch.zeroize();
    core::hint::black_box(&scratch);
}

#[no_mangle]
pub extern "C" fn pqsig_wipe() {
    #[allow(static_mut_refs)]
    unsafe {
        IN_BUF.zeroize();
        IN_BUF.clear();
        OUT_BUF.zeroize();
        OUT_BUF.clear();
    }
    wipe_stack();
}

fn clear_in() {
    #[allow(static_mut_refs)]
    unsafe {
        IN_BUF.zeroize();
        IN_BUF.clear();
    }
}

fn write_out(parts: &[&[u8]]) {
    #[allow(static_mut_refs)]
    unsafe {
        OUT_BUF.zeroize();
        OUT_BUF.clear();
        for part in parts {
            OUT_BUF.extend_from_slice(part);
        }
    }
}

fn input_seed() -> Option<[u8; SEED_LEN]> {
    #[allow(static_mut_refs)]
    unsafe {
        IN_BUF.as_slice().try_into().ok()
    }
}

/// Input: signatureSeed(32). Output: ML-DSA-65 public key(1952). Returns 1 on success.
#[no_mangle]
pub extern "C" fn pqsig_mldsa_public_key() -> u32 {
    let seed = input_seed();
    clear_in();
    match seed {
        Some(mut seed) => {
            let pk = mldsa_public_key(&seed);
            seed.zeroize();
            write_out(&[&pk]);
            1
        }
        None => 0,
    }
}

/// Input: signatureSeed(32). `purpose` 0 = control P-384, 1 = device P-384.
/// Output: publicKey(97) || pkcs8(185). Returns 1 on success.
#[no_mangle]
pub extern "C" fn pqsig_p384_key(purpose: u32) -> u32 {
    let info = match purpose {
        0 => INFO_CONTROL_P384,
        1 => INFO_DEVICE_P384,
        _ => {
            clear_in();
            return 0;
        }
    };
    let seed = input_seed();
    clear_in();
    match seed {
        Some(mut seed) => {
            let (pk, mut pkcs8) = p384_key(&seed, info);
            seed.zeroize();
            write_out(&[&pk, &pkcs8]);
            pkcs8.zeroize();
            1
        }
        None => 0,
    }
}

/// Input: transportSeed(32). Output: Ed25519 public key(32). Returns 1 on success.
#[no_mangle]
pub extern "C" fn pqsig_ed25519_public_key() -> u32 {
    let seed = input_seed();
    clear_in();
    match seed {
        Some(mut seed) => {
            let pk = ed25519_public_key(&seed);
            seed.zeroize();
            write_out(&[&pk]);
            1
        }
        None => 0,
    }
}

/// Input: signatureSeed(32) || rnd(32) || ctx(ctx_len) || message.
/// Output: ML-DSA-65 signature(3309). Returns 1 on success.
#[no_mangle]
pub extern "C" fn pqsig_mldsa_sign(ctx_len: usize) -> u32 {
    #[allow(static_mut_refs)]
    let res = unsafe {
        if IN_BUF.len() < SEED_LEN + RND_LEN + ctx_len {
            None
        } else {
            let seed: &[u8; SEED_LEN] = IN_BUF[..SEED_LEN].try_into().unwrap();
            let rnd: &[u8; RND_LEN] = IN_BUF[SEED_LEN..SEED_LEN + RND_LEN].try_into().unwrap();
            let ctx_start = SEED_LEN + RND_LEN;
            let msg_start = ctx_start + ctx_len;
            mldsa_sign(seed, rnd, &IN_BUF[ctx_start..msg_start], &IN_BUF[msg_start..])
        }
    };
    clear_in();
    match res {
        Some(sig) => {
            write_out(&[&sig]);
            1
        }
        None => 0,
    }
}

/// Input: publicKey(1952) || signature(3309) || ctx(ctx_len) || message.
/// Returns 1 only if the signature verifies.
#[no_mangle]
pub extern "C" fn pqsig_mldsa_verify(ctx_len: usize) -> u32 {
    #[allow(static_mut_refs)]
    let ok = unsafe {
        if IN_BUF.len() < MLDSA_PK_LEN + MLDSA_SIG_LEN + ctx_len {
            false
        } else {
            let pk: &[u8; MLDSA_PK_LEN] = IN_BUF[..MLDSA_PK_LEN].try_into().unwrap();
            let sig: &[u8; MLDSA_SIG_LEN] = IN_BUF[MLDSA_PK_LEN..MLDSA_PK_LEN + MLDSA_SIG_LEN]
                .try_into()
                .unwrap();
            let ctx_start = MLDSA_PK_LEN + MLDSA_SIG_LEN;
            let msg_start = ctx_start + ctx_len;
            let (ctx, message) = (&IN_BUF[ctx_start..msg_start], &IN_BUF[msg_start..]);
            VERIFYING_KEYS.verify(pk, sig, ctx, message)
        }
    };
    clear_in();
    ok as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scalar_reduction_edges() {
        // c = 0 gives d = 1; c = n - 1 gives d = 1; c = n - 2 gives d = n - 1.
        let one = Scalar::ONE;
        assert_eq!(reduce_p384_scalar(&[0u8; P384_WIDE_LEN]), one);
        let mut wide = [0u8; P384_WIDE_LEN];
        wide[8..].copy_from_slice(&P384_N_MINUS_ONE.to_be_bytes());
        assert_eq!(reduce_p384_scalar(&wide), one);
        let n_minus_two = P384_N_MINUS_ONE.wrapping_sub(&U384::ONE);
        wide[8..].copy_from_slice(&n_minus_two.to_be_bytes());
        assert_eq!(reduce_p384_scalar(&wide), -Scalar::ONE);
        // All-ones 448-bit c stays in range.
        let _ = reduce_p384_scalar(&[0xff; P384_WIDE_LEN]);
    }

    #[test]
    fn cached_verifying_keys_match_fresh_verification() {
        let signers: Vec<_> = (0..MAX_VERIFYING_KEYS as u8 + 2)
            .map(|i| {
                let seed = [i; SEED_LEN];
                let sig = mldsa_sign(&seed, &[0; RND_LEN], b"ctx", b"message").unwrap();
                (mldsa_public_key(&seed), sig)
            })
            .collect();
        let mut keys = VerifyingKeys::new();
        // Two rounds over more keys than fit: misses, evictions and re-expansion.
        for (pk, sig) in signers.iter().chain(&signers) {
            // The second call for each key is a hit; so are the rejections after it.
            for _ in 0..2 {
                assert!(keys.verify(pk, sig, b"ctx", b"message"));
            }
            assert!(!keys.verify(pk, sig, b"ctx", b"other"));
            assert!(!keys.verify(pk, sig, b"other", b"message"));
            assert!(keys.0.len() <= MAX_VERIFYING_KEYS);
        }
        // Both keys are cached; each signature still verifies only under its own.
        let [.., (pk_a, sig_a), (pk_b, sig_b)] = &signers[..] else {
            unreachable!()
        };
        for _ in 0..2 {
            assert!(keys.verify(pk_a, sig_a, b"ctx", b"message"));
            assert!(!keys.verify(pk_a, sig_b, b"ctx", b"message"));
            assert!(keys.verify(pk_b, sig_b, b"ctx", b"message"));
            assert!(!keys.verify(pk_b, sig_a, b"ctx", b"message"));
        }
        // A key that differs from a cached one only in its last byte is a different key.
        let mut near = *pk_a;
        near[MLDSA_PK_LEN - 1] ^= 1;
        assert!(!keys.verify(&near, sig_a, b"ctx", b"message"));
        assert!(keys.verify(pk_a, sig_a, b"ctx", b"message"));
        // The most recent key is kept at the front.
        assert_eq!(&keys.0[0].0, pk_a);
    }

    fn hex(value: &str) -> Vec<u8> {
        (0..value.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&value[i..i + 2], 16).unwrap())
            .collect()
    }

    /// Values of `"field": "hex"` within one JSON object text, in order.
    fn fields<'a>(object: &'a str, field: &str) -> Vec<&'a str> {
        let key = format!("\"{field}\": \"");
        object
            .match_indices(&key)
            .map(|(at, _)| {
                let start = at + key.len();
                &object[start..start + object[start..].find('"').unwrap()]
            })
            .collect()
    }

    /// Independent Python vectors (`test/pq-signature-vector.json`): 56-byte reduction edges.
    #[test]
    fn scalar_reduction_matches_independent_vectors() {
        let json = include_str!("../../../test/pq-signature-vector.json");
        let start = json.find("\"scalarReductionEdgeCases\"").unwrap();
        let section = &json[start..start + json[start..].find(']').unwrap()];
        let raws = fields(section, "raw56");
        let scalars = fields(section, "privateScalar");
        let points = fields(section, "publicKey");
        assert_eq!(raws.len(), 7);
        assert_eq!((scalars.len(), points.len()), (7, 7));
        for i in 0..raws.len() {
            let wide: [u8; P384_WIDE_LEN] = hex(raws[i]).try_into().unwrap();
            let scalar = reduce_p384_scalar(&wide);
            assert_eq!(scalar.to_repr().to_vec(), hex(scalars[i]), "case {i}");
            let point = (ProjectivePoint::GENERATOR * scalar).to_affine();
            let mut encoded = vec![0x04];
            encoded.extend_from_slice(&point.x());
            encoded.extend_from_slice(&point.y());
            assert_eq!(encoded, hex(points[i]), "case {i}");
        }
    }

    #[test]
    fn mldsa_roundtrip_with_context() {
        let seed = [7u8; SEED_LEN];
        let pk = mldsa_public_key(&seed);
        let sig = mldsa_sign(&seed, &[0u8; RND_LEN], b"ctx", b"message").unwrap();
        assert!(mldsa_verify(&pk, &sig, b"ctx", b"message"));
        assert!(!mldsa_verify(&pk, &sig, b"", b"message"));
        assert!(!mldsa_verify(&pk, &sig, b"ctx", b"messagf"));
    }
}
