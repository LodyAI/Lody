"""Independent Python reference for Lody E2EE Execution Intent v2 and Schedule Declaration vectors (§14).

Implements specs/e2ee/formats-v1.md §14:
  - Canonical JSON contentDigest (ECMAScript OrdinaryOwnPropertyKeys order:
    array indices 0..2^32-2 numeric ascending, then UTF-16 code-unit ascending)
  - kind = 1 (memberInput), kind = 2 (machineInput), kind = 3 (scheduleDeclaration
    stripping title/createdAt/updatedAt/createdBy)
  - ExecutionIntentV2SigningBytes with 40 B ledger claim (ledgerPosition || ledgerHead)
  - Stored ExecutionIntentRecordV2 (170 B / exact 227 unpadded base64url chars)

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
SCHEDULE_COSMETIC_KEYS = {"title", "createdAt", "updatedAt", "createdBy"}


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


def b64url_unpadded(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _array_index_value(key: str) -> int | None:
    """Return int 0..2^32-2 iff key is a canonical ECMAScript array index."""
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
    """Format a finite JSON number identically to ECMAScript JSON.stringify / Number::toString."""
    if isinstance(val, int) and not isinstance(val, bool):
        return str(val)
    x = float(val)
    if x == 0.0:
        return "0"
    sign = "-" if x < 0 else ""
    ax = abs(x)
    if ax.is_integer() and ax < 1e21:
        return sign + str(int(ax))
    s = repr(ax)
    if "e" in s:
        mant, exp_str = s.split("e")
        exp = int(exp_str)
    else:
        if "." in s:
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
        else:
            exp = len(s) - 1
            digits = s.rstrip("0")
            mant = digits[0] + ("." + digits[1:] if len(digits) > 1 else "")
    if exp < -6 or exp >= 21:
        exp_sign = "+" if exp >= 0 else "-"
        return f"{sign}{mant}e{exp_sign}{abs(exp)}"
    # Fixed decimal representation for -6 <= exp < 21
    digits = mant.replace(".", "")
    if exp < 0:
        return f"{sign}0.{'0' * (-exp - 1)}{digits}"
    dot_pos = exp + 1
    if dot_pos >= len(digits):
        return f"{sign}{digits}{'0' * (dot_pos - len(digits))}"
    return f"{sign}{digits[:dot_pos]}.{digits[dot_pos:]}"


def canonical_json_str(value) -> str:
    """Serialize value as compact canonical JSON matching ECMAScript Object.fromEntries + JSON.stringify."""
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
    raw_content: dict,
    canonical_payload: dict,
    ledger_position: int,
    ledger_head: bytes,
    domain: bytes = DOMAIN_EXECUTION_INTENT_V2,
    record_version: int = 2,
) -> dict:
    canon_str = canonical_json_str(canonical_payload)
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
        "rawContent": raw_content,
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

    # 0. Dedicated canonicalIntentJson boundary cases (§14.1: key-order & ECMA-262 number formatting)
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
        "intFloat": 1.0,
        "negZero": -0.0,
        "smallFixed": 1e-6,
        "smallSci": 1e-7,
        "largeFixed": 1e20,
        "largeSci": 1e21,
    }
    canon_numbers_str = canonical_json_str(canon_numbers_obj)
    assert canon_numbers_str == (
        '{"intFloat":1,"largeFixed":100000000000000000000,"largeSci":1e+21,'
        '"negZero":0,"smallFixed":0.000001,"smallSci":1e-7}'
    )
    canonical_json_cases = [
        {
            "name": "ecma-key-order-boundaries",
            "input": canon_key_order_obj,
            "canonicalJson": canon_key_order_str,
            "sha256": sha256(canon_key_order_str.encode("utf-8")).hex(),
        },
        {
            "name": "ecma-number-formatting",
            "input": canon_numbers_obj,
            "canonicalJson": canon_numbers_str,
            "sha256": sha256(canon_numbers_str.encode("utf-8")).hex(),
        },
    ]

    # 1. kind = 1 (memberInput): raw input carries `resume` and unknown `meta` which are stripped
    #    during SessionHistoryInputConfigSchema normalization, while valid `configOptionValues`
    #    retains the ECMAScript OrdinaryOwnPropertyKeys boundary keys.
    raw_member_input = {
        "v": 1,
        "input": {
            "prompt": "run tests",
            "agentType": "claude",
            "modelId": "default",
            "configOptionValues": {
                "4294967295": "not-array-index",
                "a": "alpha",
                "10": "ten",
                "01": "leading-zero-string",
                "4294967294": "max-array-index",
                "2": "two",
            },
            "resume": "sess-resume-stripped",
            "meta": {"strippedBySchema": True},
        },
    }
    norm_member_input = {
        "v": 1,
        "input": {
            "prompt": "run tests",
            "agentType": "claude",
            "modelId": "default",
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
        name="member-input-kind-1-normalized",
        signer=owner,
        kind=1,
        genesis=genesis,
        workspace_id=workspace_id,
        target_machine_id=target_machine_id,
        scope="session:sess-01",
        message_id="msg-001",
        raw_content=raw_member_input,
        canonical_payload=norm_member_input,
        ledger_position=129,
        ledger_head=head_129,
    )
    assert (
        '{"2":"two","10":"ten","4294967294":"max-array-index","01":"leading-zero-string","4294967295":"not-array-index","a":"alpha"}'
        in member_vec["canonicalJson"]
    )
    assert '"meta"' not in member_vec["canonicalJson"]
    assert '"resume"' not in member_vec["canonicalJson"]

    # 2. kind = 2 (machineInput)
    raw_machine_input = {
        "v": 1,
        "input": {"prompt": "automated follow-up", "agentType": "claude"},
        "derivedFrom": {"sessionId": "sess-01", "messageId": "msg-001"},
    }
    machine_vec = build_intent_vector(
        name="machine-input-kind-2",
        signer=machine,
        kind=2,
        genesis=genesis,
        workspace_id=workspace_id,
        target_machine_id=target_machine_id,
        scope="session:sess-01",
        message_id="msg-002",
        raw_content=raw_machine_input,
        canonical_payload=raw_machine_input,
        ledger_position=129,
        ledger_head=head_129,
    )

    # 3. kind = 3 (scheduleDeclaration): full ScheduleDefinitionSchema + ScheduledMessageSchema,
    #    stripping cosmetic fields title/createdAt/updatedAt/createdBy for fingerprint.
    raw_schedule = {
        "definition": {
            "scheduleId": "sched_01",
            "title": "Nightly check (cosmetic, stripped)",
            "ownerId": "user_owner",
            "machineId": target_machine_id,
            "enabled": True,
            "activationId": "act_01",
            "activeFrom": 1700000000000,
            "trigger": {
                "kind": "cron",
                "expression": "0 3 * * *",
                "timeZone": "UTC",
            },
            "misfirePolicy": {"kind": "skip"},
            "overlapPolicy": "skip",
            "agent": {
                "agentConfigId": "agent_01",
                "modelId": "default",
            },
            "destination": {"kind": "new_session"},
            "retryPolicy": {
                "dispatchMaxAttempts": 3,
                "dispatchMaxAgeMs": 3600000,
            },
            "createdAt": 1700000000000,
            "updatedAt": 1700000001000,
            "createdBy": "user_owner",
        },
        "prompt": "Run nightly health check",
        "message": {
            "inputBlocks": [
                {"type": "text", "text": "Run nightly health check"},
            ],
        },
    }
    stripped_schedule = {
        "definition": {
            k: v for k, v in raw_schedule["definition"].items() if k not in SCHEDULE_COSMETIC_KEYS
        },
        "prompt": raw_schedule["prompt"],
        "message": raw_schedule["message"],
    }
    schedule_vec = build_intent_vector(
        name="schedule-declaration-kind-3",
        signer=owner,
        kind=3,
        genesis=genesis,
        workspace_id=workspace_id,
        target_machine_id=target_machine_id,
        scope="schedule:sched_01",
        message_id="decl-001",
        raw_content=raw_schedule,
        canonical_payload=stripped_schedule,
        ledger_position=0,
        ledger_head=genesis,
    )

    # 4. Negative cases
    base_rec = bytes.fromhex(member_vec["recordHex"])
    base_sig = bytes.fromhex(member_vec["signature"])
    base_r = int.from_bytes(base_sig[:48], "big")
    base_s = int.from_bytes(base_sig[48:], "big")

    # Non-canonical base64url: flip unused trailing padding bits in last char (170*8 = 1360 bits; 227*6 = 1362 -> 2 spare bits)
    non_canon_b64 = member_vec["recordBase64url"][:-1] + (
        "B" if member_vec["recordBase64url"][-1] == "A" else "A"
    )
    if base64.urlsafe_b64decode(non_canon_b64 + "=") != base_rec:
        # Pick the exact char that decodes to the same 170 bytes but has non-zero spare bits
        alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
        last_idx = alphabet.index(member_vec["recordBase64url"][-1])
        non_canon_b64 = member_vec["recordBase64url"][:-1] + alphabet[last_idx ^ 0x01]
        assert base64.urlsafe_b64decode(non_canon_b64 + "=") == base_rec
        assert b64url_unpadded(base64.urlsafe_b64decode(non_canon_b64 + "=")) != non_canon_b64

    invalid_cases = [
        {
            "name": "tampered-ledger-position",
            "reason": "Modifying ledgerPosition from 129 to 130 invalidates signature",
            "recordHex": (
                base_rec[:34] + struct.pack(">Q", 130) + base_rec[42:]
            ).hex(),
        },
        {
            "name": "wrong-domain-v1",
            "reason": "Signed under retired lody-e2ee/execution-intent/v1\\0 instead of /v2\\0",
            "recordHex": build_intent_vector(
                name="wrong-domain",
                signer=owner,
                kind=1,
                genesis=genesis,
                workspace_id=workspace_id,
                target_machine_id=target_machine_id,
                scope="session:sess-01",
                message_id="msg-001",
                raw_content=raw_member_input,
                canonical_payload=norm_member_input,
                ledger_position=129,
                ledger_head=head_129,
                domain=b"lody-e2ee/execution-intent/v1\0",
            )["recordHex"],
        },
        {
            "name": "wrong-record-version-1",
            "reason": "Stored record version must be 2, not retired 1 (§14.2)",
            "recordHex": (bytes([1]) + base_rec[1:]).hex(),
        },
        {
            "name": "out-of-bounds-kind-4",
            "reason": "Intent kind must be 1, 2, or 3; kind 4 is invalid (§14.2)",
            "recordHex": (bytes([2, 4]) + base_rec[2:]).hex(),
        },
        {
            "name": "out-of-bounds-ledger-position-2-pow-53",
            "reason": "ledgerPosition 2^53 exceeds JS safe-integer limit 2^53 - 1 (§14.1)",
            "recordHex": (
                base_rec[:34] + struct.pack(">Q", MAX_SAFE_INT + 1) + base_rec[42:]
            ).hex(),
        },
        {
            "name": "high-s-signature",
            "reason": "Mathematically valid ECDSA (r, n - s) must be rejected by low-S rule",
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
        {
            "name": "invalid-member-input-schema",
            "reason": "input.chainDepth = -1 violates SessionHistoryInputConfigSchema (nonnegative int required)",
            "kind": 1,
            "rawContent": {
                "v": 1,
                "input": {"prompt": "run tests", "chainDepth": -1},
            },
        },
        {
            "name": "invalid-schedule-definition-schema",
            "reason": "definition omits required scheduleId/machineId/trigger and message is a plain string instead of ScheduledMessageSchema",
            "kind": 3,
            "rawContent": {
                "definition": {
                    "title": "Incomplete schedule",
                    "cron": "0 3 * * *",
                    "enabled": True,
                },
                "prompt": "Run nightly health check",
                "message": "scheduled run",
            },
        },
    ]

    output = {
        "source": (
            "Independent Python reference for specs/e2ee/formats-v1.md §14 "
            "(execution intents v2 & schedule declarations) using "
            "cryptography==51.0.1, dilithium-py==1.5.1, and kyber-py==1.2.0."
        ),
        "domain": DOMAIN_EXECUTION_INTENT_V2.decode("ascii"),
        "genesis": genesis.hex(),
        "canonicalJsonCases": canonical_json_cases,
        "validCases": [member_vec, machine_vec, schedule_vec],
        "invalidCases": invalid_cases,
    }
    print(json.dumps(output, indent=2))


if __name__ == "__main__":
    main()
