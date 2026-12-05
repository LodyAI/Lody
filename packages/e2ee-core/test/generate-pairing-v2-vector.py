"""Independent Python reference for Lody E2EE Account Pairing v2 test vectors (§17.1-§17.2).

Implements specs/e2ee/formats-v1.md §17.1 and §17.2:
  - 16 B pairing secret, 28-char Crockford base32 pairing string (lody-e2ee/pair-check/v1\\0),
    and HKDF-SHA-256 keys (salt = lody-e2ee/pair/v1\\0, labels lookup / request-mac / approval-mac)
  - 2-workspace PairingRequestV2 with real canonical CBOR possess/v3 possession evidence
    for each workspace, sorted strictly ascending by genesis(32)
  - 2-workspace PairingApprovalV2 (2-element rows [genesis, admissionRecordHash]) where
    workspace 1 and workspace 2 have DISTINCT approverDeviceIds, verifying that
    PairingApprovalV2.approverDeviceId selects the first row after sorting by genesis(32)
  - Negative cases: wrong approverDeviceId (second row), unsorted rows, retired v1 tag,
    tampered MAC / admissionRecordHash, legacy 3-element row with invitationDigest,
    and oversized possessionEvidence (> 16,384 B).

No TypeScript or Rust production code from this repository is used here.

Pinned dependencies:
  - cryptography==51.0.1
  - dilithium-py==1.5.1
  - kyber-py==1.2.0

Run (from packages/e2ee-core/):
  uv run --with cryptography==51.0.1 --with dilithium-py==1.5.1 --with kyber-py==1.2.0 \\
    python test/generate-pairing-v2-vector.py > test/pairing-v2-vector.json
"""

from __future__ import annotations

import hashlib
import hmac
import importlib.metadata
import json

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, ed25519, mldsa, utils
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from dilithium_py.ml_dsa import ML_DSA_65
from kyber_py.ml_kem import ML_KEM_768

EXPECTED_VERSIONS = {
    "cryptography": "51.0.1",
    "dilithium-py": "1.5.1",
    "kyber-py": "1.2.0",
}

ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
P384_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFC7634D81F4372DDF581A0DB248B0A77AECEC196ACCC52973
P384_HALF_N = (P384_N - 1) // 2

COMPOSITE_PREFIX = b"CompositeAlgorithmSignatures2025"
COMPOSITE_LABEL = b"COMPSIG-MLDSA65-ECDSA-P384-SHA512"

INFO_CONTROL_ML_DSA_65 = b"lody-e2ee/key/control-ml-dsa-65/v1\0"
INFO_CONTROL_P384 = b"lody-e2ee/key/control-p384/v1\0"
INFO_DEVICE_P384 = b"lody-e2ee/key/device-p384/v1\0"
DOMAIN_DEVICE_ID = b"lody-e2ee/device-id/v1\0"
DOMAIN_SIG_V2 = b"lody-e2ee/sig/v2\0"
DOMAIN_REC_V2 = b"lody-e2ee/rec/v2\0"
DOMAIN_POSSESS_V3 = b"lody-e2ee/possess/v3\0"
DOMAIN_POSSESS_EVIDENCE_V1 = b"lody-e2ee/possess-evidence/v1\0"
DOMAIN_EPOCH_KEY_V1 = b"lody-e2ee/epoch-key/v1\0"

PAIR_SALT = b"lody-e2ee/pair/v1\0"
PAIR_CHECK_DOMAIN = b"lody-e2ee/pair-check/v1\0"
TAG_REQUEST_V2 = "lody-e2ee/pair-request/v2"
TAG_APPROVAL_V2 = "lody-e2ee/pair-approval/v2"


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


def encode_dag_cbor(value) -> bytes:
    if value is None:
        return b"\xf6"
    if isinstance(value, bool):
        return b"\xf5" if value else b"\xf4"
    if isinstance(value, int):
        assert value >= 0
        return cbor_head(0, value)
    if isinstance(value, bytes):
        return cbor_head(2, len(value)) + value
    if isinstance(value, str):
        raw = value.encode("utf-8")
        return cbor_head(3, len(raw)) + raw
    if isinstance(value, list):
        return cbor_head(4, len(value)) + b"".join(encode_dag_cbor(item) for item in value)
    raise TypeError(type(value))


def hkdf_sha256(ikm: bytes, salt: bytes, info: bytes, length: int) -> bytes:
    prk = hmac.new(salt, ikm, hashlib.sha256).digest()
    return hmac.new(prk, info + b"\x01", hashlib.sha256).digest()[:length]


def hkdf_sha512(ikm: bytes, info: bytes, length: int) -> bytes:
    return HKDF(algorithm=hashes.SHA512(), length=length, salt=None, info=info).derive(ikm)


def encode_pairing_string(secret: bytes) -> str:
    assert len(secret) == 16
    value = int.from_bytes(secret, "big")
    body = "".join(ALPHABET[(value >> (5 * (25 - i))) & 31] for i in range(26))
    check = hashlib.sha256(PAIR_CHECK_DOMAIN + b"\x00" + secret).digest()
    bits = (check[0] << 2) | (check[1] >> 6)
    return body + ALPHABET[bits >> 5] + ALPHABET[bits & 31]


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


def sha256(data: bytes) -> bytes:
    return hashlib.sha256(data).digest()


def flip_bit(data: bytes, idx: int) -> bytes:
    b = bytearray(data)
    b[idx] ^= 0x01
    return bytes(b)


class Device:
    def __init__(self, sig_seed: bytes, enc_seed: bytes, tr_seed: bytes) -> None:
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
        self.control_pk = self.mldsa_pk + ctrl_pub
        self.encryption_pk = xwing_public_key(enc_seed)
        self.transport_pk = (
            ed25519.Ed25519PrivateKey.from_private_bytes(tr_seed).public_key().public_bytes_raw()
        )
        self.key_bundle = [self.control_pk, self.signing_pk, self.encryption_pk, self.transport_pk]
        self.device_id = sha256(
            DOMAIN_DEVICE_ID + self.control_pk + self.signing_pk + self.encryption_pk + self.transport_pk
        )

    def sign_device(self, domain: bytes, payload: bytes) -> bytes:
        return ecdsa_p384_sign_low_s(self.dev_sk, domain + payload)

    def sign_control(self, ctx: bytes, payload: bytes) -> bytes:
        return composite_sign(self.mldsa_sk, self.mldsa_pk, self.ctrl_sk, ctx, payload)


def make_possess_v3(genesis: bytes, membership_id: bytes, subject: Device) -> tuple[bytes, bytes]:
    body = [genesis, membership_id, 0, subject.key_bundle]
    body_bytes = encode_dag_cbor(body)
    ev = encode_dag_cbor(
        [
            body,
            subject.sign_device(DOMAIN_POSSESS_V3, body_bytes),
            subject.sign_control(DOMAIN_POSSESS_V3, body_bytes),
        ]
    )
    assert len(ev) <= 16384
    return ev, sha256(DOMAIN_POSSESS_EVIDENCE_V1 + ev)


def sign_ledger_record(body: list, signer: Device) -> tuple[bytes, bytes]:
    body_bytes = encode_dag_cbor(body)
    sig = signer.sign_control(DOMAIN_SIG_V2, body_bytes)
    rec = encode_dag_cbor([body, sig])
    assert len(rec) <= 8192
    return rec, sha256(DOMAIN_REC_V2 + body_bytes)


def build_workspace_chain(
    *,
    approver: Device,
    joiner: Device,
    user_id: bytes,
    membership_id: bytes,
    k0: bytes,
    cred_hash: bytes,
) -> dict:
    """Build a valid 3-record v2 ledger chain: pos 0 genesis -> pos 1 tag 9 [1,2] -> pos 2 tag 4."""
    k0_commit = sha256(DOMAIN_EPOCH_KEY_V1 + k0)
    genesis_rec, genesis_hash = sign_ledger_record(
        [2, 1, approver.key_bundle, user_id, membership_id, k0_commit], approver
    )
    tag9_rec, tag9_hash = sign_ledger_record(
        [genesis_hash, approver.device_id, [9, [1, 2]]], approver
    )
    ev, poss_digest = make_possess_v3(genesis_hash, membership_id, joiner)
    admit_rec, admit_hash = sign_ledger_record(
        [tag9_hash, approver.device_id, [4, 0, joiner.key_bundle, poss_digest]], approver
    )
    return {
        "genesis": genesis_hash,
        "membershipId": membership_id,
        "approver": approver,
        "joiner": joiner,
        "evidence": ev,
        "possessionDigest": poss_digest,
        "credentialHash": cred_hash,
        "genesisRecord": genesis_rec,
        "tag9Record": tag9_rec,
        "tag9RecordHash": tag9_hash,
        "admissionRecord": admit_rec,
        "admissionRecordHash": admit_hash,
    }


def main() -> None:
    assert_pinned_versions()

    secret = bytes(range(0xA0, 0xB0))
    pairing_str = encode_pairing_string(secret)
    lookup_id = hkdf_sha256(secret, PAIR_SALT, b"lookup", 16)
    request_key = hkdf_sha256(secret, PAIR_SALT, b"request-mac", 32)
    approval_key = hkdf_sha256(secret, PAIR_SALT, b"approval-mac", 32)

    # Two distinct workspaces with DISTINCT approving device identities on the same physical device,
    # each with a real 3-record chain (pos 0 genesis -> pos 1 tag 9 [1, 2] -> pos 2 tag 4).
    approver_1 = Device(bytes([0x01]) * 32, bytes([0x42]) * 32, bytes([0x11]) * 32)
    approver_2 = Device(bytes([0x02]) * 32, bytes([0x43]) * 32, bytes([0x12]) * 32)
    assert approver_1.device_id != approver_2.device_id

    joiner_1 = Device(bytes([0x04]) * 32, bytes([0x45]) * 32, bytes([0x14]) * 32)
    joiner_2 = Device(bytes([0x05]) * 32, bytes([0x46]) * 32, bytes([0x15]) * 32)

    ws_raw_1 = build_workspace_chain(
        approver=approver_1,
        joiner=joiner_1,
        user_id=bytes([0xA1]) * 32,
        membership_id=bytes([0xB1]) * 16,
        k0=bytes([0xE0]) * 32,
        cred_hash=sha256(b"lody-e2ee/pair-v2-cred/ws-1"),
    )
    ws_raw_2 = build_workspace_chain(
        approver=approver_2,
        joiner=joiner_2,
        user_id=bytes([0xA1]) * 32,
        membership_id=bytes([0xB2]) * 16,
        k0=bytes([0xE1]) * 32,
        cred_hash=sha256(b"lody-e2ee/pair-v2-cred/ws-2"),
    )
    assert ws_raw_1["genesis"] != ws_raw_2["genesis"]
    # Order by genesis(32) ascending so ws_a is strictly first and ws_b is strictly second
    ws_a, ws_b = sorted([ws_raw_1, ws_raw_2], key=lambda w: w["genesis"])
    assert ws_a["genesis"] < ws_b["genesis"]
    ws_a_genesis, ws_b_genesis = ws_a["genesis"], ws_b["genesis"]
    approver_ws_a, approver_ws_b = ws_a["approver"], ws_b["approver"]
    joiner_ws_a, joiner_ws_b = ws_a["joiner"], ws_b["joiner"]
    ev_a, ev_b = ws_a["evidence"], ws_b["evidence"]
    digest_a, digest_b = ws_a["possessionDigest"], ws_b["possessionDigest"]
    cred_a, cred_b = ws_a["credentialHash"], ws_b["credentialHash"]
    rec_a, admit_hash_a = ws_a["admissionRecord"], ws_a["admissionRecordHash"]
    rec_b, admit_hash_b = ws_b["admissionRecord"], ws_b["admissionRecordHash"]
    ws_a_mem, ws_b_mem = ws_a["membershipId"], ws_b["membershipId"]

    # 1. PairingRequestV2 (§17.1): sorted strictly ascending by genesis(32) -> [ws_a, ws_b]
    unsorted_req_rows = [
        [ws_b_genesis, ev_b, cred_b],
        [ws_a_genesis, ev_a, cred_a],
    ]
    req_rows = sorted(unsorted_req_rows, key=lambda r: r[0])
    assert req_rows[0][0] == ws_a_genesis and req_rows[1][0] == ws_b_genesis

    req_tuple = [
        TAG_REQUEST_V2,
        "synthetic-account",
        lookup_id,
        "requester-shows",
        "Synthetic laptop",
        1_800_000_600_000,
        req_rows,
    ]
    req_bytes = encode_dag_cbor(req_tuple)
    req_digest = sha256(req_bytes)
    req_tag = hmac.new(request_key, req_bytes, hashlib.sha256).digest()

    # 2. PairingApprovalV2 (§17.2): 2-element rows sorted by genesis(32);
    #    approverDeviceId MUST be approver_ws_a.device_id (first row after sorting by genesis).
    unsorted_app_rows = [
        [ws_b_genesis, admit_hash_b],
        [ws_a_genesis, admit_hash_a],
    ]
    app_rows = sorted(unsorted_app_rows, key=lambda r: r[0])
    assert app_rows[0][0] == ws_a_genesis and app_rows[1][0] == ws_b_genesis

    app_tuple = [
        TAG_APPROVAL_V2,
        req_digest,
        approver_ws_a.device_id,
        app_rows,
    ]
    app_bytes = encode_dag_cbor(app_tuple)
    app_tag = hmac.new(approval_key, app_bytes, hashlib.sha256).digest()

    # 4. Negative cases
    wrong_approver_bytes = encode_dag_cbor(
        [TAG_APPROVAL_V2, req_digest, approver_ws_b.device_id, app_rows]
    )
    wrong_approver_tag = hmac.new(approval_key, wrong_approver_bytes, hashlib.sha256).digest()

    unsorted_app_bytes = encode_dag_cbor(
        [TAG_APPROVAL_V2, req_digest, approver_ws_a.device_id, unsorted_app_rows]
    )
    unsorted_app_tag = hmac.new(approval_key, unsorted_app_bytes, hashlib.sha256).digest()

    wrong_tag_v1_bytes = encode_dag_cbor(
        ["lody-e2ee/pair-approval/v1", req_digest, approver_ws_a.device_id, app_rows]
    )
    wrong_tag_v1_mac = hmac.new(approval_key, wrong_tag_v1_bytes, hashlib.sha256).digest()

    legacy_3elem_rows = [
        [ws_a_genesis, admit_hash_a, bytes([0x99]) * 32],
        [ws_b_genesis, admit_hash_b, bytes([0x98]) * 32],
    ]
    legacy_3elem_bytes = encode_dag_cbor(
        [TAG_APPROVAL_V2, req_digest, approver_ws_a.device_id, legacy_3elem_rows]
    )
    legacy_3elem_tag = hmac.new(approval_key, legacy_3elem_bytes, hashlib.sha256).digest()

    unsorted_req_bytes = encode_dag_cbor(
        [
            TAG_REQUEST_V2,
            "synthetic-account",
            lookup_id,
            "requester-shows",
            "Synthetic laptop",
            1_800_000_600_000,
            unsorted_req_rows,
        ]
    )
    unsorted_req_tag = hmac.new(request_key, unsorted_req_bytes, hashlib.sha256).digest()

    oversize_req_bytes = encode_dag_cbor(
        [
            TAG_REQUEST_V2,
            "synthetic-account",
            lookup_id,
            "requester-shows",
            "Synthetic laptop",
            1_800_000_600_000,
            [[ws_a_genesis, bytes(16385), cred_a]],
        ]
    )
    oversize_req_tag = hmac.new(request_key, oversize_req_bytes, hashlib.sha256).digest()

    invalid_cases = [
        {
            "name": "approval-wrong-approver-second-row",
            "reason": "Multi-workspace approval uses workspace B's approverDeviceId instead of first sorted row (workspace A) (§17.2)",
            "expectedApproverDeviceId": approver_ws_a.device_id.hex(),
            "usedApproverDeviceId": approver_ws_b.device_id.hex(),
            "approvalBytes": wrong_approver_bytes.hex(),
            "approvalTag": wrong_approver_tag.hex(),
        },
        {
            "name": "approval-unsorted-rows",
            "reason": "Approval rows are not sorted strictly ascending by genesis(32) (§17.2)",
            "approvalBytes": unsorted_app_bytes.hex(),
            "approvalTag": unsorted_app_tag.hex(),
        },
        {
            "name": "approval-wrong-domain-tag-v1",
            "reason": "Tuple tag uses retired lody-e2ee/pair-approval/v1 instead of /v2",
            "approvalBytes": wrong_tag_v1_bytes.hex(),
            "approvalTag": wrong_tag_v1_mac.hex(),
        },
        {
            "name": "approval-tampered-mac",
            "reason": "1-bit flip in approvalTag fails HMAC-SHA256 verification",
            "approvalBytes": app_bytes.hex(),
            "approvalTag": flip_bit(app_tag, 0).hex(),
        },
        {
            "name": "approval-tampered-admission-hash",
            "reason": "1-bit flip in row 0 admissionRecordHash fails approvalTag MAC",
            "approvalBytes": encode_dag_cbor(
                [
                    TAG_APPROVAL_V2,
                    req_digest,
                    approver_ws_a.device_id,
                    [[ws_a_genesis, flip_bit(admit_hash_a, 0)], [ws_b_genesis, admit_hash_b]],
                ]
            ).hex(),
            "approvalTag": app_tag.hex(),
        },
        {
            "name": "approval-legacy-3-element-row",
            "reason": "Approval rows must be 2-element tuples [genesis, admissionRecordHash]; legacy 3-element invitationDigest row is invalid (§17.2)",
            "approvalBytes": legacy_3elem_bytes.hex(),
            "approvalTag": legacy_3elem_tag.hex(),
        },
        {
            "name": "request-unsorted-rows",
            "reason": "Request rows are not sorted strictly ascending by genesis(32) (§17.1)",
            "requestBytes": unsorted_req_bytes.hex(),
            "requestTag": unsorted_req_tag.hex(),
        },
        {
            "name": "request-tampered-mac",
            "reason": "1-bit flip in requestTag fails HMAC-SHA256 verification",
            "requestBytes": req_bytes.hex(),
            "requestTag": flip_bit(req_tag, 0).hex(),
        },
        {
            "name": "request-oversize-evidence-16385b",
            "reason": "possessionEvidence of 16,385 B exceeds 16,384 B cap (§17.1)",
            "requestBytes": oversize_req_bytes.hex(),
            "requestTag": oversize_req_tag.hex(),
        },
    ]

    output = {
        "source": (
            "Independent Python reference for specs/e2ee/formats-v1.md §17.1-§17.2 "
            "(2-workspace account pairing v2 with distinct per-workspace approverDeviceIds) "
            "using cryptography==51.0.1, dilithium-py==1.5.1, and kyber-py==1.2.0."
        ),
        "secret": secret.hex(),
        "pairingString": pairing_str,
        "lookupId": lookup_id.hex(),
        "requestKey": request_key.hex(),
        "approvalKey": approval_key.hex(),
        "workspaces": [
            {
                "name": "workspace-a-first-after-sort",
                "genesis": ws_a_genesis.hex(),
                "membershipId": ws_a_mem.hex(),
                "approverDeviceId": approver_ws_a.device_id.hex(),
                "joinerDeviceId": joiner_ws_a.device_id.hex(),
                "possessionDigest": digest_a.hex(),
                "credentialHash": cred_a.hex(),
                "genesisRecordHex": ws_a["genesisRecord"].hex(),
                "tag9RecordHash": ws_a["tag9RecordHash"].hex(),
                "tag9RecordHex": ws_a["tag9Record"].hex(),
                "admissionRecordHash": admit_hash_a.hex(),
                "admissionRecordHex": rec_a.hex(),
            },
            {
                "name": "workspace-b-second-after-sort",
                "genesis": ws_b_genesis.hex(),
                "membershipId": ws_b_mem.hex(),
                "approverDeviceId": approver_ws_b.device_id.hex(),
                "joinerDeviceId": joiner_ws_b.device_id.hex(),
                "possessionDigest": digest_b.hex(),
                "credentialHash": cred_b.hex(),
                "genesisRecordHex": ws_b["genesisRecord"].hex(),
                "tag9RecordHash": ws_b["tag9RecordHash"].hex(),
                "tag9RecordHex": ws_b["tag9Record"].hex(),
                "admissionRecordHash": admit_hash_b.hex(),
                "admissionRecordHex": rec_b.hex(),
            },
        ],
        "request": {
            "account": "synthetic-account",
            "direction": "requester-shows",
            "deviceName": "Synthetic laptop",
            "expiresAt": 1_800_000_600_000,
            "requestBytes": req_bytes.hex(),
            "requestDigest": req_digest.hex(),
            "requestTag": req_tag.hex(),
        },
        "approval": {
            "selectedApproverDeviceId": approver_ws_a.device_id.hex(),
            "selectionRule": "First row after sorting rows strictly ascending by genesis(32) (§17.2)",
            "approvalBytes": app_bytes.hex(),
            "approvalTag": app_tag.hex(),
        },
        "invalidCases": invalid_cases,
    }
    print(json.dumps(output, indent=2))


if __name__ == "__main__":
    main()
