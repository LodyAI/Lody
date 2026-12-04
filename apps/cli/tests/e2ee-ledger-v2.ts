import { Effect, Result } from 'effect';
import * as Core from '@lody/e2ee-core/protocol';
import type { DeviceKeySigner, LedgerCommand, LedgerView } from '@lody/e2ee-core/protocol';

/**
 * Ledger v2 adapters for the synthetic CLI fixtures. Records name devices by
 * deviceId and are signed by a device's post-quantum `ledgerSigner`, while the
 * fixtures still hold node devices and their Ed25519 transport keys (which
 * content, envelopes and intents keep naming until phase 4). These adapters
 * resolve a transport key to its deviceId through the verified view and pass
 * each device's `ledgerSigner`; they add no authority of their own.
 */
type LedgerDevice = { readonly ledgerSigner: DeviceKeySigner };
type DeviceRef = Core.Bytes.DeviceId | Core.Bytes.SigningPublicKey | LedgerDevice | DeviceKeySigner;
const hex = (value: Uint8Array) => Buffer.from(value).toString('hex');
const signerOf = (signer: LedgerDevice | DeviceKeySigner): DeviceKeySigner =>
  'ledgerSigner' in signer ? signer.ledgerSigner : signer;

/** The deviceId of a fixture device, its ledger signer, or a current device's transport key. */
export const deviceIdIn = (view: LedgerView, ref: DeviceRef): Core.Bytes.DeviceId => {
  if ('ledgerSigner' in ref)
    return Result.getOrThrow(Core.Bytes.deviceId(ref.ledgerSigner.deviceId));
  if ('signControl' in ref) return Result.getOrThrow(Core.Bytes.deviceId(ref.deviceId));
  if (ref.kind === 'DeviceId') return ref as Core.Bytes.DeviceId;
  const device = view.inspectState().devices.get(hex(ref.toBytes()));
  if (!device) throw new Error('fixture device is not current in this view');
  return device.deviceId;
};

type FixtureCommand =
  | LedgerCommand
  | { readonly command: LedgerCommand }
  | {
      readonly _tag: 'RevokeDevice';
      readonly target: DeviceRef;
      readonly confirmedRecoveryOnly?: boolean;
    };
const commandIn = (view: LedgerView, command: FixtureCommand): LedgerCommand => {
  if ('command' in command) return command.command;
  if (command._tag === 'RevokeDevice')
    return { ...command, target: deviceIdIn(view, command.target) };
  return command;
};

export const prepareLedgerCommand = (
  view: LedgerView,
  signer: DeviceRef,
  command: FixtureCommand
) => Core.prepareLedgerCommand(view, deviceIdIn(view, signer), commandIn(view, command));

export const signLedgerRecord = (
  proposal: Core.PreparedLedgerRecord,
  signer: LedgerDevice | DeviceKeySigner
) => Core.signLedgerRecord(proposal, signerOf(signer));

export const signGenesisRecord = (input: {
  readonly signer: LedgerDevice;
  readonly encryptionPublicKey?: unknown;
  readonly initialKey: Core.Bytes.EpochKey;
  readonly userId: Core.Bytes.UserId;
  readonly membershipId: Core.Bytes.MembershipId;
}) =>
  Core.signGenesisRecord({
    userId: input.userId,
    membershipId: input.membershipId,
    initialKey: input.initialKey,
    signer: signerOf(input.signer),
  });

/** Tag 4 command plus its possession evidence, signed by the joining device. */
export const prepareDeviceAdmission = (input: {
  readonly genesis: Core.Bytes.GenesisHash;
  readonly membershipId: Core.Bytes.MembershipId;
  readonly signer: LedgerDevice;
  readonly encryptionPublicKey?: unknown;
  readonly kind: 'personal' | 'machine' | 'recovery';
  readonly machineId?: string;
}) =>
  Core.prepareDeviceAdmission({
    genesis: input.genesis,
    membershipId: input.membershipId,
    kind: input.kind,
    ...(input.machineId === undefined ? {} : { machineId: input.machineId }),
    signer: signerOf(input.signer),
  });

/** Tag 1 admission fields signed by the joining device; the fixtures never submit evidence. */
export const prepareJoinRequest = (input: {
  readonly genesis: Core.Bytes.GenesisHash;
  readonly requestId: Core.Bytes.RequestId;
  readonly userId: Core.Bytes.UserId;
  readonly encryptionPublicKey?: unknown;
  readonly expiresAt: number | null;
  readonly signer: LedgerDevice;
}) =>
  Core.prepareMemberJoin({
    genesis: input.genesis,
    requestId: input.requestId,
    userId: input.userId,
    expiresAt: input.expiresAt,
    signer: signerOf(input.signer),
  }).pipe(Effect.map((joined) => joined.request));

/** The tag 4 command an approver builds from a machine's published pairing material. */
export const machineAdmissionFromMaterial = (
  material: { readonly possessionEvidenceHex: string },
  machineId = 'machine',
  replaces: Core.Bytes.DeviceId | null = null
): LedgerCommand => {
  const evidence = new Uint8Array(Buffer.from(material.possessionEvidenceHex, 'hex'));
  return {
    _tag: 'AdmitDevice',
    kind: 'machine',
    machineId,
    replaces,
    keyBundle: Result.getOrThrow(Core.evidenceKeyBundle(evidence)),
    possessionDigest: Core.possessionDigestOf(evidence),
  };
};
