"""Independent single-violation vectors for the Lody E2EE ledger verifier.

Every case is a correctly signed, correctly chained record that breaks exactly one rule of
specs/e2ee/formats-v1.md (§2-§4), so a verifier that forgets that rule accepts it. Corrupting
a valid record instead is usually caught by some other check and hides the missing one.

Cases extend the frozen `ledger-v2-vector.json` chain, which is read and never rewritten:
`base` is how many of its records precede the case, `setup` indexes further valid records in
`setupRecords`, and `recordHex` is the record under test. `controls` are valid records on the same bases; they show
that the bases and operation layouts are accepted, so a rejection is due to the violated rule.
`expectedError` is the TypeScript code; `expectedErrorRust` appears only where loro-e2ee-core names
the same rejection differently (unknown tags and kinds per §4.5, and signature failures).

Not covered here: the device and cloud-machine quotas, and the capability 1 and 2 gates, which
no record can reach because position 1 must declare both.

No TypeScript or Rust production code is used. Helpers come from generate-ledger-v2-vector.py.

Run (from packages/e2ee-core/):
  uv run --no-project --with cryptography==51.0.1 --with dilithium-py==1.5.1 --with kyber-py==1.2.0 \\
    python test/generate-ledger-rejections-v1-vector.py > test/ledger-rejections-v1-vector.json
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import sys
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric import mldsa

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("ledger_v2", HERE / "generate-ledger-v2-vector.py")
assert _spec and _spec.loader
v2 = importlib.util.module_from_spec(_spec)
sys.modules["ledger_v2"] = v2
_spec.loader.exec_module(v2)

P384_P = 2**384 - 2**128 - 2**96 + 2**32 - 1
P384_B = 0xB3312FA7E23EE7E4988E056BE3F82D19181D9C6EFE8141120314088F5013875AC656398D8A2ED19D2A85C8EDD3EC2AEF
ED_P = 2**255 - 19
ED_D = (-121665 * pow(121666, -1, ED_P)) % ED_P

MEM_OWNER, MEM_BOB, MEM_CAROL = (bytes([b]) * 16 for b in (0xB1, 0xB2, 0xB3))
USER_BOB, USER_CAROL = (bytes([b]) * 32 for b in (0xA2, 0xA3))
MACHINE_ID = "machine/é".encode()


def filled(value: int, size: int = 32) -> bytes:
    return bytes([value]) * size


def commit(tag: str) -> bytes:
    return hashlib.sha256(b"rejection-vector-commitment/" + tag.encode()).digest()


PACKET = v2.synthetic_history_packet(0xFFFF)


class Chain:
    """Valid records appended after a prefix of the frozen chain."""

    def __init__(self, frozen: dict, base: int) -> None:
        self.base = base
        self.head = bytes.fromhex(frozen["recordHashes"][base - 1])
        self.setup: list[bytes] = []

    def add(self, signer, operation: list) -> "Chain":
        record, _, self.head = v2.sign_record([self.head, signer.device_id, operation], signer)
        self.setup.append(record)
        return self


def raw_record(body_bytes: bytes, signer, *, ctx: bytes = v2.DOMAIN_SIG_V2) -> bytes:
    """Record around already encoded (possibly non-canonical) body bytes, signed as they are."""
    return b"\x82" + body_bytes + v2.encode_cbor(signer.sign_control(ctx, body_bytes))


def ed25519_encode(x: int, y: int) -> bytes:
    return (y | ((x & 1) << 255)).to_bytes(32, "little")


def ed25519_decode(raw: bytes) -> tuple[int, int]:
    n = int.from_bytes(raw, "little")
    y, sign = n & ((1 << 255) - 1), n >> 255
    x2 = (y * y - 1) * pow(ED_D * y * y + 1, -1, ED_P) % ED_P
    x = pow(x2, (ED_P + 3) // 8, ED_P)
    if (x * x - x2) % ED_P:
        x = x * pow(2, (ED_P - 1) // 4, ED_P) % ED_P
    assert (x * x - x2) % ED_P == 0
    return (x if x & 1 == sign else ED_P - x), y


def main() -> None:
    v2.assert_pinned_versions()
    frozen = json.loads((HERE / "ledger-v2-vector.json").read_text())
    dev = {
        d["name"]: v2.Device(
            d["name"],
            *(bytes.fromhex(d[k]) for k in ("signatureSeed", "encryptionSeed", "transportSeed")),
        )
        for d in frozen["devices"]
    }
    owner, bob, carol, phone = (dev[n] for n in ("owner", "bob", "carol", "owner-phone"))
    owner_r, carol_r = dev["owner-recovery"], dev["carol-recovery"]
    machine2, machine3 = dev["owner-machine-2-replace"], dev["owner-machine-3-readmit"]
    new = v2.Device("new", filled(0x21), filled(0x31), filled(0x41))
    spare = v2.Device("spare", filled(0x22), filled(0x32), filled(0x42))
    third = v2.Device("third", filled(0x23), filled(0x33), filled(0x43))

    controls: list[dict] = []
    cases: list[dict] = []
    setup_records: list[str] = []

    def setup_index(record: bytes) -> int:
        if record.hex() not in setup_records:
            setup_records.append(record.hex())
        return setup_records.index(record.hex())

    def base() -> Chain:
        # After position 14: epoch 2 with epoch 1 abandoned; owner {personal, recovery, machine3},
        # Bob an admin, Carol a guest {personal, recovery}; phone, machine1 and machine2 retired.
        return Chain(frozen, 15)

    def emit(into: list, name: str, chain: Chain, record: bytes, **extra) -> None:
        assert name not in {c["name"] for c in controls + cases}, name
        into.append(
            {
                "name": name,
                **extra,
                "base": chain.base,
                "setup": [setup_index(r) for r in chain.setup],
                "recordHex": record.hex(),
            }
        )

    def sign(chain: Chain, signer, operation: list) -> bytes:
        return v2.sign_record([chain.head, signer.device_id, operation], signer)[0]

    def ok(name: str, signer, operation: list, chain: Chain | None = None) -> None:
        chain = chain or base()
        emit(controls, name, chain, sign(chain, signer, operation))

    def raw(name: str, error: str, rule: str, chain: Chain, record: bytes, rust: str | None = None):
        if error == "bad-signature":
            rust = rust or "verification-failed"
        extra = {"rule": rule, "expectedError": error}
        if rust:
            extra["expectedErrorRust"] = rust
        emit(cases, name, chain, record, **extra)

    def bad(
        name: str, error: str, rule: str, signer, operation: list, chain: Chain | None = None,
        rust: str | None = None,
    ) -> None:
        chain = chain or base()
        raw(name, error, rule, chain, sign(chain, signer, operation), rust)

    # --- Shared operations -------------------------------------------------------------------
    pub = [7, 3, commit("next"), PACKET]
    digest = filled(0x90)
    carol_member = lambda: base().add(owner, [3, MEM_CAROL, 2])
    carol_admin = lambda: base().add(owner, [3, MEM_CAROL, 1])
    cloud = lambda: base().add(bob, [14, spare.key_bundle, digest, b"cloud/a", None])

    def join(bundle=None, membership=filled(0xB4, 16), user=filled(0xA4), request=filled(0xC4, 16),
             expires=None, possession=digest) -> list:
        return [1, membership, [request, user, bundle or new.key_bundle, expires, possession]]

    def machine(bundle=None, machine_id: bytes = b"machine/new", replaces=None) -> list:
        return [4, 1, bundle or new.key_bundle, digest, machine_id, replaces]

    # (label, signer, chain factory) for signers that never govern the workspace.
    not_governing = [
        ("member", carol, carol_member),
        ("guest", carol, base),
        ("owner-recovery", owner_r, base),
        ("owner-machine", machine3, base),
    ]

    def governed(prefix: str, rule: str, operation: list, chain_of=None) -> None:
        for label, signer, chain in not_governing:
            built = chain()
            if chain_of:
                built = chain_of(built)
            bad(f"{prefix}-by-{label}", "unauthorized", rule, signer, operation, built)

    # --- Signature and envelope (§2.3, §4.1, §4.3) -------------------------------------------
    ok("publish-epoch", owner, pub)
    ok("publish-epoch-by-admin", bob, pub)
    chain = base()
    body = [chain.head, owner.device_id, pub]
    body_bytes = v2.encode_cbor(body)
    good, other = owner.sign_control(v2.DOMAIN_SIG_V2, body_bytes), bob.sign_control(
        v2.DOMAIN_SIG_V2, body_bytes
    )
    raw("signature-mldsa-by-other-key", "bad-signature", "§2.3 both components must verify", chain,
        v2.encode_cbor([body, other[:3309] + good[3309:]]))
    raw("signature-ecdsa-by-other-key", "bad-signature", "§2.3 both components must verify", chain,
        v2.encode_cbor([body, good[:3309] + other[3309:]]))
    high_s = v2.P384_N - int.from_bytes(good[3357:], "big")
    raw("signature-ecdsa-high-s", "bad-signature", "§2.2 s <= (n - 1) / 2", chain,
        v2.encode_cbor([body, good[:3357] + high_s.to_bytes(48, "big")]), rust="high-s-signature")
    raw("signature-other-domain", "bad-signature", "§4.1 ctx is lody-e2ee/sig/v2", chain,
        raw_record(body_bytes, owner, ctx=v2.DOMAIN_POSSESS_V3))
    representative = (
        v2.COMPOSITE_PREFIX + v2.COMPOSITE_LABEL + bytes([len(v2.DOMAIN_SIG_V2)])
        + v2.DOMAIN_SIG_V2 + hashlib.sha512(body_bytes).digest()
    )
    no_label = v2.ML_DSA_65.sign(owner.mldsa_sk, representative, ctx=b"", deterministic=True)
    mldsa.MLDSA65PublicKey.from_public_bytes(owner.mldsa_pk).verify(no_label, representative)
    raw("signature-mldsa-empty-context", "bad-signature", "§2.3 ML-DSA context is Label", chain,
        v2.encode_cbor([body, no_label + good[3309:]]))
    raw("signature-one-byte-long", "canonical", "§4.1 controlSignature is 3405 bytes", chain,
        v2.encode_cbor([body, good + b"\0"]))
    raw("record-extra-element", "canonical", "§4.1 Record has 2 elements", chain,
        v2.encode_cbor([body, good, None]))
    raw("record-trailing-byte", "trailing", "§1.1 no trailing bytes", chain,
        v2.encode_cbor([body, good]) + b"\0")

    head_bytes, signer_bytes = v2.encode_cbor(chain.head), v2.encode_cbor(owner.device_id)
    op_tail = v2.encode_cbor(commit("next")) + v2.encode_cbor(PACKET)
    prefix = b"\x83" + head_bytes + signer_bytes
    raw("cbor-non-minimal-uint", "canonical", "§1.1 shortest-form integers", chain,
        raw_record(prefix + b"\x84\x07\x18\x03" + op_tail, owner))
    raw("cbor-non-minimal-bstr-length", "canonical", "§1.1 shortest-form lengths", chain,
        raw_record(b"\x83\x59\x00\x20" + chain.head + signer_bytes + v2.encode_cbor(pub), owner))
    raw("cbor-indefinite-array", "canonical", "§1.1 definite lengths", chain,
        raw_record(prefix + b"\x9f\x07\x03" + op_tail + b"\xff", owner))
    raw("body-extra-element", "canonical", "§4.3 OrdinaryBody has 3 elements", chain,
        raw_record(v2.encode_cbor(body + [None]), owner))
    raw("wrong-parent", "wrong-parent", "§4.3 previousHash is the hash of position p - 1", chain,
        v2.sign_record([bytes.fromhex(frozen["recordHashes"][13]), owner.device_id, pub], owner)[0])
    bad("signer-retired", "unauthorized", "§4.3 signer is an active device", phone, pub)
    bad("signer-unknown", "unauthorized", "§4.3 signer is an active device", new, pub)
    raw("genesis-after-position-0", "genesis-mismatch", "§4.2 genesis only at position 0", chain,
        bytes.fromhex(frozen["records"][0]))

    # --- Genesis (§4.2) ----------------------------------------------------------------------
    start = Chain(frozen, 1)
    start.base, start.setup = 0, []
    k0 = bytes.fromhex(frozen["genesis"]["epochCommitment"])
    genesis_body = [2, 1, owner.key_bundle, filled(0xA1), MEM_OWNER, k0]
    raw("genesis-signed-by-other-key", "bad-signature",
        "§4.2 genesis is verified against its own bundle; its hash does not cover the signature",
        start, v2.encode_cbor([genesis_body, bob.sign_control(v2.DOMAIN_SIG_V2, v2.encode_cbor(genesis_body))]))
    raw("genesis-other-user", "wrong-anchor", "§4.2 genesis hash is the pinned anchor", start,
        v2.sign_record([2, 1, owner.key_bundle, USER_BOB, MEM_OWNER, k0], owner)[0])
    raw("genesis-suite-2", "unknown-version", "§4.2 suiteId = 1", start,
        v2.sign_record([2, 2, owner.key_bundle, filled(0xA1), MEM_OWNER, k0], owner)[0])

    # --- Position 1 and tag 9 (§4.4, §4.5) ---------------------------------------------------
    first = lambda: Chain(frozen, 1)
    ok("position-1-declares-1-and-2", owner, [9, [1, 2]], first())
    bad("position-1-other-operation", "invalid-operation", "§4.5 position 1 is tag 9", owner,
        [7, 1, commit("one"), PACKET], first())
    bad("position-1-omits-1", "invalid-operation", "§4.5 position 1 declares 1", owner, [9, [2]], first())
    bad("position-1-omits-2", "invalid-operation", "§4.5 position 1 declares 2", owner, [9, [1]], first())
    ok("declare-again", bob, [9, [1, 2]])
    bad("declare-unsupported", "upgrade-required", "§4.5 unknown capability halts", owner, [9, [1, 2, 3]])
    for label, codes in (
        ("empty", []), ("zero", [0, 1]), ("duplicate", [1, 1]), ("descending", [2, 1]),
        ("over-u32", [1, 2**32]), ("17-codes", list(range(1, 18))),
    ):
        bad(f"declare-{label}", "invalid-operation", "§4.4 1..16 strictly ascending nonzero u32",
            owner, [9, codes])
    governed("declare", "§4.4 tag 9 needs an owner or admin personal device", [9, [1, 2]])

    # --- Unknown and retired tags ------------------------------------------------------------
    for tag in (0, 17):
        bad(f"unknown-tag-{tag}", "unknown-operation", "§4.5 unknown tag fails closed", owner,
            [tag, MEM_CAROL], rust="upgrade-required")
    bad("retired-tag-2", "unknown-operation", "§4.4 tag 2 is retired", owner, [2, MEM_CAROL])

    # --- Key bundles (§2.2, §3.1, §3.3), carried by tag 1 --------------------------------------
    ok("admit-member", owner, join())
    ok("admit-member-by-admin", bob, join(expires=1))
    control, signing, xwing, transport = new.key_bundle

    def bundle(rule: str, name: str, error: str, value: list) -> None:
        bad(f"bundle-{name}", error, rule, owner, join(value))

    curve = "§2.2 P-384 point is on the curve"
    off = lambda point: point[:-1] + bytes([point[-1] ^ 1])
    bundle(curve, "control-p384-off-curve", "invalid-key", [off(control), signing, xwing, transport])
    bundle(curve, "signing-p384-off-curve", "invalid-key", [control, off(signing), xwing, transport])
    x = next(
        x for x in range(1, 1000)
        if pow((x**3 - 3 * x + P384_B) % P384_P, (P384_P - 1) // 2, P384_P) == 1
    )
    y = pow((x**3 - 3 * x + P384_B) % P384_P, (P384_P + 1) // 4, P384_P)
    unreduced = b"\x04" + (x + P384_P).to_bytes(48, "big") + y.to_bytes(48, "big")
    bundle("§2.2 x < p", "signing-p384-x-not-reduced", "invalid-key", [control, unreduced, xwing, transport])
    bundle("§2.2 x < p", "control-p384-x-not-reduced", "invalid-key",
           [new.mldsa_pk + unreduced, signing, xwing, transport])
    bundle("§3.1 control and device P-384 keys differ", "own-p384-keys-equal", "invalid-key",
           [control, new.ctrl_p384_pk, xwing, transport])
    # First 12-bit coefficient of the ML-KEM-768 key set to q = 3329.
    too_big = bytes([3329 & 0xFF, (xwing[1] & 0xF0) | (3329 >> 8)]) + xwing[2:]
    bundle("§3.1 ML-KEM coefficients < q", "xwing-coefficient-q", "invalid-key",
           [control, signing, too_big, transport])
    bundle("§3.1 X25519 share is not low order", "xwing-x25519-low-order", "invalid-key",
           [control, signing, xwing[:1184] + bytes(32), transport])
    ed = "§3.1 Ed25519 key is canonical, nonzero and of prime order"
    bundle(ed, "transport-identity", "invalid-key", [control, signing, xwing, ed25519_encode(0, 1)])
    bundle(ed, "transport-non-canonical-y", "invalid-key",
           [control, signing, xwing, (ED_P + 1).to_bytes(32, "little")])
    ex, ey = ed25519_decode(transport)
    # Adding the order-2 point (0, -1) negates both coordinates.
    bundle(ed, "transport-mixed-order", "invalid-key",
           [control, signing, xwing, ed25519_encode(ED_P - ex, ED_P - ey)])
    unique = "§3.3 component keys are never reused"
    for label, value in (
        ("control-p384-reuses-control", [new.mldsa_pk + owner.ctrl_p384_pk, signing, xwing, transport]),
        ("control-p384-reuses-signing", [new.mldsa_pk + owner.signing_pk, signing, xwing, transport]),
        ("signing-p384-reuses-signing", [control, owner.signing_pk, xwing, transport]),
        ("mldsa-reuses-retired", [phone.mldsa_pk + new.ctrl_p384_pk, signing, xwing, transport]),
        ("transport-reuses-retired", [control, signing, xwing, phone.transport_pk]),
    ):
        bundle(unique, label, "replay", value)
    bundle("§3.1 KeyBundle has 4 elements", "extra-element", "canonical", new.key_bundle + [filled(0)])

    # --- Tag 1 admitMember ---------------------------------------------------------------------
    governed("admit-member", "§4.4 tag 1 needs an owner or admin personal device", join())
    bad("admit-member-active-membership", "replay", "§4.4 membershipId is new", owner,
        join(membership=MEM_BOB))
    bad("admit-member-active-user", "replay", "§4.4 a user has one current membership", owner,
        join(user=USER_BOB))
    removed = lambda: base().add(owner, [10, MEM_CAROL])
    ok("readmit-removed-user", owner, join(user=USER_CAROL), removed())
    bad("admit-member-removed-membership", "replay", "§4.4 membershipId is never reused", owner,
        join(membership=MEM_CAROL, user=USER_CAROL), removed())
    layout = "§4.4 exact field lengths"
    bad("admit-member-short-membership", "canonical", layout, owner, join(membership=filled(0xB4, 15)))
    bad("admit-member-short-user", "canonical", layout, owner, join(user=filled(0xA4, 31)))
    bad("admit-member-short-request", "canonical", layout, owner, join(request=filled(0xC4, 15)))
    bad("admit-member-short-possession", "canonical", layout, owner, join(possession=filled(0x90, 31)))
    bad("admit-member-expiry-type", "canonical", "§4.4 expiresAt is uint or null", owner, join(expires=True))

    # --- Tag 3 setRole -------------------------------------------------------------------------
    role_rule = "§4.4 tag 3 needs the owner's personal device"
    ok("set-role", owner, [3, MEM_CAROL, 2])
    bad("set-role-by-admin", "unauthorized", role_rule, bob, [3, MEM_CAROL, 2])
    bad("set-role-by-owner-recovery", "unauthorized", role_rule, owner_r, [3, MEM_CAROL, 2])
    bad("set-role-by-owner-machine", "unauthorized", role_rule, machine3, [3, MEM_CAROL, 2])
    bad("set-role-of-owner", "unauthorized", "§4.4 the owner's role changes only by tag 6", owner,
        [3, MEM_OWNER, 1])
    bad("set-role-unknown-member", "unauthorized", "§4.4 target is a current member", owner,
        [3, filled(0xB9, 16), 2])
    bad("set-role-unchanged", "invalid-operation", "§4.4 the role changes", owner, [3, MEM_CAROL, 3])
    for value in (0, 4):
        bad(f"set-role-value-{value}", "invalid-operation", "§4.4 role is 1..3", owner, [3, MEM_CAROL, value])

    # --- Tag 4 admitDevice -----------------------------------------------------------------------
    ok("admit-personal", owner, [4, 0, new.key_bundle, digest])
    ok("admit-personal-by-recovery", owner_r, [4, 0, new.key_bundle, digest])
    ok("admit-machine", owner, machine())
    ok("replace-machine", owner, machine(machine_id=MACHINE_ID, replaces=machine3.device_id))
    kinds = "§4.4 a machine admits nothing; a recovery device admits only personal devices"
    bad("admit-personal-by-machine", "unauthorized", kinds, machine3, [4, 0, new.key_bundle, digest])
    bad("admit-recovery-by-recovery", "unauthorized", kinds, owner_r, [4, 2, new.key_bundle, digest])
    bad("admit-machine-by-recovery", "unauthorized", kinds, owner_r, machine())
    bad("admit-kind-3", "invalid-operation", "§4.5 unknown kind fails closed", owner,
        [4, 3, new.key_bundle, digest], rust="upgrade-required")
    bad("admit-personal-with-machine-fields", "canonical", "§4.4 kind 0 has 4 elements", owner,
        [4, 0, new.key_bundle, digest, b"machine/new", None])
    bad("admit-machine-without-machine-fields", "canonical", "§4.4 kind 1 has 6 elements", owner,
        [4, 1, new.key_bundle, digest])
    bad("admit-machine-active-id", "invalid-operation", "§4.4 active machineId is unique", owner,
        machine(machine_id=MACHINE_ID))
    ok("admit-machine-256-byte-id", owner, machine(machine_id=b"m" * 256))
    bad("admit-machine-empty-id", "canonical", "§1.2 machineId is 1..256 bytes", owner,
        machine(machine_id=b""))
    bad("admit-machine-257-byte-id", "canonical", "§1.2 machineId is 1..256 bytes", owner,
        machine(machine_id=b"m" * 257))
    bad("admit-machine-id-not-utf8", "canonical", "§1.2 machineId is strict UTF-8", owner,
        machine(machine_id=b"m\xed\xa0\x80"))
    replaces = "§4.4 replaces names this member's active machine with the same machineId"
    bad("replace-machine-retired", "unauthorized", replaces, owner,
        machine(machine_id=MACHINE_ID, replaces=machine2.device_id))
    bad("replace-machine-unknown", "unauthorized", replaces, owner,
        machine(machine_id=MACHINE_ID, replaces=third.device_id))
    bad("replace-machine-other-id", "unauthorized", replaces, owner,
        machine(replaces=machine3.device_id))
    bad("replace-machine-personal-target", "unauthorized", replaces, owner,
        machine(machine_id=MACHINE_ID, replaces=owner_r.device_id))
    bad("replace-machine-other-member", "unauthorized", replaces, owner,
        machine(machine_id=b"machine/bob", replaces=spare.device_id),
        base().add(bob, machine(spare.key_bundle, b"machine/bob")))

    # --- Tag 5 revokeDevice ---------------------------------------------------------------------
    revoke = "§4.4 tag 5 needs a personal device revoking an active device of its own member"
    ok("revoke-device", owner, [5, machine3.device_id])
    ok("revoke-self-with-recovery-left", owner, [5, owner.device_id])
    bad("revoke-by-machine", "unauthorized", revoke, machine3, [5, owner_r.device_id])
    bad("revoke-by-recovery", "unauthorized", revoke, owner_r, [5, machine3.device_id])
    bad("revoke-other-member", "unauthorized", revoke, owner, [5, bob.device_id])
    bad("revoke-retired", "unauthorized", revoke, owner, [5, machine2.device_id])
    bad("revoke-owner-last-governing-device", "unauthorized",
        "§4.4 the owner keeps a non-machine device", owner, [5, owner.device_id],
        base().add(owner, [5, owner_r.device_id]))
    bad("revoke-short-target", "canonical", layout, owner, [5, machine3.device_id[:31]])

    # --- Tag 6 transferOwner ----------------------------------------------------------------------
    transfer = "§4.4 tag 6 needs the owner's personal device"
    ok("transfer-owner", owner, [6, MEM_BOB])
    bad("transfer-by-admin", "unauthorized", transfer, bob, [6, MEM_BOB])
    bad("transfer-by-owner-recovery", "unauthorized", transfer, owner_r, [6, MEM_BOB])
    bad("transfer-to-self", "unauthorized", "§4.4 successor is another member", owner, [6, MEM_OWNER])
    bad("transfer-to-unknown", "unauthorized", "§4.4 successor is a current member", owner,
        [6, filled(0xB9, 16)])
    bad("transfer-to-machine-only-member", "unauthorized", "§4.4 successor has a non-machine device",
        owner, [6, MEM_BOB],
        base().add(bob, machine(spare.key_bundle, b"machine/bob")).add(bob, [5, bob.device_id]))

    # --- Epoch publication, shared by tags 7, 8, 11, 12 and 16 ------------------------------------
    k1 = v2.epoch_commitment(filled(0xE1))
    publications = {
        "publish": (lambda e, c, p: [7, e, c, p], base),
        "remove-publish": (lambda e, c, p: [8, MEM_CAROL, e, c, p], base),
        "abandon": (lambda e, c, p: [11, e, c, 0, p], base),
        "revoke-publish": (lambda e, c, p: [12, machine3.device_id, e, c, p], base),
        "cloud-revoke-publish": (lambda e, c, p: [16, spare.device_id, e, c, p], cloud),
    }
    for name, (operation, chain_of) in publications.items():
        if name != "publish":
            ok(name, owner, operation(3, commit("next"), PACKET), chain_of())
        bad(f"{name}-skips-epoch", "invalid-operation", "§4.4 epoch = current + 1", owner,
            operation(4, commit("next"), PACKET), chain_of())
        bad(f"{name}-repeats-epoch", "invalid-operation", "§4.4 epoch = current + 1", owner,
            operation(2, commit("next"), PACKET), chain_of())
        bad(f"{name}-reuses-commitment", "replay", "§4.4 commitment is never reused", owner,
            operation(3, k1, PACKET), chain_of())
        bad(f"{name}-short-packet", "invalid-operation", "§4.4 history packet is 72 bytes", owner,
            operation(3, commit("next"), PACKET[:71]), chain_of())
    bad("publish-epoch-0", "invalid-operation", "§4.4 epoch >= 1", owner, [7, 0, commit("next"), PACKET])
    bad("publish-reuses-genesis-commitment", "replay", "§4.4 commitment is never reused", owner,
        [7, 3, k0, PACKET])
    governed("publish", "§4.4 tag 7 needs an owner or admin personal device", pub)

    # --- Tags 8 and 10 member removal -----------------------------------------------------------------
    ok("remove-member", owner, [10, MEM_CAROL])
    ok("remove-member-by-admin", bob, [10, MEM_CAROL])
    ok("remove-admin", owner, [10, MEM_BOB])
    bad("remove-admin-by-admin", "unauthorized", "§4.4 an admin removes only members and guests", bob,
        [10, MEM_CAROL], carol_admin())
    bad("remove-owner", "unauthorized", "§4.4 the owner is never removed", owner, [10, MEM_OWNER])
    bad("remove-unknown", "unauthorized", "§4.4 target is a current member", owner, [10, filled(0xB9, 16)])
    # Carol's own signature with Bob demoted: only the signer's role or device kind is wrong.
    bob_member = lambda chain: chain.add(owner, [3, MEM_BOB, 2])
    governed("remove", "§4.4 tag 10 needs an owner or admin personal device", [10, MEM_BOB], bob_member)
    remove_publish = lambda member: [8, member, 3, commit("next"), PACKET]
    owner_only = "§4.4 tag 8 needs the owner's personal device"
    bad("remove-publish-by-admin", "unauthorized", owner_only, bob, remove_publish(MEM_CAROL))
    bad("remove-publish-by-owner-recovery", "unauthorized", owner_only, owner_r, remove_publish(MEM_CAROL))
    bad("remove-publish-owner", "unauthorized", "§4.4 the owner is never removed", owner,
        remove_publish(MEM_OWNER))
    bad("remove-publish-unknown", "unauthorized", "§4.4 target is a current member", owner,
        remove_publish(filled(0xB9, 16)))

    # --- Tag 11 abandonEpoch -----------------------------------------------------------------------------
    abandon = lambda base_epoch: [11, 3, commit("next"), base_epoch, PACKET]
    bad("abandon-by-admin", "unauthorized", "§4.4 tag 11 needs the owner's personal device", bob, abandon(0))
    bad("abandon-by-owner-recovery", "unauthorized", "§4.4 tag 11 needs the owner's personal device",
        owner_r, abandon(0))
    bad("abandon-base-is-current", "invalid-operation", "§4.4 baseEpoch < current", owner, abandon(2))
    bad("abandon-base-was-abandoned", "invalid-operation", "§4.4 baseEpoch was not abandoned", owner,
        abandon(1))

    # --- Tag 12 revokeDeviceAndPublishEpoch ----------------------------------------------------------------
    revoke_publish = lambda target: [12, target, 3, commit("next"), PACKET]
    both = "§4.6 signer is an owner or admin personal device revoking another own active device"
    bad("revoke-publish-self", "unauthorized", both, owner, revoke_publish(owner.device_id))
    bad("revoke-publish-other-member", "unauthorized", both, owner, revoke_publish(bob.device_id))
    bad("revoke-publish-retired", "unauthorized", both, owner, revoke_publish(machine2.device_id))
    bad("revoke-publish-by-owner-recovery", "unauthorized", both, owner_r, revoke_publish(machine3.device_id))
    bad("revoke-publish-by-guest", "unauthorized", both, carol, revoke_publish(carol_r.device_id))
    bad("revoke-publish-by-member", "unauthorized", both, carol, revoke_publish(carol_r.device_id),
        carol_member())

    # --- Tags 14-16 cloud machines (§4.8); cloud-machines-v1-vector.json holds the other cases ----------------
    admit_cloud = lambda machine_id=b"cloud/b", replaces=None: [14, new.key_bundle, digest, machine_id, replaces]
    ok("admit-cloud-machine", bob, admit_cloud(), cloud())
    ok("rekey-cloud-machine", owner, admit_cloud(b"cloud/a", spare.device_id), cloud())
    ok("revoke-cloud-machine", bob, [15, spare.device_id], cloud())
    govern = "§4.8 tags 14-16 need an owner or admin personal device"
    add_cloud = lambda chain: chain.add(bob, [14, spare.key_bundle, digest, b"cloud/a", None])
    governed("admit-cloud", govern, admit_cloud())
    governed("revoke-cloud", govern, [15, spare.device_id], add_cloud)
    governed("cloud-revoke-publish", govern, [16, spare.device_id, 3, commit("next"), PACKET], add_cloud)
    bad("admit-cloud-active-cloud-id", "invalid-operation", "§4.8 active machineId is unique", owner,
        admit_cloud(b"cloud/a"), cloud())
    bad("rekey-cloud-retired", "invalid-operation", "§4.8 replaces names an active cloud machine", owner,
        admit_cloud(b"cloud/a", spare.device_id), cloud().add(owner, [15, spare.device_id]))
    bad("rekey-cloud-targets-device", "invalid-operation", "§4.8 replaces names a cloud machine", owner,
        admit_cloud(MACHINE_ID, machine3.device_id))

    json.dump(
        {
            "source": (
                "Independent Python reference for specs/e2ee/formats-v1.md §2-§4 "
                "(test/generate-ledger-rejections-v1-vector.py), extending ledger-v2-vector.json."
            ),
            "ledgerVectorSha256": hashlib.sha256((HERE / "ledger-v2-vector.json").read_bytes()).hexdigest(),
            "setupRecords": setup_records,
            "controls": controls,
            "cases": cases,
        },
        sys.stdout,
        indent=1,
        ensure_ascii=False,
    )
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
