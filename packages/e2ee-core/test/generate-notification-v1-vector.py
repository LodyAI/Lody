"""Independent Python reference for the Lody E2EE notification frame (content purpose 11).

Implements specs/e2ee/formats-v1.md "Notification frame" on top of Content Frame v1.
No TypeScript production code is used. Swift/Kotlin clients check against this vector.

Run (from packages/e2ee-core/):
  uv run --with cryptography==51.0.1 --with pynacl==1.6.2 \\
    python test/generate-notification-v1-vector.py > test/notification-v1-vector.json
"""

from __future__ import annotations

import hmac
import json
import struct

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, utils
from nacl.bindings import (
    crypto_aead_xchacha20poly1305_ietf_decrypt,
    crypto_aead_xchacha20poly1305_ietf_encrypt,
)

P384_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFC7634D81F4372DDF581A0DB248B0A77AECEC196ACCC52973
P384_HALF_N = (P384_N - 1) // 2
PURPOSE = 11
SALT = b"lody-content-hkdf/v1\0"
INFO = b"lody-content-key/v1\0"
AAD = b"lody-content-aad-bound/v1\0"
SIG = b"lody-content-signature-bound/v1\0"


def hkdf32(salt: bytes, ikm: bytes, info: bytes) -> bytes:
    prk = hmac.digest(salt, ikm, "sha256")
    return hmac.digest(prk, info + b"\x01", "sha256")


def sign_low_s(sk, data: bytes) -> bytes:
    r, s = utils.decode_dss_signature(sk.sign(data, ec.ECDSA(hashes.SHA384(), deterministic_signing=True)))
    if s > P384_HALF_N:
        s = P384_N - s
    return r.to_bytes(48, "big") + s.to_bytes(48, "big")


def binding(recipient: str, event: str) -> bytes:
    r, e = recipient.encode(), event.encode()
    return b"lody-notification/v1\0" + struct.pack(">H", len(r)) + r + struct.pack(">H", len(e)) + e


def make(*, genesis: bytes, epoch: int, epoch_key: bytes, signer_device_id: bytes, sk, nonce: bytes,
         title: str, body: str, recipient: str, event: str) -> dict:
    resource = b"notification"
    c_ctx = genesis + struct.pack(">IHH", epoch, 0, len(resource)) + resource + bytes([PURPOSE])
    key = hkdf32(SALT, epoch_key, INFO + c_ctx)
    header = bytes([1]) + struct.pack(">IH", epoch, 0) + signer_device_id
    bound = binding(recipient, event)
    tail = struct.pack(">H", len(bound)) + bound
    aad = AAD + c_ctx + tail + header
    plaintext = json.dumps({"v": 1, "title": title, "body": body}, separators=(",", ":"), ensure_ascii=False).encode()
    ct = crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, aad, nonce, key)
    assert crypto_aead_xchacha20poly1305_ietf_decrypt(ct, aad, nonce, key) == plaintext
    unsigned = header + nonce + ct
    signature = sign_low_s(sk, SIG + c_ctx + tail + unsigned)
    return {
        "notificationKey": key.hex(),
        "plaintext": plaintext.hex(),
        "binding": bound.hex(),
        "frame": (unsigned + signature).hex(),
    }


def main() -> None:
    sk = ec.derive_private_key(int.from_bytes(bytes([7]) * 48, "big") % (P384_N - 1) + 1, ec.SECP384R1())
    pub = sk.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    genesis, epoch_key = bytes([0x11]) * 32, bytes([0x07]) * 32
    signer_id = bytes(range(32))
    common = dict(genesis=genesis, epoch_key=epoch_key, signer_device_id=signer_id, sk=sk,
                  recipient="user-recipient-1", event="turn-event-1")
    cases = {
        "ascii": make(epoch=16909060, nonce=bytes(range(24)), title="Fix login bug", body="Turn finished", **common),
        "unicode": make(epoch=3, nonce=bytes(range(100, 124)), title="修复登录问题 ✅", body="回复已完成：请查看结果", **common),
    }
    print(json.dumps({
        "genesis": genesis.hex(), "epochKey": epoch_key.hex(), "signerDeviceId": signer_id.hex(),
        "signerSigningPublicKey": pub.hex(), "recipientUserId": common["recipient"], "eventId": common["event"],
        "cases": {k: {**v, "epoch": e} for (k, v), e in zip(cases.items(), [16909060, 3])},
    }, indent=2, ensure_ascii=False))


main()
