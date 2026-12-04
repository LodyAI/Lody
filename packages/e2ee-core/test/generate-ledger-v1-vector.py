"""Frozen ledger v1 vector: Python hashlib SHA256, PyNaCl Ed25519, and X-Wing (kyber-py + cryptography).

No production encoder or noble implementation is used here. The output is a
compatibility contract. After the production freeze (the first production
creation, see specs/e2ee-foundations.md) never regenerate it: a failing vector
test then means the change breaks ledgers that already exist. Before the freeze,
regenerate it only in an owner-approved format change.
Run: uv run --with cryptography --with kyber-py --with pynacl python test/generate-ledger-v1-vector.py > test/ledger-v1-vector.json
"""
import hashlib
import json

from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from kyber_py.ml_kem import ML_KEM_768
from nacl.signing import SigningKey


def head(major, length):
    if length < 24:
        return bytes([major << 5 | length])
    for info, size in ((24, 1), (25, 2), (26, 4), (27, 8)):
        if length < 1 << (8 * size):
            return bytes([major << 5 | info]) + length.to_bytes(size, 'big')
    raise ValueError(length)


def cbor(value):
    """Deterministic CBOR subset used by ledger v1: uint, bytes, null, arrays."""
    if value is None:
        return b'\xf6'
    if isinstance(value, int):
        return head(0, value)
    if isinstance(value, bytes):
        return head(2, len(value)) + value
    if isinstance(value, list):
        return head(4, len(value)) + b''.join(cbor(item) for item in value)
    raise TypeError(value)


def domain(name):
    return b'lody-e2ee/' + name.encode() + b'\0'


def filled(n, size=32):
    return bytes([n]) * size


def xwing_pk(seed):
    expanded = hashlib.shake_256(seed).digest(96)
    pk_m, _ = ML_KEM_768.key_derive(expanded[:64])
    pk_x = X25519PrivateKey.from_private_bytes(expanded[64:96]).public_key().public_bytes_raw()
    return pk_m + pk_x


class Device:
    def __init__(self, n):
        self.key = SigningKey(filled(n))
        self.pk = bytes(self.key.verify_key)
        self.enc = xwing_pk(filled(n + 100))

    def sign(self, message):
        return self.key.sign(message).signature


def record_hash(record):
    return hashlib.sha256(domain('rec/v1') + record).digest()


def signed(body, signer):
    return cbor([body, signer.sign(domain('sig/v1') + cbor(body))])


owner, bob, carol, phone = Device(1), Device(2), Device(3), Device(4)
old_machine, replacement_machine = Device(5), Device(8)
machine_id = "machine/é".encode("utf-8")
membership = {name: filled(n, 16) for name, n in (('owner', 10), ('bob', 11), ('carol', 12))}
genesis = signed([1, 1, owner.pk, filled(10), membership['owner'], owner.enc, filled(20)], owner)
anchor = record_hash(genesis)
records = [genesis]


def append(signer, operation):
    records.append(signed([record_hash(records[-1]), signer.pk, operation], signer))


def join(target, n):
    body = [filled(n, 16), filled(n), target.pk, target.enc, None]
    return body + [target.sign(domain('join/v1') + cbor([anchor] + body))]


append(owner, [1, membership['bob'], join(bob, 2)])
append(owner, [3, membership['bob'], 1])
possession = phone.sign(domain('possess/v2') + cbor([anchor, membership['owner'], phone.pk, phone.enc, 0]))
append(owner, [4, 0, phone.pk, phone.enc, possession])
# Owner-approved pre-production-freeze tag4 extension. No capability declaration.
for target, replaces in ((old_machine, None), (replacement_machine, old_machine.pk)):
    possession = target.sign(domain('possess/v2') + cbor([
        anchor, membership['owner'], target.pk, target.enc, 1, machine_id,
    ]))
    append(owner, [4, 1, target.pk, target.enc, possession, machine_id, replaces])
append(bob, [7, 1, filled(21), filled(0x31, 72)])
append(owner, [5, phone.pk])
append(owner, [8, membership['bob'], 2, filled(22), filled(0x32, 72)])
append(owner, [1, membership['carol'], join(carol, 3)])
append(owner, [6, membership['carol']])
append(carol, [9, [1]])
append(carol, [10, membership['owner']])
append(carol, [9, [2]])

print(json.dumps({
    'source': 'Python hashlib SHA256, PyNaCl Ed25519, kyber-py + cryptography X-Wing; independent ledger v1 (suiteId=1) encoding',
    'anchor': anchor.hex(),
    'records': [{'hex': record.hex(), 'hash': record_hash(record).hex()} for record in records],
    'expected': {
        'verifiedLength': 13,
        'failure': {'code': 'upgrade-required', 'position': 13},
        'owner': membership['carol'].hex(),
        'members': {
            membership['carol'].hex(): {'userId': filled(3).hex(), 'role': 'owner'},
        },
        'devices': {
            carol.pk.hex(): {'membershipId': membership['carol'].hex(), 'kind': 'personal'},
        },
        'machineBindings': {},
        'epoch': {'number': 2, 'keyCommitment': filled(22).hex(), 'rotationRequired': True},
    },
}, indent=2))
