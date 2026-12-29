import { browserDeviceLabel } from '@lody/shared/e2ee-device-notes';
import { memberPairingOffer } from '@lody/e2ee-client/member';
import { Cause, Context, Effect, Exit, Layer, Result, Scope, Semaphore } from 'effect';
import {
  makePersonalWorkspaceRuntime,
  personalRuntimeAccountRequester,
  personalRuntimeReceiveKeys,
  personalRuntimeRecovery,
  type PersonalRuntimeRecovery,
  accountPairingOffer,
  PersonalCloseIncomplete,
  PersonalHostError,
  PersonalHostPlatform,
  verifyPersonalOffer,
  type PersonalPairingOffer,
  type PersonalHostPorts,
  type PersonalRuntimeOptions,
} from '@lody/e2ee-client';
import { Bytes } from '@lody/e2ee-core/protocol';
import type {
  E2eeAppendRecordRequest,
  E2eeAppendRecordReply,
  E2eeWorkspaceBatchReply,
  E2eeWorkspaceHistoryRequest,
  E2eeWorkspaceHistoryPage,
} from '@lody/cloud-api';
import {
  ClientKeyCustody,
  LedgerLogError,
  type ClientCustodyBinding,
  type LedgerJoinSource,
} from '@lody/e2ee-core/services';
import {
  makeAccountPairing,
  type AccountPairingRelay,
  type AccountPairingStore,
} from '@lody/e2ee-client/account-pairing';
import {
  makePortableAccountPairingApprover,
  makePortableAccountPairingRequester,
  type AccountPairingWorkspaceHint,
  type AccountPairingIdentityHost,
  type AccountPairingApproverSession,
  type AccountPairingKeyDeliveryEvent,
} from '@lody/e2ee-client/account-requester';
import type {
  E2eeAccountApprovalSession,
  E2eeAccountPairingRuntime,
  E2eeManagementState,
  E2eeRuntimeFactory,
  E2eeWorkspaceRuntime,
  PlatformSessionState,
  ReadonlyStore,
} from '@lody/platform';
import {
  assertPersonalEntryOffer,
  samePersonalOffer,
  type PersonalAccessLossCode,
  type PersonalEntryPins,
  type PinnedIdentity,
} from './entry-pins';
import { E2eeAccessRefusal } from './network';

const fail = (code: PersonalHostError['code']) => new PersonalHostError({ code });
/** The shared workflow's typed pairing refusal (`@lody/platform` `accountPairingErrorCode`). */
const pairingFail = (code: 'invalid-input' | 'pairing-tampered') =>
  Object.assign(new Error(`e2ee_${code}`), { code });
const toHex = (value: Uint8Array) =>
  Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');
const fromHex = (value: string) =>
  Uint8Array.from(value.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
export interface PersonalEntryOptions {
  /** Official cloud endpoints enable the portable remote CLI pairing capability. */
  readonly remoteMachineEndpoints?: { deploymentUrl: string; ingressUrl: string };
  readonly pins: PersonalEntryPins;
  readonly run: PersonalRuntimeOptions<unknown>['run'];
  readonly ports: (input: {
    accountId: string;
    offer: PersonalPairingOffer;
    drainOld: (binding: ClientCustodyBinding) => Effect.Effect<void, unknown>;
    currentAccount: () => Effect.Effect<string | null>;
    localAccount: () => Effect.Effect<string | null>;
    mode: 'create-or-open' | 'open-existing';
    remoteMachineEndpoints?: { deploymentUrl: string; ingressUrl: string };
  }) => Layer.Layer<PersonalHostPorts, unknown>;
  readonly ledgerRecords: (
    accountId: string,
    offer: PersonalPairingOffer
  ) => PersonalRuntimeOptions<unknown>['ledgerRecords'];
  /** Commit one prepared creation to a server workspace ID. Runs only after the
   * authenticated create response names the exact signed genesis. */
  readonly recordCreated?: (input: {
    workspaceId: string;
    genesisHash: string;
    requestId?: string;
    accountId: string;
  }) => Promise<void>;
  /** Account-wide pairing on a portable host. Absence hides the surface. */
  readonly accountPairing?: {
    readonly store: (accountId: string) => AccountPairingStore;
    readonly relay: AccountPairingRelay;
    /** Fallback when neither `deviceLabel` nor the browser can name this device. */
    readonly deviceName: string;
    /** A native shell's model and OS, read when a request is created. */
    readonly deviceLabel?: () => string | undefined;
    readonly appendRecord: (request: E2eeAppendRecordRequest) => Promise<unknown>;
    readonly historyBatch?: (
      items: E2eeWorkspaceHistoryRequest[]
    ) => Promise<E2eeWorkspaceBatchReply<E2eeWorkspaceHistoryPage>>;
    readonly appendRecordsBatch?: (
      items: E2eeAppendRecordRequest[]
    ) => Promise<E2eeWorkspaceBatchReply<E2eeAppendRecordReply>>;
    /** Upper bound of each pairing cloud port call in milliseconds. Defaults to 30 s. */
    readonly requestTimeoutMs?: number;
    readonly workspaceName?: (workspaceId: string) => string | null;
    /** Optional requester composition. Ordinary reader open never invokes these ports. */
    readonly requester?: {
      readonly workspaces: () => Promise<readonly AccountPairingWorkspaceHint[]>;
      readonly history: (request: E2eeWorkspaceHistoryRequest) => Promise<E2eeWorkspaceHistoryPage>;
      readonly historyBatch?: (
        items: E2eeWorkspaceHistoryRequest[]
      ) => Promise<E2eeWorkspaceBatchReply<E2eeWorkspaceHistoryPage>>;
      readonly joinSource?: (
        accountId: string,
        workspaceId: string,
        genesis: Bytes.GenesisHash,
        credential?: string
      ) => LedgerJoinSource['Service'];
    };
    /** Observes the background key delivery the shared approver starts after each
     * committed admission; it retries on its own bounded schedule until mailbox
     * evidence says `delivered`, the bound is spent or this account's session ends. */
    readonly onKeyDelivery?: (event: AccountPairingKeyDeliveryEvent) => void;
    /** The shared approver's due-retry schedule; owning tests inject `sleep`. */
    readonly keyDeliveryRetry?: Parameters<
      typeof makePortableAccountPairingApprover
    >[0]['keyDeliveryRetry'];
  };
  /** The host ports compose a native iroh port; the facade then forwards the route. */
  readonly iroh?: boolean;
}
export interface PersonalEntryRecovery {
  restore(
    workspaceId: string,
    offer: PersonalPairingOffer,
    input: Parameters<PersonalRuntimeRecovery['restore']>[0]
  ): Promise<Effect.Success<ReturnType<PersonalRuntimeRecovery['restore']>>>;
  setup(
    workspaceId: string,
    input: Parameters<PersonalRuntimeRecovery['setup']>[0]
  ): Promise<Effect.Success<ReturnType<PersonalRuntimeRecovery['setup']>>>;
  revokeOtherRecoveryDevices(
    workspaceId: string,
    input: Parameters<PersonalRuntimeRecovery['revokeOtherRecoveryDevices']>[0]
  ): Promise<Effect.Success<ReturnType<PersonalRuntimeRecovery['revokeOtherRecoveryDevices']>>>;
  abandonRecovery(
    workspaceId: string,
    input: Parameters<PersonalRuntimeRecovery['abandonRecovery']>[0]
  ): Promise<Effect.Success<ReturnType<PersonalRuntimeRecovery['abandonRecovery']>>>;
  /** The workspace's devices in this device's stored verified ledger, without a network read. */
  ledgerDevices(workspaceId: string): Promise<E2eeManagementState['devices']>;
}
const recoveries = new WeakMap<E2eeWorkspaceRuntime, PersonalEntryRecovery>();
/** Closed commands borrowing the application's existing identity owner. */
export const personalEntryRecovery = (runtime: E2eeWorkspaceRuntime) =>
  recoveries.get(runtime) ?? null;
type RecordEntry = {
  accountId: string;
  workspaceId: string;
  offer: PersonalPairingOffer;
  scope: Scope.Closeable;
  retired: boolean;
  readers: Set<string>;
  openingOwner?: string;
  ready: Promise<E2eeWorkspaceRuntime>;
  close?: Promise<void>;
  failure?: unknown;
  recovery?: Promise<void>;
  /** The installation whose credential this entry's sessions send. */
  identity?: ClientCustodyBinding;
};
const LIVE_ACCOUNT_WAIT_MS = 15_000;
const key = (accountId: string, workspaceId: string) => JSON.stringify([accountId, workspaceId]);
const sameOffer = samePersonalOffer;
/**
 * A terminal access loss, by the exact public code the shared providers recognise.
 * `confirmed`: a signed removal in this device's verified ledger, or the service's typed
 * refusal of this device's own credential, the bar desktop deletes keys on. A device merely
 * missing from a ledger view stops routing but keeps its key.
 */
type AccessLoss = { readonly code: PersonalAccessLossCode; readonly confirmed: boolean };
const pinnedIdentity = (binding: ClientCustodyBinding): PinnedIdentity => ({
  device: toHex(binding.device.toBytes()),
  deviceId: toHex(binding.deviceId.toBytes()),
  installationId: binding.installationId,
});
/**
 * What a failed runtime call proves about access. Only two sources count: a credential-bound
 * endpoint's refusal (typed by the network adapter, never a matching message or another
 * endpoint), and the public runtime's own `revoked`, decided against this device's verified
 * ledger. Transport, JWT, parsing and every other failure prove nothing.
 */
const failureLoss = (error: unknown): AccessLoss | null => {
  if (error instanceof PersonalHostError && error.code === 'revoked')
    return { code: 'e2ee_device_revoked', confirmed: false };
  // The public runtime's own exact result for a typed verified-ledger loss: a plain `Error`
  // whose message is the code. Only its direct rejection counts; the network adapter wraps
  // every cloud failure in its own types, so no server message reaches here in this shape.
  if (
    error instanceof Error &&
    Object.getPrototypeOf(error) === Error.prototype &&
    (error.message === 'e2ee_device_revoked' || error.message === 'e2ee_member_removed')
  )
    return { code: error.message, confirmed: true };
  // The refusal is nested: a ledger read wraps it in the feed error, which the session wraps
  // again, and multi-reason runtime failures keep it inside their Cause.
  const pending: unknown[] = [error];
  for (let seen = 0; pending.length && seen < 64; seen++) {
    const current = pending.shift();
    if (current instanceof E2eeAccessRefusal) return { code: current.code, confirmed: true };
    if (Cause.isCause(current))
      for (const reason of current.reasons)
        pending.push(
          Cause.isFailReason(reason)
            ? reason.error
            : Cause.isDieReason(reason)
              ? reason.defect
              : undefined
        );
    else if (current && typeof current === 'object' && 'cause' in current)
      pending.push(current.cause);
  }
  return null;
};
/** A verified-ledger status without this device or its membership. The runtime refuses a signed
 * removal with its exact loss before it returns any status, so this proves only an absence:
 * routing stops, but the key stays. */
const statusLoss = (value: unknown): AccessLoss | null => {
  if (!value || typeof value !== 'object' || !('deviceKind' in value) || !('memberRole' in value))
    return null;
  if (value.deviceKind === null) return { code: 'e2ee_device_revoked', confirmed: false };
  if (value.memberRole === null) return { code: 'e2ee_member_removed', confirmed: false };
  return null;
};
/** Reports the installation behind each ledger control: the one whose credential is sent. */
const observeIdentity = (
  ports: Layer.Layer<PersonalHostPorts, unknown>,
  pins: PersonalEntryPins,
  observe: (binding: ClientCustodyBinding) => void
): Layer.Layer<PersonalHostPorts, unknown> =>
  Layer.effectContext(
    Effect.map(Layer.build(ports), (services) => {
      const platform = Context.get(services, PersonalHostPlatform);
      return Context.add(services, PersonalHostPlatform, {
        ...platform,
        confirmsMemberRemoval: (binding, next) =>
          pins.confirmsMemberRemoval(binding.accountId, next, binding.installationId),
        control: (binding, credential, approval) => {
          observe(binding);
          return platform.control(binding, credential, approval);
        },
      });
    })
  );
const unwrap = <A>(exit: Exit.Exit<A, unknown>): A => {
  if (Exit.isSuccess(exit)) return exit.value;
  if (exit.cause.reasons.length === 1) throw Cause.squash(exit.cause);
  throw new Error('e2ee_entry_close_failed', { cause: exit.cause });
};
/** Application entry owns executors and physical lifetime. Factory calls only borrow a pure facade. */
export function personalEntry(options: PersonalEntryOptions) {
  const execute = options.run;
  const executeExit = <A>(program: Effect.Effect<A, unknown>) => execute(Effect.exit(program));
  const records = new Map<string, RecordEntry>();
  const all = new Set<RecordEntry>();
  const facades = new WeakMap<ReadonlyStore<PlatformSessionState>, E2eeWorkspaceRuntime>();
  const subscriptions = new Map<ReadonlyStore<PlatformSessionState>, () => void>();
  let closed = false;
  /** Running deletions of lost identities' protection keys, by account and workspace. */
  const erasures = new Map<string, Promise<void>>();
  /** Accounts whose unfinished deletions this process already resumed. */
  const resumed = new Set<string>();
  const accountWaiters = new Set<() => void>();
  const finish = (entry: RecordEntry) => {
    entry.failure = undefined;
    all.delete(entry);
    if (records.get(key(entry.accountId, entry.workspaceId)) === entry)
      records.delete(key(entry.accountId, entry.workspaceId));
  };
  const retire = (entry: RecordEntry): Promise<void> => {
    entry.retired = true;
    for (const publish of accountWaiters) publish();
    if (entry.close) return entry.close;
    let closing: Promise<void> | undefined;
    closing = (async () => {
      await entry.ready.catch(() => {});
      const result = await executeExit(Scope.close(entry.scope, Exit.void));
      if (Exit.isSuccess(result)) {
        finish(entry);
        return;
      }
      // Preserve the entire failure. Deadlines are waiter outcomes, not resource release.
      entry.failure = result;
      const owners = result.cause.reasons.map((reason) =>
        Cause.isFailReason(reason)
          ? reason.error
          : Cause.isDieReason(reason)
            ? reason.defect
            : undefined
      );
      if (owners.length && owners.every((value) => value instanceof PersonalCloseIncomplete)) {
        entry.recovery = (async () => {
          for (const value of owners) {
            if (!(value instanceof PersonalCloseIncomplete)) throw fail('closed');
            unwrap(await executeExit(value.owner.awaitSettled()));
          }
          finish(entry);
        })();
        void entry.recovery.catch((error) => {
          entry.failure = error;
        });
      } else if (entry.close === closing) {
        entry.close = undefined;
      }
      unwrap(result);
    })().catch((error) => {
      if (entry.failure === undefined) entry.failure = error;
      if (!entry.recovery && entry.close === closing) entry.close = undefined;
      throw error;
    });
    entry.close = closing;
    return closing;
  };
  const createRuntime: E2eeRuntimeFactory = ({ session }) => {
    const existingFacade = facades.get(session);
    if (existingFacade) return existingFacade;
    const pending = new Map<
      string,
      { cancelled: boolean; accountId: string | null; started: boolean; entry?: RecordEntry }
    >();
    const admittedJoins = new Map<
      string,
      {
        accountId: string;
        requestId: string;
        reader: string;
        entry: RecordEntry;
        runtime: E2eeWorkspaceRuntime;
      }
    >();
    const releaseAdmittedJoin = async (workspaceId: string) => {
      const held = admittedJoins.get(workspaceId);
      if (!held) return;
      admittedJoins.delete(workspaceId);
      await held.runtime.close(workspaceId, held.accountId, held.reader).catch(() => {});
    };
    let lastAccount: string | null = null;
    const identity = () => {
      const state = session.get();
      return state.status === 'authenticated'
        ? state.user.id
        : state.status === 'loading'
          ? (state.localAccountId ?? null)
          : state.uncertain
            ? lastAccount
            : null;
    };
    const check = (accountId: string) => {
      if (closed || identity() !== accountId) throw fail('scope-mismatch');
    };
    /**
     * Deletes the protection key of every identity this pin names as lost, which makes that
     * installation's wrapped identity, credential and epoch keys unreadable. Receipts, the
     * ledger, trust pins and every other installation stay, so pairing or recovery installs a
     * new identity as before. A failure keeps the name in the pin: the next acquisition of the
     * workspace or the next start retries, and nothing else waits on it.
     */
    const eraseLost = (accountId: string, workspaceId: string): Promise<void> => {
      const id = key(accountId, workspaceId);
      const running = erasures.get(id);
      if (running) return running;
      const local = () => (!closed && identity() === accountId ? accountId : null);
      const work = (async () => {
        if (!local()) return;
        const pin = await execute(options.pins.read(accountId, workspaceId));
        for (const lost of pin?.lost?.erase ?? []) {
          // An entry still draining this identity ends first; its retirement erases again.
          if (
            [...all].some(
              (entry) =>
                entry.identity !== undefined &&
                key(entry.accountId, entry.workspaceId) === id &&
                entry.identity.installationId === lost.installationId
            )
          )
            continue;
          const binding: ClientCustodyBinding = {
            accountId,
            workspaceId,
            genesis: Result.getOrThrow(Bytes.genesisHash(fromHex(pin!.offer.genesisHash))),
            device: Result.getOrThrow(Bytes.signingPublicKey(fromHex(lost.device))),
            deviceId: Result.getOrThrow(Bytes.deviceId(fromHex(lost.deviceId))),
            installationId: lost.installationId,
          };
          await execute(
            Effect.scoped(
              Effect.gen(function* () {
                const ports = yield* Layer.build(
                  options.ports({
                    accountId,
                    offer: { ...pin!.offer },
                    drainOld: () => Effect.void,
                    currentAccount: () => Effect.sync(local),
                    localAccount: () => Effect.sync(local),
                    mode: 'open-existing',
                  })
                );
                const custody = yield* Layer.build(
                  Context.get(ports, PersonalHostPlatform)
                    .custody(binding)
                    .pipe(Layer.provide(Layer.succeedContext(ports)))
                );
                yield* Context.get(custody, ClientKeyCustody).delete();
              })
            )
          );
          await execute(options.pins.erased(accountId, workspaceId, lost));
        }
      })()
        .catch(() => {})
        .finally(() => erasures.delete(id));
      erasures.set(id, work);
      return work;
    };
    /** Finishes deletions an earlier process recorded, for workspaces nobody opens again. */
    const resumeErasures = (accountId: string) => {
      if (closed || resumed.has(accountId)) return;
      resumed.add(accountId);
      void execute(options.pins.listAccountPins(accountId)).then(
        ({ erasing }) => {
          for (const workspaceId of erasing) void eraseLost(accountId, workspaceId);
        },
        () => resumed.delete(accountId)
      );
    };
    const observe = () => {
      if (subscriptions.has(session)) return;
      const initial = session.get();
      if (initial.status === 'authenticated') {
        lastAccount = initial.user.id;
        resumeErasures(lastAccount);
      }
      const stop = session.subscribe(() => {
        const state = session.get();
        if (state.status === 'loading' || (state.status === 'unauthenticated' && state.uncertain))
          return;
        lastAccount = state.status === 'authenticated' ? state.user.id : null;
        if (lastAccount) resumeErasures(lastAccount);
        for (const [workspaceId, held] of [...admittedJoins.entries()])
          if (held.accountId !== lastAccount) void releaseAdmittedJoin(workspaceId);
        for (const entry of all)
          if (entry.accountId !== lastAccount) void retire(entry).catch(() => {});
      });
      subscriptions.set(session, stop);
    };
    // A refresh does not prove logout. Hold the account guard until a definite
    // session result; a retained in-page identity may continue local offline reads.
    const awaitsLogin = (local: boolean) =>
      session.get().status === 'loading' && !(local && identity());
    const resolveAccount = (live: () => boolean = () => true, local = false) =>
      Effect.callback<string | null>((resume) => {
        let done = false,
          stop = () => {};
        const publish = () => {
          if (done || (!closed && live() && awaitsLogin(local))) return;
          done = true;
          stop();
          accountWaiters.delete(publish);
          resume(Effect.succeed(closed || !live() ? null : identity()));
        };
        accountWaiters.add(publish);
        stop = session.subscribe(publish);
        publish();
        if (done) stop();
        return Effect.sync(() => {
          done = true;
          stop();
          accountWaiters.delete(publish);
        });
      });
    const liveAccount = (live?: () => boolean) =>
      resolveAccount(live).pipe(
        Effect.timeoutOrElse({
          duration: LIVE_ACCOUNT_WAIT_MS,
          orElse: () => Effect.fail(fail('network')),
        })
      );
    const account = async () => {
      observe();
      const id = await execute(resolveAccount(undefined, true));
      return id
        ? {
            userId: id,
            source:
              session.get().status === 'authenticated'
                ? ('network' as const)
                : ('offline' as const),
          }
        : null;
    };
    /**
     * Confirms an access loss for this exact entry and makes it terminal for that offer: the
     * pin stops routing it as ready (offer and genesis kept, so only a same-genesis pairing
     * replaces it) and the entry retires through its Scope. Only a definite session of the
     * same account, and a pin holding this exact offer as ready (or already cancelled by an
     * earlier loss, as after a relaunch) confirm it; otherwise the caller keeps its original
     * failure. A cancelled pairing that was never admitted cannot reach here: its identity
     * never opens, so it has no status, ledger verdict or credential. Retirement drains in
     * the background; the next acquisition waits for it. A confirmed loss also records the
     * lost installation in the same transaction, and its protection key is deleted once the
     * entry has drained. A restore (`allowPending`) may be about a candidate identity, so it
     * records none; the replacement it installs removes the old key.
     */
    const lose = async (
      entry: RecordEntry,
      accountId: string,
      loss: AccessLoss,
      allowPending = false
    ) => {
      const definite = () => {
        const state = session.get();
        return !closed && state.status === 'authenticated' && state.user.id === accountId;
      };
      if (!definite()) return false;
      try {
        const pin = await execute(options.pins.read(accountId, entry.workspaceId));
        if (
          !pin ||
          (!allowPending && pin.phase === 'pending') ||
          !sameOffer(pin.offer, entry.offer) ||
          !definite()
        )
          return false;
        await execute(
          options.pins.retire(
            accountId,
            entry.offer,
            allowPending,
            loss.confirmed && entry.identity && !allowPending
              ? { code: loss.code, identity: pinnedIdentity(entry.identity) }
              : undefined
          )
        );
      } catch {
        return false;
      }
      void retire(entry)
        .then(() => eraseLost(accountId, entry.workspaceId))
        .catch(() => {});
      return true;
    };
    const project = async (
      entry: RecordEntry,
      accountId: string,
      error: unknown,
      allowPending = false
    ) => {
      const loss = failureLoss(error);
      if (loss && (await lose(entry, accountId, loss, allowPending))) throw new Error(loss.code);
      throw error;
    };
    type AcquireMode =
      | { readonly kind: 'reuse-active' }
      | {
          readonly kind: 'reconcile-pin';
          readonly source?: PersonalPairingOffer | ((accountId: string) => PersonalPairingOffer);
          readonly live?: () => boolean;
          readonly pinKind?: 'member';
        };
    const settleEntry = async (entry: RecordEntry, accountId: string) => {
      const runtime = await entry.ready;
      check(accountId);
      if (entry.retired) throw fail('closed');
      return { entry, runtime, accountId };
    };
    const get = async (workspaceId: string, mode: AcquireMode = { kind: 'reconcile-pin' }) => {
      if (closed) throw fail('closed');
      const source = mode.kind === 'reconcile-pin' ? mode.source : undefined;
      const live = mode.kind === 'reconcile-pin' && mode.live ? mode.live : () => true;
      const kind = mode.kind === 'reconcile-pin' ? mode.pinKind : undefined;
      if (source && typeof source !== 'function' && Result.isFailure(verifyPersonalOffer(source)))
        throw fail('invalid-input');
      observe();
      const local = !source;
      const accountId =
        live() && !awaitsLogin(local) ? identity() : await execute(resolveAccount(live, local));
      if (!live()) throw fail('closed');
      if (!accountId) throw fail('scope-mismatch');
      const id = key(accountId, workspaceId);
      if (mode.kind === 'reuse-active') {
        const active = records.get(id);
        if (active && !active.retired) return settleEntry(active, accountId);
      }
      // An offer derived from the account is derived from this resolved one, never from an
      // earlier synchronous read that an account switch may have overtaken.
      const supplied = typeof source === 'function' ? source(accountId) : source;
      if (supplied && Result.isFailure(verifyPersonalOffer(supplied))) throw fail('invalid-input');
      let saved = await execute(options.pins.read(accountId, workspaceId));
      check(accountId);
      if (local && saved?.phase !== 'ready' && session.get().status === 'loading') {
        await execute(liveAccount(live));
        if (!live()) throw fail('closed');
        check(accountId);
        saved = await execute(options.pins.read(accountId, workspaceId));
        check(accountId);
      }
      if (supplied) assertPersonalEntryOffer(saved, supplied);
      const offer = supplied ?? saved?.offer;
      if (!offer) throw fail('approval-required');
      let previous = records.get(id);
      if (previous && (previous.retired || !sameOffer(previous.offer, offer))) {
        await retire(previous);
        check(accountId);
        previous = undefined;
      }
      if (saved?.lost) {
        // Before a new pairing or restore starts, finish deleting what a confirmed loss left.
        if (saved.lost.erase.length) await eraseLost(accountId, workspaceId);
        check(accountId);
        // That identity can no longer open; only a new offer replaces it.
        if (!supplied && saved.phase === 'cancelled') throw new Error(saved.lost.code);
      }
      if (supplied) {
        await execute(options.pins.prepare(accountId, supplied, kind));
        check(accountId);
      }
      let entry = records.get(id);
      if (!entry) {
        const scope = Scope.makeUnsafe();
        const record: RecordEntry = {
          accountId,
          workspaceId,
          offer: { ...offer },
          scope,
          retired: false,
          readers: new Set(),
          ready: undefined!,
        };
        const drainOld = (binding: ClientCustodyBinding) =>
          Effect.tryPromise({
            try: async () => {
              const matches = [...all].filter(
                (other) =>
                  other !== record &&
                  other.accountId === binding.accountId &&
                  other.workspaceId === binding.workspaceId &&
                  other.offer.genesisHash ===
                    Array.from(binding.genesis.toBytes(), (b) =>
                      b.toString(16).padStart(2, '0')
                    ).join('')
              );
              for (const other of matches) await retire(other);
            },
            catch: (error) => error,
          });
        const run = <A>(program: Effect.Effect<A, unknown>) => execute(program);
        const recordAccount = (local: boolean) =>
          resolveAccount(() => !record.retired, local).pipe(
            Effect.map((observedAccount) => (record.retired ? null : observedAccount))
          );
        record.ready = executeExit(
          makePersonalWorkspaceRuntime({
            accountId,
            workspaceId,
            genesisHash: offer.genesisHash,
            remoteMachinePairing: Boolean(options.remoteMachineEndpoints),
            ports: observeIdentity(
              options.ports({
                ...(options.remoteMachineEndpoints
                  ? { remoteMachineEndpoints: { ...options.remoteMachineEndpoints } }
                  : {}),
                accountId,
                offer: { ...offer },
                drainOld,
                currentAccount: () => recordAccount(false),
                localAccount: () => recordAccount(true),
                mode: saved?.phase === 'ready' ? 'open-existing' : 'create-or-open',
              }),
              options.pins,
              (binding) => {
                record.identity = binding;
              }
            ),
            retainedOffer: () =>
              options.pins
                .read(accountId, workspaceId)
                .pipe(Effect.map((pin) => pin?.offer ?? null)),
            account: () =>
              recordAccount(true).pipe(
                Effect.map((observedAccount) =>
                  observedAccount === accountId
                    ? {
                        userId: accountId,
                        source:
                          session.get().status === 'authenticated'
                            ? ('network' as const)
                            : ('offline' as const),
                      }
                    : null
                )
              ),
            ledgerRecords: options.ledgerRecords(accountId, offer),
            run,
          }).pipe(Scope.provide(scope))
        ).then(unwrap);
        records.set(id, record);
        all.add(record);
        entry = record;
        void record.ready.catch(() => {
          void retire(record).catch(() => {});
        });
      }
      return settleEntry(entry, accountId);
    };
    const invoke = async <A>(
      workspaceId: string,
      work: (runtime: E2eeWorkspaceRuntime) => Promise<A>,
      inspect?: (value: unknown) => AccessLoss | null,
      mode: AcquireMode = { kind: 'reconcile-pin' }
    ) => {
      const { entry, runtime, accountId } = await get(workspaceId, mode);
      const value = await work(runtime).catch((error: unknown) => project(entry, accountId, error));
      const loss = inspect?.(value) ?? null;
      if (loss && (await lose(entry, accountId, loss))) throw new Error(loss.code);
      try {
        check(accountId);
        if (entry.retired) throw fail('closed');
      } catch (error) {
        if (value instanceof Uint8Array) value.fill(0);
        throw error;
      }
      return value;
    };
    const call = async <K extends keyof E2eeWorkspaceRuntime>(
      workspaceId: string,
      method: K,
      args: Parameters<Extract<E2eeWorkspaceRuntime[K], (...args: never[]) => unknown>>,
      inspect?: (value: unknown) => AccessLoss | null
    ): Promise<
      Awaited<ReturnType<Extract<E2eeWorkspaceRuntime[K], (...args: never[]) => unknown>>>
    > =>
      invoke(
        workspaceId,
        async (runtime) => {
          const methodValue = runtime[method];
          if (typeof methodValue !== 'function') throw fail('unsupported');
          return Reflect.apply(methodValue, runtime, args);
        },
        inspect
      );
    /**
     * A new invitation for a workspace whose earlier join is still pinned as pending: ask
     * that join once and stop routing to it only if it is confirmed ended (rejected,
     * cancelled, or expired) or if only an orphan pin was written before any local claim
     * original existed. Uncertain claim failures preserve the original pending request;
     * explicit cancellation happens only when the user chooses it.
     */
    const settleEndedMemberJoin = async (invitation: import('@lody/cloud-api').E2eeMemberOffer) => {
      observe();
      const accountId = await execute(resolveAccount());
      if (!accountId) return;
      const pin = await execute(options.pins.read(accountId, invitation.workspaceId));
      check(accountId);
      if (!pin || pin.kind !== 'member' || pin.phase !== 'pending') return;
      if (sameOffer(pin.offer, memberPairingOffer(accountId, invitation))) return;
      const { runtime, entry } = await get(invitation.workspaceId);
      const pending = await runtime.pendingMemberJoin!(invitation.workspaceId);
      check(accountId);
      if (!pending?.requestId) {
        await execute(options.pins.finish(accountId, entry.offer, 'cancelled'));
        check(accountId);
        return;
      }
      const { state } = await runtime.claimMemberJoin!(invitation.workspaceId, pending.requestId);
      check(accountId);
      const ended =
        state === 'rejected' ||
        state === 'cancelled' ||
        (state === 'pending' && pending.offer.expiresAt <= Date.now());
      if (ended) await execute(options.pins.finish(accountId, entry.offer, 'cancelled'));
      check(accountId);
    };
    /** A new invitation can reach an already removed member: a temporary reader refreshes
     * so `lose()` retires the stale ready pin on confirmed loss; else `already_member`. */
    const settleRemovedMemberPin = async (workspaceId: string) => {
      observe();
      const accountId = await execute(resolveAccount());
      if (!accountId) return;
      const pin = await execute(options.pins.read(accountId, workspaceId));
      check(accountId);
      if (!pin || pin.phase !== 'ready') return;
      const { entry, runtime } = await get(workspaceId);
      const reader = crypto.randomUUID();
      let opened = false;
      try {
        const status = await runtime
          .open(workspaceId, undefined, accountId, reader)
          .catch((error: unknown) => project(entry, accountId, error));
        opened = true;
        check(accountId);
        const openLoss = statusLoss(status);
        if (openLoss && (await lose(entry, accountId, openLoss))) throw new Error(openLoss.code);
        const refreshed = await runtime
          .refresh(workspaceId, { keyMode: 'none' })
          .catch((error: unknown) => project(entry, accountId, error));
        const refreshLoss = statusLoss(refreshed);
        if (refreshLoss && (await lose(entry, accountId, refreshLoss)))
          throw new Error(refreshLoss.code);
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (message === 'e2ee_member_removed' || message === 'e2ee_device_revoked') return;
        throw error;
      } finally {
        if (opened) await runtime.close(workspaceId, accountId, reader).catch(() => {});
      }
      throw Object.assign(new Error('already_member'), { code: 'already_member' });
    };
    /**
     * The single way to an approval session. Acquiring it opens the workspace, and every
     * operation on it may reach a credential-bound endpoint or the verified ledger, so each
     * failure passes the same access-loss boundary as content calls: an exact loss retires
     * this workspace's pin, anything else keeps its original failure.
     */
    const approvalSession = async (workspaceId: string) => {
      const { entry, runtime, accountId } = await get(workspaceId);
      if (!runtime.accountApproval) throw fail('unsupported');
      const guarded = <A>(work: () => Promise<A>) =>
        work().catch((error: unknown) => project(entry, accountId, error));
      /** The verified ledger read by the open or a refresh may no longer hold this device
       * or its membership: the same status rule as the facade's `status`/`refresh`. The
       * public runtime refuses `status` with the exact loss once its verified ledger shows
       * it; only that typed result counts, and any other status failure proves nothing. */
      const verifiedAccess = async () => {
        const loss = await runtime.status(workspaceId).then(statusLoss, failureLoss);
        if (loss && (await lose(entry, accountId, loss))) throw new Error(loss.code);
      };
      type ModeApprovalSession = Omit<E2eeAccountApprovalSession, 'keyRound'> & {
        keyRound(mode?: 'full' | 'distribute'): Promise<void>;
      };
      const approval = (await guarded(() => runtime.accountApproval!())) as ModeApprovalSession;
      try {
        await verifiedAccess();
      } catch (error) {
        await approval.release().catch(() => {});
        throw error;
      }
      const session: ModeApprovalSession = {
        device: approval.device,
        deviceId: approval.deviceId,
        sign: (row) => guarded(() => approval.sign(row)),
        settle: (record, refresh) => guarded(() => approval.settle(record, refresh)),
        ...(approval.original
          ? {
              original: (row: { possessionEvidence: Uint8Array }) =>
                guarded(() => approval.original!(row)),
            }
          : {}),
        ...(approval.checkpoint ? { checkpoint: () => guarded(() => approval.checkpoint!()) } : {}),
        ...(approval.ingest
          ? {
              ingest: (page: E2eeWorkspaceHistoryPage) => guarded(() => approval.ingest!(page)),
            }
          : {}),
        ...(approval.prepareDelivery
          ? {
              prepareDelivery: (recipient: string) =>
                guarded(() => approval.prepareDelivery!(recipient)),
            }
          : {}),
        access: () => guarded(() => approval.access()),
        refresh: () =>
          guarded(async () => {
            await approval.refresh();
            await verifiedAccess();
          }),
        keyRound: (mode) => guarded(() => (mode ? approval.keyRound(mode) : approval.keyRound())),
        keyDeliveryEvidence: (device) => guarded(() => approval.keyDeliveryEvidence(device)),
        // Ending this holder's use proves nothing about access.
        release: () => approval.release(),
      };
      return { entry, accountId, approval: session };
    };
    const facade: E2eeWorkspaceRuntime = {
      readerLeases: 'preallocated-v1',
      account,
      accountApproval: async (workspaceId) => {
        if (!workspaceId) throw fail('invalid-input');
        return (await approvalSession(workspaceId)).approval;
      },
      recordCreated: async (input) => {
        if (!options.recordCreated) throw fail('unsupported');
        const creation = { ...input };
        observe();
        const accountId = await execute(resolveAccount());
        if (!accountId) throw fail('scope-mismatch');
        check(accountId);
        await options.recordCreated({ ...creation, accountId });
        check(accountId);
      },
      open: async (id, observed, expected, owner) => {
        const reader = owner ?? crypto.randomUUID(),
          label = key(id, reader);
        const state: {
          cancelled: boolean;
          accountId: string | null;
          started: boolean;
          entry?: RecordEntry;
        } = { cancelled: false, accountId: expected ?? identity(), started: false };
        if (pending.has(label)) throw fail('conflict');
        pending.set(label, state);
        try {
          for (let attempt = 0; attempt < 2; attempt++) {
            const { entry, runtime, accountId } = await get(id, {
              kind: 'reconcile-pin',
              live: () => !state.cancelled,
            });
            state.accountId = accountId;
            if (expected && expected !== accountId) throw fail('scope-mismatch');
            if (state.cancelled) throw fail('closed');
            state.entry = entry;
            state.started = true;
            if (!entry.readers.size && !entry.openingOwner) entry.openingOwner = reader;
            try {
              const value = await runtime
                .open(id, observed, expected, reader)
                .catch((error: unknown) => project(entry, accountId, error));
              // The opened ledger already proves this device is gone: retire, never publish.
              // Decided before the fence below, so its await cannot outlive a close.
              const loss = statusLoss(value);
              if (loss && (await lose(entry, accountId, loss))) throw new Error(loss.code);
              if (state.cancelled || entry.retired || identity() !== accountId) {
                await runtime.close(id, accountId, reader);
                throw fail('closed');
              }
              entry.readers.add(reader);
              return value;
            } catch (error) {
              // Only retry a failed reader acquisition, after complete Scope drain.
              // Content, signing and RPC operations are never repeated here.
              if (
                attempt === 0 &&
                !state.cancelled &&
                !entry.readers.size &&
                error instanceof PersonalHostError &&
                error.code === 'closed'
              ) {
                await retire(entry);
                continue;
              }
              throw error;
            } finally {
              if (entry.openingOwner === reader) entry.openingOwner = undefined;
            }
          }
          throw fail('closed');
        } finally {
          pending.delete(label);
        }
      },
      close: async (id, expected, owner) => {
        const accountId = expected ?? identity();
        const matching = [...pending.entries()].filter(
          ([label, state]) =>
            JSON.parse(label)[0] === id &&
            (state.accountId === null || state.accountId === accountId) &&
            (!owner || JSON.parse(label)[1] === owner)
        );
        for (const [, state] of matching) state.cancelled = true;
        for (const publish of accountWaiters) publish();
        if (!accountId) return;
        const entry = records.get(key(accountId, id));
        if (!entry) return;
        const pendingRoot =
          !entry.readers.size &&
          matching.some(
            ([label, state]) =>
              state.started && state.entry === entry && entry.openingOwner === JSON.parse(label)[1]
          );
        if (pendingRoot) entry.retired = true;
        // Public close fences these readers before waiting for native drain.
        // A timeout retains resources, never an active reader label.
        if (owner) entry.readers.delete(owner);
        else entry.readers.clear();
        const runtime = await entry.ready;
        try {
          await runtime.close(id, accountId, owner);
        } catch (error) {
          if (pendingRoot) void retire(entry).catch(() => {});
          throw error;
        }
        // The public host retires an assembly whose first native open was closed.
        // Reacquire only after that complete Scope has confirmed retirement.
        if (pendingRoot) await retire(entry);
      },
      ...(options.remoteMachineEndpoints
        ? {
            beginRemoteMachinePairing: (id) => call(id, 'beginRemoteMachinePairing', [id]),
            inspectRemoteMachinePairing: (id, session) =>
              call(id, 'inspectRemoteMachinePairing', [id, session]),
            approveRemoteMachinePairing: (id, session, summary) =>
              call(id, 'approveRemoteMachinePairing', [id, session, summary]),
            cancelRemoteMachinePairing: (id, session) =>
              call(id, 'cancelRemoteMachinePairing', [id, session]),
          }
        : {}),
      status: (id) => call(id, 'status', [id], statusLoss),
      refresh: (id, input) => call(id, 'refresh', [id, input], statusLoss),
      readIdentity: (input) => call(input.workspaceId, 'readIdentity', [input]),
      contentStreamsToken: (id, ...args) => call(id, 'contentStreamsToken', [id, ...args]),
      contentStreamGcToken: (id, ...args) => call(id, 'contentStreamGcToken', [id, ...args]),
      seal: async (id, input) => {
        // Snapshot before lazy account/pin lookup. Copy plaintext last, then
        // synchronously establish cleanup even if no lower runtime starts.
        const captured = {
          ...input,
          room: { ...input.room },
          context: { ...input.context },
          additionalData: new Uint8Array(input.additionalData),
          plaintext: new Uint8Array(input.plaintext),
        };
        try {
          return await invoke(id, (runtime) => runtime.seal(id, captured), undefined, {
            kind: 'reuse-active',
          });
        } finally {
          // The public runtime owns its separate native-call copy.
          captured.plaintext.fill(0);
          captured.additionalData.fill(0);
        }
      },
      openContent: async (id, input) => {
        const captured = {
          ...input,
          room: { ...input.room },
          context: { ...input.context },
          header: new Uint8Array(input.header),
          additionalData: new Uint8Array(input.additionalData),
          sealed: new Uint8Array(input.sealed),
        };
        try {
          return await invoke(id, (runtime) => runtime.openContent(id, captured), undefined, {
            kind: 'reuse-active',
          });
        } finally {
          captured.header.fill(0);
          captured.additionalData.fill(0);
          captured.sealed.fill(0);
        }
      },
      upgradeHalt: (id) => call(id, 'upgradeHalt', [id]),
      ingestLedgerRecords: (id, page) => call(id, 'ingestLedgerRecords', [id, page]),
      ledgerView: (id) => call(id, 'ledgerView', [id]),
      privateRole: (id, session) => call(id, 'privateRole', [id, session]),
      privateDirectory: (id) => call(id, 'privateDirectory', [id]),
      privateSharing: (id, session) => call(id, 'privateSharing', [id, session]),
      setPrivateSharing: (id, ...args) => call(id, 'setPrivateSharing', [id, ...args]),
      preparePrivateConversation: (id, machine) =>
        call(id, 'preparePrivateConversation', [id, machine]),
      prepareDispatch: (id, ...args) => call(id, 'prepareDispatch', [id, ...args]),
      // Encrypted schedules saved from this host carry its own signed declaration.
      signScheduleDeclaration: (id, ...args) => call(id, 'signScheduleDeclaration', [id, ...args]),
      signForkClaimResolution: (id, ...args) => call(id, 'signForkClaimResolution', [id, ...args]),
      signPermissionResponse: (id, ...args) => call(id, 'signPermissionResponse', [id, ...args]),
      acceptDispatchResponse: (id, ...args) => call(id, 'acceptDispatchResponse', [id, ...args]),
      prepareFeatureRpc: (id, ...args) => call(id, 'prepareFeatureRpc', [id, ...args]),
      // Machine sharing is the shared host every Web/mobile runtime carries; the facade
      // forwards it unchanged, so the page reads and writes through the same reader.
      readMachineSharing: (id, ...args) => call(id, 'readMachineSharing', [id, ...args]),
      updateMachineSharing: (id, ...args) => call(id, 'updateMachineSharing', [id, ...args]),
      acceptFeatureRpcResponse: (id, ...args) =>
        call(id, 'acceptFeatureRpcResponse', [id, ...args]),
      managementState: (id) => call(id, 'managementState', [id]),
      updateKeys: (id) => call(id, 'updateKeys', [id]),
      revokeDevice: (id, device, confirmation) =>
        call(id, 'revokeDevice', [id, device, confirmation]),
      revokeDeviceAndRotate: (id, device) => call(id, 'revokeDeviceAndRotate', [id, device]),
      ownerRemovalRotatesKey: true,
      removeMember: (id, member) => call(id, 'removeMember', [id, member]),
      setMemberRole: (id, member, role) => call(id, 'setMemberRole', [id, member, role]),
      // Team management on the portable runtime (admin side). The member relay port is
      // always composed here, so the session-level capability gate admits these.
      transferOwnership: (id, member) => call(id, 'transferOwnership', [id, member]),
      createMemberInvitation: (input) =>
        call(input.workspaceId, 'createMemberInvitation', [{ ...input }]),
      memberJoinRequests: (id) => call(id, 'memberJoinRequests', [id]),
      approveMemberJoin: (id, ...args) => call(id, 'approveMemberJoin', [id, ...args]),
      memberKeyDeliveries: (id) => call(id, 'memberKeyDeliveries', [id]),
      retryMemberKeyDelivery: (id, requestId) =>
        call(id, 'retryMemberKeyDelivery', [id, requestId]),
      rejectMemberJoin: (id, requestId) => call(id, 'rejectMemberJoin', [id, requestId]),
      revokeMemberInvitation: (id, token) => call(id, 'revokeMemberInvitation', [id, token]),
      preparePersonalJoin: async (offer) => {
        const { runtime, accountId, entry } = await get(offer.workspaceId, {
          kind: 'reconcile-pin',
          source: { ...offer },
        });
        const value = await runtime.preparePersonalJoin!(offer);
        check(accountId);
        if (entry.retired) throw fail('closed');
        return value;
      },
      pendingPersonalJoin: async (id) => {
        // A pairing page opened cold asks while the login is still loading; wait for the
        // account, as for a team join, so a saved request is not reported missing.
        observe();
        const accountId = await execute(resolveAccount());
        if (!accountId) return null;
        const pin = await execute(options.pins.read(accountId, id));
        check(accountId);
        if (!pin || pin.phase !== 'pending' || pin.kind === 'member') return null;
        return { pairingSessionId: pin.offer.pairingSessionId, offer: pin.offer };
      },
      claimPersonalJoin: async (id, pairingId) => {
        const { runtime, accountId, entry } = await get(id);
        const value = await runtime.claimPersonalJoin!(id, pairingId);
        check(accountId);
        if (entry.retired) throw fail('closed');
        if (value.ready) await execute(options.pins.finish(accountId, entry.offer, 'ready'));
        check(accountId);
        return value;
      },
      // Joining a team: the identity offer derives from the invitation and is pinned as a
      // member join, so personal pairing never shows it; the portable host verifies admission.
      prepareMemberJoin: async (invitation, options) => {
        await settleEndedMemberJoin(invitation);
        await settleRemovedMemberPin(invitation.workspaceId);
        const { runtime, accountId, entry } = await get(invitation.workspaceId, {
          kind: 'reconcile-pin',
          source: (account) => memberPairingOffer(account, invitation),
          pinKind: 'member',
        });
        const value = await runtime.prepareMemberJoin!(invitation, options);
        check(accountId);
        if (entry.retired) throw fail('closed');
        return value;
      },
      cancelPendingMemberJoin: async (id, expectedRequestId) => {
        observe();
        const accountId = await execute(resolveAccount());
        if (!accountId) return { state: 'cancelled' };
        const pin = await execute(options.pins.read(accountId, id));
        check(accountId);
        if (!pin || pin.phase === 'cancelled' || pin.kind !== 'member')
          return { state: 'cancelled' };
        if (pin.phase === 'ready') return { state: 'committed' };
        if (expectedRequestId !== undefined && pin.offer.pairingSessionId !== expectedRequestId)
          throw fail('conflict');
        const { runtime, entry } = await get(id);
        const pending = await runtime.pendingMemberJoin!(id);
        check(accountId);
        if (!pending?.requestId) {
          await execute(options.pins.finish(accountId, entry.offer, 'cancelled'));
          check(accountId);
          return { state: 'cancelled' };
        }
        const value = await runtime.cancelPendingMemberJoin!(id, expectedRequestId);
        check(accountId);
        if (entry.retired) throw fail('closed');
        if (value.state === 'cancelled') {
          await execute(options.pins.finish(accountId, entry.offer, 'cancelled'));
          check(accountId);
        }
        return value;
      },
      pendingMemberJoin: async (id) => {
        // A join link opened cold reaches here while the login is still loading. Wait for
        // the account like every other entry call: an early null reads as "no saved
        // request", and the page never asks again.
        observe();
        const accountId = await execute(resolveAccount());
        if (!accountId) return null;
        const pin = await execute(options.pins.read(accountId, id));
        check(accountId);
        // A completed join stays resumable: after a reload the page claims it again and,
        // with the admission and current key held, shows it as joined instead of asking for
        // a new request. Only verified committed admission makes a member pin ready, so a
        // rejected or ended join is never offered here and a new invitation still applies.
        if (!pin || pin.phase === 'cancelled' || pin.kind !== 'member') return null;
        const { runtime, entry } = await get(id);
        const value = await runtime.pendingMemberJoin!(id);
        check(accountId);
        if (entry.retired) throw fail('closed');
        return value;
      },
      claimMemberJoin: async (id, requestId, recoveryAnchor) => {
        const currentAccount = identity();
        const held = admittedJoins.get(id);
        if (
          held &&
          currentAccount !== null &&
          held.accountId === currentAccount &&
          held.requestId === requestId &&
          !held.entry.retired
        ) {
          try {
            const receive = personalRuntimeReceiveKeys(held.runtime);
            const status = receive
              ? await receive(id)
              : await held.runtime.refresh(id, { keyMode: 'receive' });
            check(held.accountId);
            if (held.entry.retired) throw fail('closed');
            if (status.hasCurrentKey) {
              await releaseAdmittedJoin(id);
            }
            return { ready: status.hasCurrentKey, state: 'committed' };
          } catch (error) {
            await releaseAdmittedJoin(id);
            throw error;
          }
        }
        if (held) await releaseAdmittedJoin(id);
        const { runtime, accountId, entry } = await get(id);
        const value = await runtime.claimMemberJoin!(id, requestId, recoveryAnchor);
        check(accountId);
        if (entry.retired) throw fail('closed');
        if (value.state === 'rejected' || value.state === 'cancelled') {
          // The join ended: its pin stops routing, so a new invitation can retire it.
          await execute(options.pins.finish(accountId, entry.offer, 'cancelled'));
          check(accountId);
        }
        if (value.state !== 'committed') return { ready: false, state: value.state };
        // Verified admission: this identity opens from now on.
        await execute(options.pins.finish(accountId, entry.offer, 'ready'));
        check(accountId);
        // Ready means this device installed the current epoch key, as on desktop. Key
        // delivery follows admission, so until it arrives the join page keeps claiming and
        // each claim tries to receive it again; the admission itself is never undone.
        const reader = crypto.randomUUID();
        let opened = false,
          ready = false;
        try {
          const status = await runtime.open(id, undefined, accountId, reader);
          opened = true;
          check(accountId);
          if (status.hasCurrentKey) {
            ready = true;
          } else {
            const receive = personalRuntimeReceiveKeys(runtime);
            ready = receive
              ? (await receive(id)).hasCurrentKey
              : (await runtime.refresh(id, { keyMode: 'receive' })).hasCurrentKey;
          }
        } catch (error) {
          if (opened) await runtime.close(id, accountId, reader).catch(() => {});
          throw error;
        }
        if (ready || entry.retired || identity() !== accountId) {
          if (opened) await runtime.close(id, accountId, reader);
        } else {
          admittedJoins.set(id, { accountId, requestId, reader, entry, runtime });
        }
        check(accountId);
        if (entry.retired) throw fail('closed');
        return { ready, state: 'committed' };
      },
      cancelPersonalJoin: async (id, pairingId) => {
        const { runtime, accountId, entry } = await get(id);
        const value = await runtime.cancelPersonalJoin!(id, pairingId);
        check(accountId);
        if (entry.retired) throw fail('closed');
        await execute(options.pins.finish(accountId, entry.offer, 'cancelled'));
        check(accountId);
        return value;
      },
    };
    if (options.accountPairing) {
      let pairing: E2eeAccountPairingRuntime | undefined;
      let pairingAccount: string | undefined;
      const accountPairing = (): E2eeAccountPairingRuntime => {
        const owner = identity();
        if (!owner) throw fail('scope-mismatch');
        if (pairing && pairingAccount === owner) return pairing;
        pairingAccount = owner;
        const configured = options.accountPairing!;
        /**
         * Every cloud port the pairing workflow awaits, bounded on the Effect clock. The
         * workflow runs one operation at a time, so one unanswered socket would otherwise
         * hold every later request, poll, approval and cancel of this session. A timeout is
         * a retryable failure, never access loss; a retried append is settled from the
         * ledger, never signed again.
         */
        const bounded = <A>(work: () => Promise<A>) =>
          Effect.tryPromise({ try: work, catch: (error) => error }).pipe(
            Effect.timeoutOrElse({
              duration: configured.requestTimeoutMs ?? 30_000,
              orElse: () => Effect.fail(new Error('e2ee_pairing_relay_failed')),
            })
          );
        /** This pass's ready workspaces; the shared approver reads them synchronously. */
        let approverHints: AccountPairingWorkspaceHint[] = [];
        /** Current requester pass's workspace hints; shared by the single portable requester
         * instance so verified ledger prefixes persist across identity() and accept(). */
        let requesterHints: readonly AccountPairingWorkspaceHint[] = [];
        let cachingRequesterHints = false;
        let activeRequesterHints: readonly AccountPairingWorkspaceHint[] | undefined;
        const requesterHintsLock = Semaphore.makeUnsafe(1);
        const withRequesterHintsScope = <A, E>(work: Effect.Effect<A, E>) =>
          requesterHintsLock.withPermits(1)(
            Effect.acquireUseRelease(
              Effect.sync(() => {
                cachingRequesterHints = true;
                activeRequesterHints = undefined;
              }),
              () => work,
              () =>
                Effect.sync(() => {
                  cachingRequesterHints = false;
                  activeRequesterHints = undefined;
                })
            )
          );
        const readRequesterHints = Effect.fnUntraced(function* () {
          if (!configured.requester) return [] as readonly AccountPairingWorkspaceHint[];
          if (cachingRequesterHints && activeRequesterHints !== undefined) {
            check(owner);
            return activeRequesterHints;
          }
          const hints = yield* bounded(configured.requester.workspaces);
          check(owner);
          if (cachingRequesterHints) activeRequesterHints = hints;
          return hints;
        });
        /** Display names from the account's workspace list. Best effort and bounded: a
         * name never decides which workspaces are offered. */
        const listedNames = () =>
          configured.requester
            ? bounded(configured.requester.workspaces).pipe(
                Effect.map((hints) => new Map(hints.map((hint) => [hint.workspaceId, hint.name]))),
                Effect.timeoutOrElse({
                  duration: 5_000,
                  orElse: () => Effect.succeed(new Map<string, string>()),
                }),
                Effect.orElseSucceed(() => new Map<string, string>())
              )
            : Effect.succeed(new Map<string, string>());
        // The shared portable approver owns signing, append/settle, invitation and the
        // background key delivery to the admitted device; this composition only selects
        // ready workspaces and adapts their purpose-limited approval sessions.
        const approver = makePortableAccountPairingApprover({
          workspaces: () => approverHints,
          session: (workspaceId) =>
            Effect.tryPromise({
              try: async (): Promise<AccountPairingApproverSession | null> => {
                const sessionOwner = identity();
                if (!sessionOwner) return null;
                const pin = await execute(options.pins.read(sessionOwner, workspaceId));
                if (!pin || pin.phase !== 'ready') return null;
                // A ready workspace not yet opened in this process opens on demand, as on
                // the desktop. One that cannot open now is left out, never the whole list;
                // an exact access loss has already retired its pin on the way.
                const opened = await approvalSession(workspaceId).catch(() => null);
                if (!opened || opened.accountId !== sessionOwner) {
                  if (opened) await opened.approval.release().catch(() => {});
                  return null;
                }
                const { entry: record, approval } = opened;
                // The account may have changed while the lookup awaited: never hand out
                // a session for a record whose owner is no longer signed in. The shared
                // approver also ends a delivery whose session device changed.
                if (identity() !== sessionOwner || record.retired) {
                  await approval.release().catch(() => {});
                  return null;
                }
                // Causes keep their codes: the workflow classifies refusals by them.
                const promise = <A>(work: () => Promise<A>) =>
                  Effect.tryPromise({ try: work, catch: (cause) => cause });
                return {
                  binding: {
                    device: { toBytes: () => fromHex(approval.device) },
                    deviceId: { toBytes: () => fromHex(approval.deviceId) },
                  },
                  accountApproval: {
                    sign: (row) => promise(() => approval.sign(row)),
                    settle: (bytes, refresh) => promise(() => approval.settle(bytes, refresh)),
                    ...(approval.original
                      ? {
                          original: (row: { possessionEvidence: Uint8Array }) =>
                            promise(() => approval.original!(row)),
                        }
                      : {}),
                    ...(approval.checkpoint
                      ? { checkpoint: () => promise(() => approval.checkpoint!()) }
                      : {}),
                    ...(approval.ingest
                      ? {
                          ingest: (page: E2eeWorkspaceHistoryPage) =>
                            promise(() => approval.ingest!(page)),
                        }
                      : {}),
                    ...(approval.prepareDelivery
                      ? {
                          prepareDelivery: (recipient: string) =>
                            promise(() => approval.prepareDelivery!(recipient)),
                        }
                      : {}),
                    access: () => promise(() => approval.access()),
                  },
                  refresh: () => promise(() => approval.refresh()),
                  keyRound: (mode) => promise(() => approval.keyRound(mode)),
                  // Ends this holder's use; the runtime closes a reader it opened.
                  release: () => promise(() => approval.release()),
                  keyDeliveryEvidence: (device) =>
                    promise(() => approval.keyDeliveryEvidence(device)),
                };
              },
              catch: (cause) => cause,
            }),
          appendRecord: (request) => bounded(() => configured.appendRecord(request)),
          ...(configured.historyBatch
            ? {
                historyBatch: (items: E2eeWorkspaceHistoryRequest[]) =>
                  bounded(() => configured.historyBatch!(items)),
              }
            : {}),
          ...(configured.appendRecordsBatch
            ? {
                appendRecordsBatch: (items: E2eeAppendRecordRequest[]) =>
                  bounded(() => configured.appendRecordsBatch!(items)),
              }
            : {}),
          ...(configured.onKeyDelivery ? { onKeyDelivery: configured.onKeyDelivery } : {}),
          ...(configured.keyDeliveryRetry ? { keyDeliveryRetry: configured.keyDeliveryRetry } : {}),
        });
        const localRequesterCredential = (workspaceId: string) =>
          Effect.gen(function* () {
            const pin = yield* options.pins.read(owner, workspaceId);
            if (
              !pin ||
              // A confirmed loss: that credential reads nothing more here.
              (pin.lost && pin.phase === 'cancelled') ||
              (pin.phase !== 'ready' && pin.phase !== 'pending' && pin.phase !== 'cancelled')
            )
              return undefined;
            const opened = yield* Effect.tryPromise({
              try: () => get(workspaceId),
              catch: (error) => (error instanceof PersonalHostError ? error : fail('storage')),
            }).pipe(
              Effect.catch((error) =>
                pin.phase !== 'ready' &&
                (error.code === 'identity-lost' || error.code === 'corrupt')
                  ? Effect.succeed(undefined)
                  : Effect.fail(error)
              )
            );
            if (!opened) return undefined;
            const requester = personalRuntimeAccountRequester(opened.runtime);
            if (!requester?.deviceCredential) return undefined;
            return (
              (yield* requester.deviceCredential().pipe(
                Effect.catch((error) => {
                  const code =
                    error && typeof error === 'object' && 'code' in error
                      ? (error as { code: unknown }).code
                      : null;
                  return pin.phase !== 'ready' && (code === 'identity-lost' || code === 'corrupt')
                    ? Effect.succeed(null)
                    : Effect.fail(error);
                })
              )) ?? undefined
            );
          });
        const portableRequester = configured.requester
          ? makePortableAccountPairingRequester({
              accountId: owner,
              workspaces: () => requesterHints,
              history: (request, opts) =>
                Effect.flatMap(
                  request.credential
                    ? Effect.succeed(request.credential)
                    : opts?.useDeviceCredential === false
                      ? Effect.succeed(undefined)
                      : localRequesterCredential(request.workspaceId),
                  (credential) =>
                    bounded(() =>
                      configured.requester!.history(
                        credential ? { ...request, credential } : request
                      )
                    )
                ),
              ...(configured.requester.historyBatch
                ? {
                    historyBatch: (items: E2eeWorkspaceHistoryRequest[]) =>
                      bounded(() => configured.requester!.historyBatch!(items)),
                  }
                : {}),
              ...(configured.requester.joinSource
                ? {
                    joinSource: (workspaceId: string, genesis: Bytes.GenesisHash, opts) => {
                      if (opts?.useDeviceCredential === false) {
                        return configured.requester!.joinSource!(
                          owner,
                          workspaceId,
                          genesis,
                          undefined
                        );
                      }
                      const resolveCredential = () =>
                        localRequesterCredential(workspaceId).pipe(
                          Effect.mapError((cause) =>
                            cause instanceof LedgerLogError ? cause : new LedgerLogError({ cause })
                          )
                        );
                      return {
                        readRecords: (fromIndex, limit) =>
                          Effect.flatMap(resolveCredential(), (credential) =>
                            configured.requester!.joinSource!(
                              owner,
                              workspaceId,
                              genesis,
                              credential
                            ).readRecords(fromIndex, limit)
                          ),
                        readSnapshot: (stateDigest, budget) =>
                          Effect.flatMap(resolveCredential(), (credential) =>
                            configured.requester!.joinSource!(
                              owner,
                              workspaceId,
                              genesis,
                              credential
                            ).readSnapshot(stateDigest, budget)
                          ),
                      } satisfies LedgerJoinSource['Service'];
                    },
                  }
                : {}),
              host: (workspaceId, suppliedHint) =>
                Effect.gen(function* () {
                  const hint =
                    requesterHints.find((row) => row.workspaceId === workspaceId) ?? suppliedHint;
                  if (!hint) return null;
                  const previous = yield* options.pins.read(owner, workspaceId);
                  check(owner);
                  if (previous?.phase === 'ready') return null;
                  const target = async (pin?: {
                    genesisRecordHex: string;
                    membershipId: string;
                  }) => {
                    const opened = await get(workspaceId, {
                      kind: 'reconcile-pin',
                      source: pin
                        ? accountPairingOffer(
                            {
                              workspaceId,
                              genesis: Result.getOrThrow(
                                Bytes.genesisHash(fromHex(hint.genesisHash))
                              ),
                            },
                            pin
                          )
                        : undefined,
                    });
                    const requester = personalRuntimeAccountRequester(opened.runtime);
                    if (!requester) throw fail('unsupported');
                    return { ...opened, requester };
                  };
                  const call = <A>(work: () => Promise<A>) =>
                    Effect.tryPromise({ try: work, catch: (error) => error });
                  const accept = async (
                    input: { genesisRecordHex: string; membershipId: string },
                    action: (host: AccountPairingIdentityHost) => Effect.Effect<void, unknown>
                  ) => {
                    const opened = await target(input);
                    await execute(action(opened.requester));
                    check(owner);
                  };
                  return {
                    workspaceId,
                    genesisHash: hint.genesisHash,
                    deviceCredential: () =>
                      Effect.map(localRequesterCredential(workspaceId), (cred) => cred ?? null),
                    pendingPersonalJoin: () => Effect.succeed(null),
                    prepareAccountIdentity: (pin) =>
                      call(async () =>
                        execute((await target(pin)).requester.prepareAccountIdentity(pin))
                      ),
                    acceptAccountHistory: (input) =>
                      call(() => accept(input, (host) => host.acceptAccountHistory(input))),
                    acceptAccountCheckpoint: (input) =>
                      call(() =>
                        accept(input, (host) =>
                          host.acceptAccountCheckpoint
                            ? host.acceptAccountCheckpoint(input)
                            : Effect.fail(fail('unsupported'))
                        )
                      ),
                    activate: (preview) =>
                      call(async () => {
                        const opened = await target();
                        const state = await opened.runtime.open(workspaceId, undefined, owner);
                        try {
                          if (opened.runtime.activateAccountPairing)
                            await opened.runtime.activateAccountPairing(workspaceId, preview);
                          else await opened.runtime.refresh(workspaceId, { keyMode: 'receive' });
                          check(owner);
                          await execute(options.pins.finish(owner, opened.entry.offer, 'ready'));
                        } finally {
                          await opened.runtime.close(workspaceId, owner, state.readerOwner);
                        }
                      }),
                  } satisfies AccountPairingIdentityHost;
                }),
            })
          : undefined;
        const effects = makeAccountPairing({
          store: configured.store(owner),
          account: owner,
          get deviceName() {
            return (
              (configured.deviceLabel
                ? configured.deviceLabel()
                : browserDeviceLabel(globalThis.navigator)) ?? configured.deviceName
            );
          },
          relay: configured.relay,
          // Every workspace this account is ready in on this device, opened or not.
          approverWorkspaces: (filter?: {
            readonly geneses?: ReadonlySet<string>;
            readonly workspaceIds?: ReadonlySet<string>;
          }) =>
            Effect.gen(function* () {
              const allPins = yield* options.pins.listReady(owner);
              const pins = filter
                ? allPins.filter(
                    ({ offer }) =>
                      (!filter.workspaceIds || filter.workspaceIds.has(offer.workspaceId)) &&
                      (!filter.geneses || filter.geneses.has(offer.genesisHash.toLowerCase()))
                  )
                : allPins;
              if (pins.length === 0) {
                check(owner);
                approverHints = [];
                return [];
              }
              const names = yield* listedNames();
              check(owner);
              approverHints = pins.map(({ offer }) => ({
                workspaceId: offer.workspaceId,
                name:
                  names.get(offer.workspaceId) ??
                  configured.workspaceName?.(offer.workspaceId) ??
                  offer.workspaceId,
                genesisHash: offer.genesisHash,
              }));
              return yield* approver(filter);
            }),
          requesterWorkspaces: portableRequester
            ? Effect.fnUntraced(function* (hints, filter) {
                // A retained request already fixes the workspace/genesis set. Its
                // verified identity prefixes belong to this account's live workflow.
                const missingGenesis =
                  filter?.geneses !== undefined &&
                  [...filter.geneses].some(
                    (g) => !requesterHints.some((row) => row.genesisHash.toLowerCase() === g)
                  );
                if (!filter?.geneses || requesterHints.length === 0 || missingGenesis)
                  requesterHints = yield* readRequesterHints();
                return yield* portableRequester(hints, filter);
              })
            : () => Effect.succeed([]),
        });
        const runPairing = <A>(work: Effect.Effect<A, unknown>) =>
          execute(Effect.exit(work)).then(unwrap);
        /** The workflow scopes a request by workspace ID only; a named workspace must be
         * the account's own (same ID and genesis) before anything is journaled or sent. */
        const scopedRequest = Effect.fnUntraced(function* (
          input: Parameters<NonNullable<E2eeAccountPairingRuntime['requestAccountPairing']>>[0]
        ) {
          const { workspace, ...options } = input ?? {};
          if (workspace) {
            const hints = yield* readRequesterHints();
            const hint = hints.find((row) => row.workspaceId === workspace.workspaceId);
            if (!hint) return yield* Effect.fail(pairingFail('invalid-input'));
            if (hint.genesisHash !== workspace.genesisHash)
              return yield* Effect.fail(pairingFail('pairing-tampered'));
          }
          return yield* effects.requestAccountPairing({
            ...options,
            ...(workspace ? { workspaceId: workspace.workspaceId } : {}),
          });
        });
        pairing = {
          requestAccountPairing: (input) =>
            runPairing(withRequesterHintsScope(scopedRequest(input))),
          accountPairingRequest: () =>
            runPairing(withRequesterHintsScope(effects.accountPairingRequest())),
          cancelAccountPairing: (input) => runPairing(effects.cancelAccountPairing(input)),
          accountPairingCode: () => runPairing(effects.accountPairingCode()),
          inspectAccountPairing: (code) => runPairing(effects.inspectAccountPairing(code)),
          approveAccountPairing: (input) => runPairing(effects.approveAccountPairing(input)),
          declineAccountPairing: (input) => runPairing(effects.declineAccountPairing(input)),
        };
        return pairing;
      };
      const currentPairing = () => accountPairing();
      // A host without requester ports cannot request pairing; it shows no such surface.
      if (options.accountPairing.requester) {
        facade.requestAccountPairing = (input) => currentPairing().requestAccountPairing!(input);
        facade.accountPairingRequest = () => currentPairing().accountPairingRequest!();
        facade.cancelAccountPairing = (input) => currentPairing().cancelAccountPairing!(input);
      }
      facade.accountPairingCode = () => currentPairing().accountPairingCode!();
      facade.inspectAccountPairing = (code) => currentPairing().inspectAccountPairing!(code);
      facade.approveAccountPairing = (input) => currentPairing().approveAccountPairing!(input);
      facade.declineAccountPairing = (input) => currentPairing().declineAccountPairing!(input);
    }
    if (options.iroh) {
      // Route selection keys on these methods; a failure means "use Streams RPC".
      facade.irohPath = (id, target) =>
        call(id, 'irohPath', [id, target]).catch(() => 'none' as const);
      facade.irohReady = (id, target) =>
        execute(liveAccount())
          .then(() => call(id, 'irohReady', [id, target]))
          .catch(() => false);
      facade.irohCall = async (id, target, envelope, timeoutMs) => {
        await execute(liveAccount());
        return call(id, 'irohCall', [id, target, envelope, timeoutMs]);
      };
    }
    const withTemporaryReader = async <A>(
      workspaceId: string,
      work: (
        commands: PersonalRuntimeRecovery,
        runtime: E2eeWorkspaceRuntime
      ) => Effect.Effect<A, unknown>
    ) => {
      const opened = await get(workspaceId);
      const commands = personalRuntimeRecovery(opened.runtime);
      if (!commands) throw fail('unsupported');
      const reader = crypto.randomUUID();
      try {
        await opened.runtime.open(workspaceId, undefined, opened.accountId, reader);
        check(opened.accountId);
        if (opened.entry.retired) throw fail('closed');
        const result = await execute(work(commands, opened.runtime));
        check(opened.accountId);
        if (opened.entry.retired) throw fail('closed');
        return result;
      } finally {
        await opened.runtime.close(workspaceId, opened.accountId, reader);
      }
    };
    recoveries.set(facade, {
      restore: async (workspaceId, offer, input) => {
        const opened = await get(workspaceId, { kind: 'reconcile-pin', source: offer });
        const commands = personalRuntimeRecovery(opened.runtime);
        if (!commands) throw fail('unsupported');
        const result = await execute(commands.restore(input)).catch((error: unknown) =>
          project(opened.entry, opened.accountId, error, true)
        );
        check(opened.accountId);
        if (opened.entry.retired) throw fail('closed');
        if (result.outcome === 'Committed') {
          await execute(options.pins.finish(opened.accountId, result.offer, 'ready'));
          check(opened.accountId);
          if (opened.entry.retired) throw fail('closed');
        }
        return result;
      },
      setup: (workspaceId, input) =>
        withTemporaryReader(workspaceId, (commands) =>
          commands.setup({ ...input, skipInitialRefresh: true })
        ),
      revokeOtherRecoveryDevices: (workspaceId, input) =>
        withTemporaryReader(workspaceId, (commands) =>
          commands.revokeOtherRecoveryDevices({ ...input, skipInitialRefresh: true })
        ),
      abandonRecovery: (workspaceId, input) =>
        withTemporaryReader(workspaceId, (commands) =>
          commands.abandonRecovery({ ...input, skipInitialRefresh: true })
        ),
      ledgerDevices: (workspaceId) =>
        withTemporaryReader(workspaceId, (_commands, runtime) =>
          Effect.map(
            Effect.tryPromise(() => runtime.managementState!(workspaceId)),
            (state) => state.devices
          )
        ),
    });
    facades.set(session, facade);
    return facade;
  };
  return {
    createRuntime,
    /** Application recovery waits only already-retired roots; a failed drain remains fenced. */
    awaitRetirements: async () => {
      for (const entry of [...all].filter((value) => value.retired)) {
        try {
          await retire(entry);
        } catch (error) {
          if (!entry.recovery) throw error;
          await entry.recovery;
        }
      }
    },
    close: async () => {
      closed = true;
      for (const publish of accountWaiters) publish();
      for (const stop of subscriptions.values()) stop();
      subscriptions.clear();
      try {
        await Promise.all([...all].map(retire));
        await Promise.all(erasures.values());
      } finally {
        options.pins.close?.();
      }
    },
  };
}
