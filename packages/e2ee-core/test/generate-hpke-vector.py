"""Independent RFC 9180 Base 0x647A/0x0001/0x0003 (X-Wing / HKDF-SHA256 / ChaCha20Poly1305)
reference for test vectors.
Requires cryptography>=46 and kyber-py; no production HPKE package or CBOR encoder.
Run: uv run --with cryptography --with kyber-py python test/generate-hpke-vector.py > test/hpke-vector.json
"""
import hashlib
import hmac
import json

from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import ChaCha20Poly1305
from kyber_py.ml_kem import ML_KEM_768

XWING_LABEL = b"\\.//^\\"
SUITE_ID = b"HPKE\x64\x7a\x00\x01\x00\x03"


def extract(salt: bytes, ikm: bytes) -> bytes:
    return hmac.new(salt or bytes(32), ikm, hashlib.sha256).digest()


def expand(prk: bytes, info: bytes, size: int) -> bytes:
    block, output = b"", b""
    for counter in range(1, (size + 31) // 32 + 1):
        block = hmac.new(prk, block + info + bytes([counter]), hashlib.sha256).digest()
        output += block
    return output[:size]


def le(suite: bytes, salt: bytes, label: bytes, ikm: bytes) -> bytes:
    return extract(salt, b"HPKE-v1" + suite + label + ikm)


def lx(suite: bytes, prk: bytes, label: bytes, info: bytes, size: int) -> bytes:
    return expand(prk, size.to_bytes(2, "big") + b"HPKE-v1" + suite + label + info, size)


def xwing_expand(sk_seed: bytes):
    assert len(sk_seed) == 32
    expanded = hashlib.shake_256(sk_seed).digest(96)
    d, z, sk_x = expanded[:32], expanded[32:64], expanded[64:96]
    pk_m, sk_m = ML_KEM_768.key_derive(d + z)
    pk_x = X25519PrivateKey.from_private_bytes(sk_x).public_key().public_bytes_raw()
    return pk_m + pk_x, sk_m, sk_x, pk_x


def xwing_encap(pk: bytes, ekm: bytes):
    assert len(pk) == 1216 and len(ekm) == 64
    pk_m, pk_x = pk[:1184], pk[1184:]
    ek_m, ek_x = ekm[:32], ekm[32:64]
    ss_m, ct_m = ML_KEM_768._encaps_internal(pk_m, ek_m)
    sk_e = X25519PrivateKey.from_private_bytes(ek_x)
    ct_x = sk_e.public_key().public_bytes_raw()
    ss_x = sk_e.exchange(X25519PublicKey.from_public_bytes(pk_x))
    assert ss_x != bytes(32)
    ss = hashlib.sha3_256(ss_m + ss_x + ct_x + pk_x + XWING_LABEL).digest()
    return ss, ct_m + ct_x


def xwing_decap(sk_seed: bytes, enc: bytes) -> bytes:
    assert len(enc) == 1120
    _, sk_m, sk_x, pk_x = xwing_expand(sk_seed)
    ct_m, ct_x = enc[:1088], enc[1088:]
    ss_m = ML_KEM_768.decaps(sk_m, ct_m)
    ss_x = X25519PrivateKey.from_private_bytes(sk_x).exchange(
        X25519PublicKey.from_public_bytes(ct_x)
    )
    assert ss_x != bytes(32)
    return hashlib.sha3_256(ss_m + ss_x + ct_x + pk_x + XWING_LABEL).digest()


def seal(sk_r: bytes, ikm_e: bytes, info: bytes, aad: bytes, plaintext: bytes):
    pk_r, _, _, _ = xwing_expand(sk_r)
    shared, enc = xwing_encap(pk_r, ikm_e)
    assert xwing_decap(sk_r, enc) == shared
    ctx = b"\x00" + le(SUITE_ID, b"", b"psk_id_hash", b"") + le(SUITE_ID, b"", b"info_hash", info)
    secret = le(SUITE_ID, shared, b"secret", b"")
    key = lx(SUITE_ID, secret, b"key", ctx, 32)
    nonce = lx(SUITE_ID, secret, b"base_nonce", ctx, 12)
    ct = ChaCha20Poly1305(key).encrypt(nonce, plaintext, aad)
    assert ChaCha20Poly1305(key).decrypt(nonce, ct, aad) == plaintext
    return pk_r, enc, ct


xwing = {
    "source": "Independent Python kyber-py + cryptography X-Wing (0x647A) / HKDF-SHA256 / ChaCha20Poly1305 Base HPKE",
    "ikmE": (bytes([0x24]) * 64).hex(),
    "skR": (bytes([0x42]) * 32).hex(),
    "info": b"lody-e2ee/hpke-epoch/v2\0".hex(),
    "aad": b"lody-e2ee xwing kat".hex(),
    "pt": (bytes([0x11]) * 32).hex(),
}
xwing.update(
    zip(
        ["pkR", "enc", "ct"],
        (x.hex() for x in seal(*(bytes.fromhex(xwing[k]) for k in ["skR", "ikmE", "info", "aad", "pt"]))),
    )
)

genesis = bytes(range(32))
sender = bytes.fromhex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
recipient = bytes.fromhex("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c")
epoch = 256
# canonical fixed array [bstr32, uint256, bstr32, bstr32]
aad = b"\x84\x58\x20" + genesis + b"\x19\x01\x00\x58\x20" + sender + b"\x58\x20" + recipient
app = {
    "genesis": genesis.hex(),
    "epoch": epoch,
    "sender": sender.hex(),
    "recipient": recipient.hex(),
    "ikmE": (
        "909a9b35d3dc4713a5e72a4da274b55d3d3821a37e5d099e74a647db583a904b"
        "5c4d3e2f1a0b9c8d7e6f5a4b3c2d1e0f988776655443322110ffeeddccbbaa99"
    ),
    "skR": "8057991eef8f1f1af18f4a9491d16a1ce333f695d4db8e38da75975c4478e0fb",
    "info": b"lody-e2ee/hpke-epoch/v2\0".hex(),
    "aad": aad.hex(),
    "pt": bytes(range(32, 64)).hex(),
}
app.update(
    zip(
        ["pkR", "enc", "ct"],
        (x.hex() for x in seal(*(bytes.fromhex(app[k]) for k in ["skR", "ikmE", "info", "aad", "pt"]))),
    )
)
print(json.dumps({"xwing": xwing, "epoch": app}, indent=2))
