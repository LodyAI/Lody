import { deviceByTransportKey } from '@lody/e2ee-core/protocol';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Data, Effect, Result, type Scope } from 'effect';
import { z } from 'zod';
import {
  genesisCheckpointMatches,
  localE2eeApproverPinsShape,
  LocalE2eePrepareResponseV2Schema,
} from '@lody/shared/e2ee-local-pairing';
import {
  signDeviceCredentialBindingV2,
  verifyDeviceCredentialBindingV2,
} from '@lody/shared/e2ee-device-signature';
import {
  authenticateBackwardChain,
  Bytes,
  decodeRecord,
  deviceIdOf,
  evidenceKeyBundle,
  hashRecordBytes,
  hasVerifiedTip,
  joinAnchorOf,
  possessionDigestOf,
  prepareDeviceAdmission,
  verifyDeviceEvidence,
  verifyLedgerEffect,
  type LedgerView,
} from '@lody/e2ee-core/protocol';
import type { NodeE2eeCustody } from '@lody/e2ee-core/adapters/node-custody';

export class MachinePairingJournalError extends Data.TaggedError('MachinePairingJournalError')<{
  code:
    | 'identity-lost'
    | 'permissions'
    | 'busy'
    | 'conflict'
    | 'corrupt'
    | 'invalid-input'
    | 'not-admitted'
    | 'storage'
    | 'superseded';
  cause?: unknown;
}> {}
const failure = (code: MachinePairingJournalError['code'], cause?: unknown) =>
  new MachinePairingJournalError({ code, ...(cause === undefined ? {} : { cause }) });
const hex = (value: Uint8Array) => Buffer.from(value).toString('hex');
const raw = (value: string) => new Uint8Array(Buffer.from(value, 'hex'));
// Existing INTEGER state; no schema/version migration or original-byte mutation.
const SUPERSEDED_GENERATION = -1;
/** The v2 handoff (formats-v1 §16.2) without its `type`: approver pins, checkpoint and session. */
const ContextSchema = z
  .object({
    version: z.literal(2),
    ...localE2eeApproverPinsShape,
    membershipId: z.string().regex(/^[0-9a-f]{32}$/),
    pairingSessionId: z.string().regex(/^[0-9a-f]{32}$/),
  })
  .strict()
  .refine(genesisCheckpointMatches);
export type MachinePairingContext = z.infer<typeof ContextSchema>;
const MaterialSchema = LocalE2eePrepareResponseV2Schema.omit({
  ok: true,
  type: true,
  machineId: true,
});
export type MachinePairingMaterial = z.infer<typeof MaterialSchema>;
const sql = <A>(work: () => A) =>
  Effect.try({
    try: work,
    catch: (cause) =>
      cause instanceof MachinePairingJournalError
        ? cause
        : cause instanceof SyntaxError ||
            cause instanceof z.ZodError ||
            [11, 26].includes((cause as { errcode?: number })?.errcode ?? -1)
          ? failure('corrupt', cause)
          : failure('storage', cause),
  });
const io = <A>(work: () => Promise<A>) =>
  Effect.tryPromise({
    try: work,
    catch: (cause) =>
      cause instanceof MachinePairingJournalError
        ? cause
        : (cause as NodeJS.ErrnoException)?.code === 'ENOENT'
          ? failure('identity-lost', cause)
          : ['EACCES', 'EPERM'].includes((cause as NodeJS.ErrnoException)?.code ?? '')
            ? failure('permissions', cause)
            : [5, 6].includes((cause as { errcode?: number })?.errcode ?? -1)
              ? failure('busy', cause)
              : [11, 26].includes((cause as { errcode?: number })?.errcode ?? -1)
                ? failure('corrupt', cause)
                : failure('storage', cause),
  });
type Row = {
  context: string;
  material: string | null;
  admission: Uint8Array | null;
  admission_position: number | null;
  creating: number;
};

async function openOwned(path: string) {
  try {
    const file = await open(path, 'wx', 0o600);
    await file.close();
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) throw failure('permissions');
    if (!info.isFile()) throw failure('corrupt');
  } finally {
    await file.close();
  }
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=0');
  } catch (cause) {
    db.close();
    throw cause;
  }
  return db;
}

/** Exclusive per-workspace SQLite mutex; always fails closed on `busy`. */
export const acquirePairingMutex = Effect.fnUntraced(function* (directory: string) {
  const mutex = yield* Effect.acquireRelease(
    io(() => openOwned(join(directory, 'pairing-mutex.sqlite'))),
    (connection) => Effect.sync(() => connection.close())
  );
  yield* Effect.acquireRelease(
    sql(() => {
      try {
        mutex.exec('PRAGMA busy_timeout=500; BEGIN EXCLUSIVE');
      } catch (cause) {
        throw failure('busy', cause);
      }
    }),
    () => sql(() => mutex.exec('ROLLBACK')).pipe(Effect.orDie)
  );
});

/** Unlink a corrupt journal DB while already holding `acquirePairingMutex`. */
export const resetCorruptPairingJournalLocked = (directory: string) =>
  io(async () => {
    for (const suffix of ['', '-wal', '-shm'])
      await rm(join(directory, `pairings.sqlite${suffix}`), { force: true });
  });

/** Open `pairings.sqlite` while already holding `acquirePairingMutex`. */
export const openMachinePairingJournalLocked = Effect.fnUntraced(function* (directory: string) {
  const db = yield* Effect.acquireRelease(
    io(() => openOwned(join(directory, 'pairings.sqlite'))),
    (connection) => Effect.sync(() => connection.close())
  );
  yield* sql(() => {
    const version = db.prepare('PRAGMA user_version').get()?.user_version;
    const id = db.prepare('PRAGMA application_id').get()?.application_id;
    if (version === 0 && id === 0) {
      if (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").get())
        throw failure('corrupt');
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(
          'CREATE TABLE pairings(session TEXT PRIMARY KEY,context TEXT NOT NULL,material TEXT,admission BLOB,admission_position INTEGER,creating INTEGER NOT NULL DEFAULT 0); CREATE TABLE current_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1),session TEXT NOT NULL); PRAGMA user_version=3; PRAGMA application_id=1279602762'
        );
        db.exec('COMMIT');
      } catch (cause) {
        db.exec('ROLLBACK');
        throw cause;
      }
    } else if (version !== 3 || id !== 1279602762) throw failure('corrupt');
    const columns = db.prepare('PRAGMA table_info(pairings)').all() as Array<{ name?: string }>;
    if (!columns.some((col) => col.name === 'admission_position')) {
      db.exec('ALTER TABLE pairings ADD COLUMN admission_position INTEGER');
    }
  });
  const read = (session: string) =>
    db
      .prepare(
        'SELECT context,material,admission,admission_position,creating FROM pairings WHERE session=?'
      )
      .get(session) as Row | undefined;
  const context = (input: MachinePairingContext) => {
    const parsed = ContextSchema.safeParse(input);
    if (!parsed.success) throw failure('invalid-input');
    return parsed.data;
  };
  const load = (input: MachinePairingContext) => {
    const expected = context(input),
      row = read(expected.pairingSessionId);
    if (!row || row.context !== JSON.stringify(expected) || !row.material)
      throw failure('conflict');
    const parsed = MaterialSchema.safeParse(JSON.parse(row.material));
    if (!parsed.success || parsed.data.pairingSessionId !== expected.pairingSessionId)
      throw failure('corrupt');
    return { expected, row, material: parsed.data };
  };
  /** The material's key bundle, once its possess/v3 evidence (formats-v1 §5.3) and its P-384
   * credential binding v2 (§15) both verify for this exact context. */
  const verifyMaterial = Effect.fnUntraced(function* (
    expected: MachinePairingContext,
    material: MachinePairingMaterial
  ) {
    const genesis = Result.getOrThrow(Bytes.genesisHash(raw(expected.genesisHash)));
    const evidence = raw(material.possessionEvidenceHex);
    const keyBundle = evidenceKeyBundle(evidence);
    if (
      material.pairingSessionId !== expected.pairingSessionId ||
      Result.isFailure(keyBundle) ||
      hex(deviceIdOf(keyBundle.success)) !== material.deviceId ||
      Result.isFailure(
        verifyDeviceEvidence(evidence, {
          genesis,
          targetMembershipId: Result.getOrThrow(Bytes.membershipId(raw(expected.membershipId))),
          kind: 'machine',
          machineId: expected.machineId,
          keyBundle: keyBundle.success,
          possessionDigest: possessionDigestOf(evidence),
        })
      )
    )
      return yield* failure('corrupt');
    const bound = yield* verifyDeviceCredentialBindingV2(
      {
        genesis: genesis.toBytes(),
        pairingSessionId: raw(expected.pairingSessionId),
        deviceId: raw(material.deviceId),
        credentialHash: raw(material.credentialHash),
      },
      keyBundle.success.signingPublicKey,
      raw(material.bindingSignature)
    ).pipe(Effect.mapError((cause) => failure('storage', cause)));
    if (!bound) return yield* failure('corrupt');
    return keyBundle.success;
  });
  /** Transport key of a retained material's device, read from its own evidence. */
  const materialTransport = (material: MachinePairingMaterial) => {
    const bundle = evidenceKeyBundle(raw(material.possessionEvidenceHex));
    return Result.isSuccess(bundle) ? hex(bundle.success.transportPublicKey) : null;
  };
  return {
    /** Look up the retained membershipId for a published machine identity. */
    membershipIdForDevice: (genesisHash: string, signingPublicKey: string) =>
      sql(() => {
        const extract = (row: { context?: unknown; material?: unknown } | undefined) => {
          if (!row || typeof row.context !== 'string' || typeof row.material !== 'string')
            return null;
          const ctx = ContextSchema.safeParse(JSON.parse(row.context));
          const mat = MaterialSchema.safeParse(JSON.parse(row.material));
          if (
            ctx.success &&
            mat.success &&
            ctx.data.genesisHash === genesisHash &&
            materialTransport(mat.data) === signingPublicKey
          )
            return ctx.data.membershipId;
          return null;
        };
        const current = db
          .prepare(
            'SELECT p.context, p.material FROM current_identity c JOIN pairings p ON p.session = c.session WHERE c.singleton = 1'
          )
          .get() as { context?: unknown; material?: unknown } | undefined;
        const fromCurrent = extract(current);
        if (fromCurrent) return fromCurrent;
        const rows = db
          .prepare('SELECT context, material FROM pairings WHERE material IS NOT NULL')
          .all() as Array<{ context?: unknown; material?: unknown }>;
        for (const row of rows) {
          const match = extract(row);
          if (match) return match;
        }
        return null;
      }),
    /** Terminal member removal, under this journal's existing cross-process mutex. */
    eraseRemovedMember: () =>
      sql(() => {
        db.exec('BEGIN IMMEDIATE');
        try {
          db.exec('DELETE FROM current_identity; DELETE FROM pairings; COMMIT');
        } catch (cause) {
          db.exec('ROLLBACK');
          throw cause;
        }
      }),
    prepare: Effect.fnUntraced(function* (
      input: MachinePairingContext,
      acquireCustody: Effect.Effect<NodeE2eeCustody, unknown, Scope.Scope>
    ) {
      const expected = yield* sql(() => context(input));
      const original = yield* sql(() => {
        db.exec('BEGIN IMMEDIATE');
        try {
          const old = read(expected.pairingSessionId);
          if (old && old.context !== JSON.stringify(expected)) throw failure('conflict');
          if (old?.creating === SUPERSEDED_GENERATION) throw failure('superseded');
          const pending = db
            .prepare(
              'SELECT session,context FROM pairings WHERE creating=1 AND material IS NULL LIMIT 1'
            )
            .get() as { session: string; context: string } | undefined;
          const takeover = pending !== undefined && pending.session !== expected.pairingSessionId;
          if (takeover) {
            if (old && old.material !== null) throw failure('conflict');
            const prior = ContextSchema.safeParse(JSON.parse(pending.context));
            if (!prior.success) throw failure('corrupt');
            if (
              (
                ['accountId', 'workspaceId', 'machineId', 'genesisHash', 'membershipId'] as const
              ).some((key) => prior.data[key] !== expected[key])
            )
              throw failure('conflict');
          }
          const retained = db
            .prepare(
              'SELECT p.material FROM current_identity c JOIN pairings p ON p.session=c.session WHERE c.singleton=1'
            )
            .get();
          const published = db
            .prepare('SELECT 1 FROM pairings WHERE material IS NOT NULL LIMIT 1')
            .get();
          if ((published && !retained) || (retained && typeof retained.material !== 'string'))
            throw failure('corrupt');
          db.prepare('INSERT OR IGNORE INTO pairings(session,context) VALUES(?,?)').run(
            expected.pairingSessionId,
            JSON.stringify(expected)
          );
          if (takeover) {
            // The mutex excludes other owners. Atomically fence the old attempt
            // before this session resumes the same idempotent custody originals.
            db.prepare(
              'UPDATE pairings SET creating=? WHERE session=? AND creating=1 AND material IS NULL'
            ).run(SUPERSEDED_GENERATION, pending.session);
            db.prepare('UPDATE pairings SET creating=1 WHERE session=? AND material IS NULL').run(
              expected.pairingSessionId
            );
            if (
              read(pending.session)?.creating !== SUPERSEDED_GENERATION ||
              read(expected.pairingSessionId)?.creating !== 1
            )
              throw failure('corrupt');
          }
          db.exec('COMMIT');
          return {
            retained,
            sameSession: old?.material !== null && old?.material !== undefined,
            creating: takeover || (old?.creating === 1 && old.material === null),
          };
        } catch (cause) {
          try {
            db.exec('ROLLBACK');
          } catch (cleanup) {
            throw failure(
              'storage',
              new AggregateError([cause, cleanup], 'pairing takeover and rollback failed')
            );
          }
          throw cause;
        }
      });
      const genesis = Result.getOrThrow(Bytes.genesisHash(raw(expected.genesisHash)));
      let missing = false;
      if (original.retained || original.creating) {
        const found = yield* Effect.result(
          io(async () => {
            const file = await open(
              join(directory, 'custody', `${expected.genesisHash}.machine.device`),
              constants.O_RDONLY | constants.O_NOFOLLOW
            );
            await file.close();
          })
        );
        if (Result.isFailure(found)) {
          const cause = found.failure.cause as NodeJS.ErrnoException | undefined;
          if (cause?.code !== 'ENOENT' || original.sameSession) return yield* found.failure;
          missing = true;
        }
      }
      if (missing && original.creating) {
        // Node custody names each credential by its device's deviceId, which the
        // published material carries.
        const published = yield* sql(() =>
          db
            .prepare('SELECT material FROM pairings WHERE material IS NOT NULL')
            .all()
            .map((row) => MaterialSchema.parse(JSON.parse(String(row.material))).deviceId)
        );
        const names = yield* io(async () => {
          try {
            return await readdir(join(directory, 'custody'));
          } catch (cause) {
            if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw cause;
          }
        });
        const scopedName = (key: string) =>
          `device-credential-${expected.genesisHash}-${key}.sealed`;
        const publishedNames = new Set(published.map(scopedName));
        // Old published credentials survive deliberate replacement. Only a
        // credential outside that history belongs to the unfinished generation.
        if (
          names.some(
            (name) =>
              name.startsWith(`device-credential-${expected.genesisHash}-`) &&
              name.endsWith('.sealed') &&
              !publishedNames.has(name)
          )
        )
          return yield* failure('conflict');
      }
      const reopen = Boolean(original.retained && !missing && !original.creating);
      if (!reopen) {
        // Persist generation ownership BEFORE custody can publish any replacement
        // original. Retrying this session uses core's idempotent creation, even
        // if the device/credential was retained before material publication failed.
        yield* sql(() => {
          const pending = db
            .prepare('SELECT session FROM pairings WHERE creating=1 AND material IS NULL LIMIT 1')
            .get();
          if (
            read(expected.pairingSessionId)?.creating === SUPERSEDED_GENERATION ||
            (pending && pending.session !== expected.pairingSessionId)
          )
            throw failure('conflict');
          db.prepare('UPDATE pairings SET creating=1 WHERE session=? AND material IS NULL').run(
            expected.pairingSessionId
          );
          const actual = read(expected.pairingSessionId);
          if (!actual || actual.creating !== 1 || actual.context !== JSON.stringify(expected))
            throw failure('corrupt');
        });
      }
      const custody = yield* acquireCustody;
      const device = yield* reopen ? custody.openDevice(genesis) : custody.createDevice(genesis);
      const credential = yield* reopen
        ? custody.deviceCredential(genesis, device.deviceId).pipe(
            Effect.map((value) => ({
              credentialHash: createHash('sha256').update(raw(value)).digest('hex'),
            }))
          )
        : custody.prepareDeviceCredential(genesis, device.deviceId);
      if (reopen) {
        const prior = yield* sql(() =>
          MaterialSchema.parse(JSON.parse(String(original.retained?.material)))
        );
        if (
          prior.deviceId !== hex(device.deviceId) ||
          prior.credentialHash !== credential.credentialHash
        )
          return yield* failure('corrupt');
      }
      const existing = yield* sql(() => read(expected.pairingSessionId));
      if (!existing?.material) {
        const admission = yield* prepareDeviceAdmission({
          genesis,
          membershipId: Result.getOrThrow(Bytes.membershipId(raw(expected.membershipId))),
          kind: 'machine',
          machineId: expected.machineId,
          signer: device.ledgerSigner,
        });
        const binding = yield* signDeviceCredentialBindingV2(
          {
            genesis: genesis.toBytes(),
            pairingSessionId: raw(expected.pairingSessionId),
            credentialHash: raw(credential.credentialHash),
          },
          device.ledgerSigner
        ).pipe(Effect.mapError((cause) => failure('storage', cause)));
        const material: MachinePairingMaterial = {
          version: 2,
          pairingSessionId: expected.pairingSessionId,
          deviceId: hex(device.deviceId),
          possessionEvidenceHex: hex(admission.evidence),
          credentialHash: credential.credentialHash,
          bindingSignature: hex(binding),
          protection: custody.protection,
        };
        yield* sql(() => {
          db.exec('BEGIN IMMEDIATE');
          try {
            const pending = db
              .prepare('SELECT session FROM pairings WHERE creating=1 AND material IS NULL LIMIT 1')
              .get();
            if (
              read(expected.pairingSessionId)?.creating === SUPERSEDED_GENERATION ||
              (pending && pending.session !== expected.pairingSessionId)
            )
              throw failure('conflict');
            const encoded = JSON.stringify(material);
            db.prepare('UPDATE pairings SET material=? WHERE session=? AND material IS NULL').run(
              encoded,
              expected.pairingSessionId
            );
            db.prepare(
              'INSERT INTO current_identity(singleton,session) VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET session=excluded.session'
            ).run(expected.pairingSessionId);
            const current = db
              .prepare('SELECT session FROM current_identity WHERE singleton=1')
              .get();
            if (
              read(expected.pairingSessionId)?.material !== encoded ||
              current?.session !== expected.pairingSessionId
            )
              throw failure('corrupt');
            db.exec('COMMIT');
          } catch (cause) {
            try {
              db.exec('ROLLBACK');
            } catch (cleanup) {
              throw failure(
                'storage',
                new AggregateError([cause, cleanup], 'pairing publication and rollback failed')
              );
            }
            throw cause;
          }
        });
      }
      const { material } = yield* sql(() => load(expected));
      const bundle = yield* verifyMaterial(expected, material);
      if (
        material.deviceId !== hex(device.deviceId) ||
        hex(bundle.transportPublicKey) !== hex(device.publicKey.toBytes()) ||
        hex(bundle.encryptionPublicKey) !== hex(device.enc.toBytes()) ||
        material.credentialHash !== credential.credentialHash
      )
        return yield* failure('corrupt');
      return material;
    }),
    /** Read the current published context pinned by the OS-user socket before
     * any Fleet ownership change. Historical originals remain internal evidence. */
    retained: (sessionId: string) =>
      sql(() => {
        const row = read(sessionId);
        const current = db.prepare('SELECT session FROM current_identity WHERE singleton=1').get();
        if (!row || current?.session !== sessionId) throw failure('conflict');
        const loaded = load(context(ContextSchema.parse(JSON.parse(row.context))));
        const sameDeviceRows = db
          .prepare(
            'SELECT context,material FROM pairings WHERE material IS NOT NULL ORDER BY rowid ASC'
          )
          .all() as Array<{ context: string; material: string }>;
        let anchor = {
          checkpointPosition: loaded.expected.checkpointPosition,
          checkpointHash: loaded.expected.checkpointHash,
        };
        for (const priorRow of sameDeviceRows) {
          const priorMaterial = MaterialSchema.parse(JSON.parse(priorRow.material));
          if (priorMaterial.deviceId !== loaded.material.deviceId) continue;
          const priorContext = context(ContextSchema.parse(JSON.parse(priorRow.context)));
          if (
            priorContext.genesisHash === loaded.expected.genesisHash &&
            priorContext.workspaceId === loaded.expected.workspaceId
          ) {
            anchor = {
              checkpointPosition: priorContext.checkpointPosition,
              checkpointHash: priorContext.checkpointHash,
            };
            break;
          }
        }
        const admissionHash =
          loaded.row.admission instanceof Uint8Array
            ? hex(hashRecordBytes(loaded.row.admission).toBytes())
            : null;
        const admissionPosition =
          typeof loaded.row.admission_position === 'number' &&
          Number.isSafeInteger(loaded.row.admission_position) &&
          loaded.row.admission_position >= 0
            ? loaded.row.admission_position
            : null;
        return { ...loaded, anchor, admissionHash, admissionPosition };
      }),
    /** Core already authenticated these original records. Success additionally
     * requires a retained original admission, the approving device's current same-member
     * personal authority with the P-384 key the handoff pinned, and the pinned checkpoint
     * in this history. A later local approver never replaces the original signer. */
    confirm: Effect.fnUntraced(function* (
      input: MachinePairingContext,
      view: LedgerView,
      recordsOrAdmission:
        | readonly Uint8Array[]
        | { readonly admissionRecord: Uint8Array | null; readonly position: number | null }
    ) {
      const { expected, material } = yield* sql(() => load(input));
      const bundle = yield* verifyMaterial(expected, material);
      const viewAnchor = yield* Effect.fromResult(joinAnchorOf(view));
      let audited: LedgerView;
      let candidateRecords: readonly Uint8Array[];
      let recordBasePosition = 0;
      if (Array.isArray(recordsOrAdmission)) {
        const records = recordsOrAdmission as readonly Uint8Array[];
        if (viewAnchor === null && records.length === view.length) {
          audited = yield* verifyLedgerEffect({
            anchor: view.genesis,
            records,
            checkpoint: { head: view.head, length: view.length },
          });
          recordBasePosition = 0;
        } else {
          if (viewAnchor === null) return yield* failure('conflict');
          const anchorPosition = viewAnchor.position + 1;
          if (records.length !== view.length - anchorPosition) return yield* failure('conflict');
          yield* Effect.fromResult(authenticateBackwardChain(records, view.head));
          const anchorRecordBody = yield* Effect.fromResult(decodeRecord(records[0]!));
          if (
            anchorRecordBody.body.type !== 'ordinary' ||
            anchorRecordBody.body.operation.type !== 'checkpoint' ||
            anchorRecordBody.body.operation.parentPosition !== viewAnchor.position ||
            !anchorRecordBody.body.previousHash.equals(viewAnchor.head) ||
            !anchorRecordBody.body.operation.stateDigest.equals(viewAnchor.stateDigest)
          ) {
            return yield* failure('conflict');
          }
          audited = view;
          recordBasePosition = anchorPosition;
        }
        candidateRecords = records;
      } else {
        const streamed = recordsOrAdmission as {
          readonly admissionRecord: Uint8Array | null;
          readonly position: number | null;
        };
        if (!streamed.admissionRecord || streamed.position === null) {
          return yield* failure('not-admitted');
        }
        const admittedOnChain = Result.getOrElse(
          hasVerifiedTip(view, {
            head: hashRecordBytes(streamed.admissionRecord),
            length: streamed.position + 1,
          }),
          () => false
        );
        if (!admittedOnChain) return yield* failure('conflict');
        audited = view;
        candidateRecords = [streamed.admissionRecord];
        recordBasePosition = streamed.position;
      }
      const preparations = yield* sql(
        () =>
          db
            .prepare(
              'SELECT session,context,material,admission FROM pairings WHERE material IS NOT NULL'
            )
            .all() as Array<{
            session: string;
            context: string;
            material: string;
            admission: Uint8Array | null;
          }>
      );
      const verified: Array<{
        prior: MachinePairingContext;
        material: MachinePairingMaterial;
        admission: Uint8Array | null;
      }> = [];
      for (const original of preparations) {
        const parsedRow = yield* Effect.result(
          Effect.gen(function* () {
            const prior = yield* sql(() =>
              context(ContextSchema.parse(JSON.parse(original.context)))
            );
            const retained = yield* sql(() => MaterialSchema.parse(JSON.parse(original.material)));
            yield* verifyMaterial(prior, retained);
            return { prior, material: retained, admission: original.admission };
          })
        );
        if (Result.isFailure(parsedRow)) {
          if (original.session === expected.pairingSessionId) {
            return yield* parsedRow.failure;
          }
          continue;
        }
        verified.push(parsedRow.success);
      }
      yield* sql(() => {
        const { row } = load(input);
        if (hex(view.genesis.toBytes()) !== expected.genesisHash) throw failure('conflict');
        const current = db.prepare('SELECT session FROM current_identity WHERE singleton=1').get();
        if (current?.session !== expected.pairingSessionId) throw failure('conflict');
        const state = audited.inspectState(),
          own = deviceByTransportKey(state, bundle.transportPublicKey),
          approver = [...state.devices.values()].find(
            (device) => hex(device.deviceId.toBytes()) === expected.approverDeviceId
          );
        if (
          !approver ||
          approver.kind !== 'personal' ||
          hex(approver.membershipId.toBytes()) !== expected.membershipId ||
          hex(approver.keyBundle.signingPublicKey) !== expected.approverSigningPublicKey
        )
          throw failure('not-admitted');
        const checkpointHeld =
          expected.checkpointPosition === 0
            ? expected.checkpointHash === expected.genesisHash
            : expected.checkpointPosition < audited.length &&
              Result.getOrElse(
                hasVerifiedTip(audited, {
                  head: Result.getOrThrow(Bytes.recordHash(raw(expected.checkpointHash))),
                  length: expected.checkpointPosition + 1,
                }),
                () => false
              );
        if (!checkpointHeld) throw failure('conflict');
        if (
          !own ||
          own.kind !== 'machine' ||
          own.machineId !== expected.machineId ||
          hex(own.deviceId.toBytes()) !== material.deviceId ||
          hex(own.membershipId.toBytes()) !== expected.membershipId ||
          !state.members.has(expected.membershipId)
        )
          throw failure('not-admitted');
        // An interrupted first activation may be continued by a different active personal
        // device of the same member, but the original admission must still match a retained
        // preparation from its actual signer, including the credential.
        const foundIndex = candidateRecords.findIndex((record) => {
          const body = Result.getOrThrow(decodeRecord(record)).body;
          return (
            body.type === 'ordinary' &&
            body.operation.type === 'admitDevice' &&
            body.operation.kind === 'machine' &&
            body.operation.machineId === expected.machineId &&
            hex(deviceIdOf(body.operation.keyBundle)) === material.deviceId &&
            verified.some(({ prior, material: retained, admission }) => {
              if (
                prior.machineId !== expected.machineId ||
                prior.accountId !== expected.accountId ||
                prior.workspaceId !== expected.workspaceId ||
                prior.genesisHash !== expected.genesisHash ||
                prior.membershipId !== expected.membershipId ||
                hex(body.signer.toBytes()) !== prior.approverDeviceId ||
                // Evidence signatures are randomized, so two sessions of one device carry
                // different evidence bytes; the deviceId commits to every key instead.
                retained.deviceId !== material.deviceId ||
                retained.credentialHash !== material.credentialHash
              )
                return false;
              if (admission && !hashRecordBytes(admission).equals(hashRecordBytes(record)))
                throw failure('conflict');
              return true;
            })
          );
        });
        if (foundIndex < 0) throw failure('not-admitted');
        const found = candidateRecords[foundIndex]!;
        const foundPosition = recordBasePosition + foundIndex;
        if (row.admission && !hashRecordBytes(row.admission).equals(hashRecordBytes(found)))
          throw failure('conflict');
        if (typeof row.admission_position === 'number' && row.admission_position !== foundPosition)
          throw failure('conflict');
        db.prepare(
          'UPDATE pairings SET admission=COALESCE(admission, ?), admission_position=COALESCE(admission_position, ?) WHERE session=?'
        ).run(found, foundPosition, expected.pairingSessionId);
        const actual = read(expected.pairingSessionId);
        if (
          !actual?.admission ||
          !Buffer.from(actual.admission).equals(found) ||
          actual.admission_position !== foundPosition
        )
          throw failure('corrupt');
      });
      return {
        length: audited.length,
        headHash: hex(audited.head.toBytes()),
      };
    }),
  };
});

/** Per-workspace native journal; its separate SQLite mutex protects signing and
 * durable readback, never network I/O. No local operation retires an emitted proof. */
export const openMachinePairingJournal = Effect.fnUntraced(function* (directory: string) {
  yield* acquirePairingMutex(directory);
  return yield* openMachinePairingJournalLocked(directory);
});
