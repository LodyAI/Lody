import Database from 'better-sqlite3';
import { Effect, Result } from 'effect';
import * as Bytes from '../../src/internal/foundation/bytes';
import { deriveXWingPublicKey } from '../../src/internal/crypto/xwing';
import { bytesEqual, type CborValue } from '../../src/internal/foundation/cbor';
import {
  extendLedger,
  hashRecordBytes,
  verifyLedger,
  type LedgerTip,
  type LedgerView,
} from '../../src/internal/ledger';
import {
  admitDeviceOperation,
  deviceEvidence,
  genesisBody,
  initialDeclaration,
  signRecord,
  testDevice,
} from '../ledger-devices';
import { LedgerLog, LedgerLogError } from '@lody/e2ee-core/services';
const ok = Result.getOrThrow;
export const filled = (n: number, length = 32) => new Uint8Array(length).fill(n);
export const xwingPk = (n: number) => {
  const seed = filled(n & 0xff);
  seed[0] = n & 0xff;
  seed[1] = (n >> 8) & 0xff;
  return deriveXWingPublicKey(seed)!;
};
/**
 * Device `n` with X-Wing key `xwingPk(100 + n)`. `pk` is its deviceId (the
 * record signer field); `sign` is its Ed25519 transport signature.
 */
export function keys(n: number) {
  const device = testDevice(n, { encryptionPublicKey: xwingPk(100 + n) });
  return Object.freeze({
    ...device,
    pk: device.deviceId.toBytes(),
    sign: device.signBytes,
  });
}
export const owner = keys(1);
/** A record signed with the composite control key of `signer`. */
export function signed(body: readonly CborValue[], signer = owner) {
  return signRecord(signer, body as CborValue);
}
export const genesis = signRecord(
  owner,
  genesisBody(owner, filled(10), filled(10, 16), filled(20))
);
export const anchor = ok(Bytes.genesisHash(hashRecordBytes(genesis).toBytes()));
/** The mandatory position-1 `[9, [1, 2]]` every host history starts with. */
export const declaration = initialDeclaration(genesis, owner);
export const rotate = (parent = hashRecordBytes(declaration), n = 21) =>
  signed([parent.toBytes(), owner.pk, [7, 1, filled(n), filled(30, 72)]]);
export const checkpoint = (records: readonly Uint8Array[]): LedgerTip => ({
  head: hashRecordBytes(records[records.length - 1]!),
  length: records.length,
});

/** Synthetic local host only. Owns real SQLite CAS/history; no network or JWT. */
export function host(path: string) {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  db.exec(
    'CREATE TABLE IF NOT EXISTS records (position INTEGER PRIMARY KEY, record BLOB NOT NULL)'
  );
  if (
    db.prepare('SELECT COUNT(*) AS n FROM records').get() &&
    (db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number }).n === 0
  )
    db.prepare('INSERT INTO records VALUES(0, ?), (1, ?)').run(genesis, declaration);
  const read = () =>
    (
      db.prepare('SELECT record FROM records ORDER BY position').all() as { record: Uint8Array }[]
    ).map((r) => new Uint8Array(r.record));
  let cachedView: LedgerView | undefined;
  const verifyCurrent = (records: readonly Uint8Array[]): LedgerView => {
    const tip = checkpoint(records);
    if (
      cachedView &&
      records.length >= cachedView.length &&
      hashRecordBytes(records[cachedView.length - 1]!).equals(cachedView.head)
    ) {
      cachedView =
        records.length === cachedView.length
          ? cachedView
          : ok(extendLedger(cachedView, records.slice(cachedView.length), tip));
      return cachedView;
    }
    cachedView = ok(verifyLedger({ anchor, records, checkpoint: tip }));
    return cachedView;
  };
  const append = db.transaction((expected: LedgerTip, record: Uint8Array) => {
    const records = read();
    // Exact-body idempotency is independent of the submitted CAS position.
    if (records.some((r) => bytesEqual(r, record))) return;
    if (records.length !== expected.length || !checkpoint(records).head.equals(expected.head))
      return;
    const base = verifyCurrent(records);
    const nextTip: LedgerTip = { head: hashRecordBytes(record), length: records.length + 1 };
    cachedView = ok(extendLedger(base, [record], nextTip));
    db.prepare('INSERT INTO records VALUES(?, ?)').run(records.length, record);
  });
  return {
    db,
    read,
    append: (record: Uint8Array) => append.immediate(checkpoint(read()), record),
    service: LedgerLog.of({
      read: () =>
        Effect.sync(() => {
          const records = read();
          return { records, checkpoint: checkpoint(records) };
        }),
      appendCas: (_anchor, expected, record) =>
        Effect.try({
          try: () => append.immediate(expected, record),
          catch: () => new LedgerLogError(),
        }),
    }),
  };
}

export {
  submissionLayer,
  submitRecord,
  resumeSubmission,
  acknowledgeSubmission,
} from '../../src/internal/testing/submission';

/** The exact possession evidence `selfAdmission()` names by digest. */
export function selfAdmissionEvidence() {
  return deviceEvidence(keys(2), {
    genesis: anchor.toBytes(),
    membershipId: filled(10, 16),
    kind: 'personal',
  }).evidence;
}
export function selfAdmission() {
  const target = keys(2);
  return signed([
    hashRecordBytes(declaration).toBytes(),
    owner.pk,
    admitDeviceOperation(target, {
      genesis: anchor.toBytes(),
      membershipId: filled(10, 16),
      kind: 'personal',
    }),
  ]);
}
