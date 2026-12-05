"""Independent Python reference for Lody E2EE ledger v2 test vectors.

Implements specs/e2ee/formats-v1.md Part A (§1-§9) with the owner's item #8
decision (Recovery Package v2 transport key fields named `transportPublic` and
`transportPrivate`).

No TypeScript or Rust production code from this repository is used here.

Pinned dependencies:
  - cryptography==51.0.1 (HKDF-SHA-512, P-384, RFC 6979 ECDSA, Ed25519, X25519,
    and independent OpenSSL ML-DSA-65 cross-verification)
  - dilithium-py==1.5.1 (pure-Python final FIPS 204 ML-DSA-65 deterministic signing)
  - kyber-py==1.2.0 (pure-Python FIPS 203 ML-KEM-768 for X-Wing public keys)

Run (from packages/e2ee-core/):
  uv run --with cryptography==51.0.1 --with dilithium-py==1.5.1 --with kyber-py==1.2.0 \\
    python test/generate-ledger-v2-vector.py > test/ledger-v2-vector.json
"""

from __future__ import annotations

import hashlib
import importlib.metadata
import json
import math
import struct
from dataclasses import dataclass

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

# NIST P-384 parameters
P384_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFC7634D81F4372DDF581A0DB248B0A77AECEC196ACCC52973
P384_HALF_N = (P384_N - 1) // 2

# RFC 10073 id-MLDSA65-ECDSA-P384-SHA512 constants
COMPOSITE_PREFIX = b"CompositeAlgorithmSignatures2025"
COMPOSITE_LABEL = b"COMPSIG-MLDSA65-ECDSA-P384-SHA512"

# Part A domain strings (§19)
INFO_CONTROL_ML_DSA_65 = b"lody-e2ee/key/control-ml-dsa-65/v1\0"
INFO_CONTROL_P384 = b"lody-e2ee/key/control-p384/v1\0"
INFO_DEVICE_P384 = b"lody-e2ee/key/device-p384/v1\0"
DOMAIN_DEVICE_ID = b"lody-e2ee/device-id/v1\0"
DOMAIN_SIG_V2 = b"lody-e2ee/sig/v2\0"
DOMAIN_REC_V2 = b"lody-e2ee/rec/v2\0"
DOMAIN_JOIN_EVIDENCE_V1 = b"lody-e2ee/join-evidence/v1\0"
DOMAIN_POSSESS_V3 = b"lody-e2ee/possess/v3\0"
DOMAIN_POSSESS_EVIDENCE_V1 = b"lody-e2ee/possess-evidence/v1\0"
DOMAIN_STATE_DIGEST_V1 = b"lody-e2ee/state-digest/v1\0"
DOMAIN_SNAPSHOT_CHUNK_V1 = b"lody-e2ee/snapshot-chunk/v1\0"
DOMAIN_EPOCH_KEY_V1 = b"lody-e2ee/epoch-key/v1\0"

MAX_RECORD_BYTES = 8192
MAX_SNAPSHOT_CHUNK_BYTES = 2_097_152
ED25519_PKCS8_PREFIX = bytes.fromhex("302e020100300506032b657004220420")


def assert_pinned_versions() -> None:
    for pkg, expected in EXPECTED_VERSIONS.items():
        actual = importlib.metadata.version(pkg)
        assert actual == expected, f"Expected {pkg}=={expected}, got {actual}"


# --- Canonical CBOR (RFC 8949 §4.2 / DAG-CBOR) ---


def cbor_head(major: int, length: int) -> bytes:
    if length < 24:
        return bytes([(major << 5) | length])
    for info, size in ((24, 1), (25, 2), (26, 4), (27, 8)):
        if length < (1 << (8 * size)):
            return bytes([(major << 5) | info]) + length.to_bytes(size, "big")
    raise ValueError(f"CBOR length too large: {length}")


def encode_cbor(value) -> bytes:
    """Deterministic CBOR ledger subset: uint, bstr, array, bool, null."""
    if value is None:
        return b"\xf6"
    if isinstance(value, bool):
        return b"\xf5" if value else b"\xf4"
    if isinstance(value, int):
        assert 0 <= value <= (1 << 53) - 1
        return cbor_head(0, value)
    if isinstance(value, bytes):
        return cbor_head(2, len(value)) + value
    if isinstance(value, list):
        return cbor_head(4, len(value)) + b"".join(encode_cbor(item) for item in value)
    raise TypeError(f"Unsupported ledger CBOR type: {type(value)}")


def encode_dag_cbor(value) -> bytes:
    """Full deterministic DAG-CBOR (RFC 8949 §4.2.1): adds tstr and sorted map."""
    if value is None:
        return b"\xf6"
    if isinstance(value, bool):
        return b"\xf5" if value else b"\xf4"
    if isinstance(value, int):
        assert 0 <= value <= (1 << 53) - 1
        return cbor_head(0, value)
    if isinstance(value, bytes):
        return cbor_head(2, len(value)) + value
    if isinstance(value, str):
        raw = value.encode("utf-8")
        return cbor_head(3, len(raw)) + raw
    if isinstance(value, list):
        return cbor_head(4, len(value)) + b"".join(encode_dag_cbor(item) for item in value)
    if isinstance(value, dict):
        # RFC 8949 §4.2.1 / DAG-CBOR: sort by bytewise lexicographic order of encoded keys
        encoded_items = [(encode_dag_cbor(k), encode_dag_cbor(v)) for k, v in value.items()]
        encoded_items.sort(key=lambda pair: pair[0])
        return cbor_head(5, len(encoded_items)) + b"".join(ek + ev for ek, ev in encoded_items)
    raise TypeError(f"Unsupported DAG-CBOR type: {type(value)}")


# --- Primitives (matching Part 1 / formats-v1.md §2-§3) ---


def hkdf_sha512(ikm: bytes, info: bytes, length: int) -> bytes:
    return HKDF(algorithm=hashes.SHA512(), length=length, salt=None, info=info).derive(ikm)


def reduce_p384_scalar(raw56: bytes) -> int:
    assert len(raw56) == 56
    return (int.from_bytes(raw56, "big") % (P384_N - 1)) + 1


def xwing_public_key(seed: bytes) -> bytes:
    assert len(seed) == 32
    expanded = hashlib.shake_256(seed).digest(96)
    pk_m, _ = ML_KEM_768.key_derive(expanded[:64])
    pk_x = X25519PrivateKey.from_private_bytes(expanded[64:96]).public_key().public_bytes_raw()
    pk = pk_m + pk_x
    assert len(pk) == 1216
    return pk


def ecdsa_p384_sign_low_s(sk: ec.EllipticCurvePrivateKey, data: bytes) -> bytes:
    der = sk.sign(data, ec.ECDSA(hashes.SHA384(), deterministic_signing=True))
    r, s = utils.decode_dss_signature(der)
    if s > P384_HALF_N:
        s = P384_N - s
    assert 1 <= r < P384_N and 1 <= s <= P384_HALF_N
    sk.public_key().verify(utils.encode_dss_signature(r, s), data, ec.ECDSA(hashes.SHA384()))
    return r.to_bytes(48, "big") + s.to_bytes(48, "big")


def composite_sign(
    mldsa_sk: bytes,
    mldsa_pk: bytes,
    ctrl_sk: ec.EllipticCurvePrivateKey,
    ctx: bytes,
    message: bytes,
) -> bytes:
    assert len(ctx) <= 255
    m_prime = (
        COMPOSITE_PREFIX + COMPOSITE_LABEL + bytes([len(ctx)]) + ctx + hashlib.sha512(message).digest()
    )
    mldsa_sig = ML_DSA_65.sign(mldsa_sk, m_prime, ctx=COMPOSITE_LABEL, deterministic=True)
    assert len(mldsa_sig) == 3309
    mldsa.MLDSA65PublicKey.from_public_bytes(mldsa_pk).verify(
        mldsa_sig, m_prime, context=COMPOSITE_LABEL
    )
    ec_sig = ecdsa_p384_sign_low_s(ctrl_sk, m_prime)
    sig = mldsa_sig + ec_sig
    assert len(sig) == 3405
    return sig


def sha256(data: bytes) -> bytes:
    return hashlib.sha256(data).digest()


def epoch_commitment(epoch_key: bytes) -> bytes:
    assert len(epoch_key) == 32
    return sha256(DOMAIN_EPOCH_KEY_V1 + epoch_key)


class Device:
    def __init__(
        self,
        name: str,
        signature_seed: bytes,
        encryption_seed: bytes,
        transport_seed: bytes,
    ) -> None:
        self.name = name
        self.signature_seed = signature_seed
        self.encryption_seed = encryption_seed
        self.transport_seed = transport_seed

        xi = hkdf_sha512(signature_seed, INFO_CONTROL_ML_DSA_65, 32)
        self.mldsa_pk, self.mldsa_sk = ML_DSA_65.key_derive(xi)
        assert (
            mldsa.MLDSA65PrivateKey.from_seed_bytes(xi).public_key().public_bytes_raw()
            == self.mldsa_pk
        )

        ctrl_d = reduce_p384_scalar(hkdf_sha512(signature_seed, INFO_CONTROL_P384, 56))
        self.ctrl_sk = ec.derive_private_key(ctrl_d, ec.SECP384R1())
        self.ctrl_p384_pk = self.ctrl_sk.public_key().public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
        )

        dev_d = reduce_p384_scalar(hkdf_sha512(signature_seed, INFO_DEVICE_P384, 56))
        self.dev_sk = ec.derive_private_key(dev_d, ec.SECP384R1())
        self.signing_pk = self.dev_sk.public_key().public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
        )
        assert self.ctrl_p384_pk != self.signing_pk

        self.control_pk = self.mldsa_pk + self.ctrl_p384_pk
        self.encryption_pk = xwing_public_key(encryption_seed)
        self.transport_pk = (
            ed25519.Ed25519PrivateKey.from_private_bytes(transport_seed)
            .public_key()
            .public_bytes_raw()
        )
        self.key_bundle = [
            self.control_pk,
            self.signing_pk,
            self.encryption_pk,
            self.transport_pk,
        ]
        self.device_id = sha256(
            DOMAIN_DEVICE_ID
            + self.control_pk
            + self.signing_pk
            + self.encryption_pk
            + self.transport_pk
        )

    def sign_control(self, ctx: bytes, body_bytes: bytes) -> bytes:
        return composite_sign(self.mldsa_sk, self.mldsa_pk, self.ctrl_sk, ctx, body_bytes)

    def sign_device(self, domain: bytes, body_bytes: bytes) -> bytes:
        return ecdsa_p384_sign_low_s(self.dev_sk, domain + body_bytes)

    def summary(self) -> dict:
        return {
            "name": self.name,
            "signatureSeed": self.signature_seed.hex(),
            "encryptionSeed": self.encryption_seed.hex(),
            "transportSeed": self.transport_seed.hex(),
            "deviceId": self.device_id.hex(),
        }


# --- RFC 9162 §2.1 Merkle Tree Hash ---


def mth(leaves: list[bytes]) -> bytes:
    n = len(leaves)
    if n == 0:
        return sha256(b"")
    if n == 1:
        return sha256(b"\x00" + leaves[0])
    k = 1 << ((n - 1).bit_length() - 1)
    assert k < n <= 2 * k
    return sha256(b"\x01" + mth(leaves[:k]) + mth(leaves[k:]))


# --- Ledger State & Digest / Snapshot v7 ---


@dataclass
class MembershipState:
    membership_id: bytes
    user_id: bytes
    role: int  # 0=removed, 1=owner, 2=admin, 3=member, 4=guest


@dataclass
class DeviceState:
    device_id: bytes
    membership_id: bytes
    kind: int  # 0=personal, 1=machine, 2=recovery
    active: bool
    control_pk: bytes
    signing_pk: bytes
    encryption_pk: bytes
    transport_pk: bytes
    generation_id: bytes | None = None
    machine_id: bytes | None = None

    @property
    def leaf_base(self) -> bytes:
        return (
            self.device_id
            + self.membership_id
            + bytes([self.kind, 1 if self.active else 0])
            + sha256(self.control_pk[:1952])
            + sha256(self.control_pk[1952:])
            + sha256(self.signing_pk)
            + sha256(self.encryption_pk)
            + sha256(self.transport_pk)
        )

    @property
    def merkle_leaf(self) -> bytes:
        if self.kind == 1:
            assert self.generation_id is not None and self.machine_id is not None
            return (
                self.leaf_base
                + self.generation_id
                + struct.pack(">H", len(self.machine_id))
                + self.machine_id
            )
        return self.leaf_base


@dataclass
class EpochState:
    epoch: int
    commitment: bytes
    history_packet: bytes | None = None  # 72 B for epoch >= 1
    base_epoch: int | None = None  # set for tag 11 abandonment epochs

    @property
    def merkle_leaf(self) -> bytes:
        if self.epoch == 0:
            return struct.pack(">I", 0) + self.commitment
        assert self.history_packet is not None and len(self.history_packet) == 72
        if self.base_epoch is not None:
            return (
                struct.pack(">I", self.epoch)
                + self.commitment
                + self.history_packet
                + struct.pack(">I", self.base_epoch)
            )
        return struct.pack(">I", self.epoch) + self.commitment + self.history_packet


class LedgerState:
    def __init__(self) -> None:
        self.genesis: bytes = b""
        self.position: int = -1
        self.head: bytes = b""
        self.rotation_required: bool = False
        self.capabilities: list[int] = []
        self.memberships: dict[bytes, MembershipState] = {}
        self.devices: dict[bytes, DeviceState] = {}
        self.closed_joins: list[tuple[bytes, bytes]] = []  # (deviceId, requestId)
        self.epochs: list[EpochState] = []

    def add_device(
        self,
        dev: Device,
        membership_id: bytes,
        kind: int,
        *,
        machine_id: bytes | None = None,
        replaces: bytes | None = None,
    ) -> None:
        gen_id: bytes | None = None
        if kind == 1:
            assert machine_id is not None
            if replaces is not None:
                old = self.devices[replaces]
                assert old.active and old.kind == 1 and old.machine_id == machine_id
                old.active = False
                gen_id = old.generation_id
            else:
                gen_id = dev.device_id
        self.devices[dev.device_id] = DeviceState(
            device_id=dev.device_id,
            membership_id=membership_id,
            kind=kind,
            active=True,
            control_pk=dev.control_pk,
            signing_pk=dev.signing_pk,
            encryption_pk=dev.encryption_pk,
            transport_pk=dev.transport_pk,
            generation_id=gen_id,
            machine_id=machine_id,
        )

    def compute_state_digest(self, *, include_all_epoch_leaves: bool = True) -> dict:
        sorted_memberships = sorted(self.memberships.values(), key=lambda m: m.membership_id)
        m_leaves = [
            m.membership_id + m.user_id + bytes([m.role]) for m in sorted_memberships
        ]
        m_root = mth(m_leaves)

        sorted_devices = sorted(self.devices.values(), key=lambda d: d.device_id)
        d_leaves = [d.merkle_leaf for d in sorted_devices]
        d_root = mth(d_leaves)

        sorted_joins = sorted(self.closed_joins, key=lambda pair: pair[0] + pair[1])
        j_leaves = [did + rid for did, rid in sorted_joins]
        j_root = mth(j_leaves)

        sorted_epochs = sorted(self.epochs, key=lambda e: e.epoch)
        e_leaves = [e.merkle_leaf for e in sorted_epochs]
        e_root = mth(e_leaves)
        # cloudMachinesRoot (formats-v1 §6.2 item 5): this ledger admits no cloud machine.
        c_root = mth([])

        digest_input = encode_cbor(
            [
                1,
                self.genesis,
                1,
                self.position,
                self.head,
                self.rotation_required,
                list(self.capabilities),
                m_root,
                d_root,
                j_root,
                e_root,
                c_root,
            ]
        )
        digest = sha256(DOMAIN_STATE_DIGEST_V1 + digest_input)
        out = {
            "position": self.position,
            "head": self.head.hex(),
            "rotationRequired": self.rotation_required,
            "capabilities": list(self.capabilities),
            "membershipsLeaves": [x.hex() for x in m_leaves],
            "membershipsRoot": m_root.hex(),
            "devicesLeaves": [x.hex() for x in d_leaves],
            "devicesRoot": d_root.hex(),
            "closedJoinsLeaves": [x.hex() for x in j_leaves],
            "closedJoinsRoot": j_root.hex(),
            "epochsCount": len(e_leaves),
            "epochsRoot": e_root.hex(),
            "cloudMachinesRoot": c_root.hex(),
            "stateDigestInputHex": digest_input.hex(),
            "stateDigest": digest.hex(),
        }
        if include_all_epoch_leaves:
            out["epochsLeaves"] = [x.hex() for x in e_leaves]
        return out

    def build_snapshot_v7(self) -> dict:
        sorted_memberships = sorted(self.memberships.values(), key=lambda m: m.membership_id)
        sorted_devices = sorted(self.devices.values(), key=lambda d: d.device_id)
        sorted_joins = sorted(self.closed_joins, key=lambda pair: pair[0] + pair[1])
        sorted_epochs = sorted(self.epochs, key=lambda e: e.epoch)

        memberships_table = b"".join(
            m.membership_id + m.user_id + bytes([m.role]) for m in sorted_memberships
        )
        devices_table = b"".join(d.leaf_base for d in sorted_devices)

        machine_bindings_parts = []
        for idx, d in enumerate(sorted_devices):
            if d.kind == 1:
                assert d.generation_id is not None and d.machine_id is not None
                machine_bindings_parts.append(
                    struct.pack(">I", idx)
                    + d.generation_id
                    + struct.pack(">H", len(d.machine_id))
                    + d.machine_id
                )
        machine_bindings_table = b"".join(machine_bindings_parts)

        device_signing_keys = b"".join(d.signing_pk for d in sorted_devices)
        active_devices = [d for d in sorted_devices if d.active]
        active_control_keys = b"".join(d.control_pk for d in active_devices)
        active_encryption_keys = b"".join(d.encryption_pk for d in active_devices)
        active_transport_keys = b"".join(d.transport_pk for d in active_devices)
        closed_joins_table = b"".join(did + rid for did, rid in sorted_joins)
        epoch_commitments = b"".join(e.commitment for e in sorted_epochs)
        epoch_history_packets = b"".join(
            e.history_packet for e in sorted_epochs if e.epoch >= 1 and e.history_packet is not None
        )
        abandonment_links = b"".join(
            struct.pack(">II", e.epoch, e.base_epoch)
            for e in sorted_epochs
            if e.base_epoch is not None
        )

        snapshot_tuple = [
            7,
            self.genesis,
            1,
            self.position,
            self.head,
            self.rotation_required,
            list(self.capabilities),
            memberships_table,
            devices_table,
            machine_bindings_table,
            device_signing_keys,
            active_control_keys,
            active_encryption_keys,
            active_transport_keys,
            closed_joins_table,
            epoch_commitments,
            epoch_history_packets,
            abandonment_links,
            b"",  # [18] cloudMachinesTable
            b"",  # [19] cloudMachineSigningKeys
            b"",  # [20] activeCloudControlKeys
            b"",  # [21] activeCloudEncryptionKeys
            b"",  # [22] activeCloudTransportKeys
        ]
        snapshot_bytes = encode_cbor(snapshot_tuple)
        state_digest_bytes = bytes.fromhex(
            self.compute_state_digest(include_all_epoch_leaves=False)["stateDigest"]
        )

        total_bytes = len(snapshot_bytes)
        total_chunks = math.ceil(total_bytes / MAX_SNAPSHOT_CHUNK_BYTES)
        chunk_digests = []
        for i in range(total_chunks):
            chunk = snapshot_bytes[i * MAX_SNAPSHOT_CHUNK_BYTES : (i + 1) * MAX_SNAPSHOT_CHUNK_BYTES]
            chunk_digests.append(
                sha256(DOMAIN_SNAPSHOT_CHUNK_V1 + struct.pack(">I", i) + chunk)
            )

        manifest_bytes = encode_cbor(
            [
                7,
                state_digest_bytes,
                total_bytes,
                MAX_SNAPSHOT_CHUNK_BYTES,
                b"".join(chunk_digests),
            ]
        )

        return {
            "position": self.position,
            "head": self.head.hex(),
            "stateDigest": state_digest_bytes.hex(),
            "totalBytes": total_bytes,
            "chunkSize": MAX_SNAPSHOT_CHUNK_BYTES,
            "totalChunks": total_chunks,
            "chunkDigests": [d.hex() for d in chunk_digests],
            "manifestHex": manifest_bytes.hex(),
            "snapshotHex": snapshot_bytes.hex(),
            "counts": {
                "memberships": len(sorted_memberships),
                "devices": len(sorted_devices),
                "activeDevices": len(active_devices),
                "machineBindings": len(machine_bindings_parts),
                "closedJoins": len(sorted_joins),
                "epochs": len(sorted_epochs),
                "abandonments": len(abandonment_links) // 8,
            },
        }


# --- Helpers for records & possession evidence ---


def sign_record(body: list, signer: Device) -> tuple[bytes, bytes, bytes]:
    """Return (record_bytes, body_bytes, record_hash)."""
    body_bytes = encode_cbor(body)
    sig = signer.sign_control(DOMAIN_SIG_V2, body_bytes)
    record_bytes = encode_cbor([body, sig])
    assert len(record_bytes) <= MAX_RECORD_BYTES, f"Record exceeds 8192 B: {len(record_bytes)}"
    rec_hash = sha256(DOMAIN_REC_V2 + body_bytes)
    return record_bytes, body_bytes, rec_hash


def make_possession_evidence(domain: bytes, body: list, subject: Device) -> dict:
    body_bytes = encode_cbor(body)
    dev_sig = subject.sign_device(domain, body_bytes)
    ctrl_sig = subject.sign_control(domain, body_bytes)
    ev_bytes = encode_cbor([body, dev_sig, ctrl_sig])
    assert len(ev_bytes) <= 16384
    digest = sha256(DOMAIN_POSSESS_EVIDENCE_V1 + ev_bytes)
    return {
        "domain": domain.decode("ascii"),
        "subjectDeviceId": subject.device_id.hex(),
        "evidenceBodyHex": body_bytes.hex(),
        "deviceSignature": dev_sig.hex(),
        "controlSignature": ctrl_sig.hex(),
        "evidenceHex": ev_bytes.hex(),
        "possessionDigest": digest.hex(),
    }


def synthetic_history_packet(tag_seed: int) -> bytes:
    """Deterministic 72-byte opaque history packet (24 B nonce || 32 B ct || 16 B tag)."""
    return hashlib.shake_256(f"lody-e2ee/synthetic-history-packet/{tag_seed}".encode()).digest(72)


def filled(byte_val: int, size: int = 32) -> bytes:
    return bytes([byte_val]) * size


def main() -> None:
    assert_pinned_versions()

    # Reuse Part 1 standard-01 seeds for Owner so owner.deviceId matches Part 1 device-standard-01!
    owner = Device("owner", filled(0x01), filled(0x42), filled(0x11))
    bob = Device("bob", filled(0x02), filled(0x43), filled(0x12))
    carol = Device("carol", filled(0x03), filled(0x44), filled(0x13))
    phone = Device("owner-phone", filled(0x04), filled(0x45), filled(0x14))
    owner_r = Device("owner-recovery", filled(0x05), filled(0x46), filled(0x15))
    machine1 = Device("owner-machine-1", filled(0x06), filled(0x47), filled(0x16))
    machine2 = Device("owner-machine-2-replace", filled(0x07), filled(0x48), filled(0x17))
    carol_r = Device("carol-recovery", filled(0x08), filled(0x49), filled(0x18))
    machine3 = Device("owner-machine-3-readmit", filled(0x09), filled(0x4A), filled(0x19))

    all_devices = [owner, bob, carol, phone, owner_r, machine1, machine2, carol_r, machine3]

    user_owner = filled(0xA1, 32)
    user_bob = filled(0xA2, 32)
    user_carol = filled(0xA3, 32)
    mem_owner = filled(0xB1, 16)
    mem_bob = filled(0xB2, 16)
    mem_carol = filled(0xB3, 16)
    machine_id = "machine/é".encode("utf-8")

    state = LedgerState()
    records: list[bytes] = []
    record_hashes: list[bytes] = []
    possessions: list[dict] = []

    def append_ordinary(signer: Device, operation: list) -> tuple[bytes, bytes]:
        body = [state.head, signer.device_id, operation]
        rec_bytes, _, rec_hash = sign_record(body, signer)
        records.append(rec_bytes)
        record_hashes.append(rec_hash)
        state.position += 1
        state.head = rec_hash
        return rec_bytes, rec_hash

    # Pos 0: Genesis 6-tuple (§4.2)
    k0_commit = epoch_commitment(filled(0xE0, 32))
    genesis_body = [2, 1, owner.key_bundle, user_owner, mem_owner, k0_commit]
    genesis_rec, genesis_body_bytes, genesis_hash = sign_record(genesis_body, owner)
    records.append(genesis_rec)
    record_hashes.append(genesis_hash)
    state.genesis = genesis_hash
    state.position = 0
    state.head = genesis_hash
    state.memberships[mem_owner] = MembershipState(mem_owner, user_owner, 1)  # owner
    state.add_device(owner, mem_owner, 0)
    state.epochs.append(EpochState(0, k0_commit))

    state_digest_pos0 = state.compute_state_digest(include_all_epoch_leaves=True)

    # Pos 1: Tag 9 declareCapabilities([1, 2]) (§4.5)
    append_ordinary(owner, [9, [1, 2]])
    state.capabilities = [1, 2]

    # Pos 2: Tag 1 admitMember (Bob, expiresAt = 1_800_000_000_000) + join-evidence/v1
    req_bob = filled(0xC1, 16)
    expires_bob = 1_800_000_000_000
    ev_bob = make_possession_evidence(
        DOMAIN_JOIN_EVIDENCE_V1,
        [state.genesis, req_bob, user_bob, bob.key_bundle, expires_bob],
        bob,
    )
    ev_bob["recordPosition"] = 2
    ev_bob["kind"] = "member-join"
    possessions.append(ev_bob)
    append_ordinary(
        owner,
        [1, mem_bob, [req_bob, user_bob, bob.key_bundle, expires_bob, bytes.fromhex(ev_bob["possessionDigest"])]],
    )
    state.memberships[mem_bob] = MembershipState(mem_bob, user_bob, 3)  # member
    state.add_device(bob, mem_bob, 0)
    state.closed_joins.append((bob.device_id, req_bob))

    # Pos 3: Tag 3 setRole (Bob -> admin = 1; roleByte in MembershipLeaf = 2)
    append_ordinary(owner, [3, mem_bob, 1])
    state.memberships[mem_bob].role = 2  # admin

    # Pos 4: Tag 1 admitMember (Carol, expiresAt = null)
    req_carol = filled(0xC2, 16)
    ev_carol = make_possession_evidence(
        DOMAIN_JOIN_EVIDENCE_V1,
        [state.genesis, req_carol, user_carol, carol.key_bundle, None],
        carol,
    )
    ev_carol["recordPosition"] = 4
    ev_carol["kind"] = "member-join"
    possessions.append(ev_carol)
    append_ordinary(
        owner,
        [1, mem_carol, [req_carol, user_carol, carol.key_bundle, None, bytes.fromhex(ev_carol["possessionDigest"])]],
    )
    state.memberships[mem_carol] = MembershipState(mem_carol, user_carol, 3)  # member
    state.add_device(carol, mem_carol, 0)
    state.closed_joins.append((carol.device_id, req_carol))

    # Pos 5: Tag 3 setRole (Carol -> guest = 3; roleByte in MembershipLeaf = 4)
    append_ordinary(owner, [3, mem_carol, 3])
    state.memberships[mem_carol].role = 4  # guest

    # Pos 6: Tag 4 admitDevice (Owner personal device `phone`, kind = 0)
    ev_phone = make_possession_evidence(
        DOMAIN_POSSESS_V3,
        [state.genesis, mem_owner, 0, phone.key_bundle],
        phone,
    )
    ev_phone["recordPosition"] = 6
    ev_phone["kind"] = "device-personal"
    possessions.append(ev_phone)
    append_ordinary(owner, [4, 0, phone.key_bundle, bytes.fromhex(ev_phone["possessionDigest"])])
    state.add_device(phone, mem_owner, 0)

    # Pos 7: Tag 4 admitDevice (Owner recovery device `owner_r`, kind = 2)
    ev_owner_r = make_possession_evidence(
        DOMAIN_POSSESS_V3,
        [state.genesis, mem_owner, 2, owner_r.key_bundle],
        owner_r,
    )
    ev_owner_r["recordPosition"] = 7
    ev_owner_r["kind"] = "device-recovery"
    possessions.append(ev_owner_r)
    append_ordinary(owner, [4, 2, owner_r.key_bundle, bytes.fromhex(ev_owner_r["possessionDigest"])])
    state.add_device(owner_r, mem_owner, 2)

    # Pos 8: Tag 4 admitDevice (Owner machine `machine1`, kind = 1, replaces = null)
    ev_m1 = make_possession_evidence(
        DOMAIN_POSSESS_V3,
        [state.genesis, mem_owner, 1, machine1.key_bundle, machine_id],
        machine1,
    )
    ev_m1["recordPosition"] = 8
    ev_m1["kind"] = "device-machine"
    ev_m1["machineIdUtf8"] = machine_id.decode("utf-8")
    possessions.append(ev_m1)
    append_ordinary(
        owner,
        [4, 1, machine1.key_bundle, bytes.fromhex(ev_m1["possessionDigest"]), machine_id, None],
    )
    state.add_device(machine1, mem_owner, 1, machine_id=machine_id, replaces=None)

    # Pos 9: Tag 4 atomic machine replacement (`machine2` replaces `machine1`, preserving generationId)
    ev_m2 = make_possession_evidence(
        DOMAIN_POSSESS_V3,
        [state.genesis, mem_owner, 1, machine2.key_bundle, machine_id],
        machine2,
    )
    ev_m2["recordPosition"] = 9
    ev_m2["kind"] = "device-machine-replacement"
    ev_m2["machineIdUtf8"] = machine_id.decode("utf-8")
    possessions.append(ev_m2)
    append_ordinary(
        owner,
        [4, 1, machine2.key_bundle, bytes.fromhex(ev_m2["possessionDigest"]), machine_id, machine1.device_id],
    )
    state.add_device(machine2, mem_owner, 1, machine_id=machine_id, replaces=machine1.device_id)

    # Pos 10: Tag 12 revokeDeviceAndPublishEpoch (revoke `phone` + publish epoch 1)
    ep1_commit = epoch_commitment(filled(0xE1, 32))
    ep1_hist = synthetic_history_packet(1)
    append_ordinary(owner, [12, phone.device_id, 1, ep1_commit, ep1_hist])
    state.devices[phone.device_id].active = False
    state.epochs.append(EpochState(1, ep1_commit, ep1_hist))
    state.rotation_required = False

    # Pos 11: Tag 11 abandonEpoch (abandon epoch 1 -> publish epoch 2 with baseEpoch = 0)
    ep2_commit = epoch_commitment(filled(0xE2, 32))
    ep2_base_pkt = synthetic_history_packet(2)
    append_ordinary(owner, [11, 2, ep2_commit, 0, ep2_base_pkt])
    state.epochs.append(EpochState(2, ep2_commit, ep2_base_pkt, base_epoch=0))
    state.rotation_required = False

    # Pos 12: Tag 4 Guest admits own recovery device `carol_r` (valid under Cap 2 Guest amendment)
    ev_carol_r = make_possession_evidence(
        DOMAIN_POSSESS_V3,
        [state.genesis, mem_carol, 2, carol_r.key_bundle],
        carol_r,
    )
    ev_carol_r["recordPosition"] = 12
    ev_carol_r["kind"] = "device-guest-recovery"
    possessions.append(ev_carol_r)
    append_ordinary(carol, [4, 2, carol_r.key_bundle, bytes.fromhex(ev_carol_r["possessionDigest"])])
    state.add_device(carol_r, mem_carol, 2)

    # Pos 13: Tag 5 revokeDevice (Owner revokes `machine2` -> sets rotationRequired = true)
    append_ordinary(owner, [5, machine2.device_id])
    state.devices[machine2.device_id].active = False
    state.rotation_required = True

    # Pos 14: Tag 4 readmit machine (`machine3` with replaces = null -> starts new generationId)
    ev_m3 = make_possession_evidence(
        DOMAIN_POSSESS_V3,
        [state.genesis, mem_owner, 1, machine3.key_bundle, machine_id],
        machine3,
    )
    ev_m3["recordPosition"] = 14
    ev_m3["kind"] = "device-machine-readmission"
    ev_m3["machineIdUtf8"] = machine_id.decode("utf-8")
    possessions.append(ev_m3)
    append_ordinary(
        owner,
        [4, 1, machine3.key_bundle, bytes.fromhex(ev_m3["possessionDigest"]), machine_id, None],
    )
    state.add_device(machine3, mem_owner, 1, machine_id=machine_id, replaces=None)

    # Capture rich intermediate state digest at pos 14 (has revoked devices, both machine
    # generation cases, abandoned epoch, closed joins, rotationRequired=true, capabilities [1, 2])
    state_digest_pos14 = state.compute_state_digest(include_all_epoch_leaves=True)

    # Save head at pos 14 for building invalid records anchored at pos 15
    head_pos14 = state.head

    # Pos 15..128: Tag 7 publishEpoch (epochs 3..116) to reach first checkpoint position 129
    for pos in range(15, 129):
        ep = pos - 12  # pos 15 -> epoch 3, ..., pos 128 -> epoch 116
        ep_key = hashlib.sha256(f"lody-e2ee/synthetic-epoch-key/{ep}".encode()).digest()
        ep_commit = epoch_commitment(ep_key)
        ep_hist = synthetic_history_packet(ep)
        append_ordinary(owner, [7, ep, ep_commit, ep_hist])
        state.epochs.append(EpochState(ep, ep_commit, ep_hist))
        state.rotation_required = False

    assert state.position == 128
    head_pos128 = state.head
    state_digest_pos128 = state.compute_state_digest(include_all_epoch_leaves=False)
    snapshot_v7_pos128 = state.build_snapshot_v7()
    digest_128_bytes = bytes.fromhex(state_digest_pos128["stateDigest"])

    # Pos 129: Tag 13 checkpoint committing to state after pos 128 (signed by Bob, an active Admin)
    append_ordinary(bob, [13, 128, digest_128_bytes])
    assert state.position == 129
    assert len(records) == 130

    # --- Recovery Package v2 plaintext (§9 + owner override #8: transportPublic / transportPrivate) ---
    cred_secret = filled(0xD1, 32)
    transport_pkcs8 = ED25519_PKCS8_PREFIX + owner_r.transport_seed
    assert len(transport_pkcs8) == 48
    recovery_map = {
        "formatVersion": 2,
        "genesis": state.genesis.hex(),
        "membershipId": mem_owner.hex(),
        "deviceId": owner_r.device_id.hex(),
        "signatureSeed": owner_r.signature_seed,
        "transportPublic": owner_r.transport_pk,
        "transportPrivate": transport_pkcs8,
        "encryptionPublic": owner_r.encryption_pk,
        "encryptionPrivate": owner_r.encryption_seed,
        "credentialSecret": cred_secret,
        "generation": 0,
        "trust": {
            "source": "ledger-v2-vector",
            "genesisRecord": genesis_rec,
            "head": state.head.hex(),
            "length": len(records),
        },
    }
    recovery_cbor = encode_dag_cbor(recovery_map)
    recovery_key_order = [
        k for _, k in sorted((encode_dag_cbor(k), k) for k in recovery_map.keys())
    ]
    recovery_package_v2 = {
        "note": "Follows formats-v1.md §9 with owner decision on item #8: transport key fields renamed to transportPublic/transportPrivate.",
        "mapKeyOrder": recovery_key_order,
        "fields": {
            "formatVersion": 2,
            "genesis": state.genesis.hex(),
            "membershipId": mem_owner.hex(),
            "deviceId": owner_r.device_id.hex(),
            "signatureSeed": owner_r.signature_seed.hex(),
            "transportPublic": owner_r.transport_pk.hex(),
            "transportPrivate": transport_pkcs8.hex(),
            "encryptionPublic": owner_r.encryption_pk.hex(),
            "encryptionPrivate": owner_r.encryption_seed.hex(),
            "credentialSecret": cred_secret.hex(),
            "generation": 0,
            "trust": {
                "source": "ledger-v2-vector",
                "genesisRecordHex": genesis_rec.hex(),
                "head": state.head.hex(),
                "length": len(records),
            },
        },
        "plaintextCborHex": recovery_cbor.hex(),
        "plaintextBytes": len(recovery_cbor),
    }

    # --- Invalid / Adversarial Cases ---
    invalid_cases = []

    # 1. Checkpoint at wrong position (position 15, not 129*k)
    bad_cp_pos_rec, _, _ = sign_record(
        [head_pos14, owner.device_id, [13, 14, bytes.fromhex(state_digest_pos14["stateDigest"])]],
        owner,
    )
    invalid_cases.append(
        {
            "name": "checkpoint-at-wrong-position",
            "atPosition": 15,
            "reason": "Tag 13 checkpoint is valid ONLY at positions 129*k (k >= 1); position 15 must be rejected",
            "recordHex": bad_cp_pos_rec.hex(),
        }
    )

    # 2. Non-checkpoint at position 129 (tag 7 where tag 13 is mandatory)
    bad_non_cp_rec, _, _ = sign_record(
        [head_pos128, owner.device_id, [7, 117, epoch_commitment(filled(0xF1, 32)), synthetic_history_packet(117)]],
        owner,
    )
    invalid_cases.append(
        {
            "name": "non-checkpoint-at-129",
            "atPosition": 129,
            "reason": "Position 129 requires tag 13 checkpoint; any other operation must be rejected",
            "recordHex": bad_non_cp_rec.hex(),
        }
    )

    # 3. Checkpoint at position 129 with wrong parentPosition (127 instead of 128)
    bad_cp_parent_rec, _, _ = sign_record(
        [head_pos128, owner.device_id, [13, 127, digest_128_bytes]],
        owner,
    )
    invalid_cases.append(
        {
            "name": "checkpoint-wrong-parent-position",
            "atPosition": 129,
            "reason": "Tag 13 parentPosition must equal pos - 1 (128), not 127",
            "recordHex": bad_cp_parent_rec.hex(),
        }
    )

    # 4. Checkpoint at position 129 with mismatched stateDigest (1-bit flip)
    flipped_digest = bytearray(digest_128_bytes)
    flipped_digest[0] ^= 0x01
    bad_cp_digest_rec, _, _ = sign_record(
        [head_pos128, owner.device_id, [13, 128, bytes(flipped_digest)]],
        owner,
    )
    invalid_cases.append(
        {
            "name": "checkpoint-state-digest-mismatch",
            "atPosition": 129,
            "reason": "Tag 13 stateDigest has a 1-bit mismatch against canonical state after position 128",
            "recordHex": bad_cp_digest_rec.hex(),
        }
    )

    # 5. Duplicate component key: reused ML-DSA-65 pk with fresh P-384 / X-Wing / transport
    fresh_dup = Device("dup-base", filled(0x50), filled(0x60), filled(0x70))
    dup_mldsa_bundle = [
        owner.mldsa_pk + fresh_dup.ctrl_p384_pk,
        fresh_dup.signing_pk,
        fresh_dup.encryption_pk,
        fresh_dup.transport_pk,
    ]
    dup_mldsa_rec, _, _ = sign_record(
        [head_pos14, owner.device_id, [4, 0, dup_mldsa_bundle, filled(0x90, 32)]],
        owner,
    )
    invalid_cases.append(
        {
            "name": "duplicate-component-key-mldsa",
            "atPosition": 15,
            "reason": "Fresh deviceId, but reuses owner's ML-DSA-65 public key (§3.3 per-component uniqueness)",
            "recordHex": dup_mldsa_rec.hex(),
        }
    )

    # 6. Duplicate component key: cross-role P-384 reuse (signingPublicKey == owner's controlP384PublicKey)
    dup_p384_cross_bundle = [
        fresh_dup.control_pk,
        owner.ctrl_p384_pk,
        fresh_dup.encryption_pk,
        fresh_dup.transport_pk,
    ]
    dup_p384_cross_rec, _, _ = sign_record(
        [head_pos14, owner.device_id, [4, 0, dup_p384_cross_bundle, filled(0x91, 32)]],
        owner,
    )
    invalid_cases.append(
        {
            "name": "duplicate-component-key-p384-cross-role",
            "atPosition": 15,
            "reason": "signingPublicKey reuses owner's controlP384PublicKey (§3.3 shared P-384 uniqueness set)",
            "recordHex": dup_p384_cross_rec.hex(),
        }
    )

    # 7. Duplicate component key: reused X-Wing encryptionPublicKey
    dup_xwing_bundle = [
        fresh_dup.control_pk,
        fresh_dup.signing_pk,
        phone.encryption_pk,  # even though phone is revoked, historical uniqueness forbids reuse!
        fresh_dup.transport_pk,
    ]
    dup_xwing_rec, _, _ = sign_record(
        [head_pos14, owner.device_id, [4, 0, dup_xwing_bundle, filled(0x92, 32)]],
        owner,
    )
    invalid_cases.append(
        {
            "name": "duplicate-component-key-xwing-revoked",
            "atPosition": 15,
            "reason": "Reuses revoked phone's X-Wing encryptionPublicKey (§3.3 historical uniqueness)",
            "recordHex": dup_xwing_rec.hex(),
        }
    )

    # 8. Duplicate component key: reused Ed25519 transportPublicKey
    dup_transport_bundle = [
        fresh_dup.control_pk,
        fresh_dup.signing_pk,
        fresh_dup.encryption_pk,
        bob.transport_pk,
    ]
    dup_transport_rec, _, _ = sign_record(
        [head_pos14, owner.device_id, [4, 0, dup_transport_bundle, filled(0x93, 32)]],
        owner,
    )
    invalid_cases.append(
        {
            "name": "duplicate-component-key-transport",
            "atPosition": 15,
            "reason": "Reuses bob's Ed25519 transportPublicKey (§3.3 per-component uniqueness)",
            "recordHex": dup_transport_rec.hex(),
        }
    )

    # 9. Guest admits a machine under Capability 2 (§4.5 Guest amendment forbids machines)
    guest_machine = Device("carol-machine-illegal", filled(0x51), filled(0x61), filled(0x71))
    guest_machine_id = b"guest-machine-1"
    ev_guest_machine = make_possession_evidence(
        DOMAIN_POSSESS_V3,
        [state.genesis, mem_carol, 1, guest_machine.key_bundle, guest_machine_id],
        guest_machine,
    )
    bad_guest_machine_rec, _, _ = sign_record(
        [
            head_pos14,
            carol.device_id,
            [
                4,
                1,
                guest_machine.key_bundle,
                bytes.fromhex(ev_guest_machine["possessionDigest"]),
                guest_machine_id,
                None,
            ],
        ],
        carol,
    )
    invalid_cases.append(
        {
            "name": "guest-admit-machine-under-cap2",
            "atPosition": 15,
            "reason": "Under capability 2, a Guest may admit personal/recovery devices, NEVER machine (kind = 1) devices (§4.5)",
            "recordHex": bad_guest_machine_rec.hex(),
            "evidenceHex": ev_guest_machine["evidenceHex"],
        }
    )

    # 10. Record exceeding MAX_RECORD_BYTES (8,192 B)
    oversize_op = [4, 1, fresh_dup.key_bundle, filled(0x94, 32), b"m" * 1600, None]
    oversize_body = [head_pos14, owner.device_id, oversize_op]
    oversize_body_bytes = encode_cbor(oversize_body)
    oversize_sig = owner.sign_control(DOMAIN_SIG_V2, oversize_body_bytes)
    oversize_rec = encode_cbor([oversize_body, oversize_sig])
    assert len(oversize_rec) > MAX_RECORD_BYTES
    invalid_cases.append(
        {
            "name": "record-oversize-over-8192",
            "atPosition": 15,
            "reason": f"Canonical CBOR record is {len(oversize_rec)} B (> MAX_RECORD_BYTES = 8,192 B)",
            "recordBytes": len(oversize_rec),
            "recordHex": oversize_rec.hex(),
        }
    )

    # 11. Genesis with recordVersion = 1 (retired pre-revision version, §1.3)
    bad_gen_body = [1, 1, owner.key_bundle, user_owner, mem_owner, k0_commit]
    bad_gen_rec, _, _ = sign_record(bad_gen_body, owner)
    invalid_cases.append(
        {
            "name": "genesis-record-version-1",
            "atPosition": 0,
            "reason": "Genesis recordVersion = 1 must be rejected with unknown-version (§1.3 requires recordVersion = 2)",
            "recordHex": bad_gen_rec.hex(),
        }
    )

    # 12. Possession evidence digest mismatch (valid tag 4 paired with tampered evidence bytes)
    tampered_ev = bytearray(bytes.fromhex(ev_phone["evidenceHex"]))
    tampered_ev[-1] ^= 0x01
    invalid_cases.append(
        {
            "name": "possession-digest-mismatch",
            "atPosition": 6,
            "reason": "Off-ledger possession evidence bytes do not hash to the record's possessionDigest (§5.1)",
            "expectedPossessionDigest": ev_phone["possessionDigest"],
            "evidenceHex": bytes(tampered_ev).hex(),
        }
    )

    output = {
        "source": (
            "Independent Python reference for specs/e2ee/formats-v1.md Part A (§1-§9) "
            "using cryptography==51.0.1, dilithium-py==1.5.1, and kyber-py==1.2.0. "
            "Owner reuses Part 1 standard-01 seeds so owner.deviceId matches pq-signature-vector.json."
        ),
        "devices": [d.summary() for d in all_devices],
        "genesis": {
            "position": 0,
            "recordVersion": 2,
            "suiteId": 1,
            "creatorDeviceId": owner.device_id.hex(),
            "userId": user_owner.hex(),
            "membershipId": mem_owner.hex(),
            "epochCommitment": k0_commit.hex(),
            "bodyHex": genesis_body_bytes.hex(),
            "recordHex": genesis_rec.hex(),
            "recordHash": genesis_hash.hex(),
        },
        "keyedPositions": {
            "genesis": 0,
            "declareCapabilities1And2": 1,
            "admitBob": 2,
            "setRoleBobAdmin": 3,
            "admitCarol": 4,
            "setRoleCarolGuest": 5,
            "admitOwnerPhone": 6,
            "admitOwnerRecovery": 7,
            "admitMachine1": 8,
            "replaceMachine2Atomic": 9,
            "revokePhoneAndPublishEpoch1Tag12": 10,
            "abandonEpoch1ToEpoch2Tag11": 11,
            "admitCarolRecoveryAsGuest": 12,
            "revokeMachine2Tag5": 13,
            "readmitMachine3NewGeneration": 14,
            "checkpoint129Tag13": 129,
        },
        "recordCount": len(records),
        "recordHashes": [h.hex() for h in record_hashes],
        "records": [r.hex() for r in records],
        "possessions": possessions,
        "stateDigests": {
            "pos0": state_digest_pos0,
            "pos14": state_digest_pos14,
            "pos128": state_digest_pos128,
        },
        "snapshotV7": snapshot_v7_pos128,
        "recoveryPackageV2": recovery_package_v2,
        "invalidCases": invalid_cases,
    }
    print(json.dumps(output, indent=2))


if __name__ == "__main__":
    main()
