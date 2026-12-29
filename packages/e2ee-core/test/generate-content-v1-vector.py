"""Independent Python reference for Lody E2EE Content Frame v1, Realtime RPC, and Roost vectors (§11-§12).

Implements specs/e2ee/formats-v1.md §11-§12 and specs/roost-streams-format.md (v1 update):
  - Content Frame v1 (purposes 1..5, 7, 10; unbound & bound; snapshot continuationOffset)
  - Realtime RPC Frames (purpose 8 request, purpose 9 progress/success/error responses)
  - Roost update (purpose 10, encodeItems batch, 51-byte LSCE v2 envelope AAD)

No TypeScript or Rust production code from this repository is used here.

Pinned dependencies:
  - cryptography==51.0.1
  - dilithium-py==1.5.1
  - kyber-py==1.2.0
  - pynacl==1.6.2

Run (from packages/e2ee-core/):
  uv run --with cryptography==51.0.1 --with dilithium-py==1.5.1 --with kyber-py==1.2.0 --with pynacl==1.6.2 \\
    python test/generate-content-v1-vector.py > test/content-v1-vector.json
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import importlib.metadata
import json
import struct

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, ed25519, utils
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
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

INFO_CONTROL_ML_DSA_65 = b"lody-e2ee/key/control-ml-dsa-65/v1\0"
INFO_CONTROL_P384 = b"lody-e2ee/key/control-p384/v1\0"
INFO_DEVICE_P384 = b"lody-e2ee/key/device-p384/v1\0"
DOMAIN_DEVICE_ID = b"lody-e2ee/device-id/v1\0"

SALT_CONTENT_V1 = b"lody-content-hkdf/v1\0"
INFO_DOC_KEY_V1 = b"lody-document-key/v1\0"
INFO_CONTENT_KEY_V1 = b"lody-content-key/v1\0"
AAD_UNBOUND_V1 = b"lody-content-aad/v1\0"
AAD_BOUND_V1 = b"lody-content-aad-bound/v1\0"
SIG_UNBOUND_V1 = b"lody-content-signature/v1\0"
SIG_BOUND_V1 = b"lody-content-signature-bound/v1\0"

DOCUMENT_PURPOSES = {1, 2, 3, 4, 10}
SNAPSHOT_PURPOSES = {2, 4}


def assert_pinned_versions() -> None:
    for pkg, expected in EXPECTED_VERSIONS.items():
        actual = importlib.metadata.version(pkg)
        assert actual == expected, f"Expected {pkg}=={expected}, got {actual}"


def hkdf_sha512(ikm: bytes, info: bytes, length: int) -> bytes:
    return HKDF(algorithm=hashes.SHA512(), length=length, salt=None, info=info).derive(ikm)


def hkdf_sha256_32(salt: bytes, ikm: bytes, info: bytes) -> bytes:
    prk = hmac.digest(salt, ikm, "sha256")
    return hmac.digest(prk, info + b"\x01", "sha256")


def xwing_public_key(seed: bytes) -> bytes:
    expanded = hashlib.shake_256(seed).digest(96)
    pk_m, _ = ML_KEM_768.key_derive(expanded[:64])
    pk_x = X25519PrivateKey.from_private_bytes(expanded[64:96]).public_key().public_bytes_raw()
    return pk_m + pk_x


def ecdsa_p384_sign_low_s(sk: ec.EllipticCurvePrivateKey, data: bytes) -> bytes:
    der = sk.sign(data, ec.ECDSA(hashes.SHA384(), deterministic_signing=True))
    r, s = utils.decode_dss_signature(der)
    if s > P384_HALF_N:
        s = P384_N - s
    sk.public_key().verify(utils.encode_dss_signature(r, s), data, ec.ECDSA(hashes.SHA384()))
    return r.to_bytes(48, "big") + s.to_bytes(48, "big")


def sha256(data: bytes) -> bytes:
    return hashlib.sha256(data).digest()


def flip_bit(data: bytes, idx: int) -> bytes:
    b = bytearray(data)
    b[idx] ^= 0x01
    return bytes(b)


def b64url_unpadded(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def encode_items(items: list[bytes]) -> bytes:
    return b"".join(struct.pack(">I", len(item)) + item for item in items)


class Device:
    def __init__(self, sig_seed: bytes, enc_seed: bytes, tr_seed: bytes) -> None:
        xi = hkdf_sha512(sig_seed, INFO_CONTROL_ML_DSA_65, 32)
        mldsa_pk, _ = ML_DSA_65.key_derive(xi)
        ctrl_d = (int.from_bytes(hkdf_sha512(sig_seed, INFO_CONTROL_P384, 56), "big") % (P384_N - 1)) + 1
        ctrl_pub = (
            ec.derive_private_key(ctrl_d, ec.SECP384R1())
            .public_key()
            .public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
        )
        dev_d = (int.from_bytes(hkdf_sha512(sig_seed, INFO_DEVICE_P384, 56), "big") % (P384_N - 1)) + 1
        self.dev_sk = ec.derive_private_key(dev_d, ec.SECP384R1())
        self.signing_pk = self.dev_sk.public_key().public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
        )
        enc_pk = xwing_public_key(enc_seed)
        tr_pk = ed25519.Ed25519PrivateKey.from_private_bytes(tr_seed).public_key().public_bytes_raw()
        self.device_id = sha256(
            DOMAIN_DEVICE_ID + mldsa_pk + ctrl_pub + self.signing_pk + enc_pk + tr_pk
        )

    def sign(self, data: bytes) -> bytes:
        return ecdsa_p384_sign_low_s(self.dev_sk, data)


def seal_content_v1(
    *,
    signer: Device,
    epoch_key: bytes,
    genesis: bytes,
    org_epoch: int,
    doc_epoch: int,
    resource: str,
    purpose_code: int,
    nonce: bytes,
    plaintext: bytes,
    additional_data: bytes = b"",
    continuation_offset: str | None = None,
    version: int = 1,
    aad_prefix_override: bytes | None = None,
    sig_prefix_override: bytes | None = None,
) -> dict:
    res_bytes = resource.encode("ascii")
    d_ctx = genesis + struct.pack(">IHH", org_epoch, doc_epoch, len(res_bytes)) + res_bytes
    c_ctx = d_ctx + bytes([purpose_code])
    key_info = (INFO_DOC_KEY_V1 + d_ctx) if purpose_code in DOCUMENT_PURPOSES else (INFO_CONTENT_KEY_V1 + c_ctx)
    key = hkdf_sha256_32(SALT_CONTENT_V1, epoch_key, key_info)

    header = bytes([version]) + struct.pack(">IH", org_epoch, doc_epoch) + signer.device_id
    if continuation_offset is not None:
        off_bytes = continuation_offset.encode("ascii")
        header += struct.pack(">H", len(off_bytes)) + off_bytes

    if additional_data:
        aad_prefix = aad_prefix_override or AAD_BOUND_V1
        sig_prefix = sig_prefix_override or SIG_BOUND_V1
        bind_tail = struct.pack(">H", len(additional_data)) + additional_data
        aad = aad_prefix + c_ctx + bind_tail + header
        sig_head = sig_prefix + c_ctx + bind_tail
    else:
        aad_prefix = aad_prefix_override or AAD_UNBOUND_V1
        sig_prefix = sig_prefix_override or SIG_UNBOUND_V1
        aad = aad_prefix + c_ctx + header
        sig_head = sig_prefix + c_ctx

    ct_and_tag = crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, aad, nonce, key)
    assert crypto_aead_xchacha20poly1305_ietf_decrypt(ct_and_tag, aad, nonce, key) == plaintext
    unsigned_frame = header + nonce + ct_and_tag
    sig = signer.sign(sig_head + unsigned_frame)
    frame = unsigned_frame + sig
    expected_overhead = 175 + (2 + len(continuation_offset) if continuation_offset is not None else 0)
    assert len(frame) == len(plaintext) + expected_overhead
    return {
        "key": key.hex(),
        "headerPrefix": header.hex(),
        "aad": aad.hex(),
        "nonce": nonce.hex(),
        "plaintext": plaintext.hex(),
        "ciphertextAndTag": ct_and_tag.hex(),
        "signature": sig.hex(),
        "frame": frame.hex(),
    }


def main() -> None:
    assert_pinned_versions()

    owner = Device(bytes([0x01]) * 32, bytes([0x42]) * 32, bytes([0x11]) * 32)
    machine = Device(bytes([0x06]) * 32, bytes([0x47]) * 32, bytes([0x16]) * 32)

    genesis = bytes([0x11]) * 32
    epoch_key = bytes([0x07]) * 32
    org_epoch = 0x01020304
    nonce = bytes([0x22]) * 24

    # 1. Content Frame v1 cases (§11)
    content_cases = []
    for purpose_name, code in (
        ("doc-update", 1),
        ("doc-snapshot", 2),
        ("flock-update", 3),
        ("flock-snapshot", 4),
        ("blob", 5),
        ("presence", 7),
    ):
        for binding in (b"", bytes.fromhex("abcd")):
            offset = "opaque:0_123" if code in SNAPSHOT_PURPOSES else None
            sealed = seal_content_v1(
                signer=owner,
                epoch_key=epoch_key,
                genesis=genesis,
                org_epoch=org_epoch,
                doc_epoch=0,
                resource="doc",
                purpose_code=code,
                nonce=nonce,
                plaintext=b"synthetic content v1",
                additional_data=binding,
                continuation_offset=offset,
            )
            entry = {
                "purpose": purpose_name,
                "purposeCode": code,
                "resource": "doc",
                "additionalData": binding.hex(),
                **sealed,
            }
            if offset is not None:
                entry["continuationOffset"] = offset
            content_cases.append(entry)

    # Empty plaintext boundary case
    empty_pt = seal_content_v1(
        signer=owner,
        epoch_key=epoch_key,
        genesis=genesis,
        org_epoch=org_epoch,
        doc_epoch=0,
        resource="doc",
        purpose_code=1,
        nonce=nonce,
        plaintext=b"",
    )
    content_cases.append(
        {
            "purpose": "doc-update-empty-plaintext",
            "purposeCode": 1,
            "resource": "doc",
            "additionalData": "",
            **empty_pt,
        }
    )

    # 2. Realtime RPC Frames (§12)
    machine_id_utf8 = "machine/é".encode("utf-8")
    rpc_resource = f"rpc:{b64url_unpadded(machine_id_utf8)}"
    req_id = bytes([0x55]) * 16
    expires_at = 1_800_000_000_000
    method = b"session.prompt"
    params = b'{"prompt":"hello"}'
    rpc_req_plain = (
        bytes([0])
        + req_id
        + struct.pack(">QH", expires_at, len(method))
        + method
        + struct.pack(">I", len(params))
        + params
    )
    rpc_req_sealed = seal_content_v1(
        signer=owner,
        epoch_key=epoch_key,
        genesis=genesis,
        org_epoch=org_epoch,
        doc_epoch=0,
        resource=rpc_resource,
        purpose_code=8,
        nonce=bytes([0x31]) * 24,
        plaintext=rpc_req_plain,
    )
    req_digest = sha256(bytes.fromhex(rpc_req_sealed["frame"]))

    def make_rpc_resp(kind: int, seq: int, payload: bytes, resp_nonce: bytes, digest: bytes = req_digest) -> dict:
        plain = bytes([0]) + req_id + digest + bytes([kind]) + struct.pack(">II", seq, len(payload)) + payload
        sealed = seal_content_v1(
            signer=machine,
            epoch_key=epoch_key,
            genesis=genesis,
            org_epoch=org_epoch,
            doc_epoch=0,
            resource=rpc_resource,
            purpose_code=9,
            nonce=resp_nonce,
            plaintext=plain,
        )
        return {"kind": kind, "sequence": seq, "payloadHex": payload.hex(), **sealed}

    err_code = b"permission_denied"
    err_detail = b"device revoked"
    err_payload = struct.pack(">H", len(err_code)) + err_code + struct.pack(">I", len(err_detail)) + err_detail

    rpc_vectors = {
        "machineIdUtf8": "machine/é",
        "resource": rpc_resource,
        "request": {
            "requestId": req_id.hex(),
            "expiresAt": expires_at,
            "method": method.decode("ascii"),
            "paramsUtf8": params.decode("utf-8"),
            "requestDigest": req_digest.hex(),
            **rpc_req_sealed,
        },
        "responses": {
            "progress": make_rpc_resp(0, 1, b'{"pct":50}', bytes([0x32]) * 24),
            "success": make_rpc_resp(1, 2, b'{"ok":true}', bytes([0x33]) * 24),
            "error": make_rpc_resp(2, 3, err_payload, bytes([0x34]) * 24),
        },
    }

    # 3. Roost update (purpose 10, §11 + specs/roost-streams-format.md)
    roost_resource = "roost:ws_01JTEST:sh:sess-01"
    lsce_prefix = b"LSCE" + bytes([2, 1]) + struct.pack(">H", 1) + b"\x00\x00" + bytes([3])
    assert len(lsce_prefix) == 11
    roost_aad_binding = b"loro-streams-crdt-payload-protection/v2\0" + lsce_prefix
    assert len(roost_aad_binding) == 51
    roost_items = [b"\x01roost-item-1", b"\x02roost-item-2"]
    roost_clear_batch = encode_items(roost_items)
    roost_sealed = seal_content_v1(
        signer=owner,
        epoch_key=epoch_key,
        genesis=genesis,
        org_epoch=org_epoch,
        doc_epoch=0,
        resource=roost_resource,
        purpose_code=10,
        nonce=bytes([0x41]) * 24,
        plaintext=roost_clear_batch,
        additional_data=roost_aad_binding,
    )
    roost_envelope = lsce_prefix + bytes.fromhex(roost_sealed["frame"])
    roost_framed = encode_items([roost_envelope])
    roost_vectors = {
        "resource": roost_resource,
        "purposeCode": 10,
        "lscePrefix": lsce_prefix.hex(),
        "additionalData": roost_aad_binding.hex(),
        "items": [it.hex() for it in roost_items],
        "clearBatch": roost_clear_batch.hex(),
        "lsceEnvelope": roost_envelope.hex(),
        "lsceFramedMessage": roost_framed.hex(),
        **roost_sealed,
    }

    # 4. Negative / adversarial cases
    base_frame = bytes.fromhex(content_cases[0]["frame"])
    base_sig = bytes.fromhex(content_cases[0]["signature"])
    base_r = int.from_bytes(base_sig[:48], "big")
    base_s = int.from_bytes(base_sig[48:], "big")

    wrong_version_frame = seal_content_v1(
        signer=owner,
        epoch_key=epoch_key,
        genesis=genesis,
        org_epoch=org_epoch,
        doc_epoch=0,
        resource="doc",
        purpose_code=1,
        nonce=nonce,
        plaintext=b"synthetic content v1",
        version=0,
    )["frame"]
    wrong_sig_domain_frame = seal_content_v1(
        signer=owner,
        epoch_key=epoch_key,
        genesis=genesis,
        org_epoch=org_epoch,
        doc_epoch=0,
        resource="doc",
        purpose_code=1,
        nonce=nonce,
        plaintext=b"synthetic content v1",
        sig_prefix_override=b"lody-content-signature/v0\0",
    )["frame"]
    wrong_aad_domain_frame = seal_content_v1(
        signer=owner,
        epoch_key=epoch_key,
        genesis=genesis,
        org_epoch=org_epoch,
        doc_epoch=0,
        resource="doc",
        purpose_code=1,
        nonce=nonce,
        plaintext=b"synthetic content v1",
        aad_prefix_override=b"lody-content-aad/v0\0",
    )["frame"]
    bad_rpc_digest_resp = make_rpc_resp(1, 2, b'{"ok":true}', bytes([0x35]) * 24, digest=flip_bit(req_digest, 0))

    invalid_cases = [
        {
            "name": "tampered-ciphertext",
            "reason": "1-bit flip in ciphertext invalidates deviceSignature (and AEAD tag)",
            "purposeCode": 1,
            "resource": "doc",
            "additionalData": "",
            "frame": flip_bit(base_frame, 63).hex(),
        },
        {
            "name": "tampered-header-org-epoch",
            "reason": "1-bit flip in header orgEpoch invalidates deviceSignature and AAD",
            "purposeCode": 1,
            "resource": "doc",
            "additionalData": "",
            "frame": flip_bit(base_frame, 4).hex(),
        },
        {
            "name": "high-s-signature",
            "reason": "Mathematically valid ECDSA (r, n - s) must be rejected by low-S rule",
            "purposeCode": 1,
            "resource": "doc",
            "additionalData": "",
            "frame": (
                base_frame[:-96] + base_r.to_bytes(48, "big") + (P384_N - base_s).to_bytes(48, "big")
            ).hex(),
        },
        {
            "name": "wrong-version-0",
            "reason": "Content frame v0 (version = 0) must be rejected by v1 reader (§11)",
            "purposeCode": 1,
            "resource": "doc",
            "additionalData": "",
            "frame": wrong_version_frame,
        },
        {
            "name": "wrong-signature-domain-v0",
            "reason": "Signed under retired lody-content-signature/v0\\0 instead of /v1\\0",
            "purposeCode": 1,
            "resource": "doc",
            "additionalData": "",
            "frame": wrong_sig_domain_frame,
        },
        {
            "name": "wrong-aad-domain-v0",
            "reason": "Valid v1 signature but AEAD sealed with retired lody-content-aad/v0\\0 (must fail AEAD open)",
            "purposeCode": 1,
            "resource": "doc",
            "additionalData": "",
            "frame": wrong_aad_domain_frame,
        },
        {
            "name": "bound-frame-opened-as-unbound",
            "reason": "Bound frame (additionalData=abcd) must fail when opened with empty additionalData",
            "purposeCode": 1,
            "resource": "doc",
            "additionalData": "",
            "frame": content_cases[1]["frame"],
        },
        {
            "name": "truncated-below-min-overhead-174b",
            "reason": "Frame shorter than 175 B minimum overhead must be rejected",
            "purposeCode": 1,
            "resource": "doc",
            "additionalData": "",
            "frame": bytes(174).hex(),
        },
        {
            "name": "snapshot-forbidden-offset-now",
            "reason": "Snapshot continuationOffset 'now' is forbidden (§11.1)",
            "purposeCode": 2,
            "resource": "doc",
            "continuationOffset": "now",
            "frame": seal_content_v1(
                signer=owner,
                epoch_key=epoch_key,
                genesis=genesis,
                org_epoch=org_epoch,
                doc_epoch=0,
                resource="doc",
                purpose_code=2,
                nonce=nonce,
                plaintext=b"snap",
                continuation_offset="now",
            )["frame"],
        },
        {
            "name": "snapshot-forbidden-offset-minus-1",
            "reason": "Snapshot continuationOffset '-1' is forbidden (§11.1)",
            "purposeCode": 2,
            "resource": "doc",
            "continuationOffset": "-1",
            "frame": seal_content_v1(
                signer=owner,
                epoch_key=epoch_key,
                genesis=genesis,
                org_epoch=org_epoch,
                doc_epoch=0,
                resource="doc",
                purpose_code=2,
                nonce=nonce,
                plaintext=b"snap",
                continuation_offset="-1",
            )["frame"],
        },
        {
            "name": "snapshot-offset-over-3918b-sdk-limit",
            "reason": "continuationOffset of 3,919 B exceeds 3,918 B ceiling under 4,096 B sealing overhead (§11.1)",
            "purposeCode": 2,
            "resource": "doc",
            "continuationOffsetLength": 3919,
        },
        {
            "name": "rpc-response-request-digest-mismatch",
            "reason": "RPC response carries 1-bit-flipped requestDigest that does not match SHA-256(request frame)",
            "purposeCode": 9,
            "resource": rpc_resource,
            "frame": bad_rpc_digest_resp["frame"],
        },
    ]

    output = {
        "source": (
            "Independent Python reference for specs/e2ee/formats-v1.md §11-§12 and "
            "specs/roost-streams-format.md (v1) using cryptography==51.0.1, dilithium-py==1.5.1, "
            "kyber-py==1.2.0, and pynacl==1.6.2."
        ),
        "params": {
            "genesis": genesis.hex(),
            "epochKey": epoch_key.hex(),
            "orgEpoch": org_epoch,
            "docEpoch": 0,
            "ownerDeviceId": owner.device_id.hex(),
            "ownerSigningPublicKey": owner.signing_pk.hex(),
            "machineDeviceId": machine.device_id.hex(),
            "machineSigningPublicKey": machine.signing_pk.hex(),
        },
        "contentCases": content_cases,
        "rpc": rpc_vectors,
        "roost": roost_vectors,
        "invalidCases": invalid_cases,
    }
    print(json.dumps(output, indent=2))


if __name__ == "__main__":
    main()
