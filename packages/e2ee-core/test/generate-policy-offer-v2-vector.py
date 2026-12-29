"""Independent Python reference for Lody E2EE Machine-Sharing Policy v4 and Member-Invitation Offer v2 vectors (§18).

Implements specs/e2ee/formats-v1.md §18.1 and §18.2:
  - Member-Invitation Offer v2 (lody-e2ee/member-offer/v2\\0 composite signature, modes 1=email & 2=link)
  - Member-Join Key Package v2 (single UTF-8 JSON object carrying join-evidence/v1)
  - Machine-Sharing Policy Frame v4 (Content Frame v1 + MachineSharingPlaintextV4 +
    MachineSharingPolicyV4 rev 1 & rev 2 + composite sessions sort order "aa" < "a")

No TypeScript or Rust production code from this repository is used here.

Pinned dependencies:
  - cryptography==51.0.1
  - dilithium-py==1.5.1
  - kyber-py==1.2.0
  - pynacl==1.6.2

Run (from packages/e2ee-core/):
  uv run --with cryptography==51.0.1 --with dilithium-py==1.5.1 --with kyber-py==1.2.0 --with pynacl==1.6.2 \\
    python test/generate-policy-offer-v2-vector.py > test/policy-offer-v2-vector.json
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import importlib.metadata
import json
import struct

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, ed25519, mldsa, utils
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

COMPOSITE_PREFIX = b"CompositeAlgorithmSignatures2025"
COMPOSITE_LABEL = b"COMPSIG-MLDSA65-ECDSA-P384-SHA512"

INFO_CONTROL_ML_DSA_65 = b"lody-e2ee/key/control-ml-dsa-65/v1\0"
INFO_CONTROL_P384 = b"lody-e2ee/key/control-p384/v1\0"
INFO_DEVICE_P384 = b"lody-e2ee/key/device-p384/v1\0"
DOMAIN_DEVICE_ID = b"lody-e2ee/device-id/v1\0"

DOMAIN_MEMBER_OFFER_V2 = b"lody-e2ee/member-offer/v2\0"
DOMAIN_JOIN_EVIDENCE_V1 = b"lody-e2ee/join-evidence/v1\0"
DOMAIN_CRED_BINDING_V2 = b"lody-e2ee/device-credential-binding/v2\0"
DOMAIN_MACHINE_SHARING_V4 = b"lody-e2ee/machine-sharing/v4\0"

SALT_CONTENT_V1 = b"lody-content-hkdf/v1\0"
INFO_DOC_KEY_V1 = b"lody-document-key/v1\0"
AAD_BOUND_V1 = b"lody-content-aad-bound/v1\0"
SIG_BOUND_V1 = b"lody-content-signature-bound/v1\0"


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


def b64url_unpadded(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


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


def seal_policy_frame_v4(
    *,
    outer_signer: Device,
    epoch_key: bytes,
    genesis: bytes,
    org_epoch: int,
    resource: str,
    nonce: bytes,
    plaintext: bytes,
    additional_data: bytes = DOMAIN_MACHINE_SHARING_V4,
) -> dict:
    res_bytes = resource.encode("ascii")
    d_ctx = genesis + struct.pack(">IHH", org_epoch, 0, len(res_bytes)) + res_bytes
    c_ctx = d_ctx + bytes([1])  # purpose = 1 (doc-update)
    key = hkdf_sha256_32(SALT_CONTENT_V1, epoch_key, INFO_DOC_KEY_V1 + d_ctx)
    header = bytes([1]) + struct.pack(">IH", org_epoch, 0) + outer_signer.device_id
    bind_tail = struct.pack(">H", len(additional_data)) + additional_data
    aad = AAD_BOUND_V1 + c_ctx + bind_tail + header
    ct_and_tag = crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, aad, nonce, key)
    assert crypto_aead_xchacha20poly1305_ietf_decrypt(ct_and_tag, aad, nonce, key) == plaintext
    unsigned = header + nonce + ct_and_tag
    outer_sig = ecdsa_p384_sign_low_s(outer_signer.dev_sk, SIG_BOUND_V1 + c_ctx + bind_tail + unsigned)
    frame = unsigned + outer_sig
    assert len(frame) <= 269_487
    return {
        "frameHex": frame.hex(),
        "frameDigest": sha256(frame).hex(),
        "outerSignature": outer_sig.hex(),
    }


def session_sort_key(row: list) -> str:
    sid, audience, _ = row
    if audience == 0:
        return f"{sid.hex()}:0"
    return f"{sid.hex()}:1{audience.hex()}"


def main() -> None:
    assert_pinned_versions()

    owner = Device(bytes([0x01]) * 32, bytes([0x42]) * 32, bytes([0x11]) * 32)
    bob = Device(bytes([0x02]) * 32, bytes([0x43]) * 32, bytes([0x12]) * 32)
    machine = Device(bytes([0x06]) * 32, bytes([0x47]) * 32, bytes([0x16]) * 32)

    workspace_id = "ws_01JTEST"
    workspace_id_utf8 = workspace_id.encode("utf-8")
    genesis = bytes([0x21]) * 32
    head_129 = bytes([0x29]) * 32
    owner_mem = bytes([0xB1]) * 16
    user_bob = bytes([0xA2]) * 32
    machine_id = "machine/é"
    machine_id_utf8 = machine_id.encode("utf-8")
    epoch_key = bytes([0xE1]) * 32
    org_epoch = 1

    # --- 1. Member-Invitation Offer v2 & Join Key Package v2 (§18.1) ---
    token_email = bytes([0x61]) * 32
    token_link = bytes([0x62]) * 32
    expires_at = 1_800_000_000_000

    def make_member_offer(
        name: str,
        mode: int,
        token: bytes,
        cp_pos: int,
        cp_hash: bytes,
        *,
        ctx: bytes = DOMAIN_MEMBER_OFFER_V2,
    ) -> dict:
        body = [genesis, workspace_id_utf8, owner.device_id, token, mode, expires_at, cp_pos, cp_hash]
        body_bytes = encode_cbor(body)
        sig = owner.sign_control(ctx, body_bytes)
        return {
            "name": name,
            "mode": mode,
            "checkpointPosition": cp_pos,
            "checkpointHash": cp_hash.hex(),
            "token": token.hex(),
            "expiresAt": expires_at,
            "bodyHex": body_bytes.hex(),
            "compositeSignature": sig.hex(),
        }

    offer_email = make_member_offer("email-mode-checkpoint-0", 1, token_email, 0, genesis)
    offer_link = make_member_offer("link-mode-checkpoint-129", 2, token_link, 129, head_129)

    link_sig = bytes.fromhex(offer_link["compositeSignature"])
    link_ec_r = int.from_bytes(link_sig[3309 : 3309 + 48], "big")
    link_ec_s = int.from_bytes(link_sig[3309 + 48 :], "big")

    # Join Key Package v2 (using Bob's join-evidence/v1 + credential binding)
    req_id = bytes([0xC1]) * 16
    join_ev_body = [genesis, req_id, user_bob, bob.key_bundle, expires_at]
    join_ev_body_bytes = encode_cbor(join_ev_body)
    join_ev_bytes = encode_cbor(
        [
            join_ev_body,
            bob.sign_device(DOMAIN_JOIN_EVIDENCE_V1, join_ev_body_bytes),
            bob.sign_control(DOMAIN_JOIN_EVIDENCE_V1, join_ev_body_bytes),
        ]
    )
    cred_hash = sha256(b"lody-e2ee/synthetic-member-credential/v1")
    binding_sig = bob.sign_device(
        DOMAIN_CRED_BINDING_V2, genesis + req_id + bob.device_id + cred_hash
    )
    join_key_package = {
        "version": 2,
        "evidenceHex": join_ev_bytes.hex(),
        "credentialHash": cred_hash.hex(),
        "bindingSignature": binding_sig.hex(),
    }
    join_pkg_json = json.dumps(join_key_package, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    assert len(join_pkg_json) <= 40_960

    member_offers = {
        "domain": DOMAIN_MEMBER_OFFER_V2.decode("ascii"),
        "endorserDeviceId": owner.device_id.hex(),
        "endorserControlPublicKey": owner.control_pk.hex(),
        "validCases": [offer_email, offer_link],
        "joinKeyPackageV2": {
            "requestId": req_id.hex(),
            "joinerDeviceId": bob.device_id.hex(),
            "joinerSigningPublicKey": bob.signing_pk.hex(),
            "package": join_key_package,
            "packageJsonBytes": len(join_pkg_json),
        },
        "invalidCases": [
            {
                "name": "tampered-body-valid-cbor",
                "reason": "Structurally valid CBOR body with expiresAt + 1 invalidates composite signature",
                "bodyHex": encode_cbor(
                    [genesis, workspace_id_utf8, owner.device_id, token_link, 2, expires_at + 1, 129, head_129]
                ).hex(),
                "compositeSignature": offer_link["compositeSignature"],
            },
            {
                "name": "tampered-mldsa-only",
                "reason": "Valid CBOR body and valid P-384 component, but 1-bit flip in ML-DSA-65 signature",
                "bodyHex": offer_link["bodyHex"],
                "compositeSignature": (flip_bit(link_sig[:3309], 0) + link_sig[3309:]).hex(),
            },
            {
                "name": "wrong-domain-ctx-v1",
                "reason": "Signed with retired ctx lody-e2ee/member-offer/v1\\0 instead of /v2\\0",
                **make_member_offer(
                    "wrong-ctx", 2, token_link, 129, head_129, ctx=b"lody-e2ee/member-offer/v1\0"
                ),
            },
            {
                "name": "high-s-ecdsa-component",
                "reason": "Valid ML-DSA-65 + mathematically valid high-S ECDSA component must be rejected",
                "bodyHex": offer_link["bodyHex"],
                "compositeSignature": (
                    link_sig[:3309]
                    + link_ec_r.to_bytes(48, "big")
                    + (P384_N - link_ec_s).to_bytes(48, "big")
                ).hex(),
            },
            {
                "name": "out-of-bounds-mode-3",
                "reason": "Offer mode must be 1 (email) or 2 (link); mode 3 is invalid (§18.1)",
                **make_member_offer("bad-mode", 3, token_link, 129, head_129),
            },
            {
                "name": "checkpoint-position-15",
                "reason": "checkpointPosition must be 0 or 129*k; 15 is invalid (§18.1)",
                **make_member_offer("bad-cp-pos", 2, token_link, 15, head_129),
            },
            {
                "name": "checkpoint-0-hash-mismatch",
                "reason": "When checkpointPosition == 0, checkpointHash MUST equal genesisHash (§18.1)",
                **make_member_offer("bad-cp0-hash", 1, token_email, 0, head_129),
            },
        ],
    }

    # --- 2. Machine-Sharing Policy Frame v4 (§18.2) ---
    generation_id = machine.device_id
    policy_resource = f"machine-access:{b64url_unpadded(machine_id_utf8)}:{owner_mem.hex()}:{generation_id.hex()}"

    # Sessions demonstrating composite ASCII sort key: "aa" ("6161:0") sorts BEFORE "a" ("61:0")!
    raw_sessions = [
        [b"a", 0, 1],
        [b"aa", 0, 1],
        [b"a", b"user_bob", 1],
    ]
    sorted_sessions = sorted(raw_sessions, key=session_sort_key)
    assert [s[0] for s in sorted_sessions] == [b"aa", b"a", b"a"]
    assert [session_sort_key(s) for s in sorted_sessions] == [
        "6161:0",
        "61:0",
        "61:1757365725f626f62",
    ]
    projects = sorted([b"/repo/b", b"/repo/a"])

    def build_policy_case(
        *,
        name: str,
        revision: int,
        previous_digest: bytes | None,
        shared_with_team: bool,
        nonce: bytes,
        policy_version: int = 4,
        policy_signer: Device = owner,
        outer_signer: Device = owner,
        composite_ctx: bytes = DOMAIN_MACHINE_SHARING_V4,
        outer_aad: bytes = DOMAIN_MACHINE_SHARING_V4,
        sessions_list: list | None = None,
    ) -> dict:
        pol = [
            policy_version,
            1,
            workspace_id_utf8,
            genesis,
            machine_id_utf8,
            owner_mem,
            revision,
            previous_digest,
            shared_with_team,
            projects,
            policy_signer.device_id,
            1_750_000_000_000 + revision,
            bytes([0xD0 + revision]) * 16,
            generation_id,
            sessions_list if sessions_list is not None else sorted_sessions,
        ]
        pol_bytes = encode_cbor(pol)
        comp_sig = policy_signer.sign_control(composite_ctx, pol_bytes)
        plaintext = encode_cbor([pol_bytes, policy_signer.key_bundle, comp_sig])
        sealed = seal_policy_frame_v4(
            outer_signer=outer_signer,
            epoch_key=epoch_key,
            genesis=genesis,
            org_epoch=org_epoch,
            resource=policy_resource,
            nonce=nonce,
            plaintext=plaintext,
            additional_data=outer_aad,
        )
        return {
            "name": name,
            "revision": revision,
            "previousDigest": previous_digest.hex() if previous_digest is not None else None,
            "policyBytesHex": pol_bytes.hex(),
            "compositeSignature": comp_sig.hex(),
            "plaintextHex": plaintext.hex(),
            "nonce": nonce.hex(),
            **sealed,
        }

    pol_rev1 = build_policy_case(
        name="revision-1-initial-sessions-order",
        revision=1,
        previous_digest=None,
        shared_with_team=True,
        nonce=bytes([0x51]) * 24,
    )
    pol_rev2 = build_policy_case(
        name="revision-2-chained",
        revision=2,
        previous_digest=bytes.fromhex(pol_rev1["frameDigest"]),
        shared_with_team=False,
        nonce=bytes([0x52]) * 24,
    )

    # Negative policy cases
    tampered_pol_valid_cbor = encode_cbor(
        [
            4,
            1,
            workspace_id_utf8,
            genesis,
            machine_id_utf8,
            owner_mem,
            1,
            None,
            True,
            projects,
            owner.device_id,
            1_750_000_000_002,  # issuedAt mutated by +1 while keeping valid CBOR structure
            bytes([0xD1]) * 16,
            generation_id,
            sorted_sessions,
        ]
    )
    bad_pol_tampered_inner = encode_cbor(
        [
            tampered_pol_valid_cbor,
            owner.key_bundle,
            bytes.fromhex(pol_rev1["compositeSignature"]),
        ]
    )
    bad_pol_tampered_sealed = seal_policy_frame_v4(
        outer_signer=owner,
        epoch_key=epoch_key,
        genesis=genesis,
        org_epoch=org_epoch,
        resource=policy_resource,
        nonce=bytes([0x53]) * 24,
        plaintext=bad_pol_tampered_inner,
    )

    rev1_comp_sig = bytes.fromhex(pol_rev1["compositeSignature"])
    bad_pol_mldsa_only_inner = encode_cbor(
        [
            bytes.fromhex(pol_rev1["policyBytesHex"]),
            owner.key_bundle,
            flip_bit(rev1_comp_sig[:3309], 0) + rev1_comp_sig[3309:],
        ]
    )
    bad_pol_mldsa_only_sealed = seal_policy_frame_v4(
        outer_signer=owner,
        epoch_key=epoch_key,
        genesis=genesis,
        org_epoch=org_epoch,
        resource=policy_resource,
        nonce=bytes([0x5A]) * 24,
        plaintext=bad_pol_mldsa_only_inner,
    )

    policy_invalid = [
        {
            "name": "tampered-inner-policy-valid-cbor",
            "reason": "Valid outer frame and structurally valid CBOR policyBytes (issuedAt + 1), fails inner composite signature",
            **bad_pol_tampered_sealed,
        },
        {
            "name": "tampered-mldsa-only",
            "reason": "Valid outer frame, valid policyBytes, and valid inner P-384 component, but 1-bit flip in inner ML-DSA-65 signature",
            **bad_pol_mldsa_only_sealed,
        },
        {
            "name": "wrong-composite-ctx-v3",
            "reason": "Inner composite signature uses retired ctx lody-e2ee/machine-sharing/v3\\0",
            **build_policy_case(
                name="wrong-ctx",
                revision=1,
                previous_digest=None,
                shared_with_team=True,
                nonce=bytes([0x54]) * 24,
                composite_ctx=b"lody-e2ee/machine-sharing/v3\0",
            ),
        },
        {
            "name": "wrong-outer-aad-v3",
            "reason": "Outer Content Frame v1 uses retired additionalData lody-e2ee/machine-sharing/v3\\0",
            **build_policy_case(
                name="wrong-outer-aad",
                revision=1,
                previous_digest=None,
                shared_with_team=True,
                nonce=bytes([0x55]) * 24,
                outer_aad=b"lody-e2ee/machine-sharing/v3\0",
            ),
        },
        {
            "name": "wrong-policy-version-3",
            "reason": "policyVersion must be 4, not retired 3 (§18.2)",
            **build_policy_case(
                name="bad-ver",
                revision=1,
                previous_digest=None,
                shared_with_team=True,
                nonce=bytes([0x56]) * 24,
                policy_version=3,
            ),
        },
        {
            "name": "outer-inner-signer-mismatch",
            "reason": "Outer frame signer (bob) differs from inner policy.signerDeviceId (owner) (§18.2 step 5)",
            **build_policy_case(
                name="signer-mismatch",
                revision=1,
                previous_digest=None,
                shared_with_team=True,
                nonce=bytes([0x57]) * 24,
                policy_signer=owner,
                outer_signer=bob,
            ),
        },
        {
            "name": "unsorted-sessions-plain-lex-order",
            "reason": "sessions sorted ['a', 'aa'] violates composite ASCII key rule ('6161:0' < '61:0') (§18.2)",
            **build_policy_case(
                name="bad-sessions-sort",
                revision=1,
                previous_digest=None,
                shared_with_team=True,
                nonce=bytes([0x58]) * 24,
                sessions_list=[[b"a", 0, 1], [b"aa", 0, 1]],
            ),
        },
        {
            "name": "revision-1-non-null-previous-digest",
            "reason": "revision == 1 MUST have previousDigest == null (§18.2)",
            **build_policy_case(
                name="rev1-non-null-prev",
                revision=1,
                previous_digest=bytes([0x99]) * 32,
                shared_with_team=True,
                nonce=bytes([0x59]) * 24,
            ),
        },
    ]

    machine_sharing = {
        "domain": DOMAIN_MACHINE_SHARING_V4.decode("ascii"),
        "resource": policy_resource,
        "epochKey": epoch_key.hex(),
        "orgEpoch": org_epoch,
        "genesis": genesis.hex(),
        "ownerMembershipId": owner_mem.hex(),
        "generationDeviceId": generation_id.hex(),
        "ownerDeviceId": owner.device_id.hex(),
        "ownerSigningPublicKey": owner.signing_pk.hex(),
        "ownerControlPublicKey": owner.control_pk.hex(),
        "sessionsSortKeys": [session_sort_key(s) for s in sorted_sessions],
        "validCases": [pol_rev1, pol_rev2],
        "invalidCases": policy_invalid,
    }

    output = {
        "source": (
            "Independent Python reference for specs/e2ee/formats-v1.md §18.1-§18.2 "
            "(member-invitation offer v2, join key package v2, machine-sharing policy frame v4) "
            "using cryptography==51.0.1, dilithium-py==1.5.1, kyber-py==1.2.0, and pynacl==1.6.2."
        ),
        "memberOffers": member_offers,
        "machineSharingPolicyV4": machine_sharing,
    }
    print(json.dumps(output, indent=2))


if __name__ == "__main__":
    main()
