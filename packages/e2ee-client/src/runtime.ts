import { Cause, Effect, Exit, Result, Semaphore, type Layer } from 'effect';
import type {
  E2eeWorkspaceRuntime,
  E2eeRuntimeStatus,
  E2eeContentRoom,
  E2eeMemberKeyDelivery,
} from '@lody/platform';
import { encryptedContentRoom } from '@lody/shared/workspace-streams-content';
import {
  Bytes,
  decodeRecord,
  exportVerifiedState,
  hasVerifiedTip,
  hashRecordBytes,
  inspectContentFrame,
  isWebAssemblyCryptoAvailable,
  deviceIdHex,
  deviceIdOf,
  type LedgerView,
} from '@lody/e2ee-core/protocol';
import { ContentError } from '@lody/e2ee-core';
import {
  ACCOUNT_APPROVAL_REFRESH_TIMEOUT_MS,
  KEY_DELIVERY_RETRY_DELAYS,
  personalHostAccountPairing,
  type AccountPairingIdentityHost,
} from './account-requester';
import { makeOwnedPersonalDeviceHost, type PersonalHostPorts } from './owned-host';
import { PersonalPairingOfferSchema, type PersonalPairingOffer } from './pairing';
import {
  accessLossError,
  fail,
  findAccessLoss,
  PersonalAccessLoss,
  PersonalRuntimeFailure,
  verifiedAccessLoss,
} from './errors';
import { fromHex, toHex } from './bytes';
import { captureSeal, captureOpen, capturePage } from './runtime-input';
import type { PersonalKeyRoundMode } from './maintenance';
import { startOpenKeyRound, type OpenKeyRoundOptions } from './open-key-round';

const isAllowedGatewayUrl = (rawUrl: unknown): boolean => {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  const url = new URL(rawUrl);
  if (url.protocol === 'https:') return true;
  return (
    url.protocol === 'http:' &&
    (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]')
  );
};

const requesters = new WeakMap<E2eeWorkspaceRuntime, AccountPairingIdentityHost>();
/** Purpose-bound account-pairing operations on this runtime's existing owned host.
 * Returns null for foreign runtimes; never constructs another identity owner. */
export const personalRuntimeAccountRequester = (runtime: E2eeWorkspaceRuntime) =>
  requesters.get(runtime) ?? null;

type Host = Effect.Success<ReturnType<typeof makeOwnedPersonalDeviceHost>>;
type Session = Effect.Success<ReturnType<Host['open']>>;
/** Recovery uses the same identity owner as content and account approval. */
export interface PersonalRuntimeRecovery {
  restore(input: Parameters<Host['restoreRecovery']>[0]): ReturnType<Host['restoreRecovery']>;
  setup(input: Parameters<Session['setupRecovery']>[0]): ReturnType<Session['setupRecovery']>;
  revokeOtherRecoveryDevices(
    input: Parameters<Session['revokeOtherRecoveryDevices']>[0]
  ): ReturnType<Session['revokeOtherRecoveryDevices']>;
  abandonRecovery(
    input: Parameters<Session['abandonRecovery']>[0]
  ): ReturnType<Session['abandonRecovery']>;
}
const recoveries = new WeakMap<E2eeWorkspaceRuntime, PersonalRuntimeRecovery>();
export const personalRuntimeRecovery = (runtime: E2eeWorkspaceRuntime) =>
  recoveries.get(runtime) ?? null;

const keyReceivers = new WeakMap<
  E2eeWorkspaceRuntime,
  (workspaceId: string) => Promise<E2eeRuntimeStatus>
>();
/** Lightweight key-only reception on an already-open session (no leading full history fetch). */
export const personalRuntimeReceiveKeys = (runtime: E2eeWorkspaceRuntime) =>
  keyReceivers.get(runtime) ?? null;
/** Real application ports for one pinned workspace. No backend or identity creation is implicit. */
export interface PersonalRuntimeOptions<E> {
  /** Advertise remote CLI pairing only with actual persistent platform ports. */
  readonly remoteMachinePairing?: boolean;
  readonly accountId: string;
  readonly workspaceId: string;
  readonly genesisHash: string;
  readonly ports: Layer.Layer<PersonalHostPorts, E>;
  /** Local retained original only. The host re-verifies it and refuses missing ready custody. */
  readonly retainedOffer: () => Effect.Effect<PersonalPairingOffer | null, unknown>;
  /** Live account identity. A token/login is never desktop approval. */
  readonly account: (options?: {
    token?: string;
  }) => Effect.Effect<{ userId: string; source: 'network' | 'offline' } | null, unknown>;
  /** Local original rows, not a second remote history authority. Each hash/absolute position is checked against the genuine view. */
  readonly ledgerRecords: (
    view: LedgerView
  ) => Effect.Effect<readonly { position: number; record: Uint8Array }[], unknown>;
  /** Application entry executor. Keeps Effect execution out of native composition; retain its environment through confirmed Scope retirement. */
  readonly run: <A>(program: Effect.Effect<A, unknown>) => Promise<A>;
  /** Optional real creation host; never supplied for a pairing-only assembly. */
  readonly recordCreated?: (
    input: Parameters<E2eeWorkspaceRuntime['recordCreated']>[0]
  ) => Effect.Effect<void, unknown>;
  /** Member key delivery's due-retry schedule; tests inject `sleep` instead of waiting. */
  readonly keyDeliveryRetry?: {
    readonly delays?: readonly number[];
    readonly sleep?: (ms: number) => Effect.Effect<void>;
  };
  /** The background key round after an open: its start delay and minimum spacing in
   * milliseconds; tests inject `sleep` instead of waiting. */
  readonly openKeyRound?: OpenKeyRoundOptions;
  /** Bounded local diagnostics for background work no caller awaits. */
  readonly diagnostics?: (scope: string, cause: unknown) => void;
}

/**
 * Existing platform contract over the owned personal host. The consumer Scope owns
 * the complete host Layer; close timeouts retain its recovery owner. A reader lease
 * is only local ownership, never authority. No call opens ordinary transport.
 */
export const makePersonalWorkspaceRuntime = Effect.fnUntraced(function* <E>(
  configuration: PersonalRuntimeOptions<E>
) {
  const options = Object.freeze({ ...configuration });
  const { accountId, workspaceId, genesisHash } = options;
  if (!accountId || !workspaceId || !/^[0-9a-f]{64}$/.test(genesisHash))
    return yield* fail('invalid-input');
  const host = yield* makeOwnedPersonalDeviceHost(options.ports);
  if (
    host.scope.accountId !== accountId ||
    host.scope.workspaceId !== workspaceId ||
    toHex(host.scope.genesis.toBytes()) !== genesisHash
  ) {
    yield* host.close();
    return yield* fail('scope-mismatch');
  }
  const ownerId = yield* Effect.try({
    try: () => crypto.randomUUID(),
    catch: (cause) => fail('protection-unavailable', cause),
  });
  const setup = yield* Semaphore.make(1);
  let entry: { session: Session; closing: boolean; readers: Set<string> } | undefined;
  const pendingReaders = new Map<string, { closed: boolean }>();
  /** Holders of the `account-approval` reader per lease; the last release closes it. */
  const approvalHolds = new WeakMap<object, number>();
  let nextReader = 0;
  let opening: string | undefined,
    retired = false;
  const account = options.account.bind(configuration),
    execute = options.run.bind(configuration),
    retained = options.retainedOffer.bind(configuration),
    readLocalRecords = options.ledgerRecords.bind(configuration),
    recordCreated = options.recordCreated?.bind(configuration);
  const run = <A>(program: Effect.Effect<A, unknown>): Promise<A> =>
    execute(Effect.exit(program)).then((result) => {
      if (Exit.isSuccess(result)) return result.value;
      // Only a typed loss from the verified ledger or a trusted adapter becomes the exact
      // product result; messages and codes of other failures never do.
      const loss = findAccessLoss(result.cause);
      // A mixed failure keeps its complete Cause, including recovery owners, on the
      // exact result; product code still recognizes only the exact message.
      if (loss)
        throw result.cause.reasons.length > 1
          ? Object.assign(accessLossError(loss), { cause: result.cause })
          : accessLossError(loss);
      // The owned host interrupted this retired assembly's operation. Keep mixed
      // failures intact; an interruption alone is the reader's closed outcome.
      if (retired && Cause.hasInterruptsOnly(result.cause)) throw fail('closed');
      if (result.cause.reasons.length === 1) throw Cause.squash(result.cause);
      throw new PersonalRuntimeFailure({ code: 'runtime-failed', cause: result.cause });
    });
  const guard = Effect.fnUntraced(function* (id: string, expected = accountId) {
    if (retired) return yield* fail('closed');
    if (id !== workspaceId || expected !== accountId) return yield* fail('scope-mismatch');
    if ((yield* account())?.userId !== accountId) {
      retired = true;
      yield* host.close();
      return yield* fail('scope-mismatch');
    }
    return undefined;
  });
  const offer = Effect.fnUntraced(function* () {
    const value = yield* retained();
    if (!value) return yield* fail('identity-lost');
    const parsed = yield* Effect.try({
      try: () => PersonalPairingOfferSchema.parse(value),
      catch: () => fail('corrupt'),
    });
    if (parsed.workspaceId !== workspaceId || parsed.genesisHash !== genesisHash)
      return yield* fail('scope-mismatch');
    return parsed;
  });
  const active = Effect.fnUntraced(function* (id: string) {
    yield* guard(id);
    if (!entry || entry.closing || !entry.readers.size) return yield* fail('closed');
    return entry;
  });
  /**
   * Retryable only when the session classifies the frame's unverified epoch as pending,
   * as on the desktop: a rotation not received yet, or bounded ledger lag behind a frame
   * Streams delivered first. Malformed frames, unreadable keys, epochs beyond the
   * lookahead and access loss keep the original failure.
   */
  const keyPending = Effect.fnUntraced(function* (
    session: Session,
    model: 'loro' | 'flock' | 'roost',
    input: { readonly sealed: Uint8Array; readonly context?: { readonly kind?: string } },
    original: ContentError
  ) {
    const snapshot = input.context?.kind === 'snapshot';
    if (model === 'roost' && snapshot) return yield* original;
    const metadata = inspectContentFrame(
      input.sealed,
      model === 'loro'
        ? snapshot
          ? 'doc-snapshot'
          : 'doc-update'
        : model === 'roost'
          ? 'roost-update'
          : snapshot
            ? 'flock-snapshot'
            : 'flock-update'
    );
    if (Result.isFailure(metadata)) return yield* original;
    return (yield* session.keyPending(metadata.success.epoch, original.code === 'unauthorized'))
      ? yield* fail('key-pending')
      : yield* original;
  });
  /** Exact loss of this device from the session's own verified ledger view. */
  const verifiedLoss = (session: Session) =>
    Effect.flatMap(session.ledger(), (view) => {
      const loss = verifiedAccessLoss(view, deviceIdHex(session.binding.deviceId));
      return loss ? Effect.fail(loss) : Effect.void;
    });
  /** A failed operation reports the verified loss when the ledger shows one; otherwise
   * its own failure is kept unchanged. Interruption is never reclassified. */
  const classified = <A>(session: Session, work: Effect.Effect<A, unknown>) =>
    work.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.flatMap(Effect.exit(verifiedLoss(session)), (exit) =>
              Exit.isFailure(exit) && findAccessLoss(exit.cause)
                ? Effect.failCause(exit.cause)
                : Effect.failCause(cause)
            )
      )
    );
  /** `admitted` operations refuse and report a verified loss before and after they run.
   * `read` ledger reads stay usable after access loss. `governance` commands are refused
   * once this device lost access, but a committed command that itself ends this device's
   * access (revoking itself, removing its member) still reports its success. */
  type Access = 'admitted' | 'admitted-on-delivery' | 'read' | 'governance';
  const check = Effect.fnUntraced(function* (
    lease: NonNullable<typeof entry>,
    access: Access = 'admitted'
  ) {
    yield* guard(workspaceId);
    if (entry !== lease || lease.closing || !lease.readers.size) return yield* fail('closed');
    if (access === 'admitted' || access === 'admitted-on-delivery')
      yield* verifiedLoss(lease.session);
    return undefined;
  });
  const withSession = <A>(
    id: string,
    operation: (session: Session) => Effect.Effect<A, unknown>,
    wipe?: (value: A) => void,
    access: Access = 'admitted'
  ) =>
    Effect.gen(function* () {
      const lease = yield* active(id);
      if (access === 'admitted' || access === 'governance') yield* verifiedLoss(lease.session);
      const work =
        access === 'read'
          ? operation(lease.session)
          : classified(lease.session, operation(lease.session));
      // Secret output and cleanup registration cannot be separated by cancellation.
      if (wipe)
        return yield* Effect.acquireUseRelease(
          work,
          (value) => check(lease, access).pipe(Effect.as(value)),
          (value, outcome) =>
            Effect.sync(() => {
              if (Exit.isFailure(outcome)) wipe(value);
            })
        );
      const value = yield* work;
      yield* check(lease, access);
      return value;
    });
  const status = Effect.fnUntraced(function* (
    session: Session,
    snapshot?: Effect.Success<ReturnType<Session['ledgerState']>>
  ): Effect.fn.Return<E2eeRuntimeStatus, unknown> {
    const current = snapshot ?? (yield* session.ledgerState()),
      view = current.view,
      state = view.inspectState();
    const saved = yield* Effect.fromResult(exportVerifiedState(view));
    const selfKey = toHex(session.binding.device.toBytes()),
      self = state.devices.get(deviceIdHex(session.binding.deviceId));
    // Key-store failure is not a ledger failure. Each actual content operation still checks admission and its own key.
    const keys = yield* Effect.result(session.status());
    const available = Result.isSuccess(keys) ? keys.success.usableEpoch : null;
    const writeEpoch = available !== null && available <= state.epoch.number ? available : null;
    return {
      workspaceId,
      genesisHash,
      length: view.length,
      headHash: toHex(view.head.toBytes()),
      stateDigest: toHex(saved.stateDigest.toBytes()),
      position: current.bootstrap ? null : current.offset,
      epoch: state.epoch.number,
      rotationRequired: state.epoch.rotationRequired,
      signingPublicKey: selfKey,
      membershipId: self ? toHex(self.membershipId.toBytes()) : null,
      memberRole: self
        ? (state.members.get(toHex(self.membershipId.toBytes()))?.role ?? null)
        : null,
      deviceKind: self?.kind ?? null,
      hasCurrentKey: writeEpoch === state.epoch.number,
      writeEpoch,
      hasDeviceCredential: true,
      continuityPending: false,
      ...('upgradeRequired' in current && typeof current.upgradeRequired === 'number'
        ? { upgradeRequiredAt: current.upgradeRequired }
        : {}),
    };
  });
  const hasKey = Effect.fnUntraced(function* (session: Session) {
    if ((yield* session.status()).usableEpoch === null) return yield* fail('keys-unavailable');
    return undefined;
  });
  const installKeys = Effect.fnUntraced(function* (
    session: Session,
    mode: PersonalKeyRoundMode = 'full',
    recipients?: readonly string[]
  ) {
    for (let pass = 0; pass < 4; pass++) {
      if (!(yield* session.keyRound(mode, recipients)).refreshRequired) return undefined;
      yield* session.refresh();
    }
    return undefined;
  });
  const room = (input: E2eeContentRoom) =>
    Effect.try({
      try: () => encryptedContentRoom(workspaceId, input),
      catch: () => fail('invalid-input'),
    });
  const isConflict = (error: unknown) =>
    typeof error === 'object' &&
    error !== null &&
    (error as { _tag?: unknown; code?: unknown })._tag === 'PersonalHostError' &&
    (error as { code?: unknown }).code === 'conflict';
  const retainedRequest = Effect.fnUntraced(function* (id: string, sessionId: string) {
    yield* guard(id);
    const saved = yield* offer();
    if (saved.pairingSessionId !== sessionId) return yield* fail('scope-mismatch');
    return saved;
  });
  /** The device a journaled original admitted for exactly this join request, if it is one. */
  const resumedMemberAdmission = (record: Uint8Array, requestId: string) => {
    const decoded = decodeRecord(new Uint8Array(record));
    if (Result.isFailure(decoded) || decoded.success.body.type !== 'ordinary') return undefined;
    const operation = decoded.success.body.operation;
    return operation.type === 'admitMember' &&
      toHex(operation.request.requestId.toBytes()) === requestId
      ? deviceIdHex(deviceIdOf(operation.request.keyBundle))
      : undefined;
  };
  /** Whether a journaled original carries exactly this governance command. */
  const sameIntent = (record: Uint8Array, command: Parameters<Session['execute']>[0]) => {
    const decoded = decodeRecord(new Uint8Array(record));
    if (Result.isFailure(decoded) || decoded.success.body.type !== 'ordinary') return false;
    const operation = decoded.success.body.operation;
    switch (command._tag) {
      case 'RevokeDevice':
        return operation.type === 'revokeDevice' && operation.target.equals(command.target);
      case 'RemoveMember':
        return (
          operation.type === 'removeMember' && operation.membershipId.equals(command.membershipId)
        );
      case 'SetRole':
        return (
          operation.type === 'setRole' &&
          operation.membershipId.equals(command.membershipId) &&
          operation.role === command.role
        );
      case 'TransferOwner':
        return (
          operation.type === 'transferOwner' &&
          operation.successorMembershipId.equals(command.successorMembershipId)
        );
      case 'DeclareCapabilities':
        return (
          operation.type === 'declareCapabilities' &&
          operation.capabilities.join() === command.capabilities.join()
        );
      default:
        return false;
    }
  };
  const finish = Effect.fnUntraced(function* (
    session: Session,
    command: Parameters<Session['execute']>[0]
  ) {
    // An earlier command whose reply was lost (including one cut off by its deadline)
    // left its signed original in the journal: settle those exact bytes first. Core never
    // re-signs it, and refuses a second record while it is unsettled.
    const resumed = yield* session.resume();
    if (resumed) {
      yield* session.acknowledge(resumed);
      // The retried command is the one that committed: it is done, not signed again.
      if (resumed.outcome === 'Committed' && sameIntent(resumed.record, command)) return undefined;
    }
    const result = yield* session.execute(command);
    yield* session.acknowledge(result);
    if (result.outcome !== 'Committed') return yield* fail('conflict');
    return undefined;
  });
  // Key delivery after a member admission. Delivery never holds or undoes the admission;
  // its state is reason codes only. An attempt short of mailbox evidence is retried on
  // the desktop's bounded backoff while the entry stays `delivering`; only an exhausted
  // schedule or a sender that can never send leaves it `failed` for a manual retry.
  const deliveries = new Map<
    string,
    { device: string } & Omit<E2eeMemberKeyDelivery, 'requestId'>
  >();
  const deliveryView = (requestId: string): E2eeMemberKeyDelivery => {
    const entry = deliveries.get(requestId)!;
    return { requestId, state: entry.state, ...(entry.code ? { code: entry.code } : {}) };
  };
  const deliveryDelays = options.keyDeliveryRetry?.delays ?? KEY_DELIVERY_RETRY_DELAYS;
  const deliverySleep = options.keyDeliveryRetry?.sleep ?? ((ms: number) => Effect.sleep(ms));
  // One attempt holds the reader only while it runs, never across the backoff, and never
  // opens one: without an open reader it reports `closed` and the schedule continues.
  // The mailbox refuses a sender behind the ledger, so a retry catches up first; a
  // failed or timed-out catch-up does not skip the round.
  const attemptDelivery = (id: string, device: string, retry: number) =>
    withSession(id, (session) =>
      Effect.gen(function* () {
        if (retry > 0)
          yield* Effect.result(
            session.refresh().pipe(Effect.timeoutOption(ACCOUNT_APPROVAL_REFRESH_TIMEOUT_MS))
          );
        const round = yield* Effect.result(
          session.keyRound(retry === 0 ? 'distribute' : 'full', [device])
        );
        if (Result.isSuccess(round) && round.success.delivered.includes(device)) return 'delivered';
        const evidence = yield* Effect.result(session.keyDeliveryEvidence(device));
        if (Result.isSuccess(evidence) && evidence.success === 'delivered') return 'delivered';
        return Result.isSuccess(round) && Result.isSuccess(evidence)
          ? evidence.success
          : 'e2ee_key_delivery_failed';
      })
    );
  const startDelivery = (id: string, requestId: string) => {
    const entry = deliveries.get(requestId);
    if (!entry || entry.state === 'delivering' || entry.state === 'delivered') return;
    entry.state = 'delivering';
    delete entry.code;
    const schedule = Effect.gen(function* () {
      for (let retry = 0; ; retry++) {
        if (entry.state === 'delivered') return;
        const attempt = yield* Effect.result(attemptDelivery(id, entry.device, retry));
        const code = Result.isSuccess(attempt) ? attempt.success : 'e2ee_key_delivery_failed';
        if (code === 'delivered') {
          entry.state = 'delivered';
          delete entry.code;
          return;
        }
        entry.code = code;
        // A retired assembly or a sender the ledger excludes can never deliver.
        if (retired || code === 'e2ee_key_sender_ineligible' || retry >= deliveryDelays.length) {
          entry.state = 'failed';
          return;
        }
        yield* deliverySleep(deliveryDelays[retry]!);
      }
    });
    void run(schedule).catch(() => {
      if (entry.state === 'delivering') {
        entry.state = 'failed';
        entry.code ??= 'e2ee_key_delivery_failed';
      }
    });
  };
  // After an open on an active member's non-recovery device, one background key round sends
  // what an earlier session left undelivered, for example after the approval page closed.
  // Core's journal keeps those tasks; this only gives them a round. A device still without
  // the current key (another device just rotated it) is not skipped: like an installing
  // refresh, each round receives and installs before it distributes, and a round that asks
  // for the ledger catches up and runs again (at most four). Core decides whether this
  // device may send at all. It holds the reader only while it runs and never opens one. A
  // failure is only reported. Desktop composes its own runtime on the same schedule.
  const report = (scope: string, cause: unknown) => {
    try {
      options.diagnostics?.(scope, cause);
    } catch {
      /* A diagnostic sink never affects the work it observes. */
    }
  };
  const openRound = { running: false, due: 0 };
  const beginOpenKeyRound = (id: string, opened: E2eeRuntimeStatus) => {
    if (retired) return;
    const round = startOpenKeyRound(
      openRound,
      opened,
      (begin) => withSession(id, (session) => Effect.andThen(begin, installKeys(session))),
      options.openKeyRound
    );
    if (round) void run(round).catch((cause: unknown) => report('e2ee-open-key-round', cause));
  };
  /** Joining a team on this device. The application retains the identity offer
   * `memberPairingOffer` derives before preparing, so pending and claim find the
   * same identity; a personal pairing identity never reads as a member join. */
  const joinRuntime = host.capabilities.memberJoin
    ? ({
        prepareMemberJoin: (supplied, options) =>
          run(
            Effect.gen(function* () {
              yield* guard(supplied.workspaceId);
              if (supplied.genesisHash !== genesisHash) return yield* fail('scope-mismatch');
              const { request } = yield* host.prepareMember(supplied, options);
              yield* guard(supplied.workspaceId);
              return request;
            })
          ),
        pendingMemberJoin: (id) =>
          run(
            Effect.gen(function* () {
              yield* guard(id);
              const saved = yield* retained();
              if (!saved) return null;
              const parsed = yield* Effect.try({
                try: () => PersonalPairingOfferSchema.parse(saved),
                catch: () => fail('corrupt'),
              });
              if (parsed.workspaceId !== workspaceId || parsed.genesisHash !== genesisHash)
                return yield* fail('scope-mismatch');
              return yield* host.memberJoin(parsed);
            })
          ),
        claimMemberJoin: (id, requestId, recoveryAnchor) =>
          run(
            Effect.gen(function* () {
              const result = yield* host.claimMember(
                yield* retainedRequest(id, requestId),
                requestId,
                recoveryAnchor
              );
              yield* guard(id);
              return { ready: result.state === 'committed', state: result.state };
            })
          ),
        cancelPendingMemberJoin: (id, expectedRequestId) =>
          run(
            Effect.gen(function* () {
              yield* guard(id);
              const saved = yield* retained();
              if (!saved) return { state: 'cancelled' };
              const parsed = yield* Effect.try({
                try: () => PersonalPairingOfferSchema.parse(saved),
                catch: () => fail('corrupt'),
              });
              if (parsed.workspaceId !== workspaceId || parsed.genesisHash !== genesisHash)
                return yield* fail('scope-mismatch');
              return yield* host.cancelMember(parsed, expectedRequestId);
            })
          ),
      } satisfies Pick<
        E2eeWorkspaceRuntime,
        'prepareMemberJoin' | 'pendingMemberJoin' | 'claimMemberJoin' | 'cancelPendingMemberJoin'
      >)
    : {};
  const memberRuntime = host.capabilities.members
    ? ({
        createMemberInvitation: (input) =>
          run(
            withSession(input.workspaceId, (session) =>
              input.mode === 'email' || input.mode === 'link'
                ? session.members.invite(input.mode, input.email)
                : Effect.fail(fail('invalid-input'))
            )
          ),
        memberJoinRequests: (id) => run(withSession(id, (session) => session.members.pending())),
        approveMemberJoin: (id, requestId, mode, keyPackageHex) =>
          run(
            withSession(id, (session) =>
              Effect.gen(function* () {
                if (mode !== 'explicit') return yield* fail('invalid-input');
                // An earlier approval whose reply was lost left its signed original in the
                // journal: resubmit those exact bytes and settle them before anything new.
                const resumed = yield* session.resume();
                let device: string | undefined;
                if (resumed) {
                  yield* session.acknowledge(resumed);
                  if (resumed.outcome !== 'Committed') return { admitted: false, keyPending: true };
                  device = resumedMemberAdmission(resumed.record, requestId);
                }
                if (device !== undefined && session.members.previewed(requestId)) {
                  const verified = yield* session.members.admission(requestId, mode, keyPackageHex);
                  if (verified.command || verified.device !== device)
                    return yield* fail('conflict');
                }
                if (device === undefined) {
                  const verified = yield* session.members.admission(requestId, mode, keyPackageHex);
                  if (verified.command) {
                    const result = yield* session.execute(verified.command, verified.evidence);
                    yield* session.acknowledge(result);
                    if (result.outcome !== 'Committed')
                      return { admitted: false, keyPending: true };
                  }
                  device = verified.device;
                }
                if (!deliveries.has(requestId))
                  deliveries.set(requestId, { device, state: 'pending' });
                startDelivery(id, requestId);
                return { admitted: true, keyPending: true, keyDelivery: 'delivering' as const };
              })
            )
          ),
        memberKeyDeliveries: async (id) => {
          if (entry && !entry.closing && entry.readers.size) {
            const discovered = await run(
              withSession(id, (session) => session.pendingMemberKeyDeliveries())
            );
            const discoveredIds = new Set(discovered.map((item) => item.requestId));
            for (const [requestId, existing] of deliveries.entries()) {
              if (existing.state !== 'delivered' && !discoveredIds.has(requestId)) {
                const evidence = await run(
                  withSession(id, (session) => session.keyDeliveryEvidence(existing.device))
                ).catch(() => null);
                if (evidence === 'delivered') {
                  existing.state = 'delivered';
                  delete existing.code;
                }
              }
            }
            for (const item of discovered) {
              if (!deliveries.has(item.requestId)) {
                deliveries.set(item.requestId, {
                  device: item.device,
                  state: 'failed',
                  code: item.code,
                });
              }
            }
          }
          return { items: [...deliveries.keys()].map(deliveryView) };
        },
        retryMemberKeyDelivery: async (id, requestId) => {
          let entry = deliveries.get(requestId);
          if (!entry) {
            const device = await run(
              withSession(id, (session) => session.memberDeliveryDevice(requestId))
            ).catch(() => null);
            if (!device) throw fail('invalid-input');
            entry = { device, state: 'failed', code: 'e2ee_key_not_sent' };
            deliveries.set(requestId, entry);
          }
          if (entry.state === 'failed') startDelivery(id, requestId);
          return deliveryView(requestId);
        },
        rejectMemberJoin: (id, requestId) =>
          run(withSession(id, (session) => session.members.reject(requestId))),
        revokeMemberInvitation: (id, token) =>
          run(withSession(id, (session) => session.members.revoke(token))),
      } satisfies Pick<
        E2eeWorkspaceRuntime,
        | 'createMemberInvitation'
        | 'memberJoinRequests'
        | 'approveMemberJoin'
        | 'memberKeyDeliveries'
        | 'retryMemberKeyDelivery'
        | 'rejectMemberJoin'
        | 'revokeMemberInvitation'
      >)
    : {};
  /** Opens one reader lease and returns its status; `open` adds the background round. */
  const opened = (
    id: string,
    observed: Parameters<E2eeWorkspaceRuntime['open']>[1],
    expected: string | undefined,
    readerOwner: string
  ) =>
    run(
      Effect.acquireUseRelease(
        Effect.gen(function* () {
          if (typeof readerOwner !== 'string' || !readerOwner.length || readerOwner.length > 256)
            return yield* fail('invalid-input');
          if (pendingReaders.has(readerOwner) || entry?.readers.has(readerOwner))
            return yield* fail('conflict');
          const pending = { closed: false };
          pendingReaders.set(readerOwner, pending);
          return pending;
        }),
        (pending) =>
          Effect.gen(function* () {
            yield* guard(id, expected);
            return yield* setup.withPermit(
              Effect.gen(function* () {
                yield* guard(id, expected);
                if (pending.closed) return yield* fail('closed');
                if (
                  observed &&
                  (observed.genesisHash !== genesisHash ||
                    !Number.isSafeInteger(observed.length) ||
                    observed.length < 1 ||
                    !/^[0-9a-f]{64}$/.test(observed.headHash))
                )
                  return yield* fail('scope-mismatch');
                if (entry?.closing) {
                  yield* entry.session.close();
                  entry = undefined;
                }
                let created = false;
                if (!entry) {
                  const saved = yield* offer();
                  if (pending.closed) return yield* fail('closed');
                  opening = readerOwner;
                  yield* Effect.acquireUseRelease(
                    host.open(saved, false, true),
                    (session) =>
                      Effect.sync(() => {
                        entry = { session, closing: retired, readers: new Set() };
                        created = true;
                      }),
                    (session, result) =>
                      Exit.isFailure(result) ? session.close().pipe(Effect.orDie) : Effect.void
                  ).pipe(
                    Effect.ensuring(
                      Effect.sync(() => {
                        if (opening === readerOwner) opening = undefined;
                      })
                    )
                  );
                }
                const lease = entry!;
                const result = yield* Effect.exit(
                  Effect.gen(function* () {
                    const view = yield* lease.session.ledger();
                    const loss = verifiedAccessLoss(
                      view,
                      deviceIdHex(lease.session.binding.deviceId)
                    );
                    if (loss) return yield* loss;
                    if (
                      observed &&
                      !Result.getOrThrow(
                        hasVerifiedTip(view, {
                          length: observed.length,
                          head: Result.getOrThrow(Bytes.recordHash(fromHex(observed.headHash))),
                        })
                      )
                    )
                      return yield* fail('history-conflict');
                    const value = yield* status(lease.session);
                    yield* guard(id, expected);
                    if (lease.closing || pending.closed) return yield* fail('closed');
                    lease.readers.add(readerOwner);
                    return { ...value, readerOwner };
                  })
                );
                if (Exit.isFailure(result) && created) {
                  lease.closing = true;
                  yield* lease.session.close();
                  if (entry === lease) entry = undefined;
                }
                return yield* result;
              })
            );
          }),
        () =>
          Effect.sync(() => {
            pendingReaders.delete(readerOwner);
          })
      )
    );
  const runtime: E2eeWorkspaceRuntime = {
    readerLeases: 'preallocated-v1',
    account: (input) => run(account(input)),
    /** Purpose-limited admission signing for account pairing: ensure one approved
     * reader, then expose only this session's existing accountApproval operations.
     * No private key, generic signer or ordinary execution capability is added. */
    accountApproval: () =>
      run(
        Effect.gen(function* () {
          yield* guard(workspaceId);
          if (!entry || entry.closing || !entry.readers.size) {
            yield* Effect.tryPromise({
              try: () => runtime.open(workspaceId, undefined, accountId, 'account-approval'),
              catch: (cause) => cause,
            });
          }
          const lease = entry;
          if (!lease || lease.closing) return yield* fail('closed');
          const approval = lease.session.accountApproval;
          // Only the `account-approval` reader is counted: a window's reader is never
          // closed here. The last holder's release closes it, so the workspace drains.
          const held = lease.readers.has('account-approval');
          if (held) approvalHolds.set(lease, (approvalHolds.get(lease) ?? 0) + 1);
          // Done only after the reader's close succeeded: a failed close rejects and
          // stays retryable instead of leaving the reader open unnoticed.
          let counted = held;
          let released = !held;
          const release = async () => {
            if (released) return;
            if (counted) {
              counted = false;
              approvalHolds.set(lease, (approvalHolds.get(lease) ?? 1) - 1);
            }
            // A close that failed earlier left the lease closing: retry that close.
            if (
              (approvalHolds.get(lease) ?? 0) > 0 ||
              entry !== lease ||
              !(lease.readers.has('account-approval') || lease.closing)
            ) {
              released = true;
              return;
            }
            await runtime.close(workspaceId, accountId, 'account-approval');
            released = true;
          };
          return {
            release,
            device: toHex(lease.session.binding.device.toBytes()),
            deviceId: toHex(lease.session.binding.deviceId.toBytes()),
            sign: (row: { possessionEvidence: Uint8Array }) => run(approval.sign(row)),
            settle: (record: Uint8Array, refresh = true) => run(approval.settle(record, refresh)),
            original: (row: { possessionEvidence: Uint8Array }) => run(approval.original(row)),
            checkpoint: () => run(approval.checkpoint()),
            ingest: (page: Parameters<typeof approval.ingest>[0]) => run(approval.ingest(page)),
            prepareDelivery: (recipient: string) => run(approval.prepareDelivery(recipient)),
            access: () => run(approval.access()),
            // Bounded inside the session: this Promise cannot be cancelled by its caller,
            // and a hung read would hold the session's serial permit from the next round.
            refresh: () =>
              run(Effect.asVoid(lease.session.refresh(ACCOUNT_APPROVAL_REFRESH_TIMEOUT_MS))),
            // The session's existing key round, so an approver can send the device it
            // just admitted the current epoch key. No key or credential leaves.
            keyRound: (mode?: 'full' | 'distribute', recipients?: readonly string[]) =>
              run(Effect.asVoid(lease.session.keyRound(mode, recipients))),
            keyDeliveryEvidence: (device: string) => run(lease.session.keyDeliveryEvidence(device)),
          };
        })
      ),
    open: (id, supplied, expected, requestedOwner) => {
      if (!isWebAssemblyCryptoAvailable()) return Promise.reject(fail('wasm-unavailable'));
      const observed = supplied ? { ...supplied } : undefined;
      const readerOwner = requestedOwner ?? `${ownerId}:${++nextReader}`;
      return opened(id, observed, expected, readerOwner).then((value) => {
        beginOpenKeyRound(id, value);
        return value;
      });
    },
    close: (id, expected = accountId, readerOwner) =>
      run(
        Effect.gen(function* () {
          // Closing the captured account remains possible after logout; it cannot touch another account's lease.
          if (id !== workspaceId || expected !== accountId) return yield* fail('scope-mismatch');
          const pending = readerOwner ? pendingReaders.get(readerOwner) : undefined;
          if (pending) pending.closed = true;
          if (!readerOwner) for (const request of pendingReaders.values()) request.closed = true;
          const lease = entry;
          // A pending lease borrowing an already-owned shared session owns no release
          // of the other readers. Its callback will refuse publication; the shared
          // session continues to own all physical work until its last reader closes.
          if (pending && lease?.readers.size && !lease.readers.has(readerOwner!)) return undefined;
          if (readerOwner && !pending && lease?.readers.size && !lease.readers.has(readerOwner))
            return undefined;
          if (retired || (opening && (!readerOwner || opening === readerOwner))) {
            retired = true;
            yield* host.close();
            return undefined;
          }
          if (!lease) return undefined;
          if (readerOwner && !pending && !lease.readers.has(readerOwner) && !lease.closing)
            return undefined;
          if (readerOwner) lease.readers.delete(readerOwner);
          else lease.readers.clear();
          if (lease.readers.size) return undefined;
          lease.closing = true;
          yield* lease.session.close();
          if (entry === lease) entry = undefined;
          return undefined;
        })
      ),
    status: (id) => run(withSession(id, status)),
    upgradeHalt: (id) =>
      run(withSession(id, (session) => session.upgradeHalt(), undefined, 'read')),
    activateAccountPairing: (id, preview) =>
      run(withSession(id, (session) => session.activateAccountPairing(preview))),
    refresh: (id, input) =>
      run(
        withSession(id, (session) =>
          Effect.gen(function* () {
            // The portable host runs no key round unless `keyMode` asks for one.
            const mode = input?.keyMode ?? 'none';
            if (mode !== 'none' && mode !== 'full' && mode !== 'receive' && mode !== 'distribute')
              return yield* fail('invalid-input');
            if (
              input?.recipients !== undefined &&
              (!Array.isArray(input.recipients) ||
                input.recipients.some(
                  (recipient) => typeof recipient !== 'string' || !/^[0-9a-f]{64}$/.test(recipient)
                ))
            )
              return yield* fail('invalid-input');
            yield* session.refresh();
            if (mode !== 'none') yield* installKeys(session, mode, input?.recipients);
            return yield* status(session);
          })
        )
      ),
    readIdentity: (input) =>
      run(
        Effect.gen(function* () {
          yield* guard(input.workspaceId, input.accountId);
          const saved = yield* offer();
          return yield* Effect.acquireUseRelease(
            host.open(saved, false, true),
            (s) =>
              s
                .ledger()
                .pipe(
                  Effect.andThen(guard(input.workspaceId, input.accountId)),
                  Effect.as({ workspaceId, genesisHash })
                ),
            (s) => s.close().pipe(Effect.orDie)
          );
        })
      ),
    recordCreated: (input) =>
      run(
        Effect.gen(function* () {
          yield* guard(input.workspaceId);
          if (input.genesisHash !== genesisHash) return yield* fail('scope-mismatch');
          if (!recordCreated) return yield* fail('unsupported');
          yield* recordCreated(input);
          yield* guard(input.workspaceId);
          return undefined;
        })
      ),
    contentStreamsToken: (id, rejectedToken, rpcOnly) =>
      run(
        withSession(id, (session) =>
          Effect.gen(function* () {
            yield* hasKey(session);
            if (
              (rejectedToken !== undefined &&
                (typeof rejectedToken !== 'string' || rejectedToken.length > 16384)) ||
              (rpcOnly !== undefined && rpcOnly !== true)
            )
              return yield* fail('invalid-input');
            const grant = yield* session.contentToken({
              ...(rejectedToken !== undefined ? { rejectedToken } : {}),
              ...(rpcOnly ? { rpcOnly } : {}),
            });
            if (
              !grant ||
              typeof grant.token !== 'string' ||
              !grant.token ||
              grant.token.length > 16384 ||
              typeof grant.bucketId !== 'string' ||
              !grant.bucketId ||
              grant.bucketId === 'lody' ||
              !Number.isFinite(grant.expiresIn) ||
              grant.expiresIn <= 0 ||
              grant.expiresIn > 900 ||
              !Number.isFinite(grant.expiresAt) ||
              grant.expiresAt <= 0 ||
              (grant.attachmentToken !== undefined &&
                (typeof grant.attachmentToken !== 'string' ||
                  !grant.attachmentToken ||
                  grant.attachmentToken.length > 16384))
            )
              return yield* fail('invalid-input');
            yield* Effect.try({
              try: () => {
                if (!isAllowedGatewayUrl(grant.gatewayBaseUrl)) throw new Error();
              },
              catch: () => fail('invalid-input'),
            });
            return { ...grant };
          })
        )
      ),
    contentStreamGcToken: (id, rejectedToken) =>
      run(
        withSession(id, (session) =>
          Effect.gen(function* () {
            yield* hasKey(session);
            if (
              rejectedToken !== undefined &&
              (typeof rejectedToken !== 'string' || rejectedToken.length > 16384)
            )
              return yield* fail('invalid-input');
            const grant = yield* session.contentStreamGcToken({
              ...(rejectedToken !== undefined ? { rejectedToken } : {}),
            });
            if (
              !grant ||
              typeof grant.token !== 'string' ||
              !grant.token ||
              grant.token.length > 16384 ||
              typeof grant.bucketId !== 'string' ||
              !grant.bucketId ||
              grant.bucketId === 'lody' ||
              grant.bucketId === 'default' ||
              !Number.isFinite(grant.expiresIn) ||
              grant.expiresIn <= 0 ||
              grant.expiresIn > 900 ||
              !Number.isFinite(grant.expiresAt) ||
              grant.expiresAt <= 0 ||
              (grant.shardHostSuffix !== undefined && typeof grant.shardHostSuffix !== 'string')
            )
              return yield* fail('invalid-input');
            yield* Effect.try({
              try: () => {
                if (!isAllowedGatewayUrl(grant.gatewayBaseUrl)) throw new Error();
              },
              catch: () => fail('invalid-input'),
            });
            return { ...grant };
          })
        )
      ),
    seal: async (id, source) => {
      const captured = captureSeal(source);
      // Capture owns cleanup before invoking an executor that may never enter
      // the program. After acquisition, only the running program may release it.
      let claimed = false,
        released = false;
      const release = () => {
        released = true;
        if (Result.isSuccess(captured)) captured.success.plaintext.fill(0);
      };
      try {
        return await run(
          Effect.acquireUseRelease(
            Effect.suspend(() => {
              if (claimed || released) return Effect.fail(fail('closed'));
              claimed = true;
              return Effect.fromResult(captured);
            }),
            (input) =>
              withSession(id, (session) =>
                Effect.gen(function* () {
                  const descriptor = yield* room(input.room),
                    document = yield* session.document(
                      descriptor.resource,
                      descriptor.model,
                      input.epoch
                    );
                  return yield* document.seal({
                    ...input,
                    additionalData: () => input.additionalData,
                  });
                })
              ),
            () => Effect.sync(release)
          )
        );
      } finally {
        if (!claimed) release();
      }
    },
    openContent: (id, source) => {
      const captured = captureOpen(source);
      return run(
        Effect.fromResult(captured).pipe(
          Effect.flatMap((input) =>
            withSession(
              id,
              (session) =>
                Effect.gen(function* () {
                  const descriptor = yield* room(input.room),
                    document = yield* session.document(descriptor.resource, descriptor.model);
                  return yield* document.open(input).pipe(
                    Effect.catchIf(
                      (error): error is ContentError =>
                        error instanceof ContentError &&
                        (error.code === 'missing-read-key' || error.code === 'unauthorized'),
                      (original) => keyPending(session, descriptor.model, input, original)
                    )
                  );
                }),
              (bytes) => bytes.fill(0),
              'admitted-on-delivery'
            )
          )
        )
      );
    },
    ...(options.remoteMachinePairing
      ? {
          beginRemoteMachinePairing: (id) =>
            run(withSession(id, (session) => session.remoteMachine.begin())),
          inspectRemoteMachinePairing: (id, pairingId) =>
            run(withSession(id, (session) => session.remoteMachine.inspect(pairingId))),
          approveRemoteMachinePairing: (id, pairingId, summary) =>
            run(withSession(id, (session) => session.remoteMachine.approve(pairingId, summary))),
          cancelRemoteMachinePairing: (id, pairingId) =>
            run(withSession(id, (session) => session.remoteMachine.cancel(pairingId))),
        }
      : {}),
    ledgerView: (id) =>
      run(
        withSession(
          id,
          (session) =>
            Effect.gen(function* () {
              const snapshot = yield* session.ledgerState(),
                view = snapshot.view,
                exported = yield* Effect.fromResult(exportVerifiedState(view));
              const approvalOriginals = yield* session.approvalOriginals();
              const borrowed = yield* readLocalRecords(view);
              const rows: { position: number; record: Uint8Array }[] = [];
              let previous = -1,
                bytes = 0;
              if (borrowed.length > 16384) return yield* fail('corrupt');
              let localPosition = -1;
              for (const row of borrowed) {
                if (!Number.isSafeInteger(row.position) || row.position <= localPosition)
                  return yield* fail('corrupt');
                localPosition = row.position;
              }
              const present = new Set(borrowed.map((row) => row.position));
              const originals = [
                ...borrowed,
                ...approvalOriginals.flatMap((record, position) =>
                  position < view.length && !present.has(position) ? [{ position, record }] : []
                ),
              ].sort((a, b) => a.position - b.position);
              if (originals.length > 16384) return yield* fail('corrupt');
              for (const original of originals) {
                const record = original.record,
                  position = original.position;
                if (
                  !(record instanceof Uint8Array) ||
                  record.length > 8192 ||
                  (bytes += record.length) > 32 * 1024 * 1024
                )
                  return yield* fail('corrupt');
                const row = { position, record: new Uint8Array(record) };
                if (
                  !(row.record instanceof Uint8Array) ||
                  !Number.isSafeInteger(row.position) ||
                  row.position >= view.length ||
                  row.record.length > 8192 ||
                  row.position <= previous ||
                  !Result.getOrThrow(
                    hasVerifiedTip(view, {
                      length: row.position + 1,
                      head: hashRecordBytes(row.record),
                    })
                  )
                )
                  return yield* fail('corrupt');
                previous = row.position;
                rows.push(row);
              }
              return {
                status: yield* status(session, snapshot),
                stateHex: toHex(exported.bytes),
                recordsHex: rows.map((row) => toHex(row.record)),
                recordPositions: rows.map((row) => row.position),
              };
            }),
          undefined,
          'read'
        )
      ),
    ingestLedgerRecords: (id, supplied) => {
      const captured = capturePage(supplied);
      return run(
        Effect.fromResult(captured).pipe(
          Effect.flatMap((page) =>
            withSession(
              id,
              (session) =>
                Effect.gen(function* () {
                  if (page.workspaceId !== workspaceId || page.genesisHash !== genesisHash)
                    return yield* fail('scope-mismatch');
                  const end = page.startIndex + page.recordsHex.length;
                  if (
                    !Number.isSafeInteger(end) ||
                    end > page.checkpoint.length ||
                    (!page.nextCursor && end !== page.checkpoint.length)
                  )
                    return yield* fail('invalid-input');
                  const points = page.recordsHex.map((record, index) => ({
                    length: page.startIndex + index + 1,
                    head: hashRecordBytes(fromHex(record)),
                  }));
                  if (!page.nextCursor)
                    points.push({
                      length: page.checkpoint.length,
                      head: Result.getOrThrow(Bytes.recordHash(fromHex(page.checkpoint.headHash))),
                    });
                  let view = yield* session.ledger();
                  const contains = (candidate: LedgerView) =>
                    Effect.forEach(points, (point) =>
                      Effect.fromResult(hasVerifiedTip(candidate, point))
                    ).pipe(Effect.map((results) => results.every(Boolean)));
                  if (!(yield* contains(view))) {
                    yield* session.ingest(page);
                    view = yield* session.ledger();
                  }
                  if (!(yield* contains(view))) return yield* fail('conflict');
                  // The existing feed owner persists and verifies. Relay pages never create a parallel trusted cache or advance an opaque cursor themselves.
                  return yield* status(session);
                }),
              undefined,
              'read'
            )
          )
        )
      );
    },
    preparePersonalJoin: (supplied) =>
      run(
        Effect.gen(function* () {
          yield* guard(supplied.workspaceId);
          if (supplied.genesisHash !== genesisHash) return yield* fail('scope-mismatch');
          // A device whose identity is already admitted (for example now revoked) gets a
          // replacement identity for the new offer; it activates only after its own
          // verified admission, draining the old incarnation and keeping its originals.
          let replacement = false;
          const prepared = yield* host.prepare(supplied).pipe(
            Effect.catchIf(isConflict, () => {
              replacement = true;
              return host.prepare(supplied, true);
            })
          );
          const result = yield* host.begin(supplied, replacement);
          yield* guard(supplied.workspaceId);
          return {
            pairingSessionId: prepared.pairingSessionId,
            signingPublicKey: prepared.signingPublicKey,
            status: result.status,
          };
        })
      ),
    pendingPersonalJoin: (id) =>
      run(
        Effect.gen(function* () {
          yield* guard(id);
          const saved = yield* retained();
          if (!saved) return null;
          if (saved.workspaceId !== workspaceId || saved.genesisHash !== genesisHash)
            return yield* fail('scope-mismatch');
          return { pairingSessionId: saved.pairingSessionId, offer: saved };
        })
      ),
    claimPersonalJoin: (id, pairingId) =>
      run(
        Effect.gen(function* () {
          const saved = yield* retainedRequest(id, pairingId);
          const result = yield* host
            .claim(saved)
            .pipe(Effect.catchIf(isConflict, () => host.claim(saved, true, true)));
          yield* guard(id);
          return { ready: result.status === 'approved', status: result.status };
        })
      ),
    cancelPersonalJoin: (id, pairingId) =>
      run(
        Effect.gen(function* () {
          const saved = yield* retainedRequest(id, pairingId);
          const result = yield* host
            .cancel(saved)
            .pipe(Effect.catchIf(isConflict, () => host.cancel(saved, true, true)));
          yield* guard(id);
          if (result.status !== 'cancelled') return yield* fail('conflict');
          return { status: 'cancelled' as const };
        })
      ),
    managementState: (id) => run(withSession(id, (session) => session.managementState())),
    updateKeys: (id) =>
      run(withSession(id, (session) => session.updateKeys())).then(() => {
        // The publication already staged every recipient's envelope. Mailbox
        // reconciliation is owned by the existing session and may finish later.
        void run(withSession(id, (session) => installKeys(session, 'distribute'))).catch(
          (cause: unknown) => report('e2ee-rotation-key-delivery', cause)
        );
      }),
    revokeDevice: (id, key, confirmation) =>
      run(
        withSession(
          id,
          (session) =>
            Effect.gen(function* () {
              if (!/^[0-9a-f]{64}$/.test(key)) return yield* fail('invalid-input');
              yield* finish(session, {
                _tag: 'RevokeDevice',
                confirmedRecoveryOnly: confirmation?.confirmedRecoveryOnly === true,
                target: yield* session.currentDeviceId(key),
              });
              return undefined;
            }),
          undefined,
          // Confirmed revocation of this device itself commits and reports success.
          'governance'
        )
      ),
    revokeDeviceAndRotate: (id, key) =>
      run(
        withSession(id, (session) =>
          Effect.gen(function* () {
            if (!/^[0-9a-f]{64}$/.test(key)) return yield* fail('invalid-input');
            yield* session.revokeDeviceAndRotate(key);
            return undefined;
          })
        )
      ).then(() => {
        void run(withSession(id, (session) => installKeys(session, 'distribute'))).catch(
          (cause: unknown) => report('e2ee-rotation-key-delivery', cause)
        );
      }),
    ownerRemovalRotatesKey: true,
    removeMember: (id, membership) =>
      run(
        withSession(id, (session) =>
          Effect.gen(function* () {
            if (!/^[0-9a-f]{32}$/.test(membership)) return yield* fail('invalid-input');
            const membershipId = Result.getOrThrow(Bytes.membershipId(fromHex(membership)));
            const state = (yield* session.ledgerState()).view.inspectState();
            const self = state.devices.get(deviceIdHex(session.binding.deviceId));
            // Core lets only the owner remove a member and publish the next epoch in one
            // record. An administrator removes the member plainly, as desktop does; that
            // marks the epoch for rotation, which an administrator may then publish.
            if (self && state.members.get(toHex(self.membershipId.toBytes()))?.role !== 'owner') {
              if (!state.capabilities.includes(1))
                yield* finish(session, { _tag: 'DeclareCapabilities', capabilities: [1] });
              yield* finish(session, { _tag: 'RemoveMember', membershipId });
              return undefined;
            }
            const result = yield* session.removeMember(membershipId);
            yield* session.acknowledgeRotation(result);
            if (result.outcome !== 'Committed') return yield* fail('conflict');
            return undefined;
          })
        )
      ),
    setMemberRole: (id, membership, role) =>
      run(
        withSession(id, (session) =>
          Effect.gen(function* () {
            if (!/^[0-9a-f]{32}$/.test(membership) || !['admin', 'member'].includes(role))
              return yield* fail('invalid-input');
            yield* finish(session, {
              _tag: 'SetRole',
              membershipId: Result.getOrThrow(Bytes.membershipId(fromHex(membership))),
              role,
            });
            return undefined;
          })
        )
      ),
    // Declarations need only this admitted device, not RPC transport: an encrypted
    // schedule saved from any host carries its setter's signature.
    signScheduleDeclaration: (id, document, manualRunKey) =>
      run(withSession(id, (session) => session.signScheduleDeclaration(document, manualRunKey))),
    signForkClaimResolution: (id, input) =>
      run(withSession(id, (session) => session.signForkClaimResolution(input))),
    signPermissionResponse: (id, input) =>
      run(withSession(id, (session) => session.signPermissionResponse(input))),
    /** Owner only, as on desktop: hands ownership to an existing non-guest member and
     * this owner becomes an admin. Core authorizes the signed record again. */
    transferOwnership: (id, membership) =>
      run(
        withSession(id, (session) =>
          Effect.gen(function* () {
            if (!/^[0-9a-f]{32}$/.test(membership)) return yield* fail('invalid-input');
            const state = (yield* session.ledger()).inspectState();
            const target = state.members.get(membership);
            if (!target || target.role === 'guest') return yield* fail('invalid-input');
            yield* finish(session, {
              _tag: 'TransferOwner',
              successorMembershipId: Result.getOrThrow(Bytes.membershipId(fromHex(membership))),
            });
            return undefined;
          })
        )
      ),
    ...memberRuntime,
    ...joinRuntime,
    ...(host.capabilities.rpc
      ? ({
          privateRole: (id, session) => run(withSession(id, (s) => s.privateRole(session))),
          privateDirectory: (id) => run(withSession(id, (s) => s.privateDirectory())),
          privateSharing: (id, session) => run(withSession(id, (s) => s.privateSharing(session))),
          setPrivateSharing: (id, session, expected, audience) =>
            run(withSession(id, (s) => s.setPrivateSharing(session, expected, audience))),
          preparePrivateConversation: (id, machine) =>
            run(withSession(id, (session) => session.preparePrivateConversation(machine))),
          prepareDispatch: (id, target, input) =>
            run(withSession(id, (session) => session.prepareDispatch(target, input))),
          acceptDispatchResponse: (id, target, input, frame) =>
            run(withSession(id, (session) => session.acceptResponse(target, input, frame))),
          prepareFeatureRpc: (id, input) =>
            run(withSession(id, (session) => session.prepareFeature(input))),
          acceptFeatureRpcResponse: (id, input, frame) =>
            run(withSession(id, (session) => session.acceptFeatureResponse(input, frame))),
        } satisfies Pick<
          E2eeWorkspaceRuntime,
          | 'privateRole'
          | 'privateDirectory'
          | 'privateSharing'
          | 'setPrivateSharing'
          | 'preparePrivateConversation'
          | 'prepareDispatch'
          | 'acceptDispatchResponse'
          | 'prepareFeatureRpc'
          | 'acceptFeatureRpcResponse'
        >)
      : {}),
    ...(host.capabilities.iroh
      ? ({
          // Route resolution runs inside the session; network waits run after it.
          irohPath: (id, target) =>
            run(withSession(id, (session) => session.irohPath(target))).then(
              (route) => route?.path() ?? ('none' as const)
            ),
          irohReady: (id, target) =>
            run(withSession(id, (session) => session.irohRoute(target)))
              .then((route) => route.ready())
              .catch(() => false),
          irohCall: (id, target, envelope, timeoutMs) =>
            run(withSession(id, (session) => session.irohRoute(target))).then((route) =>
              route.call(envelope, timeoutMs)
            ),
        } satisfies Pick<E2eeWorkspaceRuntime, 'irohReady' | 'irohCall' | 'irohPath'>)
      : {}),
    ...(host.capabilities.machineSharing
      ? ({
          readMachineSharing: (id, machine) =>
            run(withSession(id, (session) => session.readMachineSharing(machine))),
          updateMachineSharing: (id, machine, generation, requestId, change) =>
            run(
              withSession(id, (session) =>
                session.updateMachineSharing(machine, generation, requestId, change)
              )
            ),
        } satisfies Pick<E2eeWorkspaceRuntime, 'readMachineSharing' | 'updateMachineSharing'>)
      : {}),
  };
  const requester = personalHostAccountPairing(host);
  const checked = <A>(work: Effect.Effect<A, unknown>) =>
    Effect.gen(function* () {
      yield* guard(workspaceId);
      const result = yield* work;
      yield* guard(workspaceId);
      return result;
    });
  const accountRequester: AccountPairingIdentityHost = {
    workspaceId,
    genesisHash,
    prepareAccountIdentity: (pin) => checked(requester.prepareAccountIdentity(pin)),
    pendingPersonalJoin: () => checked(requester.pendingPersonalJoin()),
    acceptAccountHistory: (input) => checked(requester.acceptAccountHistory(input)),
    ...(requester.acceptAccountCheckpoint
      ? {
          acceptAccountCheckpoint: (input) => checked(requester.acceptAccountCheckpoint!(input)),
        }
      : {}),
    ...(requester.deviceCredential
      ? {
          deviceCredential: () => checked(requester.deviceCredential!()),
        }
      : {}),
  };
  const exposed = Object.assign(runtime, { accountRequester });
  requesters.set(exposed, accountRequester);
  recoveries.set(exposed, {
    restore: (input) =>
      checked(host.restoreRecovery(input)).pipe(
        Effect.catchIf(
          (error): error is PersonalAccessLoss => error instanceof PersonalAccessLoss,
          (loss) => Effect.fail(accessLossError(loss.code))
        )
      ),
    setup: (input) => withSession(workspaceId, (session) => session.setupRecovery(input)),
    revokeOtherRecoveryDevices: (input) =>
      withSession(workspaceId, (session) => session.revokeOtherRecoveryDevices(input)),
    abandonRecovery: (input) =>
      withSession(workspaceId, (session) => session.abandonRecovery(input)),
  });
  keyReceivers.set(exposed, (id) =>
    run(
      withSession(id, (session) =>
        Effect.gen(function* () {
          yield* installKeys(session, 'receive');
          return yield* status(session);
        })
      )
    )
  );
  return Object.freeze(exposed);
});
