import { Chunk, HashMap, HashSet, Result } from 'effect';
import * as Bytes from '../foundation/bytes';
import { concat } from '../foundation/concat';
import {
  bytesEqual,
  decodeSnapshotCbor,
  encodeSnapshotCbor,
  type CborValue,
} from '../foundation/cbor';
import { keyId } from '../foundation/identifiers';
import { verifySignature } from '../foundation/signature';
import { deviceKeyBundle } from '../crypto/device-keys';
import { LedgerError } from './errors';
import { decodeMachineId, encodeMachineId } from './machine-id';
import { fail } from './records';
import {
  activeDevice,
  hashAt,
  stateGet,
  transportKeyOf,
  type CloudMachineRecord,
  type ComponentKeyDigests,
  type Device,
  type DeviceRecord,
  type EpochHistoryPacket,
  type InternalState,
  type Member,
} from './policy';
import {
  authorizationStateDigest,
  decodeRetainedStateV7,
  decodeSnapshotV7,
  encodeRetainedStateV7,
  encodeSnapshotV7,
  type AuthorizationTables,
  type CloudMachineEntry,
  type DeviceEntry,
  type MembershipEntry,
} from './state-v7';

const domain = (name: string) => new TextEncoder().encode(`lody-e2ee/${name}\0`);
const lift = <A>(r: Result.Result<A, { readonly code: LedgerError['code'] }>) =>
  Result.mapError(r, (e) => new LedgerError({ code: e.code }));
/**
 * Endorsed snapshot envelope version. Until checkpoints replace endorsements,
 * the endorsement wraps a snapshot v7 body (formats-v1 §7.1) and is still
 * signed with the endorser's Ed25519 transport key under `snapshot/v1`.
 */
const SNAPSHOT_ENVELOPE_VERSION = 7;
const array = (v: CborValue | undefined): Result.Result<readonly CborValue[], LedgerError> =>
  Array.isArray(v) ? Result.succeed(v) : fail('canonical');
const uint = (v: CborValue | undefined): Result.Result<number, LedgerError> =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
    ? Result.succeed(v)
    : fail('canonical');
const exact = (v: CborValue | undefined, n: number): Result.Result<Uint8Array, LedgerError> =>
  v instanceof Uint8Array && v.length === n ? Result.succeed(v) : fail('canonical');
const id = (v: { toBytes(): Uint8Array }) => keyId(v.toBytes());
const nibble = (c: number) => (c & 0xf) + (c >> 6) * 9;
const raw = (s: string) => {
  const bytes = new Uint8Array(s.length / 2);
  for (let i = 0; i < bytes.length; i++)
    bytes[i] = (nibble(s.charCodeAt(2 * i)) << 4) | nibble(s.charCodeAt(2 * i + 1));
  return bytes;
};

/** Independent authenticated contact and expected position; never obtained from the snapshot/journal itself. */
export interface SnapshotIdentityPin {
  readonly genesis: Bytes.GenesisHash;
  readonly endorser: Bytes.SigningPublicKey;
  readonly head: Bytes.RecordHash;
  readonly length: number;
  readonly headSignature: Bytes.Signature;
}
/** Externally confirmed qualification of a snapshot endorser (identity, position, role and kind). */
export interface SnapshotTrust extends SnapshotIdentityPin {
  readonly source: 'external-confirmation';
  readonly membershipId: Bytes.MembershipId;
  readonly role: 'owner' | 'admin';
  readonly kind: 'personal';
  /** Optional additional pin of externally confirmed complete state, not a substitute for role facts. */
  readonly stateDigest?: Bytes.RecordHash;
}
function safely<A>(work: () => Result.Result<A, LedgerError>): Result.Result<A, LedgerError> {
  return Result.try({
    try: () => Result.getOrThrow(work()),
    catch: (error) =>
      error instanceof LedgerError ? error : new LedgerError({ code: 'canonical' }),
  });
}
function ownedPin(pin: SnapshotIdentityPin) {
  return safely(() =>
    Result.gen(function* () {
      const length = pin.length;
      if (!Number.isSafeInteger(length) || length < 1) return yield* fail('oversize');
      return Object.freeze({
        genesis: yield* lift(Bytes.genesisHash(pin.genesis.toBytes())),
        endorser: yield* lift(Bytes.signingPublicKey(pin.endorser.toBytes())),
        head: yield* lift(Bytes.recordHash(pin.head.toBytes())),
        length,
        headSignature: yield* lift(Bytes.signature(pin.headSignature.toBytes())),
      });
    })
  );
}
/** Bytes a manager signs to endorse a snapshot: body, snapshot signing bytes and head attestation. */
export interface SnapshotProposal {
  readonly bodyBytes: Uint8Array;
  readonly signingBytes: Uint8Array;
  readonly headAttestationSigningBytes: Uint8Array;
}
/** Out-of-band comparison tuple: workspace, head, length, state digest and the note's signer. */
export interface ComparisonNote {
  readonly genesis: Bytes.GenesisHash;
  readonly head: Bytes.RecordHash;
  readonly length: number;
  readonly stateDigest: Bytes.RecordHash;
  readonly noteSigner: Bytes.SigningPublicKey;
}
/** Result of comparing two notes: same, conflict, pending sync or different workspace. */
export type Comparison =
  | { readonly kind: 'different-org' }
  | { readonly kind: 'pending-sync'; readonly localLength: number; readonly remoteLength: number }
  | {
      readonly kind: 'conflict';
      readonly length: number;
      readonly localDigest: Bytes.RecordHash;
      readonly remoteDigest: Bytes.RecordHash;
    }
  | {
      readonly kind: 'agree';
      readonly length: number;
      readonly stateDigest: Bytes.RecordHash;
      readonly independent: boolean;
      readonly confirmationSource?: 'manual' | 'authenticated-channel';
    };
/** Exact bytes an endorser signs for a snapshot body. */
export const snapshotSigningBytes = (body: Uint8Array) => concat([domain('snapshot/v1'), body]);
/** Exact bytes an endorser signs to attest a head. */
export const headAttestationSigningBytes = (genesis: Bytes.GenesisHash, head: Bytes.RecordHash) =>
  concat([domain('head-attest/v1'), genesis.toBytes(), head.toBytes()]);

const ROLE_OF: Readonly<Record<Member['role'], MembershipEntry['role']>> = {
  owner: 'owner',
  admin: 'admin',
  member: 'member',
  guest: 'guest',
};
/** The canonical authorization tables of a state (formats-v1 §6.2, §7.1). */
export function tablesOf(s: InternalState): Result.Result<AuthorizationTables, LedgerError> {
  return Result.gen(function* () {
    const memberships: MembershipEntry[] = [];
    for (const [key, userId] of s.membershipUsers) {
      const member = stateGet(s.members, key);
      memberships.push({
        membershipId: raw(key),
        userId: userId.toBytes(),
        role: member ? ROLE_OF[member.role] : 'removed',
      });
    }
    const devices: DeviceEntry[] = [];
    for (const [key, row] of s.deviceHistory) {
      const active = activeDevice(s, key);
      const machine =
        row.kind === 'machine'
          ? {
              generationId: (row.generationId ?? row.deviceId).toBytes(),
              machineId: yield* encodeMachineId(row.machineId),
            }
          : undefined;
      devices.push({
        deviceId: row.deviceId.toBytes(),
        membershipId: row.membershipId.toBytes(),
        kind: row.kind,
        active: !!active,
        mlDsaKeyDigest: row.digests.mlDsa.toBytes(),
        controlP384KeyDigest: row.digests.controlP384.toBytes(),
        signingP384KeyDigest: row.digests.signingP384.toBytes(),
        encryptionKeyDigest: row.digests.encryption.toBytes(),
        transportKeyDigest: row.digests.transport.toBytes(),
        machine,
        signingPublicKey: row.signingPublicKey,
        ...(active
          ? {
              controlPublicKey: active.keyBundle.controlPublicKey,
              encryptionPublicKey: active.keyBundle.encryptionPublicKey,
              transportPublicKey: active.keyBundle.transportPublicKey,
            }
          : {}),
      });
    }
    const closedJoins = [...s.closedJoins].map((join) => {
      const [device, request] = join.split(':');
      return { deviceId: raw(device!), requestId: raw(request!) };
    });
    const cloudMachines: CloudMachineEntry[] = [];
    for (const [, row] of s.cloudMachines)
      cloudMachines.push({
        cloudDeviceId: row.cloudDeviceId.toBytes(),
        active: row.active,
        generationId: row.generationId.toBytes(),
        machineId: yield* encodeMachineId(row.machineId),
        mlDsaKeyDigest: row.digests.mlDsa.toBytes(),
        controlP384KeyDigest: row.digests.controlP384.toBytes(),
        signingP384KeyDigest: row.digests.signingP384.toBytes(),
        encryptionKeyDigest: row.digests.encryption.toBytes(),
        transportKeyDigest: row.digests.transport.toBytes(),
        signingPublicKey: row.signingPublicKey,
        ...(row.keyBundle
          ? {
              controlPublicKey: row.keyBundle.controlPublicKey,
              encryptionPublicKey: row.keyBundle.encryptionPublicKey,
              transportPublicKey: row.keyBundle.transportPublicKey,
            }
          : {}),
      });
    const epochs = [...s.historyPackets].map(([, row]) => ({
      epoch: row.epoch,
      commitment: row.commitment.toBytes(),
      ...(row.epoch === 0 ? {} : { packet: row.packet }),
      ...(row.baseEpoch !== undefined ? { baseEpoch: row.baseEpoch } : {}),
    }));
    return {
      genesis: s.genesis.toBytes(),
      position: s.hashesOffset + s.hashes.length - 1,
      head: hashAt(s, s.hashes.length - 1)!.toBytes(),
      rotationRequired: s.epoch.rotationRequired,
      capabilities: [...s.capabilities].sort((a, b) => a - b),
      memberships,
      devices,
      closedJoins,
      epochs,
      cloudMachines,
    };
  });
}
/** Canonical authorization-state digest (formats-v1 §6.3) of a state at its own head. */
export function stateDigestOf(s: InternalState): Result.Result<Bytes.RecordHash, LedgerError> {
  return Result.gen(function* () {
    const digest = yield* authorizationStateDigest(yield* tablesOf(s));
    return yield* lift(Bytes.recordHash(digest.stateDigest));
  });
}
/** The digest a checkpoint after this state's head must carry (formats-v1 §4.7). */
export function checkpointStateDigest(
  s: InternalState
): Result.Result<Bytes.StateDigest, LedgerError> {
  return Result.flatMap(stateDigestOf(s), (digest) => lift(Bytes.stateDigest(digest.toBytes())));
}

/** Rebuilds private replay state from verified tables; the caller sets hashes and provenance. */
function stateFromTables(
  tables: AuthorizationTables,
  genesis: Bytes.GenesisHash,
  verification: InternalState['verification']
): Result.Result<InternalState, LedgerError> {
  return Result.gen(function* () {
    let members = HashMap.empty<string, Member>(),
      membershipUsers = HashMap.empty<string, Bytes.UserId>(),
      memberUsers = HashSet.empty<string>();
    let owner: Bytes.MembershipId | undefined;
    for (const row of tables.memberships) {
      const membershipId = yield* lift(Bytes.membershipId(row.membershipId));
      const userId = yield* lift(Bytes.userId(row.userId));
      membershipUsers = HashMap.set(membershipUsers, id(membershipId), userId);
      if (row.role === 'removed') continue;
      members = HashMap.set(members, id(membershipId), Object.freeze({ userId, role: row.role }));
      memberUsers = HashSet.add(memberUsers, id(userId));
      if (row.role === 'owner') owner = membershipId;
    }
    if (!owner) return yield* fail('canonical');
    let deviceHistory = HashMap.empty<string, DeviceRecord>(),
      transportIndex = HashMap.empty<string, string>(),
      usedComponentKeys = HashSet.empty<string>(),
      devices = HashMap.empty<string, Device>(),
      activeDeviceIds = HashMap.empty<string, string>(),
      machineDevices = HashMap.empty<string, string>();
    for (const row of tables.devices) {
      const deviceId = yield* lift(Bytes.deviceId(row.deviceId));
      const membershipId = yield* lift(Bytes.membershipId(row.membershipId));
      const digests: ComponentKeyDigests = Object.freeze({
        mlDsa: yield* lift(Bytes.recordHash(row.mlDsaKeyDigest)),
        controlP384: yield* lift(Bytes.recordHash(row.controlP384KeyDigest)),
        signingP384: yield* lift(Bytes.recordHash(row.signingP384KeyDigest)),
        encryption: yield* lift(Bytes.recordHash(row.encryptionKeyDigest)),
        transport: yield* lift(Bytes.recordHash(row.transportKeyDigest)),
      });
      const machine = row.machine
        ? {
            machineId: yield* decodeMachineId(row.machine.machineId),
            generationId: yield* lift(Bytes.deviceId(row.machine.generationId)),
          }
        : undefined;
      let transportPublicKey: Bytes.SigningPublicKey | undefined;
      if (row.active) {
        const bundle = yield* lift(
          deviceKeyBundle({
            controlPublicKey: row.controlPublicKey,
            signingPublicKey: row.signingPublicKey,
            encryptionPublicKey: row.encryptionPublicKey,
            transportPublicKey: row.transportPublicKey,
          })
        );
        transportPublicKey = transportKeyOf(bundle);
        const transport = keyId(bundle.transportPublicKey);
        devices = HashMap.set(
          devices,
          transport,
          Object.freeze({
            deviceId,
            keyBundle: bundle,
            membershipId,
            kind: row.kind,
            encryptionPublicKey: yield* lift(Bytes.encryptionPublicKey(bundle.encryptionPublicKey)),
            ...(machine ? { machineId: machine.machineId } : {}),
          })
        );
        activeDeviceIds = HashMap.set(activeDeviceIds, id(deviceId), transport);
        if (machine) machineDevices = HashMap.set(machineDevices, machine.machineId, id(deviceId));
      }
      deviceHistory = HashMap.set(
        deviceHistory,
        id(deviceId),
        Object.freeze({
          deviceId,
          kind: row.kind,
          ...(machine ?? {}),
          membershipId,
          digests,
          signingPublicKey: new Uint8Array(row.signingPublicKey),
          ...(transportPublicKey ? { transportPublicKey } : {}),
        })
      );
      transportIndex = HashMap.set(transportIndex, id(digests.transport), id(deviceId));
      usedComponentKeys = HashSet.union(
        usedComponentKeys,
        HashSet.fromIterable([
          'mldsa:' + id(digests.mlDsa),
          'p384:' + id(digests.controlP384),
          'p384:' + id(digests.signingP384),
          'xwing:' + id(digests.encryption),
          'transport:' + id(digests.transport),
        ])
      );
    }
    let cloudMachines = HashMap.empty<string, CloudMachineRecord>(),
      cloudMachineIds = HashMap.empty<string, string>();
    for (const row of tables.cloudMachines ?? []) {
      const cloudDeviceId = yield* lift(Bytes.deviceId(row.cloudDeviceId));
      const machineId = yield* decodeMachineId(row.machineId);
      const digests: ComponentKeyDigests = Object.freeze({
        mlDsa: yield* lift(Bytes.recordHash(row.mlDsaKeyDigest)),
        controlP384: yield* lift(Bytes.recordHash(row.controlP384KeyDigest)),
        signingP384: yield* lift(Bytes.recordHash(row.signingP384KeyDigest)),
        encryption: yield* lift(Bytes.recordHash(row.encryptionKeyDigest)),
        transport: yield* lift(Bytes.recordHash(row.transportKeyDigest)),
      });
      const keyBundle = row.active
        ? yield* lift(
            deviceKeyBundle({
              controlPublicKey: row.controlPublicKey,
              signingPublicKey: row.signingPublicKey,
              encryptionPublicKey: row.encryptionPublicKey,
              transportPublicKey: row.transportPublicKey,
            })
          )
        : undefined;
      cloudMachines = HashMap.set(
        cloudMachines,
        id(cloudDeviceId),
        Object.freeze({
          cloudDeviceId,
          active: row.active,
          generationId: yield* lift(Bytes.deviceId(row.generationId)),
          machineId,
          digests,
          signingPublicKey: new Uint8Array(row.signingPublicKey),
          ...(keyBundle ? { keyBundle } : {}),
        })
      );
      if (row.active) cloudMachineIds = HashMap.set(cloudMachineIds, machineId, id(cloudDeviceId));
      usedComponentKeys = HashSet.union(
        usedComponentKeys,
        HashSet.fromIterable([
          'mldsa:' + id(digests.mlDsa),
          'p384:' + id(digests.controlP384),
          'p384:' + id(digests.signingP384),
          'xwing:' + id(digests.encryption),
          'transport:' + id(digests.transport),
        ])
      );
    }
    let historyPackets = HashMap.empty<number, EpochHistoryPacket>(),
      usedCommitments = HashSet.empty<string>();
    let current: EpochHistoryPacket | undefined;
    for (const row of tables.epochs) {
      const commitment = yield* lift(Bytes.epochCommitment(row.commitment));
      const packet: EpochHistoryPacket = Object.freeze({
        epoch: row.epoch,
        ...(row.baseEpoch !== undefined ? { baseEpoch: row.baseEpoch } : {}),
        commitment,
        packet: new Uint8Array(row.packet ?? new Uint8Array()),
      });
      historyPackets = HashMap.set(historyPackets, row.epoch, packet);
      usedCommitments = HashSet.add(usedCommitments, id(commitment));
      if (!current || row.epoch > current.epoch) current = packet;
    }
    if (!current) return yield* fail('canonical');
    return {
      historyPackets,
      genesis,
      owner,
      capabilities: HashSet.fromIterable(tables.capabilities),
      members,
      devices,
      activeDeviceIds,
      machineDevices,
      epoch: Object.freeze({
        number: current.epoch,
        keyCommitment: current.commitment,
        rotationRequired: tables.rotationRequired,
      }),
      membershipUsers,
      deviceHistory,
      cloudMachines,
      cloudMachineIds,
      transportIndex,
      usedComponentKeys,
      memberUsers,
      closedJoins: HashSet.fromIterable(
        tables.closedJoins.map((row) => `${keyId(row.deviceId)}:${keyId(row.requestId)}`)
      ),
      usedCommitments,
      hashes: Chunk.empty(),
      hashesOffset: 0,
      verification,
    };
  });
}

function eligible(s: InternalState, signer: Bytes.SigningPublicKey) {
  const device = stateGet(s.devices, id(signer));
  const member = device && stateGet(s.members, id(device.membershipId));
  return device?.kind === 'personal' && (member?.role === 'owner' || member?.role === 'admin');
}
export function proposalOf(
  s: InternalState,
  signer: Bytes.SigningPublicKey
): Result.Result<SnapshotProposal, LedgerError> {
  return Result.gen(function* () {
    if (!eligible(s, signer)) return yield* fail('unauthorized');
    const head = hashAt(s, s.hashes.length - 1)!;
    const snapshot = yield* encodeSnapshotV7(yield* tablesOf(s));
    const bodyBytes = yield* lift(
      encodeSnapshotCbor([
        SNAPSHOT_ENVELOPE_VERSION,
        s.genesis.toBytes(),
        s.hashesOffset + s.hashes.length,
        head.toBytes(),
        signer.toBytes(),
        snapshot,
      ])
    );
    return {
      bodyBytes,
      signingBytes: snapshotSigningBytes(bodyBytes),
      headAttestationSigningBytes: headAttestationSigningBytes(s.genesis, head),
    };
  });
}
export function noteOf(
  s: InternalState,
  signer: Bytes.SigningPublicKey
): Result.Result<ComparisonNote, LedgerError> {
  return Result.gen(function* () {
    const device = stateGet(s.devices, id(signer));
    if (!device || device.kind !== 'personal') return yield* fail('unauthorized');
    return Object.freeze({
      genesis: s.genesis,
      head: hashAt(s, s.hashes.length - 1)!,
      length: s.hashesOffset + s.hashes.length,
      stateDigest: yield* stateDigestOf(s),
      noteSigner: signer,
    });
  });
}
/** Packaging bytes does not establish endorsement or author authority. */
export function encodeSignedSnapshot(
  bodyBytes: Uint8Array,
  signature: Bytes.Signature
): Result.Result<Uint8Array, LedgerError> {
  return Result.gen(function* () {
    const body = yield* lift(decodeSnapshotCbor(bodyBytes));
    const sig = yield* lift(Bytes.signature(signature.toBytes()));
    return yield* lift(encodeSnapshotCbor([body, sig.toBytes()]));
  });
}
/** A party's own retained state bytes (retained state v7) and the canonical state digest. */
export function encodeRetainedState(
  s: InternalState,
  budget?: number
): Result.Result<{ bytes: Uint8Array; stateDigest: Bytes.RecordHash }, LedgerError> {
  return Result.gen(function* () {
    const origin = s.verification === 'endorsed-snapshot' ? s.origin : undefined;
    if (s.verification === 'endorsed-snapshot' && !origin) return yield* fail('canonical');
    if (budget !== undefined) {
      if (!Number.isSafeInteger(budget) || budget < 0) return yield* fail('oversize');
      let lowerBound =
        64 +
        s.hashes.length * 32 +
        HashMap.size(s.membershipUsers) * 65 +
        HashMap.size(s.deviceHistory) * 265 +
        HashSet.size(s.closedJoins) * 64 +
        HashMap.size(s.historyPackets) * 32 +
        HashMap.size(s.cloudMachines) * 193;
      if (lowerBound > budget) return yield* fail('oversize');
      if (s.epochPublications) {
        for (const [, record] of s.epochPublications) {
          lowerBound += 6 + record.length;
          if (lowerBound > budget) return yield* fail('oversize');
        }
      }
    }
    const bytes = yield* encodeRetainedStateV7(
      {
        tables: yield* tablesOf(s),
        source: origin
          ? {
              kind: 'checkpoint-join',
              anchorPosition: origin.position,
              anchorHead: origin.head.toBytes(),
              anchorStateDigest: origin.stateDigest.toBytes(),
            }
          : { kind: 'full-history' },
        hashesOffset: s.hashesOffset,
        hashes: Array.from(s.hashes, (hash) => hash.toBytes()),
        epochPublications: Array.from(s.epochPublications ?? HashMap.empty<number, Uint8Array>())
          .sort(([a], [b]) => a - b)
          .map(([epoch, record]) => ({ epoch, record })),
      },
      budget
    );
    return { bytes, stateDigest: yield* stateDigestOf(s) };
  });
}
/**
 * Decode only: no signature check. The caller vouches that these are its own
 * exported bytes. A supplied `stateDigest` is recomputed from the decoded
 * tables and must match.
 */
export function decodeRetainedState(
  bytes: Uint8Array,
  expected: {
    readonly genesis: Bytes.GenesisHash;
    readonly head: Bytes.RecordHash;
    readonly length: number;
    readonly stateDigest?: Bytes.RecordHash | undefined;
    readonly budget?: number | undefined;
  }
): Result.Result<InternalState, LedgerError> {
  return safely(() =>
    Result.gen(function* () {
      const genesis = yield* lift(Bytes.genesisHash(expected.genesis.toBytes()));
      const length = expected.length;
      if (!Number.isSafeInteger(length) || length < 1) return yield* fail('checkpoint-mismatch');
      const retained = yield* decodeRetainedStateV7(
        bytes,
        {
          genesis: genesis.toBytes(),
          position: length - 1,
          head: expected.head.toBytes(),
          stateDigest: expected.stateDigest?.toBytes(),
        },
        expected.budget
      );
      const source = retained.source;
      const state = yield* stateFromTables(
        retained.tables,
        genesis,
        source.kind === 'full-history' ? 'full-history' : 'endorsed-snapshot'
      );
      if (source.kind === 'checkpoint-join')
        state.origin = Object.freeze({
          position: source.anchorPosition,
          head: yield* lift(Bytes.recordHash(source.anchorHead)),
          stateDigest: yield* lift(Bytes.recordHash(source.anchorStateDigest)),
        });
      state.hashesOffset = retained.hashesOffset;
      state.hashes = Chunk.fromIterable(
        retained.hashes.map((hash) => Result.getOrThrow(Bytes.recordHash(hash)))
      );
      let records = HashMap.empty<number, Uint8Array>();
      for (const row of retained.epochPublications)
        records = HashMap.set(records, row.epoch, new Uint8Array(row.record));
      state.epochPublications = records;
      return state;
    })
  );
}
/** Internal parser only. Authority creation is performed by replay's module-private view factory. */
function claimedSnapshotState(
  inputBytes: Uint8Array,
  trust: SnapshotIdentityPin,
  budget?: number
): Result.Result<InternalState, LedgerError> {
  return Result.gen(function* () {
    // Snapshot/journal metadata cannot replace this independently supplied anchor/contact/position.
    const genesis = yield* lift(Bytes.genesisHash(trust.genesis.toBytes()));
    const signer = yield* lift(Bytes.signingPublicKey(trust.endorser.toBytes()));
    const head = yield* lift(Bytes.recordHash(trust.head.toBytes()));
    const headSig = yield* lift(Bytes.signature(trust.headSignature.toBytes()));
    if (
      !Number.isSafeInteger(trust.length) ||
      trust.length < 1 ||
      trust.length > Number.MAX_SAFE_INTEGER
    )
      return yield* fail('oversize');
    const root = yield* array(yield* lift(decodeSnapshotCbor(inputBytes, budget)));
    if (root.length !== 2) return yield* fail('canonical');
    const body = yield* array(root[0]);
    const envelopeVersion = yield* uint(body[0]);
    if (envelopeVersion > SNAPSHOT_ENVELOPE_VERSION) return yield* fail('upgrade-required');
    if (envelopeVersion !== SNAPSHOT_ENVELOPE_VERSION) return yield* fail('unknown-version');
    if (body.length !== 6) return yield* fail('canonical');
    if (!bytesEqual(yield* exact(body[1], 32), genesis.toBytes()))
      return yield* fail('wrong-anchor');
    if (
      (yield* uint(body[2])) !== trust.length ||
      !bytesEqual(yield* exact(body[3], 32), head.toBytes())
    )
      return yield* fail('checkpoint-mismatch');
    if (!bytesEqual(yield* exact(body[4], 32), signer.toBytes()))
      return yield* fail('unauthorized');
    const sig = yield* exact(root[1], 64);
    const bodyBytes = yield* lift(encodeSnapshotCbor(body));
    yield* lift(
      verifySignature(
        signer.toBytes(),
        headAttestationSigningBytes(genesis, head),
        headSig.toBytes()
      )
    );
    yield* lift(verifySignature(signer.toBytes(), snapshotSigningBytes(bodyBytes), sig));
    if (!(body[5] instanceof Uint8Array)) return yield* fail('canonical');
    const decoded = yield* decodeSnapshotV7(body[5], { budget });
    const tables = decoded.tables;
    if (
      !bytesEqual(tables.genesis, genesis.toBytes()) ||
      tables.position !== trust.length - 1 ||
      !bytesEqual(tables.head, head.toBytes())
    )
      return yield* fail('checkpoint-mismatch');
    const state = yield* stateFromTables(tables, genesis, 'endorsed-snapshot');
    state.hashesOffset = trust.length - 1;
    state.hashes = Chunk.of(head);
    state.origin = Object.freeze({
      position: trust.length - 1,
      head,
      stateDigest: yield* lift(Bytes.recordHash(decoded.stateDigest)),
    });
    if (!eligible(state, signer)) return yield* fail('unauthorized');
    return state;
  });
}
/** External independent role facts are mandatory; no role inference from signed self-claims. */
export function verifiedSnapshotState(
  bytes: Uint8Array,
  trust: SnapshotTrust,
  /** Receiver's download budget in bytes; absent, the held bytes bound decoding. */
  budget?: number
): Result.Result<InternalState, LedgerError> {
  return safely(() =>
    Result.gen(function* () {
      const source = trust.source,
        role = trust.role,
        kind = trust.kind;
      if (
        source !== 'external-confirmation' ||
        kind !== 'personal' ||
        (role !== 'owner' && role !== 'admin')
      )
        return yield* fail('unauthorized');
      const pin = yield* ownedPin(trust),
        membership = yield* lift(Bytes.membershipId(trust.membershipId.toBytes()));
      const digest = trust.stateDigest
        ? yield* lift(Bytes.recordHash(trust.stateDigest.toBytes()))
        : undefined;
      const state = yield* claimedSnapshotState(bytes, pin, budget);
      const device = stateGet(state.devices, id(pin.endorser))!;
      if (
        !device.membershipId.equals(membership) ||
        device.kind !== kind ||
        stateGet(state.members, id(membership))?.role !== role
      )
        return yield* fail('unauthorized');
      if (digest) {
        const note = yield* noteOf(state, pin.endorser);
        if (!note.stateDigest.equals(digest)) return yield* fail('checkpoint-mismatch');
      }
      return state;
    })
  );
}
/** Signature evidence from a snapshot whose endorser is pinned by identity only; carries role claims, not a view. */
export interface SnapshotEvidence {
  readonly stage: 'signature-evidence';
  readonly genesis: Bytes.GenesisHash;
  readonly head: Bytes.RecordHash;
  readonly length: number;
  readonly stateDigest: Bytes.RecordHash;
  readonly claims: {
    readonly endorser: Bytes.SigningPublicKey;
    readonly membershipId: Bytes.MembershipId;
    readonly role: 'owner' | 'admin';
    readonly kind: 'personal';
  };
}
/** Role remains a claim. This result is neither LedgerView nor an authority constructor.
 * `budget` bounds the snapshot bytes as in `verifyLedgerSnapshot`. */
export function authenticateLedgerSnapshotEvidence(
  bytes: Uint8Array,
  pin: SnapshotIdentityPin,
  budget?: number
): Result.Result<SnapshotEvidence, LedgerError> {
  return safely(() =>
    Result.gen(function* () {
      const owned = yield* ownedPin(pin),
        state = yield* claimedSnapshotState(bytes, owned, budget),
        note = yield* noteOf(state, owned.endorser);
      const device = stateGet(state.devices, id(owned.endorser))!,
        member = stateGet(state.members, id(device.membershipId))!;
      const role = member.role;
      if (role !== 'owner' && role !== 'admin') return yield* fail('unauthorized');
      return Object.freeze({
        stage: 'signature-evidence' as const,
        genesis: owned.genesis,
        head: owned.head,
        length: owned.length,
        stateDigest: note.stateDigest,
        claims: Object.freeze({
          endorser: owned.endorser,
          membershipId: device.membershipId,
          role,
          kind: 'personal' as const,
        }),
      });
    })
  );
}
function ownedNote(note: ComparisonNote) {
  return Result.try({
    try: () =>
      Result.getOrThrow(
        Result.gen(function* () {
          if (!Number.isSafeInteger(note.length) || note.length < 1)
            return yield* fail('canonical');
          return Object.freeze({
            genesis: yield* lift(Bytes.genesisHash(note.genesis.toBytes())),
            head: yield* lift(Bytes.recordHash(note.head.toBytes())),
            length: note.length,
            stateDigest: yield* lift(Bytes.recordHash(note.stateDigest.toBytes())),
            noteSigner: yield* lift(Bytes.signingPublicKey(note.noteSigner.toBytes())),
          });
        })
      ),
    catch: () => new LedgerError({ code: 'canonical' }),
  });
}
/** Raw comparison has no authentication or independent-confirmation claim. */
export function compareNotes(
  local: ComparisonNote,
  remote: ComparisonNote
): Result.Result<Comparison, LedgerError> {
  return Result.gen(function* () {
    const a = yield* ownedNote(local),
      b = yield* ownedNote(remote);
    if (!a.genesis.equals(b.genesis)) return { kind: 'different-org' as const };
    if (a.length !== b.length)
      return { kind: 'pending-sync' as const, localLength: a.length, remoteLength: b.length };
    if (!a.head.equals(b.head) || !a.stateDigest.equals(b.stateDigest))
      return {
        kind: 'conflict' as const,
        length: a.length,
        localDigest: a.stateDigest,
        remoteDigest: b.stateDigest,
      };
    return {
      kind: 'agree' as const,
      length: a.length,
      stateDigest: a.stateDigest,
      independent: false,
    };
  });
}
/** A comparison tuple obtained independently (manually or over an authenticated channel). */
export interface IndependentConfirmation {
  readonly source: 'manual' | 'authenticated-channel';
  /** Caller-obtained actual tuple from the independently authenticated peer, not copied server JSON. */
  readonly expected: ComparisonNote;
}
/** Confirm the exact independently obtained tuple. This never upgrades ledger authority/history. */
export function confirmIndependentComparison(
  local: ComparisonNote,
  remote: ComparisonNote,
  originalEndorser: Bytes.SigningPublicKey,
  confirmation: IndependentConfirmation
): Result.Result<Comparison, LedgerError> {
  return Result.gen(function* () {
    if (confirmation?.source !== 'manual' && confirmation?.source !== 'authenticated-channel')
      return yield* fail('unauthorized');
    const a = yield* ownedNote(local),
      b = yield* ownedNote(remote),
      expected = yield* ownedNote(confirmation.expected);
    const original = yield* lift(Bytes.signingPublicKey(originalEndorser.toBytes()));
    if (
      !b.genesis.equals(expected.genesis) ||
      !b.head.equals(expected.head) ||
      b.length !== expected.length ||
      !b.stateDigest.equals(expected.stateDigest) ||
      !b.noteSigner.equals(expected.noteSigner)
    )
      return yield* fail('unauthorized');
    const compared = yield* compareNotes(a, b);
    return compared.kind === 'agree'
      ? {
          ...compared,
          independent: !b.noteSigner.equals(original) && !b.noteSigner.equals(a.noteSigner),
          confirmationSource: confirmation.source,
        }
      : compared;
  });
}
