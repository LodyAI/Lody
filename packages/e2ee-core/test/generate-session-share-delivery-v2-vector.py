"""Independent Python reference for specs/e2ee/formats-v1.md §19.3
(Session-Share Delivery v2: X-Wing sealed-box envelope + AAD binding).
Requires cryptography>=46 and kyber-py; no production HPKE package.
Run: uv run --with cryptography --with kyber-py python test/generate-session-share-delivery-v2-vector.py > test/session-share-delivery-v2-vector.json
"""
import hashlib
import hmac
import json

from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import ChaCha20Poly1305
from kyber_py.ml_kem import ML_KEM_768

XWING_LABEL = b"\\.//^\\"
SUITE_ID = b"HPKE\x64\x7a\x00\x01\x00\x03"
INFO_V2 = b"lody-share-delivery/v2\x00"
ZERO_NONCE = bytes(12)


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


def hpke_seal(sk_r: bytes, ekm: bytes, info: bytes, aad: bytes, plaintext: bytes):
    pk_r, _, _, _ = xwing_expand(sk_r)
    shared, enc = xwing_encap(pk_r, ekm)
    assert xwing_decap(sk_r, enc) == shared
    ctx = b"\x00" + le(SUITE_ID, b"", b"psk_id_hash", b"") + le(SUITE_ID, b"", b"info_hash", info)
    secret = le(SUITE_ID, shared, b"secret", b"")
    key = lx(SUITE_ID, secret, b"key", ctx, 32)
    nonce = lx(SUITE_ID, secret, b"base_nonce", ctx, 12)
    ct = ChaCha20Poly1305(key).encrypt(nonce, plaintext, aad)
    assert ChaCha20Poly1305(key).decrypt(nonce, ct, aad) == plaintext
    return pk_r, enc, ct


def seal_xwing_box(sk_r: bytes, ekm: bytes, cek: bytes, info: bytes, aad: bytes, plaintext: bytes):
    assert len(cek) == 32
    pk_r, enc, wrapped_key = hpke_seal(sk_r, ekm, info, aad, cek)
    assert len(enc) == 1120 and len(wrapped_key) == 48
    ciphertext = ChaCha20Poly1305(cek).encrypt(ZERO_NONCE, plaintext, aad)
    assert ChaCha20Poly1305(cek).decrypt(ZERO_NONCE, ciphertext, aad) == plaintext
    sealed = enc + wrapped_key + ciphertext
    return pk_r, sealed


def make_aad(share_request_id: str, origin: str) -> bytes:
    return json.dumps(
        ["lody-share-delivery-v2", share_request_id, origin],
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")


def build_valid_case(
    name: str,
    sk_r: bytes,
    ekm: bytes,
    cek: bytes,
    share_request_id: str,
    caller_retry_request_id: str,
    origin: str,
    secret: str,
):
    assert share_request_id != caller_retry_request_id
    assert len(secret) == 64
    aad = make_aad(share_request_id, origin)
    pk_r, sealed = seal_xwing_box(sk_r, ekm, cek, INFO_V2, aad, secret.encode("utf-8"))
    assert len(pk_r) == 1216 and len(sealed) == 1248
    return {
        "name": name,
        "shareRequestId": share_request_id,
        "callerRetryRequestId": caller_retry_request_id,
        "origin": origin,
        "secret": secret,
        "xwingSeed": sk_r.hex(),
        "xwingPublicKey": pk_r.hex(),
        "aadUtf8": aad.decode("utf-8"),
        "aadHex": aad.hex(),
        "envelope": {
            "version": 2,
            "origin": origin,
            "sealed": sealed.hex(),
        },
    }


primary = build_valid_case(
    name="distinct-share-request-id-and-retry-request-id",
    sk_r=bytes([0x41]) * 32,
    ekm=bytes([0x23]) * 64,
    cek=bytes([0x55]) * 32,
    share_request_id="share_req_server_01",
    caller_retry_request_id="retry_idemp_client_99",
    origin="https://app.lody.ai",
    secret="0123456789abcdef" * 4,
)

secondary = build_valid_case(
    name="path-origin-with-distinct-ids",
    sk_r=bytes([0x77]) * 32,
    ekm=bytes([0x88]) * 64,
    cek=bytes([0x99]) * 32,
    share_request_id="rec_srv_02",
    caller_retry_request_id="client_req_02",
    origin="https://share.lody.ai/s/team-1",
    secret="fedcba9876543210" * 4,
)

primary_sealed = bytearray(bytes.fromhex(primary["envelope"]["sealed"]))
primary_sealed[-1] ^= 0x01

_, wrong_info_sealed = seal_xwing_box(
    bytes.fromhex(primary["xwingSeed"]),
    bytes([0x24]) * 64,
    bytes([0x56]) * 32,
    b"lody-share-delivery/v1\x00",
    bytes.fromhex(primary["aadHex"]),
    primary["secret"].encode("utf-8"),
)

_, bad_secret_sealed = seal_xwing_box(
    bytes.fromhex(primary["xwingSeed"]),
    bytes([0x25]) * 64,
    bytes([0x57]) * 32,
    INFO_V2,
    bytes.fromhex(primary["aadHex"]),
    b"Z" * 64,
)

output = {
    "source": "Independent Python reference for specs/e2ee/formats-v1.md §19.3 (Session-Share Delivery v2)",
    "hpkeInfo": "lody-share-delivery/v2\u0000",
    "validCases": [primary, secondary],
    "invalidCases": [
        {
            "name": "wrong-request-id-caller-retry-id",
            "reason": "Decrypting with callerRetryRequestId instead of shareRequestId fails AAD authentication",
            "xwingSeed": primary["xwingSeed"],
            "xwingPublicKey": primary["xwingPublicKey"],
            "decryptRequestId": primary["callerRetryRequestId"],
            "envelope": primary["envelope"],
        },
        {
            "name": "tampered-origin",
            "reason": "Changing envelope.origin invalidates AAD binding",
            "xwingSeed": primary["xwingSeed"],
            "xwingPublicKey": primary["xwingPublicKey"],
            "decryptRequestId": primary["shareRequestId"],
            "envelope": {
                "version": 2,
                "origin": "https://evil.example",
                "sealed": primary["envelope"]["sealed"],
            },
        },
        {
            "name": "tampered-sealed-tag-bit",
            "reason": "Flipping 1 bit in sealed ciphertext/tag fails AEAD decryption",
            "xwingSeed": primary["xwingSeed"],
            "xwingPublicKey": primary["xwingPublicKey"],
            "decryptRequestId": primary["shareRequestId"],
            "envelope": {
                "version": 2,
                "origin": primary["origin"],
                "sealed": bytes(primary_sealed).hex(),
            },
        },
        {
            "name": "wrong-hpke-info",
            "reason": "Box sealed with retired lody-share-delivery/v1\\0 info fails under v2 info",
            "xwingSeed": primary["xwingSeed"],
            "xwingPublicKey": primary["xwingPublicKey"],
            "decryptRequestId": primary["shareRequestId"],
            "envelope": {
                "version": 2,
                "origin": primary["origin"],
                "sealed": wrong_info_sealed.hex(),
            },
        },
        {
            "name": "non-hex-secret-plaintext",
            "reason": "Valid sealed box carrying non-64-lowercase-hex secret fails reader secret validation",
            "xwingSeed": primary["xwingSeed"],
            "xwingPublicKey": primary["xwingPublicKey"],
            "decryptRequestId": primary["shareRequestId"],
            "envelope": {
                "version": 2,
                "origin": primary["origin"],
                "sealed": bad_secret_sealed.hex(),
            },
        },
    ],
}

print(json.dumps(output, indent=2))
