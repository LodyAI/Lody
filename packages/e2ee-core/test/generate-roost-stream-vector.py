"""Generate synthetic M2 Roost stream wire/crypto vectors with pure Python stdlib.

No production encoder, noble package, or Lody code is used here. The script
self-checks its RFC 8439 + HChaCha20 + RFC 5869 + RFC 8032 primitives against
the existing `crypto-vector.json` and `content-vector.json` fixtures before
emitting `roost-stream-vector.json`.
"""
import hashlib
import hmac
import json
import pathlib
import struct


def _rotl32(v: int, c: int) -> int:
    return ((v << c) & 0xFFFFFFFF) | (v >> (32 - c))


def _quarter_round(s: list[int], a: int, b: int, c: int, d: int) -> None:
    s[a] = (s[a] + s[b]) & 0xFFFFFFFF
    s[d] = _rotl32(s[d] ^ s[a], 16)
    s[c] = (s[c] + s[d]) & 0xFFFFFFFF
    s[b] = _rotl32(s[b] ^ s[c], 12)
    s[a] = (s[a] + s[b]) & 0xFFFFFFFF
    s[d] = _rotl32(s[d] ^ s[a], 8)
    s[c] = (s[c] + s[d]) & 0xFFFFFFFF
    s[b] = _rotl32(s[b] ^ s[c], 7)


def _chacha_rounds(state: list[int]) -> list[int]:
    x = state[:]
    for _ in range(10):
        _quarter_round(x, 0, 4, 8, 12)
        _quarter_round(x, 1, 5, 9, 13)
        _quarter_round(x, 2, 6, 10, 14)
        _quarter_round(x, 3, 7, 11, 15)
        _quarter_round(x, 0, 5, 10, 15)
        _quarter_round(x, 1, 6, 11, 12)
        _quarter_round(x, 2, 7, 8, 13)
        _quarter_round(x, 3, 4, 9, 14)
    return x


def hchacha20(key: bytes, nonce16: bytes) -> bytes:
    const = [0x61707865, 0x3320646E, 0x79622D32, 0x6B206574]
    state = const + list(struct.unpack('<8I', key)) + list(struct.unpack('<4I', nonce16))
    x = _chacha_rounds(state)
    return struct.pack('<8I', *(x[0:4] + x[12:16]))


def chacha20_block(key: bytes, counter: int, nonce12: bytes) -> bytes:
    const = [0x61707865, 0x3320646E, 0x79622D32, 0x6B206574]
    state = const + list(struct.unpack('<8I', key)) + [counter & 0xFFFFFFFF] + list(struct.unpack('<3I', nonce12))
    x = _chacha_rounds(state)
    return struct.pack('<16I', *(((x[i] + state[i]) & 0xFFFFFFFF) for i in range(16)))


def chacha20_xor(key: bytes, counter: int, nonce12: bytes, data: bytes) -> bytes:
    out = bytearray(len(data))
    for i in range(0, len(data), 64):
        block = chacha20_block(key, counter + (i // 64), nonce12)
        chunk = data[i:i + 64]
        for j, b in enumerate(chunk):
            out[i + j] = b ^ block[j]
    return bytes(out)


def poly1305_mac(key32: bytes, msg: bytes) -> bytes:
    r = int.from_bytes(key32[0:16], 'little') & 0x0FFFFFFC0FFFFFFC0FFFFFFC0FFFFFFF
    s = int.from_bytes(key32[16:32], 'little')
    p = (1 << 130) - 5
    acc = 0
    for i in range(0, len(msg), 16):
        block = msg[i:i + 16]
        n = int.from_bytes(block + b'\x01', 'little')
        acc = ((acc + n) * r) % p
    return ((acc + s) & ((1 << 128) - 1)).to_bytes(16, 'little')


def _pad16(data: bytes) -> bytes:
    rem = len(data) % 16
    return b'' if rem == 0 else b'\x00' * (16 - rem)


def xchacha20_poly1305_encrypt(key: bytes, nonce24: bytes, aad: bytes, plaintext: bytes) -> bytes:
    subkey = hchacha20(key, nonce24[0:16])
    nonce12 = b'\x00\x00\x00\x00' + nonce24[16:24]
    otk = chacha20_block(subkey, 0, nonce12)[0:32]
    ciphertext = chacha20_xor(subkey, 1, nonce12, plaintext)
    mac_data = (
        aad
        + _pad16(aad)
        + ciphertext
        + _pad16(ciphertext)
        + struct.pack('<QQ', len(aad), len(ciphertext))
    )
    return ciphertext + poly1305_mac(otk, mac_data)


# Minimal pure-Python RFC 8032 Ed25519 (for deterministic synthetic vector generation).
_P = (1 << 255) - 19
_L = (1 << 252) + 27742317777372353535851937790883648493
_D = (-121665 * pow(121666, _P - 2, _P)) % _P


def _ed_add(p1: tuple[int, int, int, int], p2: tuple[int, int, int, int]) -> tuple[int, int, int, int]:
    x1, y1, z1, t1 = p1
    x2, y2, z2, t2 = p2
    a = ((y1 - x1) * (y2 - x2)) % _P
    b = ((y1 + x1) * (y2 + x2)) % _P
    c = (2 * _D * t1 * t2) % _P
    d = (2 * z1 * z2) % _P
    e = (b - a) % _P
    f = (d - c) % _P
    g = (d + c) % _P
    h = (b + a) % _P
    return ((e * f) % _P, (g * h) % _P, (f * g) % _P, (e * h) % _P)


def _ed_mul(p: tuple[int, int, int, int], n: int) -> tuple[int, int, int, int]:
    acc = (0, 1, 1, 0)
    cur = p
    while n > 0:
        if n & 1:
            acc = _ed_add(acc, cur)
        cur = _ed_add(cur, cur)
        n >>= 1
    return acc


def _ed_encode(p: tuple[int, int, int, int]) -> bytes:
    x, y, z, _ = p
    zi = pow(z, _P - 2, _P)
    x = (x * zi) % _P
    y = (y * zi) % _P
    return (y | ((x & 1) << 255)).to_bytes(32, 'little')


def _ed_base() -> tuple[int, int, int, int]:
    by = (4 * pow(5, _P - 2, _P)) % _P
    xx = ((by * by - 1) * pow(_D * by * by + 1, _P - 2, _P)) % _P
    bx = pow(xx, (_P + 3) // 8, _P)
    if (bx * bx - xx) % _P != 0:
        bx = (bx * pow(2, (_P - 1) // 4, _P)) % _P
    if bx % 2 != 0:
        bx = _P - bx
    return (bx, by, 1, (bx * by) % _P)


_BASE = _ed_base()


def ed25519_public(seed: bytes) -> bytes:
    h = hashlib.sha512(seed).digest()
    a = int.from_bytes(h[:32], 'little')
    a &= (1 << 254) - 8
    a |= 1 << 254
    return _ed_encode(_ed_mul(_BASE, a))


def ed25519_sign(seed: bytes, msg: bytes) -> bytes:
    h = hashlib.sha512(seed).digest()
    a = int.from_bytes(h[:32], 'little')
    a &= (1 << 254) - 8
    a |= 1 << 254
    pub = _ed_encode(_ed_mul(_BASE, a))
    r = int.from_bytes(hashlib.sha512(h[32:] + msg).digest(), 'little') % _L
    r_enc = _ed_encode(_ed_mul(_BASE, r))
    k = int.from_bytes(hashlib.sha512(r_enc + pub + msg).digest(), 'little') % _L
    s = (r + k * a) % _L
    return r_enc + s.to_bytes(32, 'little')


def encode_items(items: list[bytes]) -> bytes:
    return b''.join(struct.pack('>I', len(item)) + item for item in items)


def encode_document_context(genesis: bytes, epoch: int, resource: str) -> bytes:
    res = resource.encode('ascii')
    return genesis + struct.pack('>IHH', epoch, 0, len(res)) + res


def derive_document_key(epoch_key: bytes, doc_ctx: bytes) -> bytes:
    prk = hmac.digest(b'lody-content-hkdf/v0\0', epoch_key, 'sha256')
    return hmac.digest(prk, b'lody-document-key/v0\0' + doc_ctx + b'\x01', 'sha256')


def bound_bytes(domain: bytes, bound_domain: bytes, content_ctx: bytes, binding: bytes, body: bytes) -> bytes:
    if not binding:
        return domain + content_ctx + body
    return bound_domain + content_ctx + struct.pack('>H', len(binding)) + binding + body


def self_check(test_dir: pathlib.Path) -> None:
    seed = bytes.fromhex('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60')
    pub = ed25519_public(seed)
    assert pub.hex() == 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a'

    crypto_vec = json.loads((test_dir / 'crypto-vector.json').read_text())
    secret = bytes([7]) * 32
    nonce = bytes.fromhex(crypto_vec['nonce'])
    doc_ctx = encode_document_context(bytes([0x11]) * 32, 0x01020304, 'doc')
    prefix = bytes([0]) + struct.pack('>IH', 0x01020304, 0) + pub
    codes = {
        'doc-update': 1,
        'doc-snapshot': 2,
        'flock-update': 3,
        'flock-snapshot': 4,
        'blob': 5,
        'presence': 7,
    }
    prk = hmac.digest(b'lody-content-hkdf/v0\0', secret, 'sha256')
    for case in crypto_vec['cases']:
        code = codes[case['purpose']]
        binding = bytes.fromhex(case['binding'])
        auth_ctx = doc_ctx + bytes([code])
        info = b'lody-document-key/v0\0' + doc_ctx if code <= 4 else b'lody-content-key/v0\0' + auth_ctx
        key = hmac.digest(prk, info + b'\x01', 'sha256')
        assert key.hex() == case['key'], f"key mismatch for {case['purpose']}"
        pos = case.get('continuationOffset')
        purpose_prefix = prefix + (struct.pack('>H', len(pos)) + pos.encode('ascii') if pos else b'')
        aad = bound_bytes(b'lody-content-aad/v0\0', b'lody-content-aad-bound/v0\0', auth_ctx, binding, purpose_prefix)
        ct = xchacha20_poly1305_encrypt(key, nonce, aad, bytes.fromhex(case['plaintext']))
        assert ct.hex() == case['ciphertext'], f"ciphertext mismatch for {case['purpose']}"

    content_vec = json.loads((test_dir / 'content-vector.json').read_text())
    unbound_frame = bytes.fromhex(content_vec['frame'])
    unsigned = unbound_frame[:-64]
    sig_msg = bound_bytes(
        b'lody-content-signature/v0\0',
        b'lody-content-signature-bound/v0\0',
        bytes.fromhex(content_vec['context']),
        b'',
        unsigned,
    )
    assert ed25519_sign(seed, sig_msg) == unbound_frame[-64:]


def main() -> None:
    test_dir = pathlib.Path(__file__).resolve().parent
    self_check(test_dir)

    seed = bytes.fromhex('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60')
    pub = ed25519_public(seed)
    epoch_key = bytes([7]) * 32
    nonce = bytes([0x22]) * 24

    # Case 1: content-v0 purpose=10 parity with crypto-vector.json (resource='doc', epoch=0x01020304).
    doc_ctx = encode_document_context(bytes([0x11]) * 32, 0x01020304, 'doc')
    content_ctx = doc_ctx + bytes([10])
    doc_key = derive_document_key(epoch_key, doc_ctx)
    prefix = bytes([0]) + struct.pack('>IH', 0x01020304, 0) + pub
    parity_cases = []
    for binding in (b'', bytes.fromhex('abcd')):
        aad = bound_bytes(b'lody-content-aad/v0\0', b'lody-content-aad-bound/v0\0', content_ctx, binding, prefix)
        pt = b'synthetic content v0'
        ct = xchacha20_poly1305_encrypt(doc_key, nonce, aad, pt)
        unsigned = prefix + nonce + ct
        sig_msg = bound_bytes(
            b'lody-content-signature/v0\0',
            b'lody-content-signature-bound/v0\0',
            content_ctx,
            binding,
            unsigned,
        )
        sig = ed25519_sign(seed, sig_msg)
        parity_cases.append(
            dict(
                purpose='roost-update',
                purposeCode=10,
                binding=binding.hex(),
                documentContext=doc_ctx.hex(),
                contentContext=content_ctx.hex(),
                key=doc_key.hex(),
                plaintext=pt.hex(),
                ciphertext=ct.hex(),
                frame=(unsigned + sig).hex(),
            )
        )

    # Case 2: complete Roost history stream batch (encodeItems + LSCE v2 header3 + content-v0).
    workspace_id = 'ws-roost-01'
    session_id = 'sess-01'
    stream_id = f'{workspace_id}:sh:{session_id}'
    resource = f'roost:{stream_id}'
    genesis = bytes([0x33]) * 32
    epoch = 0
    items = [b'roost-frame-1', b'roost-frame-2-longer']
    clear_batch = encode_items(items)
    roost_doc_ctx = encode_document_context(genesis, epoch, resource)
    roost_content_ctx = roost_doc_ctx + bytes([10])
    roost_key = derive_document_key(epoch_key, roost_doc_ctx)
    roost_prefix = bytes([0]) + struct.pack('>IH', epoch, 0) + pub
    lsce_prefix = b'LSCE' + bytes([2, 1, 0, 1, 0, 0, 3])
    lsce_aad = b'loro-streams-crdt-payload-protection/v2\0' + lsce_prefix
    roost_aead_aad = bound_bytes(
        b'lody-content-aad/v0\0',
        b'lody-content-aad-bound/v0\0',
        roost_content_ctx,
        lsce_aad,
        roost_prefix,
    )
    roost_ct = xchacha20_poly1305_encrypt(roost_key, nonce, roost_aead_aad, clear_batch)
    roost_unsigned = roost_prefix + nonce + roost_ct
    roost_sig_msg = bound_bytes(
        b'lody-content-signature/v0\0',
        b'lody-content-signature-bound/v0\0',
        roost_content_ctx,
        lsce_aad,
        roost_unsigned,
    )
    roost_sig = ed25519_sign(seed, roost_sig_msg)
    roost_content_frame = roost_unsigned + roost_sig
    lsce_envelope = lsce_prefix + roost_content_frame
    wire_batch = encode_items([lsce_envelope])

    output = dict(
        source=(
            'Pure Python stdlib RFC 5869 HKDF-SHA256, RFC 8439 ChaCha20-Poly1305 + HChaCha20 '
            '(XChaCha20-Poly1305), RFC 8032 Ed25519; self-checked against crypto-vector.json '
            'and content-vector.json'
        ),
        signerSeed=seed.hex(),
        signerPublicKey=pub.hex(),
        epochKey=epoch_key.hex(),
        nonce=nonce.hex(),
        purposeParityCases=parity_cases,
        roostStreamBatch=dict(
            workspaceId=workspace_id,
            sessionId=session_id,
            streamId=stream_id,
            resource=resource,
            model='roost',
            purpose='roost-update',
            purposeCode=10,
            genesis=genesis.hex(),
            epoch=epoch,
            items=[item.hex() for item in items],
            clearBatch=clear_batch.hex(),
            documentContext=roost_doc_ctx.hex(),
            contentContext=roost_content_ctx.hex(),
            documentKey=roost_key.hex(),
            lscePrefix=lsce_prefix.hex(),
            lsceEnvelopeAad=lsce_aad.hex(),
            contentFrame=roost_content_frame.hex(),
            lsceEnvelope=lsce_envelope.hex(),
            wireBatch=wire_batch.hex(),
        ),
    )
    print(json.dumps(output, indent=2))


if __name__ == '__main__':
    main()
