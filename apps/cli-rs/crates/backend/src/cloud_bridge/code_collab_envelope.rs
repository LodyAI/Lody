//! Owner-session AES-256-GCM envelope codec (`code-collab-v2-content-envelope`)
//! matching `lody-client/src/streams_remote_rpc.rs::OwnerCipher` and TS
//! `packages/loro-streams-rpc/src/machine-rpc-server.ts`.

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use lody_ports::{PortError, PortErrorKind, PortResult};
use loro_e2ee::clock::random_bytes;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

#[rustfmt::skip]
const SBOX: [u8; 256] = [
    0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
    0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
    0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
    0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
    0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
    0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
    0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
    0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
    0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
    0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
    0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
    0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
    0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
    0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
    0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
    0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16,
];

fn xtime(x: u8) -> u8 {
    (x << 1) ^ (((x >> 7) & 1) * 0x1b)
}

fn aes256_expand_key(key: &[u8; 32]) -> Zeroizing<[u32; 60]> {
    const RCON: [u32; 8] = [
        0x0100_0000,
        0x0200_0000,
        0x0400_0000,
        0x0800_0000,
        0x1000_0000,
        0x2000_0000,
        0x4000_0000,
        0x8000_0000,
    ];
    let mut w = Zeroizing::new([0u32; 60]);
    for (dst, chunk) in w[..8].iter_mut().zip(key.as_chunks::<4>().0) {
        *dst = u32::from_be_bytes(*chunk);
    }
    let sub_word = |v: u32| -> u32 {
        let b = v.to_be_bytes();
        u32::from_be_bytes([
            SBOX[b[0] as usize],
            SBOX[b[1] as usize],
            SBOX[b[2] as usize],
            SBOX[b[3] as usize],
        ])
    };
    for i in 8..60 {
        let mut temp = w[i - 1];
        if i % 8 == 0 {
            temp = sub_word(temp.rotate_left(8)) ^ RCON[(i / 8) - 1];
        } else if i % 8 == 4 {
            temp = sub_word(temp);
        }
        w[i] = w[i - 8] ^ temp;
    }
    w
}

fn aes256_encrypt_block(rk: &[u32; 60], block: &[u8; 16]) -> [u8; 16] {
    let mut s = *block;
    let add_round_key = |state: &mut [u8; 16], round: usize| {
        for c in 0..4 {
            let kb = rk[round * 4 + c].to_be_bytes();
            for r in 0..4 {
                state[c * 4 + r] ^= kb[r];
            }
        }
    };
    add_round_key(&mut s, 0);
    for round in 1..=14 {
        for b in &mut s {
            *b = SBOX[*b as usize];
        }
        // ShiftRows (column-major layout: index = col*4 + row)
        s.swap(1, 5);
        s.swap(5, 9);
        s.swap(9, 13);
        s.swap(2, 10);
        s.swap(6, 14);
        s.swap(15, 11);
        s.swap(11, 7);
        s.swap(7, 3);
        if round < 14 {
            for c in 0..4 {
                let i = c * 4;
                let [a0, a1, a2, a3] = [s[i], s[i + 1], s[i + 2], s[i + 3]];
                let t = a0 ^ a1 ^ a2 ^ a3;
                s[i] = a0 ^ t ^ xtime(a0 ^ a1);
                s[i + 1] = a1 ^ t ^ xtime(a1 ^ a2);
                s[i + 2] = a2 ^ t ^ xtime(a2 ^ a3);
                s[i + 3] = a3 ^ t ^ xtime(a3 ^ a0);
            }
        }
        add_round_key(&mut s, round);
    }
    s
}

fn gf128_mul(x: u128, y: u128) -> u128 {
    // NIST SP 800-38D Algorithm 1 (bit-level right shift in GF(2^128) big-endian convention)
    let mut z = 0u128;
    let mut v = y;
    for i in 0..128 {
        if (x >> (127 - i)) & 1 == 1 {
            z ^= v;
        }
        let lsb = v & 1;
        v >>= 1;
        if lsb == 1 {
            v ^= 0xe100_0000_0000_0000_0000_0000_0000_0000;
        }
    }
    z
}

fn ghash_update(h: u128, acc: &mut u128, data: &[u8]) {
    let (blocks, rem) = data.as_chunks::<16>();
    for blk in blocks {
        *acc = gf128_mul(*acc ^ u128::from_be_bytes(*blk), h);
    }
    if !rem.is_empty() {
        let mut arr = [0u8; 16];
        arr[..rem.len()].copy_from_slice(rem);
        *acc = gf128_mul(*acc ^ u128::from_be_bytes(arr), h);
    }
}

fn gcm_j0(iv: &[u8; 12]) -> [u8; 16] {
    let mut j0 = [0u8; 16];
    j0[..12].copy_from_slice(iv);
    j0[15] = 1;
    j0
}

fn gcm_gctr(rk: &[u32; 60], icb: &[u8; 16], data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len());
    let mut cb = *icb;
    for chunk in data.chunks(16) {
        let mask = aes256_encrypt_block(rk, &cb);
        for (&p, &m) in chunk.iter().zip(mask.iter()) {
            out.push(p ^ m);
        }
        let next = u32::from_be_bytes([cb[12], cb[13], cb[14], cb[15]]).wrapping_add(1);
        cb[12..16].copy_from_slice(&next.to_be_bytes());
    }
    out
}

fn gcm_tag(rk: &[u32; 60], h: u128, j0: &[u8; 16], aad: &[u8], ct: &[u8]) -> [u8; 16] {
    let mut s = 0u128;
    ghash_update(h, &mut s, aad);
    ghash_update(h, &mut s, ct);
    let mut len_block = [0u8; 16];
    len_block[..8].copy_from_slice(&((aad.len() as u64) * 8).to_be_bytes());
    len_block[8..16].copy_from_slice(&((ct.len() as u64) * 8).to_be_bytes());
    ghash_update(h, &mut s, &len_block);
    let e_j0 = u128::from_be_bytes(aes256_encrypt_block(rk, j0));
    (s ^ e_j0).to_be_bytes()
}

fn aes256_gcm_encrypt(key: &[u8; 32], iv: &[u8; 12], aad: &[u8], plaintext: &[u8]) -> Vec<u8> {
    let rk = aes256_expand_key(key);
    let h = u128::from_be_bytes(aes256_encrypt_block(&rk, &[0u8; 16]));
    let j0 = gcm_j0(iv);
    let mut icb = j0;
    icb[15] = 2;
    let mut out = gcm_gctr(&rk, &icb, plaintext);
    let tag = gcm_tag(&rk, h, &j0, aad, &out);
    out.extend_from_slice(&tag);
    out
}

fn aes256_gcm_decrypt(
    key: &[u8; 32],
    iv: &[u8; 12],
    aad: &[u8],
    ciphertext_and_tag: &[u8],
) -> Option<Vec<u8>> {
    if ciphertext_and_tag.len() < 16 {
        return None;
    }
    let split = ciphertext_and_tag.len() - 16;
    let (ct, tag) = ciphertext_and_tag.split_at(split);
    let rk = aes256_expand_key(key);
    let h = u128::from_be_bytes(aes256_encrypt_block(&rk, &[0u8; 16]));
    let j0 = gcm_j0(iv);
    let expected = gcm_tag(&rk, h, &j0, aad, ct);
    let mut diff = 0u8;
    for (a, b) in expected.iter().zip(tag.iter()) {
        diff |= a ^ b;
    }
    if diff != 0 {
        return None;
    }
    let mut icb = j0;
    icb[15] = 2;
    Some(gcm_gctr(&rk, &icb, ct))
}

/// Session-owner envelope codec matching `lody-client/src/streams_remote_rpc.rs::OwnerCipher`.
pub(super) struct OwnerEnvelopeCipher {
    owner: String,
    key_id: String,
    aad: Vec<u8>,
    key: Zeroizing<[u8; 32]>,
}

impl OwnerEnvelopeCipher {
    pub(super) fn new(owner: &str) -> PortResult<Self> {
        let trimmed = owner.trim();
        if trimmed.is_empty() {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "remote_rpc_authority_invalid",
            ));
        }
        let derive = |label: &str| {
            Sha256::digest(format!(
                "lody-code-collab-v2-bootstrap-content-{label}-v1\0lody-code-collab-v2-bootstrap-salt-v1\0{trimmed}"
            ))
        };
        let key_id = format!("ccv2:{}", &hex::encode(derive("key-id"))[..24]);
        let aad = format!("lody-code-collab-v2-machine-rpc-payload-v1\0{trimmed}\0{key_id}\x001")
            .into_bytes();
        let mut key = Zeroizing::new([0u8; 32]);
        key.copy_from_slice(&derive("key"));
        Ok(Self {
            owner: trimmed.to_string(),
            key_id,
            aad,
            key,
        })
    }

    pub(super) fn owner(&self) -> &str {
        &self.owner
    }

    pub(super) fn open(&self, envelope: &Value) -> PortResult<Value> {
        if envelope["type"] != "code-collab-v2-content-envelope"
            || envelope["algorithm"] != "AES-256-GCM"
            || envelope["keyVersion"] != 1
            || envelope["keyId"] != self.key_id
            || envelope["ownerSessionId"] != self.owner
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "remote_rpc_authority_invalid",
            ));
        }
        let decode =
            |field: &str| {
                B64.decode(envelope[field].as_str().ok_or_else(|| {
                    PortError::new(PortErrorKind::InvalidInput, "invalid_envelope")
                })?)
                .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "invalid_envelope"))
            };
        let iv: [u8; 12] = decode("iv")?
            .try_into()
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "invalid_envelope"))?;
        let ct = decode("ciphertext")?;
        let pt = Zeroizing::new(
            aes256_gcm_decrypt(&self.key, &iv, &self.aad, &ct).ok_or_else(|| {
                PortError::new(PortErrorKind::Forbidden, "remote_rpc_authority_invalid")
            })?,
        );
        serde_json::from_slice(&pt)
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "invalid_envelope"))
    }

    pub(super) fn seal(&self, value: &Value) -> PortResult<Value> {
        let iv = random_bytes::<12>().map_err(|err| {
            PortError::new(
                PortErrorKind::Internal,
                format!("envelope rng failed: {err}"),
            )
        })?;
        let bytes = Zeroizing::new(
            serde_json::to_vec(value)
                .map_err(|_| PortError::new(PortErrorKind::Internal, "invalid_envelope"))?,
        );
        let ct = aes256_gcm_encrypt(&self.key, &iv, &self.aad, &bytes);
        Ok(json!({
            "type": "code-collab-v2-content-envelope",
            "algorithm": "AES-256-GCM",
            "keyVersion": 1,
            "ownerSessionId": self.owner,
            "keyId": self.key_id,
            "iv": B64.encode(*iv),
            "ciphertext": B64.encode(ct),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::{OwnerEnvelopeCipher, aes256_gcm_decrypt, aes256_gcm_encrypt};
    use serde_json::json;

    #[test]
    fn nist_sp800_38d_aes256_gcm_test_vectors() {
        // Test Case 14: 256-bit zero key, 96-bit zero IV, single zero block plaintext.
        let key = [0u8; 32];
        let iv = [0u8; 12];
        let pt = [0u8; 16];
        let ct = aes256_gcm_encrypt(&key, &iv, &[], &pt);
        assert_eq!(hex::encode(&ct[..16]), "cea7403d4d606b6e074ec5d3baf39d18");
        assert_eq!(hex::encode(&ct[16..]), "d0d1c8a799996bf0265b98b5d48ab919");
        assert_eq!(aes256_gcm_decrypt(&key, &iv, &[], &ct).unwrap(), pt);

        // Test Case 16: non-trivial key, IV, plaintext, and AAD.
        let key16: [u8; 32] =
            hex::decode("feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308")
                .unwrap()
                .try_into()
                .unwrap();
        let iv16: [u8; 12] = hex::decode("cafebabefacedbaddecaf888")
            .unwrap()
            .try_into()
            .unwrap();
        let pt16 = hex::decode("d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39")
            .unwrap();
        let aad16 = hex::decode("feedfacedeadbeeffeedfacedeadbeefabaddad2").unwrap();
        let ct16 = aes256_gcm_encrypt(&key16, &iv16, &aad16, &pt16);
        assert_eq!(
            hex::encode(&ct16[..pt16.len()]),
            "522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662"
        );
        assert_eq!(
            hex::encode(&ct16[pt16.len()..]),
            "76fc6ece0f4e1768cddf8853bb2d551b"
        );
        let mut tampered = ct16.clone();
        tampered[0] ^= 1;
        assert!(aes256_gcm_decrypt(&key16, &iv16, &aad16, &tampered).is_none());
        assert_eq!(
            aes256_gcm_decrypt(&key16, &iv16, &aad16, &ct16).unwrap(),
            pt16
        );
    }

    #[test]
    fn owner_envelope_roundtrip_and_owner_binding() {
        let alice = OwnerEnvelopeCipher::new("sess-alice").unwrap();
        let bob = OwnerEnvelopeCipher::new("sess-bob").unwrap();
        let env = alice
            .seal(&json!({"sessionId":"sess-alice","path":"a.rs"}))
            .unwrap();
        assert_eq!(alice.open(&env).unwrap()["path"], "a.rs");
        assert!(bob.open(&env).is_err());
    }
}
