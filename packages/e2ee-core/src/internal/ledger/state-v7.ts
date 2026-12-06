import { sha256 } from '@noble/hashes/sha2.js';
import { Result } from 'effect';
import {
  bytesEqual,
  decodeCbor,
  decodeRetainedCbor,
  decodeSnapshotCbor,
  encodeCbor,
  encodeSnapshotCbor,
  encodeRetainedCbor,
  MAX_RETAINED_STATE_BYTES,
  type CborValue,
} from '../foundation/cbor';
import { keyId } from '../foundation/identifiers';
import { deviceIdOf, deviceKeyBundle } from '../crypto/device-keys';
import { p384PublicKeyValid } from '../crypto/p384';
import { LedgerError, type LedgerErrorCode } from './errors';
import { decodeMachineId } from './machine-id';
import { decodeRecord, INITIAL_CAPABILITIES, isEpochPublication } from './records';

/**
 * Epoch ranges skipped by tag 11 abandonment links: inclusive `[start, end]`,
 * ascending and disjoint. Replay and every v7 decoder build it the same way, so
 * a snapshot or retained state accepts exactly the back-links replay accepts.
 */
export type AbandonedEpochRanges = [number, number][];
/** Adds link `baseEpoch -> epoch` (skipping `baseEpoch + 1 .. epoch - 1`); links arrive in ascending `epoch`. */
export function addAbandonmentLink(ranges: AbandonedEpochRanges, baseEpoch: number, epoch: number) {
  let start = baseEpoch + 1,
    end = epoch - 1;
  if (end < start) return;
  while (ranges.length > 0 && ranges[ranges.length - 1]![1] >= start - 1) {
    const last = ranges.pop()!;
    start = Math.min(start, last[0]);
    end = Math.max(end, last[1]);
  }
  ranges.push([start, end]);
}
/** Tag 11 rule: a later link must not choose a base epoch an earlier link abandoned. */
export function epochAbandoned(ranges: AbandonedEpochRanges, epoch: number): boolean {
  let left = 0,
    right = ranges.length;
  while (left < right) {
    const middle = (left + right) >>> 1;
    const [start, end] = ranges[middle]!;
    if (epoch < start) right = middle;
    else if (epoch > end) left = middle + 1;
    else return true;
  }
  return false;
}

/**
 * Canonical authorization state (formats-v1 §6), snapshot v7 with its chunk
 * manifest (§7) and retained local state v7 (§8), over plain data.
 *
 * Everything here is pure and synchronous. Decoding establishes structure and
 * key binding only: it never decides who signed a snapshot or whether its
 * position is authentic. The caller compares the recomputed `stateDigest` with
 * an independently verified checkpoint (or its own retained export).
 */

type Res<A> = Result.Result<A, LedgerError>;
const fail = (code: LedgerErrorCode): Res<never> => Result.fail(new LedgerError({ code }));
const enc = new TextEncoder();
const domain = (name: string) => enc.encode(`lody-e2ee/${name}\0`);
const STATE_DIGEST_DOMAIN = domain('state-digest/v1');
const SNAPSHOT_CHUNK_DOMAIN = domain('snapshot-chunk/v1');
const RECORD_HASH_DOMAIN = domain('rec/v2');
const DEVICE_ID_DOMAIN = domain('device-id/v1');

/** `stateDigestVersion` inside the digest input (§6.3). */
export const STATE_DIGEST_VERSION = 1;
/** `snapshotVersion` of snapshot v7 and its chunk manifest (§7). */
export const SNAPSHOT_VERSION_V7 = 7;
/** `retainedVersion` of retained local state v7 (§8). */
export const RETAINED_VERSION_V7 = 7;
/** Fixed snapshot chunk size (§7.2). */
export const MAX_SNAPSHOT_CHUNK_BYTES = 2_097_152;
/** Workspace-wide active-device cap (§4.5). */
export const MAX_ACTIVE_DEVICES = 4096;
/**
 * Capability codes this module accepts by default (1: tag 10 removal, 2: tag 11
 * abandonment and device limits). Kept local so this codec does not depend on
 * replay policy; callers with a different policy pass `supportedCapabilities`.
 */
export const SUPPORTED_STATE_CAPABILITIES: ReadonlySet<number> = new Set([1, 2]);
const SUITE_ID = 1;
const MAX_CAPABILITIES = 16;
const U32_MAX = 0xffff_ffff;

const MEMBERSHIP_ROW = 49;
const DEVICE_ROW = 210;
const CLOSED_JOIN_ROW = 48;
const SIGNING_KEY = 97;
const CONTROL_KEY = 2049;
const MLDSA_KEY = 1952;
const ENCRYPTION_KEY = 1216;
const TRANSPORT_KEY = 32;
const PACKET = 72;
const ABANDONMENT_ROW = 8;
/** Fixed part of a `CloudMachineLeaf`; the machineId follows its u16be length. */
const CLOUD_MACHINE_ROW = 227;
/** Workspace-wide cloud-machine limits (formats-v1 §4.5). */
export const MAX_ACTIVE_CLOUD_MACHINES = 64;
export const MAX_LIFETIME_CLOUD_MACHINES = 512;

/** Membership role; the index in {@link MEMBERSHIP_ROLES} is the §6.2 `roleByte`. */
export type MembershipRole = 'removed' | 'owner' | 'admin' | 'member' | 'guest';
/** `roleByte` order: 0 removed, 1 owner, 2 admin, 3 member, 4 guest. */
export const MEMBERSHIP_ROLES: readonly MembershipRole[] = [
  'removed',
  'owner',
  'admin',
  'member',
  'guest',
];
/** Device kind; the index in {@link AUTHORIZATION_DEVICE_KINDS} is the §6.2 `kind` byte. */
export type AuthorizationDeviceKind = 'personal' | 'machine' | 'recovery';
/** `kind` byte order: 0 personal, 1 machine, 2 recovery. */
export const AUTHORIZATION_DEVICE_KINDS: readonly AuthorizationDeviceKind[] = [
  'personal',
  'machine',
  'recovery',
];

/** One membership ever admitted (`MembershipLeaf`). */
export interface MembershipEntry {
  /** 16 bytes. */
  readonly membershipId: Uint8Array;
  /** 32 bytes. */
  readonly userId: Uint8Array;
  readonly role: MembershipRole;
}
/** Binding of a historical machine device (kind `machine`, active or retired). */
export interface MachineBindingEntry {
  /** 32 bytes: deviceId of the initial admission in this atomic-replacement chain. */
  readonly generationId: Uint8Array;
  /** 1..256 bytes of strict UTF-8, never normalized. */
  readonly machineId: Uint8Array;
}
/** The digest-relevant facts of one device ever admitted (`DeviceLeaf`). */
export interface DeviceDigestEntry {
  /** 32 bytes. */
  readonly deviceId: Uint8Array;
  /** 16 bytes. */
  readonly membershipId: Uint8Array;
  readonly kind: AuthorizationDeviceKind;
  readonly active: boolean;
  /** Five 32-byte component digests (§3.3). */
  readonly mlDsaKeyDigest: Uint8Array;
  readonly controlP384KeyDigest: Uint8Array;
  readonly signingP384KeyDigest: Uint8Array;
  readonly encryptionKeyDigest: Uint8Array;
  readonly transportKeyDigest: Uint8Array;
  /** Present exactly when `kind === 'machine'`. */
  readonly machine?: MachineBindingEntry | undefined;
}
/** A device row plus the raw keys snapshot v7 carries for it. */
export interface DeviceEntry extends DeviceDigestEntry {
  /** 97 bytes, retained for every historical device. */
  readonly signingPublicKey: Uint8Array;
  /** 2,049 bytes; present exactly when `active`. */
  readonly controlPublicKey?: Uint8Array | undefined;
  /** 1,216 bytes; present exactly when `active`. */
  readonly encryptionPublicKey?: Uint8Array | undefined;
  /** 32 bytes; present exactly when `active`. */
  readonly transportPublicKey?: Uint8Array | undefined;
}
/** The digest-relevant facts of one cloud machine ever admitted (`CloudMachineLeaf`). */
export interface CloudMachineDigestEntry {
  /** 32 bytes. */
  readonly cloudDeviceId: Uint8Array;
  readonly active: boolean;
  /** 32 bytes: cloudDeviceId of the initial admission in this rekey chain. */
  readonly generationId: Uint8Array;
  /** 1..256 bytes of strict UTF-8, never normalized. */
  readonly machineId: Uint8Array;
  /** Five 32-byte component digests (§3.3). */
  readonly mlDsaKeyDigest: Uint8Array;
  readonly controlP384KeyDigest: Uint8Array;
  readonly signingP384KeyDigest: Uint8Array;
  readonly encryptionKeyDigest: Uint8Array;
  readonly transportKeyDigest: Uint8Array;
}
/** A cloud-machine row plus the raw keys snapshot v7 carries for it. */
export interface CloudMachineEntry extends CloudMachineDigestEntry {
  /** 97 bytes, retained for every historical cloud machine. */
  readonly signingPublicKey: Uint8Array;
  /** 2,049 bytes; present exactly when `active`. */
  readonly controlPublicKey?: Uint8Array | undefined;
  /** 1,216 bytes; present exactly when `active`. */
  readonly encryptionPublicKey?: Uint8Array | undefined;
  /** 32 bytes; present exactly when `active`. */
  readonly transportPublicKey?: Uint8Array | undefined;
}
/** One closed member join (tag 1). */
export interface ClosedJoinEntry {
  /** 32 bytes. */
  readonly deviceId: Uint8Array;
  /** 16 bytes. */
  readonly requestId: Uint8Array;
}
/** One epoch in `0..currentEpoch`. */
export interface EpochEntry {
  readonly epoch: number;
  /** 32 bytes. */
  readonly commitment: Uint8Array;
  /** 72-byte history or tag 11 base-key packet; absent exactly for epoch 0. */
  readonly packet?: Uint8Array | undefined;
  /** Present exactly when the epoch was published by tag 11 (abandonment). */
  readonly baseEpoch?: number | undefined;
}
/** Everything §6 commits to. Rows may be given in any order; they are sorted by their §6.2 keys. */
export interface AuthorizationStateFacts {
  /** 32 bytes. */
  readonly genesis: Uint8Array;
  /** Zero-based position this state follows. */
  readonly position: number;
  /** 32 bytes: recordHash at `position`. */
  readonly head: Uint8Array;
  readonly rotationRequired: boolean;
  /** Strictly ascending nonzero u32 values, at most 16. */
  readonly capabilities: readonly number[];
  readonly memberships: readonly MembershipEntry[];
  readonly devices: readonly DeviceDigestEntry[];
  readonly closedJoins: readonly ClosedJoinEntry[];
  /** Exactly epochs 0..currentEpoch. */
  readonly epochs: readonly EpochEntry[];
  /** Every cloud machine ever admitted (tags 14–16); absent means none. */
  readonly cloudMachines?: readonly CloudMachineDigestEntry[] | undefined;
}
/** Authorization state with the raw keys snapshot v7 transports. */
export interface AuthorizationTables extends AuthorizationStateFacts {
  readonly devices: readonly DeviceEntry[];
  readonly cloudMachines?: readonly CloudMachineEntry[] | undefined;
}

const isBytes = (v: unknown, n: number): v is Uint8Array =>
  v instanceof Uint8Array && v.length === n;
const isU32 = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= U32_MAX;
const isPosition = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const compareBytes = (a: Uint8Array, b: Uint8Array) => {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
};
const concatBytes = (parts: readonly Uint8Array[]) => {
  let size = 0;
  for (const part of parts) size += part.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};
const u32be = (n: number) => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n);
  return out;
};
const u16be = (n: number) => {
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, n);
  return out;
};
const hash = (...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const h = sha256.create();
  for (const part of parts) h.update(part);
  return new Uint8Array(h.digest());
};
const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
/** Plain-JS boundary: hostile getters or proxies become `canonical` instead of throwing. */
function guarded<A>(work: () => Res<A>): Res<A> {
  return Result.try({
    try: () => Result.getOrThrow(work()),
    catch: (error) =>
      error instanceof LedgerError ? error : new LedgerError({ code: 'canonical' }),
  });
}
/** Sorted copy by an unsigned-lexicographic key; duplicate keys are `canonical`. */
function sortedUnique<T>(rows: readonly T[], key: (row: T) => Uint8Array): Res<T[]> {
  const sorted = [...rows].sort((a, b) => compareBytes(key(a), key(b)));
  for (let i = 1; i < sorted.length; i++)
    if (compareBytes(key(sorted[i - 1]!), key(sorted[i]!)) === 0) return fail('canonical');
  return Result.succeed(sorted);
}

/**
 * RFC 9162 §2.1 Merkle Tree Hash with SHA-256 (formats-v1 §6.1): `SHA-256("")`
 * for no leaves, `SHA-256(0x00 || d)` for a leaf, `SHA-256(0x01 || left || right)`
 * splitting at the largest power of two strictly below `n`. Leaves are used in
 * the given order.
 */
export function merkleTreeHash(leaves: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const leaf0 = new Uint8Array([0]);
  const node1 = new Uint8Array([1]);
  const mth = (from: number, to: number): Uint8Array<ArrayBuffer> => {
    const n = to - from;
    if (n === 0) return hash();
    if (n === 1) return hash(leaf0, leaves[from]!);
    let k = 1;
    while (k * 2 < n) k *= 2;
    return hash(node1, mth(from, from + k), mth(from + k, to));
  };
  return mth(0, leaves.length);
}

/** `MembershipLeaf` (49 B): membershipId(16) || userId(32) || roleByte. */
export function membershipLeaf(entry: MembershipEntry): Res<Uint8Array<ArrayBuffer>> {
  return guarded(() => {
    const role = MEMBERSHIP_ROLES.indexOf(entry.role);
    if (!isBytes(entry.membershipId, 16) || !isBytes(entry.userId, 32) || role < 0)
      return fail('canonical');
    const out = new Uint8Array(MEMBERSHIP_ROW);
    out.set(entry.membershipId, 0);
    out.set(entry.userId, 16);
    out[48] = role;
    return Result.succeed(out);
  });
}

function deviceLeafBase(entry: DeviceDigestEntry): Res<Uint8Array<ArrayBuffer>> {
  const kind = AUTHORIZATION_DEVICE_KINDS.indexOf(entry.kind);
  const digests = [
    entry.mlDsaKeyDigest,
    entry.controlP384KeyDigest,
    entry.signingP384KeyDigest,
    entry.encryptionKeyDigest,
    entry.transportKeyDigest,
  ];
  if (
    !isBytes(entry.deviceId, 32) ||
    !isBytes(entry.membershipId, 16) ||
    kind < 0 ||
    typeof entry.active !== 'boolean' ||
    !digests.every((d) => isBytes(d, 32))
  )
    return fail('canonical');
  const out = new Uint8Array(DEVICE_ROW);
  out.set(entry.deviceId, 0);
  out.set(entry.membershipId, 32);
  out[48] = kind;
  out[49] = entry.active ? 1 : 0;
  digests.forEach((d, i) => out.set(d, 50 + 32 * i));
  return Result.succeed(out);
}
function machineBinding(entry: DeviceDigestEntry): Res<MachineBindingEntry | undefined> {
  const machine = entry.machine;
  if ((entry.kind === 'machine') !== (machine !== undefined)) return fail('canonical');
  if (!machine) return Result.succeed(undefined);
  if (!isBytes(machine.generationId, 32)) return fail('canonical');
  return Result.map(decodeMachineId(machine.machineId), () => machine);
}

/**
 * `DeviceLeaf`: the 210-byte `DeviceLeafBase`, followed for machines by
 * generationId(32) || u16be(len) || machineId. A machine binding must be present
 * exactly for kind `machine`.
 */
export function deviceLeaf(entry: DeviceDigestEntry): Res<Uint8Array<ArrayBuffer>> {
  return guarded(() =>
    Result.gen(function* () {
      const base = yield* deviceLeafBase(entry);
      const machine = yield* machineBinding(entry);
      if (!machine) return base;
      return concatBytes([
        base,
        machine.generationId,
        u16be(machine.machineId.length),
        machine.machineId,
      ]) as Uint8Array<ArrayBuffer>;
    })
  );
}

/** `ClosedJoinLeaf` (48 B): deviceId(32) || requestId(16). */
export function closedJoinLeaf(entry: ClosedJoinEntry): Res<Uint8Array<ArrayBuffer>> {
  return guarded(() => {
    if (!isBytes(entry.deviceId, 32) || !isBytes(entry.requestId, 16)) return fail('canonical');
    const out = new Uint8Array(CLOSED_JOIN_ROW);
    out.set(entry.deviceId, 0);
    out.set(entry.requestId, 32);
    return Result.succeed(out);
  });
}

/**
 * `EpochLeaf`: epoch 0 is u32be(0) || commitment (36 B); ordinary epochs append
 * the 72-byte packet (108 B); tag 11 epochs further append u32be(baseEpoch) (112 B).
 */
export function epochLeaf(entry: EpochEntry): Res<Uint8Array<ArrayBuffer>> {
  return guarded(() => {
    const { epoch, commitment, packet, baseEpoch } = entry;
    if (!isU32(epoch) || !isBytes(commitment, 32)) return fail('canonical');
    if (epoch === 0) {
      if (packet !== undefined || baseEpoch !== undefined) return fail('canonical');
      return Result.succeed(concatBytes([u32be(0), commitment]) as Uint8Array<ArrayBuffer>);
    }
    if (!isBytes(packet, PACKET) || (baseEpoch !== undefined && !isU32(baseEpoch)))
      return fail('canonical');
    const parts = [u32be(epoch), commitment, packet];
    if (baseEpoch !== undefined) parts.push(u32be(baseEpoch));
    return Result.succeed(concatBytes(parts) as Uint8Array<ArrayBuffer>);
  });
}

/**
 * `CloudMachineLeaf` (227 + len B): cloudDeviceId(32) || active(u8) || generationId(32) ||
 * u16be(len) || machineId || the five 32-byte component digests.
 */
export function cloudMachineLeaf(entry: CloudMachineDigestEntry): Res<Uint8Array<ArrayBuffer>> {
  return guarded(() =>
    Result.gen(function* () {
      const digests = [
        entry.mlDsaKeyDigest,
        entry.controlP384KeyDigest,
        entry.signingP384KeyDigest,
        entry.encryptionKeyDigest,
        entry.transportKeyDigest,
      ];
      if (
        !isBytes(entry.cloudDeviceId, 32) ||
        typeof entry.active !== 'boolean' ||
        !isBytes(entry.generationId, 32) ||
        !digests.every((d) => isBytes(d, 32))
      )
        return yield* fail('canonical');
      yield* decodeMachineId(entry.machineId);
      return concatBytes([
        entry.cloudDeviceId,
        new Uint8Array([entry.active ? 1 : 0]),
        entry.generationId,
        u16be(entry.machineId.length),
        entry.machineId,
        ...digests,
      ]) as Uint8Array<ArrayBuffer>;
    })
  );
}

/** The five §6.2 table roots. */
export interface AuthorizationStateRoots {
  readonly membershipsRoot: Uint8Array;
  readonly devicesRoot: Uint8Array;
  readonly closedJoinsRoot: Uint8Array;
  readonly epochsRoot: Uint8Array;
  readonly cloudMachinesRoot: Uint8Array;
}
/** Result of {@link authorizationStateDigest}: the digest plus the bytes and roots it commits to. */
export interface AuthorizationStateDigest extends AuthorizationStateRoots {
  readonly stateDigest: Uint8Array<ArrayBuffer>;
  readonly stateDigestInput: Uint8Array<ArrayBuffer>;
}

function checkCapabilities(capabilities: readonly number[]): Res<number[]> {
  if (!Array.isArray(capabilities) || capabilities.length > MAX_CAPABILITIES)
    return fail('canonical');
  let previous = 0;
  for (const code of capabilities) {
    if (!isU32(code) || code <= previous) return fail('canonical');
    previous = code;
  }
  return Result.succeed([...capabilities]);
}

/**
 * Canonical `stateDigestInput` (§6.3) from header fields and already computed
 * roots. Fails `canonical` on malformed lengths or capabilities.
 */
export function stateDigestInput(
  input: Pick<
    AuthorizationStateFacts,
    'genesis' | 'position' | 'head' | 'rotationRequired' | 'capabilities'
  > &
    AuthorizationStateRoots
): Res<Uint8Array<ArrayBuffer>> {
  return guarded(() =>
    Result.gen(function* () {
      const capabilities = yield* checkCapabilities(input.capabilities);
      const roots = [
        input.membershipsRoot,
        input.devicesRoot,
        input.closedJoinsRoot,
        input.epochsRoot,
        input.cloudMachinesRoot,
      ];
      if (
        !isBytes(input.genesis, 32) ||
        !isPosition(input.position) ||
        !isBytes(input.head, 32) ||
        typeof input.rotationRequired !== 'boolean' ||
        !roots.every((r) => isBytes(r, 32))
      )
        return yield* fail('canonical');
      return yield* Result.mapError(
        encodeCbor([
          STATE_DIGEST_VERSION,
          input.genesis,
          SUITE_ID,
          input.position,
          input.head,
          input.rotationRequired,
          capabilities,
          ...roots,
        ]),
        (e) => new LedgerError({ code: e.code })
      );
    })
  );
}

/** Epochs sorted ascending and required to be exactly 0..E. */
function sortedEpochs(epochs: readonly EpochEntry[]): Res<EpochEntry[]> {
  const sorted = [...epochs].sort((a, b) => a.epoch - b.epoch);
  if (sorted.length === 0) return fail('canonical');
  for (let i = 0; i < sorted.length; i++) if (sorted[i]!.epoch !== i) return fail('canonical');
  return Result.succeed(sorted);
}

/**
 * Canonical authorization-state digest (§6):
 * `SHA-256("lody-e2ee/state-digest/v1\0" || stateDigestInput)`. Rows are sorted
 * by their §6.2 keys; duplicate keys, gaps in epochs 0..E or malformed fields
 * fail `canonical`. It checks no authorization invariant: callers digest state
 * they have already verified (replay) or decoded with {@link decodeSnapshotV7}.
 */
export function authorizationStateDigest(
  facts: AuthorizationStateFacts
): Res<AuthorizationStateDigest> {
  return guarded(() =>
    Result.gen(function* () {
      const memberships = yield* sortedUnique(facts.memberships, (m) => m.membershipId);
      const devices = yield* sortedUnique(facts.devices, (d) => d.deviceId);
      const joins = yield* sortedUnique(facts.closedJoins, (j) =>
        concatBytes([j.deviceId, j.requestId])
      );
      const epochs = yield* sortedEpochs(facts.epochs);
      const cloudMachines = yield* sortedUnique(facts.cloudMachines ?? [], (c) => c.cloudDeviceId);
      const leaves = <T>(rows: readonly T[], f: (row: T) => Res<Uint8Array>) =>
        Result.all(rows.map(f));
      const roots: AuthorizationStateRoots = {
        membershipsRoot: merkleTreeHash(yield* leaves(memberships, membershipLeaf)),
        devicesRoot: merkleTreeHash(yield* leaves(devices, deviceLeaf)),
        closedJoinsRoot: merkleTreeHash(yield* leaves(joins, closedJoinLeaf)),
        epochsRoot: merkleTreeHash(yield* leaves(epochs, epochLeaf)),
        cloudMachinesRoot: merkleTreeHash(yield* leaves(cloudMachines, cloudMachineLeaf)),
      };
      const input = yield* stateDigestInput({ ...facts, ...roots });
      return { ...roots, stateDigestInput: input, stateDigest: hash(STATE_DIGEST_DOMAIN, input) };
    })
  );
}

/** Options for {@link decodeSnapshotV7}. */
export interface DecodeSnapshotV7Options {
  /** Independently verified checkpoint digest; a different recomputed digest fails `state-digest-mismatch`. */
  readonly expectedStateDigest?: Uint8Array | undefined;
  /** Capability codes this client implements; defaults to {@link SUPPORTED_STATE_CAPABILITIES}. */
  readonly supportedCapabilities?: ReadonlySet<number> | undefined;
  /**
   * The receiver's download budget in bytes; larger input fails `oversize`.
   * Without it, the bytes the caller already holds bound the decode: there is
   * no fixed total (the 2 MiB of §7.2 limits each chunk, not the snapshot).
   */
  readonly budget?: number | undefined;
}
/** A decoded and fully verified snapshot. */
export interface DecodedSnapshotV7 {
  readonly tables: AuthorizationTables;
  /** Recomputed from the decoded tables (§6), never read from the input. */
  readonly stateDigest: Uint8Array<ArrayBuffer>;
}

function snapshotLowerBoundBytes(tables: AuthorizationTables): number {
  let total = 64 + tables.memberships.length * 65 + tables.closedJoins.length * 64;
  for (const d of tables.devices) {
    total += 168 + d.signingPublicKey.length;
    if (d.machine) total += 6 + d.machine.generationId.length + d.machine.machineId.length;
    if (d.controlPublicKey) total += d.controlPublicKey.length;
    if (d.encryptionPublicKey) total += d.encryptionPublicKey.length;
    if (d.transportPublicKey) total += d.transportPublicKey.length;
  }
  for (const e of tables.epochs) {
    total += 32;
    if (e.packet) total += e.packet.length;
  }
  for (const c of tables.cloudMachines ?? []) {
    total +=
      96 +
      c.signingPublicKey.length +
      (c.controlPublicKey?.length ?? 0) +
      (c.encryptionPublicKey?.length ?? 0) +
      (c.transportPublicKey?.length ?? 0);
  }
  return total;
}

function snapshotValue(tables: AuthorizationTables, maxBytes?: number): Res<CborValue[]> {
  return Result.gen(function* () {
    const capabilities = yield* checkCapabilities(tables.capabilities);
    if (
      !isBytes(tables.genesis, 32) ||
      !isPosition(tables.position) ||
      !isBytes(tables.head, 32) ||
      typeof tables.rotationRequired !== 'boolean'
    )
      return yield* fail('canonical');
    if (maxBytes !== undefined) {
      if (
        !Number.isSafeInteger(maxBytes) ||
        maxBytes < 0 ||
        snapshotLowerBoundBytes(tables) > maxBytes
      )
        return yield* fail('oversize');
    }
    const memberships = yield* sortedUnique(tables.memberships, (m) => m.membershipId);
    const devices = yield* sortedUnique(tables.devices, (d) => d.deviceId);
    const joins = yield* sortedUnique(tables.closedJoins, (j) =>
      concatBytes([j.deviceId, j.requestId])
    );
    const epochs = yield* sortedEpochs(tables.epochs);
    const membershipRows: Uint8Array[] = [];
    for (const m of memberships) membershipRows.push(yield* membershipLeaf(m));
    const deviceRows: Uint8Array[] = [];
    const bindings: Uint8Array[] = [];
    const signing: Uint8Array[] = [];
    const control: Uint8Array[] = [];
    const encryption: Uint8Array[] = [];
    const transport: Uint8Array[] = [];
    for (const [index, d] of devices.entries()) {
      deviceRows.push(yield* deviceLeafBase(d));
      const machine = yield* machineBinding(d);
      if (machine)
        bindings.push(
          u32be(index),
          machine.generationId,
          u16be(machine.machineId.length),
          machine.machineId
        );
      if (!isBytes(d.signingPublicKey, SIGNING_KEY)) return yield* fail('canonical');
      signing.push(d.signingPublicKey);
      const keys = [d.controlPublicKey, d.encryptionPublicKey, d.transportPublicKey];
      if (!d.active) {
        if (keys.some((k) => k !== undefined)) return yield* fail('canonical');
        continue;
      }
      if (
        !isBytes(d.controlPublicKey, CONTROL_KEY) ||
        !isBytes(d.encryptionPublicKey, ENCRYPTION_KEY) ||
        !isBytes(d.transportPublicKey, TRANSPORT_KEY)
      )
        return yield* fail('canonical');
      control.push(d.controlPublicKey);
      encryption.push(d.encryptionPublicKey);
      transport.push(d.transportPublicKey);
    }
    const joinRows: Uint8Array[] = [];
    for (const j of joins) joinRows.push(yield* closedJoinLeaf(j));
    const commitments: Uint8Array[] = [];
    const packets: Uint8Array[] = [];
    const links: Uint8Array[] = [];
    for (const e of epochs) {
      yield* epochLeaf(e);
      commitments.push(e.commitment);
      if (e.packet) packets.push(e.packet);
      if (e.baseEpoch !== undefined) links.push(u32be(e.epoch), u32be(e.baseEpoch));
    }
    const cloudRows: Uint8Array[] = [];
    const cloudSigning: Uint8Array[] = [];
    const cloudControl: Uint8Array[] = [];
    const cloudEncryption: Uint8Array[] = [];
    const cloudTransport: Uint8Array[] = [];
    for (const c of yield* sortedUnique(tables.cloudMachines ?? [], (row) => row.cloudDeviceId)) {
      cloudRows.push(yield* cloudMachineLeaf(c));
      if (!isBytes(c.signingPublicKey, SIGNING_KEY)) return yield* fail('canonical');
      cloudSigning.push(c.signingPublicKey);
      const keys = [c.controlPublicKey, c.encryptionPublicKey, c.transportPublicKey];
      if (!c.active) {
        if (keys.some((k) => k !== undefined)) return yield* fail('canonical');
        continue;
      }
      if (
        !isBytes(c.controlPublicKey, CONTROL_KEY) ||
        !isBytes(c.encryptionPublicKey, ENCRYPTION_KEY) ||
        !isBytes(c.transportPublicKey, TRANSPORT_KEY)
      )
        return yield* fail('canonical');
      cloudControl.push(c.controlPublicKey);
      cloudEncryption.push(c.encryptionPublicKey);
      cloudTransport.push(c.transportPublicKey);
    }
    return [
      SNAPSHOT_VERSION_V7,
      tables.genesis,
      SUITE_ID,
      tables.position,
      tables.head,
      tables.rotationRequired,
      capabilities,
      concatBytes(membershipRows),
      concatBytes(deviceRows),
      concatBytes(bindings),
      concatBytes(signing),
      concatBytes(control),
      concatBytes(encryption),
      concatBytes(transport),
      concatBytes(joinRows),
      concatBytes(commitments),
      concatBytes(packets),
      concatBytes(links),
      concatBytes(cloudRows),
      concatBytes(cloudSigning),
      concatBytes(cloudControl),
      concatBytes(cloudEncryption),
      concatBytes(cloudTransport),
    ];
  });
}

const liftCbor = <A>(r: Result.Result<A, { readonly code: LedgerErrorCode }>): Res<A> =>
  Result.mapError(r, (e) => new LedgerError({ code: e.code }));

/**
 * Canonical `SnapshotV7` bytes (§7.1). Input rows may be unsorted; this sorts
 * them, requires raw control/encryption/transport keys exactly for active
 * devices and a machine binding exactly for machines, and fails `canonical` on
 * malformed or duplicate rows. It does not re-run the decode invariants: the
 * caller encodes state it already verified. There is no fixed total size; an
 * optional `budget` fails `oversize` above it.
 */
export function encodeSnapshotV7(
  tables: AuthorizationTables,
  budget?: number
): Res<Uint8Array<ArrayBuffer>> {
  return guarded(() =>
    Result.flatMap(snapshotValue(tables, budget), (value) =>
      liftCbor(encodeSnapshotCbor(value, budget))
    )
  );
}

const rowsOf = (v: CborValue | undefined, size: number): Res<Uint8Array> =>
  v instanceof Uint8Array && v.length % size === 0 ? Result.succeed(v) : fail('canonical');
const bytesAt = (v: CborValue | undefined, n: number): Res<Uint8Array> =>
  isBytes(v, n) ? Result.succeed(v) : fail('canonical');
const uintAt = (v: CborValue | undefined): Res<number> =>
  isPosition(v) ? Result.succeed(v) : fail('canonical');
const slice = (b: Uint8Array, start: number, length: number) =>
  b.slice(start, start + length) as Uint8Array<ArrayBuffer>;
const deviceIdFromKeys = (keys: readonly Uint8Array[]) => hash(DEVICE_ID_DOMAIN, ...keys);

interface DecodeValueOptions extends DecodeSnapshotV7Options {
  /** false only for a party's own retained state: skips curve-point and X-Wing re-validation, keeps every digest binding. */
  readonly revalidateKeys: boolean;
}

/** A higher snapshot or manifest version (e.g. a future SnapshotV8 checkpoint) is a newer
 * client's format: `upgrade-required`, which halts authorization (formats-v1 §4.5). */
const snapshotVersion = (v: CborValue | undefined): Res<void> =>
  Result.flatMap(uintAt(v), (version) =>
    version > SNAPSHOT_VERSION_V7
      ? Result.fail(new LedgerError({ code: 'upgrade-required', requiredVersion: version }))
      : version === SNAPSHOT_VERSION_V7
        ? Result.succeed(undefined)
        : fail('unknown-version')
  );
function decodeSnapshotValue(
  value: CborValue | undefined,
  options: DecodeValueOptions
): Res<DecodedSnapshotV7> {
  return Result.gen(function* () {
    if (!Array.isArray(value) || value.length === 0) return yield* fail('canonical');
    const fields: readonly CborValue[] = value;
    yield* snapshotVersion(fields[0]);
    if (fields.length !== 23) return yield* fail('canonical');
    const capsValue = fields[6];
    if (!Array.isArray(capsValue)) return yield* fail('canonical');
    const capabilities = yield* checkCapabilities(capsValue as number[]);
    const supported = options.supportedCapabilities ?? SUPPORTED_STATE_CAPABILITIES;
    const unsupported = capabilities.filter((c) => !supported.has(c));
    if (unsupported.length > 0)
      return yield* Result.fail(
        new LedgerError({ code: 'upgrade-required', requiredCapabilities: unsupported })
      );

    const genesis = yield* bytesAt(fields[1], 32);
    if ((yield* uintAt(fields[2])) !== SUITE_ID) return yield* fail('unknown-version');
    const position = yield* uintAt(fields[3]);
    if (position >= 1 && INITIAL_CAPABILITIES.some((code) => !capabilities.includes(code)))
      return yield* fail('invalid-operation');
    const head = yield* bytesAt(fields[4], 32);
    const rotationRequired = fields[5];
    if (typeof rotationRequired !== 'boolean') return yield* fail('canonical');

    const membershipTable = yield* rowsOf(fields[7], MEMBERSHIP_ROW);
    const memberships: MembershipEntry[] = [];
    for (let at = 0; at < membershipTable.length; at += MEMBERSHIP_ROW) {
      const role = MEMBERSHIP_ROLES[membershipTable[at + 48]!];
      if (!role) return yield* fail('canonical');
      const membershipId = slice(membershipTable, at, 16);
      const previous = memberships.at(-1);
      if (previous && compareBytes(previous.membershipId, membershipId) >= 0)
        return yield* fail('canonical');
      memberships.push({ membershipId, userId: slice(membershipTable, at + 16, 32), role });
    }
    const membershipIndex = new Map(memberships.map((m) => [keyId(m.membershipId), m]));

    const deviceTable = yield* rowsOf(fields[8], DEVICE_ROW);
    type Row = { -readonly [K in keyof DeviceEntry]: DeviceEntry[K] };
    const devices: Row[] = [];
    let activeDeviceRows = 0;
    for (let at = 0; at < deviceTable.length; at += DEVICE_ROW) {
      const kind = AUTHORIZATION_DEVICE_KINDS[deviceTable[at + 48]!];
      const activeByte = deviceTable[at + 49]!;
      if (!kind || activeByte > 1 || (activeByte === 1 && ++activeDeviceRows > MAX_ACTIVE_DEVICES))
        return yield* fail('canonical');
      const deviceId = slice(deviceTable, at, 32);
      const previous = devices.at(-1);
      if (previous && compareBytes(previous.deviceId, deviceId) >= 0)
        return yield* fail('canonical');
      const membershipId = slice(deviceTable, at + 32, 16);
      if (!membershipIndex.has(keyId(membershipId))) return yield* fail('canonical');
      const digest = (i: number) => slice(deviceTable, at + 50 + 32 * i, 32);
      devices.push({
        deviceId,
        membershipId,
        kind,
        active: activeByte === 1,
        mlDsaKeyDigest: digest(0),
        controlP384KeyDigest: digest(1),
        signingP384KeyDigest: digest(2),
        encryptionKeyDigest: digest(3),
        transportKeyDigest: digest(4),
        signingPublicKey: new Uint8Array(0),
      });
    }

    const bindings = fields[9];
    if (!(bindings instanceof Uint8Array)) return yield* fail('canonical');
    const bindingView = view(bindings);
    let previousIndex = -1;
    for (let at = 0; at < bindings.length;) {
      if (bindings.length - at < 38) return yield* fail('canonical');
      const index = bindingView.getUint32(at);
      const length = bindingView.getUint16(at + 36);
      if (index <= previousIndex || index >= devices.length || bindings.length - at - 38 < length)
        return yield* fail('canonical');
      const device = devices[index]!;
      if (device.kind !== 'machine') return yield* fail('canonical');
      const machineId = slice(bindings, at + 38, length);
      yield* decodeMachineId(machineId);
      device.machine = { generationId: slice(bindings, at + 4, 32), machineId };
      previousIndex = index;
      at += 38 + length;
    }
    if (devices.some((d) => d.kind === 'machine' && !d.machine)) return yield* fail('canonical');

    const signingKeys = yield* rowsOf(fields[10], SIGNING_KEY);
    if (signingKeys.length !== devices.length * SIGNING_KEY) return yield* fail('canonical');
    const active = devices.filter((d) => d.active);
    const controlKeys = yield* bytesAt(fields[11], active.length * CONTROL_KEY);
    const encryptionKeys = yield* bytesAt(fields[12], active.length * ENCRYPTION_KEY);
    const transportKeys = yield* bytesAt(fields[13], active.length * TRANSPORT_KEY);
    devices.forEach(
      (d, i) => (d.signingPublicKey = slice(signingKeys, i * SIGNING_KEY, SIGNING_KEY))
    );
    active.forEach((d, a) => {
      d.controlPublicKey = slice(controlKeys, a * CONTROL_KEY, CONTROL_KEY);
      d.encryptionPublicKey = slice(encryptionKeys, a * ENCRYPTION_KEY, ENCRYPTION_KEY);
      d.transportPublicKey = slice(transportKeys, a * TRANSPORT_KEY, TRANSPORT_KEY);
    });

    const joinTable = yield* rowsOf(fields[14], CLOSED_JOIN_ROW);
    const deviceIds = new Set(devices.map((d) => keyId(d.deviceId)));
    const closedJoins: ClosedJoinEntry[] = [];
    for (let at = 0; at < joinTable.length; at += CLOSED_JOIN_ROW) {
      if (
        at > 0 &&
        compareBytes(joinTable.subarray(at - 48, at), joinTable.subarray(at, at + 48)) >= 0
      )
        return yield* fail('canonical');
      const deviceId = slice(joinTable, at, 32);
      if (!deviceIds.has(keyId(deviceId))) return yield* fail('canonical');
      closedJoins.push({ deviceId, requestId: slice(joinTable, at + 32, 16) });
    }

    const commitments = yield* rowsOf(fields[15], 32);
    const epochCount = commitments.length / 32;
    if (epochCount < 1 || epochCount - 1 > U32_MAX) return yield* fail('canonical');
    const packets = yield* bytesAt(fields[16], (epochCount - 1) * PACKET);
    const linkTable = yield* rowsOf(fields[17], ABANDONMENT_ROW);
    const linkView = view(linkTable);
    const baseEpochs = new Map<number, number>();
    const abandoned: AbandonedEpochRanges = [];
    let previousLink = 0;
    for (let at = 0; at < linkTable.length; at += ABANDONMENT_ROW) {
      const epoch = linkView.getUint32(at);
      const baseEpoch = linkView.getUint32(at + 4);
      if (
        epoch <= previousLink ||
        epoch >= epochCount ||
        baseEpoch >= epoch - 1 ||
        epochAbandoned(abandoned, baseEpoch)
      )
        return yield* fail('canonical');
      baseEpochs.set(epoch, baseEpoch);
      addAbandonmentLink(abandoned, baseEpoch, epoch);
      previousLink = epoch;
    }
    const epochs: EpochEntry[] = [];
    for (let e = 0; e < epochCount; e++)
      epochs.push({
        epoch: e,
        commitment: slice(commitments, e * 32, 32),
        ...(e === 0 ? {} : { packet: slice(packets, (e - 1) * PACKET, PACKET) }),
        ...(baseEpochs.has(e) ? { baseEpoch: baseEpochs.get(e)! } : {}),
      });

    const cloudTable = fields[18];
    if (
      !(cloudTable instanceof Uint8Array) ||
      cloudTable.length > MAX_LIFETIME_CLOUD_MACHINES * (CLOUD_MACHINE_ROW + 256)
    )
      return yield* fail('canonical');
    let activeCloudRows = 0;
    const cloudView = view(cloudTable);
    type CloudRow = { -readonly [K in keyof CloudMachineEntry]: CloudMachineEntry[K] };
    const cloudMachines: CloudRow[] = [];
    for (let at = 0; at < cloudTable.length;) {
      if (cloudTable.length - at < CLOUD_MACHINE_ROW) return yield* fail('canonical');
      const activeByte = cloudTable[at + 32]!;
      const length = cloudView.getUint16(at + 65);
      if (
        activeByte > 1 ||
        cloudTable.length - at < CLOUD_MACHINE_ROW + length ||
        cloudMachines.length >= MAX_LIFETIME_CLOUD_MACHINES ||
        (activeByte === 1 && ++activeCloudRows > MAX_ACTIVE_CLOUD_MACHINES)
      )
        return yield* fail('canonical');
      const cloudDeviceId = slice(cloudTable, at, 32);
      const previous = cloudMachines.at(-1);
      if (previous && compareBytes(previous.cloudDeviceId, cloudDeviceId) >= 0)
        return yield* fail('canonical');
      const machineId = slice(cloudTable, at + 67, length);
      yield* decodeMachineId(machineId);
      const digest = (i: number) => slice(cloudTable, at + 67 + length + 32 * i, 32);
      cloudMachines.push({
        cloudDeviceId,
        active: activeByte === 1,
        generationId: slice(cloudTable, at + 33, 32),
        machineId,
        mlDsaKeyDigest: digest(0),
        controlP384KeyDigest: digest(1),
        signingP384KeyDigest: digest(2),
        encryptionKeyDigest: digest(3),
        transportKeyDigest: digest(4),
        signingPublicKey: new Uint8Array(0),
      });
      at += CLOUD_MACHINE_ROW + length;
    }
    const activeCloud = cloudMachines.filter((c) => c.active);
    if (
      cloudMachines.length > MAX_LIFETIME_CLOUD_MACHINES ||
      activeCloud.length > MAX_ACTIVE_CLOUD_MACHINES
    )
      return yield* fail('canonical');
    const cloudSigningKeys = yield* bytesAt(fields[19], cloudMachines.length * SIGNING_KEY);
    const cloudControlKeys = yield* bytesAt(fields[20], activeCloud.length * CONTROL_KEY);
    const cloudEncryptionKeys = yield* bytesAt(fields[21], activeCloud.length * ENCRYPTION_KEY);
    const cloudTransportKeys = yield* bytesAt(fields[22], activeCloud.length * TRANSPORT_KEY);
    cloudMachines.forEach(
      (c, i) => (c.signingPublicKey = slice(cloudSigningKeys, i * SIGNING_KEY, SIGNING_KEY))
    );
    activeCloud.forEach((c, a) => {
      c.controlPublicKey = slice(cloudControlKeys, a * CONTROL_KEY, CONTROL_KEY);
      c.encryptionPublicKey = slice(cloudEncryptionKeys, a * ENCRYPTION_KEY, ENCRYPTION_KEY);
      c.transportPublicKey = slice(cloudTransportKeys, a * TRANSPORT_KEY, TRANSPORT_KEY);
    });

    if (active.length > MAX_ACTIVE_DEVICES || memberships.length < 1)
      return yield* fail('canonical');
    const owners = memberships.filter((m) => m.role === 'owner');
    if (owners.length !== 1) return yield* fail('canonical');
    const ownerId = keyId(owners[0]!.membershipId);
    if (!active.some((d) => d.kind !== 'machine' && keyId(d.membershipId) === ownerId))
      return yield* fail('canonical');
    if (active.some((d) => membershipIndex.get(keyId(d.membershipId))!.role === 'removed'))
      return yield* fail('canonical');
    const activeUsers = new Set<string>();
    for (const m of memberships) {
      if (m.role === 'removed') continue;
      const user = keyId(m.userId);
      if (activeUsers.has(user)) return yield* fail('canonical');
      activeUsers.add(user);
    }
    const activeMachines = new Set<string>();
    for (const d of active) {
      if (!d.machine) continue;
      const machine = keyId(d.machine.machineId);
      if (activeMachines.has(machine)) return yield* fail('canonical');
      activeMachines.add(machine);
    }
    for (const c of activeCloud) {
      const machine = keyId(c.machineId);
      if (activeMachines.has(machine)) return yield* fail('canonical');
      activeMachines.add(machine);
    }
    const seenCommitments = new Set<string>();
    for (const e of epochs) {
      const c = keyId(e.commitment);
      if (seenCommitments.has(c)) return yield* fail('canonical');
      seenCommitments.add(c);
    }
    if (baseEpochs.size > 0 && !capabilities.includes(2)) return yield* fail('canonical');
    if (closedJoins.length !== memberships.length - 1) return yield* fail('canonical');

    for (const d of devices) {
      if (options.revalidateKeys && !p384PublicKeyValid(d.signingPublicKey))
        return yield* fail('invalid-key');
      if (!bytesEqual(hash(d.signingPublicKey), d.signingP384KeyDigest))
        return yield* fail('invalid-key');
    }
    for (const d of active) {
      const control = d.controlPublicKey!;
      const keys = [control, d.signingPublicKey, d.encryptionPublicKey!, d.transportPublicKey!];
      let deviceId: Uint8Array;
      if (options.revalidateKeys) {
        const bundle = yield* Result.mapError(
          deviceKeyBundle({
            controlPublicKey: control,
            signingPublicKey: d.signingPublicKey,
            encryptionPublicKey: d.encryptionPublicKey,
            transportPublicKey: d.transportPublicKey,
          }),
          () => new LedgerError({ code: 'invalid-key' })
        );
        deviceId = deviceIdOf(bundle);
      } else deviceId = deviceIdFromKeys(keys);
      if (
        !bytesEqual(hash(control.subarray(0, MLDSA_KEY)), d.mlDsaKeyDigest) ||
        !bytesEqual(hash(control.subarray(MLDSA_KEY)), d.controlP384KeyDigest) ||
        !bytesEqual(hash(d.encryptionPublicKey!), d.encryptionKeyDigest) ||
        !bytesEqual(hash(d.transportPublicKey!), d.transportKeyDigest) ||
        !bytesEqual(deviceId, d.deviceId)
      )
        return yield* fail('invalid-key');
    }
    for (const c of cloudMachines) {
      if (options.revalidateKeys && !p384PublicKeyValid(c.signingPublicKey))
        return yield* fail('invalid-key');
      if (!bytesEqual(hash(c.signingPublicKey), c.signingP384KeyDigest))
        return yield* fail('invalid-key');
    }
    for (const c of activeCloud) {
      const control = c.controlPublicKey!;
      const keys = [control, c.signingPublicKey, c.encryptionPublicKey!, c.transportPublicKey!];
      let cloudDeviceId: Uint8Array;
      if (options.revalidateKeys) {
        const bundle = yield* Result.mapError(
          deviceKeyBundle({
            controlPublicKey: control,
            signingPublicKey: c.signingPublicKey,
            encryptionPublicKey: c.encryptionPublicKey,
            transportPublicKey: c.transportPublicKey,
          }),
          () => new LedgerError({ code: 'invalid-key' })
        );
        cloudDeviceId = deviceIdOf(bundle);
      } else cloudDeviceId = deviceIdFromKeys(keys);
      if (
        !bytesEqual(hash(control.subarray(0, MLDSA_KEY)), c.mlDsaKeyDigest) ||
        !bytesEqual(hash(control.subarray(MLDSA_KEY)), c.controlP384KeyDigest) ||
        !bytesEqual(hash(c.encryptionPublicKey!), c.encryptionKeyDigest) ||
        !bytesEqual(hash(c.transportPublicKey!), c.transportKeyDigest) ||
        !bytesEqual(cloudDeviceId, c.cloudDeviceId)
      )
        return yield* fail('invalid-key');
    }
    const mlDsa = new Set<string>();
    const p384 = new Set<string>();
    const encryption = new Set<string>();
    const transport = new Set<string>();
    const claim = (set: Set<string>, digest: Uint8Array) => {
      const k = keyId(digest);
      if (set.has(k)) return false;
      set.add(k);
      return true;
    };
    const ids = new Set<string>();
    for (const d of [...devices, ...cloudMachines])
      if (
        !claim(ids, 'cloudDeviceId' in d ? d.cloudDeviceId : d.deviceId) ||
        !claim(mlDsa, d.mlDsaKeyDigest) ||
        !claim(p384, d.controlP384KeyDigest) ||
        !claim(p384, d.signingP384KeyDigest) ||
        !claim(encryption, d.encryptionKeyDigest) ||
        !claim(transport, d.transportKeyDigest)
      )
        return yield* fail('replay');

    const tables: AuthorizationTables = {
      genesis: new Uint8Array(genesis),
      position,
      head: new Uint8Array(head),
      rotationRequired,
      capabilities,
      memberships,
      devices,
      closedJoins,
      epochs,
      cloudMachines,
    };
    const { stateDigest } = yield* authorizationStateDigest(tables);
    if (
      options.expectedStateDigest !== undefined &&
      !bytesEqual(options.expectedStateDigest, stateDigest)
    )
      return yield* fail('state-digest-mismatch');
    return { tables, stateDigest };
  });
}

/**
 * Decode and verify canonical `SnapshotV7` bytes with every §7.1 rule, in order:
 * `upgrade-required` for an unsupported capability (before any table work);
 * `upgrade-required` for a higher snapshot version, `unknown-version` for a lower one or another suite; `canonical` for
 * ordering, alignment, machine-binding or structural invariant failures;
 * `invalid-key` for a key that fails strict validation or does not match its
 * digests/deviceId; `replay` for a reused component key (§3.3); and
 * `state-digest-mismatch` against `expectedStateDigest`. Without an expected
 * digest the result is only internally consistent, not authentic. Input size is
 * bounded only by the caller's `budget` (see {@link decodeSnapshotManifestV7}
 * for the chunked download), never by a fixed total.
 */
export function decodeSnapshotV7(
  bytes: Uint8Array,
  options: DecodeSnapshotV7Options = {}
): Res<DecodedSnapshotV7> {
  return guarded(() =>
    Result.flatMap(liftCbor(decodeSnapshotCbor(bytes, options.budget)), (value) =>
      decodeSnapshotValue(value, { ...options, revalidateKeys: true })
    )
  );
}

/** A decoded chunk manifest. `stateDigest` is unauthenticated until compared with a checkpoint. */
export interface SnapshotManifestV7 {
  readonly stateDigest: Uint8Array<ArrayBuffer>;
  readonly totalBytes: number;
  readonly chunkSize: number;
  readonly totalChunks: number;
  /** One 32-byte digest per chunk. */
  readonly chunkDigests: readonly Uint8Array<ArrayBuffer>[];
}
/** Producer output of {@link snapshotManifestV7}. */
export interface SnapshotChunksV7 {
  readonly manifestBytes: Uint8Array<ArrayBuffer>;
  readonly manifest: SnapshotManifestV7;
  /** Contiguous slices of the snapshot; all but the last are exactly 2 MiB. */
  readonly chunks: readonly Uint8Array<ArrayBuffer>[];
}

/** `SHA-256("lody-e2ee/snapshot-chunk/v1\0" || u32be(index) || chunk)`. */
export const snapshotChunkDigest = (index: number, chunk: Uint8Array) =>
  hash(SNAPSHOT_CHUNK_DOMAIN, u32be(index), chunk);

/**
 * Split snapshot bytes into 2 MiB chunks and build the canonical manifest
 * (§7.2). `stateDigest` is the caller's digest of those bytes (it is not
 * recomputed here). Fails `canonical` for empty input or a malformed digest.
 */
export function snapshotManifestV7(
  snapshotBytes: Uint8Array,
  stateDigest: Uint8Array
): Res<SnapshotChunksV7> {
  return guarded(() =>
    Result.gen(function* () {
      if (!(snapshotBytes instanceof Uint8Array) || snapshotBytes.length === 0)
        return yield* fail('canonical');
      if (!isBytes(stateDigest, 32)) return yield* fail('canonical');
      const totalBytes = snapshotBytes.length;
      const chunks: Uint8Array<ArrayBuffer>[] = [];
      for (let at = 0; at < totalBytes; at += MAX_SNAPSHOT_CHUNK_BYTES)
        chunks.push(slice(snapshotBytes, at, MAX_SNAPSHOT_CHUNK_BYTES));
      const chunkDigests = chunks.map((c, i) => snapshotChunkDigest(i, c));
      const manifestBytes = yield* liftCbor(
        encodeRetainedCbor([
          SNAPSHOT_VERSION_V7,
          stateDigest,
          totalBytes,
          MAX_SNAPSHOT_CHUNK_BYTES,
          concatBytes(chunkDigests),
        ])
      );
      return {
        manifestBytes,
        chunks,
        manifest: {
          stateDigest: new Uint8Array(stateDigest),
          totalBytes,
          chunkSize: MAX_SNAPSHOT_CHUNK_BYTES,
          totalChunks: chunks.length,
          chunkDigests,
        },
      };
    })
  );
}

/**
 * Largest manifest response to accept for a download budget `B` bytes, checked
 * before decoding (§7.2 step 1): `64 + ceil(B / 2 MiB) * 32`.
 */
export function maxSnapshotManifestBytes(budget: number): number {
  return 64 + Math.ceil(budget / MAX_SNAPSHOT_CHUNK_BYTES) * 32;
}

/**
 * Decode a chunk manifest under a download budget `B` (§7.2 steps 1–2): the
 * response is capped before decoding (`oversize`), then `0 < totalBytes <= B`
 * (`oversize` above the budget), `chunkSize == 2 MiB` and one digest per
 * chunk (`canonical`). A higher version is `upgrade-required`, a lower one `unknown-version`.
 */
export function decodeSnapshotManifestV7(
  bytes: Uint8Array,
  budget: number
): Res<SnapshotManifestV7> {
  return guarded(() =>
    Result.gen(function* () {
      if (!isPosition(budget) || budget < 1) return yield* fail('canonical');
      if (!(bytes instanceof Uint8Array)) return yield* fail('canonical');
      if (bytes.length > maxSnapshotManifestBytes(budget)) return yield* fail('oversize');
      const retainedLimit =
        bytes instanceof Uint8Array
          ? Math.max(MAX_RETAINED_STATE_BYTES, bytes.byteLength)
          : MAX_RETAINED_STATE_BYTES;
      const value = yield* liftCbor(decodeRetainedCbor(bytes, retainedLimit));
      if (!Array.isArray(value) || value.length === 0) return yield* fail('canonical');
      const fields: readonly CborValue[] = value;
      yield* snapshotVersion(fields[0]);
      if (fields.length !== 5) return yield* fail('canonical');
      const stateDigest = yield* bytesAt(fields[1], 32);
      const totalBytes = yield* uintAt(fields[2]);
      if (totalBytes < 1) return yield* fail('canonical');
      if (totalBytes > budget) return yield* fail('oversize');
      if ((yield* uintAt(fields[3])) !== MAX_SNAPSHOT_CHUNK_BYTES) return yield* fail('canonical');
      const totalChunks = Math.ceil(totalBytes / MAX_SNAPSHOT_CHUNK_BYTES);
      const digests = yield* bytesAt(fields[4], totalChunks * 32);
      return {
        stateDigest: new Uint8Array(stateDigest),
        totalBytes,
        chunkSize: MAX_SNAPSHOT_CHUNK_BYTES,
        totalChunks,
        chunkDigests: Array.from({ length: totalChunks }, (_, i) => slice(digests, i * 32, 32)),
      };
    })
  );
}

/** Exact byte length of chunk `index` under a manifest. */
export function snapshotChunkLength(manifest: SnapshotManifestV7, index: number): number {
  return index < manifest.totalChunks - 1
    ? MAX_SNAPSHOT_CHUNK_BYTES
    : manifest.totalBytes - (manifest.totalChunks - 1) * MAX_SNAPSHOT_CHUNK_BYTES;
}

/**
 * Verify one arriving chunk (§7.2 step 3): `canonical` for an index outside the
 * manifest or a wrong length, `checkpoint-mismatch` for a wrong digest. Exact
 * per-index lengths keep cumulative received bytes within `totalBytes`.
 */
export function verifySnapshotChunkV7(
  manifest: SnapshotManifestV7,
  index: number,
  chunk: Uint8Array
): Res<void> {
  return guarded(() => {
    if (!Number.isInteger(index) || index < 0 || index >= manifest.totalChunks)
      return fail('canonical');
    if (!(chunk instanceof Uint8Array) || chunk.length !== snapshotChunkLength(manifest, index))
      return fail('canonical');
    if (!bytesEqual(snapshotChunkDigest(index, chunk), manifest.chunkDigests[index]!))
      return fail('checkpoint-mismatch');
    return Result.void;
  });
}

/**
 * Verify all chunks in order and reassemble the snapshot bytes (§7.2 step 4).
 * The result still has to pass {@link decodeSnapshotV7} with the checkpoint's
 * `stateDigest` before the caller replaces anything it stores.
 */
export function assembleSnapshotV7(
  manifest: SnapshotManifestV7,
  chunks: readonly Uint8Array[]
): Res<Uint8Array<ArrayBuffer>> {
  return guarded(() =>
    Result.gen(function* () {
      if (chunks.length !== manifest.totalChunks) return yield* fail('canonical');
      for (const [i, chunk] of chunks.entries()) yield* verifySnapshotChunkV7(manifest, i, chunk);
      return concatBytes(chunks) as Uint8Array<ArrayBuffer>;
    })
  );
}

/** How the retained state was verified. */
export type RetainedVerificationSource =
  | { readonly kind: 'full-history' }
  | {
      readonly kind: 'checkpoint-join';
      readonly anchorPosition: number;
      /** 32 bytes. */
      readonly anchorHead: Uint8Array;
      /** 32 bytes. */
      readonly anchorStateDigest: Uint8Array;
    };
/** One retained epoch-publication record (opaque original record bytes). */
export interface RetainedEpochPublication {
  readonly epoch: number;
  readonly record: Uint8Array;
}
/** Retained local state v7 (§8.1): never exchanged across parties. */
export interface RetainedStateV7 {
  readonly tables: AuthorizationTables;
  readonly source: RetainedVerificationSource;
  /** Zero-based position of `hashes[0]`. */
  readonly hashesOffset: number;
  /** Verified consecutive 32-byte record hashes ending at `tables.head`. */
  readonly hashes: readonly Uint8Array[];
  /** Ascending by epoch. */
  readonly epochPublications: readonly RetainedEpochPublication[];
}
/** Independently known position a retained state must match on restore (§8.2). */
export interface RetainedStateExpectation {
  readonly genesis: Uint8Array;
  readonly position: number;
  readonly head: Uint8Array;
  /** When supplied, recomputed from the decoded tables; difference is `state-digest-mismatch`. */
  readonly stateDigest?: Uint8Array | undefined;
  readonly supportedCapabilities?: ReadonlySet<number> | undefined;
}

/**
 * `SHA-256("lody-e2ee/rec/v2\0" || encodeCbor(record[0]))` for an encoded
 * two-element ledger record (§4.1). Local helper: the record codec owns the
 * same rule.
 */
function recordHashOfRecordBytes(record: Uint8Array): Res<Uint8Array<ArrayBuffer>> {
  return Result.gen(function* () {
    const decoded = yield* liftCbor(decodeCbor(record));
    if (!Array.isArray(decoded) || decoded.length !== 2) return yield* fail('canonical');
    const body = yield* liftCbor(encodeCbor(decoded[0]!));
    return hash(RECORD_HASH_DOMAIN, body);
  });
}

/** §8.2 structural checks shared by encode and decode. */
function checkRetainedLocal(
  tables: AuthorizationStateFacts,
  hashesOffset: number,
  hashes: readonly Uint8Array[],
  publications: readonly RetainedEpochPublication[]
): Res<void> {
  return Result.gen(function* () {
    if (!isPosition(hashesOffset) || hashes.length < 1) return yield* fail('canonical');
    if (!hashes.every((h) => isBytes(h, 32))) return yield* fail('canonical');
    if (
      hashesOffset + hashes.length - 1 !== tables.position ||
      !bytesEqual(hashes.at(-1)!, tables.head) ||
      (hashesOffset === 0 && !bytesEqual(hashes[0]!, tables.genesis))
    )
      return yield* fail('checkpoint-mismatch');
    const known = new Set(hashes.map(keyId));
    const currentEpoch = tables.epochs.length - 1;
    const epochEntries = new Map(tables.epochs.map((entry) => [entry.epoch, entry]));
    let previous = 0;
    for (const { epoch, record } of publications) {
      if (
        !isU32(epoch) ||
        epoch <= previous ||
        epoch > currentEpoch ||
        !(record instanceof Uint8Array) ||
        record.length < 1 ||
        record.length > 0xffff
      )
        return yield* fail('canonical');
      if (!known.has(keyId(yield* recordHashOfRecordBytes(record))))
        return yield* fail('checkpoint-mismatch');
      const decoded = decodeRecord(record);
      const entry = epochEntries.get(epoch);
      if (Result.isFailure(decoded) || !entry) return yield* fail('canonical');
      const body = decoded.success.body;
      if (
        body.type !== 'ordinary' ||
        !isEpochPublication(body.operation) ||
        body.operation.epoch !== epoch ||
        !bytesEqual(body.operation.commitment.toBytes(), entry.commitment) ||
        (body.operation.type === 'abandonEpoch'
          ? body.operation.baseEpoch !== entry.baseEpoch
          : entry.baseEpoch !== undefined)
      )
        return yield* fail('canonical');
      previous = epoch;
    }
  });
}

/** The head a retained-state v7 value claims (`[version, snapshot, …]`, snapshot field 4); unverified, for locating a committed local origin. */
export function claimedRetainedHead(value: CborValue): Uint8Array | undefined {
  const snapshot = Array.isArray(value) ? value[1] : undefined;
  const head = Array.isArray(snapshot) ? snapshot[4] : undefined;
  return head instanceof Uint8Array ? head : undefined;
}

/**
 * Encode retained local state v7 (§8.1). Applies the same §8.2 structural
 * checks as {@link decodeRetainedStateV7} (`canonical` / `checkpoint-mismatch`)
 * so a caller never persists bytes it could not restore.
 */
export function encodeRetainedStateV7(
  state: RetainedStateV7,
  budget?: number
): Res<Uint8Array<ArrayBuffer>> {
  return guarded(() =>
    Result.gen(function* () {
      let pubBytes = 0;
      for (const p of state.epochPublications) {
        if (!(p.record instanceof Uint8Array)) return yield* fail('canonical');
        pubBytes += 6 + p.record.length;
      }
      const hashesBytes = state.hashes.length * 32;
      const retainedLimit =
        budget ??
        Math.max(
          MAX_RETAINED_STATE_BYTES,
          (state.tables.position + 2) * 4096 + hashesBytes + pubBytes + 4096
        );
      if (
        !Number.isSafeInteger(retainedLimit) ||
        retainedLimit < 0 ||
        hashesBytes + pubBytes > retainedLimit
      )
        return yield* fail('oversize');
      const snapshot = yield* snapshotValue(state.tables, retainedLimit - hashesBytes - pubBytes);
      yield* checkRetainedLocal(
        state.tables,
        state.hashesOffset,
        state.hashes,
        state.epochPublications
      );
      let source: CborValue[];
      let anchor: CborValue;
      if (state.source.kind === 'full-history') {
        source = [0];
        anchor = null;
      } else {
        const { anchorPosition, anchorHead, anchorStateDigest } = state.source;
        if (
          !isPosition(anchorPosition) ||
          anchorPosition > state.tables.position ||
          !isBytes(anchorHead, 32) ||
          !isBytes(anchorStateDigest, 32)
        )
          return yield* fail('canonical');
        source = [1];
        anchor = [anchorPosition, anchorHead, anchorStateDigest];
      }
      const publications: Uint8Array[] = [];
      for (const p of state.epochPublications) {
        publications.push(u32be(p.epoch), u16be(p.record.length), p.record);
      }
      return yield* liftCbor(
        encodeRetainedCbor(
          [
            RETAINED_VERSION_V7,
            snapshot,
            source[0]!,
            anchor,
            state.hashesOffset,
            concatBytes(state.hashes),
            concatBytes(publications),
          ],
          retainedLimit
        )
      );
    })
  );
}

/**
 * Restore a party's own retained state v7 (§8.2). Runs the full-replay
 * capability check (`upgrade-required`) and every §7.1 structural and digest
 * binding rule, but not curve-point or X-Wing re-validation (own export only).
 * Then requires the expected genesis (`wrong-anchor`) and position/head
 * (`checkpoint-mismatch`), `hashesOffset + K - 1 == position`, last hash ==
 * head, hashes[0] == genesis at offset 0, and that every epoch publication is
 * ascending, within 1..currentEpoch and hashes to a retained record hash. A
 * supplied `stateDigest` is recomputed from the tables (`state-digest-mismatch`).
 */
export function decodeRetainedStateV7(
  bytes: Uint8Array,
  expected: RetainedStateExpectation,
  budget?: number
): Res<RetainedStateV7> {
  return guarded(() =>
    Result.gen(function* () {
      const retainedLimit =
        budget ??
        Math.max(
          MAX_RETAINED_STATE_BYTES,
          (Math.max(0, expected.position) + 2) * 4096 + 16 * 1024 * 1024
        );
      if (
        !(bytes instanceof Uint8Array) ||
        !Number.isSafeInteger(retainedLimit) ||
        retainedLimit < 0 ||
        bytes.byteLength > retainedLimit
      )
        return yield* fail('canonical');
      const value = yield* liftCbor(decodeRetainedCbor(bytes, retainedLimit));
      if (!Array.isArray(value) || value.length === 0) return yield* fail('canonical');
      const fields: readonly CborValue[] = value;
      const retainedVersion = yield* uintAt(fields[0]);
      if (retainedVersion > RETAINED_VERSION_V7) return yield* fail('upgrade-required');
      if (retainedVersion !== RETAINED_VERSION_V7) return yield* fail('unknown-version');
      if (fields.length !== 7) return yield* fail('canonical');
      const { tables } = yield* decodeSnapshotValue(fields[1], {
        expectedStateDigest: expected.stateDigest,
        supportedCapabilities: expected.supportedCapabilities,
        revalidateKeys: false,
      });
      if (!isBytes(expected.genesis, 32) || !bytesEqual(tables.genesis, expected.genesis))
        return yield* fail('wrong-anchor');
      if (
        tables.position !== expected.position ||
        !isBytes(expected.head, 32) ||
        !bytesEqual(tables.head, expected.head)
      )
        return yield* fail('checkpoint-mismatch');
      const sourceCode = yield* uintAt(fields[2]);
      let source: RetainedVerificationSource;
      if (sourceCode === 0) {
        if (fields[3] !== null) return yield* fail('canonical');
        source = { kind: 'full-history' };
      } else if (sourceCode === 1) {
        const anchor = fields[3];
        if (!Array.isArray(anchor) || anchor.length !== 3) return yield* fail('canonical');
        const anchorPosition = yield* uintAt(anchor[0]);
        if (anchorPosition > tables.position) return yield* fail('canonical');
        source = {
          kind: 'checkpoint-join',
          anchorPosition,
          anchorHead: new Uint8Array(yield* bytesAt(anchor[1], 32)),
          anchorStateDigest: new Uint8Array(yield* bytesAt(anchor[2], 32)),
        };
      } else return yield* fail('canonical');
      const hashesOffset = yield* uintAt(fields[4]);
      const hashTable = yield* rowsOf(fields[5], 32);
      const hashes = Array.from({ length: hashTable.length / 32 }, (_, i) =>
        slice(hashTable, i * 32, 32)
      );
      const publicationBytes = fields[6];
      if (!(publicationBytes instanceof Uint8Array)) return yield* fail('canonical');
      const pv = view(publicationBytes);
      const epochPublications: RetainedEpochPublication[] = [];
      for (let at = 0; at < publicationBytes.length;) {
        if (publicationBytes.length - at < 6) return yield* fail('canonical');
        const epoch = pv.getUint32(at);
        const size = pv.getUint16(at + 4);
        at += 6;
        if (size > publicationBytes.length - at) return yield* fail('canonical');
        epochPublications.push({ epoch, record: slice(publicationBytes, at, size) });
        at += size;
      }
      yield* checkRetainedLocal(tables, hashesOffset, hashes, epochPublications);
      return { tables, source, hashesOffset, hashes, epochPublications };
    })
  );
}
