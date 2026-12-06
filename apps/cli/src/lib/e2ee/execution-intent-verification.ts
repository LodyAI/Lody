import { ScheduleAuthorizationRequestSchema } from '@lody/shared/schedule-authorization';
import { decodeE2eeIntentRecord, E2EE_INTENT_KIND, turnExecutionDigest } from '@lody/shared';
import { Effect, Result } from 'effect';
import { isContainer, type LoroDoc, type LoroMap } from 'loro-crdt';
import { z } from 'zod';
import {
  Bytes,
  encodeCbor,
  executionIntentBytes,
  verifyExecutionIntent,
} from '@lody/e2ee-core/protocol';
import type {
  EncryptedExecutionIntent,
  PendingExecutionOriginal,
  RefusedExecutionOriginal,
  VerifiedExecutionOriginal,
} from './agent-execution';
import type { LedgerClaimCheckResult } from './execution-authorization';

type LedgerDevice = {
  readonly machineId?: string;
  readonly kind?: string;
  readonly keyBundle: {
    readonly signingPublicKey: Uint8Array;
    readonly transportPublicKey: Uint8Array;
  };
  readonly membershipId: { toBytes(): Uint8Array };
};
type LedgerState = {
  readonly devices: ReadonlyMap<string, LedgerDevice>;
  readonly members: ReadonlyMap<
    string,
    { readonly userId: { toBytes(): Uint8Array }; readonly role?: string }
  >;
};
type OpenedDispatch = {
  readonly args: { sessionId: string; userTurnId: string };
  readonly e2eeIntent: string;
};

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const deviceByTransportKey = (state: LedgerState, key: string) =>
  [...state.devices.values()].find((device) => hex(device.keyBundle.transportPublicKey) === key);
const refused = (reason: RefusedExecutionOriginal['reason']): RefusedExecutionOriginal => ({
  state: 'refused',
  reason,
});
const derivedFromSchema = z
  .object({
    sessionId: z.string().trim().min(1).max(256),
    userTurnId: z.string().trim().min(1).max(256),
  })
  .strict();

/** The newest user row with this ID, as plain JSON; never another role's row. */
export function findUserTurn(doc: LoroDoc, userTurnId: string) {
  const list = doc.getList('history');
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const value: unknown = list.get(index);
    if (!isContainer(value) || value.kind() !== 'Map') continue;
    const map = value as LoroMap;
    if (map.get('id') === userTurnId && map.get('role') === 'user')
      return map.toJSON() as Record<string, unknown>;
  }
  return undefined;
}

/**
 * The workspace host's one resolver of who signed the input a start names (owner
 * decision 2026-11-10). The signed intent sits in the turn row beside its content, so a
 * snapshot, a trimmed stream or a late delivery cannot lose it, and no original frame
 * is needed. The verifier recomputes the digest from the content that will run, checks
 * the signature for this workspace, machine, session and message, and then checks the
 * signer against the current ledger. It never decides by time.
 */
export function makeVerifiedExecutionIntent(options: {
  workspaceId: string;
  genesis: Bytes.GenesisHash;
  /** This machine's signing key. Only it may author a derived input. */
  selfDevice: string;
  isClosed: () => boolean;
  /** The realtime path's received request, before its row reaches the document. */
  readIncoming: (
    intent: EncryptedExecutionIntent
  ) => Effect.Effect<{ frame: Uint8Array } | null | undefined, unknown>;
  openDispatch: (machineId: string, frameHex: string) => Effect.Effect<OpenedDispatch, unknown>;
  ledger: () => Effect.Effect<{ inspectState(): LedgerState }, unknown>;
  /** One authenticated latest read; fails when the backend cannot answer. */
  refreshLedger: Effect.Effect<void, unknown>;
  authorizeExecution?: (
    workspaceId: string,
    requesterDevice: string,
    localProjectId?: string
  ) => Effect.Effect<{ readonly _tag: 'Authorized' | 'Denied'; readonly reason?: string }, unknown>;
  checkLedgerClaim?: (input: {
    readonly signerDeviceId: Bytes.DeviceId;
    readonly ledgerPosition: number;
    readonly ledgerHead: Bytes.RecordHash;
    readonly evidence: Uint8Array;
    readonly localProjectId?: string;
  }) => Effect.Effect<LedgerClaimCheckResult, unknown>;
}) {
  return (
    intent: EncryptedExecutionIntent,
    source?:
      | LoroDoc
      | { readUserTurn: (id: string) => Promise<Record<string, unknown> | undefined> },
    lookup: { readonly origin?: boolean; readonly pluginTool?: boolean } = {}
  ): Effect.Effect<
    VerifiedExecutionOriginal | PendingExecutionOriginal | RefusedExecutionOriginal | undefined,
    unknown
  > =>
    Effect.gen(function* () {
      if (options.isClosed() || intent.workspaceId !== options.workspaceId) return undefined;
      let state = (yield* options.ledger()).inspectState();
      const machineId = deviceByTransportKey(state, options.selfDevice)?.machineId;
      if (!machineId) return refused('e2ee_machine_not_member');
      const row =
        source && 'readUserTurn' in source
          ? yield* Effect.tryPromise(() => source.readUserTurn(intent.userTurnId))
          : source
            ? findUserTurn(source, intent.userTurnId)
            : undefined;
      let record: unknown;
      let content: { inputConfig: unknown; derivedFrom?: unknown; scheduleRun?: unknown };
      if (row) {
        record = row.e2eeIntent;
        // A start runs the caller's input, which must be exactly what was signed. An
        // origin lookup names no input and reads the signed row's own.
        content = {
          inputConfig: lookup.origin ? row.inputConfig : intent.inputConfig,
          derivedFrom: row.derivedFrom,
          scheduleRun: row.scheduleRun,
        };
      } else if (!lookup.origin) {
        // Only an accelerator: a local I/O fault waits for the durable row instead.
        const cached = yield* options
          .readIncoming(intent)
          .pipe(Effect.catch(() => Effect.succeed(undefined)));
        if (!cached) return undefined;
        const opened = yield* options.openDispatch(machineId, hex(cached.frame));
        if (
          opened.args.sessionId !== intent.sessionId ||
          opened.args.userTurnId !== intent.userTurnId
        )
          return refused('e2ee_scope_mismatch');
        record = opened.e2eeIntent;
        content = { inputConfig: intent.inputConfig };
      } else return undefined;
      if (record === undefined) return refused('e2ee_signature_missing');
      const decoded = decodeE2eeIntentRecord(record);
      if (
        !decoded ||
        (decoded.kind !== E2EE_INTENT_KIND.memberInput &&
          decoded.kind !== E2EE_INTENT_KIND.machineInput)
      )
        return refused('e2ee_signature_invalid');
      const digest = turnExecutionDigest(content);
      if (!digest) return refused('e2ee_signature_invalid');
      const ledgerHead = Bytes.recordHash(decoded.ledgerHead);
      if (Result.isFailure(ledgerHead)) return refused('e2ee_signature_invalid');
      const signerDeviceId = hex(decoded.signerDeviceId);
      const resolveDevice = (current: LedgerState) => {
        const device = current.devices.get(signerDeviceId);
        if (!device || device.kind === 'recovery') return undefined;
        const member = current.members.get(hex(device.membershipId.toBytes()));
        return member ? { device, member } : undefined;
      };
      let resolved = resolveDevice(state);
      if (!resolved) {
        if (Result.isFailure(yield* Effect.result(options.refreshLedger)))
          return { state: 'pending-evidence' };
        state = (yield* options.ledger()).inspectState();
        resolved = resolveDevice(state);
        if (!resolved) return refused('e2ee_sender_not_authorized');
      }
      const intentPayload = {
        kind: decoded.kind,
        genesis: options.genesis,
        workspaceId: options.workspaceId,
        targetMachineId: machineId,
        scope: intent.sessionId,
        messageId: intent.userTurnId,
        contentDigest: Buffer.from(digest, 'hex'),
        ledgerPosition: decoded.ledgerPosition,
        ledgerHead: ledgerHead.success,
      };
      if (
        Result.isFailure(
          verifyExecutionIntent(
            intentPayload,
            resolved.device.keyBundle.signingPublicKey,
            decoded.signature
          )
        )
      )
        return refused('e2ee_signature_invalid');
      const signer = hex(resolved.device.keyBundle.transportPublicKey);
      if (options.checkLedgerClaim) {
        const signerDeviceIdBytes = Bytes.deviceId(decoded.signerDeviceId);
        if (Result.isFailure(signerDeviceIdBytes)) return refused('e2ee_signature_invalid');
        if (options.authorizeExecution) {
          const targets: readonly (string | undefined)[] = intent.localProjectIds?.length
            ? [...new Set(intent.localProjectIds)]
            : [undefined];
          for (const target of targets) {
            const auth = yield* options.authorizeExecution(options.workspaceId, signer, target);
            if (auth._tag !== 'Authorized' && auth.reason !== 'e2ee_fork_halted') {
              if (auth.reason === 'closed' || auth.reason === 'e2ee_upgrade_required')
                return undefined;
              if (auth.reason === 'unavailable') return { state: 'pending-evidence' };
              if (auth.reason === 'e2ee_machine_not_shared')
                return refused('e2ee_machine_not_shared');
              if (auth.reason === 'e2ee_machine_not_member')
                return refused('e2ee_machine_not_member');
              return refused('e2ee_sender_not_authorized');
            }
          }
        }
        const signedBody = executionIntentBytes(intentPayload);
        const evidence = Result.isSuccess(signedBody)
          ? encodeCbor([signedBody.success, decoded.signature])
          : Result.fail(undefined);
        if (Result.isFailure(evidence)) return refused('e2ee_signature_invalid');
        const claim = yield* options.checkLedgerClaim({
          signerDeviceId: signerDeviceIdBytes.success,
          ledgerPosition: decoded.ledgerPosition,
          ledgerHead: ledgerHead.success,
          evidence: evidence.success,
          localProjectId: intent.localProjectIds?.[0],
        });
        if (claim.status === 'conflict') {
          return refused(claim.halted ? 'e2ee_fork_halted' : 'e2ee_ledger_fork_conflict');
        }
      }
      const derivedFrom =
        row?.derivedFrom === undefined ? undefined : derivedFromSchema.safeParse(row.derivedFrom);
      if (derivedFrom && (!derivedFrom.success || signer !== options.selfDevice))
        return refused('e2ee_signature_invalid');
      const schedule =
        row?.scheduleRun === undefined
          ? undefined
          : ScheduleAuthorizationRequestSchema.extend({
              turnId: z.literal(intent.userTurnId),
            }).safeParse(row.scheduleRun);
      if (schedule && !schedule.success) return refused('e2ee_signature_invalid');
      return {
        ...(lookup.pluginTool
          ? {
              humanMemberInput:
                decoded.kind === E2EE_INTENT_KIND.memberInput &&
                resolved.device.kind === 'personal',
            }
          : {}),
        requesterDevice: signer,
        requesterCryptoUserId: hex(resolved.member.userId.toBytes()),
        ...(resolved.device.kind === 'machine' ? { machineAuthored: true as const } : {}),
        ...(schedule?.success ? { schedule: schedule.data } : {}),
        ...(derivedFrom?.success ? { derivedFrom: derivedFrom.data } : {}),
      };
    });
}

export function scoreEncryptedUserPrimaryContent(input: {
  readonly state: LedgerState;
  readonly genesis: Bytes.GenesisHash;
  readonly workspaceId: string;
  readonly targetMachineId: string;
  readonly sessionId: string;
  readonly businessId: string;
  readonly content: Record<string, unknown>;
  readonly selfDevice?: string;
  readonly isAuthorizedSigner?: (signerTransportKey: string) => boolean;
}): 0 | 1 | 2 | 3 {
  try {
    if (input.content.role !== 'user') return 0;
    const decoded = decodeE2eeIntentRecord(input.content.e2eeIntent);
    if (
      !decoded ||
      (decoded.kind !== E2EE_INTENT_KIND.memberInput &&
        decoded.kind !== E2EE_INTENT_KIND.machineInput)
    ) {
      return 0;
    }
    const digest = turnExecutionDigest({
      inputConfig: input.content.inputConfig,
      derivedFrom: input.content.derivedFrom,
      scheduleRun: input.content.scheduleRun,
    });
    if (!digest) return 0;
    const ledgerHead = Bytes.recordHash(decoded.ledgerHead);
    if (Result.isFailure(ledgerHead)) return 0;
    if (Result.isFailure(Bytes.deviceId(decoded.signerDeviceId))) return 0;
    const device = input.state.devices.get(hex(decoded.signerDeviceId));
    if (!device || device.kind === 'recovery') return 0;
    const member = input.state.members.get(hex(device.membershipId.toBytes()));
    if (!member || member.role === 'guest') return 0;
    const signerTransportKey = hex(device.keyBundle.transportPublicKey);
    if (input.content.derivedFrom !== undefined) {
      if (!derivedFromSchema.safeParse(input.content.derivedFrom).success) return 0;
      if (device.kind !== 'machine' || device.machineId !== input.targetMachineId) return 0;
      if (input.selfDevice !== undefined && signerTransportKey !== input.selfDevice) return 0;
    }
    if (input.content.scheduleRun !== undefined) {
      const schedule = ScheduleAuthorizationRequestSchema.extend({
        turnId: z.literal(input.businessId),
      }).safeParse(input.content.scheduleRun);
      if (!schedule.success) return 0;
    }
    if (
      Result.isFailure(
        verifyExecutionIntent(
          {
            kind: decoded.kind,
            genesis: input.genesis,
            workspaceId: input.workspaceId,
            targetMachineId: input.targetMachineId,
            scope: input.sessionId,
            messageId: input.businessId,
            contentDigest: Buffer.from(digest, 'hex'),
            ledgerPosition: decoded.ledgerPosition,
            ledgerHead: ledgerHead.success,
          },
          device.keyBundle.signingPublicKey,
          decoded.signature
        )
      )
    ) {
      return 0;
    }
    const selfMachineDevice = input.selfDevice
      ? deviceByTransportKey(input.state, input.selfDevice)
      : undefined;
    const targetMachineDevice =
      selfMachineDevice && selfMachineDevice.machineId === input.targetMachineId
        ? selfMachineDevice
        : [...input.state.devices.values()].find(
            (candidate) =>
              candidate.kind === 'machine' && candidate.machineId === input.targetMachineId
          );
    if (
      targetMachineDevice &&
      hex(device.membershipId.toBytes()) === hex(targetMachineDevice.membershipId.toBytes())
    ) {
      return 3;
    }
    if (input.isAuthorizedSigner?.(signerTransportKey)) {
      return 2;
    }
    return 1;
  } catch {
    return 0;
  }
}

export function verifyEncryptedUserPrimaryContent(input: {
  readonly state: LedgerState;
  readonly genesis: Bytes.GenesisHash;
  readonly workspaceId: string;
  readonly targetMachineId: string;
  readonly sessionId: string;
  readonly businessId: string;
  readonly content: Record<string, unknown>;
  readonly selfDevice?: string;
  readonly isAuthorizedSigner?: (signerTransportKey: string) => boolean;
}): boolean {
  return scoreEncryptedUserPrimaryContent(input) > 0;
}
