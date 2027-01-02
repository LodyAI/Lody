import { Clock, Deferred, Effect, Exit, Result, Semaphore } from 'effect';
import { z } from 'zod';
import type { E2eeAutomaticPairingCommand, E2eeAutomaticPairingRecord } from '@lody/cloud-api';
import type {
  E2eeAccountPairingRequestState,
  E2eeAutomaticPairingState,
  E2eeAutomaticPairingReview,
  E2eeWorkspaceRuntime,
} from '@lody/platform';

/** Immutable, account/workspace-bound announcement of one automatic request. */
export const AutomaticPairingContextSchema = z
  .object({
    version: z.literal(1),
    id: z.string().regex(/^[0-9a-f]{32}$/),
    accountId: z.string().min(1).max(256),
    workspaceId: z.string().min(1).max(256),
    genesisHash: z.string().regex(/^[0-9a-f]{64}$/),
    deviceName: z.string().min(1).max(128),
    expiresAt: z.number().int().positive().safe(),
  })
  .strict();
/** The announcement is discovery only; it carries no secret and grants no access. */
export type AutomaticPairingContext = z.infer<typeof AutomaticPairingContextSchema>;

type Hint = { workspaceId: string; name: string; genesisHash: string };
type ApprovableWorkspace = {
  readonly workspaceId: string;
  readonly name: string;
  readonly deviceId?: string;
  readonly admitted?: true;
};
/** The relay transports public announcements only. It never receives a pairing code. */
export interface AutomaticPairingRelay {
  subscribe?(changed: () => void): () => void;
  /** Optional push hint that one request row changed; `read` still verifies it. Lets a
   * requester learn of approval without waiting for its next poll. */
  subscribeRead?(id: string, changed: () => void): () => void;
  pending(): Effect.Effect<readonly E2eeAutomaticPairingRecord[], unknown>;
  read(id: string): Effect.Effect<E2eeAutomaticPairingRecord | null, unknown>;
  exchange(
    command: E2eeAutomaticPairingCommand
  ): Effect.Effect<E2eeAutomaticPairingRecord, unknown>;
}

/**
 * Compile-time monotonic phase ordering for automatic pairing state machines.
 * A state slot can only advance to a strictly higher rank or refine within the
 * same rank; backward transitions are rejected by TypeScript's type checker.
 */
type RequesterPhaseRank = {
  readonly Preparing: 0;
  readonly Waiting: 1;
  readonly AdmittedSyncing: 2;
  readonly Terminal: 3;
};

type ApproverPhaseRank = {
  readonly Announced: 0;
  readonly Verified: 1;
  readonly Authorizing: 2;
  readonly Terminal: 3;
};

type AllowedSourceRanksForTarget = {
  readonly 0: 0;
  readonly 1: 0 | 1;
  readonly 2: 0 | 1 | 2;
  readonly 3: 0 | 1 | 2 | 3;
};

type AllowedRequesterNext<From extends RequesterState['_tag']> = Extract<
  RequesterState,
  {
    readonly _tag: {
      [K in RequesterState['_tag']]: [RequesterPhaseRank[From]] extends [
        AllowedSourceRanksForTarget[RequesterPhaseRank[K]],
      ]
        ? K
        : never;
    }[RequesterState['_tag']];
  }
>;

type AllowedApproverNext<From extends ApproverState['_tag']> = Extract<
  ApproverState,
  {
    readonly _tag: {
      [K in ApproverState['_tag']]: [ApproverPhaseRank[From]] extends [
        AllowedSourceRanksForTarget[ApproverPhaseRank[K]],
      ]
        ? K
        : never;
    }[ApproverState['_tag']];
  }
>;

type RequesterState =
  | {
      /** Before the native request exists. `attempted`: a submission was sent, so a
       * retained open request with this deadline is this device's own original. */
      readonly _tag: 'Preparing';
      readonly attempted: boolean;
      readonly targetOnly?: boolean;
      readonly fresh?: boolean;
    }
  | {
      readonly _tag: 'Waiting';
      readonly lookupId: string;
      /** The host-drawn code this device shows; never sent to the discovery relay. */
      readonly pairingString: string;
    }
  | {
      readonly _tag: 'AdmittedSyncing';
      readonly lookupId?: string;
    }
  | {
      readonly _tag: 'Terminal';
      /** `revoked` / `removed`: this device's exact access loss for this workspace. */
      readonly outcome:
        | 'joined'
        | 'declined'
        | 'cancelled'
        | 'expired'
        | 'revoked'
        | 'removed'
        | 'upgrade-required';
      readonly lookupId?: string;
      readonly attempted: boolean;
    };

type VerifiedRequest = {
  /** The code the person typed or scanned; the host verified the request under it. */
  readonly pairingString: string;
  readonly nativeRequestId: string;
  readonly deviceName: string;
  readonly approximateLocation: string | null;
  readonly requestedAt: number;
  readonly workspaces: readonly ApprovableWorkspace[];
  readonly unavailable: readonly { readonly workspaceId: string; readonly name: string }[];
};

type ApproverState =
  | {
      /** Announced by the relay; no code has been entered, so nothing can be signed. */
      readonly _tag: 'Announced';
    }
  | ({ readonly _tag: 'Verified' } & VerifiedRequest)
  | ({
      readonly _tag: 'Authorizing';
      readonly workspaceIds: readonly string[];
      readonly phase: 'waiting' | 'syncing';
    } & VerifiedRequest)
  | {
      readonly _tag: 'Terminal';
      readonly outcome: 'joined' | 'declined' | 'cancelled' | 'expired';
    };

type RequesterEntry = {
  readonly context: AutomaticPairingContext;
  readonly gate: Semaphore.Semaphore;
  state: RequesterState;
};

type ApproverEntry = {
  readonly context: AutomaticPairingContext;
  readonly gate: Semaphore.Semaphore;
  state: ApproverState;
};

const advanceRequester = <From extends RequesterState['_tag']>(
  entry: RequesterEntry,
  _from: From,
  next: AllowedRequesterNext<From>
): void => {
  entry.state = next;
};

const advanceApprover = <From extends ApproverState['_tag']>(
  entry: ApproverEntry,
  _from: From,
  next: AllowedApproverNext<From>
): void => {
  entry.state = next;
};

const refuse = (code: string) => Object.assign(new Error(`e2ee_${code}`), { code });
const promise = <A>(work: () => Promise<A>) =>
  Effect.tryPromise({ try: work, catch: (cause) => cause });
const id = (crypto: Crypto) =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('');
const SIBLING_RETRY_INTERVAL_MS = 2_000;
const SIBLING_RETRY_MAX_ATTEMPTS = 10;
const hasPendingApprovedSiblings = (
  state: E2eeAccountPairingRequestState | null | undefined,
  primaryWorkspaceId: string
): boolean =>
  Boolean(
    state &&
    state.status === 'waiting' &&
    state.workspaces.some(
      (item) =>
        item.workspaceId !== primaryWorkspaceId &&
        item.state === 'pending' &&
        item.approval === 'approved'
    )
  );
const isSettledPartialApproval = (
  state: E2eeAccountPairingRequestState | null | undefined
): boolean =>
  Boolean(
    state &&
    state.status === 'waiting' &&
    state.workspaces.some((item) => item.approval === 'omitted') &&
    state.workspaces.some((item) => item.state === 'joined') &&
    !state.workspaces.some((item) => item.approval === 'approved' && item.state === 'pending')
  );
/** Bound for each relay call: a hosted client queues writes while offline and would
 * otherwise hold a request's gate, and every later read of that request, forever. */
const RELAY_TIMEOUT_MS = 15_000;
/** Bound for the best-effort `cancelled` notice sent after a local cancellation. */
const CANCEL_NOTICE_TIMEOUT_MS = 5_000;
/** A device that keeps asking announces itself again this soon after it withdrew. */
const RENEWAL_GAP_MS = 30_000;
const bounded = <A>(work: Effect.Effect<A, unknown>, ms: number) =>
  work.pipe(Effect.timeoutOrElse({ duration: ms, orElse: () => Effect.fail(refuse('network')) }));
const original = (context: AutomaticPairingContext) =>
  JSON.stringify(AutomaticPairingContextSchema.parse(context));

/**
 * Application-owned automatic pairing over the existing retained account pairing
 * workflow (proposal 2026-12-03 §11). A new device asks its host for a request with a
 * freshly drawn 128-bit pairing code, shows that code, and announces the request to the
 * account's other devices. The announcement is discovery only: an approving device signs
 * only a request the host verified under the code the person typed or scanned there.
 * Constructors are pure. Callers supply their executor and close this owner before its
 * session/runtime dependencies retire. One failed candidate does not block another
 * workspace or the application's ordinary content runtime.
 */
export function makeAutomaticPairingRuntime(options: {
  readonly runtime: E2eeWorkspaceRuntime;
  readonly relay: AutomaticPairingRelay;
  readonly account: () => string | null;
  readonly workspaces: () => readonly Hint[];
  readonly deviceName: string;
  readonly canPresent: () => boolean;
  /** The product's exact access-loss recognizer (`e2eeAccessLoss`) for failures of this
   * runtime's `status`, `open` and `refresh`. Only its answer ends a request as lost;
   * every other failure, including transport and timeouts, leaves the request as it was. */
  readonly accessLoss: (error: unknown) => 'e2ee_device_revoked' | 'e2ee_member_removed' | null;
  /** Advisory background hint only, after retained local identity verification. The name is
   * the device's own, unverified: it only says which kind of device asks. */
  readonly notifyPending?: (id: string, deviceName: string) => void;
  readonly crypto: Crypto;
  readonly now?: () => number;
  readonly run: <A>(work: Effect.Effect<A, unknown>) => Promise<A>;
  /** Overrides the relay call bounds (tests). */
  readonly relayTimeoutMs?: { readonly call: number; readonly cancelNotice: number };
  readonly siblingRetry?: {
    readonly intervalMs?: number;
    readonly maxAttempts?: number;
    readonly sleep?: (ms: number) => Effect.Effect<void>;
  };
}) {
  const requesting = new Map<string, RequesterEntry>();
  const approving = new Map<string, ApproverEntry>();
  const notified = new Map<string, number>();
  /** The announcements as last listed, and since when one is withdrawn. */
  const listed = new Map<
    string,
    { context: AutomaticPairingContext; gone?: number; replaces?: string }
  >();
  /** Requests whose announcement the relay accepted; only these get terminal notices. */
  const announced = new Set<string>();
  const stopApprovalNotices = Deferred.makeUnsafe<void>();
  // Caches verified local identity presence for pending discovery only; approval still
  // opens the real workspace session and verifies the ledger before signing.
  const verifiedIdentities = new Set<string>();
  const { runtime } = options;
  const limits = options.relayTimeoutMs ?? {
    call: RELAY_TIMEOUT_MS,
    cancelNotice: CANCEL_NOTICE_TIMEOUT_MS,
  };
  // Every relay call is bounded, so none can hold an entry's gate indefinitely.
  const relay: AutomaticPairingRelay = {
    ...(options.relay.subscribe ? { subscribe: options.relay.subscribe } : {}),
    ...(options.relay.subscribeRead ? { subscribeRead: options.relay.subscribeRead } : {}),
    pending: () => bounded(options.relay.pending(), limits.call),
    read: (id) => bounded(options.relay.read(id), limits.call),
    exchange: (command) => bounded(options.relay.exchange(command), limits.call),
  };
  const setup = Semaphore.makeUnsafe(1);
  const siblingIntervalMs = options.siblingRetry?.intervalMs ?? SIBLING_RETRY_INTERVAL_MS;
  const siblingMaxAttempts = options.siblingRetry?.maxAttempts ?? SIBLING_RETRY_MAX_ATTEMPTS;
  const siblingSleep = options.siblingRetry?.sleep ?? ((ms: number) => Effect.sleep(ms));
  let siblingSettlement: {
    readonly lookupId: string;
    readonly cancel: () => void;
  } | null = null;
  const stopSiblingSettlement = (lookupId?: string) => {
    if (!siblingSettlement) return;
    if (lookupId !== undefined && siblingSettlement.lookupId !== lookupId) return;
    const current = siblingSettlement;
    siblingSettlement = null;
    current.cancel();
  };
  const ensureSiblingSettlement = (
    value: RequesterEntry,
    state: E2eeAccountPairingRequestState | null | undefined
  ) => {
    if (closed || !runtime.accountPairingRequest) return;
    const lookupId = requesterLookupIdOf(value.state);
    const { expiresAt, workspaceId: primaryWorkspaceId } = value.context;
    if (!lookupId || state?.lookupId !== lookupId || !isRequesterAdmitted(value.state)) return;
    if (!hasPendingApprovedSiblings(state, primaryWorkspaceId) && !isSettledPartialApproval(state))
      return;
    if (siblingSettlement?.lookupId === lookupId) return;
    stopSiblingSettlement();
    const cancelSignal = Deferred.makeUnsafe<void>();
    let cancelled = false;
    const owner = {
      lookupId,
      cancel: () => {
        if (cancelled) return;
        cancelled = true;
        Deferred.doneUnsafe(cancelSignal, Exit.void);
      },
    };
    siblingSettlement = owner;
    void options
      .run(
        Effect.gen(function* () {
          let interval = siblingIntervalMs;
          let attempts = 0;
          while (attempts < siblingMaxAttempts) {
            if (cancelled || closed || (account && options.account() !== account)) return;
            const remaining = expiresAt - (yield* now);
            if (remaining <= 0) return;
            yield* Effect.raceFirst(
              siblingSleep(Math.min(interval, remaining)),
              Deferred.await(cancelSignal)
            );
            if (cancelled || closed || (account && options.account() !== account)) return;
            if ((yield* now) >= expiresAt) return;
            attempts++;
            const next = yield* Effect.result(promise(() => runtime.accountPairingRequest!()));
            if (cancelled || closed || (account && options.account() !== account)) return;
            if (Result.isFailure(next)) {
              if (options.accessLoss(next.failure)) return;
              continue;
            }
            const current = next.success;
            if (current?.lookupId !== lookupId) return;
            if (hasPendingApprovedSiblings(current, primaryWorkspaceId)) {
              interval = siblingIntervalMs;
            } else if (isSettledPartialApproval(current)) {
              // An omission may be an unticked workspace or an admission still being retried.
              // Back off until the original deadline without spending the install retry budget.
              interval = Math.min(interval * 2, 30_000);
              attempts = 0;
            } else return;
          }
        })
      )
      .catch(() => undefined)
      .finally(() => {
        if (siblingSettlement === owner) siblingSettlement = null;
      });
  };
  let closed = false;
  /** Page listeners and the request rows watched for them. A row is watched only while a
   * listener exists and its requester entry is live; terminal or replaced entries, the
   * last unsubscribe and disposal release it. */
  const listeners = new Set<() => void>();
  const readWatches = new Map<string, () => void>();
  const wake = () => {
    if (closed || (account && options.account() !== account)) return;
    for (const listener of [...listeners]) listener();
  };
  const syncReadWatches = () => {
    const live = new Set<string>();
    if (!closed && listeners.size > 0 && relay.subscribeRead)
      for (const value of requesting.values())
        if (value.state._tag !== 'Terminal') live.add(value.context.id);
    for (const [id, release] of readWatches)
      if (!live.has(id)) {
        readWatches.delete(id);
        try {
          release();
        } catch {
          /* A failed release leaves only a hint subscription behind. */
        }
      }
    for (const id of live)
      if (!readWatches.has(id))
        try {
          readWatches.set(id, relay.subscribeRead!(id, wake));
        } catch {
          /* Live hints are optional; polling still verifies the same rows. */
        }
  };
  /** Every requester operation may add, replace or end an entry. */
  const watching = <A>(work: Promise<A>) => work.finally(syncReadWatches);
  let account: string | null = null;
  const check = () =>
    Effect.try({
      try: () => {
        const observed = options.account();
        if (!account && observed) account = observed;
        if (closed || !account || observed !== account) throw refuse('account_changed');
      },
      catch: (error) => error,
    });
  const now = options.now ? Effect.sync(options.now) : Clock.currentTimeMillis;
  const workspace = (workspaceId: string) =>
    options.workspaces().find((hint) => hint.workspaceId === workspaceId);

  const requesterEntry = (
    context: AutomaticPairingContext,
    initialState: RequesterState = { _tag: 'Preparing', attempted: false }
  ): RequesterEntry => ({
    context: Object.freeze({ ...context }),
    gate: Semaphore.makeUnsafe(1),
    state: initialState,
  });

  const approverEntry = (context: AutomaticPairingContext): ApproverEntry => ({
    context: Object.freeze({ ...context }),
    gate: Semaphore.makeUnsafe(1),
    state: { _tag: 'Announced' },
  });

  const requesterPhaseOf = (state: RequesterState): E2eeAutomaticPairingState['phase'] => {
    switch (state._tag) {
      case 'Preparing':
        return 'preparing';
      case 'Waiting':
        return 'waiting';
      case 'AdmittedSyncing':
        return 'syncing';
      case 'Terminal':
        return state.outcome;
    }
  };

  const isRequesterLost = (state: RequesterState): boolean =>
    state._tag === 'Terminal' && (state.outcome === 'revoked' || state.outcome === 'removed');

  const isRequesterAdmitted = (state: RequesterState): boolean =>
    state._tag === 'AdmittedSyncing' || (state._tag === 'Terminal' && state.outcome === 'joined');

  const isRequesterAttempted = (state: RequesterState): boolean => {
    switch (state._tag) {
      case 'Preparing':
        return state.attempted;
      case 'Waiting':
      case 'AdmittedSyncing':
        return true;
      case 'Terminal':
        return state.attempted;
    }
  };

  const requesterLookupIdOf = (state: RequesterState): string | undefined =>
    state._tag === 'Preparing' ? undefined : state.lookupId;

  const snapshotRequester = (value: RequesterEntry): E2eeAutomaticPairingState => ({
    id: value.context.id,
    workspaceId: value.context.workspaceId,
    workspaceName: workspace(value.context.workspaceId)?.name ?? value.context.workspaceId,
    deviceName: value.context.deviceName,
    expiresAt: value.context.expiresAt,
    pairingString: value.state._tag === 'Waiting' ? value.state.pairingString : null,
    phase: requesterPhaseOf(value.state),
  });

  const approverPhaseOf = (state: ApproverState): E2eeAutomaticPairingState['phase'] => {
    switch (state._tag) {
      case 'Announced':
      case 'Verified':
        return 'waiting';
      case 'Authorizing':
        return state.phase;
      case 'Terminal':
        return state.outcome;
    }
  };

  /** The approver never learns a code from the relay: the person enters the new device's. */
  const reviewApprover = (value: ApproverEntry): E2eeAutomaticPairingReview => {
    const state = value.state;
    const verified = state._tag === 'Verified' || state._tag === 'Authorizing' ? state : null;
    const replaces = listed.get(value.context.id)?.replaces;
    return {
      id: value.context.id,
      workspaceId: value.context.workspaceId,
      workspaceName: workspace(value.context.workspaceId)?.name ?? value.context.workspaceId,
      deviceName: verified?.deviceName ?? value.context.deviceName,
      expiresAt: value.context.expiresAt,
      phase: approverPhaseOf(state),
      ...(replaces ? { replaces } : {}),
      ...(verified
        ? {
            requestId: verified.nativeRequestId,
            requestedAt: verified.requestedAt,
            approximateLocation: verified.approximateLocation,
            workspaces: verified.workspaces.map((item) => ({ ...item })),
            unavailable: verified.unavailable.map((item) => ({ ...item })),
          }
        : {}),
    };
  };

  const checked = (context: AutomaticPairingContext, row: E2eeAutomaticPairingRecord) =>
    Effect.try({
      try: () => {
        if (!['pending', 'approved', 'declined', 'cancelled'].includes(row.state))
          throw refuse('pairing-tampered');
        if (original(row.context) !== original(context)) throw refuse('pairing-tampered');
        return row;
      },
      catch: () => refuse('pairing-tampered'),
    });

  const settleRequesterTerminal = (
    value: RequesterEntry,
    outcome:
      | 'joined'
      | 'declined'
      | 'cancelled'
      | 'expired'
      | 'revoked'
      | 'removed'
      | 'upgrade-required'
  ) => {
    const prev = value.state;
    const lookupId = requesterLookupIdOf(prev);
    advanceRequester(value, prev._tag, {
      _tag: 'Terminal',
      outcome,
      ...(lookupId ? { lookupId } : {}),
      attempted: isRequesterAttempted(prev),
    });
  };

  const settleApproverTerminal = (
    value: ApproverEntry,
    outcome: 'joined' | 'declined' | 'cancelled' | 'expired'
  ) => {
    advanceApprover(value, value.state._tag, { _tag: 'Terminal', outcome });
  };

  const isRequesterUpgradeHalted = (state: RequesterState) =>
    state._tag === 'Terminal' && state.outcome === 'upgrade-required';

  const expiresRequester = Effect.fnUntraced(function* (value: RequesterEntry) {
    yield* check();
    // An access loss stays the reported outcome; expiry never relabels it.
    if (
      !isRequesterAdmitted(value.state) &&
      !isRequesterLost(value.state) &&
      !isRequesterUpgradeHalted(value.state) &&
      (yield* now) >= value.context.expiresAt
    ) {
      settleRequesterTerminal(value, 'expired');
      return true;
    }
    return value.state._tag === 'Terminal';
  });

  const expiresApprover = Effect.fnUntraced(function* (value: ApproverEntry) {
    yield* check();
    if (
      !(value.state._tag === 'Terminal' && value.state.outcome === 'joined') &&
      (yield* now) >= value.context.expiresAt
    ) {
      settleApproverTerminal(value, 'expired');
      return true;
    }
    return value.state._tag === 'Terminal';
  });

  /** Ends the request when a failure is this device's exact access loss here. A retained
   * credential or an earlier approval is no current admission; ordinary failures
   * leave the request for the next round. */
  const settleLost = (value: RequesterEntry, failure: unknown) => {
    const loss = options.accessLoss(failure);
    if (!loss) return false;
    settleRequesterTerminal(value, loss === 'e2ee_device_revoked' ? 'revoked' : 'removed');
    return true;
  };

  const toAdmittedSyncing = (value: RequesterEntry) => {
    const prev = value.state;
    if (prev._tag !== 'Preparing' && prev._tag !== 'Waiting') return;
    const lookupId = requesterLookupIdOf(prev);
    advanceRequester(value, prev._tag, {
      _tag: 'AdmittedSyncing',
      ...(lookupId ? { lookupId } : {}),
    });
  };

  const updateKeys = Effect.fnUntraced(function* (value: RequesterEntry) {
    const inspected = yield* Effect.result(
      promise(() => runtime.status(value.context.workspaceId))
    );
    yield* check();
    if (Result.isFailure(inspected) && settleLost(value, inspected.failure)) return;
    let status = Result.isSuccess(inspected) ? inspected.success : null;
    if (Result.isFailure(inspected)) {
      // accountPairingRequest may activate and close a temporary workspace reader.
      // Own a separate reader for this check instead of depending on a React mount.
      const accountId = options.account() ?? undefined;
      const owner =
        runtime.readerLeases === 'preallocated-v1' ? options.crypto.randomUUID() : undefined;
      const received = yield* Effect.result(
        Effect.acquireUseRelease(
          promise(() => runtime.open(value.context.workspaceId, undefined, accountId, owner)).pipe(
            Effect.onExit((exit) =>
              Exit.isFailure(exit) && owner !== undefined
                ? promise(() => runtime.close(value.context.workspaceId, accountId, owner)).pipe(
                    Effect.orDie
                  )
                : Effect.void
            )
          ),
          (current) =>
            Effect.gen(function* () {
              if (owner !== undefined && current.readerOwner !== owner)
                return yield* Effect.fail(refuse('reader-owner-mismatch'));
              if (current.hasCurrentKey) return current;
              return yield* promise(() =>
                runtime.refresh(value.context.workspaceId, {
                  keyMode: 'receive',
                })
              );
            }),
          (current) =>
            promise(() =>
              runtime.close(value.context.workspaceId, accountId, owner ?? current.readerOwner)
            ).pipe(Effect.orDie)
        )
      );
      yield* check();
      if (Result.isFailure(received) && settleLost(value, received.failure)) return;
      if (Result.isSuccess(received)) status = received.success;
    }
    if (status?.deviceKind === 'personal' && status.hasDeviceCredential && !status.hasCurrentKey) {
      const received = yield* Effect.result(
        // Only this device's own current key; a host without modes runs its full round.
        promise(() => runtime.refresh(value.context.workspaceId, { keyMode: 'receive' }))
      );
      yield* check();
      if (Result.isFailure(received) && settleLost(value, received.failure)) return;
      if (Result.isSuccess(received)) status = received.success;
    }
    if (status?.deviceKind === 'personal' && status.hasDeviceCredential && status.hasCurrentKey) {
      settleRequesterTerminal(value, 'joined');
    } else toAdmittedSyncing(value);
  });

  /** A completed request is read again when a page mounts or starts. Its approval stays
   * retained; only this device's exact loss since then replaces the `joined` result, so a
   * revoked or removed device never reopens on an earlier approval. One host status read,
   * no key round or request; any other failure keeps `joined`. */
  const recheckJoined = Effect.fnUntraced(function* (value: RequesterEntry) {
    if (!runtime.status) return;
    const current = yield* Effect.result(promise(() => runtime.status(value.context.workspaceId)));
    yield* check();
    if (
      Result.isFailure(current) &&
      value.state._tag === 'Terminal' &&
      value.state.outcome === 'joined'
    )
      settleLost(value, current.failure);
  });

  /** Announces the request again (idempotent) and reads the relay's terminal hint. */
  const announce = Effect.fnUntraced(function* (value: RequesterEntry) {
    const row = yield* checked(
      value.context,
      yield* relay.exchange({ id: value.context.id, context: value.context })
    );
    announced.add(value.context.id);
    yield* check();
    if (row.state === 'declined' || row.state === 'cancelled') {
      settleRequesterTerminal(value, row.state);
      return false;
    }
    return true;
  });

  const stateHaltedForWorkspace = (
    state: E2eeAccountPairingRequestState | null | undefined,
    workspaceId: string,
    genesisHash: string
  ) => {
    if (state?.status !== 'upgrade-required') return false;
    const hasExplicitHalts = state.workspaces.some((w) => w.upgradeRequired);
    if (hasExplicitHalts) {
      return state.workspaces.some(
        (w) =>
          w.upgradeRequired === true &&
          (w.workspaceId === workspaceId || w.workspaceId === genesisHash)
      );
    }
    return state.workspaces.some(
      (w) =>
        (w.workspaceId === workspaceId || w.workspaceId === genesisHash) &&
        w.state !== 'joined' &&
        w.approval !== 'omitted'
    );
  };

  const syncPersistedUpgradeHalt = Effect.fnUntraced(function* (value: RequesterEntry) {
    if (
      !runtime.accountPairingRequest ||
      isRequesterAdmitted(value.state) ||
      isRequesterLost(value.state) ||
      isRequesterUpgradeHalted(value.state)
    )
      return false;
    const persisted = yield* promise(() => runtime.accountPairingRequest!());
    if (!persisted) return false;
    const expectedLookupId = requesterLookupIdOf(value.state);
    if (expectedLookupId && persisted.lookupId && persisted.lookupId !== expectedLookupId)
      return false;
    if (stateHaltedForWorkspace(persisted, value.context.workspaceId, value.context.genesisHash)) {
      settleRequesterTerminal(value, 'upgrade-required');
      return true;
    }
    return false;
  });

  const requesterTick = Effect.fnUntraced(function* (value: RequesterEntry) {
    if (
      (value.state._tag !== 'Terminal' &&
        value.state._tag !== 'AdmittedSyncing' &&
        (yield* now) >= value.context.expiresAt) ||
      (value.state._tag === 'Terminal' &&
        value.state.outcome === 'expired' &&
        value.state.attempted)
    ) {
      if (yield* syncPersistedUpgradeHalt(value)) return snapshotRequester(value);
    }
    if (yield* expiresRequester(value)) {
      if (value.state._tag === 'Terminal' && value.state.outcome === 'joined')
        yield* recheckJoined(value);
      return snapshotRequester(value);
    }
    if (value.state._tag === 'AdmittedSyncing') {
      const latest = yield* Effect.result(
        promise(() => runtime.accountPairingRequest?.() ?? Promise.resolve(null))
      );
      yield* updateKeys(value);
      if (Result.isSuccess(latest)) ensureSiblingSettlement(value, latest.success);
      return snapshotRequester(value);
    }
    if (value.state._tag === 'Terminal') return snapshotRequester(value);
    const hint = workspace(value.context.workspaceId);
    if (!hint || hint.genesisHash !== value.context.genesisHash || !runtime.requestAccountPairing)
      return yield* Effect.fail(refuse('pairing-unavailable'));
    const stateJoinedWorkspace = (state: E2eeAccountPairingRequestState | null | undefined) =>
      Boolean(
        state?.workspaces.some(
          (w) =>
            (w.workspaceId === hint.workspaceId || w.workspaceId === hint.genesisHash) &&
            w.state === 'joined'
        )
      );
    const completeJoinedWorkspace = (state: E2eeAccountPairingRequestState) =>
      Effect.gen(function* () {
        // Settings can approve the displayed code without ever opening the inbox.
        // Only this waiting entry binds the host's original to its discovery id.
        if (
          value.state._tag === 'Waiting' &&
          state.lookupId === value.state.lookupId &&
          state.direction === 'requester-shows' &&
          (state.status === 'joined' || state.status === 'waiting') &&
          announced.delete(value.context.id)
        ) {
          // The relay preserves earlier terminal states. Never hold key reception
          // for this advisory write; an undelivered announcement expires normally.
          const notice = relay.exchange({ id: value.context.id, terminal: 'approved' });
          yield* Effect.forkDetach(
            Effect.raceFirst(notice, Deferred.await(stopApprovalNotices)).pipe(Effect.ignore),
            { startImmediately: true }
          );
        }
        toAdmittedSyncing(value);
        yield* updateKeys(value);
        ensureSiblingSettlement(value, state);
        return snapshotRequester(value);
      });
    if (value.state._tag === 'Preparing') {
      let targetOnly = Boolean(value.state.targetOnly);
      const fresh = Boolean(value.state.fresh);
      if (!value.state.attempted) {
        const retained = yield* promise(
          () => runtime.accountPairingRequest?.() ?? Promise.resolve(null)
        );
        if (!fresh && retained && retained.status !== 'joined' && stateJoinedWorkspace(retained))
          return yield* completeJoinedWorkspace(retained);
        if (retained?.status === 'upgrade-required') {
          if (stateHaltedForWorkspace(retained, hint.workspaceId, hint.genesisHash)) {
            settleRequesterTerminal(value, 'upgrade-required');
            return snapshotRequester(value);
          }
          if (retained.lookupId && runtime.cancelAccountPairing) {
            yield* Effect.result(
              promise(() => runtime.cancelAccountPairing!({ expectedLookupId: retained.lookupId! }))
            );
          }
          targetOnly = true;
        }
        if (retained?.status === 'waiting') {
          const expectedLookupId = retained.lookupId;
          if (
            !expectedLookupId ||
            !runtime.cancelAccountPairing ||
            retained.direction !== 'requester-shows' ||
            !isSettledPartialApproval(retained) ||
            ![...requesting.values()].some(
              (other) =>
                isRequesterAdmitted(other.state) &&
                requesterLookupIdOf(other.state) === expectedLookupId
            )
          )
            return yield* Effect.fail(refuse('pairing-elsewhere'));
          yield* check();
          yield* promise(() => runtime.cancelAccountPairing!({ expectedLookupId }));
          stopSiblingSettlement(expectedLookupId);
          yield* check();
        }
        advanceRequester(value, 'Preparing', {
          _tag: 'Preparing',
          attempted: true,
          ...(targetOnly ? { targetOnly: true } : {}),
          ...(fresh ? { fresh: true } : {}),
        });
      }
      const submitted = yield* promise(() =>
        runtime.requestAccountPairing!({
          expiresAt: value.context.expiresAt,
          preserveExisting: true,
          primaryWorkspace: {
            workspaceId: hint.workspaceId,
            name: hint.name,
            genesisHash: hint.genesisHash,
          },
          ...(targetOnly
            ? {
                workspaceId: hint.workspaceId,
                workspace: {
                  workspaceId: hint.workspaceId,
                  name: hint.name,
                  genesisHash: hint.genesisHash,
                },
              }
            : {}),
        })
      );
      yield* check();
      if (!fresh && submitted.status !== 'joined' && stateJoinedWorkspace(submitted))
        return yield* completeJoinedWorkspace(submitted);
      if (stateHaltedForWorkspace(submitted, hint.workspaceId, hint.genesisHash)) {
        settleRequesterTerminal(value, 'upgrade-required');
        return snapshotRequester(value);
      }
      if (
        submitted.expiresAt !== value.context.expiresAt ||
        submitted.direction !== 'requester-shows' ||
        !submitted.pairingString ||
        !submitted.lookupId
      )
        return yield* Effect.fail(refuse('pairing-update-required'));
      // Without this workspace no approver could ever answer the request: end it.
      if (!submitted.workspaces.some((w) => w.workspaceId === hint.workspaceId)) {
        yield* Effect.result(
          promise(() => runtime.cancelAccountPairing!({ expectedLookupId: submitted.lookupId! }))
        );
        if (!targetOnly) {
          const probe = yield* Effect.result(
            promise(() =>
              runtime.requestAccountPairing!({
                expiresAt: value.context.expiresAt,
                preserveExisting: true,
                workspaceId: hint.workspaceId,
                workspace: {
                  workspaceId: hint.workspaceId,
                  name: hint.name,
                  genesisHash: hint.genesisHash,
                },
              })
            )
          );
          if (
            Result.isSuccess(probe) &&
            stateHaltedForWorkspace(probe.success, hint.workspaceId, hint.genesisHash)
          ) {
            settleRequesterTerminal(value, 'upgrade-required');
            return snapshotRequester(value);
          }
          if (Result.isSuccess(probe) && probe.success.lookupId && runtime.cancelAccountPairing) {
            yield* Effect.result(
              promise(() =>
                runtime.cancelAccountPairing!({ expectedLookupId: probe.success.lookupId! })
              )
            );
          }
        }
        return yield* Effect.fail(refuse('pairing-unavailable'));
      }
      if (value.state._tag === 'Preparing')
        advanceRequester(value, 'Preparing', {
          _tag: 'Waiting',
          lookupId: submitted.lookupId,
          pairingString: submitted.pairingString,
        });
      yield* announce(value);
      return snapshotRequester(value);
    }
    const state = yield* promise(() => runtime.accountPairingRequest!());
    yield* check();
    if (state && stateJoinedWorkspace(state)) return yield* completeJoinedWorkspace(state);
    if (stateHaltedForWorkspace(state, hint.workspaceId, hint.genesisHash)) {
      settleRequesterTerminal(value, 'upgrade-required');
      return snapshotRequester(value);
    }
    if (state?.status === 'declined' || state?.status === 'expired') {
      settleRequesterTerminal(value, state.status);
      return snapshotRequester(value);
    }
    if (!(yield* announce(value))) return snapshotRequester(value);
    if (yield* expiresRequester(value)) return snapshotRequester(value);
    return snapshotRequester(value);
  });

  /** Each workspace's outcome, or null when the request ended before anything was signed. */
  const approveTick = Effect.fnUntraced(function* (value: ApproverEntry) {
    if (
      value.state._tag !== 'Authorizing' ||
      !runtime.approveAccountPairing ||
      (yield* expiresApprover(value))
    )
      return null;
    const authState = value.state;
    const row = yield* relay.read(value.context.id);
    if (!row) return yield* Effect.fail(refuse('pairing-tampered'));
    yield* checked(value.context, row);
    if (row.state === 'declined' || row.state === 'cancelled') {
      settleApproverTerminal(value, row.state);
      return null;
    }
    const result = yield* promise(() =>
      runtime.approveAccountPairing!({
        pairingString: authState.pairingString,
        requestId: authState.nativeRequestId,
        workspaceIds: [...authState.workspaceIds],
      })
    );
    yield* check();
    const outcome = result.workspaces.find(
      (w) => w.workspaceId === value.context.workspaceId
    )?.outcome;
    if (outcome === 'admitted') {
      settleApproverTerminal(value, 'joined');
      // The device is in. This only clears the announcement, which expires by itself.
      yield* Effect.ignore(relay.exchange({ id: value.context.id, terminal: 'approved' }));
    } else if (value.state._tag === 'Authorizing') {
      advanceApprover(value, 'Authorizing', { ...value.state, phase: 'syncing' });
    }
    return result;
  });

  const approverTick = Effect.fnUntraced(function* (
    value: ApproverEntry,
    source: E2eeAutomaticPairingRecord
  ) {
    if (yield* expiresApprover(value)) return null;
    const row = yield* checked(value.context, source);
    if (value.state._tag === 'Authorizing') {
      yield* approveTick(value);
      return approverPhaseOf(value.state) === 'joined' ? null : reviewApprover(value);
    }
    if (row.state !== 'pending') {
      settleApproverTerminal(value, row.state === 'approved' ? 'joined' : row.state);
      return null;
    }
    return reviewApprover(value);
  });

  const start = Effect.fnUntraced(function* (workspaceId: string) {
    yield* check();
    const hint = workspace(workspaceId);
    if (!hint) return yield* Effect.fail(refuse('invalid-input'));
    const value = yield* setup.withPermit(
      Effect.gen(function* () {
        for (const other of requesting.values()) {
          if (other.context.workspaceId !== workspaceId && !isRequesterAdmitted(other.state)) {
            if (
              other.state._tag !== 'Terminal' &&
              (yield* now) >= other.context.expiresAt &&
              (yield* syncPersistedUpgradeHalt(other))
            )
              continue;
            if (!(yield* expiresRequester(other)))
              return yield* Effect.fail(refuse('pairing-elsewhere'));
          }
        }
        let retained = requesting.get(workspaceId);
        if (retained) yield* syncPersistedUpgradeHalt(retained);
        if (
          retained &&
          (yield* expiresRequester(retained)) &&
          isRequesterAttempted(retained.state) &&
          !isRequesterAdmitted(retained.state) &&
          !isRequesterLost(retained.state) &&
          !isRequesterUpgradeHalted(retained.state)
        ) {
          const expectedLookupId = requesterLookupIdOf(retained.state);
          if (expectedLookupId)
            yield* promise(() => runtime.cancelAccountPairing!({ expectedLookupId }));
          if (retained.state._tag === 'Terminal') {
            advanceRequester(retained, 'Terminal', {
              ...retained.state,
              attempted: false,
            });
          }
        }
        // A device whose access loss ended its request pairs again only when asked, and
        // then as a new pairing: its retained credential is the revoked one.
        const revoked = retained?.state._tag === 'Terminal' && retained.state.outcome === 'revoked';
        const fresh =
          retained?.state._tag === 'Terminal' &&
          (retained.state.outcome === 'revoked' || retained.state.outcome === 'removed');
        if (
          !retained ||
          (retained.state._tag === 'Terminal' &&
            ['expired', 'declined', 'cancelled', 'revoked', 'removed'].includes(
              retained.state.outcome
            ))
        ) {
          let initialState: RequesterState = {
            _tag: 'Preparing',
            attempted: false,
            ...(fresh ? { fresh: true } : {}),
          };
          if (runtime.status && !revoked) {
            const currentStatus = yield* Effect.result(promise(() => runtime.status(workspaceId)));
            const loss = Result.isFailure(currentStatus)
              ? options.accessLoss(currentStatus.failure)
              : null;
            if (
              Result.isSuccess(currentStatus) &&
              currentStatus.success.genesisHash === hint.genesisHash &&
              currentStatus.success.deviceKind === 'personal' &&
              currentStatus.success.hasDeviceCredential
            ) {
              initialState = { _tag: 'AdmittedSyncing' };
            } else if (loss) {
              // Show the exact loss; pairing again is the person's explicit next start.
              initialState = {
                _tag: 'Terminal',
                outcome: loss === 'e2ee_device_revoked' ? 'revoked' : 'removed',
                attempted: false,
              };
            }
          }
          retained = requesterEntry(
            {
              version: 1,
              id: id(options.crypto),
              accountId: account!,
              workspaceId,
              genesisHash: hint.genesisHash,
              deviceName: options.deviceName,
              expiresAt: (yield* now) + 600_000,
            },
            initialState
          );
          requesting.set(workspaceId, retained);
        }
        return retained;
      })
    );
    return yield* value.gate.withPermit(requesterTick(value));
  });

  /** Remembers a newly listed announcement and the one it renews. Whoever saw that one in
   * the window, or was notified of it, knows of this one. */
  const remember = (context: AutomaticPairingContext) => {
    const before = [...listed.values()].find(
      (item) =>
        item.gone !== undefined &&
        item.context.workspaceId === context.workspaceId &&
        item.context.deviceName === context.deviceName &&
        // Answered here, that device was made to ask again.
        approving.get(item.context.id)?.state._tag !== 'Terminal'
    );
    if (!before) return void listed.set(context.id, { context });
    const { id } = before.context;
    const shown = approving.has(id);
    listed.delete(id);
    listed.set(context.id, { context, replaces: shown ? id : before.replaces });
    if (notified.delete(id) || shown) notified.set(context.id, context.expiresAt);
  };

  const pending = Effect.fnUntraced(function* () {
    yield* check();
    if (!runtime.inspectAccountPairing || !runtime.approveAccountPairing) return [];
    const clock = yield* now;
    for (const [id, value] of approving) if (value.context.expiresAt <= clock) approving.delete(id);
    for (const value of requesting.values()) {
      if (
        value.state._tag !== 'Terminal' &&
        value.state._tag !== 'AdmittedSyncing' &&
        clock >= value.context.expiresAt
      ) {
        const synced = yield* Effect.result(syncPersistedUpgradeHalt(value));
        if (Result.isFailure(synced) || synced.success) continue;
      }
      yield* expiresRequester(value);
    }
    for (const [id, expiry] of notified) if (expiry <= clock) notified.delete(id);
    const rows = (yield* relay.pending()).slice(0, 10).flatMap((source) => {
      const { data } = AutomaticPairingContextSchema.safeParse(source.context);
      return data ? [{ source, c: data }] : [];
    });
    const read = yield* now;
    for (const [id, item] of listed) {
      if (rows.some(({ c }) => c.id === id)) {
        delete item.gone;
        continue;
      }
      item.gone ??= read;
      if (read - item.gone > RENEWAL_GAP_MS || item.context.expiresAt <= read) listed.delete(id);
    }
    const result: E2eeAutomaticPairingReview[] = [];
    for (const { source, c } of rows) {
      if (
        c.accountId !== account ||
        c.expiresAt <= (yield* now) ||
        c.expiresAt > (yield* now) + 600_000
      )
        continue;
      if ([...requesting.values()].some((value) => value.context.id === c.id)) continue;
      const hint = workspace(c.workspaceId);
      if (!hint || hint.genesisHash !== c.genesisHash) continue;
      if (!listed.has(c.id)) remember(c);
      const attempt = yield* Effect.result(
        Effect.gen(function* () {
          let value = approving.get(c.id);
          if (!value) {
            if (!options.canPresent() && notified.has(c.id)) return null;
            // Account catalogs and relay summaries are never proof that this device
            // may approve. Read only its retained, verified local identity first.
            const identityKey = `${account!}:${c.workspaceId}:${c.genesisHash}`;
            if (!verifiedIdentities.has(identityKey)) {
              const identity = yield* promise(() =>
                runtime.readIdentity!({ workspaceId: c.workspaceId, accountId: account! })
              );
              if (!identity || identity.genesisHash !== c.genesisHash) return null;
              verifiedIdentities.add(identityKey);
            }
            yield* check();
            if (!options.canPresent()) {
              if (notified.size < 10 && !notified.has(c.id)) {
                notified.set(c.id, c.expiresAt);
                try {
                  options.notifyPending?.(c.id, c.deviceName);
                } catch {
                  /* Notifications never gate approval. */
                }
              }
              return null;
            }
            if (approving.size >= 10) {
              for (const [key, previous] of approving)
                if (previous.context.expiresAt <= (yield* now)) approving.delete(key);
              if (approving.size >= 10) return null;
            }
            value = approverEntry(c);
            approving.set(c.id, value);
          }
          return yield* value.gate.withPermit(approverTick(value, source));
        })
      );
      // One invalid or temporarily unavailable candidate cannot hide others.
      if (Result.isSuccess(attempt) && attempt.success) result.push(attempt.success);
    }
    return result;
  });

  const verifyCode = Effect.fnUntraced(function* (requestId: string, pairingString: string) {
    yield* check();
    if (typeof pairingString !== 'string' || pairingString.length === 0)
      return yield* Effect.fail(refuse('invalid-input'));
    if (!runtime.inspectAccountPairing) return yield* Effect.fail(refuse('pairing-unavailable'));
    const value = approving.get(requestId);
    if (!value) return yield* Effect.fail(refuse('pairing-tampered'));
    return yield* value.gate.withPermit(
      Effect.gen(function* () {
        if (yield* expiresApprover(value)) return yield* Effect.fail(refuse('pairing-expired'));
        if (value.state._tag === 'Authorizing') return yield* Effect.fail(refuse('pairing-used'));
        if (value.state._tag === 'Terminal') return yield* Effect.fail(refuse('pairing-tampered'));
        const preview = yield* promise(() => runtime.inspectAccountPairing!(pairingString));
        yield* check();
        if (!preview) return yield* Effect.fail(refuse('pairing-code-mismatch'));
        const own = preview.workspaces.find((w) => w.workspaceId === value.context.workspaceId);
        const named =
          own ?? preview.unavailable.find((w) => w.workspaceId === value.context.workspaceId);
        if (!named || preview.expiresAt !== value.context.expiresAt)
          return yield* Effect.fail(refuse('pairing-code-mismatch'));
        if (!own) return yield* Effect.fail(refuse('pairing-unavailable'));
        const verified: VerifiedRequest = {
          pairingString,
          nativeRequestId: preview.requestId,
          deviceName: preview.deviceName,
          approximateLocation: preview.approximateLocation,
          requestedAt: preview.requestedAt,
          workspaces: [
            own,
            ...preview.workspaces.filter((w) => w.workspaceId !== own.workspaceId),
          ].map(({ workspaceId, name, deviceId, admitted }) => ({
            workspaceId,
            name,
            ...(deviceId ? { deviceId } : {}),
            ...(admitted ? { admitted } : {}),
          })),
          unavailable: preview.unavailable.map(({ workspaceId, name }) => ({
            workspaceId,
            name,
          })),
        };
        advanceApprover(value, value.state._tag, { _tag: 'Verified', ...verified });
        return reviewApprover(value);
      })
    );
  });

  return {
    ...(relay.subscribe || relay.subscribeRead
      ? {
          subscribeAutomaticPairing: (changed: () => void) => {
            const listener = () => changed();
            listeners.add(listener);
            let unsubscribe: (() => void) | undefined;
            try {
              unsubscribe = relay.subscribe?.(() => {
                if (!closed && (!account || options.account() === account)) changed();
              });
            } catch (error) {
              listeners.delete(listener);
              throw error;
            }
            syncReadWatches();
            return () => {
              listeners.delete(listener);
              syncReadWatches();
              unsubscribe?.();
            };
          },
        }
      : {}),
    startAutomaticPairing: (workspaceId: string) => watching(options.run(start(workspaceId))),
    restartAutomaticPairing: (workspaceId: string, input: { expectedLookupId: string }) =>
      watching(
        options.run(
          Effect.gen(function* () {
            yield* check();
            if (!workspace(workspaceId) || !/^[0-9a-f]{32}$/.test(input.expectedLookupId))
              return yield* Effect.fail(refuse('invalid-input'));
            const admitted = yield* setup.withPermit(
              Effect.suspend(() => {
                const previous = requesting.get(workspaceId);
                const recovery = Effect.gen(function* () {
                  const current = yield* promise(() => runtime.accountPairingRequest!());
                  yield* check();
                  const joined = (state: typeof current) =>
                    state?.workspaces.some(
                      (row) => row.workspaceId === workspaceId && row.state === 'joined'
                    ) === true;
                  if (current?.status === 'waiting' && !joined(current)) {
                    if (!current.lookupId || !runtime.cancelAccountPairing)
                      return yield* Effect.fail(refuse('pairing-update-required'));
                    if (current.lookupId !== input.expectedLookupId)
                      return yield* Effect.fail(refuse('pairing-elsewhere'));
                    stopSiblingSettlement(input.expectedLookupId);
                    yield* promise(() =>
                      runtime.cancelAccountPairing!({ expectedLookupId: input.expectedLookupId })
                    );
                    yield* check();
                  }
                  // Cancellation is compare-and-set: another window may already have
                  // replaced the displayed request. Never authorize cancelling that one.
                  const after = yield* promise(() => runtime.accountPairingRequest!());
                  yield* check();
                  const completed = joined(current) || joined(after);
                  if (after?.status === 'waiting' && !completed)
                    return yield* Effect.fail(refuse('pairing-elsewhere'));
                  if (previous) {
                    settleRequesterTerminal(previous, 'cancelled');
                    if (requesting.get(workspaceId) === previous) requesting.delete(workspaceId);
                  }
                  // Discovery is advisory. Its old row expires naturally and indexed
                  // server cleanup owns erasure; no cleanup write can undo native cancel.
                  if (completed) {
                    const hint = workspace(workspaceId)!;
                    const value = requesterEntry(
                      {
                        version: 1,
                        id: id(options.crypto),
                        accountId: account!,
                        workspaceId,
                        genesisHash: hint.genesisHash,
                        deviceName: options.deviceName,
                        expiresAt: (yield* now) + 600_000,
                      },
                      { _tag: 'AdmittedSyncing' }
                    );
                    requesting.set(workspaceId, value);
                    return value;
                  }
                });
                return previous ? previous.gate.withPermit(recovery) : recovery;
              })
            );
            if (admitted) {
              yield* admitted.gate.withPermit(updateKeys(admitted));
              return snapshotRequester(admitted);
            }
            return yield* start(workspaceId);
          })
        )
      ),
    automaticPairingState: (workspaceId: string) => {
      const value = requesting.get(workspaceId);
      return value
        ? watching(
            options.run(
              value.gate.withPermit(
                // A cancellation that held the gate first detached this request.
                Effect.suspend(() =>
                  requesting.get(workspaceId) === value
                    ? requesterTick(value)
                    : Effect.succeed(null)
                )
              )
            )
          )
        : Promise.resolve(null);
    },
    cancelAutomaticPairing: (workspaceId: string) =>
      watching(
        options.run(
          Effect.gen(function* () {
            yield* check();
            const value = requesting.get(workspaceId);
            if (!value) return;
            // Local state settles under the gate; the relay notice goes out after the
            // gate is released, so an unreachable relay never blocks a new request.
            const detached = yield* value.gate.withPermit(
              Effect.gen(function* () {
                if (isRequesterAdmitted(value.state)) return false;
                const lookupId = requesterLookupIdOf(value.state);
                // A lost request's native original already settled; only detach it.
                if (
                  isRequesterAttempted(value.state) &&
                  lookupId &&
                  !isRequesterLost(value.state)
                ) {
                  stopSiblingSettlement(lookupId);
                  yield* promise(() =>
                    runtime.cancelAccountPairing!({ expectedLookupId: lookupId })
                  );
                }
                settleRequesterTerminal(value, 'cancelled');
                // A detached request is never read again: the next start makes a fresh
                // one with its own id and gate, not the dead `cancelled` original.
                if (requesting.get(workspaceId) === value) requesting.delete(workspaceId);
                return true;
              })
            );
            if (!detached || !announced.delete(value.context.id)) return;
            // Discovery is advisory: an undelivered notice only lets the other device's
            // copy expire on its own.
            yield* Effect.result(
              bounded(
                options.relay.exchange({ id: value.context.id, terminal: 'cancelled' }),
                limits.cancelNotice
              )
            );
          })
        )
      ),
    pendingAutomaticPairing: () => options.run(pending()),
    verifyAutomaticPairingCode: (id: string, pairingString: string) =>
      options.run(verifyCode(id, pairingString)),
    approveAutomaticPairing: (id: string, workspaceIds?: readonly string[]) =>
      options.run(
        Effect.gen(function* () {
          yield* check();
          const value = approving.get(id);
          if (
            !value ||
            (value.state._tag !== 'Verified' &&
              !(value.state._tag === 'Authorizing' && value.state.phase === 'waiting'))
          )
            return yield* Effect.fail(refuse('pairing-tampered'));
          return yield* value.gate.withPermit(
            Effect.gen(function* () {
              if (yield* expiresApprover(value))
                return yield* Effect.fail(refuse('pairing-expired'));
              if (value.state._tag === 'Verified') {
                const verified = value.state;
                const chosen = new Set(
                  workspaceIds ?? verified.workspaces.map((w) => w.workspaceId)
                );
                advanceApprover(value, 'Verified', {
                  ...verified,
                  _tag: 'Authorizing',
                  workspaceIds: verified.workspaces
                    .map((w) => w.workspaceId)
                    .filter((wid) => wid === value.context.workspaceId || chosen.has(wid)),
                  phase: 'waiting',
                });
              }
              return yield* approveTick(value);
            })
          );
        })
      ),
    declineAutomaticPairing: (id: string) =>
      options.run(
        Effect.gen(function* () {
          yield* check();
          const value = approving.get(id);
          if (!value) return;
          yield* value.gate.withPermit(
            Effect.gen(function* () {
              if (value.state._tag === 'Authorizing')
                return yield* Effect.fail(refuse('pairing-used'));
              if (value.state._tag === 'Verified' && runtime.declineAccountPairing) {
                const { pairingString, nativeRequestId } = value.state;
                yield* promise(() =>
                  runtime.declineAccountPairing!({ pairingString, requestId: nativeRequestId })
                );
              }
              yield* relay.exchange({ id, terminal: 'declined' });
              settleApproverTerminal(value, 'declined');
            })
          );
        })
      ),
    disposeAutomaticPairing() {
      closed = true;
      Deferred.doneUnsafe(stopApprovalNotices, Exit.void);
      stopSiblingSettlement();
      requesting.clear();
      approving.clear();
      announced.clear();
      notified.clear();
      listed.clear();
      listeners.clear();
      syncReadWatches();
    },
  };
}
