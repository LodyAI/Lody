"""Independent Python reference for Lody E2EE epoch-env/v3, key-installed/v2, and epoch-staging-request/v2 vectors (§13, §15).

Implements specs/e2ee/formats-v1.md §13 and §15:
  - Epoch-key envelope v3 (X-Wing HPKE Base 0x647A + lody-e2ee/epoch-env/v3\\0 P-384 low-S)
  - Installation report v2 (lody-e2ee/key-installed/v2\\0, both envelope source=0 and history source=1)
  - Epoch staging request v2 (lody-e2ee/epoch-staging-request/v2\\0, stage with tag 12 record and delete)

No TypeScript or Rust production code from this repository is used here.

Pinned dependencies:
  - cryptography==51.0.1
  - dilithium-py==1.5.1
  - kyber-py==1.2.0
  - pynacl==1.6.2

Run (from packages/e2ee-core/):
  uv run --with cryptography==51.0.1 --with dilithium-py==1.5.1 --with kyber-py==1.2.0 --with pynacl==1.6.2 \\
    python test/generate-epoch-envelope-v3-vector.py > test/epoch-envelope-v3-vector.json
"""

from __future__ import annotations

import hashlib
import hmac
import importlib.metadata
import json
import struct

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, ed25519, mldsa, utils
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import ChaCha20Poly1305
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from dilithium_py.ml_dsa import ML_DSA_65
from kyber_py.ml_kem import ML_KEM_768
from nacl.bindings import (
    crypto_aead_xchacha20poly1305_ietf_decrypt,
    crypto_aead_xchacha20poly1305_ietf_encrypt,
)

EXPECTED_VERSIONS = {
    "cryptography": "51.0.1",
    "dilithium-py": "1.5.1",
    "kyber-py": "1.2.0",
    "pynacl": "1.6.2",
}

P384_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFC7634D81F4372DDF581A0DB248B0A77AECEC196ACCC52973
P384_HALF_N = (P384_N - 1) // 2

XWING_LABEL = b"\\.//^\\"
HPKE_SUITE_ID = b"HPKE\x64\x7a\x00\x01\x00\x03"
HPKE_INFO_EPOCH_V2 = b"lody-e2ee/hpke-epoch/v2\0"

COMPOSITE_PREFIX = b"CompositeAlgorithmSignatures2025"
COMPOSITE_LABEL = b"COMPSIG-MLDSA65-ECDSA-P384-SHA512"

INFO_CONTROL_ML_DSA_65 = b"lody-e2ee/key/control-ml-dsa-65/v1\0"
INFO_CONTROL_P384 = b"lody-e2ee/key/control-p384/v1\0"
INFO_DEVICE_P384 = b"lody-e2ee/key/device-p384/v1\0"
DOMAIN_DEVICE_ID = b"lody-e2ee/device-id/v1\0"
DOMAIN_SIG_V2 = b"lody-e2ee/sig/v2\0"
DOMAIN_REC_V2 = b"lody-e2ee/rec/v2\0"
DOMAIN_EPOCH_KEY_V1 = b"lody-e2ee/epoch-key/v1\0"

DOMAIN_EPOCH_ENV_V3 = b"lody-e2ee/epoch-env/v3\0"
DOMAIN_KEY_INSTALLED_V2 = b"lody-e2ee/key-installed/v2\0"
DOMAIN_STAGING_REQ_V2 = b"lody-e2ee/epoch-staging-request/v2\0"


def assert_pinned_versions() -> None:
    for pkg, expected in EXPECTED_VERSIONS.items():
        actual = importlib.metadata.version(pkg)
        assert actual == expected, f"Expected {pkg}=={expected}, got {actual}"


def cbor_head(major: int, length: int) -> bytes:
    if length < 24:
        return bytes([(major << 5) | length])
    for info, size in ((24, 1), (25, 2), (26, 4), (27, 8)):
        if length < (1 << (8 * size)):
            return bytes([(major << 5) | info]) + length.to_bytes(size, "big")
    raise ValueError(length)


def encode_cbor(value) -> bytes:
    if value is None:
        return b"\xf6"
    if isinstance(value, bool):
        return b"\xf5" if value else b"\xf4"
    if isinstance(value, int):
        return cbor_head(0, value)
    if isinstance(value, bytes):
        return cbor_head(2, len(value)) + value
    if isinstance(value, list):
        return cbor_head(4, len(value)) + b"".join(encode_cbor(item) for item in value)
    raise TypeError(type(value))


def compact_json_bytes(obj) -> bytes:
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def sha256(data: bytes) -> bytes:
    return hashlib.sha256(data).digest()


def flip_bit(data: bytes, idx: int) -> bytes:
    b = bytearray(data)
    b[idx] ^= 0x01
    return bytes(b)


def hkdf_sha512(ikm: bytes, info: bytes, length: int) -> bytes:
    return HKDF(algorithm=hashes.SHA512(), length=length, salt=None, info=info).derive(ikm)


# --- RFC 9180 Base X-Wing HPKE ---


def _hpke_extract(salt: bytes, ikm: bytes) -> bytes:
    return hmac.new(salt or bytes(32), ikm, hashlib.sha256).digest()


def _hpke_expand(prk: bytes, info: bytes, size: int) -> bytes:
    block, out = b"", b""
    for counter in range(1, (size + 31) // 32 + 1):
        block = hmac.new(prk, block + info + bytes([counter]), hashlib.sha256).digest()
        out += block
    return out[:size]


def _le(salt: bytes, label: bytes, ikm: bytes) -> bytes:
    return _hpke_extract(salt, b"HPKE-v1" + HPKE_SUITE_ID + label + ikm)


def _lx(prk: bytes, label: bytes, info: bytes, size: int) -> bytes:
    return _hpke_expand(prk, size.to_bytes(2, "big") + b"HPKE-v1" + HPKE_SUITE_ID + label + info, size)


def xwing_expand(sk_seed: bytes):
    expanded = hashlib.shake_256(sk_seed).digest(96)
    pk_m, sk_m = ML_KEM_768.key_derive(expanded[:64])
    sk_x = expanded[64:96]
    pk_x = X25519PrivateKey.from_private_bytes(sk_x).public_key().public_bytes_raw()
    return pk_m + pk_x, sk_m, sk_x, pk_x


def xwing_hpke_seal(sk_r: bytes, ikm_e: bytes, aad: bytes, plaintext: bytes) -> tuple[bytes, bytes]:
    pk_r, sk_m, sk_x, pk_x = xwing_expand(sk_r)
    ss_m, ct_m = ML_KEM_768._encaps_internal(pk_r[:1184], ikm_e[:32])
    sk_e = X25519PrivateKey.from_private_bytes(ikm_e[32:64])
    ct_x = sk_e.public_key().public_bytes_raw()
    ss_x = sk_e.exchange(X25519PublicKey.from_public_bytes(pk_x))
    assert ss_x != bytes(32)
    shared = hashlib.sha3_256(ss_m + ss_x + ct_x + pk_x + XWING_LABEL).digest()
    enc = ct_m + ct_x
    # Verify decap matches
    ss_m_dec = ML_KEM_768.decaps(sk_m, ct_m)
    ss_x_dec = X25519PrivateKey.from_private_bytes(sk_x).exchange(
        X25519PublicKey.from_public_bytes(ct_x)
    )
    assert hashlib.sha3_256(ss_m_dec + ss_x_dec + ct_x + pk_x + XWING_LABEL).digest() == shared

    ctx = b"\x00" + _le(b"", b"psk_id_hash", b"") + _le(b"", b"info_hash", HPKE_INFO_EPOCH_V2)
    secret = _le(shared, b"secret", b"")
    key = _lx(secret, b"key", ctx, 32)
    nonce = _lx(secret, b"base_nonce", ctx, 12)
    ct = ChaCha20Poly1305(key).encrypt(nonce, plaintext, aad)
    assert ChaCha20Poly1305(key).decrypt(nonce, ct, aad) == plaintext
    assert len(enc) == 1120 and len(ct) == 48
    return enc, ct


def ecdsa_p384_sign_low_s(sk: ec.EllipticCurvePrivateKey, data: bytes) -> bytes:
    der = sk.sign(data, ec.ECDSA(hashes.SHA384(), deterministic_signing=True))
    r, s = utils.decode_dss_signature(der)
    if s > P384_HALF_N:
        s = P384_N - s
    sk.public_key().verify(utils.encode_dss_signature(r, s), data, ec.ECDSA(hashes.SHA384()))
    return r.to_bytes(48, "big") + s.to_bytes(48, "big")


def composite_sign(
    mldsa_sk: bytes, mldsa_pk: bytes, ctrl_sk: ec.EllipticCurvePrivateKey, ctx: bytes, msg: bytes
) -> bytes:
    m_prime = (
        COMPOSITE_PREFIX + COMPOSITE_LABEL + bytes([len(ctx)]) + ctx + hashlib.sha512(msg).digest()
    )
    mldsa_sig = ML_DSA_65.sign(mldsa_sk, m_prime, ctx=COMPOSITE_LABEL, deterministic=True)
    mldsa.MLDSA65PublicKey.from_public_bytes(mldsa_pk).verify(
        mldsa_sig, m_prime, context=COMPOSITE_LABEL
    )
    return mldsa_sig + ecdsa_p384_sign_low_s(ctrl_sk, m_prime)


class Device:
    def __init__(self, sig_seed: bytes, enc_seed: bytes, tr_seed: bytes) -> None:
        self.enc_seed = enc_seed
        xi = hkdf_sha512(sig_seed, INFO_CONTROL_ML_DSA_65, 32)
        self.mldsa_pk, self.mldsa_sk = ML_DSA_65.key_derive(xi)
        ctrl_d = (int.from_bytes(hkdf_sha512(sig_seed, INFO_CONTROL_P384, 56), "big") % (P384_N - 1)) + 1
        self.ctrl_sk = ec.derive_private_key(ctrl_d, ec.SECP384R1())
        ctrl_pub = self.ctrl_sk.public_key().public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
        )
        dev_d = (int.from_bytes(hkdf_sha512(sig_seed, INFO_DEVICE_P384, 56), "big") % (P384_N - 1)) + 1
        self.dev_sk = ec.derive_private_key(dev_d, ec.SECP384R1())
        self.signing_pk = self.dev_sk.public_key().public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
        )
        self.encryption_pk, _, _, _ = xwing_expand(enc_seed)
        tr_pk = ed25519.Ed25519PrivateKey.from_private_bytes(tr_seed).public_key().public_bytes_raw()
        self.device_id = sha256(
            DOMAIN_DEVICE_ID + self.mldsa_pk + ctrl_pub + self.signing_pk + self.encryption_pk + tr_pk
        )

    def sign_device(self, domain: bytes, payload: bytes) -> bytes:
        return ecdsa_p384_sign_low_s(self.dev_sk, domain + payload)

    def sign_control(self, ctx: bytes, payload: bytes) -> bytes:
        return composite_sign(self.mldsa_sk, self.mldsa_pk, self.ctrl_sk, ctx, payload)


def main() -> None:
    assert_pinned_versions()

    sender = Device(bytes([0x01]) * 32, bytes([0x42]) * 32, bytes([0x11]) * 32)
    recipient_bob = Device(bytes([0x02]) * 32, bytes([0x43]) * 32, bytes([0x12]) * 32)
    recipient_m1 = Device(bytes([0x06]) * 32, bytes([0x47]) * 32, bytes([0x16]) * 32)

    workspace_id = "ws_01JTEST"
    genesis = bytes([0x21]) * 32
    epoch = 1
    previous_epoch_key = bytes([0xE0]) * 32
    epoch_key = bytes([0xE1]) * 32
    # commitEpochKey for epoch > 0 (§10.1): SHA-256("lody-e2ee/epoch-key/v1\0" || genesis || u32be(epoch) || epochKey)
    commitment = sha256(DOMAIN_EPOCH_KEY_V1 + genesis + struct.pack(">I", epoch) + epoch_key)
    hist_nonce = bytes([0x22]) * 24
    hist_aad = b"lody-e2ee/epoch-history/v1\0" + genesis + struct.pack(">I", epoch)
    hist_ct = crypto_aead_xchacha20poly1305_ietf_encrypt(
        previous_epoch_key, hist_aad, hist_nonce, epoch_key
    )
    assert crypto_aead_xchacha20poly1305_ietf_decrypt(hist_ct, hist_aad, hist_nonce, epoch_key) == previous_epoch_key
    history_packet = hist_nonce + hist_ct
    assert len(history_packet) == 72
    prev_hash = bytes([0x28]) * 32
    revoked_target = bytes([0x77]) * 32

    # Tag 12 record (revokeDeviceAndPublishEpoch) for staging request
    tag12_body = [prev_hash, sender.device_id, [12, revoked_target, epoch, commitment, history_packet]]
    tag12_body_bytes = encode_cbor(tag12_body)
    tag12_record = encode_cbor([tag12_body, sender.sign_control(DOMAIN_SIG_V2, tag12_body_bytes)])
    tag12_hash = sha256(DOMAIN_REC_V2 + tag12_body_bytes)

    # 1. Epoch-Key Envelopes v3 (§13)
    def make_envelope(recipient: Device, ikm_e: bytes) -> dict:
        aad = encode_cbor([genesis, epoch, sender.device_id, recipient.device_id])
        enc, ct = xwing_hpke_seal(recipient.enc_seed, ikm_e, aad, epoch_key)
        unsigned = aad + enc + ct
        sig = sender.sign_device(DOMAIN_EPOCH_ENV_V3, unsigned)
        frame = unsigned + sig
        assert len(frame) <= 2048 and len(frame) == len(aad) + 1264
        return {
            "recipientDeviceId": recipient.device_id.hex(),
            "recipientEncryptionSeed": recipient.enc_seed.hex(),
            "recipientEncryptionPublicKey": recipient.encryption_pk.hex(),
            "ikmE": ikm_e.hex(),
            "aad": aad.hex(),
            "enc": enc.hex(),
            "ct": ct.hex(),
            "signature": sig.hex(),
            "frame": frame.hex(),
            "frameDigest": sha256(frame).hex(),
        }

    env_sender = make_envelope(sender, bytes([0x23]) * 64)
    env_bob = make_envelope(recipient_bob, bytes([0x24]) * 64)
    env_m1 = make_envelope(recipient_m1, bytes([0x25]) * 64)

    bob_frame_bytes = bytes.fromhex(env_bob["frame"])
    bob_sig = bytes.fromhex(env_bob["signature"])
    bob_r = int.from_bytes(bob_sig[:48], "big")
    bob_s = int.from_bytes(bob_sig[48:], "big")

    epoch_envelopes = {
        "domain": DOMAIN_EPOCH_ENV_V3.decode("ascii"),
        "hpkeInfo": HPKE_INFO_EPOCH_V2.decode("ascii"),
        "epoch": epoch,
        "previousEpochKey": previous_epoch_key.hex(),
        "epochKey": epoch_key.hex(),
        "commitment": commitment.hex(),
        "historyPacket": history_packet.hex(),
        "validCases": [
            {"name": "recipient-sender-self", **env_sender},
            {"name": "recipient-bob", **env_bob},
            {"name": "recipient-machine-1", **env_m1},
        ],
        "invalidCases": [
            {
                "name": "tampered-ct",
                "reason": "1-bit flip in HPKE ciphertext invalidates outer deviceSignature and AEAD",
                "frame": flip_bit(bob_frame_bytes, len(bob_frame_bytes) - 97).hex(),
            },
            {
                "name": "wrong-domain-v2",
                "reason": "Signed under retired lody-e2ee/epoch-env/v2\\0 instead of /v3\\0",
                "frame": (
                    bob_frame_bytes[:-96]
                    + sender.sign_device(b"lody-e2ee/epoch-env/v2\0", bob_frame_bytes[:-96])
                ).hex(),
            },
            {
                "name": "high-s-signature",
                "reason": "Mathematically valid ECDSA (r, n - s) must be rejected by low-S rule",
                "frame": (
                    bob_frame_bytes[:-96]
                    + bob_r.to_bytes(48, "big")
                    + (P384_N - bob_s).to_bytes(48, "big")
                ).hex(),
            },
            {
                "name": "oversize-frame-2049b",
                "reason": "EpochEnvelopeV3 exceeds 2,048 B wire limit (§13)",
                "frame": (bob_frame_bytes + bytes(2049 - len(bob_frame_bytes))).hex(),
            },
        ],
    }

    # 2. Installation Reports v2 (§15)
    def make_install_report(
        recipient: Device, source: list, revision: int, *, version: int = 2, domain: bytes = DOMAIN_KEY_INSTALLED_V2
    ) -> dict:
        body_bytes = encode_cbor([version, genesis, epoch, recipient.device_id, commitment, source, revision])
        sig = recipient.sign_device(domain, body_bytes)
        env = encode_cbor([body_bytes, sig])
        return {
            "recipientDeviceId": recipient.device_id.hex(),
            "recipientSigningPublicKey": recipient.signing_pk.hex(),
            "revision": revision,
            "bodyHex": body_bytes.hex(),
            "signature": sig.hex(),
            "envelopeHex": env.hex(),
        }

    rep_env = make_install_report(
        recipient_bob, [0, sender.device_id, bytes.fromhex(env_bob["frameDigest"])], 1
    )
    # source = 1: publisher reports installing the epoch key it published itself
    rep_pub = make_install_report(sender, [1, tag12_hash], 2)
    rep_non_pub = make_install_report(recipient_m1, [1, tag12_hash], 2)

    rep_env_sig = bytes.fromhex(rep_env["signature"])
    rep_r = int.from_bytes(rep_env_sig[:48], "big")
    rep_s = int.from_bytes(rep_env_sig[48:], "big")

    installation_reports = {
        "domain": DOMAIN_KEY_INSTALLED_V2.decode("ascii"),
        "validCases": [
            {"name": "source-envelope-0", **rep_env},
            {"name": "source-publisher-1", **rep_pub},
        ],
        "invalidCases": [
            {
                "name": "source-1-non-publisher-signer",
                "reason": "source = 1 (self-published key) must be signed by the epoch publisher, not another device",
                **rep_non_pub,
            },
            {
                "name": "wrong-body-version-1",
                "reason": "Installation report body version must be 2, not retired 1 (§15)",
                **make_install_report(
                    recipient_bob,
                    [0, sender.device_id, bytes.fromhex(env_bob["frameDigest"])],
                    1,
                    version=1,
                ),
            },
            {
                "name": "wrong-domain-v1",
                "reason": "Signed under retired lody-e2ee/key-installed/v1\\0 instead of /v2\\0",
                **make_install_report(
                    recipient_bob,
                    [0, sender.device_id, bytes.fromhex(env_bob["frameDigest"])],
                    1,
                    domain=b"lody-e2ee/key-installed/v1\0",
                ),
            },
            {
                "name": "high-s-signature",
                "reason": "Mathematically valid ECDSA (r, n - s) must be rejected by low-S rule",
                "envelopeHex": encode_cbor(
                    [
                        bytes.fromhex(rep_env["bodyHex"]),
                        rep_r.to_bytes(48, "big") + (P384_N - rep_s).to_bytes(48, "big"),
                    ]
                ).hex(),
            },
            {
                "name": "tampered-body-bytes",
                "reason": "1-bit flip in bodyBytes invalidates signature",
                "envelopeHex": encode_cbor(
                    [flip_bit(bytes.fromhex(rep_env["bodyHex"]), 0), rep_env_sig]
                ).hex(),
            },
        ],
    }

    # 3. Epoch Staging Requests v2 (§15)
    # Tag 12 revokes another device of sender's membership, so sender itself remains an active recipient.
    rows = sorted(
        [
            [env_sender["recipientDeviceId"], env_sender["frame"]],
            [env_bob["recipientDeviceId"], env_bob["frame"]],
            [env_m1["recipientDeviceId"], env_m1["frame"]],
        ],
        key=lambda row: row[0],
    )
    stage_tuple = [
        "stage",
        workspace_id,
        genesis.hex(),
        epoch,
        commitment.hex(),
        tag12_hash.hex(),
        tag12_record.hex(),
        rows,
    ]
    stage_payload = compact_json_bytes(stage_tuple)
    stage_sig = sender.sign_device(DOMAIN_STAGING_REQ_V2, stage_payload)

    occupied_commit = sha256(DOMAIN_EPOCH_KEY_V1 + genesis + struct.pack(">I", 1) + bytes([0xE9]) * 32)
    delete_tuple = [
        "delete",
        workspace_id,
        genesis.hex(),
        epoch,
        commitment.hex(),
        tag12_hash.hex(),
        1,
        occupied_commit.hex(),
    ]
    delete_payload = compact_json_bytes(delete_tuple)
    delete_sig = sender.sign_device(DOMAIN_STAGING_REQ_V2, delete_payload)

    unsorted_rows = list(reversed(rows))
    unsorted_tuple = [
        "stage",
        workspace_id,
        genesis.hex(),
        epoch,
        commitment.hex(),
        tag12_hash.hex(),
        tag12_record.hex(),
        unsorted_rows,
    ]
    empty_rows_tuple = [
        "stage",
        workspace_id,
        genesis.hex(),
        epoch,
        commitment.hex(),
        tag12_hash.hex(),
        tag12_record.hex(),
        [],
    ]

    staging_requests = {
        "domain": DOMAIN_STAGING_REQ_V2.decode("ascii"),
        "signerDeviceId": sender.device_id.hex(),
        "signerSigningPublicKey": sender.signing_pk.hex(),
        "validCases": [
            {
                "name": "stage-tag-12",
                "tuple": stage_tuple,
                "signingPayloadUtf8": stage_payload.decode("utf-8"),
                "signature": stage_sig.hex(),
            },
            {
                "name": "delete",
                "tuple": delete_tuple,
                "signingPayloadUtf8": delete_payload.decode("utf-8"),
                "signature": delete_sig.hex(),
            },
        ],
        "invalidCases": [
            {
                "name": "stage-unsorted-recipients",
                "reason": "Recipient rows MUST be sorted strictly ascending by recipientDeviceIdHex (§15)",
                "tuple": unsorted_tuple,
                "signature": sender.sign_device(
                    DOMAIN_STAGING_REQ_V2, compact_json_bytes(unsorted_tuple)
                ).hex(),
            },
            {
                "name": "stage-empty-recipients",
                "reason": "Recipient rows count must be in 1..4,096; 0 rows is out of bounds (§15)",
                "tuple": empty_rows_tuple,
                "signature": sender.sign_device(
                    DOMAIN_STAGING_REQ_V2, compact_json_bytes(empty_rows_tuple)
                ).hex(),
            },
            {
                "name": "wrong-domain-v1",
                "reason": "Signed under retired lody-e2ee/epoch-staging-request/v1\\0 instead of /v2\\0",
                "tuple": delete_tuple,
                "signature": sender.sign_device(
                    b"lody-e2ee/epoch-staging-request/v1\0", delete_payload
                ).hex(),
            },
            {
                "name": "tampered-commitment",
                "reason": "Modified commitmentHex invalidates signature",
                "tuple": [
                    "delete",
                    workspace_id,
                    genesis.hex(),
                    epoch,
                    flip_bit(commitment, 0).hex(),
                    tag12_hash.hex(),
                    1,
                    occupied_commit.hex(),
                ],
                "signature": delete_sig.hex(),
            },
        ],
    }

    output = {
        "source": (
            "Independent Python reference for specs/e2ee/formats-v1.md §13 and §15 "
            "(epoch-env/v3, key-installed/v2, epoch-staging-request/v2) using "
            "cryptography==51.0.1, dilithium-py==1.5.1, and kyber-py==1.2.0."
        ),
        "actors": {
            "genesis": genesis.hex(),
            "senderDeviceId": sender.device_id.hex(),
            "senderSigningPublicKey": sender.signing_pk.hex(),
        },
        "epochEnvelopes": epoch_envelopes,
        "installationReports": installation_reports,
        "stagingRequests": staging_requests,
    }
    print(json.dumps(output, indent=2))


if __name__ == "__main__":
    main()
