import {
  Bytes,
  accountIdFromUserId,
  classifyLedgerClaim,
  contentPermissions,
  decodeForkClaimResolution,
  deviceByTransportKey,
  deviceIdHex,
  verifyForkClaimResolution,
} from '@lody/e2ee-core/protocol';
import { Cause, Clock, Context, Effect, Fiber, Result } from 'effect';
import { z } from 'zod';
import { E2EE_HISTORY_MAX_PAGE_RECORDS } from '@lody/cloud-api';
import type { CloudE2eePort, E2eeMachineSharingView } from '@lody/platform';
import { CloudE2eeLedgerOutage } from '../cloud-e2ee-errors';
import { withinAuthorityLimit, type AuthorityStamp } from './authority-clock';
import type { ForkConflictRecord, RealtimeJournal } from './realtime-journal';
import type { makeCliE2eeRuntime } from './runtime';

export type ExecutionAuthorization =
  | {
      readonly _tag: 'Authorized';
      readonly isCurrent?: () => boolean;
      /** Whose authority admitted the signer: the machine owner's own membership,
       * or another member through the owner's sharing policy. Only `owner` may
       * lend the turn's identity to derived work. */
      readonly principal?: 'owner' | 'member';
    }
  | {
      readonly _tag: 'Denied';
      readonly reason:
        | 'invalid-request'
        /** The signer has no write authority in the current ledger. */
        | 'not-authorized'
        /** This machine's own device is no longer a member. */
        | 'e2ee_machine_not_member'
        | 'e2ee_machine_not_owned'
        | 'e2ee_schedule_not_authorized'
        | 'e2ee_signature_missing'
        | 'e2ee_signature_invalid'
        | 'e2ee_machine_not_shared'
        /** The ledger declared a capability this version cannot verify; update Lody. */
        | 'e2ee_upgrade_required'
        /** An unresolved owner-membership ledger fork claim halted execution (formats-v1 §15.1). */
        | 'e2ee_fork_halted'
        /** The execution intent's ledger claim conflicts with the machine's verified chain. */
        | 'e2ee_ledger_fork_conflict'
        /** The execution intent's ledger claim could not be verified against the local chain. */
        | 'e2ee_ledger_claim_unverifiable'
        | 'unavailable'
        | 'closed';
    };

export type LedgerClaimCheckResult =
  | { readonly status: 'match' }
  | {
      readonly status: 'unknown';
      readonly reason: 'behind' | 'before-anchor' | 'pending-verification';
    }
  | { readonly status: 'conflict'; readonly ownerMembership: boolean; readonly halted: boolean };

export type PendingLedgerClaimVerification = {
  readonly signerDeviceId: Bytes.DeviceId;
  readonly ledgerPosition: number;
  readonly ledgerHead: Bytes.RecordHash;
  readonly reason: 'behind' | 'before-anchor' | 'pending-verification';
  readonly evidence: Uint8Array;
};

export type ForkClaimResolutionOutcome =
  | {
      readonly _tag: 'Applied';
      readonly outcome: 'resolved' | 'already-resolved' | 'not-found';
      readonly pendingOwnerConflicts: number;
      readonly resumed: boolean;
    }
  | {
      readonly _tag: 'Rejected';
      readonly reason:
        | 'closed'
        | 'unavailable'
        | 'e2ee_upgrade_required'
        | 'invalid-format'
        | 'target-mismatch'
        | 'not-authorized'
        | 'invalid-signature';
    };

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const utf8Bytes = (value: string) => Buffer.from(new TextEncoder().encode(value));
const denied = (reason: Extract<ExecutionAuthorization, { _tag: 'Denied' }>['reason']) =>
  ({ _tag: 'Denied', reason }) as const;
const requesterSchema = z.string().regex(/^[0-9a-f]{64}$/);
const ttl = 15 * 60_000;
/** Windows of specs/e2ee/execution-freshness-outage.md, from the last successful latest read. */
const OUTAGE_EXECUTION_WINDOW_MS = 4 * 60 * 60_000;
const OUTAGE_READ_WINDOW_MS = 24 * 60 * 60_000;
/** A failed read is not repeated for this long, so an outage does not delay every request. */
const OUTAGE_RETRY_MS = 60_000;
type Stamp = AuthorityStamp;
const FreshAuthorizeLedgerAt = Context.Reference<{ readonly at: Stamp; used: boolean } | undefined>(
  'lody/CliE2eeExecutionAuthorization/FreshAuthorizeLedgerAt',
  { defaultValue: () => undefined }
);
/** Wall-clock ends of the outage window, for the person to see; never authority. */
export type E2eeAccessWindow = { readonly executionUntilMs: number; readonly readUntilMs: number };

/** One workspace/device-identity lifetime. This gate grants admission only for the
 * immediate new execution; callers must authenticate the frame and claim its journal
 * separately. Never persist or forward its result as an authorization certificate. */
export const makeCliE2eeExecutionAuthorization = Effect.fn('CliE2eeExecutionAuthorization.make')(
  function* (options: {
    workspaceId: string;
    credential: string;
    cloud: Pick<CloudE2eePort, 'getHistory'>;
    sharing?: (
      requesterDevice: string,
      localProjectId?: string
    ) => Effect.Effect<{ allowed: boolean; reason?: string; isCurrent?: () => boolean }, unknown>;
    sessionSharing?: (
      requesterDevice: string,
      sessionId: string,
      sessionOwnerUserId?: string
    ) => Effect.Effect<{ allowed: boolean; isCurrent: () => boolean }, unknown>;
    onCredentialFailure?: (cause: unknown) => void;
    /** True while a window is in use, with its wall-clock ends (display only); false once
     * access is confirmed or refused again. */
    onWindowNotice?: (active: boolean, window?: E2eeAccessWindow) => void;
    forkJournal?: () => RealtimeJournal;
    onForkHalt?: () => void;
    onUnknownLedgerClaim?: (claim: PendingLedgerClaimVerification) => void;
    backfillBeforeAnchor?: (position: number) => Effect.Effect<Bytes.RecordHash | null, unknown>;
    runtime: Pick<
      Effect.Success<ReturnType<typeof makeCliE2eeRuntime>>,
      'status' | 'ingest' | 'executionLedger' | 'executionGeneration' | 'upgradeRequired'
    > &
      Partial<
        Pick<
          Effect.Success<ReturnType<typeof makeCliE2eeRuntime>>,
          'resolveVerifiedHistoricalHash' | 'hasExternalUpgradeHalt'
        >
      >;
  }) {
    const scope = yield* Effect.scope;
    const clock = yield* Clock.Clock;
    const self = (yield* options.runtime.status()).devicePublicKey;
    const stamp = Effect.gen(function* () {
      return { wall: yield* clock.currentTimeMillis, monotonic: yield* clock.monotonicTimeNanos };
    });
    const fresh = (start: Stamp, now: Stamp) => withinAuthorityLimit(start, now, ttl);
    const grants = new Map<string, Stamp>();
    let lastRead: Stamp | undefined;
    let outage: { at: Stamp } | undefined;
    let windowGeneration = 0;
    let noticed = false;
    const clearNotice = () => {
      if (!noticed) return;
      noticed = false;
      options.onWindowNotice?.(false);
    };
    const confirmRead = (started: Stamp) => {
      if (!lastRead || started.monotonic > lastRead.monotonic) lastRead = started;
      outage = undefined;
      clearNotice();
    };
    const endWindow = () => {
      windowGeneration += 1;
      lastRead = undefined;
      outage = undefined;
      clearNotice();
    };
    let flight: Fiber.Fiber<Stamp | undefined> | undefined;
    let closed = false;
    const authorityController = new AbortController();
    // Fence synchronously before asynchronous owner drain. Scope close still
    // owns the actual raw reads and final resource release.
    const invalidate = () => {
      closed = true;
      authorityController.abort();
      grants.clear();
    };
    yield* Effect.addFinalizer(() => Effect.sync(invalidate));

    const refresh = Effect.gen(function* () {
      const started = yield* stamp;
      let status = yield* options.runtime.status();
      const initial = status;
      let cursor: string | undefined;
      let checkpoint: Parameters<CloudE2eePort['getHistory']>[0]['checkpoint'];
      do {
        const page = yield* Effect.tryPromise({
          try: () =>
            options.cloud.getHistory({
              workspaceId: options.workspaceId,
              credential: options.credential,
              ...(cursor
                ? { cursor, checkpoint }
                : {
                    fromIndex: status.position ? status.length : 0,
                    limit: E2EE_HISTORY_MAX_PAGE_RECORDS,
                  }),
            }),
          catch: (cause) => {
            options.onCredentialFailure?.(cause);
            return cause;
          },
        });
        // One authenticated endpoint for all pages, never a requester-supplied proof.
        checkpoint ??= { ...page.checkpoint };
        if (
          checkpoint.length < initial.length ||
          (checkpoint.length === initial.length && checkpoint.headHash !== initial.headHash)
        ) {
          endWindow();
          return undefined;
        }
        if (
          checkpoint.length !== page.checkpoint.length ||
          checkpoint.headHash !== page.checkpoint.headHash
        ) {
          endWindow();
          return undefined;
        }
        status = yield* options.runtime.ingest(page);
        if (!fresh(started, yield* stamp)) {
          endWindow();
          return undefined;
        }
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      confirmRead(started);
      return started;
    }).pipe(
      Effect.timeout(30_000),
      Effect.catchCause((cause) => {
        if (Cause.hasInterrupts(cause)) return Effect.interrupt;
        return Effect.gen(function* () {
          const failure = Cause.squash(cause);
          if (failure instanceof CloudE2eeLedgerOutage || Cause.isTimeoutError(failure))
            outage = { at: yield* stamp };
          else endWindow();
          return undefined;
        });
      }),
      Effect.ensuring(
        Effect.sync(() => {
          flight = undefined;
        })
      )
    );

    // A cancelled waiter leaves the shared producer alive for its siblings. The
    // workspace Scope cancels the producer at close; late read replies cannot ingest.
    const refreshOnce = Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (closed) return undefined;
        if (!flight) flight = yield* Effect.forkIn(Effect.interruptible(refresh), scope);
        return yield* restore(Fiber.join(flight));
      })
    );
    const authorize = Effect.fn('CliE2eeExecutionAuthorization.authorize')(
      function* (
        workspaceId: string,
        requesterDevice: string,
        access: 'read' | 'execute' | 'owned-execute' | 'session-read',
        localProjectId?: string,
        sessionId?: string,
        sessionOwnerUserId?: string,
        requireFresh = false
      ): Effect.fn.Return<ExecutionAuthorization, unknown> {
        if (closed) return denied('closed');
        if (
          workspaceId !== options.workspaceId ||
          !requesterSchema.safeParse(requesterDevice).success
        )
          return denied('invalid-request');
        const requester = Bytes.signingPublicKey(Buffer.from(requesterDevice, 'hex'));
        if (Result.isFailure(requester)) return denied('invalid-request');
        const now = yield* stamp;
        if (closed) return denied('closed');
        for (const [device, start] of grants) if (!fresh(start, now)) grants.delete(device);
        let start = grants.get(requesterDevice);
        let relaxed = false;
        let freshAuthorizeAt: Stamp | undefined;
        if (!start) {
          relaxed =
            !!outage &&
            !!lastRead &&
            withinAuthorityLimit(outage.at, now, OUTAGE_RETRY_MS) &&
            withinAuthorityLimit(lastRead, now, OUTAGE_READ_WINDOW_MS);
          if (!relaxed) {
            start = yield* refreshOnce;
            if (start) freshAuthorizeAt = yield* stamp;
            relaxed = !start && !!outage;
          }
          if (relaxed) start = lastRead;
        }
        if (closed) return denied('closed');
        // A durable upgrade stop refuses everything, including cached grants and the
        // last verified view (a device revoked after the declaration still looks active).
        if ((yield* options.runtime.upgradeRequired()) !== null) {
          grants.clear();
          return denied('e2ee_upgrade_required');
        }
        if (!start || (!relaxed && !fresh(start, yield* stamp))) return denied('unavailable');
        const grantedFrom = start;
        const grantedInWindow = windowGeneration;
        // Offline state supplies immediate known revocations, never freshness.
        let generation = options.runtime.executionGeneration();
        let policyCurrent: (() => boolean) | undefined;
        const view = yield* options.runtime.executionLedger();
        const genesisHex = hex(view.genesis.toBytes());
        if (
          (access === 'execute' || access === 'owned-execute') &&
          options.forkJournal?.().hasPendingOwnerForkConflict({
            workspaceId: options.workspaceId,
            genesis: genesisHex,
          })
        ) {
          grants.clear();
          return denied('e2ee_fork_halted');
        }
        const state = view.inspectState();
        const local = deviceByTransportKey(state, self);
        if (!local || !state.members.has(Buffer.from(local.membershipId.toBytes()).toString('hex')))
          return denied('e2ee_machine_not_member');
        const permissions = yield* Effect.fromResult(contentPermissions(view, requester.success));
        const reader = deviceByTransportKey(state, requesterDevice);
        const mayRead =
          reader &&
          reader.kind !== 'recovery' &&
          state.members.has(Buffer.from(reader.membershipId.toBytes()).toString('hex'));
        if (
          access === 'read' || access === 'session-read' ? !mayRead : !permissions.mayWriteDocument
        ) {
          grants.delete(requesterDevice);
          return denied('not-authorized');
        }
        const sender = deviceByTransportKey(state, requesterDevice);
        const principal =
          sender &&
          Buffer.from(sender.membershipId.toBytes()).equals(
            Buffer.from(local.membershipId.toBytes())
          )
            ? ('owner' as const)
            : ('member' as const);
        const windowMs =
          principal === 'member'
            ? ttl
            : access === 'read' || access === 'session-read'
              ? OUTAGE_READ_WINDOW_MS
              : OUTAGE_EXECUTION_WINDOW_MS;
        const current = (at: Stamp) => {
          if (!relaxed || requireFresh) return fresh(grantedFrom, at);
          if (windowGeneration !== grantedInWindow) return false;
          return withinAuthorityLimit(grantedFrom, at, windowMs);
        };
        if (relaxed && !current(yield* stamp)) return denied('unavailable');
        if (principal === 'member') {
          grants.delete(requesterDevice);
          if (access === 'session-read') {
            if (!sessionId || !options.sessionSharing) return denied('e2ee_machine_not_shared');
            const generation = options.runtime.executionGeneration();
            const freshRef = freshAuthorizeAt ? { at: freshAuthorizeAt, used: false } : undefined;
            const shared = yield* options
              .sessionSharing(requesterDevice, sessionId, sessionOwnerUserId)
              .pipe(Effect.provideService(FreshAuthorizeLedgerAt, freshRef));
            if (
              !shared.allowed ||
              !shared.isCurrent() ||
              generation !== options.runtime.executionGeneration()
            )
              return denied('e2ee_machine_not_shared');
            // The session policy check may ingest new ledger state. Revalidate both
            // devices and reader eligibility before allowing even a history reply.
            const after = (yield* options.runtime.executionLedger()).inspectState();
            const machine = deviceByTransportKey(after, self),
              signer = deviceByTransportKey(after, requesterDevice);
            if (
              !machine ||
              !signer ||
              signer.kind === 'recovery' ||
              !after.members.has(Buffer.from(machine.membershipId.toBytes()).toString('hex')) ||
              !after.members.has(Buffer.from(signer.membershipId.toBytes()).toString('hex')) ||
              !current(yield* stamp)
            )
              return denied('not-authorized');
            const isCurrent = () =>
              !closed &&
              !(options.runtime.hasExternalUpgradeHalt?.() ?? false) &&
              options.runtime.executionGeneration() === generation &&
              shared.isCurrent() &&
              current({
                wall: clock.currentTimeMillisUnsafe(),
                monotonic: clock.monotonicTimeNanosUnsafe(),
              });
            return isCurrent()
              ? { _tag: 'Authorized' as const, isCurrent }
              : denied('not-authorized');
          }
          if (access !== 'execute') return denied('e2ee_machine_not_owned');
          if (!options.sharing) return denied('e2ee_machine_not_shared');
          const freshRef = freshAuthorizeAt ? { at: freshAuthorizeAt, used: false } : undefined;
          const shared = yield* options.sharing(requesterDevice, localProjectId).pipe(
            Effect.provideService(FreshAuthorizeLedgerAt, freshRef),
            Effect.catch(() => Effect.succeed({ allowed: false, isCurrent: undefined }))
          );
          if (!shared.allowed) return denied('e2ee_machine_not_shared');
          policyCurrent = shared.isCurrent;
          // The policy check yields, and verified records (a removal, revocation or
          // role change) may land meanwhile. Pin the generation first, then recheck
          // the requester and this machine against the ledger it names: a later
          // ingest makes isCurrent() false, an earlier one is seen here.
          generation = options.runtime.executionGeneration();
          const after = yield* options.runtime.executionLedger();
          const latest = after.inspectState();
          const machine = deviceByTransportKey(latest, self);
          const signer = deviceByTransportKey(latest, requesterDevice);
          if (
            !machine ||
            !latest.members.has(Buffer.from(machine.membershipId.toBytes()).toString('hex'))
          )
            return denied('e2ee_machine_not_member');
          if (
            !signer ||
            Buffer.from(signer.membershipId.toBytes()).equals(
              Buffer.from(machine.membershipId.toBytes())
            ) ||
            !(yield* Effect.fromResult(contentPermissions(after, requester.success)))
              .mayWriteDocument
          )
            return denied('not-authorized');
        }
        if (!current(yield* stamp)) return denied('unavailable');
        // Revocation may arrive while a native check yields. Nothing may publish
        // an old grant after the synchronous host fence, including cached reads.
        if (closed) return denied('closed');
        // Bounded cache; eviction can only require an earlier authenticated reread.
        if (grants.size >= 1024) grants.clear();
        if (relaxed) {
          if (principal === 'owner' && !noticed) {
            noticed = true;
            // The window runs from the last successful latest read, never from now.
            options.onWindowNotice?.(true, {
              executionUntilMs: grantedFrom.wall + OUTAGE_EXECUTION_WINDOW_MS,
              readUntilMs: grantedFrom.wall + OUTAGE_READ_WINDOW_MS,
            });
          }
        } else grants.set(requesterDevice, grantedFrom);
        if (access === 'read') return { _tag: 'Authorized' };
        return {
          _tag: 'Authorized',
          principal,
          isCurrent: () =>
            !closed &&
            !(options.runtime.hasExternalUpgradeHalt?.() ?? false) &&
            options.runtime.executionGeneration() === generation &&
            current({
              wall: clock.currentTimeMillisUnsafe(),
              monotonic: clock.monotonicTimeNanosUnsafe(),
            }) &&
            (policyCurrent?.() ?? true) &&
            !(
              (access === 'execute' || access === 'owned-execute') &&
              options.forkJournal?.().hasPendingOwnerForkConflict({
                workspaceId: options.workspaceId,
                genesis: genesisHex,
              })
            ),
        };
      },
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed(denied('unavailable'))
      )
    );
    const confirmRefreshedExecutionAuthority = Effect.fnUntraced(function* (
      view: import('@lody/e2ee-core/protocol').LedgerView,
      signerDeviceId: Bytes.DeviceId,
      localProjectId?: string
    ) {
      const state = view.inspectState();
      const ownMachine = deviceByTransportKey(state, self);
      if (!ownMachine || !state.members.has(hex(ownMachine.membershipId.toBytes()))) {
        return { status: 'denied' as const };
      }
      const activeSigner = state.devices.get(deviceIdHex(signerDeviceId));
      if (
        !activeSigner ||
        activeSigner.kind === 'recovery' ||
        !state.members.has(hex(activeSigner.membershipId.toBytes()))
      ) {
        return { status: 'denied' as const };
      }
      const signerKey = Bytes.signingPublicKey(activeSigner.keyBundle.transportPublicKey);
      if (Result.isFailure(signerKey)) {
        return { status: 'denied' as const };
      }
      const perms = contentPermissions(view, signerKey.success);
      if (Result.isFailure(perms) || !perms.success.mayWriteDocument) {
        return { status: 'denied' as const };
      }
      if (activeSigner.membershipId.equals(ownMachine.membershipId)) {
        return { status: 'authorized' as const, ownerMembership: true as const };
      }
      if (!options.sharing) {
        return { status: 'denied' as const };
      }
      const sharedResult = yield* Effect.result(
        options.sharing(hex(activeSigner.keyBundle.transportPublicKey), localProjectId)
      );
      if (Result.isFailure(sharedResult)) {
        return { status: 'unavailable' as const };
      }
      if (!sharedResult.success.allowed) {
        if (sharedResult.success.reason === 'policy-unavailable') {
          return { status: 'unavailable' as const };
        }
        return { status: 'denied' as const };
      }
      return {
        status: 'authorized' as const,
        ownerMembership: false as const,
      };
    });

    const recordVerifiedConflict = Effect.fnUntraced(function* (
      view: import('@lody/e2ee-core/protocol').LedgerView,
      input: {
        readonly signerDeviceId: Bytes.DeviceId;
        readonly ledgerPosition: number;
        readonly ledgerHead: Bytes.RecordHash;
        readonly evidence: Uint8Array;
        readonly localProjectId?: string;
      },
      localHead: Bytes.RecordHash
    ) {
      const authority = yield* confirmRefreshedExecutionAuthority(
        view,
        input.signerDeviceId,
        input.localProjectId
      );
      if (authority.status === 'unavailable') {
        return {
          status: 'conflict' as const,
          ownerMembership: false,
          halted: false,
          settled: false,
        };
      }
      if (authority.status === 'denied') {
        return {
          status: 'conflict' as const,
          ownerMembership: false,
          halted: false,
          settled: true,
        };
      }
      const signerIdHex = deviceIdHex(input.signerDeviceId);
      let halted = false;
      if (options.forkJournal) {
        const recorded = options.forkJournal().recordForkConflict({
          workspaceId: options.workspaceId,
          genesis: hex(view.genesis.toBytes()),
          conflictSignerDeviceId: signerIdHex,
          conflictPosition: input.ledgerPosition,
          localHead: hex(localHead.toBytes()),
          claimedHead: hex(input.ledgerHead.toBytes()),
          ownerMembership: authority.ownerMembership,
          evidence: Uint8Array.from(input.evidence),
        });
        halted = recorded.status === 'pending' && recorded.ownerMembership;
        if (halted) {
          grants.clear();
          options.onForkHalt?.();
        }
      } else if (authority.ownerMembership) {
        halted = true;
        grants.clear();
        options.onForkHalt?.();
      }
      return {
        status: 'conflict' as const,
        ownerMembership: authority.ownerMembership,
        halted,
        settled: true,
      };
    });

    const scheduleBackgroundVerification = (
      genesisHex: string,
      input: {
        readonly signerDeviceId: Bytes.DeviceId;
        readonly ledgerPosition: number;
        readonly ledgerHead: Bytes.RecordHash;
        readonly evidence: Uint8Array;
        readonly localProjectId?: string;
      },
      reason: 'behind' | 'before-anchor' | 'pending-verification',
      verifiedLocalHead?: string
    ) => {
      options.forkJournal?.().recordPendingLedgerClaim({
        workspaceId: options.workspaceId,
        genesis: genesisHex,
        signerDeviceId: deviceIdHex(input.signerDeviceId),
        ledgerPosition: input.ledgerPosition,
        claimedHead: hex(input.ledgerHead.toBytes()),
        reason,
        ...(input.localProjectId ? { localProjectId: input.localProjectId } : {}),
        ...(verifiedLocalHead ? { verifiedLocalHead } : {}),
        evidence: Uint8Array.from(input.evidence),
      });
      options.onUnknownLedgerClaim?.({
        signerDeviceId: input.signerDeviceId,
        ledgerPosition: input.ledgerPosition,
        ledgerHead: input.ledgerHead,
        reason,
        evidence: Uint8Array.from(input.evidence),
      });
      if (closed || reason !== 'before-anchor' || !options.backfillBeforeAnchor) return;
      const backfill = options.backfillBeforeAnchor;
      Effect.runFork(
        Effect.gen(function* () {
          const backfilledHash = yield* backfill(input.ledgerPosition).pipe(
            Effect.orElseSucceed(() => null)
          );
          if (closed || !backfilledHash) return;
          if (backfilledHash.equals(input.ledgerHead)) {
            options.forkJournal?.().deletePendingLedgerClaim({
              workspaceId: options.workspaceId,
              genesis: genesisHex,
              signerDeviceId: deviceIdHex(input.signerDeviceId),
              ledgerPosition: input.ledgerPosition,
              claimedHead: hex(input.ledgerHead.toBytes()),
              ...(input.localProjectId ? { localProjectId: input.localProjectId } : {}),
            });
            return;
          }
          options.forkJournal?.().recordPendingLedgerClaim({
            workspaceId: options.workspaceId,
            genesis: genesisHex,
            signerDeviceId: deviceIdHex(input.signerDeviceId),
            ledgerPosition: input.ledgerPosition,
            claimedHead: hex(input.ledgerHead.toBytes()),
            reason: 'pending-verification',
            ...(input.localProjectId ? { localProjectId: input.localProjectId } : {}),
            verifiedLocalHead: hex(backfilledHash.toBytes()),
            evidence: Uint8Array.from(input.evidence),
          });
          const refreshed = yield* refreshOnce;
          if (closed || !refreshed) return;
          const view = yield* options.runtime.executionLedger();
          const recorded = yield* recordVerifiedConflict(view, input, backfilledHash);
          if (recorded.settled) {
            options.forkJournal?.().deletePendingLedgerClaim({
              workspaceId: options.workspaceId,
              genesis: genesisHex,
              signerDeviceId: deviceIdHex(input.signerDeviceId),
              ledgerPosition: input.ledgerPosition,
              claimedHead: hex(input.ledgerHead.toBytes()),
              ...(input.localProjectId ? { localProjectId: input.localProjectId } : {}),
            });
          }
        }).pipe(Effect.ignore)
      );
    };

    const checkLedgerClaim = Effect.fnUntraced(function* (input: {
      readonly signerDeviceId: Bytes.DeviceId;
      readonly ledgerPosition: number;
      readonly ledgerHead: Bytes.RecordHash;
      readonly evidence: Uint8Array;
      readonly localProjectId?: string;
    }): Effect.fn.Return<LedgerClaimCheckResult, unknown> {
      let view = yield* options.runtime.executionLedger();
      const genesisHex = hex(view.genesis.toBytes());
      const signerIdHex = deviceIdHex(input.signerDeviceId);
      const claimedHeadHex = hex(input.ledgerHead.toBytes());
      const existingConflict = options.forkJournal?.().findForkConflict({
        workspaceId: options.workspaceId,
        genesis: genesisHex,
        conflictSignerDeviceId: signerIdHex,
        conflictPosition: input.ledgerPosition,
        claimedHead: claimedHeadHex,
      });
      if (existingConflict) {
        options.forkJournal?.().deletePendingLedgerClaim({
          workspaceId: options.workspaceId,
          genesis: genesisHex,
          signerDeviceId: signerIdHex,
          ledgerPosition: input.ledgerPosition,
          claimedHead: claimedHeadHex,
          ...(input.localProjectId ? { localProjectId: input.localProjectId } : {}),
        });
        return {
          status: 'conflict',
          ownerMembership: existingConflict.ownerMembership,
          halted: existingConflict.status === 'pending' && existingConflict.ownerMembership,
        };
      }
      const clearPending = () =>
        options.forkJournal?.().deletePendingLedgerClaim({
          workspaceId: options.workspaceId,
          genesis: genesisHex,
          signerDeviceId: signerIdHex,
          ledgerPosition: input.ledgerPosition,
          claimedHead: claimedHeadHex,
          ...(input.localProjectId ? { localProjectId: input.localProjectId } : {}),
        });
      const persistedVerifiedLocalHead = () =>
        options.forkJournal?.().findVerifiedPendingLocalHead({
          workspaceId: options.workspaceId,
          genesis: genesisHex,
          signerDeviceId: signerIdHex,
          ledgerPosition: input.ledgerPosition,
          claimedHead: claimedHeadHex,
        }) ?? undefined;
      const priorVerifiedLocalHead = persistedVerifiedLocalHead();
      if (priorVerifiedLocalHead && priorVerifiedLocalHead !== claimedHeadHex) {
        const savedHash = Bytes.recordHash(Buffer.from(priorVerifiedLocalHead, 'hex'));
        if (Result.isSuccess(savedHash)) {
          const refreshed = yield* refreshOnce;
          if (!refreshed) {
            scheduleBackgroundVerification(
              genesisHex,
              input,
              'pending-verification',
              priorVerifiedLocalHead
            );
            return { status: 'conflict', ownerMembership: false, halted: false };
          }
          view = yield* options.runtime.executionLedger();
          const conflictResult = yield* recordVerifiedConflict(view, input, savedHash.success);
          if (conflictResult.settled) {
            clearPending();
          } else {
            scheduleBackgroundVerification(
              genesisHex,
              input,
              'pending-verification',
              priorVerifiedLocalHead
            );
          }
          return {
            status: 'conflict',
            ownerMembership: conflictResult.ownerMembership,
            halted: conflictResult.halted,
          };
        }
      }
      let preRefreshVerifiedLocalHead: Bytes.RecordHash | undefined;
      let classified = yield* Effect.fromResult(
        classifyLedgerClaim(view, input.ledgerPosition, input.ledgerHead)
      );
      if (classified.status === 'match') {
        if (
          input.ledgerPosition < view.length - 1 &&
          options.runtime.resolveVerifiedHistoricalHash
        ) {
          const resolved = yield* options.runtime.resolveVerifiedHistoricalHash(
            input.ledgerPosition
          );
          if (resolved.status !== 'verified') {
            scheduleBackgroundVerification(genesisHex, input, 'pending-verification');
            return { status: 'unknown', reason: 'pending-verification' };
          }
          if (resolved.hash.equals(input.ledgerHead)) {
            clearPending();
            return { status: 'match' };
          }
          preRefreshVerifiedLocalHead = resolved.hash;
          classified = { status: 'conflict', localHead: resolved.hash };
        } else {
          clearPending();
          return { status: 'match' };
        }
      } else if (
        classified.status === 'conflict' &&
        (input.ledgerPosition === view.length - 1 || input.ledgerPosition === 0)
      ) {
        preRefreshVerifiedLocalHead = classified.localHead;
      }
      const refreshed = yield* refreshOnce;
      if (!refreshed) {
        if (classified.status === 'conflict') {
          let verifiedLocalHeadHex: string | undefined;
          if (preRefreshVerifiedLocalHead) {
            verifiedLocalHeadHex = hex(preRefreshVerifiedLocalHead.toBytes());
          } else if (
            input.ledgerPosition > 0 &&
            input.ledgerPosition < view.length - 1 &&
            options.runtime.resolveVerifiedHistoricalHash
          ) {
            const resolved = yield* options.runtime.resolveVerifiedHistoricalHash(
              input.ledgerPosition
            );
            if (resolved.status !== 'verified') {
              const savedLocalHead = persistedVerifiedLocalHead();
              if (savedLocalHead && savedLocalHead !== hex(input.ledgerHead.toBytes())) {
                scheduleBackgroundVerification(
                  genesisHex,
                  input,
                  'pending-verification',
                  savedLocalHead
                );
                return { status: 'conflict', ownerMembership: false, halted: false };
              }
              scheduleBackgroundVerification(genesisHex, input, 'pending-verification');
              return { status: 'unknown', reason: 'pending-verification' };
            }
            if (resolved.hash.equals(input.ledgerHead)) {
              clearPending();
              return { status: 'match' };
            }
            verifiedLocalHeadHex = hex(resolved.hash.toBytes());
          } else {
            verifiedLocalHeadHex = hex(classified.localHead.toBytes());
          }
          scheduleBackgroundVerification(
            genesisHex,
            input,
            'pending-verification',
            verifiedLocalHeadHex
          );
          return { status: 'conflict', ownerMembership: false, halted: false };
        }
        scheduleBackgroundVerification(genesisHex, input, classified.reason);
        return { status: 'unknown', reason: classified.reason };
      }
      view = yield* options.runtime.executionLedger();
      classified = yield* Effect.fromResult(
        classifyLedgerClaim(view, input.ledgerPosition, input.ledgerHead)
      );
      let localHead: Bytes.RecordHash;
      if (classified.status === 'unknown') {
        if (preRefreshVerifiedLocalHead) {
          localHead = preRefreshVerifiedLocalHead;
        } else {
          scheduleBackgroundVerification(genesisHex, input, classified.reason);
          return { status: 'unknown', reason: classified.reason };
        }
      } else {
        localHead = classified.localHead;
        if (
          input.ledgerPosition < view.length - 1 &&
          options.runtime.resolveVerifiedHistoricalHash
        ) {
          const resolved = yield* options.runtime.resolveVerifiedHistoricalHash(
            input.ledgerPosition
          );
          if (resolved.status !== 'verified') {
            if (preRefreshVerifiedLocalHead) {
              localHead = preRefreshVerifiedLocalHead;
            } else if (input.ledgerPosition === 0) {
              const genesisRecordHash = Result.getOrThrow(Bytes.recordHash(view.genesis.toBytes()));
              if (genesisRecordHash.equals(input.ledgerHead)) {
                clearPending();
                return { status: 'match' };
              }
              localHead = genesisRecordHash;
            } else {
              const savedLocalHead = persistedVerifiedLocalHead();
              const savedHash = savedLocalHead
                ? Bytes.recordHash(Buffer.from(savedLocalHead, 'hex'))
                : undefined;
              if (savedHash && Result.isSuccess(savedHash)) {
                if (savedHash.success.equals(input.ledgerHead)) {
                  clearPending();
                  return { status: 'match' };
                }
                localHead = savedHash.success;
              } else {
                scheduleBackgroundVerification(genesisHex, input, 'pending-verification');
                return { status: 'unknown', reason: 'pending-verification' };
              }
            }
          } else if (resolved.hash.equals(input.ledgerHead)) {
            clearPending();
            return { status: 'match' };
          } else {
            localHead = resolved.hash;
          }
        } else if (classified.status === 'match') {
          clearPending();
          return { status: 'match' };
        }
      }
      const conflictResult = yield* recordVerifiedConflict(view, input, localHead);
      if (conflictResult.settled) {
        clearPending();
      } else {
        scheduleBackgroundVerification(
          genesisHex,
          input,
          'pending-verification',
          hex(localHead.toBytes())
        );
      }
      return {
        status: 'conflict',
        ownerMembership: conflictResult.ownerMembership,
        halted: conflictResult.halted,
      };
    });

    const retryPendingLedgerClaims = Effect.fnUntraced(function* () {
      if (closed || !options.forkJournal) return 0;
      const view = yield* options.runtime.executionLedger();
      const genesisHex = hex(view.genesis.toBytes());
      const pending = options.forkJournal().listPendingLedgerClaims({
        workspaceId: options.workspaceId,
        genesis: genesisHex,
      });
      let settled = 0;
      for (const item of pending) {
        if (closed) break;
        const signerDeviceId = Bytes.deviceId(Buffer.from(item.signerDeviceId, 'hex'));
        const ledgerHead = Bytes.recordHash(Buffer.from(item.claimedHead, 'hex'));
        if (Result.isFailure(signerDeviceId) || Result.isFailure(ledgerHead)) {
          options.forkJournal().deletePendingLedgerClaim(item);
          continue;
        }
        const claimInput = {
          signerDeviceId: signerDeviceId.success,
          ledgerPosition: item.ledgerPosition,
          ledgerHead: ledgerHead.success,
          evidence: item.evidence,
          ...(item.localProjectId ? { localProjectId: item.localProjectId } : {}),
        };
        if (item.reason === 'before-anchor' && options.backfillBeforeAnchor) {
          const backfilledHash = yield* options
            .backfillBeforeAnchor(item.ledgerPosition)
            .pipe(Effect.orElseSucceed(() => null));
          if (!backfilledHash) continue;
          if (backfilledHash.equals(ledgerHead.success)) {
            options.forkJournal().deletePendingLedgerClaim(item);
            settled += 1;
            continue;
          }
          options.forkJournal().recordPendingLedgerClaim({
            workspaceId: options.workspaceId,
            genesis: genesisHex,
            signerDeviceId: item.signerDeviceId,
            ledgerPosition: item.ledgerPosition,
            claimedHead: item.claimedHead,
            reason: 'pending-verification',
            ...(item.localProjectId ? { localProjectId: item.localProjectId } : {}),
            verifiedLocalHead: hex(backfilledHash.toBytes()),
            evidence: Uint8Array.from(item.evidence),
          });
          const refreshed = yield* refreshOnce;
          if (!refreshed) continue;
          const freshView = yield* options.runtime.executionLedger();
          const recorded = yield* recordVerifiedConflict(freshView, claimInput, backfilledHash);
          if (recorded.settled) {
            options.forkJournal().deletePendingLedgerClaim(item);
            settled += 1;
          }
          continue;
        }
        const result = yield* checkLedgerClaim(claimInput);
        if (
          result.status === 'match' ||
          (result.status === 'conflict' &&
            !options
              .forkJournal()
              .listPendingLedgerClaims({ workspaceId: options.workspaceId, genesis: genesisHex })
              .some(
                (row) =>
                  row.signerDeviceId === item.signerDeviceId &&
                  row.ledgerPosition === item.ledgerPosition &&
                  row.claimedHead === item.claimedHead &&
                  row.localProjectId === item.localProjectId
              ))
        ) {
          settled += 1;
        }
      }
      return settled;
    });

    const applyForkClaimResolution = Effect.fnUntraced(function* (
      envelopeBytes: Uint8Array
    ): Effect.fn.Return<ForkClaimResolutionOutcome, unknown> {
      if (closed) return { _tag: 'Rejected', reason: 'closed' };
      if (!options.forkJournal) return { _tag: 'Rejected', reason: 'unavailable' };
      const decoded = decodeForkClaimResolution(envelopeBytes);
      if (Result.isFailure(decoded)) return { _tag: 'Rejected', reason: 'invalid-format' };
      const refreshed = yield* refreshOnce;
      if (closed) return { _tag: 'Rejected', reason: 'closed' };
      if (!refreshed) return { _tag: 'Rejected', reason: 'unavailable' };
      if ((yield* options.runtime.upgradeRequired()) !== null)
        return { _tag: 'Rejected', reason: 'e2ee_upgrade_required' };
      const view = yield* options.runtime.executionLedger();
      const state = view.inspectState();
      const { body } = decoded.success;
      if (
        !utf8Bytes(body.workspaceId).equals(utf8Bytes(options.workspaceId)) ||
        !body.genesis.equals(view.genesis)
      )
        return { _tag: 'Rejected', reason: 'target-mismatch' };
      const ownMachine = deviceByTransportKey(state, self);
      if (!ownMachine || !body.targetMachineDeviceId.equals(ownMachine.deviceId))
        return { _tag: 'Rejected', reason: 'target-mismatch' };
      const resolver = state.devices.get(deviceIdHex(body.resolverDeviceId));
      if (
        !resolver ||
        resolver.kind !== 'personal' ||
        !resolver.membershipId.equals(ownMachine.membershipId) ||
        !state.members.has(hex(ownMachine.membershipId.toBytes()))
      )
        return { _tag: 'Rejected', reason: 'not-authorized' };
      const verified = verifyForkClaimResolution(
        envelopeBytes,
        resolver.keyBundle.signingPublicKey
      );
      if (Result.isFailure(verified)) return { _tag: 'Rejected', reason: 'invalid-signature' };
      const result = options.forkJournal().resolveForkConflict({
        workspaceId: options.workspaceId,
        genesis: hex(view.genesis.toBytes()),
        conflictSignerDeviceId: hex(body.conflictSignerDeviceId.toBytes()),
        conflictPosition: body.conflictPosition,
        localHead: hex(body.localHead.toBytes()),
        claimedHead: hex(body.claimedHead.toBytes()),
        resolution: Uint8Array.from(envelopeBytes),
      });
      return {
        _tag: 'Applied',
        outcome: result.outcome,
        pendingOwnerConflicts: result.pendingOwnerConflicts,
        resumed: result.outcome === 'resolved' && result.pendingOwnerConflicts === 0,
      };
    });

    const listForkConflicts = Effect.fnUntraced(function* (filter?: {
      readonly status?: 'pending' | 'resolved';
      readonly ownerOnly?: boolean;
    }): Effect.fn.Return<readonly ForkConflictRecord[], unknown> {
      if (!options.forkJournal) return [];
      const view = yield* options.runtime.executionLedger();
      return options
        .forkJournal()
        .listForkConflicts(
          { workspaceId: options.workspaceId, genesis: hex(view.genesis.toBytes()) },
          filter
        );
    });

    const listPendingOwnerConflicts = Effect.fnUntraced(function* () {
      const view = yield* options.runtime.executionLedger();
      const genesisHex = hex(view.genesis.toBytes());
      const ownMachine = deviceByTransportKey(view.inspectState(), self);
      const targetMachineDeviceId = ownMachine ? hex(ownMachine.deviceId.toBytes()) : '';
      const conflicts = options.forkJournal
        ? options
            .forkJournal()
            .listForkConflicts(
              { workspaceId: options.workspaceId, genesis: genesisHex },
              { status: 'pending', ownerOnly: true }
            )
            .map((row) => ({
              conflictSignerDeviceId: row.conflictSignerDeviceId,
              conflictPosition: row.conflictPosition,
              localHead: row.localHead,
              claimedHead: row.claimedHead,
              recordedAt: row.recordedAt,
            }))
        : [];
      return {
        workspaceId: options.workspaceId,
        genesis: genesisHex,
        targetMachineDeviceId,
        conflicts,
      };
    });

    return {
      checkLedgerClaim,
      retryPendingLedgerClaims,
      applyForkClaimResolution,
      listForkConflicts,
      listPendingOwnerConflicts,
      authorizeExecution: (
        workspaceId: string,
        requesterDevice: string,
        localProjectId?: string,
        requireFresh = false
      ) =>
        authorize(
          workspaceId,
          requesterDevice,
          'execute',
          localProjectId,
          undefined,
          undefined,
          requireFresh
        ),
      authorizeOwnedExecution: (
        workspaceId: string,
        requesterDevice: string,
        requireFresh = false
      ) =>
        authorize(
          workspaceId,
          requesterDevice,
          'owned-execute',
          undefined,
          undefined,
          undefined,
          requireFresh
        ),
      refreshLedger: Effect.gen(function* () {
        const freshRef = yield* FreshAuthorizeLedgerAt;
        if (freshRef && !freshRef.used && !closed) {
          freshRef.used = true;
          if (withinAuthorityLimit(freshRef.at, yield* stamp, 1_000)) return;
        }
        const value = yield* refreshOnce;
        if (!value) return yield* Effect.fail('unavailable' as const);
      }),
      authorizeSessionRead: (
        workspaceId: string,
        requesterDevice: string,
        rootSessionId: string,
        sessionOwnerUserId?: string
      ) =>
        authorize(
          workspaceId,
          requesterDevice,
          'session-read',
          undefined,
          rootSessionId,
          sessionOwnerUserId
        ),
      authorizeRead: (workspaceId: string, requesterDevice: string) =>
        authorize(workspaceId, requesterDevice, 'read'),
      /** A reply moved the ledger back. Ordinary grants are unaffected; a later read reopens it. */
      endOutageWindow: endWindow,
      /** A background ledger read counts as a successful read once its callback runs. */
      beginLatestRead: (startedAt?: { readonly wall: number; readonly monotonic: bigint }) => {
        const started = startedAt ?? {
          wall: clock.currentTimeMillisUnsafe(),
          monotonic: clock.monotonicTimeNanosUnsafe(),
        };
        const generation = windowGeneration;
        return () => {
          if (!closed && generation === windowGeneration) confirmRead(started);
        };
      },
      authoritySignal: authorityController.signal,
      invalidate,
    };
  }
);

export type CliE2eeSessionReadTarget = {
  machineId: string;
  rootSessionId: string;
  requesterUserId: string;
  sessionOwnerUserId?: string;
  localProjectId?: string;
};
/** Proxy reads retain the intersection of the source account and declared human. */
export const authorizeCliE2eeSessionTarget = (
  options: {
    runtime: Pick<
      Effect.Success<ReturnType<typeof makeCliE2eeRuntime>>,
      'executionLedger' | 'executionGeneration'
    >;
    sourceDevice: string;
    readPolicy?: (machineId: string) => Effect.Effect<E2eeMachineSharingView, unknown>;
  },
  target: CliE2eeSessionReadTarget
) =>
  Effect.gen(function* () {
    const state = (yield* options.runtime.executionLedger()).inspectState();
    const generation = options.runtime.executionGeneration();
    const source = deviceByTransportKey(state, options.sourceDevice);
    if (!source || source.kind === 'recovery') return false;
    const issuer = state.members.get(Buffer.from(source.membershipId.toBytes()).toString('hex'));
    const account = issuer && accountIdFromUserId(issuer.userId);
    if (!account || Result.isFailure(account)) return false;
    const machine = [...state.devices.values()].find(
      (row) => row.kind === 'machine' && row.machineId === target.machineId
    );
    if (!machine) return false;
    let policy: E2eeMachineSharingView | undefined;
    const check = Effect.fnUntraced(function* (userId: string) {
      const member = [...state.members.entries()].find(([, row]) => {
        const account = accountIdFromUserId(row.userId);
        return Result.isSuccess(account) && account.success === userId;
      });
      if (!member) return false;
      if (
        Buffer.from(machine.membershipId.toBytes()).toString('hex') === member[0] ||
        target.sessionOwnerUserId === userId
      )
        return true;
      if (!options.readPolicy) return false;
      policy ??= yield* options.readPolicy(target.machineId);
      if (policy.removed || policy.unavailable) return false;
      return (
        (member[1].role !== 'guest' &&
          policy.sharedWithTeam &&
          (!target.localProjectId || policy.projects.includes(target.localProjectId))) ||
        policy.sessions.some(
          (row) =>
            row.sessionId === target.rootSessionId &&
            (row.audience === 'team' || row.audience.userId === userId)
        )
      );
    });
    const allowed = (yield* check(account.success)) && (yield* check(target.requesterUserId));
    return allowed && generation === options.runtime.executionGeneration();
  });
