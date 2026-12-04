"""Independent Python reference for Lody E2EE machine pairing v2 test vectors (§15-§16).

Implements specs/e2ee/formats-v1.md §15 and §16:
  - Device credential binding (lody-e2ee/device-credential-binding/v2\\0)
  - Remote machine offer (lody-e2ee/machine-offer/v2\\0, version 2)
  - Machine confirmation summary (lody-e2ee/machine-summary/v2\\0, SHA-256 fingerprint)
  - Machine bootstrap record (lody-e2ee/machine-bootstrap/v2\\0)
  - Same-machine handoff (/e2ee/pairing local socket, version 2: prepare/response/activate)

No TypeScript or Rust production code from this repository is used here.

Pinned dependencies:
  - cryptography==51.0.1
  - dilithium-py==1.5.1
  - kyber-py==1.2.0

Run (from packages/e2ee-core/):
  uv run --with cryptography==51.0.1 --with dilithium-py==1.5.1 --with kyber-py==1.2.0 \\
    python test/generate-machine-pairing-v2-vector.py > test/machine-pairing-v2-vector.json
"""

from __future__ import annotations

import hashlib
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

P384_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFC7634D81F4372DDF581A0DB248B0A77AECEC196ACCC52973
P384_HALF_N = (P384_N - 1) // 2

COMPOSITE_PREFIX = b"CompositeAlgorithmSignatures2025"
COMPOSITE_LABEL = b"COMPSIG-MLDSA65-ECDSA-P384-SHA512"

INFO_CONTROL_ML_DSA_65 = b"lody-e2ee/key/control-ml-dsa-65/v1\0"
INFO_CONTROL_P384 = b"lody-e2ee/key/control-p384/v1\0"
INFO_DEVICE_P384 = b"lody-e2ee/key/device-p384/v1\0"
DOMAIN_DEVICE_ID = b"lody-e2ee/device-id/v1\0"
DOMAIN_POSSESS_V3 = b"lody-e2ee/possess/v3\0"
DOMAIN_POSSESS_EVIDENCE_V1 = b"lody-e2ee/possess-evidence/v1\0"

DOMAIN_CRED_BINDING_V2 = b"lody-e2ee/device-credential-binding/v2\0"
DOMAIN_MACHINE_OFFER_V2 = b"lody-e2ee/machine-offer/v2\0"
DOMAIN_MACHINE_SUMMARY_V2 = "lody-e2ee/machine-summary/v2\0"
DOMAIN_MACHINE_BOOTSTRAP_V2 = b"lody-e2ee/machine-bootstrap/v2\0"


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


def hkdf_sha512(ikm: bytes, info: bytes, length: int) -> bytes:
    return HKDF(algorithm=hashes.SHA512(), length=length, salt=None, info=info).derive(ikm)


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
    mldsa_sk: bytes,
    mldsa_pk: bytes,
    ctrl_sk: ec.EllipticCurvePrivateKey,
    ctx: bytes,
    message: bytes,
) -> bytes:
    m_prime = (
        COMPOSITE_PREFIX + COMPOSITE_LABEL + bytes([len(ctx)]) + ctx + hashlib.sha512(message).digest()
    )
    mldsa_sig = ML_DSA_65.sign(mldsa_sk, m_prime, ctx=COMPOSITE_LABEL, deterministic=True)
    mldsa.MLDSA65PublicKey.from_public_bytes(mldsa_pk).verify(
        mldsa_sig, m_prime, context=COMPOSITE_LABEL
    )
    return mldsa_sig + ecdsa_p384_sign_low_s(ctrl_sk, m_prime)


def sha256(data: bytes) -> bytes:
    return hashlib.sha256(data).digest()


def flip_bit(data: bytes, idx: int = 0) -> bytes:
    b = bytearray(data)
    b[idx] ^= 0x01
    return bytes(b)


class Device:
    def __init__(self, name: str, sig_seed: bytes, enc_seed: bytes, tr_seed: bytes) -> None:
        self.name = name
        xi = hkdf_sha512(sig_seed, INFO_CONTROL_ML_DSA_65, 32)
        self.mldsa_pk, self.mldsa_sk = ML_DSA_65.key_derive(xi)
        ctrl_d = (int.from_bytes(hkdf_sha512(sig_seed, INFO_CONTROL_P384, 56), "big") % (P384_N - 1)) + 1
        self.ctrl_sk = ec.derive_private_key(ctrl_d, ec.SECP384R1())
        self.ctrl_p384_pk = self.ctrl_sk.public_key().public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
        )
        dev_d = (int.from_bytes(hkdf_sha512(sig_seed, INFO_DEVICE_P384, 56), "big") % (P384_N - 1)) + 1
        self.dev_sk = ec.derive_private_key(dev_d, ec.SECP384R1())
        self.signing_pk = self.dev_sk.public_key().public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
        )
        self.control_pk = self.mldsa_pk + self.ctrl_p384_pk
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


def main() -> None:
    assert_pinned_versions()

    # Reuse Part 1/2 Owner seeds + Machine-1 seeds
    approver = Device("owner-approver", bytes([0x01]) * 32, bytes([0x42]) * 32, bytes([0x11]) * 32)
    machine = Device("owner-machine-1", bytes([0x06]) * 32, bytes([0x47]) * 32, bytes([0x16]) * 32)

    account_id = "acct_01JTEST"
    workspace_id = "ws_01JTEST"
    genesis = bytes([0x21]) * 32
    checkpoint_hash_129 = bytes([0x29]) * 32
    membership_id = bytes([0xB1]) * 16
    pairing_session_id = bytes([0x31]) * 16
    credential_hash = sha256(b"lody-e2ee/synthetic-machine-credential/v1")
    token = bytes([0x41]) * 32
    machine_id = "machine/é"
    machine_id_utf8 = machine_id.encode("utf-8")
    deployment_url = "https://api.lody.test"
    ingress_url = "https://streams.lody.test"
    expires_at = 1_800_000_000_000

    # Real possess/v3 machine evidence for machine_id
    ev_body = [genesis, membership_id, 1, machine.key_bundle, machine_id_utf8]
    ev_body_bytes = encode_cbor(ev_body)
    ev_bytes = encode_cbor(
        [
            ev_body,
            machine.sign_device(DOMAIN_POSSESS_V3, ev_body_bytes),
            machine.sign_control(DOMAIN_POSSESS_V3, ev_body_bytes),
        ]
    )
    possession_digest = sha256(DOMAIN_POSSESS_EVIDENCE_V1 + ev_bytes)

    # 1. Device credential binding (§15)
    cred_payload = genesis + pairing_session_id + machine.device_id + credential_hash
    assert len(cred_payload) == 112
    cred_sig = machine.sign_device(DOMAIN_CRED_BINDING_V2, cred_payload)
    cred_r = int.from_bytes(cred_sig[:48], "big")
    cred_s = int.from_bytes(cred_sig[48:], "big")

    credential_binding = {
        "domain": DOMAIN_CRED_BINDING_V2.decode("ascii"),
        "signerPublicKey": machine.signing_pk.hex(),
        "genesis": genesis.hex(),
        "pairingSessionId": pairing_session_id.hex(),
        "deviceId": machine.device_id.hex(),
        "credentialHash": credential_hash.hex(),
        "payloadHex": cred_payload.hex(),
        "signingInputHex": (DOMAIN_CRED_BINDING_V2 + cred_payload).hex(),
        "signature": cred_sig.hex(),
        "invalidCases": [
            {
                "name": "tampered-credential-hash",
                "reason": "1-bit flip in credentialHash invalidates deviceSignature",
                "payloadHex": flip_bit(cred_payload, 111).hex(),
                "signature": cred_sig.hex(),
            },
            {
                "name": "wrong-domain-v1",
                "reason": "Signed under retired v1 domain instead of lody-e2ee/device-credential-binding/v2\\0",
                "payloadHex": cred_payload.hex(),
                "signature": machine.sign_device(
                    b"lody-e2ee/device-credential-binding/v1\0", cred_payload
                ).hex(),
            },
            {
                "name": "high-s-signature",
                "reason": "Mathematically valid ECDSA signature (r, n - s) must be rejected by low-S rule",
                "payloadHex": cred_payload.hex(),
                "signature": (
                    cred_r.to_bytes(48, "big") + (P384_N - cred_s).to_bytes(48, "big")
                ).hex(),
            },
            {
                "name": "payload-length-111b",
                "reason": "Credential binding payload must be exact 112 bytes",
                "payloadHex": cred_payload[:-1].hex(),
                "signature": cred_sig.hex(),
            },
        ],
    }

    # 2. Remote machine offer v2 (§15, §16.1)
    def make_offer(cp_pos: int, cp_hash: bytes) -> tuple[dict, bytes, bytes]:
        tuple_val = [
            account_id,
            workspace_id,
            genesis.hex(),
            membership_id.hex(),
            approver.device_id.hex(),
            approver.signing_pk.hex(),
            cp_pos,
            cp_hash.hex(),
            pairing_session_id.hex(),
            deployment_url,
            ingress_url,
            expires_at,
            token.hex(),
        ]
        payload = compact_json_bytes(tuple_val)
        sig = approver.sign_device(DOMAIN_MACHINE_OFFER_V2, payload)
        offer_obj = {
            "version": 2,
            "accountId": account_id,
            "workspaceId": workspace_id,
            "genesisHash": genesis.hex(),
            "membershipId": membership_id.hex(),
            "approverDeviceId": approver.device_id.hex(),
            "approverSigningPublicKey": approver.signing_pk.hex(),
            "checkpointPosition": cp_pos,
            "checkpointHash": cp_hash.hex(),
            "pairingSessionId": pairing_session_id.hex(),
            "deploymentUrl": deployment_url,
            "ingressUrl": ingress_url,
            "expiresAt": expires_at,
            "token": token.hex(),
            "signature": sig.hex(),
        }
        return offer_obj, payload, sig

    offer_pos0, offer0_payload, _ = make_offer(0, genesis)
    offer_pos129, offer129_payload, offer129_sig = make_offer(129, checkpoint_hash_129)

    bad_offer_pos15, _, _ = make_offer(15, checkpoint_hash_129)
    bad_offer_pos0_mismatch, _, _ = make_offer(0, checkpoint_hash_129)
    bad_offer_wrong_domain = dict(offer_pos129)
    bad_offer_wrong_domain["signature"] = approver.sign_device(
        b"lody-e2ee-machine-offer-v1", offer129_payload
    ).hex()
    bad_offer_tampered = dict(offer_pos129)
    bad_offer_tampered["expiresAt"] = expires_at + 1

    machine_offers = {
        "domain": DOMAIN_MACHINE_OFFER_V2.decode("ascii"),
        "validCases": [
            {
                "name": "checkpoint-0-genesis",
                "signingPayloadUtf8": offer0_payload.decode("utf-8"),
                "signingInputHex": (DOMAIN_MACHINE_OFFER_V2 + offer0_payload).hex(),
                "offer": offer_pos0,
            },
            {
                "name": "checkpoint-129",
                "signingPayloadUtf8": offer129_payload.decode("utf-8"),
                "signingInputHex": (DOMAIN_MACHINE_OFFER_V2 + offer129_payload).hex(),
                "offer": offer_pos129,
            },
        ],
        "invalidCases": [
            {
                "name": "tampered-expires-at",
                "reason": "Modified expiresAt invalidates approver deviceSignature",
                "offer": bad_offer_tampered,
            },
            {
                "name": "wrong-domain-v1",
                "reason": "Signed under retired lody-e2ee-machine-offer-v1 instead of lody-e2ee/machine-offer/v2\\0",
                "offer": bad_offer_wrong_domain,
            },
            {
                "name": "checkpoint-position-not-multiple-of-129",
                "reason": "checkpointPosition must be 0 or 129*k (k >= 1); 15 is out of bounds (§16.1)",
                "offer": bad_offer_pos15,
            },
            {
                "name": "checkpoint-0-hash-mismatch",
                "reason": "When checkpointPosition == 0, checkpointHash MUST equal genesisHash (§16.1)",
                "offer": bad_offer_pos0_mismatch,
            },
        ],
    }

    # 3. Machine confirmation summary v2 (§16.1)
    def compute_summary(domain_str: str, protection: str, poss_digest_hex: str) -> tuple[bytes, bytes]:
        arr = [
            domain_str,
            offer_pos129["accountId"],
            offer_pos129["workspaceId"],
            offer_pos129["genesisHash"],
            offer_pos129["membershipId"],
            offer_pos129["approverDeviceId"],
            offer_pos129["pairingSessionId"],
            machine_id,
            machine.device_id.hex(),
            poss_digest_hex,
            credential_hash.hex(),
            cred_sig.hex(),
            protection,
        ]
        raw_json = compact_json_bytes(arr)
        return raw_json, sha256(raw_json)

    summary_json, summary_digest = compute_summary(
        DOMAIN_MACHINE_SUMMARY_V2, "os-keystore", possession_digest.hex()
    )
    summary_hex = summary_digest.hex()
    wrong_domain_summary_json, wrong_domain_summary_digest = compute_summary(
        "lody-e2ee-machine-summary-v1", "os-keystore", possession_digest.hex()
    )
    tampered_prot_json, tampered_prot_digest = compute_summary(
        DOMAIN_MACHINE_SUMMARY_V2, "file", possession_digest.hex()
    )

    machine_summary = {
        "domain": DOMAIN_MACHINE_SUMMARY_V2,
        "possessionEvidenceHex": ev_bytes.hex(),
        "possessionDigest": possession_digest.hex(),
        "inputJsonUtf8": summary_json.decode("utf-8"),
        "summaryHex": summary_hex,
        "summaryGroups": [summary_hex[i : i + 8] for i in range(0, 64, 8)],
        "invalidCases": [
            {
                "name": "wrong-domain-v1",
                "reason": "Using retired lody-e2ee-machine-summary-v1 produces a different fingerprint",
                "inputJsonUtf8": wrong_domain_summary_json.decode("utf-8"),
                "summaryHex": wrong_domain_summary_digest.hex(),
            },
            {
                "name": "tampered-protection-mode",
                "reason": "Changing protection from os-keystore to file changes the summary fingerprint",
                "inputJsonUtf8": tampered_prot_json.decode("utf-8"),
                "summaryHex": tampered_prot_digest.hex(),
            },
        ],
    }

    # 4. Machine bootstrap record v2 (§15)
    boot_with_ingress_tuple = [
        account_id,
        workspace_id,
        genesis.hex(),
        machine.device_id.hex(),
        machine_id,
        deployment_url,
        ingress_url,
    ]
    boot_with_ingress_bytes = compact_json_bytes(boot_with_ingress_tuple)
    boot_with_ingress_sig = machine.sign_device(DOMAIN_MACHINE_BOOTSTRAP_V2, boot_with_ingress_bytes)

    boot_no_ingress_tuple = [
        account_id,
        workspace_id,
        genesis.hex(),
        machine.device_id.hex(),
        machine_id,
        deployment_url,
    ]
    boot_no_ingress_bytes = compact_json_bytes(boot_no_ingress_tuple)
    boot_no_ingress_sig = machine.sign_device(DOMAIN_MACHINE_BOOTSTRAP_V2, boot_no_ingress_bytes)

    machine_bootstrap = {
        "domain": DOMAIN_MACHINE_BOOTSTRAP_V2.decode("ascii"),
        "signerPublicKey": machine.signing_pk.hex(),
        "validCases": [
            {
                "name": "with-ingress-url",
                "tuple": boot_with_ingress_tuple,
                "signingPayloadUtf8": boot_with_ingress_bytes.decode("utf-8"),
                "signingInputHex": (DOMAIN_MACHINE_BOOTSTRAP_V2 + boot_with_ingress_bytes).hex(),
                "signature": boot_with_ingress_sig.hex(),
            },
            {
                "name": "without-ingress-url",
                "tuple": boot_no_ingress_tuple,
                "signingPayloadUtf8": boot_no_ingress_bytes.decode("utf-8"),
                "signingInputHex": (DOMAIN_MACHINE_BOOTSTRAP_V2 + boot_no_ingress_bytes).hex(),
                "signature": boot_no_ingress_sig.hex(),
            },
        ],
        "invalidCases": [
            {
                "name": "tampered-deployment-url",
                "reason": "Modified deploymentUrl invalidates signature",
                "tuple": [
                    account_id,
                    workspace_id,
                    genesis.hex(),
                    machine.device_id.hex(),
                    machine_id,
                    "https://evil.lody.test",
                    ingress_url,
                ],
                "signature": boot_with_ingress_sig.hex(),
            },
            {
                "name": "wrong-domain-v1",
                "reason": "Signed under retired lody-e2ee-machine-bootstrap-v1 instead of lody-e2ee/machine-bootstrap/v2\\0",
                "tuple": boot_with_ingress_tuple,
                "signature": machine.sign_device(
                    b"lody-e2ee-machine-bootstrap-v1", boot_with_ingress_bytes
                ).hex(),
            },
        ],
    }

    # 5. Same-machine handoff (/e2ee/pairing local socket, version 2, §16.2)
    prepare_req = {
        "version": 2,
        "type": "prepare",
        "machineId": machine_id,
        "accountId": account_id,
        "workspaceId": workspace_id,
        "genesisHash": genesis.hex(),
        "approverDeviceId": approver.device_id.hex(),
        "approverSigningPublicKey": approver.signing_pk.hex(),
        "checkpointPosition": 129,
        "checkpointHash": checkpoint_hash_129.hex(),
        "membershipId": membership_id.hex(),
        "pairingSessionId": pairing_session_id.hex(),
    }
    prepare_res = {
        "ok": True,
        "version": 2,
        "type": "prepare",
        "machineId": machine_id,
        "pairingSessionId": pairing_session_id.hex(),
        "deviceId": machine.device_id.hex(),
        "possessionEvidenceHex": ev_bytes.hex(),
        "credentialHash": credential_hash.hex(),
        "bindingSignature": cred_sig.hex(),
        "protection": "os-keystore",
    }
    activate_req = {
        "version": 2,
        "type": "activate",
        "machineId": machine_id,
        "accountId": account_id,
        "workspaceId": workspace_id,
        "genesisHash": genesis.hex(),
        "approverDeviceId": approver.device_id.hex(),
        "approverSigningPublicKey": approver.signing_pk.hex(),
        "checkpointPosition": 129,
        "checkpointHash": checkpoint_hash_129.hex(),
        "pairingSessionId": pairing_session_id.hex(),
        "machineDeviceId": machine.device_id.hex(),
    }

    bad_prepare_res_oversize = dict(prepare_res)
    bad_prepare_res_oversize["possessionEvidenceHex"] = "00" * 16385  # 32,770 hex chars > 32,768

    same_machine_handoff = {
        "prepareRequest": prepare_req,
        "prepareResponse": prepare_res,
        "activateRequest": activate_req,
        "invalidCases": [
            {
                "name": "prepare-response-evidence-over-16kib",
                "reason": "possessionEvidenceHex length 32,770 exceeds 32,768 hex char (16 KiB) cap (§16.2)",
                "prepareResponse": bad_prepare_res_oversize,
            },
            {
                "name": "prepare-request-wrong-version-1",
                "reason": "Handoff version must be 2",
                "prepareRequest": {**prepare_req, "version": 1},
            },
        ],
    }

    output = {
        "source": (
            "Independent Python reference for specs/e2ee/formats-v1.md §15-§16 (machine pairing v2) "
            "using cryptography==51.0.1, dilithium-py==1.5.1, and kyber-py==1.2.0."
        ),
        "actors": {
            "approverDeviceId": approver.device_id.hex(),
            "approverSigningPublicKey": approver.signing_pk.hex(),
            "machineDeviceId": machine.device_id.hex(),
            "machineSigningPublicKey": machine.signing_pk.hex(),
        },
        "credentialBinding": credential_binding,
        "machineOffers": machine_offers,
        "machineSummary": machine_summary,
        "machineBootstrap": machine_bootstrap,
        "sameMachineHandoff": same_machine_handoff,
    }
    print(json.dumps(output, indent=2))


if __name__ == "__main__":
    main()
