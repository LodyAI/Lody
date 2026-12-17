//! Fixed RFC 9180 Base HPKE (X-Wing 0x647A / HKDF-SHA256 / ChaCha20Poly1305)
//! for `@lody/e2ee-core`, rejecting non-contributory X25519 inputs.
//!
//! No wasm-bindgen: the host writes inputs into the buffer returned by `input`,
//! invokes `pk_ok`, `derive_pk`, `seal` or `open`, reads results from `output`,
//! and calls `wipe` (also performed internally on all temporary secret material).

use core::convert::Infallible;
use hpke::{
    aead::{AeadTag, ChaCha20Poly1305},
    inout::InOutBuf,
    kdf::HkdfSha256,
    kem::XWingRejectNonContrib,
    rand_core::{TryCryptoRng, TryRng},
    Deserializable, Kem as KemTrait, OpModeR, OpModeS, Serializable,
    single_shot_open_inout_detached, single_shot_seal_inout_detached_with_rng,
};
use zeroize::{Zeroize, Zeroizing};

const SEED_LEN: usize = 32;
const PK_LEN: usize = 1216;
const ENC_LEN: usize = 1120;
const PT_LEN: usize = 32;
const TAG_LEN: usize = 16;
const CT_LEN: usize = PT_LEN + TAG_LEN; // 48
const EKM_LEN: usize = 64;
const MAX_INFO_LEN: usize = 256;
const MAX_AAD_LEN: usize = 4096;

/// Five canonical low-order Montgomery u-coordinates (with canonical < 2^255 - 19 check).
const LOW_ORDER_X25519: [[u8; 32]; 5] = [
    [0u8; 32],
    [
        1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0,
    ],
    [
        0xe0, 0xeb, 0x7a, 0x7c, 0x3b, 0x41, 0xb8, 0xae, 0x16, 0x56, 0xe3, 0xfa, 0xf1, 0x9f, 0xc4,
        0x6a, 0xda, 0x09, 0x8d, 0xeb, 0x9c, 0x32, 0xb1, 0xfd, 0x86, 0x62, 0x05, 0x16, 0x5f, 0x49,
        0xb8, 0x00,
    ],
    [
        0x5f, 0x9c, 0x95, 0xbc, 0xa3, 0x50, 0x8c, 0x24, 0xb1, 0xd0, 0xb1, 0x55, 0x9c, 0x83, 0xef,
        0x5b, 0x04, 0x44, 0x5c, 0xc4, 0x58, 0x1c, 0x8e, 0x86, 0xd8, 0x22, 0x4e, 0xdd, 0xd0, 0x9f,
        0x11, 0x57,
    ],
    [
        0xec, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
        0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
        0xff, 0x7f,
    ],
];

/// Canonical X25519 u-coordinate (< 2^255 - 19) and not one of the low-order points.
fn x25519_pk_valid(bytes: &[u8; 32]) -> bool {
    if (bytes[31] & 0x80) != 0 {
        return false;
    }
    // Check < 2^255 - 19: only values >= 0x7f..ffed are invalid.
    let top_all_ff = bytes[31] == 0x7f && bytes[1..31].iter().all(|&b| b == 0xff);
    if top_all_ff && bytes[0] >= 0xed {
        return false;
    }
    !LOW_ORDER_X25519.iter().any(|p| p == bytes)
}

/// Validates X-Wing encapsulation key: FIPS 203 ML-KEM-768 modulus check + canonical non-low-order X25519.
pub fn parse_public_key(bytes: &[u8]) -> Option<<XWingRejectNonContrib as KemTrait>::PublicKey> {
    if bytes.len() != PK_LEN {
        return None;
    }
    let x_part: &[u8; 32] = bytes[1184..1216].try_into().ok()?;
    if !x25519_pk_valid(x_part) {
        return None;
    }
    <XWingRejectNonContrib as KemTrait>::PublicKey::from_bytes(bytes).ok()
}

struct FixedSeedRng {
    bytes: Zeroizing<[u8; EKM_LEN]>,
    offset: usize,
}

impl Drop for FixedSeedRng {
    fn drop(&mut self) {
        self.offset = 0;
    }
}

impl TryRng for FixedSeedRng {
    type Error = Infallible;

    fn try_next_u32(&mut self) -> Result<u32, Infallible> {
        let mut buf = [0u8; 4];
        self.try_fill_bytes(&mut buf)?;
        Ok(u32::from_le_bytes(buf))
    }

    fn try_next_u64(&mut self) -> Result<u64, Infallible> {
        let mut buf = [0u8; 8];
        self.try_fill_bytes(&mut buf)?;
        Ok(u64::from_le_bytes(buf))
    }

    fn try_fill_bytes(&mut self, dst: &mut [u8]) -> Result<(), Infallible> {
        assert!(self.offset + dst.len() <= self.bytes.len());
        dst.copy_from_slice(&self.bytes[self.offset..self.offset + dst.len()]);
        self.offset += dst.len();
        Ok(())
    }
}

impl TryCryptoRng for FixedSeedRng {}

pub fn derive_pk_bytes(seed: &[u8; SEED_LEN]) -> Option<[u8; PK_LEN]> {
    let sk = <XWingRejectNonContrib as KemTrait>::PrivateKey::from_bytes(seed).ok()?;
    let pk = XWingRejectNonContrib::sk_to_pk(&sk);
    let mut out = [0u8; PK_LEN];
    pk.write_exact(&mut out);
    // Sanity-verify canonical non-low-order X25519 half.
    if parse_public_key(&out).is_none() {
        out.zeroize();
        return None;
    }
    Some(out)
}

pub fn seal_epoch_key(
    pk_bytes: &[u8; PK_LEN],
    ekm: &[u8; EKM_LEN],
    info: &[u8],
    aad: &[u8],
    plaintext: &[u8; PT_LEN],
) -> Option<[u8; ENC_LEN + CT_LEN]> {
    if info.len() > MAX_INFO_LEN || aad.len() > MAX_AAD_LEN {
        return None;
    }
    let pk = parse_public_key(pk_bytes)?;
    let mut rng = FixedSeedRng {
        bytes: Zeroizing::new(*ekm),
        offset: 0,
    };
    let mut pt = Zeroizing::new(*plaintext);
    let res = single_shot_seal_inout_detached_with_rng::<
        ChaCha20Poly1305,
        HkdfSha256,
        XWingRejectNonContrib,
    >(
        &OpModeS::Base,
        &pk,
        info,
        InOutBuf::from(&mut pt[..]),
        aad,
        &mut rng,
    );
    let consumed = rng.offset;
    drop(rng);
    let (enc, tag) = match res {
        Ok(v) if consumed == EKM_LEN => v,
        _ => {
            return None;
        }
    };
    let mut out = [0u8; ENC_LEN + CT_LEN];
    enc.write_exact(&mut out[..ENC_LEN]);
    out[ENC_LEN..ENC_LEN + PT_LEN].copy_from_slice(&pt[..]);
    tag.write_exact(&mut out[ENC_LEN + PT_LEN..]);
    Some(out)
}

pub fn open_epoch_key(
    seed: &[u8; SEED_LEN],
    enc_bytes: &[u8; ENC_LEN],
    info: &[u8],
    aad: &[u8],
    ct_bytes: &[u8; CT_LEN],
) -> Option<Zeroizing<[u8; PT_LEN]>> {
    if info.len() > MAX_INFO_LEN || aad.len() > MAX_AAD_LEN {
        return None;
    }
    let sk = <XWingRejectNonContrib as KemTrait>::PrivateKey::from_bytes(seed).ok()?;
    let enc = <XWingRejectNonContrib as KemTrait>::EncappedKey::from_bytes(enc_bytes).ok()?;
    let tag = AeadTag::<ChaCha20Poly1305>::from_bytes(&ct_bytes[PT_LEN..]).ok()?;
    let mut pt = Zeroizing::new([0u8; PT_LEN]);
    pt.copy_from_slice(&ct_bytes[..PT_LEN]);
    let res = single_shot_open_inout_detached::<
        ChaCha20Poly1305,
        HkdfSha256,
        XWingRejectNonContrib,
    >(
        &OpModeR::Base,
        &sk,
        &enc,
        info,
        InOutBuf::from(&mut pt[..]),
        aad,
        &tag,
    );
    drop(sk);
    if res.is_err() {
        return None;
    }
    Some(pt)
}

static mut IN_BUF: Vec<u8> = Vec::new();
static mut OUT_BUF: Vec<u8> = Vec::new();

#[no_mangle]
pub extern "C" fn xwing_input(len: usize) -> *mut u8 {
    #[allow(static_mut_refs)]
    unsafe {
        IN_BUF.zeroize();
        IN_BUF.clear();
        IN_BUF.resize(len, 0);
        IN_BUF.as_mut_ptr()
    }
}

#[no_mangle]
pub extern "C" fn xwing_output_ptr() -> *const u8 {
    #[allow(static_mut_refs)]
    unsafe {
        OUT_BUF.as_ptr()
    }
}

/// Bytes of shadow stack cleared by `xwing_wipe`. The wasm32 stack is 1 MiB;
/// X-Wing + ML-KEM-768 + HPKE frames sit well within 320 KiB.
const STACK_WIPE_BYTES: usize = 320 * 1024;

/// Overwrites the shadow stack region used by X-Wing / HPKE operations:
/// expanded ML-KEM decapsulation keys, X25519 scalars, shared secrets,
/// HPKE key-schedule intermediates and by-value returns left in dead frames
/// are not reachable by `Zeroize` on their owners.
#[inline(never)]
fn wipe_stack() {
    let mut scratch = [0u8; STACK_WIPE_BYTES];
    core::hint::black_box(&mut scratch);
    scratch.zeroize();
    core::hint::black_box(&scratch);
}

#[no_mangle]
pub extern "C" fn xwing_wipe() {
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

fn write_out(data: &[u8]) {
    #[allow(static_mut_refs)]
    unsafe {
        OUT_BUF.zeroize();
        OUT_BUF.clear();
        OUT_BUF.extend_from_slice(data);
    }
}

/// Input: pk(1216). Returns 1 if valid X-Wing encapsulation key.
#[no_mangle]
pub extern "C" fn xwing_pk_ok() -> u32 {
    #[allow(static_mut_refs)]
    let ok = unsafe { parse_public_key(&IN_BUF).is_some() };
    clear_in();
    ok as u32
}

/// Input: seed(32). Output: pk(1216). Returns 1 on success.
#[no_mangle]
pub extern "C" fn xwing_derive_pk() -> u32 {
    #[allow(static_mut_refs)]
    let res = unsafe {
        IN_BUF
            .as_slice()
            .try_into()
            .ok()
            .and_then(|seed: &[u8; SEED_LEN]| derive_pk_bytes(seed))
    };
    clear_in();
    match res {
        Some(pk) => {
            write_out(&pk);
            1
        }
        None => 0,
    }
}

/// Input: pk(1216) || ekm(64) || pt(32) || info(info_len) || aad(aad_len).
/// Output: enc(1120) || ct(48). Returns 1 on success.
#[no_mangle]
pub extern "C" fn xwing_seal(info_len: usize, aad_len: usize) -> u32 {
    let expected = PK_LEN + EKM_LEN + PT_LEN + info_len + aad_len;
    #[allow(static_mut_refs)]
    let res = unsafe {
        if IN_BUF.len() != expected {
            None
        } else {
            let pk: &[u8; PK_LEN] = IN_BUF[0..PK_LEN].try_into().unwrap();
            let ekm: &[u8; EKM_LEN] = IN_BUF[PK_LEN..PK_LEN + EKM_LEN].try_into().unwrap();
            let pt: &[u8; PT_LEN] = IN_BUF[PK_LEN + EKM_LEN..PK_LEN + EKM_LEN + PT_LEN]
                .try_into()
                .unwrap();
            let info_start = PK_LEN + EKM_LEN + PT_LEN;
            let aad_start = info_start + info_len;
            seal_epoch_key(
                pk,
                ekm,
                &IN_BUF[info_start..aad_start],
                &IN_BUF[aad_start..],
                pt,
            )
        }
    };
    clear_in();
    match res {
        Some(mut sealed) => {
            write_out(&sealed);
            sealed.zeroize();
            1
        }
        None => 0,
    }
}

/// Input: seed(32) || enc(1120) || ct(48) || info(info_len) || aad(aad_len).
/// Output: pt(32). Returns 1 on success.
#[no_mangle]
pub extern "C" fn xwing_open(info_len: usize, aad_len: usize) -> u32 {
    let expected = SEED_LEN + ENC_LEN + CT_LEN + info_len + aad_len;
    #[allow(static_mut_refs)]
    let res = unsafe {
        if IN_BUF.len() != expected {
            None
        } else {
            let seed: &[u8; SEED_LEN] = IN_BUF[0..SEED_LEN].try_into().unwrap();
            let enc: &[u8; ENC_LEN] = IN_BUF[SEED_LEN..SEED_LEN + ENC_LEN].try_into().unwrap();
            let ct: &[u8; CT_LEN] = IN_BUF[SEED_LEN + ENC_LEN..SEED_LEN + ENC_LEN + CT_LEN]
                .try_into()
                .unwrap();
            let info_start = SEED_LEN + ENC_LEN + CT_LEN;
            let aad_start = info_start + info_len;
            open_epoch_key(
                seed,
                enc,
                &IN_BUF[info_start..aad_start],
                &IN_BUF[aad_start..],
                ct,
            )
        }
    };
    clear_in();
    match res {
        Some(pt) => {
            write_out(&pt[..]);
            drop(pt);
            1
        }
        None => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_and_rejections() {
        let seed = [0x42u8; SEED_LEN];
        let ekm = [0x24u8; EKM_LEN];
        let pt = [0x11u8; PT_LEN];
        let info = b"lody-e2ee/hpke-epoch/v2\0";
        let aad = b"test-aad";

        let pk = derive_pk_bytes(&seed).expect("derive pk");
        assert!(parse_public_key(&pk).is_some());

        let sealed = seal_epoch_key(&pk, &ekm, info, aad, &pt).expect("seal");
        let enc: &[u8; ENC_LEN] = sealed[..ENC_LEN].try_into().unwrap();
        let ct: &[u8; CT_LEN] = sealed[ENC_LEN..].try_into().unwrap();

        let opened = open_epoch_key(&seed, enc, info, aad, ct).expect("open");
        assert_eq!(&*opened, &pt);

        // Wrong AAD or info must fail
        assert!(open_epoch_key(&seed, enc, info, b"wrong-aad", ct).is_none());
        assert!(open_epoch_key(&seed, enc, b"wrong-info", aad, ct).is_none());

        // Non-contributory X25519 encapped key must fail
        let mut bad_enc = *enc;
        bad_enc[1088..].fill(0);
        assert!(open_epoch_key(&seed, &bad_enc, info, aad, ct).is_none());

        // Low-order X25519 pk must fail
        let mut bad_pk = pk;
        bad_pk[1184..].fill(0);
        assert!(parse_public_key(&bad_pk).is_none());
        assert!(seal_epoch_key(&bad_pk, &ekm, info, aad, &pt).is_none());

        // Out-of-range ML-KEM modulus (>= 3329) in pk must fail
        let mut bad_mod_pk = pk;
        bad_mod_pk[0] = 0xff;
        bad_mod_pk[1] = 0x0f; // 4095 >= 3329
        assert!(parse_public_key(&bad_mod_pk).is_none());
    }
}
