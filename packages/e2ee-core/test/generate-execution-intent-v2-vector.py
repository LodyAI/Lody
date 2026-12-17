"""Independent Python reference for Lody E2EE Execution Intent v2 and Schedule Declaration vectors (§14).

Implements the narrowed cryptographic layer of specs/e2ee/formats-v1.md §14:
  - Starts from pre-normalized intent objects
  - Canonical JSON (ECMAScript OrdinaryOwnPropertyKeys + Number::toString / IEEE-754 binary64,
    including 1000000000000000128 -> 1000000000000000100 and -0 -> 0)
  - contentDigest = SHA-256(utf8(canonicalJson(obj)))
  - ExecutionIntentV2SigningBytes with 40 B ledger claim (ledgerPosition || ledgerHead)
  - Stored ExecutionIntentRecordV2 (170 B / exact 227 unpadded base64url chars)
  - Positive and negative cases for kind = 1 (memberInput), kind = 2 (machineInput),
    kind = 3 (scheduleDeclaration: "definition" and "manual:<key>"), and kind = 4 (permissionResponse)

No TypeScript or Rust production code from this repository is used here.

Pinned dependencies:
  - cryptography==51.0.1
  - dilithium-py==1.5.1
  - kyber-py==1.2.0

Run (from packages/e2ee-core/):
  uv run --with cryptography==51.0.1 --with dilithium-py==1.5.1 --with kyber-py==1.2.0 \\
    python test/generate-execution-intent-v2-vector.py > test/execution-intent-v2-vector.json
"""

from __future__ import annotations

import base64
import hashlib
import importlib.metadata
import json
import math
import struct

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, ed25519, utils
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

INFO_CONTROL_ML_DSA_65 = b"lody-e2ee/key/control-ml-dsa-65/v1\0"
INFO_CONTROL_P384 = b"lody-e2ee/key/control-p384/v1\0"
INFO_DEVICE_P384 = b"lody-e2ee/key/device-p384/v1\0"
DOMAIN_DEVICE_ID = b"lody-e2ee/device-id/v1\0"
DOMAIN_EXECUTION_INTENT_V2 = b"lody-e2ee/execution-intent/v2\0"

MAX_ARRAY_INDEX = (1 << 32) - 2  # 4294967294
MAX_SAFE_INT = (1 << 53) - 1


def assert_pinned_versions() -> None:
    for pkg, expected in EXPECTED_VERSIONS.items():
        actual = importlib.metadata.version(pkg)
        assert actual == expected, f"Expected {pkg}=={expected}, got {actual}"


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


def sha256(data: bytes) -> bytes:
    return hashlib.sha256(data).digest()


def flip_bit(data: bytes, idx: int) -> bytes:
    b = bytearray(data)
    b[idx] ^= 0x01
    return bytes(b)


def b64url_unpadded(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _array_index_value(key: str) -> int | None:
    if not key or not key.isascii() or not key.isdigit():
        return None
    if len(key) > 1 and key[0] == "0":
        return None
    val = int(key)
    return val if val <= MAX_ARRAY_INDEX else None


def _utf16_units(s: str) -> tuple[int, ...]:
    b = s.encode("utf-16-be")
    return struct.unpack(f">{len(b) // 2}H", b)


def _ecma_key_sort_key(key: str) -> tuple[int, int | tuple[int, ...]]:
    idx = _array_index_value(key)
    if idx is not None:
        return (0, idx)
    return (1, _utf16_units(key))


def format_ecma_number(val: int | float) -> str:
    """Format any JSON number as IEEE-754 binary64 per ECMAScript Number::toString / RFC 8785.

    Always converts through Python float (IEEE-754 binary64) and repr() (shortest round-trip
    decimal), so e.g. 1000000000000000128 -> '1000000000000000100' and -0.0 -> '0'.
    """
    x = float(val)
    if not math.isfinite(x):
        return "null"
    if x == 0.0:
        return "0"
    sign = "-" if x < 0 else ""
    s = repr(abs(x))
    if "e" in s:
        mant, exp_str = s.split("e")
        exp = int(exp_str)
    else:
        int_part, frac_part = s.split(".")
        if int_part == "0":
            nz = len(frac_part) - len(frac_part.lstrip("0"))
            digits = frac_part[nz:]
            exp = -(nz + 1)
            mant = digits[0] + ("." + digits[1:] if len(digits) > 1 else "")
        else:
            exp = len(int_part) - 1
            digits = (int_part + frac_part).rstrip("0")
            mant = digits[0] + ("." + digits[1:] if len(digits) > 1 else "")
    if exp < -6 or exp >= 21:
        exp_sign = "+" if exp >= 0 else "-"
        return f"{sign}{mant}e{exp_sign}{abs(exp)}"
    digits = mant.replace(".", "")
    if exp < 0:
        return f"{sign}0.{'0' * (-exp - 1)}{digits}"
    dot_pos = exp + 1
    if dot_pos >= len(digits):
        return f"{sign}{digits}{'0' * (dot_pos - len(digits))}"
    return f"{sign}{digits[:dot_pos]}.{digits[dot_pos:]}"


def canonical_json_str(value) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return format_ecma_number(value)
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, list):
        return "[" + ",".join(canonical_json_str(v) for v in value) + "]"
    if isinstance(value, dict):
        sorted_keys = sorted(value.keys(), key=_ecma_key_sort_key)
        return (
            "{"
            + ",".join(
                json.dumps(k, ensure_ascii=False) + ":" + canonical_json_str(value[k])
                for k in sorted_keys
            )
            + "}"
        )
    raise TypeError(f"Unsupported JSON value type: {type(value)}")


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


def encode_u16_utf8(s: str) -> bytes:
    raw = s.encode("utf-8")
    assert len(raw) <= 1024
    return struct.pack(">H", len(raw)) + raw


def build_intent_vector(
    *,
    name: str,
    signer: Device,
    kind: int,
    genesis: bytes,
    workspace_id: str,
    target_machine_id: str,
    scope: str,
    message_id: str,
    normalized_content: dict,
    ledger_position: int,
    ledger_head: bytes,
    domain: bytes = DOMAIN_EXECUTION_INTENT_V2,
    record_version: int = 2,
) -> dict:
    canon_str = canonical_json_str(normalized_content)
    content_digest = sha256(canon_str.encode("utf-8"))
    signing_bytes = (
        domain
        + bytes([kind])
        + genesis
        + encode_u16_utf8(workspace_id)
        + encode_u16_utf8(target_machine_id)
        + encode_u16_utf8(scope)
        + encode_u16_utf8(message_id)
        + content_digest
        + struct.pack(">Q", ledger_position)
        + ledger_head
    )
    sig = signer.sign(signing_bytes)
    record = (
        bytes([record_version, kind])
        + signer.device_id
        + struct.pack(">Q", ledger_position)
        + ledger_head
        + sig
    )
    assert len(record) == 170
    b64 = b64url_unpadded(record)
    assert len(b64) == 227
    return {
        "name": name,
        "kind": kind,
        "signerDeviceId": signer.device_id.hex(),
        "signerSigningPublicKey": signer.signing_pk.hex(),
        "workspaceId": workspace_id,
        "targetMachineId": target_machine_id,
        "scope": scope,
        "messageId": message_id,
        "normalizedContent": normalized_content,
        "canonicalJson": canon_str,
        "contentDigest": content_digest.hex(),
        "ledgerPosition": ledger_position,
        "ledgerHead": ledger_head.hex(),
        "signingBytesHex": signing_bytes.hex(),
        "signature": sig.hex(),
        "recordHex": record.hex(),
        "recordBase64url": b64,
    }


def main() -> None:
    assert_pinned_versions()

    owner = Device(bytes([0x01]) * 32, bytes([0x42]) * 32, bytes([0x11]) * 32)
    machine = Device(bytes([0x06]) * 32, bytes([0x47]) * 32, bytes([0x16]) * 32)

    genesis = bytes([0x21]) * 32
    head_129 = bytes([0x29]) * 32
    workspace_id = "ws_01JTEST"
    target_machine_id = "machine/é"

    # 0. Dedicated canonicalJsonCases (§14.1: key-order & ECMA-262 IEEE-754 binary64 formatting)
    canon_key_order_obj = {
        "4294967295": "not-array-index",
        "a": "alpha",
        "10": "ten",
        "01": "leading-zero-string",
        "4294967294": "max-array-index",
        "2": "two",
    }
    canon_key_order_str = canonical_json_str(canon_key_order_obj)
    assert canon_key_order_str == (
        '{"2":"two","10":"ten","4294967294":"max-array-index",'
        '"01":"leading-zero-string","4294967295":"not-array-index","a":"alpha"}'
    )

    canon_numbers_obj = {
        "bigBinary64": 1000000000000000128,
        "intFloat": 1.0,
        "negZero": -0.0,
        "smallFixed": 1e-6,
        "smallSci": 1e-7,
        "largeFixed": 1e20,
        "largeSci": 1e21,
    }
    canon_numbers_str = canonical_json_str(canon_numbers_obj)
    assert canon_numbers_str == (
        '{"bigBinary64":1000000000000000100,"intFloat":1,"largeFixed":100000000000000000000,'
        '"largeSci":1e+21,"negZero":0,"smallFixed":0.000001,"smallSci":1e-7}'
    )

    canonical_json_cases = [
        {
            "name": "ecma-key-order-boundaries",
            "input": canon_key_order_obj,
            "canonicalJson": canon_key_order_str,
            "sha256": sha256(canon_key_order_str.encode("utf-8")).hex(),
        },
        {
            "name": "ecma-number-serialization",
            "input": canon_numbers_obj,
            "canonicalJson": canon_numbers_str,
            "sha256": sha256(canon_numbers_str.encode("utf-8")).hex(),
        },
    ]

    # 1. kind = 1 (memberInput) — pre-normalized object with key-order boundary keys
    member_content = {
        "v": 1,
        "input": {
            "prompt": "run tests",
            "cliType": "builtin",
            "agentType": "claude",
            "inputBlocks": [{"type": "text", "text": "run tests"}],
            "configOptionValues": {
                "4294967295": "not-array-index",
                "a": "alpha",
                "10": "ten",
                "01": "leading-zero-string",
                "4294967294": "max-array-index",
                "2": "two",
            },
        },
    }
    member_vec = build_intent_vector(
        name="member-input-kind-1",
        signer=owner,
        kind=1,
        genesis=genesis,
        workspace_id=workspace_id,
        target_machine_id=target_machine_id,
        scope="sess-01",
        message_id="turn-001",
        normalized_content=member_content,
        ledger_position=129,
        ledger_head=head_129,
    )

    # 2. kind = 2 (machineInput) — pre-normalized object with derivedFrom
    machine_content = {
        "v": 1,
        "input": {
            "prompt": "automated follow-up",
            "cliType": "builtin",
            "agentType": "claude",
            "inputBlocks": [{"type": "text", "text": "automated follow-up"}],
        },
        "derivedFrom": {"sessionId": "sess-01", "messageId": "turn-001"},
    }
    machine_vec = build_intent_vector(
        name="machine-input-kind-2",
        signer=machine,
        kind=2,
        genesis=genesis,
        workspace_id=workspace_id,
        target_machine_id=target_machine_id,
        scope="sess-01",
        message_id="turn-002",
        normalized_content=machine_content,
        ledger_position=129,
        ledger_head=head_129,
    )

    # 3. kind = 3 (scheduleDeclaration) — pre-normalized definition + prompt (messageId = "definition")
    schedule_def_content = {
        "definition": {
            "scheduleId": "sched_01",
            "ownerId": "user_owner",
            "machineId": target_machine_id,
            "enabled": True,
            "activationId": "act_01",
            "activeFrom": 1700000000000,
            "trigger": {"kind": "cron", "expression": "0 3 * * *", "timeZone": "UTC"},
            "misfirePolicy": {"kind": "skip"},
            "overlapPolicy": "skip",
            "agent": {"agentConfigId": "agent_01", "modelId": "default"},
            "destination": {"kind": "new_session"},
            "retryPolicy": {"dispatchMaxAttempts": 3, "dispatchMaxAgeMs": 3600000},
        },
        "prompt": "Run nightly health check",
    }
    schedule_def_vec = build_intent_vector(
        name="schedule-declaration-kind-3-definition",
        signer=owner,
        kind=3,
        genesis=genesis,
        workspace_id=workspace_id,
        target_machine_id=target_machine_id,
        scope="sched_01",
        message_id="definition",
        normalized_content=schedule_def_content,
        ledger_position=0,
        ledger_head=genesis,
    )

    # 4. kind = 3 (scheduleDeclaration manual run) — messageId = "manual:run_01"
    schedule_manual_vec = build_intent_vector(
        name="schedule-declaration-kind-3-manual",
        signer=owner,
        kind=3,
        genesis=genesis,
        workspace_id=workspace_id,
        target_machine_id=target_machine_id,
        scope="sched_01",
        message_id="manual:run_01",
        normalized_content=schedule_def_content,
        ledger_position=129,
        ledger_head=head_129,
    )

    permission_vec = build_intent_vector(
        name="permission-response-kind-4",
        signer=owner,
        kind=4,
        genesis=genesis,
        workspace_id=workspace_id,
        target_machine_id=target_machine_id,
        scope="sess-01",
        message_id="request-01",
        normalized_content={
            "v": 1,
            "outcome": {"outcome": "selected", "optionId": "allow"},
            "prompt": {
                "toolCallId": "tool-01",
                "title": "Read fixture",
                "kind": "read",
                "options": [{"optionId": "allow", "name": "Allow once", "kind": "allow_once"}],
            },
        },
        ledger_position=129,
        ledger_head=head_129,
    )

    # 5. Negative cases covering domain, bounds, high-S, base64url
    base_rec = bytes.fromhex(member_vec["recordHex"])
    base_sig = bytes.fromhex(member_vec["signature"])
    base_r = int.from_bytes(base_sig[:48], "big")
    base_s = int.from_bytes(base_sig[48:], "big")

    alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    last_idx = alphabet.index(member_vec["recordBase64url"][-1])
    non_canon_b64 = member_vec["recordBase64url"][:-1] + alphabet[last_idx ^ 0x01]
    assert base64.urlsafe_b64decode(non_canon_b64 + "=") == base_rec
    assert b64url_unpadded(base64.urlsafe_b64decode(non_canon_b64 + "=")) != non_canon_b64

    invalid_cases = [
        {
            "name": "kind-1-tampered-ledger-position",
            "reason": "Modifying ledgerPosition from 129 to 130 invalidates kind 1 signature",
            "kind": 1,
            "recordHex": (base_rec[:34] + struct.pack(">Q", 130) + base_rec[42:]).hex(),
        },
        {
            "name": "kind-2-tampered-ledger-head",
            "reason": "1-bit flip in ledgerHead invalidates kind 2 signature",
            "kind": 2,
            "recordHex": flip_bit(bytes.fromhex(machine_vec["recordHex"]), 42).hex(),
        },
        {
            "name": "kind-3-mismatched-message-id",
            "reason": "Kind 3 record signed for messageId='definition' fails verification under messageId='manual:run_01'",
            "kind": 3,
            "scope": "sched_01",
            "expectedMessageId": "manual:run_01",
            "recordHex": schedule_def_vec["recordHex"],
        },
        {
            "name": "wrong-domain-v1",
            "reason": "Signed under retired lody-e2ee/execution-intent/v1\\0 instead of /v2\\0",
            "kind": 1,
            "recordHex": build_intent_vector(
                name="wrong-domain",
                signer=owner,
                kind=1,
                genesis=genesis,
                workspace_id=workspace_id,
                target_machine_id=target_machine_id,
                scope="sess-01",
                message_id="turn-001",
                normalized_content=member_content,
                ledger_position=129,
                ledger_head=head_129,
                domain=b"lody-e2ee/execution-intent/v1\0",
            )["recordHex"],
        },
        {
            "name": "wrong-record-version-1",
            "reason": "Stored record version must be 2, not retired 1 (§14.2)",
            "kind": 1,
            "recordHex": (bytes([1]) + base_rec[1:]).hex(),
        },
        {
            "name": "out-of-bounds-kind-0",
            "reason": "Intent kind must be 1, 2, 3, or 4; kind 0 is invalid (§14.2)",
            "recordHex": (bytes([2, 0]) + base_rec[2:]).hex(),
        },
        {
            "name": "out-of-bounds-kind-5",
            "reason": "Intent kind must be 1, 2, 3, or 4; kind 5 is invalid (§14.2)",
            "recordHex": (bytes([2, 5]) + base_rec[2:]).hex(),
        },
        {
            "name": "out-of-bounds-ledger-position-2-pow-53",
            "reason": "ledgerPosition 2^53 exceeds JS safe-integer limit 2^53 - 1 (§14.1)",
            "recordHex": (base_rec[:34] + struct.pack(">Q", MAX_SAFE_INT + 1) + base_rec[42:]).hex(),
        },
        {
            "name": "high-s-signature",
            "reason": "Mathematically valid ECDSA (r, n - s) must be rejected by low-S rule",
            "kind": 1,
            "recordHex": (
                base_rec[:-96]
                + base_r.to_bytes(48, "big")
                + (P384_N - base_s).to_bytes(48, "big")
            ).hex(),
        },
        {
            "name": "non-canonical-base64url-trailing-bits",
            "reason": "227-char base64url with non-zero trailing bits fails decode/re-encode equality (§14.2)",
            "recordBase64url": non_canon_b64,
        },
        {
            "name": "padded-base64url-228-chars",
            "reason": "Padded base64url (228 chars) must be rejected; exact 227 unpadded chars required (§14.2)",
            "recordBase64url": member_vec["recordBase64url"] + "=",
        },
        {
            "name": "truncated-record-169b",
            "reason": "Stored record must be exact 170 bytes",
            "recordHex": base_rec[:-1].hex(),
        },
    ]

    output = {
        "source": (
            "Independent Python reference for specs/e2ee/formats-v1.md §14 "
            "(pre-normalized execution intents v2) "
            "using cryptography==51.0.1, dilithium-py==1.5.1, and kyber-py==1.2.0."
        ),
        "domain": DOMAIN_EXECUTION_INTENT_V2.decode("ascii"),
        "genesis": genesis.hex(),
        "canonicalJsonCases": canonical_json_cases,
        "validCases": [member_vec, machine_vec, schedule_def_vec, schedule_manual_vec, permission_vec],
        "invalidCases": invalid_cases,
    }
    print(json.dumps(output, indent=2))


if __name__ == "__main__":
    main()
