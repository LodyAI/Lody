"""Independent Python reference for Lody E2EE Cloud-Machine Registry v1 base format vectors (3R-1).

Implements specs/e2ee/formats-v1.md from PR #3859 (branch feat/e2ee-cloud-machines-v1-base,
commit 64d3fef97):
  - Tags 14 (admitCloudMachine: initial & in-place rekey), 15 (revokeCloudMachine),
    and 16 (revokeCloudMachineAndPublishEpoch)
  - Cloud-machine possession evidence (lody-e2ee/possess-cloud/v1\\0)
  - Canonical 12-element stateDigestInput with cloudMachinesRoot (§6.2-§6.3)
  - 23-element SnapshotV7 ([18..22]) and SnapshotManifestV7 (§7.1-§7.2)
  - Quota boundary snapshots (64 active with in-place rekey positive + 65th initial negative;
    512 lifetime with both initial and rekey negatives)
  - Negative cases: bidirectional machineId conflicts, cross-table key reuse, cloud machine
    signing tag 13, nonexistent/already-revoked targets for tags 15 & 16, unauthorized machine
    signer, rekey machineId mismatch, and possess-cloud/v1 digest mismatch.

No TypeScript or Rust production code from this repository is used here.

Pinned dependencies:
  - cryptography==51.0.1
  - dilithium-py==1.5.1
  - kyber-py==1.2.0
  - pynacl==1.6.2

Run (from packages/e2ee-core/):
  uv run --with cryptography==51.0.1 --with dilithium-py==1.5.1 --with kyber-py==1.2.0 --with pynacl==1.6.2 \\
    python test/generate-cloud-machines-v1-vector.py > test/cloud-machines-v1-vector.json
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
DOMAIN_SIG_V2 = b"lody-e2ee/sig/v2\0"
DOMAIN_REC_V2 = b"lody-e2ee/rec/v2\0"
DOMAIN_JOIN_EVIDENCE_V1 = b"lody-e2ee/join-evidence/v1\0"
DOMAIN_POSSESS_V3 = b"lody-e2ee/possess/v3\0"
DOMAIN_POSSESS_CLOUD_V1 = b"lody-e2ee/possess-cloud/v1\0"
DOMAIN_POSSESS_EVIDENCE_V1 = b"lody-e2ee/possess-evidence/v1\0"
DOMAIN_STATE_DIGEST_V1 = b"lody-e2ee/state-digest/v1\0"
DOMAIN_SNAPSHOT_CHUNK_V1 = b"lody-e2ee/snapshot-chunk/v1\0"
DOMAIN_EPOCH_KEY_V1 = b"lody-e2ee/epoch-key/v1\0"
DOMAIN_EPOCH_HISTORY_V1 = b"lody-e2ee/epoch-history/v1\0"

MAX_RECORD_BYTES = 8192
MAX_SNAPSHOT_CHUNK_BYTES = 2_097_152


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
        assert 0 <= value <= (1 << 53) - 1
        return cbor_head(0, value)
    if isinstance(value, bytes):
        return cbor_head(2, len(value)) + value
    if isinstance(value, list):
        return cbor_head(4, len(value)) + b"".join(encode_cbor(item) for item in value)
    raise TypeError(type(value))


def sha256(data: bytes) -> bytes:
    return hashlib.sha256(data).digest()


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


def mth(leaves: list[bytes]) -> bytes:
    n = len(leaves)
    if n == 0:
        return sha256(b"")
    if n == 1:
        return sha256(b"\x00" + leaves[0])
    k = 1 << ((n - 1).bit_length() - 1)
    return sha256(b"\x01" + mth(leaves[:k]) + mth(leaves[k:]))


def flip_bit(data: bytes, idx: int) -> bytes:
    b = bytearray(data)
    b[idx] ^= 0x01
    return bytes(b)


def commit_epoch_key(genesis: bytes, epoch: int, key: bytes) -> bytes:
    if epoch == 0:
        return sha256(DOMAIN_EPOCH_KEY_V1 + key)
    return sha256(DOMAIN_EPOCH_KEY_V1 + genesis + struct.pack(">I", epoch) + key)


def seal_history_packet(genesis: bytes, epoch: int, prev_key: bytes, next_key: bytes, nonce: bytes) -> bytes:
    aad = DOMAIN_EPOCH_HISTORY_V1 + genesis + struct.pack(">I", epoch)
    ct = crypto_aead_xchacha20poly1305_ietf_encrypt(prev_key, aad, nonce, next_key)
    assert crypto_aead_xchacha20poly1305_ietf_decrypt(ct, aad, nonce, next_key) == prev_key
    pkt = nonce + ct
    assert len(pkt) == 72
    return pkt


class Identity:
    """Standard Lody KeyBundle identity (used for both devices and cloud machines)."""

    def __init__(self, name: str, sig_seed: bytes, enc_seed: bytes, tr_seed: bytes) -> None:
        self.name = name
        self.sig_seed = sig_seed
        self.enc_seed = enc_seed
        self.tr_seed = tr_seed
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
        assert self.ctrl_p384_pk != self.signing_pk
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


@dataclass
class MembershipState:
    membership_id: bytes
    user_id: bytes
    role: int


@dataclass
class DeviceState:
    device_id: bytes
    membership_id: bytes
    kind: int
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
class CloudMachineState:
    cloud_device_id: bytes
    active: bool
    generation_id: bytes
    machine_id: bytes
    signing_pk: bytes
    mldsa_digest: bytes
    ctrl_p384_digest: bytes
    signing_p384_digest: bytes
    encryption_digest: bytes
    transport_digest: bytes
    control_pk: bytes | None = None  # required when active
    encryption_pk: bytes | None = None  # required when active
    transport_pk: bytes | None = None  # required when active

    @property
    def merkle_leaf(self) -> bytes:
        leaf = (
            self.cloud_device_id
            + bytes([1 if self.active else 0])
            + self.generation_id
            + struct.pack(">H", len(self.machine_id))
            + self.machine_id
            + self.mldsa_digest
            + self.ctrl_p384_digest
            + self.signing_p384_digest
            + self.encryption_digest
            + self.transport_digest
        )
        assert len(leaf) == 227 + len(self.machine_id)
        return leaf

    @classmethod
    def from_identity(
        cls, ident: Identity, machine_id: bytes, generation_id: bytes, active: bool = True
    ) -> CloudMachineState:
        return cls(
            cloud_device_id=ident.device_id,
            active=active,
            generation_id=generation_id,
            machine_id=machine_id,
            signing_pk=ident.signing_pk,
            mldsa_digest=sha256(ident.mldsa_pk),
            ctrl_p384_digest=sha256(ident.ctrl_p384_pk),
            signing_p384_digest=sha256(ident.signing_pk),
            encryption_digest=sha256(ident.encryption_pk),
            transport_digest=sha256(ident.transport_pk),
            control_pk=ident.control_pk if active else None,
            encryption_pk=ident.encryption_pk if active else None,
            transport_pk=ident.transport_pk if active else None,
        )


@dataclass
class EpochState:
    epoch: int
    commitment: bytes
    history_packet: bytes | None = None
    base_epoch: int | None = None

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
        self.cloud_machines: dict[bytes, CloudMachineState] = {}
        self.closed_joins: list[tuple[bytes, bytes]] = []
        self.epochs: list[EpochState] = []

    def add_device(
        self, ident: Identity, membership_id: bytes, kind: int, *, machine_id: bytes | None = None
    ) -> None:
        gen_id = ident.device_id if kind == 1 else None
        self.devices[ident.device_id] = DeviceState(
            device_id=ident.device_id,
            membership_id=membership_id,
            kind=kind,
            active=True,
            control_pk=ident.control_pk,
            signing_pk=ident.signing_pk,
            encryption_pk=ident.encryption_pk,
            transport_pk=ident.transport_pk,
            generation_id=gen_id,
            machine_id=machine_id,
        )

    def admit_cloud_machine(
        self, ident: Identity, machine_id: bytes, replaces: bytes | None = None
    ) -> None:
        if replaces is not None:
            old = self.cloud_machines[replaces]
            assert old.active and old.machine_id == machine_id
            old.active = False
            old.control_pk = None
            old.encryption_pk = None
            old.transport_pk = None
            gen_id = old.generation_id
        else:
            gen_id = ident.device_id
        self.cloud_machines[ident.device_id] = CloudMachineState.from_identity(
            ident, machine_id, gen_id, active=True
        )

    def revoke_cloud_machine(self, target_id: bytes) -> None:
        row = self.cloud_machines[target_id]
        assert row.active
        row.active = False
        row.control_pk = None
        row.encryption_pk = None
        row.transport_pk = None

    def compute_state_digest(self, *, include_leaves: bool = True) -> dict:
        sorted_m = sorted(self.memberships.values(), key=lambda m: m.membership_id)
        m_leaves = [m.membership_id + m.user_id + bytes([m.role]) for m in sorted_m]
        m_root = mth(m_leaves)

        sorted_d = sorted(self.devices.values(), key=lambda d: d.device_id)
        d_leaves = [d.merkle_leaf for d in sorted_d]
        d_root = mth(d_leaves)

        sorted_j = sorted(self.closed_joins, key=lambda p: p[0] + p[1])
        j_leaves = [did + rid for did, rid in sorted_j]
        j_root = mth(j_leaves)

        sorted_e = sorted(self.epochs, key=lambda e: e.epoch)
        e_leaves = [e.merkle_leaf for e in sorted_e]
        e_root = mth(e_leaves)

        sorted_c = sorted(self.cloud_machines.values(), key=lambda c: c.cloud_device_id)
        c_leaves = [c.merkle_leaf for c in sorted_c]
        c_root = mth(c_leaves)

        # 12-element stateDigestInput (§6.3)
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
            "membershipsRoot": m_root.hex(),
            "devicesRoot": d_root.hex(),
            "closedJoinsRoot": j_root.hex(),
            "epochsRoot": e_root.hex(),
            "cloudMachinesRoot": c_root.hex(),
            "stateDigestInputHex": digest_input.hex(),
            "stateDigest": digest.hex(),
        }
        if include_leaves:
            out["membershipsLeaves"] = [x.hex() for x in m_leaves]
            out["devicesLeaves"] = [x.hex() for x in d_leaves]
            out["closedJoinsLeaves"] = [x.hex() for x in j_leaves]
            out["epochsLeaves"] = [x.hex() for x in e_leaves]
            out["cloudMachinesLeaves"] = [x.hex() for x in c_leaves]
        return out

    def build_snapshot_v7(self) -> dict:
        sorted_m = sorted(self.memberships.values(), key=lambda m: m.membership_id)
        sorted_d = sorted(self.devices.values(), key=lambda d: d.device_id)
        sorted_j = sorted(self.closed_joins, key=lambda p: p[0] + p[1])
        sorted_e = sorted(self.epochs, key=lambda e: e.epoch)
        sorted_c = sorted(self.cloud_machines.values(), key=lambda c: c.cloud_device_id)

        memberships_table = b"".join(m.membership_id + m.user_id + bytes([m.role]) for m in sorted_m)
        devices_table = b"".join(d.leaf_base for d in sorted_d)

        machine_bindings_parts = []
        for idx, d in enumerate(sorted_d):
            if d.kind == 1:
                assert d.generation_id is not None and d.machine_id is not None
                machine_bindings_parts.append(
                    struct.pack(">I", idx)
                    + d.generation_id
                    + struct.pack(">H", len(d.machine_id))
                    + d.machine_id
                )
        machine_bindings_table = b"".join(machine_bindings_parts)

        device_signing_keys = b"".join(d.signing_pk for d in sorted_d)
        active_d = [d for d in sorted_d if d.active]
        active_control_keys = b"".join(d.control_pk for d in active_d)
        active_encryption_keys = b"".join(d.encryption_pk for d in active_d)
        active_transport_keys = b"".join(d.transport_pk for d in active_d)
        closed_joins_table = b"".join(did + rid for did, rid in sorted_j)
        epoch_commitments = b"".join(e.commitment for e in sorted_e)
        epoch_history_packets = b"".join(
            e.history_packet for e in sorted_e if e.epoch >= 1 and e.history_packet is not None
        )
        abandonment_links = b"".join(
            struct.pack(">II", e.epoch, e.base_epoch) for e in sorted_e if e.base_epoch is not None
        )

        # SnapshotV7[18..22] (§7.1)
        cloud_machines_table = b"".join(c.merkle_leaf for c in sorted_c)
        cloud_signing_keys = b"".join(c.signing_pk for c in sorted_c)
        active_c = [c for c in sorted_c if c.active]
        active_cloud_ctrl = b"".join(c.control_pk for c in active_c if c.control_pk is not None)
        active_cloud_enc = b"".join(c.encryption_pk for c in active_c if c.encryption_pk is not None)
        active_cloud_tr = b"".join(c.transport_pk for c in active_c if c.transport_pk is not None)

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
            cloud_machines_table,
            cloud_signing_keys,
            active_cloud_ctrl,
            active_cloud_enc,
            active_cloud_tr,
        ]
        assert len(snapshot_tuple) == 23
        snapshot_bytes = encode_cbor(snapshot_tuple)
        state_digest_bytes = bytes.fromhex(self.compute_state_digest(include_leaves=False)["stateDigest"])

        total_bytes = len(snapshot_bytes)
        total_chunks = math.ceil(total_bytes / MAX_SNAPSHOT_CHUNK_BYTES)
        chunk_digests = []
        for i in range(total_chunks):
            chunk = snapshot_bytes[i * MAX_SNAPSHOT_CHUNK_BYTES : (i + 1) * MAX_SNAPSHOT_CHUNK_BYTES]
            chunk_digests.append(sha256(DOMAIN_SNAPSHOT_CHUNK_V1 + struct.pack(">I", i) + chunk))
        manifest_bytes = encode_cbor(
            [7, state_digest_bytes, total_bytes, MAX_SNAPSHOT_CHUNK_BYTES, b"".join(chunk_digests)]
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
                "memberships": len(sorted_m),
                "devices": len(sorted_d),
                "activeDevices": len(active_d),
                "cloudMachines": len(sorted_c),
                "activeCloudMachines": len(active_c),
                "epochs": len(sorted_e),
            },
        }


def sign_record(body: list, signer: Identity) -> tuple[bytes, bytes, bytes]:
    body_bytes = encode_cbor(body)
    sig = signer.sign_control(DOMAIN_SIG_V2, body_bytes)
    rec = encode_cbor([body, sig])
    assert len(rec) <= MAX_RECORD_BYTES
    return rec, body_bytes, sha256(DOMAIN_REC_V2 + body_bytes)


def make_evidence(domain: bytes, body: list, subject: Identity) -> dict:
    body_bytes = encode_cbor(body)
    dev_sig = subject.sign_device(domain, body_bytes)
    ctrl_sig = subject.sign_control(domain, body_bytes)
    ev = encode_cbor([body, dev_sig, ctrl_sig])
    assert len(ev) <= 16384
    return {
        "domain": domain.decode("ascii"),
        "subjectDeviceId": subject.device_id.hex(),
        "evidenceBodyHex": body_bytes.hex(),
        "deviceSignature": dev_sig.hex(),
        "controlSignature": ctrl_sig.hex(),
        "evidenceHex": ev.hex(),
        "possessionDigest": sha256(DOMAIN_POSSESS_EVIDENCE_V1 + ev).hex(),
    }


def seed_for(tag: str) -> bytes:
    return sha256(tag.encode("ascii"))


def main() -> None:
    assert_pinned_versions()

    # Reuse Part 1/2 Owner, Bob, and Machine-1 seeds so non-cloud deviceIds match across all suites
    owner = Identity("owner", bytes([0x01]) * 32, bytes([0x42]) * 32, bytes([0x11]) * 32)
    bob = Identity("bob", bytes([0x02]) * 32, bytes([0x43]) * 32, bytes([0x12]) * 32)
    personal_m1 = Identity("owner-machine-1", bytes([0x06]) * 32, bytes([0x47]) * 32, bytes([0x16]) * 32)

    cm1 = Identity("cloud-alpha-1", seed_for("cm1-sig"), seed_for("cm1-enc"), seed_for("cm1-tr"))
    cm2 = Identity("cloud-alpha-2-rekey", seed_for("cm2-sig"), seed_for("cm2-enc"), seed_for("cm2-tr"))
    cm3 = Identity("cloud-beta-1", seed_for("cm3-sig"), seed_for("cm3-enc"), seed_for("cm3-tr"))
    cm4 = Identity("cloud-gamma-1", seed_for("cm4-sig"), seed_for("cm4-enc"), seed_for("cm4-tr"))

    user_owner = bytes([0xA1]) * 32
    user_bob = bytes([0xA2]) * 32
    mem_owner = bytes([0xB1]) * 16
    mem_bob = bytes([0xB2]) * 16
    personal_machine_id = "machine/é".encode("utf-8")
    cloud_alpha_id = "cloud/alpha-é".encode("utf-8")
    cloud_beta_id = b"cloud/beta"
    cloud_gamma_id = b"cloud/gamma"

    state = LedgerState()
    records: list[bytes] = []
    record_hashes: list[bytes] = []
    possessions: list[dict] = []

    def append_ordinary(signer: Identity, op: list) -> bytes:
        rec, _, h = sign_record([state.head, signer.device_id, op], signer)
        records.append(rec)
        record_hashes.append(h)
        state.position += 1
        state.head = h
        return h

    # Pos 0: Genesis (unchanged 6-tuple; empty cloudMachinesRoot = SHA-256(""))
    k0 = bytes([0xE0]) * 32
    k0_commit = commit_epoch_key(b"", 0, k0)
    gen_rec, _, gen_hash = sign_record([2, 1, owner.key_bundle, user_owner, mem_owner, k0_commit], owner)
    records.append(gen_rec)
    record_hashes.append(gen_hash)
    state.genesis = gen_hash
    state.position = 0
    state.head = gen_hash
    state.memberships[mem_owner] = MembershipState(mem_owner, user_owner, 1)
    state.add_device(owner, mem_owner, 0)
    state.epochs.append(EpochState(0, k0_commit))
    digest_pos0 = state.compute_state_digest(include_leaves=True)
    snap_pos0 = state.build_snapshot_v7()

    # Pos 1: Tag 9 declareCapabilities([1, 2])
    append_ordinary(owner, [9, [1, 2]])
    state.capabilities = [1, 2]

    # Pos 2: Tag 1 admitMember (Bob)
    req_bob = bytes([0xC1]) * 16
    ev_bob = make_evidence(DOMAIN_JOIN_EVIDENCE_V1, [state.genesis, req_bob, user_bob, bob.key_bundle, None], bob)
    ev_bob["recordPosition"] = 2
    possessions.append(ev_bob)
    append_ordinary(owner, [1, mem_bob, [req_bob, user_bob, bob.key_bundle, None, bytes.fromhex(ev_bob["possessionDigest"])]])
    state.memberships[mem_bob] = MembershipState(mem_bob, user_bob, 3)
    state.add_device(bob, mem_bob, 0)
    state.closed_joins.append((bob.device_id, req_bob))

    # Pos 3: Tag 3 setRole (Bob -> Admin)
    append_ordinary(owner, [3, mem_bob, 1])
    state.memberships[mem_bob].role = 2

    # Pos 4: Tag 4 admitDevice (Owner personal machine `personal_m1`, machineId = "machine/é")
    ev_pm1 = make_evidence(DOMAIN_POSSESS_V3, [state.genesis, mem_owner, 1, personal_m1.key_bundle, personal_machine_id], personal_m1)
    ev_pm1["recordPosition"] = 4
    possessions.append(ev_pm1)
    append_ordinary(owner, [4, 1, personal_m1.key_bundle, bytes.fromhex(ev_pm1["possessionDigest"]), personal_machine_id, None])
    state.add_device(personal_m1, mem_owner, 1, machine_id=personal_machine_id)

    # Pos 5: Tag 14 admitCloudMachine (Owner admits `cm1`, replaces = null) + possess-cloud/v1
    ev_cm1 = make_evidence(DOMAIN_POSSESS_CLOUD_V1, [state.genesis, cm1.key_bundle, cloud_alpha_id], cm1)
    ev_cm1["recordPosition"] = 5
    ev_cm1["machineIdUtf8"] = cloud_alpha_id.decode("utf-8")
    possessions.append(ev_cm1)
    append_ordinary(owner, [14, cm1.key_bundle, bytes.fromhex(ev_cm1["possessionDigest"]), cloud_alpha_id, None])
    state.admit_cloud_machine(cm1, cloud_alpha_id, replaces=None)

    # Pos 6: Tag 14 in-place rekey (Admin Bob replaces `cm1` -> `cm2`, preserving generationId = cm1.device_id)
    ev_cm2 = make_evidence(DOMAIN_POSSESS_CLOUD_V1, [state.genesis, cm2.key_bundle, cloud_alpha_id], cm2)
    ev_cm2["recordPosition"] = 6
    ev_cm2["machineIdUtf8"] = cloud_alpha_id.decode("utf-8")
    possessions.append(ev_cm2)
    append_ordinary(bob, [14, cm2.key_bundle, bytes.fromhex(ev_cm2["possessionDigest"]), cloud_alpha_id, cm1.device_id])
    state.admit_cloud_machine(cm2, cloud_alpha_id, replaces=cm1.device_id)

    # Pos 7: Tag 14 admitCloudMachine (Owner admits `cm3`, machineId = "cloud/beta")
    ev_cm3 = make_evidence(DOMAIN_POSSESS_CLOUD_V1, [state.genesis, cm3.key_bundle, cloud_beta_id], cm3)
    ev_cm3["recordPosition"] = 7
    ev_cm3["machineIdUtf8"] = cloud_beta_id.decode("utf-8")
    possessions.append(ev_cm3)
    append_ordinary(owner, [14, cm3.key_bundle, bytes.fromhex(ev_cm3["possessionDigest"]), cloud_beta_id, None])
    state.admit_cloud_machine(cm3, cloud_beta_id, replaces=None)

    # Pos 8: Tag 15 revokeCloudMachine (Owner revokes `cm3` -> sets rotationRequired = true)
    append_ordinary(owner, [15, cm3.device_id])
    state.revoke_cloud_machine(cm3.device_id)
    state.rotation_required = True

    # Pos 9: Tag 14 admitCloudMachine (Owner admits `cm4`, machineId = "cloud/gamma")
    ev_cm4 = make_evidence(DOMAIN_POSSESS_CLOUD_V1, [state.genesis, cm4.key_bundle, cloud_gamma_id], cm4)
    ev_cm4["recordPosition"] = 9
    ev_cm4["machineIdUtf8"] = cloud_gamma_id.decode("utf-8")
    possessions.append(ev_cm4)
    append_ordinary(owner, [14, cm4.key_bundle, bytes.fromhex(ev_cm4["possessionDigest"]), cloud_gamma_id, None])
    state.admit_cloud_machine(cm4, cloud_gamma_id, replaces=None)

    # Pos 10: Tag 16 revokeCloudMachineAndPublishEpoch (Admin Bob revokes `cm4` + publishes epoch 1)
    k1 = bytes([0xE1]) * 32
    k1_commit = commit_epoch_key(state.genesis, 1, k1)
    hist1 = seal_history_packet(state.genesis, 1, k0, k1, bytes([0x22]) * 24)
    append_ordinary(bob, [16, cm4.device_id, 1, k1_commit, hist1])
    state.revoke_cloud_machine(cm4.device_id)
    state.epochs.append(EpochState(1, k1_commit, hist1))
    state.rotation_required = False

    digest_pos10 = state.compute_state_digest(include_leaves=True)
    snap_pos10 = state.build_snapshot_v7()
    head_pos10 = state.head

    # --- Quota boundary scenarios (64 active & 512 lifetime) built by replaying real signed histories ---
    # Scenario A: 64 active cloud machines (pos 0 genesis + pos 1 tag 9 + pos 2..65 = 64 real tag 14s)
    st_64 = LedgerState()
    st_64.genesis = state.genesis
    st_64.position = 1
    st_64.head = record_hashes[1]
    st_64.capabilities = [1, 2]
    st_64.memberships[mem_owner] = MembershipState(mem_owner, user_owner, 1)
    st_64.add_device(owner, mem_owner, 0)
    st_64.epochs.append(EpochState(0, k0_commit))
    cm64_first = None
    for i in range(64):
        c = Identity(f"q64-{i}", seed_for(f"q64-sig/{i}"), seed_for(f"q64-enc/{i}"), seed_for(f"q64-tr/{i}"))
        mid = f"cloud/q64-{i:02d}".encode("ascii")
        ev_c = make_evidence(DOMAIN_POSSESS_CLOUD_V1, [st_64.genesis, c.key_bundle, mid], c)
        _, _, h_c = sign_record(
            [st_64.head, owner.device_id, [14, c.key_bundle, bytes.fromhex(ev_c["possessionDigest"]), mid, None]],
            owner,
        )
        st_64.position += 1
        st_64.head = h_c
        st_64.admit_cloud_machine(c, mid, replaces=None)
        if i == 0:
            cm64_first = (c, mid)
    assert cm64_first is not None
    assert st_64.position == 65
    snap_64 = st_64.build_snapshot_v7()

    cm64_rekey = Identity("q64-rekey", seed_for("q64-rk-sig"), seed_for("q64-rk-enc"), seed_for("q64-rk-tr"))
    ev_q64_rk = make_evidence(DOMAIN_POSSESS_CLOUD_V1, [state.genesis, cm64_rekey.key_bundle, cm64_first[1]], cm64_rekey)
    rec_q64_rekey_ok, _, _ = sign_record(
        [st_64.head, owner.device_id, [14, cm64_rekey.key_bundle, bytes.fromhex(ev_q64_rk["possessionDigest"]), cm64_first[1], cm64_first[0].device_id]],
        owner,
    )

    cm65_over = Identity("q64-over", seed_for("q64-ov-sig"), seed_for("q64-ov-enc"), seed_for("q64-ov-tr"))
    ev_q65 = make_evidence(DOMAIN_POSSESS_CLOUD_V1, [state.genesis, cm65_over.key_bundle, b"cloud/q64-65"], cm65_over)
    rec_q65_fail, _, _ = sign_record(
        [st_64.head, owner.device_id, [14, cm65_over.key_bundle, bytes.fromhex(ev_q65["possessionDigest"]), b"cloud/q64-65", None]],
        owner,
    )

    # Scenario B: 512 lifetime cloud machines built from a real 518-record chain:
    # pos 0 genesis + pos 1 tag 9 + 1 initial tag 14 + 511 in-place rekey tag 14s + 4 tag 13 checkpoints at 129*k
    st_512 = LedgerState()
    st_512.genesis = state.genesis
    st_512.position = 1
    st_512.head = record_hashes[1]
    st_512.capabilities = [1, 2]
    st_512.memberships[mem_owner] = MembershipState(mem_owner, user_owner, 1)
    st_512.add_device(owner, mem_owner, 0)
    st_512.epochs.append(EpochState(0, k0_commit))
    q512_machine_id = b"cloud/q512-active"
    q512_checkpoints: list[dict[str, Any]] = []
    cm512_prev: Identity | None = None
    for i in range(512):
        while (st_512.position + 1) % 129 == 0:
            cp_parent = st_512.position
            cp_digest = bytes.fromhex(st_512.compute_state_digest(include_leaves=False)["stateDigest"])
            _, _, h_cp = sign_record([st_512.head, owner.device_id, [13, cp_parent, cp_digest]], owner)
            st_512.position += 1
            st_512.head = h_cp
            q512_checkpoints.append(
                {
                    "position": st_512.position,
                    "parentPosition": cp_parent,
                    "stateDigest": cp_digest.hex(),
                    "recordHash": h_cp.hex(),
                }
            )
        c = Identity(f"q512-{i}", seed_for(f"q512-sig/{i}"), seed_for(f"q512-enc/{i}"), seed_for(f"q512-tr/{i}"))
        ev_c = make_evidence(DOMAIN_POSSESS_CLOUD_V1, [st_512.genesis, c.key_bundle, q512_machine_id], c)
        replaces_id = None if cm512_prev is None else cm512_prev.device_id
        _, _, h_c = sign_record(
            [st_512.head, owner.device_id, [14, c.key_bundle, bytes.fromhex(ev_c["possessionDigest"]), q512_machine_id, replaces_id]],
            owner,
        )
        st_512.position += 1
        st_512.head = h_c
        st_512.admit_cloud_machine(c, q512_machine_id, replaces=replaces_id)
        cm512_prev = c
    assert cm512_prev is not None
    cm512_active = cm512_prev
    assert st_512.position == 517
    assert len(st_512.cloud_machines) == 512
    assert sum(1 for r in st_512.cloud_machines.values() if r.active) == 1
    assert len({r.generation_id for r in st_512.cloud_machines.values()}) == 1
    assert [cp["position"] for cp in q512_checkpoints] == [129, 258, 387, 516]
    snap_512 = st_512.build_snapshot_v7()

    cm513_init = Identity("q512-over-init", seed_for("q512-oi-sig"), seed_for("q512-oi-enc"), seed_for("q512-oi-tr"))
    ev_q513_init = make_evidence(DOMAIN_POSSESS_CLOUD_V1, [state.genesis, cm513_init.key_bundle, b"cloud/q512-513"], cm513_init)
    rec_q513_init_fail, _, _ = sign_record(
        [st_512.head, owner.device_id, [14, cm513_init.key_bundle, bytes.fromhex(ev_q513_init["possessionDigest"]), b"cloud/q512-513", None]],
        owner,
    )
    ev_q513_rekey = make_evidence(DOMAIN_POSSESS_CLOUD_V1, [state.genesis, cm513_init.key_bundle, b"cloud/q512-active"], cm513_init)
    rec_q513_rekey_fail, _, _ = sign_record(
        [st_512.head, owner.device_id, [14, cm513_init.key_bundle, bytes.fromhex(ev_q513_rekey["possessionDigest"]), b"cloud/q512-active", cm512_active.device_id]],
        owner,
    )

    # --- Negative cases anchored at pos 11 (after pos 10) or pos 129 ---
    fresh = Identity("fresh-neg", seed_for("neg-sig"), seed_for("neg-enc"), seed_for("neg-tr"))
    invalid_cases = []

    # 1. Bidirectional machineId conflicts
    ev_conflict_c = make_evidence(DOMAIN_POSSESS_CLOUD_V1, [state.genesis, fresh.key_bundle, personal_machine_id], fresh)
    rec_conflict_c, _, _ = sign_record(
        [head_pos10, owner.device_id, [14, fresh.key_bundle, bytes.fromhex(ev_conflict_c["possessionDigest"]), personal_machine_id, None]],
        owner,
    )
    invalid_cases.append(
        {
            "name": "machine-id-conflict-cloud-takes-device",
            "atPosition": 11,
            "expectedError": "invalid-operation",
            "reason": "Tag 14 initial admission reuses machineId 'machine/é' currently active in devices (§4.8)",
            "recordHex": rec_conflict_c.hex(),
            "evidenceHex": ev_conflict_c["evidenceHex"],
        }
    )

    ev_conflict_d = make_evidence(DOMAIN_POSSESS_V3, [state.genesis, mem_owner, 1, fresh.key_bundle, cloud_alpha_id], fresh)
    rec_conflict_d, _, _ = sign_record(
        [head_pos10, owner.device_id, [4, 1, fresh.key_bundle, bytes.fromhex(ev_conflict_d["possessionDigest"]), cloud_alpha_id, None]],
        owner,
    )
    invalid_cases.append(
        {
            "name": "machine-id-conflict-device-takes-cloud",
            "atPosition": 11,
            "expectedError": "invalid-operation",
            "reason": "Tag 4 (kind=1, replaces=null) reuses machineId 'cloud/alpha-é' currently active in cloudMachines (§4.4)",
            "recordHex": rec_conflict_d.hex(),
            "evidenceHex": ev_conflict_d["evidenceHex"],
        }
    )

    # 2. Cross-table component key reuse (replay)
    cross_mldsa_bundle = [owner.mldsa_pk + fresh.ctrl_p384_pk, fresh.signing_pk, fresh.encryption_pk, fresh.transport_pk]
    rec_cross_mldsa, _, _ = sign_record(
        [head_pos10, owner.device_id, [14, cross_mldsa_bundle, bytes([0x90]) * 32, b"cloud/dup-mldsa", None]],
        owner,
    )
    invalid_cases.append(
        {
            "name": "cross-table-key-reuse-cloud-reuses-device-mldsa",
            "atPosition": 11,
            "expectedError": "replay",
            "reason": "Cloud machine reuses owner device's ML-DSA-65 key across devices ∪ cloudMachines (§3.3)",
            "recordHex": rec_cross_mldsa.hex(),
        }
    )

    cross_p384_bundle = [fresh.control_pk, owner.ctrl_p384_pk, fresh.encryption_pk, fresh.transport_pk]
    rec_cross_p384, _, _ = sign_record(
        [head_pos10, owner.device_id, [14, cross_p384_bundle, bytes([0x91]) * 32, b"cloud/dup-p384", None]],
        owner,
    )
    invalid_cases.append(
        {
            "name": "cross-table-key-reuse-cloud-reuses-device-p384",
            "atPosition": 11,
            "expectedError": "replay",
            "reason": "Cloud machine signingPublicKey reuses owner's controlP384PublicKey (§3.3 shared P-384 set)",
            "recordHex": rec_cross_p384.hex(),
        }
    )

    cross_xwing_bundle = [fresh.control_pk, fresh.signing_pk, cm1.encryption_pk, fresh.transport_pk]
    rec_cross_xwing, _, _ = sign_record(
        [head_pos10, owner.device_id, [4, 0, cross_xwing_bundle, bytes([0x92]) * 32]],
        owner,
    )
    invalid_cases.append(
        {
            "name": "cross-table-key-reuse-device-reuses-retired-cloud-xwing",
            "atPosition": 11,
            "expectedError": "replay",
            "reason": "Device reuses retired cloud machine cm1's X-Wing key (§3.3 historical uniqueness)",
            "recordHex": rec_cross_xwing.hex(),
        }
    )

    cross_tr_bundle = [fresh.control_pk, fresh.signing_pk, fresh.encryption_pk, cm2.transport_pk]
    rec_cross_tr, _, _ = sign_record(
        [head_pos10, owner.device_id, [4, 0, cross_tr_bundle, bytes([0x93]) * 32]],
        owner,
    )
    invalid_cases.append(
        {
            "name": "cross-table-key-reuse-device-reuses-active-cloud-transport",
            "atPosition": 11,
            "expectedError": "replay",
            "reason": "Device reuses active cloud machine cm2's Ed25519 transport key (§3.3)",
            "recordHex": rec_cross_tr.hex(),
        }
    )

    # 3. Cloud machine signs tag 13 checkpoint (unauthorized)
    # Compute the true stateDigest at position 128 so the record fails ONLY because cm2 is unauthorized.
    st_128 = LedgerState()
    st_128.genesis = state.genesis
    st_128.position = 128
    st_128.head = seed_for("pos-128-head")
    st_128.rotation_required = state.rotation_required
    st_128.capabilities = list(state.capabilities)
    st_128.memberships = dict(state.memberships)
    st_128.devices = dict(state.devices)
    st_128.closed_joins = list(state.closed_joins)
    st_128.epochs = list(state.epochs)
    st_128.cloud_machines = dict(state.cloud_machines)
    digest_pos128 = st_128.compute_state_digest(include_leaves=False)
    rec_cm_tag13, _, _ = sign_record(
        [st_128.head, cm2.device_id, [13, 128, bytes.fromhex(digest_pos128["stateDigest"])]],
        cm2,
    )
    invalid_cases.append(
        {
            "name": "cloud-machine-signs-tag-13",
            "atPosition": 129,
            "expectedError": "unauthorized",
            "reason": "Active cloud machine cm2 is not in devices and can never sign any ledger record including tag 13 (§4.3, §4.7)",
            "recordHex": rec_cm_tag13.hex(),
        }
    )

    # 4. Tag 15 / Tag 16 target nonexistent or already revoked
    nonexistent_id = bytes([0x99]) * 32
    rec_t15_missing, _, _ = sign_record([head_pos10, owner.device_id, [15, nonexistent_id]], owner)
    rec_t15_revoked, _, _ = sign_record([head_pos10, owner.device_id, [15, cm3.device_id]], owner)
    rec_t15_regular_dev, _, _ = sign_record([head_pos10, owner.device_id, [15, personal_m1.device_id]], owner)

    k2 = bytes([0xE2]) * 32
    k2_commit = commit_epoch_key(state.genesis, 2, k2)
    hist2 = seal_history_packet(state.genesis, 2, k1, k2, bytes([0x23]) * 24)
    rec_t16_missing, _, _ = sign_record([head_pos10, owner.device_id, [16, nonexistent_id, 2, k2_commit, hist2]], owner)
    rec_t16_revoked, _, _ = sign_record([head_pos10, owner.device_id, [16, cm4.device_id, 2, k2_commit, hist2]], owner)

    invalid_cases.extend(
        [
            {
                "name": "tag-15-nonexistent-target",
                "atPosition": 11,
                "expectedError": "invalid-operation",
                "reason": "Tag 15 targetCloudDeviceId does not exist in cloudMachines (§4.8)",
                "recordHex": rec_t15_missing.hex(),
            },
            {
                "name": "tag-15-already-revoked-target",
                "atPosition": 11,
                "expectedError": "invalid-operation",
                "reason": "Tag 15 target cm3 is already inactive (§4.8)",
                "recordHex": rec_t15_revoked.hex(),
            },
            {
                "name": "tag-15-targets-regular-device",
                "atPosition": 11,
                "expectedError": "invalid-operation",
                "reason": "Tag 15 targets a devices table entry (personal_m1), not a cloudMachines row (§4.8)",
                "recordHex": rec_t15_regular_dev.hex(),
            },
            {
                "name": "tag-16-nonexistent-target",
                "atPosition": 11,
                "expectedError": "invalid-operation",
                "reason": "Tag 16 targetCloudDeviceId does not exist in cloudMachines (§4.8)",
                "recordHex": rec_t16_missing.hex(),
            },
            {
                "name": "tag-16-already-revoked-target",
                "atPosition": 11,
                "expectedError": "invalid-operation",
                "reason": "Tag 16 target cm4 is already inactive (§4.8)",
                "recordHex": rec_t16_revoked.hex(),
            },
        ]
    )

    # 5. Unauthorized non-personal signer (machine device signs tag 14) & rekey machineId mismatch
    ev_unauth = make_evidence(DOMAIN_POSSESS_CLOUD_V1, [state.genesis, fresh.key_bundle, b"cloud/unauth"], fresh)
    rec_unauth, _, _ = sign_record(
        [head_pos10, personal_m1.device_id, [14, fresh.key_bundle, bytes.fromhex(ev_unauth["possessionDigest"]), b"cloud/unauth", None]],
        personal_m1,
    )
    ev_rk_mismatch = make_evidence(DOMAIN_POSSESS_CLOUD_V1, [state.genesis, fresh.key_bundle, b"cloud/wrong-id"], fresh)
    rec_rk_mismatch, _, _ = sign_record(
        [head_pos10, owner.device_id, [14, fresh.key_bundle, bytes.fromhex(ev_rk_mismatch["possessionDigest"]), b"cloud/wrong-id", cm2.device_id]],
        owner,
    )
    invalid_cases.extend(
        [
            {
                "name": "tag-14-unauthorized-machine-signer",
                "atPosition": 11,
                "expectedError": "unauthorized",
                "reason": "Tag 14 signer must be an active personal (kind=0) device of owner or admin, not kind=1 machine (§4.8)",
                "recordHex": rec_unauth.hex(),
            },
            {
                "name": "tag-14-rekey-machine-id-mismatch",
                "atPosition": 11,
                "expectedError": "invalid-operation",
                "reason": "In-place rekey replaces cm2 ('cloud/alpha-é') with mismatched machineId 'cloud/wrong-id' (§4.8)",
                "recordHex": rec_rk_mismatch.hex(),
            },
            {
                "name": "possess-cloud-digest-mismatch",
                "atPosition": 5,
                "expectedError": "bad-proof",
                "reason": "1-bit flip in possess-cloud/v1 evidence bytes fails possessionDigest check (§5.4)",
                "expectedPossessionDigest": ev_cm1["possessionDigest"],
                "evidenceHex": flip_bit(bytes.fromhex(ev_cm1["evidenceHex"]), len(bytes.fromhex(ev_cm1["evidenceHex"])) - 1).hex(),
            },
        ]
    )

    output = {
        "source": (
            "Independent Python reference for specs/e2ee/formats-v1.md cloud-machine registry "
            "(main after PR #3859) using cryptography==51.0.1, "
            "dilithium-py==1.5.1, kyber-py==1.2.0, and pynacl==1.6.2."
        ),
        "specRevision": "main",
        "identities": {
            "ownerDeviceId": owner.device_id.hex(),
            "bobDeviceId": bob.device_id.hex(),
            "personalMachineDeviceId": personal_m1.device_id.hex(),
            "cloudAlpha1DeviceId": cm1.device_id.hex(),
            "cloudAlpha2RekeyDeviceId": cm2.device_id.hex(),
            "cloudBetaDeviceId": cm3.device_id.hex(),
            "cloudGammaDeviceId": cm4.device_id.hex(),
        },
        "keyedPositions": {
            "genesis": 0,
            "declareCapabilities1And2": 1,
            "admitBob": 2,
            "setRoleBobAdmin": 3,
            "admitPersonalMachine": 4,
            "admitCloudAlpha1Tag14": 5,
            "rekeyCloudAlpha2Tag14": 6,
            "admitCloudBetaTag14": 7,
            "revokeCloudBetaTag15": 8,
            "admitCloudGammaTag14": 9,
            "revokeCloudGammaAndPublishEpoch1Tag16": 10,
        },
        "genesis": gen_hash.hex(),
        "tag16Epoch1": {
            "previousEpochKey": k0.hex(),
            "epochKey": k1.hex(),
            "commitment": k1_commit.hex(),
            "historyPacket": hist1.hex(),
            "expectedStagingRecipients": sorted([owner.device_id.hex(), bob.device_id.hex(), personal_m1.device_id.hex()]),
        },
        "recordCount": len(records),
        "recordHashes": [h.hex() for h in record_hashes],
        "records": [r.hex() for r in records],
        "possessions": possessions,
        "stateDigests": {
            "pos0EmptyCloudMachines": digest_pos0,
            "pos10WithCloudMachines": digest_pos10,
        },
        "snapshotsV7": {
            "pos0EmptyCloudMachines": snap_pos0,
            "pos10WithCloudMachines": snap_pos10,
        },
        "quotaScenarios": {
            "active64": {
                "history": {
                    "recordCount": 66,
                    "finalPosition": st_64.position,
                    "finalHead": st_64.head.hex(),
                    "finalStateDigest": snap_64["stateDigest"],
                    "seedScheme": "SHA-256('q64-{sig,enc,tr}/<i>') for i in 0..63, machineId='cloud/q64-{i:02d}'",
                },
                "baseSnapshotV7": snap_64,
                "rekeyAt64ActiveAllowed": {
                    "expectedResult": "ok",
                    "reason": "In-place rekey at 64 active consumes 0 active slots and 1 lifetime slot (§4.5, §4.8)",
                    "recordHex": rec_q64_rekey_ok.hex(),
                    "evidenceHex": ev_q64_rk["evidenceHex"],
                },
                "initialAt64ActiveRejected": {
                    "expectedError": "device-quota-exceeded",
                    "reason": "65th active cloud machine exceeds 64 active cap (§4.5, §4.8)",
                    "recordHex": rec_q65_fail.hex(),
                    "evidenceHex": ev_q65["evidenceHex"],
                },
            },
            "lifetime512": {
                "history": {
                    "recordCount": 518,
                    "finalPosition": st_512.position,
                    "finalHead": st_512.head.hex(),
                    "finalStateDigest": snap_512["stateDigest"],
                    "machineIdUtf8": q512_machine_id.decode("utf-8"),
                    "checkpoints": q512_checkpoints,
                    "seedScheme": "SHA-256('q512-{sig,enc,tr}/<i>') for i in 0..511 (1 initial + 511 in-place rekeys + 4 tag-13 checkpoints at 129*k)",
                },
                "baseSnapshotV7": snap_512,
                "initialAt512LifetimeRejected": {
                    "expectedError": "device-quota-exceeded",
                    "reason": "513th lifetime cloud machine (initial) exceeds 512 lifetime cap (§4.5, §4.8)",
                    "recordHex": rec_q513_init_fail.hex(),
                    "evidenceHex": ev_q513_init["evidenceHex"],
                },
                "rekeyAt512LifetimeRejected": {
                    "expectedError": "device-quota-exceeded",
                    "reason": "513th lifetime cloud machine (in-place rekey) exceeds 512 lifetime cap even when active == 1 (§4.5, §4.8)",
                    "recordHex": rec_q513_rekey_fail.hex(),
                    "evidenceHex": ev_q513_rekey["evidenceHex"],
                },
            },
        },
        "invalidCases": invalid_cases,
    }
    print(json.dumps(output, indent=2))


if __name__ == "__main__":
    main()
