import { turnExecutionDigest, type ScheduleAuthorizationRequest } from '@lody/shared';
import { existsSync } from 'node:fs';
import { Effect } from 'effect';
import { z } from 'zod';
import {
  RealtimeJournal,
  RealtimeJournalError,
  type RealtimeStartPermit,
} from './realtime-journal';

const attempt = <A>(body: () => A) => Effect.try({ try: body, catch: (cause) => cause });

export type RequesterAccess =
  | { allowed: true }
  | { allowed: false; reason: 'not_visible' | 'project_not_shared' };

/** The verified identity of a member who is not this machine's owner. */
export const encryptedMemberRequester = (cryptoUserId: string) => `e2ee-member:${cryptoUserId}`;
const memberRequesterPrefix = encryptedMemberRequester('');

/** Journal identity of one start: message ID plus the digest of what runs (owner decision
 * 2026-11-10). A retired never-started message has no digest. */
const retainedIntentSchema = z.tuple([
  z.literal(2),
  z.string(),
  z.string(),
  z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
]);

const intentSchema = z.object({
  workspaceId: z.string().min(1),
  sessionId: z.string().min(1),
  userTurnId: z.string().min(1),
  /** The identity `resolveRequester` verified; a row's own `userId` is display data. */
  requesterUserId: z.string().optional(),
  inputConfig: z.unknown().optional(),
  /** Every local project this machine resolved for the turn; empty means projectless. */
  localProjectIds: z.array(z.string().min(1)).optional(),
});
export type EncryptedExecutionIntent = z.infer<typeof intentSchema>;
/** The shape is structurally compatible with the workspace host freshness gate. */
export type ExecutionAuthorization =
  | {
      readonly _tag: 'Authorized';
      readonly isCurrent?: () => boolean;
      readonly principal?: 'owner' | 'member';
    }
  | { readonly _tag: 'Denied'; readonly reason: string };
/** The human-signed root shared by every hop of a machine-authored derivation. */
export type DerivationOrigin = { readonly sessionId: string; readonly userTurnId: string };
export type AuthorizeEncryptedExecution = (
  workspaceId: string,
  requesterDevice: string,
  localProjectId?: string
) => Effect.Effect<ExecutionAuthorization, unknown>;
export type VerifiedExecutionOriginal = {
  humanMemberInput?: boolean;
  requesterDevice: string;
  /** Historical ledger actor, never the UI account ID. */
  requesterCryptoUserId: string;
  /** Verified ledger device kind: a machine cannot stand in for a human root. */
  machineAuthored?: true;
  schedule?: ScheduleAuthorizationRequest;
  /** Present on machine-authored delegation; always points to the human-signed root. */
  derivedFrom?: DerivationOrigin;
};
/** Waiting on something that will arrive, never on time: a ledger read that could not complete. */
export type PendingExecutionOriginal = { state: 'pending-evidence' };
/** A definite refusal, shown to the user with its reason (owner decision 2026-11-10). */
export type EncryptedRefusalReason =
  | 'e2ee_signature_missing'
  | 'e2ee_signature_invalid'
  | 'e2ee_scope_mismatch'
  | 'e2ee_sender_not_authorized'
  | 'e2ee_machine_not_member'
  | 'e2ee_fork_halted'
  | 'e2ee_ledger_fork_conflict'
  | 'e2ee_ledger_claim_unverifiable';
export type RefusedExecutionOriginal = {
  state: 'refused';
  reason: 'e2ee_machine_not_shared' | EncryptedRefusalReason;
};
export type ResolveVerifiedExecutionOriginal = (
  intent: EncryptedExecutionIntent,
  lookup?: { readonly origin?: boolean; readonly pluginTool?: boolean }
) => Effect.Effect<
  VerifiedExecutionOriginal | PendingExecutionOriginal | RefusedExecutionOriginal | undefined,
  unknown
>;

export type EncryptedExecutionClaim =
  | {
      state: 'claimed';
      permit: RealtimeStartPermit;
      /** `owner` only when the verified signer belongs to this machine owner's
       * membership; anything else, including an unstated principal, is `member`.
       * `derived` retains a shared member root's authority across further delegation. */
      principal: 'owner' | 'member' | 'derived';
      /** The member's verified device, for derivation and agent control. */
      origin?: { readonly requesterDevice: string };
    }
  | { state: 'denied'; reason?: 'e2ee_machine_not_shared' | EncryptedRefusalReason }
  | { state: 'uncertain' | 'completed' | 'pending-evidence' };

const continuationSchema = z.object({
  workspaceId: z.string().min(1),
  sessionId: z.string().min(1),
  inputId: z.string().min(1),
  requesterUserId: z.string().min(1),
  sourceTurnIds: z.array(z.string().min(1)).min(1),
  localProjectIds: z.array(z.string().min(1)).optional(),
});
export type EncryptedContinuationIntent = z.infer<typeof continuationSchema>;
/** `partial`: nothing was claimed; the caller removes these sources' results and claims again. */
export type EncryptedContinuationClaim =
  | EncryptedExecutionClaim
  | { state: 'partial'; denied: readonly string[] };
type ContinuationSource =
  | {
      state: 'authorized';
      principal: 'owner' | 'member';
      device: string;
      root?: DerivationOrigin;
      isCurrent: () => boolean;
    }
  | { state: 'pending-evidence' }
  | { state: 'denied'; reason?: 'e2ee_machine_not_shared' | EncryptedRefusalReason };

/** One owner per encrypted workspace. Journal opening stays lazy so a broken
 * execution log never prevents content sync or another workspace from starting. */
export function makeEncryptedAgentExecution(options: {
  genesis: string;
  workspaceId: string;
  targetMachineId: string;
  journal: () => RealtimeJournal;
  authorizeExecution?: AuthorizeEncryptedExecution;
  authorizeSchedule?: (
    request: ScheduleAuthorizationRequest,
    localProjectId?: string
  ) => Effect.Effect<ExecutionAuthorization, unknown>;
  isExecutionOpen?: () => boolean;
  resolveVerifiedOriginal: ResolveVerifiedExecutionOriginal;
  /** This machine's own signing key (hex): the only author of derived inputs. */
  selfDevice?: string;
  /** This machine's account. Host-scoped credentials and identity follow it, so only
   * its owner principal may run a turn that names it as requester. */
  machineUserId: string;
  /** Verified-ledger identity. Without it, turns keep the requester their caller names. */
  ledgerIdentity?: {
    /** Whether a device belongs to this machine's owner. */
    ownsDevice: (device: string) => Effect.Effect<boolean, unknown>;
    /** A member's current device. */
    memberDevice: (cryptoUserId: string) => Effect.Effect<string | undefined, unknown>;
  };
  /** Whether this machine's own device may reach another machine. */
  authorizeMachineTarget?: (machineId: string) => Effect.Effect<boolean, unknown>;
  /** New execution evidence: one document's frame (room ID) or a confirmed ledger read. */
  subscribeEvidence?: (listener: (roomId?: string) => void) => () => void;
  /** Observation only, after the committed actual-start claim. */
  onClaim?: (userTurnId: string) => void;
}) {
  const hex64 = /^[0-9a-f]{64}$/;
  const observeClaim = (id: string) => {
    try {
      options.onClaim?.(id);
    } catch {
      /* Diagnostics never change execution. */
    }
  };
  // Each lookup verifies the signed row in its workspace, including its provenance.
  const readOrigin = (ref: DerivationOrigin) =>
    options.resolveVerifiedOriginal(
      { workspaceId: options.workspaceId, sessionId: ref.sessionId, userTurnId: ref.userTurnId },
      { origin: true }
    );
  const verifiedOrigin = Effect.fnUntraced(function* (ref: DerivationOrigin) {
    const origin = yield* readOrigin(ref);
    if (!origin || 'state' in origin || !hex64.test(origin.requesterDevice)) return undefined;
    return origin;
  });
  const authorizeAll = Effect.fnUntraced(function* (
    authorize: AuthorizeEncryptedExecution,
    workspaceId: string,
    device: string,
    localProjectIds: readonly string[] | undefined
  ): Effect.fn.Return<ExecutionAuthorization, unknown> {
    const targets: readonly (string | undefined)[] = localProjectIds?.length
      ? [...new Set(localProjectIds)]
      : [undefined];
    const fences: (() => boolean)[] = [];
    // Owner identity survives only if every grant names the owner principal.
    let owner = true;
    for (const target of targets) {
      const result = yield* authorize(workspaceId, device, target);
      if (result._tag !== 'Authorized') return result;
      if (result.isCurrent) fences.push(result.isCurrent);
      if (result.principal !== 'owner') owner = false;
    }
    return {
      _tag: 'Authorized',
      ...(fences.length ? { isCurrent: () => fences.every((current) => current()) } : {}),
      ...(owner ? { principal: 'owner' as const } : {}),
    };
  });
  /** Resolve a driving turn to its signed root, then recheck that root's authority.
   * Stored derivations stay flat and human-rooted; Owner machine inputs continue without a root. */
  const resolveDerivationOrigin = Effect.fnUntraced(function* (ref: DerivationOrigin) {
    const driving = yield* verifiedOrigin(ref);
    if (!driving || !options.authorizeExecution) return undefined;
    if (driving.derivedFrom && (driving.requesterDevice !== options.selfDevice || driving.schedule))
      return undefined;
    const rootRef = driving.derivedFrom ?? ref;
    const root = driving.derivedFrom ? yield* verifiedOrigin(rootRef) : driving;
    if (
      !root ||
      root.derivedFrom ||
      (root.schedule && root.requesterDevice !== options.selfDevice) ||
      (driving.derivedFrom &&
        (root.machineAuthored || root.schedule || root.requesterDevice === options.selfDevice))
    )
      return undefined;
    const grant = yield* options.authorizeExecution(options.workspaceId, root.requesterDevice);
    if (grant._tag !== 'Authorized' || grant.isCurrent?.() === false) return undefined;
    if (root.machineAuthored && grant.principal !== 'owner') return undefined;
    return {
      principal: grant.principal === 'owner' ? ('owner' as const) : ('member' as const),
      ...(!root.machineAuthored && root.requesterDevice !== options.selfDevice
        ? { origin: rootRef }
        : {}),
    };
  });
  const classifyOrigin = (ref: DerivationOrigin) =>
    resolveDerivationOrigin(ref).pipe(
      Effect.map((resolved) => resolved?.principal ?? ('denied' as const))
    );
  /** Agent control on behalf of a shared member: that member's own rights for every
   * project the running turn reaches, under the same freshness gate as execution. */
  const authorizeAgentControl = (requesterDevice: string, localProjectIds?: readonly string[]) =>
    options.authorizeExecution && hex64.test(requesterDevice)
      ? authorizeAll(
          options.authorizeExecution,
          options.workspaceId,
          requesterDevice,
          localProjectIds
        ).pipe(
          Effect.map((result) => result._tag === 'Authorized' && result.isCurrent?.() !== false)
        )
      : Effect.succeed(false);
  /** Who a verified input runs as. This machine's own rows keep the requester it wrote. */
  const verifiedRequester = Effect.fnUntraced(function* (
    verified: VerifiedExecutionOriginal
  ): Effect.fn.Return<string | PendingExecutionOriginal | undefined, unknown> {
    if (verified.derivedFrom) {
      const origin = yield* readOrigin(verified.derivedFrom);
      if (origin && 'state' in origin)
        return origin.state === 'pending-evidence' ? origin : undefined;
      if (
        !origin ||
        !hex64.test(origin.requesterDevice) ||
        origin.derivedFrom ||
        origin.machineAuthored ||
        origin.schedule ||
        origin.requesterDevice === options.selfDevice ||
        !options.authorizeExecution
      )
        return undefined;
      const grant = yield* options.authorizeExecution(options.workspaceId, origin.requesterDevice);
      if (grant._tag !== 'Authorized')
        return grant.reason === 'unavailable' ? { state: 'pending-evidence' as const } : undefined;
      if (grant.isCurrent?.() === false) return undefined;
      return grant.principal === 'owner'
        ? options.machineUserId
        : encryptedMemberRequester(origin.requesterCryptoUserId);
    }
    if (verified.requesterDevice === options.selfDevice || !options.ledgerIdentity)
      return undefined;
    return (yield* options.ledgerIdentity.ownsDevice(verified.requesterDevice))
      ? options.machineUserId
      : encryptedMemberRequester(verified.requesterCryptoUserId);
  });
  const resolveRequester = Effect.fnUntraced(function* (
    input: EncryptedExecutionIntent
  ): Effect.fn.Return<{ state: 'pending' | 'denied' } | { userId?: string }, unknown> {
    const intent = yield* attempt(() => intentSchema.parse(input));
    const verified = yield* options.resolveVerifiedOriginal(intent);
    // A refused signer goes on to the claim, which records the reason; never wait on it.
    if (verified && 'state' in verified)
      return { state: verified.state === 'refused' ? 'denied' : 'pending' };
    if (!verified) return { state: 'denied' };
    const userId = yield* verifiedRequester(verified);
    if (typeof userId === 'object') return { state: 'pending' };
    if (verified.derivedFrom && userId === undefined) return { state: 'denied' };
    return userId === undefined ? {} : { userId };
  });
  /** Local machine access for a verified requester; the service is never asked. */
  const verifyRequesterAccess = Effect.fnUntraced(function* (
    requesterUserId: string,
    localProjectId?: string
  ): Effect.fn.Return<RequesterAccess, unknown> {
    if (requesterUserId === options.machineUserId) return { allowed: true };
    const denied = { allowed: false, reason: 'not_visible' } as const;
    if (!requesterUserId.startsWith(memberRequesterPrefix)) return denied;
    if (!options.authorizeExecution || !options.ledgerIdentity) return denied;
    const device = yield* options.ledgerIdentity.memberDevice(
      requesterUserId.slice(memberRequesterPrefix.length)
    );
    if (!device) return denied;
    const result = yield* authorizeAll(
      options.authorizeExecution,
      options.workspaceId,
      device,
      localProjectId ? [localProjectId] : undefined
    );
    if (result._tag !== 'Authorized')
      return localProjectId ? { allowed: false, reason: 'project_not_shared' } : denied;
    return result.isCurrent?.() === false ? denied : { allowed: true };
  });
  /** Another machine: only this machine's owner reaches it, through the local policy. */
  const verifyMachineTarget = Effect.fnUntraced(function* (
    requesterUserId: string,
    machineId: string
  ): Effect.fn.Return<RequesterAccess, unknown> {
    const denied = { allowed: false, reason: 'not_visible' } as const;
    if (requesterUserId !== options.machineUserId || !options.authorizeMachineTarget) return denied;
    return (yield* options.authorizeMachineTarget(machineId)) ? { allowed: true } : denied;
  });
  /** Automation admission spends an owner's rule, so it needs this machine's own input. */
  const automationEvidence = Effect.fnUntraced(function* (
    input: EncryptedExecutionIntent
  ): Effect.fn.Return<'verified' | 'pending' | 'denied', unknown> {
    const verified = yield* options.resolveVerifiedOriginal(
      yield* attempt(() => intentSchema.parse(input))
    );
    if (verified && 'state' in verified) return verified.state === 'refused' ? 'denied' : 'pending';
    return verified?.requesterDevice === options.selfDevice ? 'verified' : 'denied';
  });
  const claim = Effect.fnUntraced(function* (
    input: EncryptedExecutionIntent
  ): Effect.fn.Return<EncryptedExecutionClaim, unknown> {
    const intent = yield* attempt(() => intentSchema.parse(input));
    if (intent.workspaceId !== options.workspaceId)
      return yield* Effect.fail(new RealtimeJournalError('identity_conflict'));
    const key = {
      genesis: options.genesis,
      workspaceId: intent.workspaceId,
      targetMachineId: options.targetMachineId,
      requestId: `agent-start:${intent.userTurnId}`,
    };
    // Stable business evidence, separate from each transport's request. No prompt,
    // plaintext response or transport request ID belongs here; only the content digest.
    const digest = turnExecutionDigest({ inputConfig: intent.inputConfig }) ?? null;
    const frame = Buffer.from(JSON.stringify([2, intent.sessionId, intent.userTurnId, digest]));
    const journal = yield* attempt(options.journal);
    const read = () => {
      const retained = journal.read(key);
      if (retained) {
        const saved = retainedIntentSchema.parse(
          JSON.parse(Buffer.from(retained.frame).toString('utf8'))
        );
        if (saved[1] !== intent.sessionId || saved[2] !== intent.userTurnId)
          throw new RealtimeJournalError('identity_conflict');
      }
      return retained;
    };
    let retained = yield* attempt(read);
    // One start per message ID: a started, finished or retired ID never starts again,
    // whatever content a later edit carries.
    if (retained && retained.state !== 'received') return { state: retained.state };
    if (options.isExecutionOpen?.() === false) return { state: 'denied' };
    const verified = yield* options.resolveVerifiedOriginal(intent);
    if (verified && 'state' in verified)
      return verified.state === 'refused'
        ? { state: 'denied', reason: verified.reason }
        : { state: 'pending-evidence' };
    if (!verified || !hex64.test(verified.requesterDevice)) return { state: 'denied' };
    const config = intent.inputConfig as { _lodyAutomation?: unknown } | undefined;
    if (config?._lodyAutomation !== undefined && verified.requesterDevice !== options.selfDevice)
      return { state: 'denied' };
    const authorizeExecution = options.authorizeExecution;
    if (!authorizeExecution) return { state: 'denied' };
    // A derived input uses its human root's current rights. Only this machine may
    // author it, and the stored reference must already point directly to the root.
    let authorityDevice = verified.requesterDevice;
    let originRef: DerivationOrigin | undefined;
    let originRequester: string | undefined;
    if (verified.derivedFrom) {
      if (
        !options.selfDevice ||
        verified.requesterDevice !== options.selfDevice ||
        verified.schedule
      )
        return { state: 'denied' };
      const origin = yield* readOrigin(verified.derivedFrom);
      if (origin && 'state' in origin)
        return { state: origin.state === 'pending-evidence' ? 'pending-evidence' : 'denied' };
      if (
        !origin ||
        !hex64.test(origin.requesterDevice) ||
        origin.derivedFrom ||
        origin.machineAuthored ||
        origin.schedule ||
        origin.requesterDevice === options.selfDevice
      )
        return { state: 'denied' };
      originRef = verified.derivedFrom;
      authorityDevice = origin.requesterDevice;
      // The final authorization below determines whether the root is owner or member.
      originRequester = encryptedMemberRequester(origin.requesterCryptoUserId);
    }
    // Each touched project needs its own switch; every grant's fence must still hold.
    const authorizeTargets = (authorize: AuthorizeEncryptedExecution) =>
      authorizeAll(authorize, intent.workspaceId, authorityDevice, intent.localProjectIds);
    // A ledger read that could not complete decides nothing: the turn waits and the
    // watcher rechecks on the next confirmed read or its fallback timer.
    const unavailable = () => Effect.succeed({ state: 'pending-evidence' as const });
    let authorization = yield* authorizeTargets(authorizeExecution);
    if (authorization._tag !== 'Authorized')
      return authorization.reason === 'e2ee_machine_not_shared'
        ? { state: 'denied', reason: 'e2ee_machine_not_shared' }
        : authorization.reason === 'unavailable'
          ? yield* unavailable()
          : authorization.reason === 'not-authorized'
            ? { state: 'denied', reason: 'e2ee_sender_not_authorized' }
            : authorization.reason === 'e2ee_machine_not_member' ||
                authorization.reason === 'e2ee_fork_halted' ||
                authorization.reason === 'e2ee_ledger_fork_conflict' ||
                authorization.reason === 'e2ee_ledger_claim_unverifiable'
              ? { state: 'denied', reason: authorization.reason }
              : { state: 'denied' };
    let scheduleCurrent: (() => boolean) | undefined;
    if (verified.schedule) {
      if (!options.authorizeSchedule) return { state: 'denied' };
      const authorizeSchedule = options.authorizeSchedule;
      const scheduleRequest = verified.schedule;
      const schedule = yield* authorizeTargets((_workspaceId, _device, target) =>
        authorizeSchedule(scheduleRequest, target)
      );
      if (schedule._tag !== 'Authorized')
        return {
          state: schedule.reason === 'unavailable' ? 'pending-evidence' : 'denied',
          ...(schedule.reason === 'e2ee_machine_not_shared'
            ? { reason: 'e2ee_machine_not_shared' as const }
            : schedule.reason === 'e2ee_signature_missing' ||
                schedule.reason === 'e2ee_signature_invalid' ||
                schedule.reason === 'e2ee_fork_halted' ||
                schedule.reason === 'e2ee_ledger_fork_conflict' ||
                schedule.reason === 'e2ee_ledger_claim_unverifiable'
              ? { reason: schedule.reason }
              : {}),
        };
      scheduleCurrent = schedule.isCurrent;
      // Schedule signer refreshes may advance the ledger snapshot. Recheck the
      // turn signer without dropping the independent Schedule source fences.
      authorization = yield* authorizeTargets(authorizeExecution);
      if (authorization._tag !== 'Authorized') {
        if (authorization.reason === 'unavailable') return yield* unavailable();
        return {
          state: 'denied',
          ...(authorization.reason === 'e2ee_machine_not_shared' ||
          authorization.reason === 'e2ee_fork_halted' ||
          authorization.reason === 'e2ee_ledger_fork_conflict' ||
          authorization.reason === 'e2ee_ledger_claim_unverifiable'
            ? { reason: authorization.reason }
            : {}),
        };
      }
    }
    // Authorization can yield. Re-read before receive so concurrent channels share one
    // record; a different signer or content under the same ID is a conflict.
    retained = yield* attempt(read);
    if (retained && retained.state !== 'received') return { state: retained.state };
    if (
      retained &&
      (retained.requester !== verified.requesterDevice ||
        !Buffer.from(retained.frame).equals(frame))
    )
      return yield* Effect.fail(new RealtimeJournalError('identity_conflict'));
    const request = retained ?? {
      ...key,
      requester: verified.requesterDevice,
      expiresAt: 0,
      frame,
    };
    const executionCurrent = authorization.isCurrent;
    const principal =
      originRef && authorization.principal !== 'owner'
        ? ('derived' as const)
        : authorization.principal === 'owner'
          ? ('owner' as const)
          : ('member' as const);
    if (principal !== 'owner' && intent.requesterUserId === options.machineUserId)
      return { state: 'denied' };
    const expectedRequester = !options.ledgerIdentity
      ? undefined
      : originRef && authorization.principal === 'owner'
        ? options.machineUserId
        : (originRequester ??
          (verified.requesterDevice === options.selfDevice
            ? undefined
            : principal === 'owner'
              ? options.machineUserId
              : encryptedMemberRequester(verified.requesterCryptoUserId)));
    if (expectedRequester !== undefined && intent.requesterUserId !== expectedRequester)
      return { state: 'denied' };
    return yield* attempt(() => {
      // No await between the terminal lifecycle fence and the durable start.
      if (
        options.isExecutionOpen?.() === false ||
        executionCurrent?.() === false ||
        scheduleCurrent?.() === false
      )
        return { state: 'denied' as const };
      journal.receive(request);
      if (
        originRef &&
        authorization.principal !== 'owner' &&
        !journal.reserveDerivation(request, originRef)
      )
        return { state: 'denied' as const };
      const result = journal.claim(request);
      // Execution records carry no deadline, so the journal never reports one expired.
      if (result.state === 'expired') return { state: 'denied' as const };
      if (result.state === 'claimed') observeClaim(intent.userTurnId);
      return result.state === 'existing'
        ? {
            state:
              result.record.state === 'completed' ? ('completed' as const) : ('uncertain' as const),
          }
        : {
            ...result,
            principal,
            ...(principal === 'member' || principal === 'derived'
              ? { origin: { requesterDevice: authorityDevice } }
              : {}),
          };
    });
  });
  const deniedFor = (
    reason: string
  ): Extract<ContinuationSource, { state: 'denied' | 'pending-evidence' }> =>
    reason === 'unavailable'
      ? { state: 'pending-evidence' }
      : reason === 'e2ee_machine_not_shared'
        ? { state: 'denied', reason: 'e2ee_machine_not_shared' }
        : reason === 'not-authorized'
          ? { state: 'denied', reason: 'e2ee_sender_not_authorized' }
          : reason === 'e2ee_machine_not_member' ||
              reason === 'e2ee_fork_halted' ||
              reason === 'e2ee_ledger_fork_conflict' ||
              reason === 'e2ee_ledger_claim_unverifiable'
            ? { state: 'denied', reason }
            : { state: 'denied' };
  const authorizeContinuationSource = Effect.fnUntraced(function* (
    ref: DerivationOrigin,
    requesterUserId: string,
    localProjectIds: readonly string[] | undefined
  ): Effect.fn.Return<ContinuationSource, unknown> {
    const authorizeExecution = options.authorizeExecution;
    if (!authorizeExecution || !options.selfDevice) return { state: 'denied' };
    const driving = yield* readOrigin(ref);
    if (driving && 'state' in driving)
      return driving.state === 'pending-evidence'
        ? { state: 'pending-evidence' }
        : { state: 'denied', reason: driving.reason };
    if (!driving || !hex64.test(driving.requesterDevice)) return { state: 'denied' };
    let root = driving;
    let rootRef = ref;
    if (driving.derivedFrom) {
      if (driving.requesterDevice !== options.selfDevice || driving.schedule)
        return { state: 'denied' };
      const origin = yield* readOrigin(driving.derivedFrom);
      if (origin && 'state' in origin)
        return origin.state === 'pending-evidence'
          ? { state: 'pending-evidence' }
          : { state: 'denied', reason: origin.reason };
      if (
        !origin ||
        !hex64.test(origin.requesterDevice) ||
        origin.derivedFrom ||
        origin.machineAuthored ||
        origin.schedule ||
        origin.requesterDevice === options.selfDevice
      )
        return { state: 'denied' };
      root = origin;
      rootRef = driving.derivedFrom;
    }
    if (root.schedule && root.requesterDevice !== options.selfDevice) return { state: 'denied' };
    const grant = yield* authorizeAll(
      authorizeExecution,
      options.workspaceId,
      root.requesterDevice,
      localProjectIds
    );
    if (grant._tag !== 'Authorized') return deniedFor(grant.reason);
    const fences = [grant.isCurrent];
    if (root.schedule) {
      const authorizeSchedule = options.authorizeSchedule;
      const scheduleRequest = root.schedule;
      if (!authorizeSchedule) return { state: 'denied' };
      const schedule = yield* authorizeAll(
        (_workspaceId, _device, target) => authorizeSchedule(scheduleRequest, target),
        options.workspaceId,
        root.requesterDevice,
        localProjectIds
      );
      if (schedule._tag !== 'Authorized') return deniedFor(schedule.reason);
      fences.push(schedule.isCurrent);
    }
    const isCurrent = () => fences.every((current) => current?.() !== false);
    if (!isCurrent()) return { state: 'denied' };
    const humanRoot = !root.machineAuthored && root.requesterDevice !== options.selfDevice;
    if (!humanRoot && grant.principal !== 'owner') return { state: 'denied' };
    const principal = grant.principal === 'owner' ? ('owner' as const) : ('member' as const);
    if (options.ledgerIdentity && humanRoot) {
      const expected =
        principal === 'owner'
          ? options.machineUserId
          : encryptedMemberRequester(root.requesterCryptoUserId);
      if (requesterUserId !== expected) return { state: 'denied' };
    }
    if (principal !== 'owner' && requesterUserId === options.machineUserId)
      return { state: 'denied' };
    return {
      state: 'authorized',
      principal,
      device: root.requesterDevice,
      ...(humanRoot && principal === 'member' ? { root: rootRef } : {}),
      isCurrent,
    };
  });
  const claimContinuation = Effect.fnUntraced(function* (
    input: EncryptedContinuationIntent
  ): Effect.fn.Return<EncryptedContinuationClaim, unknown> {
    const intent = yield* attempt(() => continuationSchema.parse(input));
    if (intent.workspaceId !== options.workspaceId)
      return yield* Effect.fail(new RealtimeJournalError('identity_conflict'));
    const selfDevice = options.selfDevice;
    if (!selfDevice || !hex64.test(selfDevice)) return { state: 'denied' };
    const key = {
      genesis: options.genesis,
      workspaceId: intent.workspaceId,
      targetMachineId: options.targetMachineId,
      requestId: `agent-start:${intent.inputId}`,
    };
    const frame = Buffer.from(JSON.stringify([2, intent.sessionId, intent.inputId, null]));
    const journal = yield* attempt(options.journal);
    const read = () => {
      const retained = journal.read(key);
      if (retained) {
        const saved = retainedIntentSchema.parse(
          JSON.parse(Buffer.from(retained.frame).toString('utf8'))
        );
        if (saved[1] !== intent.sessionId || saved[2] !== intent.inputId)
          throw new RealtimeJournalError('identity_conflict');
      }
      return retained;
    };
    let retained = yield* attempt(read);
    if (retained && retained.state !== 'received') return { state: retained.state };
    if (options.isExecutionOpen?.() === false) return { state: 'denied' };
    const sources = [...new Set(intent.sourceTurnIds)];
    const verdicts: Array<readonly [string, ContinuationSource]> = [];
    for (const sourceTurnId of sources)
      verdicts.push([
        sourceTurnId,
        yield* authorizeContinuationSource(
          { sessionId: intent.sessionId, userTurnId: sourceTurnId },
          intent.requesterUserId,
          intent.localProjectIds
        ),
      ]);
    if (verdicts.some(([, verdict]) => verdict.state === 'pending-evidence'))
      return { state: 'pending-evidence' };
    const authorized = verdicts.flatMap(([sourceTurnId, verdict]) =>
      verdict.state === 'authorized' ? [{ sourceTurnId, ...verdict }] : []
    );
    const denied = verdicts.flatMap(([sourceTurnId, verdict]) =>
      verdict.state === 'denied' ? [{ sourceTurnId, reason: verdict.reason }] : []
    );
    if (!authorized.length)
      return { state: 'denied', ...(denied[0]?.reason ? { reason: denied[0].reason } : {}) };
    if (denied.length) return { state: 'partial', denied: denied.map((d) => d.sourceTurnId) };
    retained = yield* attempt(read);
    if (retained && retained.state !== 'received') return { state: retained.state };
    if (
      retained &&
      (retained.requester !== selfDevice || !Buffer.from(retained.frame).equals(frame))
    )
      return yield* Effect.fail(new RealtimeJournalError('identity_conflict'));
    const request = retained ?? { ...key, requester: selfDevice, expiresAt: 0, frame };
    const member = authorized.find((source) => source.principal === 'member');
    return yield* attempt((): EncryptedContinuationClaim => {
      if (options.isExecutionOpen?.() === false || authorized.some((source) => !source.isCurrent()))
        return { state: 'denied' };
      journal.receive(request);
      const exhausted = authorized.filter(
        (source) => source.root && !journal.reserveDerivation(request, source.root)
      );
      if (exhausted.length)
        return exhausted.length === authorized.length
          ? { state: 'denied' }
          : { state: 'partial', denied: exhausted.map((source) => source.sourceTurnId) };
      const result = journal.claim(request);
      if (result.state === 'expired') return { state: 'denied' };
      if (result.state === 'existing')
        return { state: result.record.state === 'completed' ? 'completed' : 'uncertain' };
      observeClaim(intent.inputId);
      return member
        ? { ...result, principal: 'derived', origin: { requesterDevice: member.device } }
        : { ...result, principal: 'owner' };
    });
  });
  /** A message cancelled before it started never starts later, even if its row turns
   * pending again (owner decision 2026-11-10). A started or finished ID is unchanged. */
  const retire = (input: { sessionId: string; userTurnId: string }) =>
    attempt(() => {
      const journal = options.journal();
      const key = {
        genesis: options.genesis,
        workspaceId: options.workspaceId,
        targetMachineId: options.targetMachineId,
        requestId: `agent-start:${input.userTurnId}`,
      };
      if (journal.read(key)) return;
      const request = {
        ...key,
        requester: 'retired',
        expiresAt: 0,
        frame: Buffer.from(JSON.stringify([2, input.sessionId, input.userTurnId, null])),
      };
      journal.receive(request);
      const claimed = journal.claim(request);
      if (claimed.state === 'claimed')
        journal.finish(claimed.permit, Buffer.from('{"state":"retired"}'));
    });
  /** Inspect restart evidence without authorizing or claiming another execution. */
  const readState = (input: { sessionId: string; userTurnId: string }) =>
    attempt(() => {
      const record = options.journal().read({
        genesis: options.genesis,
        workspaceId: options.workspaceId,
        targetMachineId: options.targetMachineId,
        requestId: `agent-start:${input.userTurnId}`,
      });
      if (!record) return undefined;
      const saved = retainedIntentSchema.parse(
        JSON.parse(Buffer.from(record.frame).toString('utf8'))
      );
      if (saved[1] !== input.sessionId || saved[2] !== input.userTurnId)
        throw new RealtimeJournalError('identity_conflict');
      return record.state;
    });
  const complete = (permit: RealtimeStartPermit) =>
    attempt(() => {
      options.journal().finish(permit, Buffer.from('{"state":"settled"}'));
    });
  return {
    claim,
    claimContinuation,
    readState,
    complete,
    retire,
    classifyOrigin,
    resolveDerivationOrigin,
    authorizePluginToolRoot: Effect.fnUntraced(function* (
      origin: DerivationOrigin,
      projects: readonly string[]
    ) {
      const root = yield* options.resolveVerifiedOriginal(
        {
          workspaceId: options.workspaceId,
          sessionId: origin.sessionId,
          userTurnId: origin.userTurnId,
        },
        { origin: true, pluginTool: true }
      );
      if (
        !root ||
        'state' in root ||
        !root.humanMemberInput ||
        root.derivedFrom ||
        root.schedule ||
        root.machineAuthored ||
        !projects.length ||
        !options.authorizeExecution
      )
        return undefined;
      const grant = yield* authorizeAll(
        options.authorizeExecution,
        options.workspaceId,
        root.requesterDevice,
        projects
      );
      if (grant._tag !== 'Authorized' || !grant.isCurrent?.()) return undefined;
      return {
        device: root.requesterDevice,
        userId:
          grant.principal === 'owner'
            ? options.machineUserId
            : encryptedMemberRequester(root.requesterCryptoUserId),
        isCurrent: grant.isCurrent,
      };
    }),
    authorizeAgentControl,
    automationEvidence,
    resolveRequester,
    verifyRequesterAccess,
    verifyMachineTarget,
    subscribeEvidence: options.subscribeEvidence,
  };
}
export type EncryptedAgentExecution = ReturnType<typeof makeEncryptedAgentExecution>;

/** Provision only when neither the main file nor retained control evidence
 * exists. A missing main file after use is a fault, never a fresh empty log. */
export function lazyExecutionJournal(filename: string, now: () => number): () => RealtimeJournal {
  let journal: RealtimeJournal | undefined;
  return () => {
    if (journal) return journal;
    if (existsSync(filename) || existsSync(`${filename}.control.sqlite`))
      return (journal = new RealtimeJournal(filename, now));
    try {
      return (journal = RealtimeJournal.create(filename, now));
    } catch (cause) {
      if (
        cause instanceof RealtimeJournalError &&
        cause.cause instanceof Error &&
        'code' in cause.cause &&
        cause.cause.code === 'EEXIST'
      )
        return (journal = new RealtimeJournal(filename, now));
      throw cause;
    }
  };
}
