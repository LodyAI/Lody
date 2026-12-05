import { captureScheduleAuthorization } from '@lody/shared/schedule-authorization';
import { readScheduleAuthorization } from '@lody/shared/schedule-authorization';
import { scheduleDocumentFromMirrorState } from '@lody/shared/schedule-repository';
import { Effect, Result } from 'effect';
import type { LoroDoc } from 'loro-crdt';
import {
  decodeE2eeIntentRecord,
  E2EE_INTENT_KIND,
  scheduleDeclarationSubject,
  ScheduleDefinitionSchema,
  type ScheduleAuthorizationRequest,
} from '@lody/shared';
import {
  Bytes,
  encodeCbor,
  executionIntentBytes,
  verifyExecutionIntent,
} from '@lody/e2ee-core/protocol';
import type { AuthorizeEncryptedExecution, ExecutionAuthorization } from './agent-execution';
import type { LedgerClaimCheckResult } from './execution-authorization';

type ScheduleLedgerState = {
  readonly devices: ReadonlyMap<
    string,
    {
      readonly kind?: string;
      readonly keyBundle: {
        readonly signingPublicKey: Uint8Array;
        readonly transportPublicKey: Uint8Array;
      };
    }
  >;
};

/** The schedule document as it is now; the fingerprint is always recomputed from it. */
function currentDocument(doc: LoroDoc, scheduleId: string) {
  const raw = doc.toJSON() as {
    definition?: unknown;
    prompt?: unknown;
    message?: { payload?: unknown };
  };
  if (typeof raw.prompt !== 'string') return undefined;
  return (
    scheduleDocumentFromMirrorState({ ...raw, prompt: raw.prompt, timeline: [] }, scheduleId) ??
    undefined
  );
}

/**
 * One invocation's current ledger checks; never persist a successful grant. A
 * declaration's author is its signed execution intent, stored in the declaration
 * itself (owner decision 2026-11-10), so no original frame or time window is involved.
 */
export const authorizeEncryptedSchedule = Effect.fnUntraced(function* (options: {
  workspaceId: string;
  genesis: Bytes.GenesisHash;
  request: ScheduleAuthorizationRequest;
  doc: LoroDoc;
  ledger: () => Effect.Effect<{ inspectState(): ScheduleLedgerState }, unknown>;
  refreshLedger?: Effect.Effect<void, unknown>;
  checkLedgerClaim?: (input: {
    readonly signerDeviceId: Bytes.DeviceId;
    readonly ledgerPosition: number;
    readonly ledgerHead: Bytes.RecordHash;
    readonly evidence: Uint8Array;
    readonly localProjectId?: string;
  }) => Effect.Effect<LedgerClaimCheckResult, unknown>;
  authorizeExecution: AuthorizeEncryptedExecution;
  /** Actual resolved Session target at start; omitted at handoff, which uses the signed definition. */
  executionTarget?: { localProjectId?: string };
  isExecutionOpen: () => boolean;
}): Effect.fn.Return<ExecutionAuthorization, unknown> {
  const denied = (
    reason:
      | 'e2ee_schedule_not_authorized'
      | 'e2ee_signature_missing'
      | 'e2ee_signature_invalid'
      | 'e2ee_fork_halted'
      | 'e2ee_ledger_fork_conflict'
      | 'e2ee_ledger_claim_unverifiable'
      | 'unavailable'
  ) => ({ _tag: 'Denied', reason }) as const;
  if (!options.isExecutionOpen()) return denied('e2ee_schedule_not_authorized');
  const { request } = options;
  const unchanged = captureScheduleAuthorization(options.doc, request.manualRunKey);
  const document = yield* Effect.try({
    try: () => currentDocument(options.doc, request.scheduleId),
    catch: () => undefined,
  }).pipe(Effect.catch(() => Effect.succeed(undefined)));
  if (!document || (!document.definition.enabled && !request.manualRunKey))
    return denied('e2ee_schedule_not_authorized');
  let state = (yield* options.ledger()).inspectState();
  const signers: string[] = [];
  const pendingClaims: Array<{
    readonly signerDeviceId: Bytes.DeviceId;
    readonly ledgerPosition: number;
    readonly ledgerHead: Bytes.RecordHash;
    readonly evidence: Uint8Array;
  }> = [];
  for (const manualRunKey of request.manualRunKey
    ? [undefined, request.manualRunKey]
    : [undefined]) {
    const subject = yield* Effect.try({
      try: () => scheduleDeclarationSubject(document, manualRunKey),
      catch: () => undefined,
    }).pipe(Effect.catch(() => Effect.succeed(undefined)));
    if (!subject || subject.contentDigest !== request.definitionFingerprint)
      return denied('e2ee_schedule_not_authorized');
    const selected = readScheduleAuthorization(options.doc, manualRunKey)?.value as
      | Record<string, unknown>
      | undefined;
    if (
      !selected ||
      selected.definitionFingerprint !== request.definitionFingerprint ||
      selected.kind !== (manualRunKey ? 'manual' : 'definition') ||
      (manualRunKey !== undefined && selected.manualRunKey !== manualRunKey)
    )
      return denied('e2ee_schedule_not_authorized');
    if (selected.e2eeIntent === undefined) return denied('e2ee_signature_missing');
    const record = decodeE2eeIntentRecord(selected.e2eeIntent);
    if (!record || record.kind !== E2EE_INTENT_KIND.scheduleDeclaration)
      return denied('e2ee_signature_invalid');
    const ledgerHead = Bytes.recordHash(record.ledgerHead);
    if (Result.isFailure(ledgerHead)) return denied('e2ee_signature_invalid');
    const signerDeviceId = Buffer.from(record.signerDeviceId).toString('hex');
    let device = state.devices.get(signerDeviceId);
    if (!device && options.refreshLedger) {
      yield* Effect.result(options.refreshLedger);
      state = (yield* options.ledger()).inspectState();
      device = state.devices.get(signerDeviceId);
    }
    if (!device || device.kind === 'recovery') return denied('e2ee_schedule_not_authorized');
    const intentPayload = {
      ...subject,
      genesis: options.genesis,
      workspaceId: options.workspaceId,
      contentDigest: Buffer.from(subject.contentDigest, 'hex'),
      ledgerPosition: record.ledgerPosition,
      ledgerHead: ledgerHead.success,
    };
    if (
      Result.isFailure(
        verifyExecutionIntent(intentPayload, device.keyBundle.signingPublicKey, record.signature)
      )
    )
      return denied('e2ee_signature_invalid');
    if (options.checkLedgerClaim) {
      const signerDeviceIdBytes = Bytes.deviceId(record.signerDeviceId);
      if (Result.isFailure(signerDeviceIdBytes)) return denied('e2ee_signature_invalid');
      const signedBody = executionIntentBytes(intentPayload);
      const evidence = Result.isSuccess(signedBody)
        ? encodeCbor([signedBody.success, record.signature])
        : Result.fail(undefined);
      if (Result.isFailure(evidence)) return denied('e2ee_signature_invalid');
      pendingClaims.push({
        signerDeviceId: signerDeviceIdBytes.success,
        ledgerPosition: record.ledgerPosition,
        ledgerHead: ledgerHead.success,
        evidence: evidence.success,
      });
    }
    signers.push(Buffer.from(device.keyBundle.transportPublicKey).toString('hex'));
  }
  let localProjectId = options.executionTarget?.localProjectId;
  if (!options.executionTarget) {
    const definition = ScheduleDefinitionSchema.safeParse(document.definition);
    if (!definition.success) return denied('e2ee_schedule_not_authorized');
    if (definition.data.project?.kind === 'local')
      localProjectId = definition.data.project.localProjectId;
  }
  let checks: (() => boolean)[] = [];
  const isCurrent = () =>
    options.isExecutionOpen() && unchanged() && checks.every((check) => check());
  // A later principal's authenticated refresh can invalidate an earlier snapshot.
  // Recheck once using the now-populated requester caches, retaining every actor's fence.
  let authorized = false;
  for (let pass = 0; pass < 2; pass++) {
    checks = [];
    for (const signer of signers) {
      const authorization = yield* options.authorizeExecution(
        options.workspaceId,
        signer,
        localProjectId
      );
      if (authorization._tag !== 'Authorized') return authorization;
      if (authorization.isCurrent) checks.push(authorization.isCurrent);
    }
    if (isCurrent()) {
      authorized = true;
      break;
    }
  }
  if (!authorized) return denied('e2ee_schedule_not_authorized');
  if (options.checkLedgerClaim) {
    for (const pendingClaim of pendingClaims) {
      const claim = yield* options.checkLedgerClaim({
        ...pendingClaim,
        localProjectId,
      });
      if (claim.status === 'conflict') {
        return denied(claim.halted ? 'e2ee_fork_halted' : 'e2ee_ledger_fork_conflict');
      }
    }
  }
  return isCurrent() ? { _tag: 'Authorized', isCurrent } : denied('e2ee_schedule_not_authorized');
});
