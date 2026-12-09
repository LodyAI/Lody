import { Chunk, HashMap, HashSet, Option, Result } from 'effect';
import { sha256 } from '@noble/hashes/sha2.js';
import * as Bytes from '../foundation/bytes';
import { keyId } from '../foundation/identifiers';
import { copyBytes } from '../foundation/cbor';
import { MLDSA65_PUBLIC_KEY_BYTES } from '../crypto/pq-signature-wasm';
import type { DeviceKeyBundle } from '../crypto/device-keys';
import { fail, type DeviceKind, type RecordBody, type Role } from './records';
import type { LedgerError } from './errors';
import { addAbandonmentLink, epochAbandoned, type AbandonedEpochRanges } from './state-v7';

/** A current member: user id and role. */
export interface Member {
  readonly userId: Bytes.UserId;
  readonly role: Role;
}
/**
 * A current device, identified by `deviceId`. Until phase 4G, content frames,
 * envelopes and intents still name its Ed25519 transport key from `keyBundle`.
 */
export interface Device {
  readonly deviceId: Bytes.DeviceId;
  readonly keyBundle: DeviceKeyBundle;
  readonly membershipId: Bytes.MembershipId;
  readonly kind: DeviceKind;
  readonly encryptionPublicKey: Bytes.EncryptionPublicKey;
  /** Present exactly for machine devices, including their historical binding. */
  readonly machineId?: string;
}
declare const deviceIdHexBrand: unique symbol;
/** Lowercase hex of a deviceId: the key of {@link LedgerState.devices} and the argument of `classifyDevice`. */
export type DeviceIdHex = string & { readonly [deviceIdHexBrand]: true };
/** The {@link DeviceIdHex} of a deviceId. */
export const deviceIdHex = (deviceId: Bytes.DeviceId | Uint8Array): DeviceIdHex =>
  keyId(deviceId instanceof Uint8Array ? deviceId : deviceId.toBytes()) as DeviceIdHex;
/**
 * An active cloud machine (tags 14–16): a platform-hosted runtime outside `devices`. It never
 * receives epoch keys, signs no record and belongs to no membership.
 */
export interface CloudMachine {
  readonly cloudDeviceId: Bytes.DeviceId;
  readonly machineId: string;
  /** The initial admission's cloudDeviceId of this in-place rekey chain. */
  readonly generationId: Bytes.DeviceId;
  readonly keyBundle: DeviceKeyBundle;
}
/** Detached snapshot of the state a verified view describes: owner, members, devices and epoch. */
export interface LedgerState {
  readonly genesis: Bytes.GenesisHash;
  readonly owner: Bytes.MembershipId;
  /** Monotonic supported protocol extensions declared by prior authorized records. */
  readonly capabilities: readonly number[];
  readonly members: ReadonlyMap<string, Member>;
  /** Current devices keyed by lowercase hex of their deviceId. */
  readonly devices: ReadonlyMap<DeviceIdHex, Device>;
  /** Active cloud machines keyed by lowercase hex of their cloudDeviceId; never key recipients. */
  readonly cloudMachines: ReadonlyMap<DeviceIdHex, CloudMachine>;
  readonly epoch: {
    readonly number: number;
    readonly keyCommitment: Bytes.EpochCommitment;
    readonly rotationRequired: boolean;
  };
}
/**
 * The current device whose Ed25519 transport key is `key` (bytes or lowercase
 * hex), or `undefined`. Device objects still signed with the transport key
 * resolve their signer here; `devices` itself is keyed by deviceId.
 */
export function deviceByTransportKey(
  state: LedgerState,
  key: Bytes.SigningPublicKey | Uint8Array | string
): Device | undefined {
  const wanted =
    typeof key === 'string' ? key : keyId(key instanceof Uint8Array ? key : key.toBytes());
  const replayed = transportIndexes.get(state);
  if (replayed) {
    const device = stateGet(replayed, wanted);
    return device && inspectedDevice(device);
  }
  for (const device of state.devices.values())
    if (transportKeyHex(device) === wanted) return device;
  return undefined;
}
const transportIndexes = new WeakMap<LedgerState, HashMap.HashMap<string, Device>>();
const transportHexes = new WeakMap<Device, string>();
/** Lowercase hex of a device's Ed25519 transport key, the identity device objects still use until phase 4G. */
export const transportKeyHex = (device: Device): string =>
  transportHexes.get(device) ?? keyId(device.keyBundle.transportPublicKey);
/** Identity established at admission, retained after revocation/role changes. */
export interface HistoricalContentAuthor {
  /** Ed25519 transport key that signs device objects until they move to deviceIds. */
  readonly device: Bytes.SigningPublicKey;
  readonly deviceId: Bytes.DeviceId;
  readonly actor: Bytes.UserId;
  readonly memberInstance: Bytes.MembershipId;
}
const digestOf = (bytes: Uint8Array): Bytes.RecordHash =>
  Result.getOrThrow(Bytes.recordHash(sha256(bytes)));
/** Canonical 32-byte SHA-256 digest of a device's encryption public key, used for replay checks and compact retired history. */
export const encryptionKeyDigest = (key: Bytes.EncryptionPublicKey): Bytes.RecordHash =>
  digestOf(key.toBytes());
/** Bare SHA-256 digests of the five component keys (formats-v1 §3.3). */
export interface ComponentKeyDigests {
  readonly mlDsa: Bytes.RecordHash;
  readonly controlP384: Bytes.RecordHash;
  readonly signingP384: Bytes.RecordHash;
  readonly encryption: Bytes.RecordHash;
  readonly transport: Bytes.RecordHash;
}
export const componentKeyDigests = (bundle: DeviceKeyBundle): ComponentKeyDigests => ({
  mlDsa: digestOf(bundle.controlPublicKey.subarray(0, MLDSA65_PUBLIC_KEY_BYTES)),
  controlP384: digestOf(bundle.controlPublicKey.subarray(MLDSA65_PUBLIC_KEY_BYTES)),
  signingP384: digestOf(bundle.signingPublicKey),
  encryption: digestOf(bundle.encryptionPublicKey),
  transport: digestOf(bundle.transportPublicKey),
});
/** A device ever admitted, kept after revocation or its member's removal. */
export interface DeviceRecord {
  readonly deviceId: Bytes.DeviceId;
  readonly kind: DeviceKind;
  readonly machineId?: string;
  /** Initial machine admission's deviceId for this atomic-replacement chain (machines only). */
  readonly generationId?: Bytes.DeviceId;
  readonly membershipId: Bytes.MembershipId;
  readonly digests: ComponentKeyDigests;
  /** Device P-384 key, kept for attribution after revocation. */
  readonly signingPublicKey: Uint8Array;
  /** Full Ed25519 transport key when this state learned it from a record or an active row. */
  readonly transportPublicKey?: Bytes.SigningPublicKey;
}
/** A cloud machine ever admitted (tag 14), kept after revocation or rekey. */
export interface CloudMachineRecord {
  readonly cloudDeviceId: Bytes.DeviceId;
  readonly active: boolean;
  readonly generationId: Bytes.DeviceId;
  readonly machineId: string;
  readonly digests: ComponentKeyDigests;
  /** Device P-384 key, kept for attribution after revocation. */
  readonly signingPublicKey: Uint8Array;
  /** The full bundle, present exactly while active. */
  readonly keyBundle?: DeviceKeyBundle;
}
/** Signed ledger fact; packet validity/preimage is checked by the key workflow. */
export interface EpochHistoryPacket {
  readonly epoch: number;
  /** Present only on an abandonment link; otherwise the predecessor is epoch - 1. */
  readonly baseEpoch?: number;
  /** Derived from verified abandonment links; never a stored authority. */
  readonly abandoned?: boolean;
  readonly commitment: Bytes.EpochCommitment;
  /** Epoch zero has no previous key: its packet is empty. */
  readonly packet: Uint8Array;
}
export interface InternalState {
  /** Only original epoch-publishing record bytes actually replayed; snapshots do not invent them. */
  epochPublications?: HashMap.HashMap<number, Uint8Array>;
  historyPackets: HashMap.HashMap<number, EpochHistoryPacket>;
  genesis: Bytes.GenesisHash;
  owner: Bytes.MembershipId;
  capabilities: HashSet.HashSet<number>;
  members: HashMap.HashMap<string, Member>;
  /** Current devices keyed by Ed25519 transport key hex (see {@link Device}). */
  devices: HashMap.HashMap<string, Device>;
  /** Derived index: current deviceId hex to transport key hex; never encoded. */
  activeDeviceIds: HashMap.HashMap<string, string>;
  /** Derived index of active machine bindings: machineId to deviceId hex; never an independent authority. */
  machineDevices: HashMap.HashMap<string, string>;
  epoch: LedgerState['epoch'];
  /** Every membership ever admitted and its user, kept after removal. `members` is only the current ones. */
  membershipUsers: HashMap.HashMap<string, Bytes.UserId>;
  /** Every device ever admitted, by deviceId hex, kept after revocation. */
  deviceHistory: HashMap.HashMap<string, DeviceRecord>;
  /** Every cloud machine ever admitted, by cloudDeviceId hex; `active` marks the current ones. */
  cloudMachines: HashMap.HashMap<string, CloudMachineRecord>;
  /** Derived index of active cloud machines: machineId to cloudDeviceId hex; never encoded. */
  cloudMachineIds: HashMap.HashMap<string, string>;
  /** Derived index: transport key digest hex to deviceId hex, over all history; never encoded. */
  transportIndex: HashMap.HashMap<string, string>;
  /** Derived per-component uniqueness sets (formats-v1 §3.3); never encoded. */
  usedComponentKeys: HashSet.HashSet<string>;
  /** Derived index of current members' user IDs, for re-admission checks; never encoded. */
  memberUsers: HashSet.HashSet<string>;
  /** `deviceIdHex:requestIdHex` of every tag 1 admission. */
  closedJoins: HashSet.HashSet<string>;
  /** Derived index of `historyPackets` commitments; never encoded. */
  usedCommitments: HashSet.HashSet<string>;
  /** Only verified consecutive hashes; no invented pre-snapshot entries. */
  hashes: Chunk.Chunk<Bytes.RecordHash>;
  hashesOffset: number;
  verification: 'full-history' | 'endorsed-snapshot';
  /** For snapshot-origin states: the position, head and digest the history starts from. */
  origin?: {
    readonly position: number;
    readonly head: Bytes.RecordHash;
    readonly stateDigest: Bytes.RecordHash;
  };
}
const id = (value: { toBytes(): Uint8Array }) => keyId(value.toBytes());
const hex = (bytes: Uint8Array) => keyId(bytes);
/** Capability codes this verifier implements. Adding one also adds its state and snapshot field. */
export const SUPPORTED_CAPABILITIES: ReadonlySet<number> = new Set([1, 2]);
/**
 * Device kinds that may write documents and seal new content: an allowlist, so a kind a
 * later capability introduces is refused until this code explicitly supports it.
 */
export const CONTENT_WRITER_KINDS: ReadonlySet<string> = new Set(['personal', 'machine']);
/** Workspace-wide active-device cap after any operation (formats-v1 §4.5). */
export const MAX_ACTIVE_DEVICES = 4096;
/** Capability 2 per-membership limits (formats-v1 §4.5). */
export const MAX_MEMBER_ACTIVE_DEVICES = 32;
export const MAX_MEMBER_LIFETIME_DEVICES = 128;
/** Workspace-wide active cloud-machine cap (formats-v1 §4.5), independent of every device cap. */
export const MAX_ACTIVE_CLOUD_MACHINES = 64;
/** Workspace-wide lifetime cloud-machine admissions, rekeys included (formats-v1 §4.5). */
export const MAX_LIFETIME_CLOUD_MACHINES = 512;

/** The uniqueness-set keys of one bundle; control and device P-384 share one set. */
const componentKeys = (digests: ComponentKeyDigests) => [
  'mldsa:' + id(digests.mlDsa),
  'p384:' + id(digests.controlP384),
  'p384:' + id(digests.signingP384),
  'xwing:' + id(digests.encryption),
  'transport:' + id(digests.transport),
];
/**
 * Transport key of a bundle as an Ed25519 signing key. `deviceKeyBundle`
 * already requires the strict Ed25519 check, so this is defined for every
 * admitted bundle; the guard only keeps the type honest.
 */
export const transportKeyOf = (bundle: DeviceKeyBundle): Bytes.SigningPublicKey | undefined =>
  Result.getOrUndefined(Bytes.signingPublicKey(bundle.transportPublicKey));

function record(
  bundle: DeviceKeyBundle,
  deviceId: Bytes.DeviceId,
  kind: DeviceKind,
  membershipId: Bytes.MembershipId,
  machine?: { readonly machineId: string; readonly generationId: Bytes.DeviceId }
): DeviceRecord {
  return Object.freeze({
    deviceId,
    kind,
    ...(machine ?? {}),
    membershipId,
    digests: Object.freeze(componentKeyDigests(bundle)),
    signingPublicKey: copyBytes(bundle.signingPublicKey),
    ...(transportKeyOf(bundle) ? { transportPublicKey: transportKeyOf(bundle) } : {}),
  });
}
/** Admits one device into history, the active set and every derived index. */
function admit(
  s: InternalState,
  bundle: DeviceKeyBundle,
  deviceId: Bytes.DeviceId,
  kind: DeviceKind,
  membershipId: Bytes.MembershipId,
  machine?: { readonly machineId: string; readonly generationId: Bytes.DeviceId }
) {
  const row = record(bundle, deviceId, kind, membershipId, machine);
  const transport = hex(bundle.transportPublicKey);
  s.deviceHistory = HashMap.set(s.deviceHistory, id(deviceId), row);
  s.transportIndex = HashMap.set(s.transportIndex, id(row.digests.transport), id(deviceId));
  s.usedComponentKeys = HashSet.union(
    s.usedComponentKeys,
    HashSet.fromIterable(componentKeys(row.digests))
  );
  s.devices = HashMap.set(
    s.devices,
    transport,
    Object.freeze({
      deviceId,
      keyBundle: bundle,
      membershipId,
      kind,
      encryptionPublicKey: Result.getOrThrow(Bytes.encryptionPublicKey(bundle.encryptionPublicKey)),
      ...(machine ? { machineId: machine.machineId } : {}),
    })
  );
  s.activeDeviceIds = HashMap.set(s.activeDeviceIds, id(deviceId), transport);
  if (machine) s.machineDevices = HashMap.set(s.machineDevices, machine.machineId, id(deviceId));
}
/** Retires one current device; history and indexes keep it. */
function retire(s: InternalState, deviceIdHex: string) {
  const transport = stateGet(s.activeDeviceIds, deviceIdHex);
  if (transport === undefined) return;
  const device = stateGet(s.devices, transport);
  s.devices = HashMap.remove(s.devices, transport);
  s.activeDeviceIds = HashMap.remove(s.activeDeviceIds, deviceIdHex);
  if (device?.kind === 'machine' && device.machineId !== undefined)
    s.machineDevices = HashMap.remove(s.machineDevices, device.machineId);
}
/** Every component key of the bundle is new across all device and cloud-machine history, and
 * its deviceId is unused in either table. */
function freshKeys(s: InternalState, bundle: DeviceKeyBundle, deviceId: Bytes.DeviceId): boolean {
  if (HashMap.has(s.deviceHistory, id(deviceId)) || HashMap.has(s.cloudMachines, id(deviceId)))
    return false;
  const keys = componentKeys(componentKeyDigests(bundle));
  return (
    new Set(keys).size === keys.length &&
    keys.every((key) => !HashSet.has(s.usedComponentKeys, key))
  );
}
const deviceIdOfBundle = (
  bundle: DeviceKeyBundle,
  deviceIdOf: (b: DeviceKeyBundle) => Uint8Array
) => Result.getOrThrow(Bytes.deviceId(deviceIdOf(bundle)));

export function genesisState(
  body: Extract<RecordBody, { type: 'genesis' }>,
  genesis: Bytes.GenesisHash,
  hash: Bytes.RecordHash
): InternalState {
  const s: InternalState = {
    historyPackets: HashMap.fromIterable([
      [0, Object.freeze({ epoch: 0, commitment: body.epochCommitment, packet: new Uint8Array() })],
    ]),
    genesis,
    owner: body.membershipId,
    capabilities: HashSet.empty(),
    members: HashMap.fromIterable([
      [id(body.membershipId), Object.freeze({ userId: body.userId, role: 'owner' as const })],
    ]),
    devices: HashMap.empty(),
    activeDeviceIds: HashMap.empty(),
    machineDevices: HashMap.empty(),
    epoch: Object.freeze({
      number: 0,
      keyCommitment: body.epochCommitment,
      rotationRequired: false,
    }),
    membershipUsers: HashMap.fromIterable([[id(body.membershipId), body.userId]]),
    deviceHistory: HashMap.empty(),
    cloudMachines: HashMap.empty(),
    cloudMachineIds: HashMap.empty(),
    transportIndex: HashMap.empty(),
    usedComponentKeys: HashSet.empty(),
    memberUsers: HashSet.fromIterable([id(body.userId)]),
    closedJoins: HashSet.empty(),
    usedCommitments: HashSet.fromIterable([id(body.epochCommitment)]),
    hashes: Chunk.of(hash),
    hashesOffset: 0,
    verification: 'full-history',
  };
  admit(s, body.keyBundle, body.signer, 'personal', body.membershipId);
  return s;
}
/** Copy only the root holder; HashMap/HashSet/Chunk updates are persistent.
 * Packet rows and opaque byte wrappers are private and immutable; exports copy. */
export function cloneState(s: InternalState): InternalState {
  return { ...s };
}
export const stateGet = <K, V>(map: HashMap.HashMap<K, V>, key: K): V | undefined =>
  Option.getOrUndefined(HashMap.get(map, key));
export const hashAt = (s: InternalState, index: number): Bytes.RecordHash | undefined =>
  Option.getOrUndefined(Chunk.get(s.hashes, index));
/** Current device by deviceId hex. */
export const activeDevice = (s: InternalState, deviceIdHex: string): Device | undefined => {
  const transport = stateGet(s.activeDeviceIds, deviceIdHex);
  return transport === undefined ? undefined : stateGet(s.devices, transport);
};
/** Historical record of the device whose Ed25519 transport key is `key`. */
export function historicalByTransport(s: InternalState, key: Uint8Array): DeviceRecord | undefined {
  const deviceIdHex = stateGet(s.transportIndex, hex(sha256(key)));
  return deviceIdHex === undefined ? undefined : stateGet(s.deviceHistory, deviceIdHex);
}
/** An independent copy of a bundle: replay verifies records against the state's own bytes. */
const detachedBundle = (bundle: DeviceKeyBundle): DeviceKeyBundle =>
  Object.freeze({
    controlPublicKey: copyBytes(bundle.controlPublicKey),
    signingPublicKey: copyBytes(bundle.signingPublicKey),
    encryptionPublicKey: copyBytes(bundle.encryptionPublicKey),
    transportPublicKey: copyBytes(bundle.transportPublicKey),
  }) as DeviceKeyBundle;
const inspectedDevices = new WeakMap<Device, Device>();
function inspectedDevice(device: Device): Device {
  let wrapper = inspectedDevices.get(device);
  if (!wrapper) {
    const { keyBundle, ...rest } = device;
    wrapper = Object.freeze(
      Object.defineProperty({ ...rest }, 'keyBundle', {
        enumerable: true,
        get: () => detachedBundle(keyBundle),
      }) as Device
    );
    inspectedDevices.set(device, wrapper);
    transportHexes.set(wrapper, keyId(keyBundle.transportPublicKey));
    deviceIdHexes.set(wrapper, deviceIdHex(device.deviceId));
  }
  return wrapper;
}
const deviceIdHexes = new WeakMap<Device, DeviceIdHex>();
/**
 * Detached inspection: every key byte array is a fresh copy (made when read),
 * so a caller that edits the result cannot change the keys later replay
 * verifies against. Byte wrappers (`OwnedBytes`) already own private copies.
 */
export function inspectState(s: InternalState): LedgerState {
  const devices = new Map<DeviceIdHex, Device>();
  for (const [, device] of s.devices) {
    const inspected = inspectedDevice(device);
    devices.set(deviceIdHexes.get(inspected)!, inspected);
  }
  const cloudMachines = new Map<DeviceIdHex, CloudMachine>();
  for (const [, cloudHex] of s.cloudMachineIds) {
    const row = stateGet(s.cloudMachines, cloudHex)!;
    cloudMachines.set(
      cloudHex as DeviceIdHex,
      Object.freeze({
        cloudDeviceId: row.cloudDeviceId,
        machineId: row.machineId,
        generationId: row.generationId,
        keyBundle: detachedBundle(row.keyBundle!),
      })
    );
  }
  const state: LedgerState = Object.freeze({
    genesis: s.genesis,
    owner: s.owner,
    capabilities: Object.freeze([...s.capabilities].sort((a, b) => a - b)),
    members: new Map(s.members),
    devices,
    cloudMachines,
    epoch: s.epoch,
  });
  transportIndexes.set(state, s.devices);
  return state;
}
function canGovern(s: InternalState, membership: string, excluding?: string): boolean {
  return [...s.devices].some(
    ([, device]) =>
      id(device.deviceId) !== excluding &&
      id(device.membershipId) === membership &&
      device.kind !== 'machine'
  );
}
type Ordinary = Extract<RecordBody, { type: 'ordinary' }>;
type Actor = { readonly device: Device; readonly member: Member };
/** Tag 5's checks and transition; shared with tag 12. */
function revoke(
  s: InternalState,
  actor: Actor,
  target: Bytes.DeviceId
): Result.Result<void, LedgerError> {
  const targetHex = id(target),
    found = activeDevice(s, targetHex);
  if (
    actor.device.kind !== 'personal' ||
    !found ||
    id(found.membershipId) !== id(actor.device.membershipId) ||
    (id(found.membershipId) === id(s.owner) && !canGovern(s, id(s.owner), targetHex))
  )
    return fail('unauthorized');
  retire(s, targetHex);
  s.epoch = Object.freeze({ ...s.epoch, rotationRequired: true });
  return Result.succeed(undefined);
}
/** Tag 7's epoch checks and transition; shared with tags 8, 11 and 12. */
function publish(
  s: InternalState,
  op: {
    readonly epoch: Bytes.EpochNumber;
    readonly commitment: Bytes.EpochCommitment;
    readonly previousEpochKey: Uint8Array;
    readonly baseEpoch?: Bytes.EpochNumber;
  }
): Result.Result<void, LedgerError> {
  if (op.epoch !== s.epoch.number + 1) return fail('invalid-operation');
  if (HashSet.has(s.usedCommitments, id(op.commitment))) return fail('replay');
  s.usedCommitments = HashSet.add(s.usedCommitments, id(op.commitment));
  s.historyPackets = HashMap.set(
    s.historyPackets,
    op.epoch,
    Object.freeze({
      epoch: op.epoch,
      ...(op.baseEpoch !== undefined ? { baseEpoch: op.baseEpoch } : {}),
      commitment: op.commitment,
      packet: copyBytes(op.previousEpochKey),
    })
  );
  s.epoch = Object.freeze({
    number: op.epoch,
    keyCommitment: op.commitment,
    rotationRequired: false,
  });
  return Result.succeed(undefined);
}
/** Private accumulator only. Signature checks precede this function; `deviceIdOf` derives admitted ids.
 * Any active device of a current member may append the due tag 13 checkpoint: replay already fixed its position and recomputed its `stateDigest`. */
export function applyOperation(
  s: InternalState,
  body: Ordinary,
  deviceIdOf: (bundle: DeviceKeyBundle) => Uint8Array
): Result.Result<void, LedgerError> {
  return Result.gen(function* () {
    const device = activeDevice(s, id(body.signer));
    const member = device && stateGet(s.members, id(device.membershipId));
    if (!device || !member) return yield* fail('unauthorized');
    const actor: Actor = { device, member };
    const manage =
      device.kind === 'personal' && (member.role === 'owner' || member.role === 'admin');
    const owner = manage && member.role === 'owner';
    const cap2 = HashSet.has(s.capabilities, 2);
    const op = body.operation;
    switch (op.type) {
      case 'checkpoint':
        break;
      case 'admitMember': {
        if (!manage) return yield* fail('unauthorized');
        const bundle = op.request.keyBundle;
        const deviceId = deviceIdOfBundle(bundle, deviceIdOf);
        const membership = id(op.membershipId),
          user = id(op.request.userId);
        const join = `${id(deviceId)}:${id(op.request.requestId)}`;
        if (
          HashMap.has(s.membershipUsers, membership) ||
          HashSet.has(s.memberUsers, user) ||
          HashSet.has(s.closedJoins, join) ||
          !freshKeys(s, bundle, deviceId)
        )
          return yield* fail('replay');
        if (HashMap.size(s.devices) + 1 > MAX_ACTIVE_DEVICES)
          return yield* fail('device-quota-exceeded');
        s.membershipUsers = HashMap.set(s.membershipUsers, membership, op.request.userId);
        s.memberUsers = HashSet.add(s.memberUsers, user);
        s.closedJoins = HashSet.add(s.closedJoins, join);
        s.members = HashMap.set(
          s.members,
          membership,
          Object.freeze({ userId: op.request.userId, role: 'member' as const })
        );
        admit(s, bundle, deviceId, 'personal', op.membershipId);
        break;
      }
      case 'setRole': {
        const target = id(op.membershipId),
          found = stateGet(s.members, target);
        if (!owner || target === id(s.owner) || !found) return yield* fail('unauthorized');
        if (found.role === op.role) return yield* fail('invalid-operation');
        s.members = HashMap.set(
          s.members,
          target,
          Object.freeze({ userId: found.userId, role: op.role })
        );
        break;
      }
      case 'admitDevice': {
        const replacing = op.kind === 'machine' && op.replaces != null;
        if (
          device.kind === 'machine' ||
          (device.kind === 'recovery' && op.kind !== 'personal') ||
          (member.role === 'guest' && op.kind === 'machine')
        )
          return yield* fail('unauthorized');
        if (cap2) {
          let historical = 0,
            active = 0;
          for (const [, row] of s.deviceHistory)
            if (row.membershipId.equals(device.membershipId)) historical++;
          for (const [, row] of s.devices)
            if (row.membershipId.equals(device.membershipId)) active++;
          if (
            historical >= MAX_MEMBER_LIFETIME_DEVICES ||
            (active >= MAX_MEMBER_ACTIVE_DEVICES && !replacing)
          )
            return yield* fail('device-quota-exceeded');
        }
        const deviceId = deviceIdOfBundle(op.keyBundle, deviceIdOf);
        if (!freshKeys(s, op.keyBundle, deviceId)) return yield* fail('replay');
        // All checks precede either mutation: a replacement is one ledger transition,
        // never a separately completed revocation followed by a fallible admission.
        let replaced: string | undefined;
        let generationId = deviceId;
        if (op.kind === 'machine') {
          if (typeof op.machineId !== 'string' || op.machineId.length === 0)
            return yield* fail('invalid-operation');
          const current = stateGet(s.machineDevices, op.machineId);
          if (op.replaces == null) {
            if (current !== undefined || HashMap.has(s.cloudMachineIds, op.machineId))
              return yield* fail('invalid-operation');
          } else {
            replaced = id(op.replaces);
            const previous = activeDevice(s, replaced);
            const previousRecord = stateGet(s.deviceHistory, replaced);
            if (
              device.kind !== 'personal' ||
              !previous ||
              !previousRecord ||
              previous.kind !== 'machine' ||
              !previous.membershipId.equals(device.membershipId) ||
              previous.machineId !== op.machineId ||
              current !== replaced
            )
              return yield* fail('unauthorized');
            generationId = previousRecord.generationId ?? op.replaces;
          }
        } else if (op.machineId !== undefined || op.replaces !== undefined) {
          return yield* fail('invalid-operation');
        }
        if (!replacing && HashMap.size(s.devices) + 1 > MAX_ACTIVE_DEVICES)
          return yield* fail('device-quota-exceeded');
        if (replaced !== undefined) {
          retire(s, replaced);
          s.epoch = Object.freeze({ ...s.epoch, rotationRequired: true });
        }
        admit(
          s,
          op.keyBundle,
          deviceId,
          op.kind,
          device.membershipId,
          op.kind === 'machine' ? { machineId: op.machineId!, generationId } : undefined
        );
        break;
      }
      case 'revokeDevice':
        yield* revoke(s, actor, op.target);
        break;
      case 'revokeDeviceAndPublishEpoch': {
        if (!manage || op.target.equals(body.signer)) return yield* fail('unauthorized');
        yield* revoke(s, actor, op.target);
        yield* publish(s, op);
        break;
      }
      case 'transferOwner': {
        const target = id(op.successorMembershipId),
          found = stateGet(s.members, target);
        if (!owner || target === id(s.owner) || !found || !canGovern(s, target))
          return yield* fail('unauthorized');
        s.members = HashMap.set(
          s.members,
          id(s.owner),
          Object.freeze({ userId: member.userId, role: 'admin' as const })
        );
        s.members = HashMap.set(
          s.members,
          target,
          Object.freeze({ userId: found.userId, role: 'owner' as const })
        );
        s.owner = op.successorMembershipId;
        break;
      }
      case 'declareCapabilities': {
        if (!manage) return yield* fail('unauthorized');
        // An unknown genuine declaration requires an upgrade, never prefix skipping.
        if (op.capabilities.some((code) => !SUPPORTED_CAPABILITIES.has(code)))
          return yield* fail('upgrade-required');
        s.capabilities = HashSet.union(s.capabilities, HashSet.fromIterable(op.capabilities));
        break;
      }
      case 'removeMember': {
        if (!HashSet.has(s.capabilities, 1)) return yield* fail('invalid-operation');
        const target = stateGet(s.members, id(op.membershipId));
        if (!manage || !target || target.role === 'owner' || (!owner && target.role === 'admin'))
          return yield* fail('unauthorized');
        removeMembership(s, op.membershipId);
        s.epoch = Object.freeze({ ...s.epoch, rotationRequired: true });
        break;
      }
      case 'removeMemberAndPublishEpoch': {
        if (
          !owner ||
          op.membershipId.equals(s.owner) ||
          !HashMap.has(s.members, id(op.membershipId))
        )
          return yield* fail('unauthorized');
        if (op.epoch !== s.epoch.number + 1) return yield* fail('invalid-operation');
        if (HashSet.has(s.usedCommitments, id(op.commitment))) return yield* fail('replay');
        removeMembership(s, op.membershipId);
        yield* publish(s, op);
        break;
      }
      case 'abandonEpoch': {
        if (!cap2) return yield* fail('invalid-operation');
        if (!owner) return yield* fail('unauthorized');
        if (op.baseEpoch >= s.epoch.number) return yield* fail('invalid-operation');
        const abandoned: AbandonedEpochRanges = [];
        for (const row of [...HashMap.values(s.historyPackets)]
          .filter((row) => row.baseEpoch !== undefined)
          .sort((a, b) => a.epoch - b.epoch))
          addAbandonmentLink(abandoned, row.baseEpoch!, row.epoch);
        if (epochAbandoned(abandoned, op.baseEpoch)) return yield* fail('invalid-operation');
        yield* publish(s, op);
        break;
      }
      case 'publishEpoch':
        if (!manage) return yield* fail('unauthorized');
        yield* publish(s, op);
        break;
      case 'admitCloudMachine': {
        if (!manage) return yield* fail('unauthorized');
        const cloudDeviceId = deviceIdOfBundle(op.keyBundle, deviceIdOf);
        if (!freshKeys(s, op.keyBundle, cloudDeviceId)) return yield* fail('replay');
        let generationId = cloudDeviceId;
        if (op.replaces === null) {
          if (
            HashMap.has(s.machineDevices, op.machineId) ||
            HashMap.has(s.cloudMachineIds, op.machineId)
          )
            return yield* fail('invalid-operation');
          if (HashMap.size(s.cloudMachineIds) + 1 > MAX_ACTIVE_CLOUD_MACHINES)
            return yield* fail('device-quota-exceeded');
        } else {
          const previous = stateGet(s.cloudMachines, id(op.replaces));
          if (!previous?.active || previous.machineId !== op.machineId)
            return yield* fail('invalid-operation');
          generationId = previous.generationId;
        }
        if (HashMap.size(s.cloudMachines) + 1 > MAX_LIFETIME_CLOUD_MACHINES)
          return yield* fail('device-quota-exceeded');
        if (op.replaces !== null) retireCloudMachine(s, id(op.replaces));
        admitCloudMachine(s, op.keyBundle, cloudDeviceId, op.machineId, generationId);
        break;
      }
      case 'revokeCloudMachine':
        if (!manage) return yield* fail('unauthorized');
        if (!stateGet(s.cloudMachines, id(op.target))?.active)
          return yield* fail('invalid-operation');
        retireCloudMachine(s, id(op.target));
        s.epoch = Object.freeze({ ...s.epoch, rotationRequired: true });
        break;
      case 'revokeCloudMachineAndPublishEpoch':
        if (!manage) return yield* fail('unauthorized');
        if (!stateGet(s.cloudMachines, id(op.target))?.active)
          return yield* fail('invalid-operation');
        retireCloudMachine(s, id(op.target));
        yield* publish(s, op);
        break;
    }
    return undefined;
  });
}

/** Admits one cloud machine into its own table; it shares only the key-uniqueness set with devices. */
function admitCloudMachine(
  s: InternalState,
  bundle: DeviceKeyBundle,
  cloudDeviceId: Bytes.DeviceId,
  machineId: string,
  generationId: Bytes.DeviceId
) {
  const digests = Object.freeze(componentKeyDigests(bundle));
  s.cloudMachines = HashMap.set(
    s.cloudMachines,
    id(cloudDeviceId),
    Object.freeze({
      cloudDeviceId,
      active: true,
      generationId,
      machineId,
      digests,
      signingPublicKey: copyBytes(bundle.signingPublicKey),
      keyBundle: detachedBundle(bundle),
    })
  );
  s.cloudMachineIds = HashMap.set(s.cloudMachineIds, machineId, id(cloudDeviceId));
  s.usedComponentKeys = HashSet.union(
    s.usedComponentKeys,
    HashSet.fromIterable(componentKeys(digests))
  );
}
/** Retires one active cloud machine; its row, digests and signing key remain. */
function retireCloudMachine(s: InternalState, cloudHex: string) {
  const row = stateGet(s.cloudMachines, cloudHex);
  if (!row?.active) return;
  const { keyBundle: _retired, ...retained } = row;
  s.cloudMachines = HashMap.set(
    s.cloudMachines,
    cloudHex,
    Object.freeze({ ...retained, active: false })
  );
  s.cloudMachineIds = HashMap.remove(s.cloudMachineIds, row.machineId);
}
/** Drop current access only; history and retired identities remain replay facts. */
function removeMembership(s: InternalState, membershipId: Bytes.MembershipId) {
  const removed = stateGet(s.members, id(membershipId))!;
  s.memberUsers = HashSet.remove(s.memberUsers, id(removed.userId));
  s.members = HashMap.remove(s.members, id(membershipId));
  for (const [, device] of s.devices)
    if (device.membershipId.equals(membershipId)) retire(s, id(device.deviceId));
}
