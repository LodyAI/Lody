import {
  deviceIdOf,
  historicalDeviceIdentity,
  type DeviceKind,
  type Role,
} from '@lody/e2ee-core/protocol';
import { Result } from 'effect';
import { bytesToHex, type VerifiedLedgerHistory } from './e2ee-ledger-history';

/** Members are labelled by admission order on this page: member 1 created the workspace. */
export interface LedgerMemberLabel {
  /** 1-based admission order among loaded records; null when admitted in unloaded history. */
  ordinal: number | null;
  membershipId: string;
}

export interface LedgerMemberOverview extends LedgerMemberLabel {
  userId: string;
  role: Role;
  devices: { key: string; kind: DeviceKind }[];
}

/** One history row: who did what to whom, all from verified record fields. */
export type LedgerEventSummary =
  | { type: 'genesis'; actor: LedgerMemberLabel; device: string }
  | {
      type: 'admitMember';
      actor: LedgerMemberLabel | null;
      member: LedgerMemberLabel;
      /** The new member's first device. */
      device: string;
    }
  | { type: 'setRole'; actor: LedgerMemberLabel | null; member: LedgerMemberLabel; role: Role }
  | { type: 'admitDevice'; actor: LedgerMemberLabel | null; device: string; kind: DeviceKind }
  | {
      type: 'revokeDevice';
      actor: LedgerMemberLabel | null;
      device: string;
      /** The member the device belonged to, when its admission was loaded. */
      owner: LedgerMemberLabel | null;
    }
  | { type: 'transferOwner'; actor: LedgerMemberLabel | null; member: LedgerMemberLabel }
  | { type: 'abandonEpoch'; actor: LedgerMemberLabel | null; epoch: number; baseEpoch: number }
  | { type: 'publishEpoch'; actor: LedgerMemberLabel | null; epoch: number }
  | {
      type: 'removeMemberAndPublishEpoch';
      actor: LedgerMemberLabel | null;
      member: LedgerMemberLabel;
      epoch: number;
    }
  | { type: 'removeMember'; actor: LedgerMemberLabel | null; member: LedgerMemberLabel }
  | { type: 'declareCapabilities'; actor: LedgerMemberLabel | null; capabilities: string }
  | {
      /** Tag 12: a device revocation and the next epoch in one record. */
      type: 'revokeDeviceAndPublishEpoch';
      actor: LedgerMemberLabel | null;
      device: string;
      owner: LedgerMemberLabel | null;
      epoch: number;
    }
  /** Tag 13: a checkpoint of the authorization state after `parentPosition`. */
  | { type: 'checkpoint'; actor: LedgerMemberLabel | null; parentPosition: number }
  /** Tag 14: a cloud machine admitted, or rekeyed in place when `rekey`. */
  | {
      type: 'admitCloudMachine';
      actor: LedgerMemberLabel | null;
      machine: string;
      machineId: string;
      rekey: boolean;
    }
  /** Tag 15: a cloud machine revoked. */
  | { type: 'revokeCloudMachine'; actor: LedgerMemberLabel | null; machine: string }
  /** Tag 16: a cloud machine revoked and the next epoch in one record. */
  | {
      type: 'revokeCloudMachineAndPublishEpoch';
      actor: LedgerMemberLabel | null;
      machine: string;
      epoch: number;
    };

export interface LedgerOverview {
  members: LedgerMemberOverview[];
  deviceCount: number;
  epoch: { number: number; rotationRequired: boolean };
  /** Same order as `history.records`. */
  events: LedgerEventSummary[];
}

/** Records name devices by deviceId (formats-v1 §3.2). */
type ReadableSigner = import('@lody/e2ee-core/protocol').Bytes.DeviceId;

const ROLE_ORDER: Record<Role, number> = { owner: 0, admin: 1, member: 2, guest: 3 };

/**
 * A readable projection of verified history. It adds no authority: labels and
 * attributions come only from records the ledger verifier already accepted.
 */
export function ledgerOverview(history: VerifiedLedgerHistory): LedgerOverview {
  const ordinals = new Map<string, number>();
  const deviceMember = new Map<string, string>();
  const label = (membershipId: string): LedgerMemberLabel => ({
    ordinal: ordinals.get(membershipId) ?? null,
    membershipId,
  });
  let contiguousPrefix = true;
  const admit = (membershipId: string) => {
    if (contiguousPrefix && !ordinals.has(membershipId))
      ordinals.set(membershipId, ordinals.size + 1);
  };
  const actorOf = (signer: ReadableSigner) => {
    const membership = deviceMember.get(bytesToHex(signer.toBytes()));
    if (membership !== undefined) return label(membership);
    // Verified state keeps every historical device's deviceId and membership.
    const identity = historicalDeviceIdentity(history.view, signer);
    return Result.isFailure(identity)
      ? null
      : label(bytesToHex(identity.success.memberInstance.toBytes()));
  };
  /** The revoked device and, when its admission or content identity is known, its member. */
  const revoked = (target: import('@lody/e2ee-core/protocol').Bytes.DeviceId) => {
    const device = bytesToHex(target.toBytes());
    const identity = historicalDeviceIdentity(history.view, target);
    const owner =
      deviceMember.get(device) ??
      (Result.isSuccess(identity)
        ? bytesToHex(identity.success.memberInstance.toBytes())
        : undefined);
    return { device, owner: owner === undefined ? null : label(owner) };
  };
  const events = history.records.map((record, index): LedgerEventSummary => {
    if (record.index !== index) contiguousPrefix = false;
    const body = record.body;
    const signer = bytesToHex(body.signer.toBytes());
    if (body.type === 'genesis') {
      const membership = bytesToHex(body.membershipId.toBytes());
      admit(membership);
      deviceMember.set(signer, membership);
      return { type: 'genesis', actor: label(membership), device: signer };
    }
    const actor = actorOf(body.signer);
    const op = body.operation;
    switch (op.type) {
      case 'admitMember': {
        const membership = bytesToHex(op.membershipId.toBytes());
        admit(membership);
        const device = bytesToHex(deviceIdOf(op.request.keyBundle));
        deviceMember.set(device, membership);
        return { type: 'admitMember', actor, member: label(membership), device };
      }
      case 'setRole':
        return {
          type: 'setRole',
          actor,
          member: label(bytesToHex(op.membershipId.toBytes())),
          role: op.role,
        };
      case 'admitDevice': {
        const device = bytesToHex(deviceIdOf(op.keyBundle));
        // A device is admitted by a device of its own member.
        if (actor) deviceMember.set(device, actor.membershipId);
        return { type: 'admitDevice', actor, device, kind: op.kind };
      }
      case 'revokeDevice':
        return { type: 'revokeDevice', actor, ...revoked(op.target) };
      case 'revokeDeviceAndPublishEpoch':
        return {
          type: 'revokeDeviceAndPublishEpoch',
          actor,
          ...revoked(op.target),
          epoch: op.epoch,
        };
      case 'checkpoint':
        return { type: 'checkpoint', actor, parentPosition: op.parentPosition };
      case 'transferOwner':
        return {
          type: 'transferOwner',
          actor,
          member: label(bytesToHex(op.successorMembershipId.toBytes())),
        };
      case 'abandonEpoch':
        return { type: 'abandonEpoch', actor, epoch: op.epoch, baseEpoch: op.baseEpoch };
      case 'publishEpoch':
        return { type: 'publishEpoch', actor, epoch: op.epoch };
      case 'removeMember':
        return {
          type: 'removeMember',
          actor,
          member: label(bytesToHex(op.membershipId.toBytes())),
        };
      case 'removeMemberAndPublishEpoch':
        return {
          type: 'removeMemberAndPublishEpoch',
          actor,
          member: label(bytesToHex(op.membershipId.toBytes())),
          epoch: op.epoch,
        };
      case 'declareCapabilities':
        return { type: 'declareCapabilities', actor, capabilities: op.capabilities.join(', ') };
      case 'admitCloudMachine':
        return {
          type: 'admitCloudMachine',
          actor,
          machine: bytesToHex(deviceIdOf(op.keyBundle)),
          machineId: op.machineId,
          rekey: op.replaces !== null,
        };
      case 'revokeCloudMachine':
        return { type: 'revokeCloudMachine', actor, machine: bytesToHex(op.target.toBytes()) };
      case 'revokeCloudMachineAndPublishEpoch':
        return {
          type: 'revokeCloudMachineAndPublishEpoch',
          actor,
          machine: bytesToHex(op.target.toBytes()),
          epoch: op.epoch,
        };
    }
    throw new Error('Unsupported ledger operation');
  });

  const state = history.view.inspectState();
  const devicesByMember = new Map<string, { key: string; kind: DeviceKind }[]>();
  for (const [key, device] of state.devices) {
    const membership = bytesToHex(device.membershipId.toBytes());
    devicesByMember.set(membership, [
      ...(devicesByMember.get(membership) ?? []),
      { key, kind: device.kind },
    ]);
  }
  const members = [...state.members]
    .map(([membershipId, member]) => ({
      ...label(membershipId),
      userId: bytesToHex(member.userId.toBytes()),
      role: member.role,
      devices: devicesByMember.get(membershipId) ?? [],
    }))
    .sort(
      (a, b) =>
        ROLE_ORDER[a.role] - ROLE_ORDER[b.role] ||
        (a.ordinal ?? Number.MAX_SAFE_INTEGER) - (b.ordinal ?? Number.MAX_SAFE_INTEGER) ||
        a.membershipId.localeCompare(b.membershipId)
    );
  return {
    members,
    deviceCount: state.devices.size,
    epoch: { number: state.epoch.number, rotationRequired: state.epoch.rotationRequired },
    events,
  };
}

/** First 8 hex digits: enough to tell IDs apart at a glance. Devices and members alike. */
export { shortE2eeDeviceId as shortId } from '@lody/shared/e2ee-device-notes';
