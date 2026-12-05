import { ScheduleAuthorizationRequestSchema } from '@lody/shared/schedule-authorization';
import {
  decodeE2eeIntentRecord,
  E2EE_INTENT_KIND,
  permissionResponseSubject,
  stripPermissionOutcomeE2eeIntent,
  turnExecutionDigest,
  type PermissionOutcome,
  type PermissionResponsePromptBinding,
} from '@lody/shared';
import { Effect, Result } from 'effect';
import { isContainer, type LoroDoc, type LoroMap } from 'loro-crdt';
import { z } from 'zod';
import { Bytes, verifyExecutionIntent } from '@lody/e2ee-core/protocol';
import type {
  EncryptedExecutionIntent,
  PendingExecutionOriginal,
  RefusedExecutionOriginal,
  VerifiedExecutionOriginal,
} from './agent-execution';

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
      if (
        Result.isFailure(
          verifyExecutionIntent(
            {
              kind: decoded.kind,
              genesis: options.genesis,
              workspaceId: options.workspaceId,
              targetMachineId: machineId,
              scope: intent.sessionId,
              messageId: intent.userTurnId,
              contentDigest: Buffer.from(digest, 'hex'),
              ledgerPosition: decoded.ledgerPosition,
              ledgerHead: ledgerHead.success,
            },
            resolved.device.keyBundle.signingPublicKey,
            decoded.signature
          )
        )
      )
        return refused('e2ee_signature_invalid');
      const signer = hex(resolved.device.keyBundle.transportPublicKey);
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

export type VerifiedPermissionResponseResult =
  | {
      readonly allowed: true;
      readonly outcome: PermissionOutcome;
      readonly requesterDevice: string;
    }
  | {
      readonly allowed: false;
      readonly reason:
        | 'e2ee_closed'
        | 'e2ee_machine_not_member'
        | 'e2ee_signature_missing'
        | 'e2ee_signature_invalid'
        | 'e2ee_sender_not_authorized'
        | 'e2ee_execution_denied';
    };

/**
 * Verifies one `permissionResponse` (`E2EE_INTENT_KIND.permissionResponse`) stored beside a
 * pending tool permission outcome. Requires:
 * 1. Valid v2 P-384 intent over the session, prompt, outcome and the signer's ledger claim.
 * 2. Active non-recovery, non-guest member device in the verified ledger (refreshing once on unknown signer).
 * 3. Execution authorization on this machine and every local project the session reaches (machine owner or
 *    current sharing grant).
 */
export function makeVerifiedPermissionResponse(options: {
  workspaceId: string;
  genesis: Bytes.GenesisHash;
  selfDevice: string;
  isClosed: () => boolean;
  ledger: () => Effect.Effect<{ inspectState(): LedgerState }, unknown>;
  refreshLedger: Effect.Effect<void, unknown>;
  authorizeExecution: (
    workspaceId: string,
    requesterDevice: string,
    localProjectId?: string
  ) => Effect.Effect<{ readonly _tag: 'Authorized' } | { readonly _tag: string }, unknown>;
}) {
  return (input: {
    readonly sessionId: string;
    readonly requestId: string;
    readonly outcome: PermissionOutcome;
    readonly prompt: PermissionResponsePromptBinding;
    readonly localProjectIds: readonly string[];
  }): Effect.Effect<VerifiedPermissionResponseResult, unknown> =>
    Effect.gen(function* () {
      if (options.isClosed()) return { allowed: false, reason: 'e2ee_closed' } as const;
      let state = (yield* options.ledger()).inspectState();
      const machineId = deviceByTransportKey(state, options.selfDevice)?.machineId;
      if (!machineId) return { allowed: false, reason: 'e2ee_machine_not_member' } as const;
      const rawIntent =
        input.outcome && typeof input.outcome === 'object' && 'e2eeIntent' in input.outcome
          ? (input.outcome as { e2eeIntent?: unknown }).e2eeIntent
          : undefined;
      if (rawIntent === undefined) {
        return { allowed: false, reason: 'e2ee_signature_missing' } as const;
      }
      const decoded = decodeE2eeIntentRecord(rawIntent);
      if (!decoded || decoded.kind !== E2EE_INTENT_KIND.permissionResponse) {
        return { allowed: false, reason: 'e2ee_signature_invalid' } as const;
      }
      let subject: ReturnType<typeof permissionResponseSubject>;
      try {
        subject = permissionResponseSubject({
          targetMachineId: machineId,
          sessionId: input.sessionId,
          requestId: input.requestId,
          outcome: input.outcome,
          prompt: input.prompt,
        });
      } catch {
        return { allowed: false, reason: 'e2ee_signature_invalid' } as const;
      }
      const ledgerHead = Bytes.recordHash(decoded.ledgerHead);
      if (Result.isFailure(ledgerHead)) {
        return { allowed: false, reason: 'e2ee_signature_invalid' } as const;
      }
      const signerDeviceId = hex(decoded.signerDeviceId);
      const activeDevice = (current: LedgerState) => {
        const device = current.devices.get(signerDeviceId);
        if (device?.kind !== 'personal' && device?.kind !== 'machine') return undefined;
        const role = current.members.get(hex(device.membershipId.toBytes()))?.role;
        return role === 'owner' || role === 'admin' || role === 'member' ? device : undefined;
      };
      let signer = activeDevice(state);
      if (!signer) {
        if (Result.isFailure(yield* Effect.result(options.refreshLedger))) {
          return { allowed: false, reason: 'e2ee_sender_not_authorized' } as const;
        }
        state = (yield* options.ledger()).inspectState();
        if (options.isClosed()) return { allowed: false, reason: 'e2ee_closed' } as const;
        if (deviceByTransportKey(state, options.selfDevice)?.machineId !== machineId) {
          return { allowed: false, reason: 'e2ee_machine_not_member' } as const;
        }
        signer = activeDevice(state);
        if (!signer) return { allowed: false, reason: 'e2ee_sender_not_authorized' } as const;
      }
      if (
        Result.isFailure(
          verifyExecutionIntent(
            {
              ...subject,
              genesis: options.genesis,
              workspaceId: options.workspaceId,
              contentDigest: Buffer.from(subject.contentDigest, 'hex'),
              ledgerPosition: decoded.ledgerPosition,
              ledgerHead: ledgerHead.success,
            },
            signer.keyBundle.signingPublicKey,
            decoded.signature
          )
        )
      ) {
        return { allowed: false, reason: 'e2ee_signature_invalid' } as const;
      }
      const requesterDevice = hex(signer.keyBundle.transportPublicKey);
      const targets: readonly (string | undefined)[] = input.localProjectIds.length
        ? [...new Set(input.localProjectIds)]
        : [undefined];
      for (const target of targets) {
        const authResult = yield* Effect.result(
          options.authorizeExecution(options.workspaceId, requesterDevice, target)
        );
        if (Result.isFailure(authResult) || authResult.success._tag !== 'Authorized') {
          return { allowed: false, reason: 'e2ee_execution_denied' } as const;
        }
      }
      if (options.isClosed()) return { allowed: false, reason: 'e2ee_closed' } as const;
      return {
        allowed: true,
        outcome: stripPermissionOutcomeE2eeIntent(input.outcome),
        requesterDevice,
      } as const;
    });
}
