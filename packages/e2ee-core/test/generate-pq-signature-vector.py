"""Independent Python reference for Lody E2EE post-quantum signature primitives.

Implements proposal §2-§5 (2026-12-03-e2ee-pq-signatures-and-checkpoints.md),
FIPS 204 (ML-DSA-65), RFC 10073 (id-MLDSA65-ECDSA-P384-SHA512), RFC 5869
(HKDF-SHA-512), and RFC 6979 (deterministic ECDSA-P384-SHA384 with low-S).

No TypeScript or Rust production code from this repository is used here.

Pinned dependencies:
  - cryptography==51.0.1 (OpenSSL-backed HKDF-SHA-512, P-384, RFC 6979 ECDSA,
    Ed25519, PKCS#8, and independent ML-DSA-65 cross-verification)
  - dilithium-py==1.5.1 (pure-Python final FIPS 204 ML-DSA-65 with seed-based
    key_derive, context strings, and deterministic signing)

Run (from packages/e2ee-core/):
  uv run --with cryptography==51.0.1 --with dilithium-py==1.5.1 \\
    python test/generate-pq-signature-vector.py > test/pq-signature-vector.json
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import importlib.metadata
import json
from pathlib import Path

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, ed25519, mldsa, utils
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from dilithium_py.ml_dsa import ML_DSA_65

EXPECTED_VERSIONS = {
    "cryptography": "51.0.1",
    "dilithium-py": "1.5.1",
}

# NIST P-384 (secp384r1) curve parameters (FIPS 186-5 / SEC 2)
P384_P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFFFF0000000000000000FFFFFFFF
P384_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFC7634D81F4372DDF581A0DB248B0A77AECEC196ACCC52973
P384_HALF_N = (P384_N - 1) // 2

# Proposal §2 HKDF-SHA-512 info labels (no salt -> RFC 5869 64-byte all-zero salt)
INFO_CONTROL_ML_DSA_65 = b"lody-e2ee/key/control-ml-dsa-65/v1\0"
INFO_CONTROL_P384 = b"lody-e2ee/key/control-p384/v1\0"
INFO_DEVICE_P384 = b"lody-e2ee/key/device-p384/v1\0"

# Proposal §3 deviceId domain
DOMAIN_DEVICE_ID = b"lody-e2ee/device-id/v1\0"

# RFC 10073 §2.2 & §6 constants for id-MLDSA65-ECDSA-P384-SHA512 (OID 1.3.6.1.5.5.7.6.46)
COMPOSITE_PREFIX = b"CompositeAlgorithmSignatures2025"
COMPOSITE_LABEL = b"COMPSIG-MLDSA65-ECDSA-P384-SHA512"

MLDSA65_PK_BYTES = 1952
MLDSA65_SIG_BYTES = 3309
P384_PK_BYTES = 97
P384_SIG_BYTES = 96
CONTROL_PK_BYTES = MLDSA65_PK_BYTES + P384_PK_BYTES  # 2049
COMPOSITE_SIG_BYTES = MLDSA65_SIG_BYTES + P384_SIG_BYTES  # 3405

# Official RFC 10073 Appendix E test vector for id-MLDSA65-ECDSA-P384-SHA512
RFC10073_MSG = b"The quick brown fox jumps over the lazy dog."
RFC10073_CTX = b"The lethargic, colorless dog sat beneath the energetic, stationary fox."
RFC10073_PK_B64 = (
    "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"
)
RFC10073_SK_B64 = (
    "GBzZVGrgCtjNd7FtNzoxmzXVEcHki9NScm7fSsJokqAwPgIBAQQwHgigRN8usgijZwZRq9Xo0wu5"
    "aeauYgfkTTKGmPFfoomz4FJBpwmk5oRVHB8eyrtHoAcGBSuBBAAi"
)
RFC10073_S_B64 = (
    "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"
)
RFC10073_S_CTX_B64 = (
    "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"
)


def assert_pinned_versions() -> None:
    for pkg, expected in EXPECTED_VERSIONS.items():
        actual = importlib.metadata.version(pkg)
        assert actual == expected, f"Expected {pkg}=={expected}, got {actual}"


def hkdf_sha512(ikm: bytes, info: bytes, length: int) -> bytes:
    """HKDF-SHA-512 with no salt (RFC 5869 all-zero 64-byte salt)."""
    return HKDF(
        algorithm=hashes.SHA512(),
        length=length,
        salt=None,
        info=info,
    ).derive(ikm)


def hkdf_sha512_stdlib(ikm: bytes, info: bytes, length: int) -> bytes:
    """Independent RFC 5869 HKDF-SHA-512 using Python stdlib hmac for self-check."""
    prk = hmac.new(bytes(64), ikm, hashlib.sha512).digest()
    out, block = b"", b""
    for counter in range(1, (length + 63) // 64 + 1):
        block = hmac.new(prk, block + info + bytes([counter]), hashlib.sha512).digest()
        out += block
    return out[:length]


def reduce_p384_scalar(raw56: bytes) -> int:
    """FIPS 186-5 extra-random-bits reduction: d = (c mod (n - 1)) + 1."""
    assert len(raw56) == 56
    c = int.from_bytes(raw56, "big")
    d = (c % (P384_N - 1)) + 1
    assert 1 <= d < P384_N
    return d


def p384_key_from_scalar(d: int) -> tuple[ec.EllipticCurvePrivateKey, bytes, bytes]:
    """Return (private_key, sec1_uncompressed_97b, pkcs8_der_with_pubkey)."""
    sk = ec.derive_private_key(d, ec.SECP384R1())
    pub_raw = sk.public_key().public_bytes(
        serialization.Encoding.X962,
        serialization.PublicFormat.UncompressedPoint,
    )
    assert len(pub_raw) == P384_PK_BYTES and pub_raw[0] == 0x04
    pkcs8 = sk.private_bytes(
        serialization.Encoding.DER,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    assert pub_raw in pkcs8, "PKCS#8 must embed the public key (WebKit bug 233705)"
    return sk, pub_raw, pkcs8


def ecdsa_p384_sign_raw(sk: ec.EllipticCurvePrivateKey, data: bytes) -> tuple[bytes, bool, bytes]:
    """Deterministic RFC 6979 ECDSA-P384-SHA384, normalized to low-S (96 B r||s).

    Returns (raw_low_s_96b, was_high_s, original_der).
    """
    der = sk.sign(data, ec.ECDSA(hashes.SHA384(), deterministic_signing=True))
    r, s = utils.decode_dss_signature(der)
    assert 1 <= r < P384_N and 1 <= s < P384_N
    was_high_s = s > P384_HALF_N
    low_s = P384_N - s if was_high_s else s
    assert 1 <= low_s <= P384_HALF_N
    raw = r.to_bytes(48, "big") + low_s.to_bytes(48, "big")
    assert len(raw) == P384_SIG_BYTES
    # Verify normalized signature with cryptography (OpenSSL)
    norm_der = utils.encode_dss_signature(r, low_s)
    sk.public_key().verify(norm_der, data, ec.ECDSA(hashes.SHA384()))
    return raw, was_high_s, der


def craft_low_s_boundary_ecdsa(
    signing_input: bytes, k_label: bytes
) -> tuple[int, bytes, bytes, bytes]:
    """Construct a P-384 keypair whose ECDSA-SHA384 signature has exact s = (n - 1)/2.

    Given deterministic nonce k and R = k*G with r = R.x mod n, setting
    d = r^-1 * (((n - 1)/2) * k - e) mod n (where e = SHA-384(signing_input)) yields:
      - (r, (n - 1)/2): mathematically valid ECDSA at the exact low-S upper bound.
      - (r, (n + 1)/2): its malleable twin, mathematically valid ECDSA, rejected ONLY by low-S.

    Returns (d, pub_raw_97b, low_s_sig_96b, high_s_sig_96b).
    """
    k = (int.from_bytes(hashlib.sha384(k_label).digest(), "big") % (P384_N - 1)) + 1
    k_pub = ec.derive_private_key(k, ec.SECP384R1()).public_key()
    r = k_pub.public_numbers().x % P384_N
    assert 1 <= r < P384_N
    e = int.from_bytes(hashlib.sha384(signing_input).digest(), "big")
    d = (pow(r, -1, P384_N) * (P384_HALF_N * k - e)) % P384_N
    assert 1 <= d < P384_N
    sk, pub_raw, _ = p384_key_from_scalar(d)
    low_s = P384_HALF_N
    high_s = P384_N - low_s
    assert high_s == P384_HALF_N + 1
    # Confirm BOTH (r, (n-1)/2) and (r, (n+1)/2) satisfy ECDSA mathematically under OpenSSL
    sk.public_key().verify(
        utils.encode_dss_signature(r, low_s), signing_input, ec.ECDSA(hashes.SHA384())
    )
    sk.public_key().verify(
        utils.encode_dss_signature(r, high_s), signing_input, ec.ECDSA(hashes.SHA384())
    )
    return (
        d,
        pub_raw,
        r.to_bytes(48, "big") + low_s.to_bytes(48, "big"),
        r.to_bytes(48, "big") + high_s.to_bytes(48, "big"),
    )


def composite_message_rep(
    ctx: bytes,
    message: bytes,
    *,
    prefix: bytes = COMPOSITE_PREFIX,
    label: bytes = COMPOSITE_LABEL,
) -> bytes:
    """RFC 10073 §2.2 / §3.2: M' = Prefix || Label || len(ctx) || ctx || SHA-512(M)."""
    assert len(ctx) <= 255
    return prefix + label + bytes([len(ctx)]) + ctx + hashlib.sha512(message).digest()


def composite_sign(
    mldsa_sk: bytes,
    mldsa_pk: bytes,
    ec_sk: ec.EllipticCurvePrivateKey,
    ctx: bytes,
    message: bytes,
) -> tuple[bytes, bytes, bytes, bool]:
    """Deterministic RFC 10073 id-MLDSA65-ECDSA-P384-SHA512 in Lody wire encoding.

    Returns (m_prime, mldsa_sig_3309b, ecdsa_raw_low_s_96b, ecdsa_was_high_s).
    """
    m_prime = composite_message_rep(ctx, message)
    mldsa_sig = ML_DSA_65.sign(mldsa_sk, m_prime, ctx=COMPOSITE_LABEL, deterministic=True)
    assert len(mldsa_sig) == MLDSA65_SIG_BYTES
    # Cross-verify ML-DSA-65 signature with both dilithium-py and cryptography (OpenSSL)
    assert ML_DSA_65.verify(mldsa_pk, m_prime, mldsa_sig, ctx=COMPOSITE_LABEL)
    mldsa.MLDSA65PublicKey.from_public_bytes(mldsa_pk).verify(
        mldsa_sig, m_prime, context=COMPOSITE_LABEL
    )
    ecdsa_raw, was_high_s, _ = ecdsa_p384_sign_raw(ec_sk, m_prime)
    return m_prime, mldsa_sig, ecdsa_raw, was_high_s


def flip_bit(data: bytes, byte_index: int, mask: int = 0x01) -> bytes:
    buf = bytearray(data)
    buf[byte_index] ^= mask
    return bytes(buf)


def run_library_self_tests() -> dict:
    """Validate pinned libraries against official NIST ACVP, RFC 10073, and RFC 6979 KATs."""
    # 1. NIST ACVP ML-DSA-keyGen-FIPS204 tcId=26 (ML-DSA-65)
    acvp_seed = bytes.fromhex(
        "89FA68C4FB91EF4B99881FEEC9C101B9B58387D20AC49067FCD0948EE63ABDF7"
    )
    acvp_pk, acvp_sk = ML_DSA_65.key_derive(acvp_seed)
    assert hashlib.sha256(acvp_pk).hexdigest() == (
        "2e1ce7bf4fa9e8fe95222ee73e72656b3fda0c15b5f0fc0f5906f4a20254c9e7"
    )
    assert hashlib.sha256(acvp_sk).hexdigest() == (
        "62d32c82bfb6a82dd8f657c3436b52cdc3101fc93df813d15c3ae6fd35508ad8"
    )
    ossl_pk = mldsa.MLDSA65PrivateKey.from_seed_bytes(acvp_seed).public_key().public_bytes_raw()
    assert ossl_pk == acvp_pk

    # 2. RFC 6979 Appendix A.2.6 (ECDSA, NIST P-384, SHA-384, message="sample")
    rfc6979_d = 0x6B9D3DAD2E1B8C1C05B19875B6659F4DE23C3B667BF297BA9AA47740787137D896D5724E4C70A825F872C9EA60D2EDF5
    rfc6979_sk = ec.derive_private_key(rfc6979_d, ec.SECP384R1())
    rfc6979_der = rfc6979_sk.sign(b"sample", ec.ECDSA(hashes.SHA384(), deterministic_signing=True))
    rfc6979_r, rfc6979_s = utils.decode_dss_signature(rfc6979_der)
    assert rfc6979_r == (
        0x94EDBB92A5ECB8AAD4736E56C691916B3F88140666CE9FA73D64C4EA95AD133C81A648152E44ACF96E36DD1E80FABE46
    )
    assert rfc6979_s == (
        0x99EF4AEB15F178CEA1FE40DB2603138F130E740A19624526203B6351D0A3A94FA329C145786E679E7B82C71A38628AC8
    )
    assert rfc6979_s > P384_HALF_N  # Confirms raw RFC 6979 can emit high-S

    # 3. RFC 5869 HKDF-SHA-512 (no salt) cross-check
    sample_ikm = bytes(range(32))
    assert hkdf_sha512(sample_ikm, INFO_CONTROL_P384, 56) == hkdf_sha512_stdlib(
        sample_ikm, INFO_CONTROL_P384, 56
    )

    # 4. RFC 10073 Appendix E id-MLDSA65-ECDSA-P384-SHA512 (empty ctx and non-empty ctx)
    rfc_pk = base64.b64decode(RFC10073_PK_B64)
    rfc_sk = base64.b64decode(RFC10073_SK_B64)
    assert len(rfc_pk) == CONTROL_PK_BYTES
    rfc_mldsa_pk, rfc_ec_pk_bytes = rfc_pk[:MLDSA65_PK_BYTES], rfc_pk[MLDSA65_PK_BYTES:]
    rfc_mldsa_seed, rfc_ec_sk_der = rfc_sk[:32], rfc_sk[32:]

    dil_pk, _ = ML_DSA_65.key_derive(rfc_mldsa_seed)
    assert dil_pk == rfc_mldsa_pk
    assert (
        mldsa.MLDSA65PrivateKey.from_seed_bytes(rfc_mldsa_seed).public_key().public_bytes_raw()
        == rfc_mldsa_pk
    )
    rfc_ec_sk = serialization.load_der_private_key(rfc_ec_sk_der, password=None)
    assert (
        rfc_ec_sk.public_key().public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
        )
        == rfc_ec_pk_bytes
    )
    rfc_ec_pk = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP384R1(), rfc_ec_pk_bytes)

    interop_cases = []
    for case_name, b64_sig, ctx in (
        ("empty-ctx", RFC10073_S_B64, b""),
        ("with-ctx", RFC10073_S_CTX_B64, RFC10073_CTX),
    ):
        sig_bytes = base64.b64decode(b64_sig)
        mldsa_sig, ec_der = sig_bytes[:MLDSA65_SIG_BYTES], sig_bytes[MLDSA65_SIG_BYTES:]
        m_prime = composite_message_rep(ctx, RFC10073_MSG)
        assert ML_DSA_65.verify(rfc_mldsa_pk, m_prime, mldsa_sig, ctx=COMPOSITE_LABEL)
        mldsa.MLDSA65PublicKey.from_public_bytes(rfc_mldsa_pk).verify(
            mldsa_sig, m_prime, context=COMPOSITE_LABEL
        )
        rfc_ec_pk.verify(ec_der, m_prime, ec.ECDSA(hashes.SHA384()))
        r, s = utils.decode_dss_signature(ec_der)
        was_high_s = s > P384_HALF_N
        low_s = P384_N - s if was_high_s else s
        raw_orig = mldsa_sig + r.to_bytes(48, "big") + s.to_bytes(48, "big")
        raw_low_s = mldsa_sig + r.to_bytes(48, "big") + low_s.to_bytes(48, "big")
        interop_cases.append(
            {
                "name": case_name,
                "ctx": ctx.hex(),
                "ctxAscii": ctx.decode("ascii"),
                "messageRepresentative": m_prime.hex(),
                "rfcSignatureDer": sig_bytes.hex(),
                "lodySignatureRaw": raw_orig.hex(),
                "ecdsaWasHighS": was_high_s,
                "lodyAcceptsRaw": not was_high_s,
                "lodySignatureLowS": raw_low_s.hex(),
                "lodyAcceptsLowS": True,
            }
        )

    return {
        "source": "RFC 10073 Appendix E tcId id-MLDSA65-ECDSA-P384-SHA512",
        "controlPublicKey": rfc_pk.hex(),
        "mldsaSeed": rfc_mldsa_seed.hex(),
        "message": RFC10073_MSG.hex(),
        "messageAscii": RFC10073_MSG.decode("ascii"),
        "cases": interop_cases,
    }


def derive_seed_bundle(name: str, seed: bytes, note: str) -> tuple[dict, dict]:
    """Derive all three signature keys from a 32-byte signatureSeed per proposal §2."""
    assert len(seed) == 32
    xi = hkdf_sha512(seed, INFO_CONTROL_ML_DSA_65, 32)
    assert xi == hkdf_sha512_stdlib(seed, INFO_CONTROL_ML_DSA_65, 32)
    mldsa_pk, mldsa_sk = ML_DSA_65.key_derive(xi)
    assert len(mldsa_pk) == MLDSA65_PK_BYTES
    ossl_mldsa_pk = (
        mldsa.MLDSA65PrivateKey.from_seed_bytes(xi).public_key().public_bytes_raw()
    )
    assert ossl_mldsa_pk == mldsa_pk

    ctrl_raw56 = hkdf_sha512(seed, INFO_CONTROL_P384, 56)
    ctrl_d = reduce_p384_scalar(ctrl_raw56)
    ctrl_sk, ctrl_pub, ctrl_pkcs8 = p384_key_from_scalar(ctrl_d)

    dev_raw56 = hkdf_sha512(seed, INFO_DEVICE_P384, 56)
    dev_d = reduce_p384_scalar(dev_raw56)
    dev_sk, dev_pub, dev_pkcs8 = p384_key_from_scalar(dev_d)

    assert ctrl_pub != dev_pub, "Control and device P-384 keys must be distinct (§2)"
    control_pk = mldsa_pk + ctrl_pub
    assert len(control_pk) == CONTROL_PK_BYTES

    vector = {
        "name": name,
        "note": note,
        "signatureSeed": seed.hex(),
        "controlMlDsa65Seed": xi.hex(),
        "controlMlDsa65PublicKey": mldsa_pk.hex(),
        "controlP384Raw56": ctrl_raw56.hex(),
        "controlP384PrivateScalar": ctrl_d.to_bytes(48, "big").hex(),
        "controlP384PublicKey": ctrl_pub.hex(),
        "controlP384Pkcs8": ctrl_pkcs8.hex(),
        "controlPublicKey": control_pk.hex(),
        "deviceP384Raw56": dev_raw56.hex(),
        "deviceP384PrivateScalar": dev_d.to_bytes(48, "big").hex(),
        "deviceP384PublicKey": dev_pub.hex(),
        "deviceP384Pkcs8": dev_pkcs8.hex(),
    }
    runtime = {
        "mldsa_pk": mldsa_pk,
        "mldsa_sk": mldsa_sk,
        "ctrl_sk": ctrl_sk,
        "ctrl_pub": ctrl_pub,
        "control_pk": control_pk,
        "dev_sk": dev_sk,
        "dev_pub": dev_pub,
    }
    return vector, runtime


def build_scalar_reduction_edge_cases() -> list[dict]:
    """Direct 56-byte FIPS 186-5 scalar-reduction boundary vectors."""
    raw_cases = [
        ("zero", 0, "c = 0 -> d = 1"),
        ("n-minus-2", P384_N - 2, "c = n - 2 -> d = n - 1 (max valid scalar)"),
        ("n-minus-1", P384_N - 1, "c = n - 1 -> wraps to d = 1"),
        ("n", P384_N, "c = n -> d = 2 (catches wrong mod n instead of mod n - 1)"),
        ("two-times-n-minus-1", 2 * (P384_N - 1), "c = 2*(n - 1) -> wraps to d = 1"),
        ("msb-set", 1 << 447, "c = 2^447 (highest bit set in 56-byte big-endian input)"),
        ("all-ff-56", (1 << 448) - 1, "c = 2^448 - 1 (all 0xFF, 56 bytes)"),
    ]
    out = []
    for name, c_int, note in raw_cases:
        raw56 = c_int.to_bytes(56, "big")
        d = reduce_p384_scalar(raw56)
        _, pub, pkcs8 = p384_key_from_scalar(d)
        out.append(
            {
                "name": name,
                "note": note,
                "raw56": raw56.hex(),
                "privateScalar": d.to_bytes(48, "big").hex(),
                "publicKey": pub.hex(),
                "pkcs8": pkcs8.hex(),
            }
        )
    return out


def build_device_ids(runtimes: dict[str, dict]) -> list[dict]:
    """Proposal §3 deviceId vectors using fixed X-Wing keys from hpke-vector.json."""
    hpke_path = Path(__file__).with_name("hpke-vector.json")
    hpke_vectors = json.loads(hpke_path.read_text(encoding="utf-8"))

    specs = [
        (
            "device-standard-01",
            "standard-01",
            bytes.fromhex(hpke_vectors["xwing"]["pkR"]),
            "test/hpke-vector.json xwing.pkR (X-Wing skR = 0x42 * 32)",
            bytes([0x11]) * 32,
        ),
        (
            "device-boundary-low",
            "boundary-low-control-p384",
            bytes.fromhex(hpke_vectors["epoch"]["pkR"]),
            "test/hpke-vector.json epoch.pkR (X-Wing skR = 8057991e...)",
            bytes([0x22]) * 32,
        ),
    ]
    out = []
    for name, key_name, enc_pk, enc_source, transport_seed in specs:
        assert len(enc_pk) == 1216
        rt = runtimes[key_name]
        transport_pk = (
            ed25519.Ed25519PrivateKey.from_private_bytes(transport_seed)
            .public_key()
            .public_bytes_raw()
        )
        assert len(transport_pk) == 32
        bundle = rt["control_pk"] + rt["dev_pub"] + enc_pk + transport_pk
        assert len(bundle) == 3394
        device_id = hashlib.sha256(DOMAIN_DEVICE_ID + bundle).digest()
        out.append(
            {
                "name": name,
                "keyName": key_name,
                "controlPublicKey": rt["control_pk"].hex(),
                "signingPublicKey": rt["dev_pub"].hex(),
                "encryptionPublicKey": enc_pk.hex(),
                "encryptionPublicKeySource": enc_source,
                "transportSeed": transport_seed.hex(),
                "transportPublicKey": transport_pk.hex(),
                "keyBundleBytesLength": len(bundle),
                "deviceId": device_id.hex(),
            }
        )
    return out


def build_composite_signatures(runtimes: dict[str, dict]) -> tuple[list[dict], dict]:
    """Valid deterministic RFC 10073 composite signature vectors across Lody domains."""
    cases = [
        (
            "ledger-record-v2",
            "standard-01",
            b"lody-e2ee/sig/v2\0",
            b"\x83\x02\x01\x44body",
        ),
        (
            "possess-v3",
            "standard-01",
            b"lody-e2ee/possess/v3\0",
            b"\x84\x44gen1\x44mem1\x00\x43key",
        ),
        (
            "join-evidence-v1",
            "boundary-low-control-p384",
            b"lody-e2ee/join-evidence/v1\0",
            b"\x85\x44gen1\x44req1\x44usr1\x1a\x6b\x00\x00\x00\x43key",
        ),
        (
            "empty-ctx-empty-msg",
            "all-zero",
            b"",
            b"",
        ),
        (
            "max-ctx-255",
            "all-ff",
            bytes([0x41 + (i % 26) for i in range(255)]),
            b"lody-e2ee max context length boundary message",
        ),
    ]
    out = []
    for name, key_name, ctx, msg in cases:
        rt = runtimes[key_name]
        m_prime, mldsa_sig, ecdsa_raw, was_high_s = composite_sign(
            rt["mldsa_sk"], rt["mldsa_pk"], rt["ctrl_sk"], ctx, msg
        )
        sig = mldsa_sig + ecdsa_raw
        assert len(sig) == COMPOSITE_SIG_BYTES
        entry = {
            "name": name,
            "keyName": key_name,
            "ctx": ctx.hex(),
            "message": msg.hex(),
            "messageRepresentative": m_prime.hex(),
            "ecdsaSignature": ecdsa_raw.hex(),
            "ecdsaWasHighS": was_high_s,
            "signature": sig.hex(),
        }
        if all(0x20 <= b < 0x7F or b == 0 for b in ctx):
            entry["ctxAscii"] = ctx.decode("ascii")
        out.append(entry)

    # Guarantee both low-S and high-S->low-S normalization paths are exercised
    assert any(c["ecdsaWasHighS"] for c in out), "Expected at least one normalized high-S composite case"
    assert any(not c["ecdsaWasHighS"] for c in out), "Expected at least one naturally low-S composite case"

    # Crafted low-S boundary: mathematically valid composite signature with exact s = (n - 1)/2
    rt_std = runtimes["standard-01"]
    bound_ctx = b"lody-e2ee/sig/v2\0"
    bound_msg = b"lody-e2ee composite low-s exact boundary placeholder"
    bound_m_prime = composite_message_rep(bound_ctx, bound_msg)
    bound_mldsa_sig = ML_DSA_65.sign(
        rt_std["mldsa_sk"], bound_m_prime, ctx=COMPOSITE_LABEL, deterministic=True
    )
    assert ML_DSA_65.verify(rt_std["mldsa_pk"], bound_m_prime, bound_mldsa_sig, ctx=COMPOSITE_LABEL)
    mldsa.MLDSA65PublicKey.from_public_bytes(rt_std["mldsa_pk"]).verify(
        bound_mldsa_sig, bound_m_prime, context=COMPOSITE_LABEL
    )
    bound_d, bound_ec_pub, bound_ec_low, bound_ec_high = craft_low_s_boundary_ecdsa(
        bound_m_prime, b"lody-e2ee/composite-low-s-boundary-k/v1"
    )
    bound_ctrl_pk = rt_std["mldsa_pk"] + bound_ec_pub
    out.append(
        {
            "name": "low-s-exact-half-n",
            "note": "Crafted P-384 key yielding mathematically valid ECDSA with exact s = (n - 1)/2 (low-S upper bound)",
            "controlPublicKey": bound_ctrl_pk.hex(),
            "controlP384PrivateScalar": bound_d.to_bytes(48, "big").hex(),
            "ctx": bound_ctx.hex(),
            "ctxAscii": bound_ctx.decode("ascii"),
            "message": bound_msg.hex(),
            "messageRepresentative": bound_m_prime.hex(),
            "ecdsaSignature": bound_ec_low.hex(),
            "ecdsaWasHighS": False,
            "signature": (bound_mldsa_sig + bound_ec_low).hex(),
        }
    )
    comp_boundary = {
        "controlPublicKey": bound_ctrl_pk.hex(),
        "ctx": bound_ctx.hex(),
        "message": bound_msg.hex(),
        "highSSignature": (bound_mldsa_sig + bound_ec_high).hex(),
    }
    return out, comp_boundary


def build_device_signatures(runtimes: dict[str, dict]) -> tuple[list[dict], dict]:
    """Valid deterministic low-S ECDSA-P384-SHA384 device signature vectors (§5)."""
    cases = [
        (
            "epoch-env-v3",
            "standard-01",
            b"lody-e2ee/epoch-env/v3\0",
            b"\x82\x01\x48envelope",
        ),
        (
            "execution-intent-v2",
            "standard-01",
            b"lody-e2ee/execution-intent/v2\0",
            b"\x02\x01" + bytes([0xAA]) * 32 + (129).to_bytes(8, "big") + bytes([0xBB]) * 32,
        ),
        (
            "possess-v3-device",
            "boundary-high-device-p384",
            b"lody-e2ee/possess/v3\0",
            b"\x84\x44gen1\x44mem1\x00\x43key",
        ),
        (
            "empty-encoding",
            "all-zero",
            b"lody-e2ee/execution-intent/v2\0",
            b"",
        ),
    ]
    out = []
    for name, key_name, domain, encoding in cases:
        rt = runtimes[key_name]
        signing_input = domain + encoding
        raw_sig, was_high_s, _ = ecdsa_p384_sign_raw(rt["dev_sk"], signing_input)
        out.append(
            {
                "name": name,
                "keyName": key_name,
                "domain": domain.hex(),
                "domainAscii": domain.decode("ascii"),
                "encoding": encoding.hex(),
                "signingInput": signing_input.hex(),
                "wasHighS": was_high_s,
                "signature": raw_sig.hex(),
            }
        )

    assert any(c["wasHighS"] for c in out), "Expected at least one normalized high-S device case"
    assert any(not c["wasHighS"] for c in out), "Expected at least one naturally low-S device case"

    # Crafted low-S boundary: mathematically valid device signature with exact s = (n - 1)/2
    bound_domain = b"lody-e2ee/execution-intent/v2\0"
    bound_encoding = b"lody-e2ee device low-s exact boundary placeholder"
    bound_input = bound_domain + bound_encoding
    bound_d, bound_pub, bound_low, bound_high = craft_low_s_boundary_ecdsa(
        bound_input, b"lody-e2ee/device-low-s-boundary-k/v1"
    )
    out.append(
        {
            "name": "low-s-exact-half-n",
            "note": "Crafted P-384 key yielding mathematically valid ECDSA with exact s = (n - 1)/2 (low-S upper bound)",
            "publicKey": bound_pub.hex(),
            "privateScalar": bound_d.to_bytes(48, "big").hex(),
            "domain": bound_domain.hex(),
            "domainAscii": bound_domain.decode("ascii"),
            "encoding": bound_encoding.hex(),
            "signingInput": bound_input.hex(),
            "wasHighS": False,
            "signature": bound_low.hex(),
        }
    )
    dev_boundary = {
        "publicKey": bound_pub.hex(),
        "domain": bound_domain.hex(),
        "encoding": bound_encoding.hex(),
        "highSSignature": bound_high.hex(),
    }
    return out, dev_boundary


def build_invalid_cases(
    runtimes: dict[str, dict],
    composite_vectors: list[dict],
    device_vectors: list[dict],
    comp_boundary: dict,
    dev_boundary: dict,
) -> dict:
    """Adversarial / malformed inputs that every verifier must reject."""
    rt = runtimes["standard-01"]
    valid_pub = rt["dev_pub"]
    valid_x = int.from_bytes(valid_pub[1:49], "big")
    valid_y = int.from_bytes(valid_pub[49:97], "big")

    # 1. Invalid P-384 public keys
    compressed_prefix = 0x02 if (valid_y % 2 == 0) else 0x03
    invalid_p384_public_keys = [
        {
            "name": "compressed-49b",
            "reason": "SEC1 compressed point (49 B) must be rejected; only 97 B uncompressed 0x04 is valid",
            "publicKey": (bytes([compressed_prefix]) + valid_pub[1:49]).hex(),
        },
        {
            "name": "wrong-prefix-0x02-97b",
            "reason": "97 B point with prefix 0x02 instead of 0x04",
            "publicKey": (b"\x02" + valid_pub[1:]).hex(),
        },
        {
            "name": "wrong-prefix-0x00-97b",
            "reason": "97 B point with prefix 0x00 instead of 0x04",
            "publicKey": (b"\x00" + valid_pub[1:]).hex(),
        },
        {
            "name": "wrong-prefix-0x05-97b",
            "reason": "97 B point with unknown prefix 0x05",
            "publicKey": (b"\x05" + valid_pub[1:]).hex(),
        },
        {
            "name": "truncated-96b",
            "reason": "P-384 public key truncated to 96 bytes",
            "publicKey": valid_pub[:-1].hex(),
        },
        {
            "name": "extended-98b",
            "reason": "P-384 public key extended to 98 bytes",
            "publicKey": (valid_pub + b"\x00").hex(),
        },
        {
            "name": "off-curve-y-plus-1",
            "reason": "Valid 0x04 prefix and coordinates < p, but (x, y+1) does not satisfy y^2 = x^3 - 3x + b mod p",
            "publicKey": (
                b"\x04" + valid_x.to_bytes(48, "big") + ((valid_y + 1) % P384_P).to_bytes(48, "big")
            ).hex(),
        },
        {
            "name": "all-zero-coordinates",
            "reason": "Point (0, 0) is not on P-384 (b != 0)",
            "publicKey": (b"\x04" + bytes(96)).hex(),
        },
        {
            "name": "x-equals-p",
            "reason": "Coordinate x == p is out of field range [0, p - 1]",
            "publicKey": (b"\x04" + P384_P.to_bytes(48, "big") + valid_pub[49:97]).hex(),
        },
        {
            "name": "y-equals-p",
            "reason": "Coordinate y == p is out of field range [0, p - 1]",
            "publicKey": (b"\x04" + valid_pub[1:49] + P384_P.to_bytes(48, "big")).hex(),
        },
    ]

    # 2. Invalid key bundles (§2 key separation)
    invalid_key_bundles = [
        {
            "name": "reused-p384-control-and-device",
            "reason": "Proposal §2 / RFC 10073 forbids reusing the composite P-384 key as the standalone device P-384 key",
            "controlP384PublicKey": rt["ctrl_pub"].hex(),
            "deviceP384PublicKey": rt["ctrl_pub"].hex(),
        }
    ]

    # 3. Invalid device P-384 signatures
    base_dev = device_vectors[0]
    base_dev_sig = bytes.fromhex(base_dev["signature"])
    base_r = int.from_bytes(base_dev_sig[:48], "big")
    base_s = int.from_bytes(base_dev_sig[48:], "big")
    high_s = P384_N - base_s
    assert high_s > P384_HALF_N
    base_der = utils.encode_dss_signature(base_r, base_s)

    def dev_bad(name: str, reason: str, **overrides: str) -> dict:
        item = {
            "name": name,
            "reason": reason,
            "keyName": base_dev["keyName"],
            "domain": base_dev["domain"],
            "encoding": base_dev["encoding"],
            "signature": base_dev["signature"],
        }
        item.update(overrides)
        return item

    invalid_device_signatures = [
        dev_bad(
            "high-s-malleated",
            "Mathematically valid ECDSA signature (r, n - s) with s > (n - 1)/2 must be rejected",
            signature=(base_r.to_bytes(48, "big") + high_s.to_bytes(48, "big")).hex(),
        ),
        {
            "name": "s-just-above-half-n",
            "reason": "Mathematically valid ECDSA signature with exact s = (n + 1)/2 = (n - 1)/2 + 1; rejected ONLY by the low-S boundary",
            "publicKey": dev_boundary["publicKey"],
            "domain": dev_boundary["domain"],
            "encoding": dev_boundary["encoding"],
            "signature": dev_boundary["highSSignature"],
        },
        dev_bad(
            "r-equals-zero",
            "r == 0 is out of valid range [1, n - 1]",
            signature=(bytes(48) + base_s.to_bytes(48, "big")).hex(),
        ),
        dev_bad(
            "s-equals-zero",
            "s == 0 is out of valid range [1, (n - 1)/2]",
            signature=(base_r.to_bytes(48, "big") + bytes(48)).hex(),
        ),
        dev_bad(
            "r-equals-n",
            "r == n is out of valid range [1, n - 1]",
            signature=(P384_N.to_bytes(48, "big") + base_s.to_bytes(48, "big")).hex(),
        ),
        dev_bad(
            "r-greater-than-n",
            "r == n + 1 is out of valid range [1, n - 1]",
            signature=((P384_N + 1).to_bytes(48, "big") + base_s.to_bytes(48, "big")).hex(),
        ),
        dev_bad(
            "s-equals-n",
            "s == n is out of valid range",
            signature=(base_r.to_bytes(48, "big") + P384_N.to_bytes(48, "big")).hex(),
        ),
        dev_bad(
            "s-greater-than-n",
            "s == n + 1 is out of valid range",
            signature=(base_r.to_bytes(48, "big") + (P384_N + 1).to_bytes(48, "big")).hex(),
        ),
        dev_bad(
            "truncated-95b",
            "Device signature truncated to 95 bytes",
            signature=base_dev_sig[:-1].hex(),
        ),
        dev_bad(
            "extended-97b",
            "Device signature extended to 97 bytes",
            signature=(base_dev_sig + b"\x00").hex(),
        ),
        dev_bad(
            "der-encoded-instead-of-raw",
            "ASN.1 DER-encoded ECDSA signature must be rejected; Lody requires fixed 96 B r||s",
            signature=base_der.hex(),
        ),
        dev_bad(
            "mismatched-domain",
            "Valid signature verified under a different domain string",
            domain=b"lody-e2ee/execution-intent/v2\0".hex(),
        ),
        dev_bad(
            "tampered-encoding",
            "1-bit flip in signed encoding",
            encoding=flip_bit(bytes.fromhex(base_dev["encoding"]), 0).hex(),
        ),
        dev_bad(
            "tampered-r",
            "1-bit flip in r",
            signature=flip_bit(base_dev_sig, 0).hex(),
        ),
        dev_bad(
            "tampered-s",
            "1-bit flip in s",
            signature=flip_bit(base_dev_sig, 95).hex(),
        ),
    ]

    # 4. Invalid composite signatures
    base_comp = composite_vectors[0]
    base_comp_sig = bytes.fromhex(base_comp["signature"])
    base_mldsa_sig = base_comp_sig[:MLDSA65_SIG_BYTES]
    base_ec_sig = base_comp_sig[MLDSA65_SIG_BYTES:]
    comp_r = int.from_bytes(base_ec_sig[:48], "big")
    comp_s = int.from_bytes(base_ec_sig[48:], "big")
    comp_high_s = P384_N - comp_s
    assert comp_high_s > P384_HALF_N

    # Construct cryptographically valid signatures under WRONG prefix and WRONG mldsa_ctx
    base_ctx = bytes.fromhex(base_comp["ctx"])
    base_msg = bytes.fromhex(base_comp["message"])

    wrong_prefix_m_prime = composite_message_rep(
        base_ctx, base_msg, prefix=b"CompositeAlgorithmSignatures2024"
    )
    wrong_prefix_mldsa = ML_DSA_65.sign(
        rt["mldsa_sk"], wrong_prefix_m_prime, ctx=COMPOSITE_LABEL, deterministic=True
    )
    wrong_prefix_ec, _, _ = ecdsa_p384_sign_raw(rt["ctrl_sk"], wrong_prefix_m_prime)

    # Signed with empty mldsa_ctx instead of COMPOSITE_LABEL (valid ECDSA, wrong ML-DSA ctx)
    correct_m_prime = composite_message_rep(base_ctx, base_msg)
    wrong_mldsa_ctx_sig = ML_DSA_65.sign(
        rt["mldsa_sk"], correct_m_prime, ctx=b"", deterministic=True
    )

    def comp_bad(name: str, reason: str, **overrides: str) -> dict:
        item = {
            "name": name,
            "reason": reason,
            "keyName": base_comp["keyName"],
            "ctx": base_comp["ctx"],
            "message": base_comp["message"],
            "signature": base_comp["signature"],
        }
        item.update(overrides)
        return item

    off_curve_ctrl_pub = (
        b"\x04"
        + rt["ctrl_pub"][1:49]
        + ((int.from_bytes(rt["ctrl_pub"][49:97], "big") + 1) % P384_P).to_bytes(48, "big")
    )

    invalid_composite_signatures = [
        comp_bad(
            "high-s-ecdsa-component",
            "Valid ML-DSA-65 component + mathematically valid high-S (r, n - s) ECDSA component",
            signature=(
                base_mldsa_sig + comp_r.to_bytes(48, "big") + comp_high_s.to_bytes(48, "big")
            ).hex(),
        ),
        {
            "name": "s-just-above-half-n",
            "reason": "Valid ML-DSA-65 component + mathematically valid ECDSA with exact s = (n + 1)/2 = (n - 1)/2 + 1; rejected ONLY by the low-S boundary",
            "controlPublicKey": comp_boundary["controlPublicKey"],
            "ctx": comp_boundary["ctx"],
            "message": comp_boundary["message"],
            "signature": comp_boundary["highSSignature"],
        },
        comp_bad(
            "ecdsa-r-equals-zero",
            "Valid ML-DSA-65 component + ECDSA r == 0",
            signature=(base_mldsa_sig + bytes(48) + comp_s.to_bytes(48, "big")).hex(),
        ),
        comp_bad(
            "ecdsa-s-equals-zero",
            "Valid ML-DSA-65 component + ECDSA s == 0",
            signature=(base_mldsa_sig + comp_r.to_bytes(48, "big") + bytes(48)).hex(),
        ),
        comp_bad(
            "ecdsa-r-equals-n",
            "Valid ML-DSA-65 component + ECDSA r == n",
            signature=(
                base_mldsa_sig + P384_N.to_bytes(48, "big") + comp_s.to_bytes(48, "big")
            ).hex(),
        ),
        comp_bad(
            "ecdsa-s-equals-n",
            "Valid ML-DSA-65 component + ECDSA s == n",
            signature=(
                base_mldsa_sig + comp_r.to_bytes(48, "big") + P384_N.to_bytes(48, "big")
            ).hex(),
        ),
        comp_bad(
            "tampered-mldsa-first-byte",
            "Valid ECDSA component + 1-bit flip at byte 0 of ML-DSA-65 signature",
            signature=flip_bit(base_comp_sig, 0).hex(),
        ),
        comp_bad(
            "tampered-mldsa-middle-byte",
            "Valid ECDSA component + 1-bit flip at byte 1650 of ML-DSA-65 signature",
            signature=flip_bit(base_comp_sig, 1650).hex(),
        ),
        comp_bad(
            "tampered-mldsa-last-byte",
            "Valid ECDSA component + 1-bit flip at last byte (3308) of ML-DSA-65 signature",
            signature=flip_bit(base_comp_sig, MLDSA65_SIG_BYTES - 1).hex(),
        ),
        comp_bad(
            "tampered-ecdsa-component",
            "Valid ML-DSA-65 component + 1-bit flip in ECDSA r",
            signature=flip_bit(base_comp_sig, MLDSA65_SIG_BYTES).hex(),
        ),
        comp_bad(
            "wrong-rfc10073-prefix",
            "Both components validly signed over wrong prefix 'CompositeAlgorithmSignatures2024'",
            signature=(wrong_prefix_mldsa + wrong_prefix_ec).hex(),
        ),
        comp_bad(
            "wrong-mldsa-inner-context",
            "Valid ECDSA over M', but ML-DSA-65 signed with empty inner context instead of Label",
            signature=(wrong_mldsa_ctx_sig + base_ec_sig).hex(),
        ),
        comp_bad(
            "mismatched-ctx",
            "Valid composite signature verified with a different application ctx",
            ctx=b"lody-e2ee/possess/v3\0".hex(),
        ),
        comp_bad(
            "mismatched-ctx-empty",
            "Valid composite signature verified with empty ctx",
            ctx="",
        ),
        comp_bad(
            "ctx-too-long-256b",
            "RFC 10073 §3.3 requires len(ctx) <= 255; 256-byte ctx must be rejected",
            ctx=(b"x" * 256).hex(),
        ),
        comp_bad(
            "tampered-message",
            "1-bit flip in message M",
            message=flip_bit(base_msg, 0).hex(),
        ),
        comp_bad(
            "truncated-signature-3404b",
            "Composite signature truncated to 3,404 bytes",
            signature=base_comp_sig[:-1].hex(),
        ),
        comp_bad(
            "extended-signature-3406b",
            "Composite signature extended to 3,406 bytes",
            signature=(base_comp_sig + b"\x00").hex(),
        ),
        comp_bad(
            "empty-signature-0b",
            "Empty composite signature",
            signature="",
        ),
        comp_bad(
            "truncated-control-pk-2048b",
            "Control public key truncated to 2,048 bytes",
            controlPublicKey=rt["control_pk"][:-1].hex(),
        ),
        comp_bad(
            "extended-control-pk-2050b",
            "Control public key extended to 2,050 bytes",
            controlPublicKey=(rt["control_pk"] + b"\x00").hex(),
        ),
        comp_bad(
            "off-curve-control-p384-pk",
            "Control public key has valid ML-DSA-65 key but off-curve P-384 point",
            controlPublicKey=(rt["mldsa_pk"] + off_curve_ctrl_pub).hex(),
        ),
    ]

    return {
        "invalidP384PublicKeys": invalid_p384_public_keys,
        "invalidKeyBundles": invalid_key_bundles,
        "invalidDeviceSignatures": invalid_device_signatures,
        "invalidCompositeSignatures": invalid_composite_signatures,
    }


def main() -> None:
    assert_pinned_versions()
    rfc10073_interop = run_library_self_tests()

    seed_specs = [
        (
            "standard-01",
            bytes([0x01]) * 32,
            "Standard synthetic 32-byte seed (0x01 repeated)",
        ),
        (
            "all-zero",
            bytes(32),
            "All-zero 32-byte seed boundary case",
        ),
        (
            "all-ff",
            bytes([0xFF]) * 32,
            "All-0xFF 32-byte seed boundary case",
        ),
        (
            "boundary-low-control-p384",
            (118416).to_bytes(4, "big") + bytes(28),
            "Mined seed where control-p384 c has MSB=1 (0xd7..) and reduced d has 2 leading zero bytes (0x0000b7b5..)",
        ),
        (
            "boundary-high-device-p384",
            (6626).to_bytes(4, "big") + bytes(28),
            "Mined seed where device-p384 reduced d has top 16 bits 0xffff (near n - 1)",
        ),
    ]

    seed_derivations = []
    runtimes: dict[str, dict] = {}
    for name, seed, note in seed_specs:
        vec, rt = derive_seed_bundle(name, seed, note)
        seed_derivations.append(vec)
        runtimes[name] = rt

    scalar_reduction_edge_cases = build_scalar_reduction_edge_cases()
    device_ids = build_device_ids(runtimes)
    composite_signatures, comp_boundary = build_composite_signatures(runtimes)
    device_signatures, dev_boundary = build_device_signatures(runtimes)
    invalid_cases = build_invalid_cases(
        runtimes, composite_signatures, device_signatures, comp_boundary, dev_boundary
    )

    output = {
        "source": (
            "Independent Python reference using cryptography==51.0.1 (OpenSSL HKDF-SHA-512, "
            "P-384, RFC 6979 deterministic ECDSA-SHA384, Ed25519, ML-DSA-65 cross-verify) "
            "and dilithium-py==1.5.1 (FIPS 204 final ML-DSA-65 key_derive + deterministic "
            "context signing). Self-tested against NIST ACVP ML-DSA-keyGen-FIPS204 tcId=26, "
            "RFC 10073 Appendix E id-MLDSA65-ECDSA-P384-SHA512, and RFC 6979 Appendix A.2.6."
        ),
        "note": (
            "Primitive-level vectors only. The CBOR/binary message and encoding payloads in "
            "compositeSignatures and deviceSignatures (e.g. ledger-record-v2, possess-v3, "
            "join-evidence-v1, epoch-env-v3, execution-intent-v2) are synthetic placeholders "
            "and do NOT represent Phase 1 ledger/record wire layouts."
        ),
        "constants": {
            "p384P": f"{P384_P:096x}",
            "p384N": f"{P384_N:096x}",
            "p384HalfN": f"{P384_HALF_N:096x}",
            "compositePrefix": COMPOSITE_PREFIX.decode("ascii"),
            "compositePrefixHex": COMPOSITE_PREFIX.hex(),
            "compositeLabel": COMPOSITE_LABEL.decode("ascii"),
            "compositeLabelHex": COMPOSITE_LABEL.hex(),
            "kdfInfo": {
                "controlMlDsa65": INFO_CONTROL_ML_DSA_65.hex(),
                "controlP384": INFO_CONTROL_P384.hex(),
                "deviceP384": INFO_DEVICE_P384.hex(),
            },
            "deviceIdDomain": DOMAIN_DEVICE_ID.hex(),
        },
        "seedDerivations": seed_derivations,
        "scalarReductionEdgeCases": scalar_reduction_edge_cases,
        "deviceIds": device_ids,
        "compositeSignatures": composite_signatures,
        "rfc10073Interop": rfc10073_interop,
        "deviceSignatures": device_signatures,
        "invalidCases": invalid_cases,
    }
    print(json.dumps(output, indent=2))


if __name__ == "__main__":
    main()
