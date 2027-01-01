import { makeRemoteMachinePairing } from './remote-machine';
import { privateSessions, type PrivateRoom } from './private-sessions';
import { makePersonalKeyMaintenance, type PersonalKeyRoundMode } from './maintenance';
import {
  Cause,
  Clock,
  Context,
  Effect,
  Exit,
  Fiber,
  FiberSet,
  Layer,
  Scope,
  Semaphore,
  Schedule,
  Result,
} from 'effect';
import {
  PrivateSessions as P,
  abandonWorkspaceRecovery,
  makeWorkspaceRecovery,
  InstalledEpochHistory,
  InstalledEpochKeys,
  KeyReceiver,
  KeyRepair,
  KeyDistributor,
  EpochPublisher,
  LedgerSubmission,
  VerifiedLedger,
  WorkspaceControl,
} from '@lody/e2ee-core';
import {
  epochHistoryPacket,
  getCommittedEpochStagingKey,
  requireLedgerContinuation,
  decodeRecord,
  hashRecordBytes,
  hasVerifiedRecordHash,
  hasVerifiedTip,
  historicalDeviceIdentity,
  checkLedgerCommand,
  isCheckpointPosition,
  prepareLedgerCommand,
  signLedgerRecord,
  deviceIdOf,
  evidenceKeyBundle,
  possessionDigestOf,
  verifyDeviceEvidence,
  signExecutionIntent,
  signForkClaimResolution,
  verifyDeviceCredentialBinding,
  type LedgerCommand,
  type DeviceIdHex,
  Bytes,
  deviceByTransportKey,
  deviceIdHex,
  transportKeyHex,
} from '@lody/e2ee-core/protocol';
import { VerifiedLedgerError } from '@lody/e2ee-core';
import { originalAccountAdmission } from './account-pairing';
import {
  makeStreamsUpdateBinding,
  makeRealtimeContentBinding,
} from '@lody/e2ee-core/adapters/loro-streams';
import { clientKeyProtectors } from '@lody/e2ee-core/adapters/browser-custody';
import { makeE2eeRpcClient } from '@lody/loro-streams-rpc/e2ee-client';
import {
  ClientInstallationStore,
  ClientKeyCustody,
  ClientRpcOriginalStore,
  DeviceIdentity,
  WorkspaceScope,
  LedgerSync,
  LedgerLog,
  LedgerFeedStore,
  LedgerPinStore,
  LedgerFeedInvalidation,
  SubmissionJournal,
  LedgerViewSource,
  LedgerViewSourceError,
  LedgerLogError,
  InstalledKeyStore,
  ReceiveJournal,
  RepairJournal,
  DistributionJournal,
  DeliveryOutbox,
  EpochCandidateStore,
  KeyMailbox,
  EpochStagingStore,
  EpochPublicationSource,
} from '@lody/e2ee-core/services';
import {
  acquirePersonalCustody,
  openPreparedIdentity,
  sameBinding,
  type PreparedPersonalIdentity,
} from './installation';
import { PersonalHostPlatform, PersonalMachineSharing, type PersonalApproval } from './platform';
import { boundedBy } from './deadline';
import { assertPersonalAdmission, captureHistoryPages } from './admission';
import { accountPairingMailboxPreview } from './account-requester';
import type { E2eeAccountPairingMailboxPreview } from '@lody/cloud-api';
import type { E2eeWorkspaceHistoryPage } from '@lody/cloud-api';
import { fail } from './errors';
import {
  retryDisplacedOriginal,
  type PersonalRecoveryAbandonInput,
  type PersonalRecoverySetupInput,
} from './recovery-restore';
import { fromHex, toHex } from './bytes';
// The subpath, never the package index: this host runs in browsers.
import {
  encodeE2eeIntentRecord,
  permissionResponseSubject,
  scheduleDeclarationSubject,
} from '@lody/shared/e2ee-execution-intent';
import type { ScheduleDocument } from '@lody/shared';
import {
  decodeMemberKeyPackage,
  memberAdmissionBlocked,
  memberOfferCheckpoint,
  signMemberOffer,
} from './member';
import { irohTargetDevice, makePersonalIrohRoute } from './iroh-route';
import type { PersonalIrohEndpoint } from './platform';

/** How far ahead of the verified epoch an unverified content frame may point and still
 * count as ledger lag (Streams faster than the ledger feed) rather than forgery. Desktop
 * applies the same bound. */
const LEDGER_LOOKAHEAD_EPOCHS = 4;
type TurnSyncCell = {
  current: { readonly length: number; readonly head: Bytes.RecordHash } | null;
};
const TurnSyncRef = Context.Reference<TurnSyncCell | null>('@lody/e2ee-client/TurnSyncRef', {
  defaultValue: () => null,
});
type ReadCycleCell = {
  installationChecked: boolean;
  view: import('@lody/e2ee-core').LedgerView | null;
  version: number;
};
const ReadCycleRef = Context.Reference<ReadCycleCell | null>('@lody/e2ee-client/ReadCycleRef', {
  defaultValue: () => null,
});
function makeSessionReadCycle() {
  let version = 0;
  let onInvalidate: (() => void) | undefined;
  let lastHead: Bytes.RecordHash | null = null;
  let lastLength = -1;
  const invalidate = () => {
    version++;
    onInvalidate?.();
  };
  return {
    version: () => version,
    invalidate,
    bindKeyInvalidation: (fn: () => void) => {
      onInvalidate = fn;
    },
    noteFeedState: (state: import('@lody/e2ee-core').LedgerFeedState) => {
      if (
        lastLength !== -1 &&
        (state.view.length !== lastLength || !lastHead || !state.view.head.equals(lastHead))
      ) {
        invalidate();
      }
      lastLength = state.view.length;
      lastHead = state.view.head;
      return state;
    },
    run: <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.suspend(() =>
        Effect.provideService(effect, ReadCycleRef, {
          installationChecked: false,
          view: null,
          version,
        })
      ),
    untilStable: <A, E>(
      first: () => Effect.Effect<A, E>,
      recheck: () => Effect.Effect<A, E>,
      onConflict: () => E
    ): Effect.Effect<A, E> =>
      Effect.gen(function* () {
        const before = version;
        const initial = yield* first();
        if (version === before) return initial;
        for (let attempt = 0; ; attempt++) {
          const stable = version;
          const next = yield* recheck();
          if (version === stable) return next;
          if (attempt >= 15) return yield* Effect.fail(onConflict());
        }
      }),
  };
}
export interface OpenPersonalSessionOptions {
  readonly recovered?: readonly (readonly [number, Bytes.EpochKey])[];
  readonly requiredTip?: import('@lody/e2ee-core').LedgerTip;
  readonly preopened?: {
    readonly identity: Effect.Success<ReturnType<typeof openPreparedIdentity>>;
    readonly scope: Scope.Closeable;
  };
}
/** Private composition. Product callers receive narrow operations, never signer/credential/core services. */
export const openPersonalSession = Effect.fnUntraced(function* (
  prepared: PreparedPersonalIdentity,
  approval: PersonalApproval,
  options: OpenPersonalSessionOptions = {}
) {
  const recovered = options.recovered ?? [];
  const preopened = options.preopened;
  const platform = yield* PersonalHostPlatform,
    installation = yield* ClientInstallationStore;
  const parent = yield* Scope.Scope;
  const owner = yield* Scope.fork(parent),
    operationsScope = yield* Scope.fork(parent);
  let closed = false;
  const readCycle = makeSessionReadCycle();
  let clearDocuments: (() => void) | undefined;
  const close = yield* Effect.cached(
    Effect.uninterruptible(
      Effect.gen(function* () {
        closed = true;
        readCycle.invalidate();
        clearDocuments?.();
        const exits = [
          yield* Effect.exit(Scope.close(operationsScope, Exit.void)),
          yield* Effect.exit(Scope.close(owner, Exit.void)),
          ...(preopened ? [yield* Effect.exit(Scope.close(preopened.scope, Exit.void))] : []),
        ];
        const reasons = exits.flatMap((e) => (Exit.isFailure(e) ? e.cause.reasons : []));
        if (reasons.length) yield* Effect.failCause(Cause.fromReasons(reasons));
      })
    )
  );
  yield* Effect.addFinalizer(() => close.pipe(Effect.orDie));
  const guard = Effect.gen(function* () {
    if (closed) {
      readCycle.invalidate();
      return yield* fail('closed');
    }
    const cell = yield* ReadCycleRef;
    if (cell && cell.installationChecked && cell.version === readCycle.version()) return undefined;
    const current = yield* installation.read();
    if (!current || current.phase !== 'ready' || !sameBinding(current.binding, prepared.binding)) {
      readCycle.invalidate();
      return yield* fail('identity-lost');
    }
    if (cell && cell.version === readCycle.version()) cell.installationChecked = true;
    return undefined;
  });
  const work = Effect.gen(function* () {
    yield* guard;
    const { custody } = yield* acquirePersonalCustody(prepared);
    const { device, ledgerSigner, credential, request } = preopened
      ? preopened.identity
      : yield* openPreparedIdentity(prepared, custody);
    const selfDeviceId = Result.getOrThrow(Bytes.deviceId(ledgerSigner.deviceId)),
      selfDevice = deviceIdHex(selfDeviceId);
    yield* Effect.fromResult(assertPersonalAdmission(prepared.binding, request, approval.view));
    const identity = Layer.merge(
      Layer.succeed(DeviceIdentity, {
        signer: device,
        ledgerSigner,
        encryptionKeyPair: device.encryption,
      }),
      Layer.succeed(WorkspaceScope, { genesis: prepared.binding.genesis })
    );
    const rawControl = yield* Layer.build(
      platform
        .control(prepared.binding, credential, approval)
        .pipe(
          Layer.provide(Layer.succeed(LedgerFeedInvalidation, { invalidate: readCycle.invalidate }))
        )
    );
    // Keep only owned ports: an adapter cannot replace the host's signer or verifier through an extra Layer output.
    const rawSync = Context.get(rawControl, LedgerSync),
      rawLog = Context.get(rawControl, LedgerLog);
    const sync = Object.freeze({
      current: () => rawSync.current().pipe(Effect.map(readCycle.noteFeedState)),
      ingest: rawSync.ingest
        ? (
            page: Parameters<NonNullable<typeof rawSync.ingest>>[0],
            checkpoint: Parameters<NonNullable<typeof rawSync.ingest>>[1]
          ) => rawSync.ingest!(page, checkpoint).pipe(Effect.map(readCycle.noteFeedState))
        : undefined,
      refresh: () =>
        Effect.gen(function* () {
          const cell = yield* TurnSyncRef;
          if (cell?.current) {
            const local = yield* Effect.result(rawSync.current());
            if (
              Result.isSuccess(local) &&
              local.success.view.length === cell.current.length &&
              local.success.view.head.equals(cell.current.head)
            )
              return readCycle.noteFeedState(local.success);
            cell.current = null;
          }
          const refreshed = readCycle.noteFeedState(yield* rawSync.refresh());
          if (cell) cell.current = { length: refreshed.view.length, head: refreshed.view.head };
          return refreshed;
        }),
    });
    const log = Object.freeze({
      read: rawLog.read.bind(rawLog),
      readFrom: rawLog.readFrom?.bind(rawLog),
      appendCas: rawLog.appendCas.bind(rawLog),
    });
    const refreshCheckpoint = (value: { checkpoint: import('@lody/e2ee-core').LedgerTip }) =>
      Effect.gen(function* () {
        const cell = yield* TurnSyncRef;
        const local = yield* rawSync.current();
        if (
          local.view.length !== value.checkpoint.length ||
          !local.view.head.equals(value.checkpoint.head)
        ) {
          if (cell) cell.current = null;
          yield* sync.refresh();
        } else if (cell) {
          cell.current = { length: local.view.length, head: local.view.head };
        }
      });
    const controlPorts = Layer.succeedContext(
      Context.pick(
        LedgerSync,
        LedgerLog,
        LedgerPinStore,
        LedgerFeedStore,
        SubmissionJournal
      )(rawControl).pipe(
        Context.add(LedgerSync, sync),
        Context.add(LedgerLog, {
          appendCas: (anchor, point, record, evidence) =>
            Effect.gen(function* () {
              const cell = yield* TurnSyncRef;
              if (cell) cell.current = null;
              yield* log.appendCas(anchor, point, record, evidence);
              if (cell) {
                const local = yield* Effect.result(rawSync.current());
                if (Result.isSuccess(local) && local.success.view.length > point.length)
                  cell.current = {
                    length: local.success.view.length,
                    head: local.success.view.head,
                  };
              }
            }),
          ...(log.readFrom
            ? {
                readFrom: (anchor: Bytes.GenesisHash, base: import('@lody/e2ee-core').LedgerView) =>
                  Effect.gen(function* () {
                    const cell = yield* TurnSyncRef;
                    if (
                      cell?.current &&
                      cell.current.length === base.length &&
                      cell.current.head.equals(base.head)
                    ) {
                      const local = yield* Effect.result(rawSync.current());
                      if (
                        Result.isSuccess(local) &&
                        local.success.view.length === base.length &&
                        local.success.view.head.equals(base.head)
                      )
                        return {
                          records: [],
                          checkpoint: { head: base.head, length: base.length },
                        };
                      cell.current = null;
                    }
                    const value = yield* log.readFrom!(anchor, base);
                    yield* refreshCheckpoint(value);
                    return value;
                  }).pipe(
                    Effect.mapError((cause) =>
                      cause instanceof LedgerLogError ? cause : new LedgerLogError({ cause })
                    )
                  ),
              }
            : {}),
          read: (anchor) =>
            log.read(anchor).pipe(
              Effect.tap(refreshCheckpoint),
              Effect.mapError((cause) =>
                cause instanceof LedgerLogError ? cause : new LedgerLogError({ cause })
              )
            ),
        })
      )
    );
    const source = Layer.succeed(LedgerViewSource, {
      current: () =>
        sync.current().pipe(
          Effect.map((s) => s.view),
          Effect.mapError((cause) => new LedgerViewSourceError({ cause }))
        ),
    });
    const controlLayer = WorkspaceControl.layer.pipe(
      Layer.provideMerge(LedgerSubmission.layer.pipe(Layer.provideMerge(VerifiedLedger.layer))),
      Layer.provideMerge(Layer.mergeAll(identity, controlPorts, source))
    );
    const controlServices = yield* Layer.build(controlLayer);
    const rawVerified = Context.get(controlServices, VerifiedLedger),
      control = Context.get(controlServices, WorkspaceControl);
    const verified: VerifiedLedger['Service'] = VerifiedLedger.of({
      ...rawVerified,
      current: () =>
        Effect.gen(function* () {
          const cell = yield* ReadCycleRef;
          if (cell && cell.view && cell.version === readCycle.version()) return cell.view;
          const view = yield* rawVerified.current();
          if (cell && cell.version === readCycle.version()) cell.view = view;
          return view;
        }),
    });
    const readLedgerView = (
      source: () => Effect.Effect<import('@lody/e2ee-core').LedgerView, unknown>
    ) =>
      Effect.gen(function* () {
        const view = yield* source().pipe(
          // formats-v1 §4.5 authorization halt: the product shows "Update Lody".
          Effect.mapError((error) =>
            error instanceof VerifiedLedgerError && error.reason === 'upgrade-required'
              ? fail('upgrade-required', error)
              : error
          )
        );
        yield* Effect.fromResult(requireLedgerContinuation(approval.view, view));
        yield* guard;
        return view;
      });
    const ledger = Effect.fnUntraced(function* () {
      yield* guard;
      return yield* readCycle.untilStable(
        () => readLedgerView(() => verified.current()),
        () => readLedgerView(() => rawVerified.current()),
        () => fail('conflict')
      );
    });
    const admitted = Effect.fnUntraced(function* () {
      const view = yield* ledger();
      yield* Effect.fromResult(assertPersonalAdmission(prepared.binding, request, view)).pipe(
        Effect.tapError(() => Effect.sync(readCycle.invalidate))
      );
      return view;
    });
    const submission = Context.get(controlServices, LedgerSubmission);
    const ownRecord = (record: Uint8Array) =>
      Effect.gen(function* () {
        const parsed = yield* Effect.fromResult(decodeRecord(new Uint8Array(record)));
        if (parsed.body.type !== 'ordinary' || !parsed.body.signer.equals(selfDeviceId))
          return yield* fail('conflict');
        return undefined;
      });
    const ownSubmission = Effect.gen(function* () {
      const pending = yield* submission.pending();
      if (pending.record) yield* ownRecord(pending.record);
    });
    // Readable ledger precedes lazy acquisition of every key store/backend.
    let openedView = yield* ledger();
    if (options.requiredTip) {
      if (openedView.length < options.requiredTip.length) {
        yield* sync.refresh();
        openedView = yield* ledger();
      }
      if (!Result.getOrElse(hasVerifiedTip(openedView, options.requiredTip), () => false))
        return yield* fail('conflict');
      yield* Effect.fromResult(assertPersonalAdmission(prepared.binding, request, openedView));
    }
    const fibers = yield* Scope.provide(FiberSet.make(), operationsScope),
      serial = yield* Semaphore.make(1),
      recoverySerial = yield* Semaphore.make(1);
    // Every round held under the serial permit is bounded: a stalled remote call is
    // interrupted at its deadline and releases the permit, so later refreshes, key rounds
    // and management are never blocked behind it. Core keeps an interrupted write's
    // original journaled for its exact resume; nothing is re-signed or regenerated.
    const bounded = boundedBy(platform.deadlines);
    const serialRound = <A, E, R>(work: Effect.Effect<A, E, R>) =>
      serial.withPermit(bounded(Effect.provideService(work, TurnSyncRef, { current: null })));
    const run = <A, E>(effect: Effect.Effect<A, E>, dispose?: (value: A) => void) =>
      Effect.gen(function* () {
        yield* guard;
        const fiber = yield* FiberSet.run(
          fibers,
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              yield* restore(guard);
              const value = yield* restore(effect);
              const checked = yield* Effect.exit(guard);
              if (Exit.isFailure(checked)) {
                dispose?.(value);
                return yield* Effect.failCause(checked.cause);
              }
              return value;
            })
          )
        );
        return yield* Fiber.join(fiber);
      });
    const keyLayer = Layer.mergeAll(
      KeyRepair.layer,
      KeyDistributor.layer,
      EpochPublisher.layer,
      InstalledEpochHistory.layer
    ).pipe(Layer.provideMerge(KeyReceiver.layer), Layer.provideMerge(InstalledEpochKeys.layer));
    type Keys =
      | Layer.Success<typeof keyLayer>
      | EpochStagingStore
      | ReceiveJournal
      | DistributionJournal
      | EpochCandidateStore
      | KeyMailbox;
    let keyServices: Context.Context<Keys> | undefined;
    let maintenance: Effect.Success<ReturnType<typeof makePersonalKeyMaintenance>> | undefined;
    const keySerial = yield* Semaphore.make(1);
    const keys = () =>
      keyServices
        ? Effect.succeed(keyServices)
        : keySerial
            .withPermit(
              Effect.uninterruptibleMask((restore) =>
                Effect.gen(function* () {
                  yield* restore(admitted());
                  if (keyServices) return keyServices;
                  const child = yield* Scope.fork(owner);
                  const rawResult = yield* Effect.exit(
                    restore(
                      Scope.provide(
                        Layer.build(
                          platform
                            .keys(prepared.binding, credential)
                            .pipe(Layer.provide(Layer.succeedContext(controlServices)))
                        ),
                        child
                      )
                    )
                  );
                  if (Exit.isFailure(rawResult)) {
                    yield* Scope.close(child, rawResult);
                    return yield* Effect.failCause(rawResult.cause);
                  }
                  const rawPorts = rawResult.value;
                  const ports = Layer.succeedContext(
                    Context.pick(
                      InstalledKeyStore,
                      ReceiveJournal,
                      RepairJournal,
                      DistributionJournal,
                      DeliveryOutbox,
                      EpochCandidateStore,
                      KeyMailbox,
                      EpochStagingStore,
                      EpochPublicationSource
                    )(rawPorts)
                  );
                  const keyControlServices = Context.add(controlServices, VerifiedLedger, verified);
                  const all = keyLayer.pipe(
                    Layer.provideMerge(ports),
                    Layer.provideMerge(
                      clientKeyProtectors.pipe(
                        Layer.provide(Layer.succeed(ClientKeyCustody, custody))
                      )
                    ),
                    Layer.provide(Layer.succeedContext(keyControlServices))
                  );
                  const result = yield* Effect.exit(
                    restore(Scope.provide(Layer.build(all), child))
                  );
                  if (Exit.isFailure(result)) {
                    yield* Scope.close(child, result);
                    return yield* Effect.failCause(result.cause);
                  }
                  maintenance = yield* makePersonalKeyMaintenance().pipe(
                    Effect.provide(result.value)
                  );
                  const historyKeys = Context.get(result.value, InstalledEpochHistory);
                  readCycle.bindKeyInvalidation(() => historyKeys.invalidate());
                  keyServices = result.value;
                  return keyServices;
                })
              )
            )
            .pipe(Scope.provide(owner));
    const withKeys = <A, E>(use: (context: Context.Context<Keys>) => Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        const ctx = yield* keys();
        yield* admitted();
        const value = yield* use(ctx);
        yield* admitted();
        return value;
      });
    const receiveFromStaging = (
      ctx: Context.Context<Keys>,
      view: import('@lody/e2ee-core').LedgerView,
      epoch: number
    ) =>
      Effect.gen(function* () {
        if (epoch === 0) return undefined;
        const checked = yield* Effect.result(Context.get(ctx, InstalledEpochKeys).check(epoch));
        if (Result.isSuccess(checked)) return undefined;
        const located = getCommittedEpochStagingKey(view, epoch);
        if (Result.isFailure(located)) {
          if (view.verification === 'endorsed-snapshot') return undefined;
          return yield* located.failure;
        }
        // Staging availability must not gate the independent verified mailbox path.
        const group = yield* Context.get(ctx, EpochStagingStore)
          .readGroup(located.success)
          .pipe(Effect.catch(() => Effect.succeed(null)));
        if (group !== null && group.envelopes.some((row) => row.recipient === selfDevice))
          yield* Context.get(ctx, KeyReceiver).receiveStagedGroup(group);
        return undefined;
      });
    const receiveStep = (ctx: Context.Context<Keys>) =>
      Effect.gen(function* () {
        const view = yield* admitted(),
          epoch = view.inspectState().epoch.number;
        const receiver = Context.get(ctx, KeyReceiver);
        yield* receiveFromStaging(ctx, view, epoch);
        if (
          Result.isSuccess(yield* Effect.result(Context.get(ctx, InstalledEpochKeys).check(epoch)))
        )
          return { refreshRequired: false };
        yield* receiver.resume(100, null);
        const received = yield* receiver.fetchAndInstall(null, 100);
        return { refreshRequired: received.refreshRequired ?? false };
      });
    const confirmedDeliveredDevices = new Map<string, number>();
    const distributeTo = (
      ctx: Context.Context<Keys>,
      recipients?: readonly string[],
      epoch?: number
    ) =>
      Effect.gen(function* () {
        // Only this device's deliveries, as on the desktop: reconcile targets,
        // resume pending sends, acknowledge ended tasks. Receive and repair stay
        // with a full round; every task remains in the core distribution journal.
        const distributor = Context.get(ctx, KeyDistributor);
        yield* distributor.reconcileCurrentEpoch(100, null, recipients);
        yield* distributor.resumePendingDeliveries(100, null);
        const ended = yield* distributor.results(100, null);
        const delivered: string[] = [];
        for (const item of ended.items) {
          if (item.outcome === 'Observed' && (epoch === undefined || item.epoch === epoch)) {
            delivered.push(item.recipient);
            confirmedDeliveredDevices.set(item.recipient, item.epoch);
          }
          yield* distributor.acknowledge(item.id);
        }
        return delivered;
      });
    const keyRound = (mode: PersonalKeyRoundMode = 'full', recipients?: readonly string[]) =>
      serialRound(
        withKeys((ctx) =>
          Effect.gen(function* () {
            const view = yield* admitted(),
              epoch = view.inspectState().epoch.number;
            if (mode === 'distribute') {
              const delivered = yield* distributeTo(ctx, recipients, epoch);
              return { refreshRequired: false, delivered };
            }
            if (mode === 'receive') {
              // Only this device's own key, from a staged group or the mailbox. Reports,
              // distribution and repair stay with a full round.
              return { ...(yield* receiveStep(ctx)), delivered: [] as readonly string[] };
            }
            return {
              refreshRequired: yield* maintenance!(
                epoch,
                receiveFromStaging(ctx, view, epoch),
                recipients
              ),
              delivered: [] as readonly string[],
            };
          })
        )
      );
    const runKeyRotation = (revokeTransportKey?: string) =>
      run(
        serialRound(
          Effect.gen(function* () {
            yield* sync.refresh();
            return yield* withKeys((ctx) =>
              Effect.gen(function* () {
                const cell = yield* TurnSyncRef;
                const installed = Context.get(ctx, InstalledEpochKeys);
                const initialEpoch = (yield* admitted()).inspectState().epoch.number;
                const missingCurrent = Result.isFailure(
                  yield* Effect.result(installed.check(initialEpoch))
                );
                if (missingCurrent) {
                  for (let pass = 0; pass < 4; pass++) {
                    if (!(yield* receiveStep(ctx)).refreshRequired) break;
                    if (cell) cell.current = null;
                    yield* sync.refresh();
                  }
                }
                yield* ownSubmission;
                const activeCandidate = yield* Effect.result(
                  Context.get(ctx, EpochCandidateStore).active()
                );
                const candidateRow = Result.isSuccess(activeCandidate)
                  ? activeCandidate.success
                  : null;
                const hasCandidate = Result.isSuccess(activeCandidate)
                  ? candidateRow !== null
                  : true;
                const pendingEntry = yield* submission.pending();
                const publisher = Context.get(ctx, EpochPublisher);
                const unsubmittedNonPublishDraft =
                  pendingEntry.record === null &&
                  candidateRow !== null &&
                  candidateRow.outcome === null &&
                  (() => {
                    const decoded = decodeRecord(candidateRow.record);
                    return (
                      Result.isSuccess(decoded) &&
                      decoded.success.body.type === 'ordinary' &&
                      decoded.success.body.operation.type !== 'publishEpoch'
                    );
                  })();
                if (unsubmittedNonPublishDraft && candidateRow) {
                  yield* Effect.ignore(
                    Context.get(ctx, EpochCandidateStore).replace(candidateRow, {
                      ...candidateRow,
                      blob: new Uint8Array(),
                      outcome: 'Conflict',
                      binding: null,
                      consumed: true,
                    })
                  );
                }
                if (
                  missingCurrent ||
                  (hasCandidate && !unsubmittedNonPublishDraft) ||
                  pendingEntry.record !== null
                ) {
                  yield* Context.get(ctx, InstalledEpochHistory).recover();
                  const pending = yield* publisher.resume();
                  if (pending) {
                    if (pending.outcome === 'Conflict')
                      yield* Effect.ignore(publisher.cleanupStaged());
                    yield* publisher.acknowledge(pending);
                    if (pending.outcome !== 'Committed') return yield* fail('conflict');
                  }
                }
                const state = (yield* admitted()).inspectState();
                const revokeEntry = revokeTransportKey
                  ? deviceByTransportKey(state, revokeTransportKey)
                  : undefined;
                if (revokeEntry) {
                  const result = yield* publisher.publishRevokingDevice(revokeEntry.deviceId);
                  if (result.outcome === 'Conflict')
                    yield* Effect.ignore(publisher.cleanupStaged());
                  yield* publisher.acknowledge(result);
                  if (result.outcome !== 'Committed') return yield* fail('conflict');
                  return undefined;
                }
                if (state.epoch.rotationRequired) {
                  const result = yield* publisher.publish();
                  if (result.outcome === 'Conflict')
                    yield* Effect.ignore(publisher.cleanupStaged());
                  yield* publisher.acknowledge(result);
                  if (result.outcome !== 'Committed') return yield* fail('conflict');
                }
                return undefined;
              })
            );
          })
        )
      );
    const updateKeys = () => runKeyRotation();
    const revokeDeviceAndRotate = (transportKey: string) => runKeyRotation(transportKey);
    /** Positive evidence only, as on the desktop: 'delivered' when the mailbox holds an
     * envelope for `recipient` at the current epoch, else a public retryable code. A
     * finished key round is not evidence: a refused store or a blocked target also ends. */
    const keyDeliveryEvidence = (recipient: string) =>
      withKeys((ctx) =>
        Effect.gen(function* () {
          const view = yield* admitted(),
            state = view.inspectState();
          const target = state.devices.get(recipient as DeviceIdHex);
          if (!target || !state.members.has(toHex(target.membershipId.toBytes())))
            return 'e2ee_admission_not_ingested';
          // KeyDistributor's sender eligibility: a non-recovery device of an active member.
          const own = state.devices.get(selfDevice);
          if (
            !own ||
            own.kind === 'recovery' ||
            !state.members.has(toHex(own.membershipId.toBytes()))
          )
            return 'e2ee_key_sender_ineligible';
          const epoch = state.epoch.number;
          const installed = yield* Effect.result(Context.get(ctx, InstalledEpochKeys).check(epoch));
          if (Result.isFailure(installed)) return 'e2ee_key_unavailable';
          const genesis = toHex(prepared.binding.genesis.toBytes());
          const remote = yield* Effect.result(
            Context.get(ctx, KeyMailbox).status({ genesis, epoch, recipient })
          );
          if (Result.isFailure(remote)) return 'e2ee_key_status_unavailable';
          const slot = remote.success;
          if (slot.genesis !== genesis || slot.epoch !== epoch || slot.recipient !== recipient)
            return 'e2ee_key_recipient_ineligible';
          if (slot.status === 'EnvelopeStored' || slot.status === 'InstallationReported') {
            confirmedDeliveredDevices.set(recipient, epoch);
            return 'delivered';
          }
          if (slot.status === 'NeedsEnvelope') return 'e2ee_key_not_sent';
          if (slot.status === 'Obsolete') return 'e2ee_key_epoch_changed';
          return 'e2ee_key_recipient_ineligible';
        })
      );
    const pendingMemberKeyDeliveries = () =>
      withKeys((ctx) =>
        Effect.gen(function* () {
          const view = yield* admitted(),
            state = view.inspectState();
          const epoch = state.epoch.number;
          const own = state.devices.get(selfDevice);
          const selfMembership = own ? toHex(own.membershipId.toBytes()) : null;
          const ownerMembership = toHex(state.owner.toBytes());
          if (
            !own ||
            own.kind === 'recovery' ||
            !selfMembership ||
            !state.members.has(selfMembership)
          )
            return [] as readonly {
              readonly requestId: string;
              readonly device: string;
              readonly code: string;
            }[];
          const journal = Context.get(ctx, DistributionJournal);
          const pendingRecipients = new Set<string>();
          const page = yield* Effect.result(journal.pending(null, 100));
          if (Result.isSuccess(page)) {
            const loadedTasks = yield* Effect.forEach(
              page.success.ids,
              (taskId) => Effect.result(journal.load(taskId)),
              { concurrency: 8 }
            );
            for (const task of loadedTasks) {
              if (Result.isSuccess(task) && task.success && task.success.epoch === epoch)
                pendingRecipients.add(task.success.recipient);
            }
          }
          const candidates: { readonly recipient: string; readonly membershipId: string }[] = [];
          for (const entry of state.devices.values()) {
            const recipient = deviceIdHex(entry.deviceId);
            if (recipient === selfDevice || entry.kind === 'recovery') continue;
            const membershipId = toHex(entry.membershipId.toBytes());
            if (membershipId === selfMembership || !state.members.has(membershipId)) continue;
            if (epoch === 0 && membershipId === ownerMembership) continue;
            if (
              confirmedDeliveredDevices.get(recipient) === epoch &&
              !pendingRecipients.has(recipient)
            )
              continue;
            candidates.push({ recipient, membershipId });
          }
          const evidences = yield* Effect.forEach(
            candidates,
            (candidate) =>
              keyDeliveryEvidence(candidate.recipient).pipe(
                Effect.map((evidence) => ({ ...candidate, evidence }))
              ),
            { concurrency: 8 }
          );
          const items: {
            readonly requestId: string;
            readonly device: string;
            readonly code: string;
          }[] = [];
          const seen = new Set<string>();
          for (const { recipient, membershipId, evidence } of evidences) {
            if (seen.has(membershipId) || evidence === 'delivered') continue;
            if (evidence === 'e2ee_key_not_sent' || pendingRecipients.has(recipient)) {
              seen.add(membershipId);
              items.push({ requestId: membershipId, device: recipient, code: evidence });
            }
          }
          return items;
        })
      );
    const memberDeliveryDevice = (requestId: string) =>
      Effect.gen(function* () {
        const view = yield* admitted(),
          state = view.inspectState();
        for (const entry of state.devices.values()) {
          const recipient = deviceIdHex(entry.deviceId);
          if (recipient === selfDevice || entry.kind === 'recovery') continue;
          if (toHex(entry.membershipId.toBytes()) === requestId && state.members.has(requestId))
            return recipient;
        }
        return null;
      });
    /** True only for an active member device of this device's own verified ledger, when
     * either that ledger already holds `epoch` and the installed key store genuinely lacks
     * it (a rotation not received yet), or the frame is ledger lag: `epoch` is at most
     * {@link LEDGER_LOOKAHEAD_EPOCHS} ahead of the verified epoch, or at it while its author
     * is unknown (`unknownAuthority`), because Streams delivered it before the ledger feed.
     * Unreadable keys, older unknown authors, epochs further ahead and access loss are
     * never pending. */
    const keyPending = (epoch: number, unknownAuthority = false) =>
      withKeys((ctx) =>
        Effect.gen(function* () {
          const state = (yield* admitted()).inspectState();
          const own = state.devices.get(selfDevice);
          if (
            !Number.isSafeInteger(epoch) ||
            epoch < 0 ||
            !own ||
            !state.members.has(toHex(own.membershipId.toBytes()))
          )
            return false;
          const current = state.epoch.number;
          if (
            epoch <= current + LEDGER_LOOKAHEAD_EPOCHS &&
            (epoch > current || (epoch === current && unknownAuthority))
          )
            return true;
          if (unknownAuthority || epoch > current) return false;
          const checked = yield* Effect.result(Context.get(ctx, InstalledEpochKeys).check(epoch));
          return Result.isFailure(checked) && checked.failure.reason === 'missing-key';
        })
      );
    const readKey = (epoch: number) =>
      Effect.gen(function* () {
        const ctx = yield* keys();
        yield* admitted();
        // The binding's acquireUseRelease takes ownership immediately; no fallible host check may strand this opaque key.
        return yield* Context.get(ctx, InstalledEpochHistory).read(epoch);
      });
    const status = () =>
      withKeys((ctx) =>
        Effect.gen(function* () {
          const view = yield* admitted(),
            state = view.inspectState();
          const installed = Context.get(ctx, InstalledEpochKeys);
          let usableEpoch: number | null = null;
          for (let epoch = state.epoch.number; epoch >= 0; epoch--) {
            const packet = epochHistoryPacket(view, epoch);
            if (Result.isFailure(packet) || packet.success.abandoned) continue;
            const checked = yield* Effect.result(installed.check(epoch));
            if (Result.isSuccess(checked)) {
              usableEpoch = epoch;
              break;
            }
            if (checked.failure.reason === 'closed' || checked.failure.reason === 'rollback')
              return yield* checked.failure;
          }
          yield* admitted();
          return Object.freeze({
            currentEpoch: state.epoch.number,
            usableEpoch,
            rotationRequired: state.epoch.rotationRequired,
          });
        })
      );
    type Document = Effect.Success<ReturnType<typeof makeStreamsUpdateBinding>>;
    type DocumentWrapper = Readonly<{
      seal: (
        input: Parameters<Document['seal']>[0]
      ) => Effect.Effect<Effect.Success<ReturnType<Document['seal']>>, unknown>;
      open: (
        input: Parameters<Document['open']>[0]
      ) => Effect.Effect<Effect.Success<ReturnType<Document['open']>>, unknown>;
      openAuthenticated: (
        input: Parameters<Document['openAuthenticated']>[0]
      ) => Effect.Effect<Effect.Success<ReturnType<Document['openAuthenticated']>>, unknown>;
    }>;
    const privateAccess = <A, E, R>(
      task: (keys: ReturnType<typeof privateSessions>) => Effect.Effect<A, E, R>
    ) =>
      Effect.gen(function* () {
        if (!platform.privateKeys) return yield* fail('unsupported');
        yield* admitted();
        const keys = privateSessions(platform.privateKeys(prepared.binding, credential));
        const value = yield* task(keys).pipe(
          Effect.provideService(VerifiedLedger, verified),
          Effect.provideService(DeviceIdentity, {
            signer: device,
            ledgerSigner,
            encryptionKeyPair: device.encryption,
          })
        );
        yield* admitted();
        return value;
      });
    const deliveryJobs = new Set<string>();
    const scheduleDelivery = Effect.fnUntraced(function* (
      version: string,
      recipient: string,
      kind: 'machine' | 'personal'
    ) {
      const key = version + ':' + recipient;
      if (deliveryJobs.has(key)) return;
      deliveryJobs.add(key);
      yield* bounded(privateAccess((keys) => keys.deliver(version, recipient, kind))).pipe(
        Effect.retry({ times: 3, schedule: Schedule.exponential('2 seconds') }),
        Effect.catch(() =>
          Effect.sync(() => {
            deliveryJobs.delete(key);
          })
        ),
        Effect.forkIn(operationsScope)
      );
    });
    const targets = new Map<string, Set<string>>();
    const maintainDeliveries = Effect.fnUntraced(function* (version: string, machine?: string) {
      const state = (yield* admitted()).inspectState();
      const self = state.devices.get(selfDevice);
      if (!self || self.kind !== 'personal') return;
      const machines = targets.get(version) ?? new Set<string>();
      if (machine) machines.add(machine);
      targets.set(version, machines);
      for (const [recipient, entry] of state.devices) {
        if (entry.kind === 'machine' && machines.has(recipient))
          yield* scheduleDelivery(version, recipient, 'machine');
        if (
          recipient !== selfDevice &&
          entry.kind === 'personal' &&
          entry.membershipId.equals(self.membershipId)
        )
          yield* scheduleDelivery(version, recipient, 'personal');
      }
    });
    const preparePrivateConversation = Effect.fnUntraced(function* (machineId: string) {
      const state = (yield* admitted()).inspectState();
      const me = state.devices.get(selfDevice);
      const matches = [...state.devices.values()].filter(
        (entry) => entry.kind === 'machine' && entry.machineId === machineId
      );
      const target = matches[0];
      if (!me || me.kind !== 'personal' || !target || matches.length !== 1)
        return yield* fail('unauthorized');
      const member = toHex(me.membershipId.toBytes()),
        machine = toHex(target.deviceId.toBytes());
      const version = yield* privateAccess((keys) => keys.resume());
      const session = yield* Effect.fromResult(
        P.newSessionId({
          member,
          machine,
          version,
          genesis: toHex(prepared.binding.genesis.toBytes()),
        })
      );
      // Persist the signed packet before handing out the route. Delivery stays asynchronous.
      yield* privateAccess((keys) => keys.deliver(version, machine, 'machine', true));
      yield* maintainDeliveries(version, machine);
      return session;
    });
    const privateRings = new Map<string, PrivateRoom>();
    const privatePermits = new Map<string, Semaphore.Semaphore>();
    const privatePermit = (session: string) => {
      let lock = privatePermits.get(session);
      if (!lock) {
        lock = Semaphore.makeUnsafe(1);
        privatePermits.set(session, lock);
      }
      return lock;
    };
    const withHistory = <A, E, R>(task: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const ctx = yield* keys();
        return yield* task.pipe(
          Effect.provideService(InstalledEpochHistory, Context.get(ctx, InstalledEpochHistory))
        );
      });
    // Share discovery is coalesced across UI consumers and active rooms.
    const resumeDeliveries = Effect.gen(function* () {
      const previous = yield* privateAccess((k) => k.deliveryTargets);
      if (!previous) return;
      const machines = targets.get(previous.version) ?? new Set<string>();
      for (const machine of previous.machines) machines.add(machine);
      targets.set(previous.version, machines);
      yield* maintainDeliveries(previous.version);
    });
    const directory = yield* Effect.cachedWithTTL(
      Effect.andThen(
        resumeDeliveries.pipe(Effect.ignore, Effect.forkIn(operationsScope)),
        bounded(privateAccess((k) => k.directory()))
      ),
      '30 seconds'
    );
    let syncingPrivate = false;
    const refreshPrivate = Effect.gen(function* () {
      for (const version of targets.keys()) yield* maintainDeliveries(version);
      const { heads } = yield* directory;
      yield* Effect.forEach(
        [...privateRings],
        ([session, active]) => {
          const hint = heads.get(session);
          if (!hint || hint === active.request) return Effect.void;
          return bounded(
            Scope.provide(withHistory(privateAccess((k) => k.sync(session, true, active))), owner)
          ).pipe(Effect.ignore);
        },
        { concurrency: 4, discard: true }
      );
    });
    const openPrivate = Effect.fnUntraced(function* (
      route: { session: string; member: string; machine: string; version: string },
      model: string
    ) {
      const { session, member, version, machine } = route;
      const me = (yield* admitted()).inspectState().devices.get(selfDevice);
      const writer = me && toHex(me.membershipId.toBytes()) === member;
      if (writer) {
        yield* privateAccess((k) => k.ensureInstalled(version));
        yield* maintainDeliveries(version, machine);
      }
      if (model === 'loro') {
        if (!writer) return yield* fail('unauthorized');
        return yield* Scope.provide(
          privateAccess((k) => k.localRing(version, machine, session, true)),
          owner
        );
      }
      const cached = privateRings.get(session);
      if (cached) return cached.ring;
      const active = yield* Scope.provide(
        withHistory(privateAccess((k) => k.sync(session, false))),
        owner
      );
      privateRings.set(session, active);
      if (!syncingPrivate) {
        syncingPrivate = true;
        yield* refreshPrivate.pipe(
          Effect.ignore,
          Effect.repeat(Schedule.spaced('60 seconds')),
          Effect.forkIn(operationsScope)
        );
      } else
        yield* directory.pipe(
          Effect.flatMap(({ heads }) =>
            heads.has(session) && heads.get(session) !== active.request
              ? bounded(
                  Scope.provide(
                    withHistory(privateAccess((k) => k.sync(session, true, active))),
                    owner
                  )
                )
              : Effect.void
          ),
          Effect.ignore,
          Effect.forkIn(operationsScope)
        );
      return active.ring;
    });
    const documents = new Map<string, DocumentWrapper>(),
      documentSerial = yield* Semaphore.make(1);
    clearDocuments = () => documents.clear();
    const document = Effect.fnUntraced(function* (
      resource: string,
      model: 'loro' | 'flock' | 'roost',
      epoch: number | 'current' = 'current',
      explicit?: { version: string; machine: string; session: string }
    ) {
      if (closed) return yield* fail('closed');
      const reserved = P.privateRoom(resource);
      const route =
        reserved === undefined ? undefined : yield* Effect.fromResult(P.parseSessionId(reserved));
      const privateTarget = route ?? explicit;
      const id = privateTarget
        ? JSON.stringify([resource, model, epoch, privateTarget.version, privateTarget.machine])
        : JSON.stringify([resource, model, epoch]);
      const cached = documents.get(id);
      if (cached) return cached;
      return yield* (
        privateTarget ? privatePermit(privateTarget.session) : documentSerial
      ).withPermit(
        Effect.gen(function* () {
          yield* admitted();
          const existing = documents.get(id);
          if (existing) return existing;
          const privateSession = route
            ? yield* openPrivate(route, model)
            : privateTarget
              ? yield* Scope.provide(
                  privateAccess((keys) =>
                    keys.localRing(
                      privateTarget.version,
                      privateTarget.machine,
                      privateTarget.session
                    )
                  ),
                  owner
                )
              : undefined;
          const room = route && model === 'roost' ? privateRings.get(route.session) : undefined;
          const original = yield* Scope.provide(
            makeStreamsUpdateBinding({
              privateSession,
              refreshPrivate:
                route && room
                  ? bounded(
                      Scope.provide(
                        withHistory(privateAccess((k) => k.sync(route.session, true, room))),
                        owner
                      )
                    )
                  : undefined,
              genesis: prepared.binding.genesis,
              resource,
              model,
              writeEpoch: 'current',
              signer: ledgerSigner,
              ledger: () =>
                admitted().pipe(
                  Effect.flatMap((view) =>
                    epoch !== 'current' && epoch > view.inspectState().epoch.number
                      ? Effect.fail(fail('keys-unavailable'))
                      : Effect.succeed(view)
                  )
                ),
              readEpochKey: readKey,
            }).pipe(Effect.provideService(VerifiedLedger, verified)),
            owner
          );
          const wrapper: DocumentWrapper = Object.freeze({
            seal: (input) => run(original.seal(input)),
            open: (input) =>
              readCycle.run(run(original.open(input), (plaintext) => plaintext.fill(0))),
            openAuthenticated: (input) =>
              readCycle.run(
                run(original.openAuthenticated(input), (opened) => opened.plaintext.fill(0))
              ),
          });
          documents.set(id, wrapper);
          return wrapper;
        })
      );
    });
    let irohEndpoint: PersonalIrohEndpoint | undefined;
    const irohSerial = yield* Semaphore.make(1);
    const irohWarming = new Set<string>();
    // Opens once per session: the seed copy goes to the native opener only and is
    // wiped when it settles. The endpoint closes with the session owner.
    const irohOwner = () =>
      irohSerial.withPermit(
        Effect.gen(function* () {
          yield* admitted();
          if (irohEndpoint) return irohEndpoint;
          const port = platform.iroh;
          if (!port || !platform.rpc) return yield* fail('unsupported');
          // Acquisition and its close registration are one uninterruptible step:
          // an endpoint that settles after the session starts closing still closes.
          const opened = yield* Scope.provide(
            Effect.acquireRelease(
              device.withTransportSeed((seed) => port.open(seed)),
              (endpoint) => Effect.promise(() => endpoint.close().catch(() => undefined))
            ),
            owner
          );
          irohEndpoint = opened;
          return opened;
        })
      );
    let rpc: ReturnType<typeof makeE2eeRpcClient> | undefined;
    const rpcSerial = yield* Semaphore.make(1);
    const rpcOwner = () =>
      rpcSerial.withPermit(
        Effect.gen(function* () {
          yield* admitted();
          if (rpc) return rpc;
          if (!platform.rpc) return yield* fail('unsupported');
          const ctx = yield* Scope.provide(
              Layer.build(platform.rpc(prepared.binding).pipe(Layer.provide(identity))),
              owner
            ),
            store = Context.get(ctx, ClientRpcOriginalStore);
          rpc = makeE2eeRpcClient({
            workspaceId: prepared.binding.workspaceId,
            requesterDevice: toHex(device.publicKey.toBytes()),
            originals: store,
            ledger: admitted,
            // Every outbound intent rechecks admission, so a halted ledger signs nothing.
            signIntent: (request) =>
              admitted().pipe(
                Effect.flatMap((view) => {
                  const ledgerPosition = view.length - 1;
                  return signExecutionIntent({
                    ...request,
                    genesis: prepared.binding.genesis,
                    ledgerPosition,
                    ledgerHead: view.head,
                    signer: ledgerSigner,
                  }).pipe(
                    Effect.map((signature) => ({
                      signerDeviceId: ledgerSigner.deviceId,
                      ledgerPosition,
                      ledgerHead: view.head.toBytes(),
                      signature,
                    }))
                  );
                })
              ),
            binding: (resource) =>
              makeRealtimeContentBinding({
                genesis: prepared.binding.genesis,
                resource,
                signer: ledgerSigner,
                ledger: admitted,
                readEpochKey: readKey,
              }),
          });
          yield* Scope.provide(
            Effect.addFinalizer(() => rpc!.close().pipe(Effect.orDie)),
            owner
          );
          return rpc;
        })
      );
    const management = (command: LedgerCommand, evidence: Uint8Array | null = null) =>
      serialRound(
        Effect.gen(function* () {
          yield* admitted();
          // An occupied journal must be explicitly resumed/ACKed, never converted to another user intent.
          return yield* control.execute(command, evidence);
        })
      );
    let sharing: PersonalMachineSharing['Service'] | undefined;
    const sharingSerial = yield* Semaphore.make(1);
    const sharingOwner = () =>
      sharingSerial.withPermit(
        Effect.gen(function* () {
          yield* admitted();
          if (sharing) return sharing;
          if (!platform.machineSharing) return yield* fail('unsupported');
          const ctx = yield* keys();
          const built = yield* Scope.provide(
            Layer.build(
              platform.machineSharing(prepared.binding, credential).pipe(
                Layer.provide(
                  Layer.mergeAll(
                    identity,
                    Layer.succeed(LedgerViewSource, {
                      current: () =>
                        admitted().pipe(
                          Effect.mapError((cause) => new LedgerViewSourceError({ cause }))
                        ),
                    }),
                    Layer.succeed(InstalledEpochHistory, Context.get(ctx, InstalledEpochHistory))
                  )
                )
              )
            ),
            owner
          );
          sharing = Context.get(built, PersonalMachineSharing);
          return sharing;
        })
      );
    const managementState = () =>
      Effect.gen(function* () {
        const view = yield* ledger(),
          state = view.inspectState(),
          self = state.devices.get(selfDevice);
        const member = self && state.members.get(toHex(self.membershipId.toBytes()));
        const pending = yield* Effect.result(
          Effect.gen(function* () {
            const ctx = yield* keys();
            return (
              !!(yield* Context.get(ctx, EpochCandidateStore).active()) ||
              !!(yield* submission.pending()).record
            );
          })
        );
        const personalCounts = new Map<string, number>();
        const recoveryMembers = new Set<string>();
        for (const device of state.devices.values()) {
          const membership = toHex(device.membershipId.toBytes());
          if (device.kind === 'personal')
            personalCounts.set(membership, (personalCounts.get(membership) ?? 0) + 1);
          if (device.kind === 'recovery') recoveryMembers.add(membership);
        }
        const mayRotate =
          self?.kind === 'personal' && (member?.role === 'owner' || member?.role === 'admin');
        return {
          epoch: state.epoch.number,
          rotationRequired: state.epoch.rotationRequired,
          mayRotate,
          updatePending: Result.isFailure(pending) || pending.success,
          ...(Result.isFailure(pending) ? { recoveryIssue: 'candidate-unavailable' as const } : {}),
          devices: [...state.devices.values()].map((entry) => ({
            key: transportKeyHex(entry),
            deviceId: toHex(entry.deviceId.toBytes()),
            kind: entry.kind,
            cryptoUserId: toHex(
              state.members.get(toHex(entry.membershipId.toBytes()))!.userId.toBytes()
            ),
            recoveryDeviceAvailable: recoveryMembers.has(toHex(entry.membershipId.toBytes())),
            requiresRecoveryConfirmation:
              entry.kind === 'personal' &&
              personalCounts.get(toHex(entry.membershipId.toBytes())) === 1,
            machineId: entry.machineId ?? null,
            self: entry.deviceId.equals(selfDeviceId),
            mayRevokeAndRotate:
              mayRotate &&
              entry.kind !== 'recovery' &&
              !!self &&
              !entry.deviceId.equals(selfDeviceId) &&
              entry.membershipId.equals(self.membershipId),
            mayRevoke: Result.isSuccess(
              checkLedgerCommand(view, selfDeviceId, {
                _tag: 'RevokeDevice',
                target: entry.deviceId,
              })
            ),
          })),
        };
      });
    /** The admitted personal device a personal admission record admits, if the current
     * verified ledger already contains it: this device's own original, or an admission
     * still in force that it delivers again. Signing keys are never admitted twice. */
    const ownAdmission = (record: Uint8Array) =>
      Effect.gen(function* () {
        const signed = yield* Effect.fromResult(decodeRecord(new Uint8Array(record)));
        if (
          signed.body.type !== 'ordinary' ||
          signed.body.operation.type !== 'admitDevice' ||
          signed.body.operation.kind !== 'personal'
        )
          return yield* fail('invalid-input');
        const view = yield* admitted();
        const admittedDevice = view
          .inspectState()
          .devices.get(deviceIdHex(deviceIdOf(signed.body.operation.keyBundle)));
        return { view, signed: signed.body, admittedDevice };
      });
    // Account pairing, approver side. The shared workflow journals each original and
    // never asks for a second signature over one request.
    const ingestPage = Effect.fnUntraced(function* (supplied: E2eeWorkspaceHistoryPage) {
      const page = (yield* Effect.fromResult(captureHistoryPages([supplied])))[0]!;
      if (
        page.workspaceId !== prepared.binding.workspaceId ||
        page.genesisHash !== toHex(prepared.binding.genesis.toBytes())
      )
        return yield* fail('scope-mismatch');
      if (!sync.ingest) {
        yield* control.refresh();
        return;
      }
      const before = yield* sync.current();
      const end = page.startIndex + page.recordsHex.length;
      if (
        end > page.checkpoint.length ||
        (page.nextCursor === null) !== (end === page.checkpoint.length)
      )
        return yield* fail('invalid-input');
      // The feed bootstrap requires genesis even when append inlines only its suffix.
      const bootstrap = before.bootstrap && page.startIndex === 1 && before.view.length === 1;
      const start = before.bootstrap ? 0 : before.view.length;
      if (!bootstrap && (page.startIndex > start || end < start)) return yield* fail('conflict');
      const allRecords = page.recordsHex.map(fromHex);
      if (!bootstrap && page.startIndex < start) {
        const overlap = allRecords[start - page.startIndex - 1];
        if (!overlap || !hashRecordBytes(overlap).equals(before.view.head))
          return yield* fail('conflict');
      }
      const records =
        !bootstrap && page.startIndex < start
          ? allRecords.slice(start - page.startIndex)
          : allRecords;
      const head = records.length ? hashRecordBytes(records.at(-1)!) : before.view.head;
      if (
        page.nextCursor === null &&
        (end !== page.checkpoint.length || toHex(head.toBytes()) !== page.checkpoint.headHash)
      )
        return yield* fail('conflict');
      yield* sync.ingest(
        {
          requestOffset: before.offset,
          nextOffset: page.position,
          records: bootstrap ? [fromHex(approval.offer.genesisRecordHex), ...records] : records,
          upToDate: page.nextCursor === null,
        },
        { head, length: end }
      );
      yield* ledger();
      if (page.nextCursor !== null) yield* control.refresh();
    });
    const accountApproval = {
      checkpoint: () =>
        run(
          serialRound(
            Effect.gen(function* () {
              const view = yield* ledger();
              const state = yield* sync.current();
              return {
                headHash: toHex(view.head.toBytes()),
                length: view.length,
                ...(state.offset.startsWith('p1:') ? { position: state.offset } : {}),
              };
            })
          )
        ),
      ingest: (page: E2eeWorkspaceHistoryPage) => run(serialRound(ingestPage(page))),
      activateAccountPairing: (preview?: E2eeAccountPairingMailboxPreview) =>
        run(
          Effect.gen(function* () {
            if (preview?.items.length)
              yield* serialRound(
                withKeys((ctx) =>
                  Effect.scoped(
                    Effect.gen(function* () {
                      const receiver = yield* Layer.build(
                        KeyReceiver.layer.pipe(
                          Layer.provide(
                            Layer.succeed(
                              KeyMailbox,
                              accountPairingMailboxPreview(Context.get(ctx, KeyMailbox), preview)
                            )
                          ),
                          Layer.provide(Layer.succeedContext(ctx)),
                          Layer.provide(Layer.succeedContext(controlServices))
                        )
                      );
                      // A rejected preview is never evidence; the ordinary receive/repair path remains available.
                      const currentReceiver = Context.get(receiver, KeyReceiver);
                      yield* Effect.result(currentReceiver.fetchAndInstall(null, 100));
                      const epoch = (yield* admitted()).inspectState().epoch.number;
                      if (
                        Result.isFailure(
                          yield* Effect.result(Context.get(ctx, InstalledEpochKeys).check(epoch))
                        )
                      )
                        yield* Effect.result(currentReceiver.fetchAndInstall(null, 100));
                    })
                  )
                )
              );
            for (let pass = 0; pass < 2; pass++) {
              if ((yield* status()).usableEpoch === (yield* admitted()).inspectState().epoch.number)
                return;
              const received = yield* Effect.result(keyRound('receive'));
              if ((yield* status()).usableEpoch === (yield* admitted()).inspectState().epoch.number)
                return;
              if (pass === 0) {
                if (Result.isSuccess(received) && !received.success.refreshRequired) return;
                yield* serialRound(control.refresh());
              } else if (Result.isFailure(received)) return yield* Effect.fail(received.failure);
            }
          })
        ),

      prepareDelivery: (recipient: string) =>
        run(
          serialRound(
            withKeys((ctx) => {
              const distributor = Context.get(ctx, KeyDistributor);
              return distributor.prepareDelivery
                ? Effect.map(distributor.prepareDelivery(recipient), ({ id, frame }) => ({
                    id,
                    frameHex: toHex(frame),
                  }))
                : Effect.succeed(null);
            })
          )
        ),
      /**
       * Signs one personal `AdmitDevice` against the current verified ledger, after
       * verifying the request row's `possess/v3` evidence names this device's own
       * membership. Returns the record with the exact evidence it must be submitted
       * with. No network.
       */
      sign: (row: { possessionEvidence: Uint8Array }) =>
        run(
          serialRound(
            Effect.gen(function* () {
              yield* control.appendDuePrefix();
              const view = yield* admitted();
              const own = view.inspectState().devices.get(selfDevice);
              if (!own) return yield* fail('unauthorized');
              const evidence = new Uint8Array(row.possessionEvidence);
              const keyBundle = yield* Effect.fromResult(evidenceKeyBundle(evidence));
              const possessionDigest = possessionDigestOf(evidence);
              yield* Effect.fromResult(
                verifyDeviceEvidence(evidence, {
                  genesis: prepared.binding.genesis,
                  targetMembershipId: own.membershipId,
                  kind: 'personal',
                  keyBundle,
                  possessionDigest,
                })
              );
              const proposal = yield* Effect.fromResult(
                prepareLedgerCommand(view, selfDeviceId, {
                  _tag: 'AdmitDevice',
                  kind: 'personal',
                  keyBundle,
                  possessionDigest,
                })
              );
              return {
                requestId: `account-device-${globalThis.crypto.randomUUID()}`,
                record: yield* signLedgerRecord(proposal, ledgerSigner),
                evidence,
              };
            })
          )
        ),
      /** The admission still in force for the row's device, read from the ledger log and
       * checked against the verified chain ({@link originalAccountAdmission}); `null`
       * without a network read when the device is not admitted. */
      original: (row: { possessionEvidence: Uint8Array }) =>
        run(
          serialRound(
            Effect.gen(function* () {
              const view = yield* admitted();
              const keyBundle = yield* Effect.fromResult(evidenceKeyBundle(row.possessionEvidence));
              if (!view.inspectState().devices.has(deviceIdHex(deviceIdOf(keyBundle)))) return null;
              const read = yield* log.read(prepared.binding.genesis);
              return yield* Effect.fromResult(
                originalAccountAdmission({
                  view,
                  signer: selfDeviceId.toBytes(),
                  possessionEvidence: row.possessionEvidence,
                  records: read.records,
                })
              );
            })
          )
        ),
      /** Where a signed original stands after a refresh. `committed` only when this exact
       * record is on the verified chain and its device is still a current personal device
       * of the signer's membership, so an approval never names a record the new device
       * cannot install. A record displaced by another (its parent is no longer the head),
       * or whose device has since left, is `lost`; otherwise it is not yet decided. */
      settle: (record: Uint8Array, refresh = true) =>
        run(
          serialRound(
            Effect.gen(function* () {
              if (refresh) yield* control.refresh();
              const { view, signed, admittedDevice } = yield* ownAdmission(record);
              const onChain = Result.getOrElse(
                hasVerifiedRecordHash(view, hashRecordBytes(record)),
                () => false
              );
              if (!onChain)
                return signed.previousHash.equals(view.head)
                  ? ('unknown' as const)
                  : ('lost' as const);
              const state = view.inspectState();
              const own = state.devices.get(selfDevice);
              const signer = historicalDeviceIdentity(view, signed.signer);
              return admittedDevice?.kind === 'personal' &&
                own?.kind === 'personal' &&
                Result.isSuccess(signer) &&
                admittedDevice.membershipId.equals(own.membershipId) &&
                admittedDevice.membershipId.equals(signer.success.memberInstance) &&
                state.members.has(toHex(admittedDevice.membershipId.toBytes()))
                ? ('committed' as const)
                : ('lost' as const);
            })
          )
        ),
      /** Device access for the account pairing relay and its admission append. It
       * stays inside the host's account-pairing composition. */
      access: () =>
        run(
          admitted().pipe(
            Effect.as({ workspaceId: prepared.binding.workspaceId, credential: toHex(credential) })
          )
        ),
    };
    // Member invitations, admin side. This session's credential authenticates the relay and
    // never leaves it. Each listed key package is pinned on first sight, so approval signs
    // exactly the applicant that was shown and a later reply cannot swap it.
    const memberPreviews = new Map<string, string>();
    const memberAccess = () => ({
      workspaceId: prepared.binding.workspaceId,
      credential: toHex(credential),
    });
    const membersPort = () =>
      platform.members ? Effect.succeed(platform.members) : Effect.fail(fail('unsupported'));
    const memberProof = (keyPackageHex: string) =>
      Effect.gen(function* () {
        const proof = yield* Effect.try({
          try: () => decodeMemberKeyPackage(keyPackageHex),
          catch: (cause) => fail('invalid-input', cause),
        });
        if (!proof.genesis.equals(prepared.binding.genesis)) return yield* fail('conflict');
        yield* Effect.fromResult(
          verifyDeviceCredentialBinding(
            {
              genesis: prepared.binding.genesis,
              pairingSessionId: proof.request.requestId.toBytes(),
              deviceId: Result.getOrThrow(Bytes.deviceId(deviceIdOf(proof.request.keyBundle))),
              credentialHash: fromHex(proof.credentialHash),
            },
            proof.request.keyBundle.signingPublicKey,
            fromHex(proof.bindingSignature)
          )
        ).pipe(Effect.mapError((cause) => fail('invalid-input', cause)));
        return proof;
      });
    const admitMember = (request: import('@lody/e2ee-core/protocol').MemberAdmission) =>
      ({
        _tag: 'AdmitMember',
        membershipId: Result.getOrThrow(Bytes.membershipId(request.requestId.toBytes())),
        request,
      }) as const;
    const members = {
      /** A new invitation endorsed by this device; owner or admin personal devices only. */
      invite: (mode: 'email' | 'link', email?: string) =>
        run(
          Effect.gen(function* () {
            const port = yield* membersPort();
            let view = yield* admitted();
            if (isCheckpointPosition(view.length)) {
              yield* serialRound(control.appendDuePrefix());
              view = yield* admitted();
            }
            const state = view.inspectState(),
              own = state.devices.get(selfDevice);
            const role = own && state.members.get(toHex(own.membershipId.toBytes()))?.role;
            if (own?.kind !== 'personal' || (role !== 'owner' && role !== 'admin'))
              return yield* fail('unauthorized');
            const token = globalThis.crypto.getRandomValues(new Uint8Array(32));
            // The endorsement signature is what lets another approver recognise this
            // invitation; a relay-written label never can.
            const offer = yield* signMemberOffer(
              {
                version: 2 as const,
                workspaceId: prepared.binding.workspaceId,
                genesisHash: toHex(prepared.binding.genesis.toBytes()),
                genesisRecordHex: prepared.offer.genesisRecordHex,
                endorser: toHex(ledgerSigner.deviceId),
                token: toHex(token),
                mode,
                expiresAt: (yield* Clock.currentTimeMillis) + 48 * 60 * 60 * 1000,
                ...memberOfferCheckpoint(view),
              },
              ledgerSigner
            );
            const result = yield* port.createInvitation(memberAccess(), {
              offer,
              ...(email === undefined ? {} : { email }),
            });
            // Inviting an email that already has a pending invitation re-sends that one, so
            // the relay answers with it instead of this new offer. Accept it only with this
            // workspace's own genesis pins; it never grants anything by itself.
            const resent =
              mode === 'email' &&
              result.offer.mode === 'email' &&
              result.offer.genesisRecordHex === offer.genesisRecordHex;
            const stored = result.offer.token === offer.token;
            if (
              result.offer.workspaceId !== offer.workspaceId ||
              result.offer.genesisHash !== offer.genesisHash ||
              (!stored && !resent)
            )
              return yield* fail('conflict');
            // A link's pins must not pass through the relay, which could have changed the
            // checkpoint: hand out what this device signed.
            return stored ? offer : result.offer;
          })
        ),
      /** Waiting applicants this device can admit. A malformed, stale or swapped package is
       * left out without hiding the others. */
      pending: () =>
        run(
          Effect.gen(function* () {
            const port = yield* membersPort();
            yield* admitted();
            const result = yield* port.pending(memberAccess());
            const items: typeof result.items = [];
            for (const item of result.items) {
              if (item.workspaceId !== prepared.binding.workspaceId) return yield* fail('conflict');
              const checked = yield* Effect.result(
                Effect.gen(function* () {
                  const proof = yield* memberProof(item.keyPackageHex);
                  const view = yield* admitted();
                  if (
                    !view
                      .inspectState()
                      .devices.has(deviceIdHex(deviceIdOf(proof.request.keyBundle)))
                  )
                    yield* Effect.fromResult(
                      checkLedgerCommand(view, selfDeviceId, admitMember(proof.request))
                    );
                  // The listed id must be the signed request's own id: the pin is keyed by
                  // the id an approval names, so no listed entry can stand for another.
                  const id = toHex(proof.request.requestId.toBytes());
                  if (item.requestId !== id) return yield* fail('conflict');
                  const pinned = memberPreviews.get(id);
                  if (pinned !== undefined && pinned !== item.keyPackageHex)
                    return yield* fail('conflict');
                  memberPreviews.set(id, item.keyPackageHex);
                })
              );
              if (Result.isSuccess(checked)) items.push(item);
            }
            return { ...result, items };
          })
        ),
      /** The verified device of this explicitly approved request and the ledger command
       * admitting it with the exact evidence it must be submitted with, or a null command
       * when the verified ledger already admits it. The relay's package must equal, byte
       * for byte, the one this session previewed for the request and the one the
       * administrator reviewed before either is decided.
       * Unattended automatic admission is refused. */
      admission: (requestId: string, mode: 'automatic' | 'explicit', keyPackageHex: string) =>
        run(
          Effect.gen(function* () {
            if (mode !== 'explicit') return yield* fail('invalid-input');
            const port = yield* membersPort();
            const material = yield* port.read(memberAccess(), requestId);
            if (
              material.workspaceId !== prepared.binding.workspaceId ||
              material.requestId !== requestId ||
              material.keyPackageHex !== keyPackageHex ||
              memberPreviews.get(requestId) !== material.keyPackageHex
            )
              return yield* fail('conflict');
            const proof = yield* memberProof(material.keyPackageHex);
            if (toHex(proof.request.requestId.toBytes()) !== requestId)
              return yield* fail('conflict');
            const device = deviceIdHex(deviceIdOf(proof.request.keyBundle));
            const state = (yield* admitted()).inspectState();
            const existing = state.devices.get(deviceIdHex(deviceIdOf(proof.request.keyBundle)));
            if (existing) {
              const member = state.members.get(toHex(existing.membershipId.toBytes()));
              if (
                toHex(existing.membershipId.toBytes()) !== requestId ||
                !member?.userId.equals(proof.request.userId) ||
                toHex(existing.deviceId.toBytes()) !== toHex(deviceIdOf(proof.request.keyBundle))
              )
                return yield* fail('conflict');
              return { device, command: null, evidence: null };
            }
            // Once signed, an admission the relay turns down holds the journal and can no
            // longer be refused, so a full or unpaid workspace is found out before that.
            if (memberAdmissionBlocked(yield* port.pending(memberAccess()), requestId))
              return yield* fail('conflict');
            return { device, command: admitMember(proof.request), evidence: proof.evidence };
          })
        ),
      /** Whether this session has previewed a package for the request. */
      previewed: (requestId: string) => memberPreviews.has(requestId),
      read: (requestId: string) =>
        run(Effect.flatMap(membersPort(), (port) => port.read(memberAccess(), requestId))),
      /** Refuses a request, unless the verified ledger already admits it or the admission this
       * device signed for it is still open: those bytes may yet be appended, by the relay or
       * by the next `resume`. */
      reject: (requestId: string) =>
        run(
          Effect.gen(function* () {
            const port = yield* membersPort();
            const { record } = yield* submission.pending();
            const body =
              record && (yield* Effect.fromResult(decodeRecord(new Uint8Array(record)))).body;
            const pendingAdmission =
              body?.type === 'ordinary' &&
              body.operation.type === 'admitMember' &&
              toHex(body.operation.request.requestId.toBytes()) === requestId
                ? body
                : null;
            if (pendingAdmission || (yield* admitted()).inspectState().members.has(requestId)) {
              yield* serialRound(control.refresh());
              const view = yield* admitted();
              if (
                view.inspectState().members.has(requestId) ||
                (pendingAdmission !== null && view.head.equals(pendingAdmission.previousHash))
              )
                return { state: 'allowed' as const };
            }
            return yield* port.reject(memberAccess(), requestId);
          })
        ),
      revoke: (token: string) =>
        run(Effect.flatMap(membersPort(), (port) => port.revoke(memberAccess(), token))),
    };
    const remoteMachinePorts = platform.remoteMachine?.(prepared.binding, credential);
    const remoteMachine = remoteMachinePorts
      ? makeRemoteMachinePairing({
          ...remoteMachinePorts,
          accountId: prepared.binding.accountId,
          workspaceId: prepared.binding.workspaceId,
          genesisRecordHex: approval.offer.genesisRecordHex,
          credential: toHex(credential),
          signer: device,
          ledgerSigner,
          current: admitted,
          local: serialRound,
          refresh: () => serialRound(control.refresh()),
          appendDuePrefix: () => serialRound(control.appendDuePrefix()),
          keyRound: (recipient) =>
            Effect.gen(function* () {
              const view = yield* admitted();
              const current = yield* status();
              return yield* keyRound(
                current.usableEpoch === view.inspectState().epoch.number ? 'distribute' : 'full',
                [recipient]
              );
            }),
        })
      : undefined;
    if (recovered.length) {
      yield* withKeys((ctx) =>
        Effect.forEach(
          recovered,
          ([epoch, key]) => Context.get(ctx, InstalledEpochKeys).saveAndReload(epoch, key),
          { discard: true }
        )
      );
    }
    const submitRecoveryOriginal =
      (
        submitOriginal: PersonalRecoverySetupInput['submitOriginal']
      ): Parameters<typeof makeWorkspaceRecovery>[0]['submitOriginal'] =>
      (record, registration, evidence) =>
        submitOriginal(record, registration, evidence).pipe(
          Effect.tap((reply) =>
            serialRound(
              Effect.interruptible(
                Effect.gen(function* () {
                  if (reply.historyPage) {
                    const ingested = yield* Effect.result(ingestPage(reply.historyPage));
                    if (Result.isSuccess(ingested)) {
                      const latest = yield* ledger();
                      const covered =
                        reply.outcome === 'Committed'
                          ? latest.head.equals(hashRecordBytes(record)) ||
                            reply.historyPage.recordsHex.includes(toHex(record))
                          : reply.historyPage.nextCursor === null &&
                            reply.historyPage.recordsHex.length > 0;
                      if (covered) return;
                    }
                  }
                  yield* control.refresh();
                })
              )
            )
          ),
          Effect.map(({ outcome, record: submitted }) => ({
            outcome,
            record: submitted,
          }))
        );
    const buildWorkspaceRecovery = (
      ctx: Context.Context<Keys>,
      input: PersonalRecoverySetupInput
    ) =>
      Effect.gen(function* () {
        if (!input.skipInitialRefresh) {
          yield* serialRound(control.refresh());
        }
        const view = yield* admitted();
        return yield* makeWorkspaceRecovery({
          vault: input.vault,
          local: input.local,
          genesis: prepared.binding.genesis,
          membershipId: Result.getOrThrow(Bytes.membershipId(fromHex(prepared.offer.membershipId))),
          personalSigner: ledgerSigner,
          ledger: admitted,
          installed: Context.get(ctx, InstalledEpochKeys),
          trust: {
            source: 'personal-device',
            genesisRecord: fromHex(prepared.offer.genesisRecordHex),
            head: toHex(view.head.toBytes()),
            length: view.length,
          },
          submitOriginal: submitRecoveryOriginal(input.submitOriginal),
          fetchCurrentEnvelope: (recipient, ...rest) =>
            Effect.gen(function* () {
              const recipientHex = toHex(recipient.toBytes());
              // A failed independent receive/repair must not hide an already delivered R envelope.
              yield* Effect.exit(
                serialRound(
                  Effect.interruptible(
                    Effect.gen(function* () {
                      const latest = yield* admitted();
                      const epoch = latest.inspectState().epoch.number;
                      const installed = yield* Effect.result(
                        Context.get(ctx, InstalledEpochKeys).check(epoch)
                      );
                      if (Result.isSuccess(installed)) {
                        yield* distributeTo(ctx, [recipientHex]);
                        return;
                      }
                      return yield* maintenance!(epoch, receiveFromStaging(ctx, latest, epoch), [
                        recipientHex,
                      ]);
                    })
                  )
                )
              );
              return yield* input.fetchCurrentEnvelope(recipient, ...rest);
            }),
        });
      });
    return Object.freeze({
      binding: Object.freeze({ ...prepared.binding }),
      accountApproval: Object.freeze(accountApproval),
      remoteMachine: {
        begin: () => run(remoteMachine ? remoteMachine.begin() : fail('unsupported')),
        inspect: (session: string) =>
          run(remoteMachine ? remoteMachine.inspect(session) : fail('unsupported')),
        approve: (session: string, summary: string) =>
          run(remoteMachine ? remoteMachine.approve(session, summary) : fail('unsupported')),
        cancel: (session: string) =>
          run(remoteMachine ? remoteMachine.cancel(session) : fail('unsupported')),
      },
      activateAccountPairing: accountApproval.activateAccountPairing,
      ingest: (page: E2eeWorkspaceHistoryPage) => run(serialRound(ingestPage(page))),
      members: Object.freeze(members),
      /** Set up this workspace's recovery without exposing its signer or epoch keys. */
      setupRecovery: (input: PersonalRecoverySetupInput) =>
        run(
          recoverySerial.withPermit(
            withKeys((ctx) =>
              Effect.gen(function* () {
                const workflow = yield* buildWorkspaceRecovery(ctx, input);
                const result = yield* retryDisplacedOriginal(workflow.setup());
                return { outcome: result.outcome, recoverable: result.status.recoverable };
              }).pipe(Effect.scoped)
            )
          )
        ),
      /** Revoke recovery devices belonging to other vaults while preserving this vault's R. */
      revokeOtherRecoveryDevices: (
        input: PersonalRecoverySetupInput & { readonly compromised?: boolean }
      ) =>
        run(
          recoverySerial.withPermit(
            withKeys((ctx) =>
              Effect.gen(function* () {
                const workflow = yield* buildWorkspaceRecovery(ctx, input);
                return yield* workflow.revokeOtherRecoveryDevices({
                  compromised: input.compromised,
                });
              }).pipe(Effect.scoped)
            )
          )
        ),
      /** Revoke this device's journaled R for an abandoned replacement vault without holding V. */
      abandonRecovery: (input: PersonalRecoveryAbandonInput) =>
        run(
          recoverySerial.withPermit(
            Effect.gen(function* () {
              if (!input.skipInitialRefresh) {
                yield* serialRound(control.refresh());
              }
              yield* admitted();
              const workflow = yield* abandonWorkspaceRecovery({
                vaultId: input.vaultId,
                local: input.local,
                genesis: prepared.binding.genesis,
                membershipId: Result.getOrThrow(
                  Bytes.membershipId(fromHex(prepared.offer.membershipId))
                ),
                personalSigner: ledgerSigner,
                ledger: admitted,
                genesisRecord: fromHex(prepared.offer.genesisRecordHex),
                submitOriginal: submitRecoveryOriginal(input.submitOriginal),
              });
              return yield* workflow.revokeOwnRecoveryDevice();
            }).pipe(Effect.scoped)
          )
        ),
      close: () => close,
      /** The durable `upgrade-required` halt position, or null: one pin-store read. */
      upgradeHalt: () => run(rawVerified.upgradeRequired()),
      ledgerState: () =>
        run(
          Effect.gen(function* () {
            // While halted after `upgrade-required` (formats-v1 §4.5) only the last verified
            // state is described, for display; every authority read keeps refusing.
            const upgradeRequired = yield* rawVerified.upgradeRequired();
            if (upgradeRequired === null) yield* ledger();
            const current = yield* sync.current();
            yield* Effect.fromResult(requireLedgerContinuation(approval.view, current.view));
            return upgradeRequired === null ? current : { ...current, upgradeRequired };
          })
        ),
      contentToken: (
        grantRequest: Omit<
          import('@lody/cloud-api').E2eeContentTokenRequest,
          'workspaceId' | 'credential' | 'cliToken'
        >
      ) =>
        run(
          Effect.gen(function* () {
            yield* admitted();
            if (!platform.contentToken) return yield* fail('unsupported');
            const result = yield* platform.contentToken(prepared.binding, credential, grantRequest);
            yield* admitted();
            return result;
          })
        ),
      contentStreamGcToken: (
        grantRequest: Omit<
          import('@lody/cloud-api').E2eeContentStreamGcTokenRequest,
          'workspaceId' | 'credential' | 'cliToken'
        >
      ) =>
        run(
          Effect.gen(function* () {
            yield* admitted();
            if (!platform.contentStreamGcToken) return yield* fail('unsupported');
            const result = yield* platform.contentStreamGcToken(
              prepared.binding,
              credential,
              grantRequest
            );
            yield* admitted();
            return result;
          })
        ),
      managementState: () => run(managementState()),
      readMachineSharing: (machineId: string) =>
        run(
          bounded(
            Effect.gen(function* () {
              yield* control.refresh();
              yield* admitted();
              const result = yield* (yield* sharingOwner()).read(machineId);
              yield* admitted();
              return result;
            })
          )
        ),
      updateMachineSharing: (
        machineId: string,
        generation: string,
        requestId: string,
        change: import('@lody/platform').E2eeMachineSharingChange
      ) =>
        run(
          bounded(
            Effect.gen(function* () {
              yield* control.refresh();
              yield* admitted();
              const result = yield* (yield* sharingOwner()).update(
                machineId,
                generation,
                requestId,
                change
              );
              yield* admitted();
              return result;
            })
          )
        ),
      ledger: () => readCycle.run(run(ledger())),
      /** Public signed proof already verified and retained for this approval. */
      approvalOriginals: () =>
        run(
          Effect.sync(() =>
            approval.kind === 'history'
              ? approval.pages.flatMap((page) => page.recordsHex.map(fromHex))
              : approval.kind === 'checkpoint' && approval.origin.kind === 'genesis'
                ? [
                    new Uint8Array(approval.origin.record),
                    ...(approval.origin.suffix?.records ?? []).map(
                      (record) => new Uint8Array(record)
                    ),
                  ]
                : []
          )
        ),
      refresh: (timeoutMs?: number) => {
        const refresh = serialRound(control.refresh().pipe(Effect.andThen(ledger())));
        return run(timeoutMs === undefined ? refresh : refresh.pipe(Effect.timeout(timeoutMs)));
      },
      keyRound: (mode?: PersonalKeyRoundMode, recipients?: readonly string[]) =>
        run(keyRound(mode, recipients)),
      keyDeliveryEvidence: (recipient: string) => run(keyDeliveryEvidence(recipient)),
      pendingMemberKeyDeliveries: () => run(pendingMemberKeyDeliveries()),
      memberDeliveryDevice: (requestId: string) => run(memberDeliveryDevice(requestId)),
      keyPending: (epoch: number, unknownAuthority?: boolean) =>
        run(keyPending(epoch, unknownAuthority)),
      status: () => run(status()),
      /** First use / receive only. Never holds the workspace round or document permit. */
      privateRole: (session: string) =>
        run(
          bounded(
            Effect.gen(function* () {
              const route = yield* Effect.fromResult(P.parseSessionId(session));
              const self = (yield* admitted()).inspectState().devices.get(selfDevice);
              if (!self || self.kind !== 'personal') return yield* fail('unauthorized');
              if (toHex(self.membershipId.toBytes()) === route.member) return 'owner' as const;
              yield* privatePermit(session).withPermit(openPrivate(route, 'roost'));
              return 'reader' as const;
            })
          )
        ),
      privateDirectory: () =>
        run(directory.pipe(Effect.map(({ member, sessions }) => ({ member, sessions })))),
      privateSharing: (session: string) => run(bounded(privateAccess((k) => k.describe(session)))),
      setPrivateSharing: (session: string, expected: string, audience: readonly string[]) =>
        run(
          bounded(
            Scope.provide(
              withHistory(
                privateAccess((k) =>
                  k.share(session, expected, audience, privateRings.get(session))
                )
              ),
              owner
            )
          )
        ),
      preparePrivateConversation: (machineId: string) =>
        run(bounded(preparePrivateConversation(machineId))),
      initializePrivateSessions: () => run(bounded(privateAccess((keys) => keys.initialize()))),
      /** Explicitly approved destinations only. No per-conversation or per-write fanout. */
      deliverPrivateKeys: (version: string, recipient: string, kind: 'personal' | 'machine') =>
        run(bounded(privateAccess((keys) => keys.deliver(version, recipient, kind)))),
      /** Initial private conversation on a trusted target. This local-only binding
       * stays separate from all workspace documents, even at the same resource. */
      privateConversation: (version: string, machine: string, session: string) =>
        run(
          document('roost:' + prepared.binding.workspaceId + ':sh:' + session, 'roost', 'current', {
            version,
            machine,
            session,
          })
        ),
      document: (
        resource: string,
        model: 'loro' | 'flock' | 'roost',
        writeEpoch: number | 'current' = 'current'
      ) =>
        Effect.suspend(() => {
          if (closed) return Effect.fail(fail('closed'));
          const cached = documents.get(JSON.stringify([resource, model, writeEpoch]));
          return cached ? Effect.succeed(cached) : run(document(resource, model, writeEpoch));
        }),
      /** `evidence`: the exact possession evidence of an admission command; null otherwise. */
      execute: (command: LedgerCommand, evidence: Uint8Array | null = null) =>
        run(management(command, evidence)),
      /** The deviceId ledger records use for a current device named by its transport key. */
      currentDeviceId: (transportKeyHex: string) =>
        run(
          Effect.gen(function* () {
            const entry = deviceByTransportKey((yield* admitted()).inspectState(), transportKeyHex);
            if (!entry) return yield* fail('invalid-input');
            return entry.deviceId;
          })
        ),
      resume: () =>
        run(
          serialRound(
            admitted().pipe(Effect.andThen(ownSubmission), Effect.andThen(control.resume()))
          )
        ),
      acknowledge: (result: Parameters<typeof control.acknowledge>[0]) =>
        run(
          serialRound(ownRecord(result.record).pipe(Effect.andThen(control.acknowledge(result))))
        ),
      removeMember: (membership: import('@lody/e2ee-core/protocol').Bytes.MembershipId) =>
        run(
          serialRound(
            ownSubmission.pipe(
              Effect.andThen(
                withKeys((ctx) => Context.get(ctx, EpochPublisher).publishRemoving(membership))
              )
            )
          )
        ),
      abandonEpoch: (baseEpoch: number) =>
        run(
          serialRound(
            ownSubmission.pipe(
              Effect.andThen(
                withKeys((ctx) => Context.get(ctx, EpochPublisher).publishAbandoning(baseEpoch))
              )
            )
          )
        ),
      rotate: () =>
        run(
          serialRound(
            ownSubmission.pipe(
              Effect.andThen(withKeys((ctx) => Context.get(ctx, EpochPublisher).publish()))
            )
          )
        ),
      updateKeys,
      revokeDeviceAndRotate,
      recoverHistory: () =>
        run(withKeys((ctx) => Context.get(ctx, InstalledEpochHistory).recover())),
      resumeRotation: () =>
        run(
          serialRound(
            ownSubmission.pipe(
              Effect.andThen(withKeys((ctx) => Context.get(ctx, EpochPublisher).resume()))
            )
          )
        ),
      acknowledgeRotation: (result: Parameters<EpochPublisher['Service']['acknowledge']>[0]) =>
        run(
          serialRound(
            ownSubmission.pipe(
              Effect.andThen(
                withKeys((ctx) =>
                  Effect.gen(function* () {
                    const publisher = Context.get(ctx, EpochPublisher);
                    // A lost CAS leaves this device's staged envelope group behind. Core
                    // deletes it only once a different commitment occupies the epoch;
                    // cleanup is best effort and never blocks the acknowledgement.
                    if (result.outcome === 'Conflict')
                      yield* Effect.ignore(publisher.cleanupStaged());
                    return yield* publisher.acknowledge(result);
                  })
                )
              )
            )
          )
        ),
      prepareDispatch: (
        ...args: Parameters<ReturnType<typeof makeE2eeRpcClient>['prepareDispatch']>
      ) => run(Effect.flatMap(rpcOwner(), (r) => r.prepareDispatch(...args))),
      /** Sign one schedule declaration with this admitted device. The host computes the
       * definition fingerprint from the document; callers never supply a digest. */
      signScheduleDeclaration: (
        document: Pick<ScheduleDocument, 'definition' | 'prompt' | 'message'>,
        manualRunKey?: string
      ) =>
        run(
          Effect.gen(function* () {
            const view = yield* admitted();
            const state = view.inspectState();
            const own = state.devices.get(deviceIdHex(ledgerSigner.deviceId));
            const member = own ? state.members.get(toHex(own.membershipId.toBytes())) : undefined;
            if (
              (own?.kind !== 'personal' && own?.kind !== 'machine') ||
              !member ||
              member.role === 'guest'
            ) {
              return yield* fail('unauthorized');
            }
            const subject = yield* Effect.try({
              try: () => scheduleDeclarationSubject(document, manualRunKey),
              catch: () => fail('invalid-input'),
            });
            const ledgerPosition = view.length - 1;
            const signature = yield* signExecutionIntent({
              ...subject,
              genesis: prepared.binding.genesis,
              workspaceId: prepared.binding.workspaceId,
              contentDigest: fromHex(subject.contentDigest),
              ledgerPosition,
              ledgerHead: view.head,
              signer: ledgerSigner,
            });
            return encodeE2eeIntentRecord({
              kind: subject.kind,
              signerDeviceId: ledgerSigner.deviceId,
              ledgerPosition,
              ledgerHead: view.head.toBytes(),
              signature,
            });
          })
        ),
      signForkClaimResolution: (input: {
        readonly targetMachineDeviceIdHex: string;
        readonly conflictSignerDeviceIdHex: string;
        readonly conflictPosition: number;
        readonly localHeadHex: string;
        readonly claimedHeadHex: string;
        readonly requestIdHex?: string;
      }) =>
        run(
          Effect.gen(function* () {
            if ((yield* rawVerified.upgradeRequired()) !== null)
              return yield* fail('upgrade-required');
            yield* admitted();
            const parseHex = (value: string, expectedBytes: number) =>
              Effect.try({
                try: () => {
                  if (
                    typeof value !== 'string' ||
                    value.length !== expectedBytes * 2 ||
                    !/^[0-9a-f]+$/i.test(value)
                  )
                    throw new Error('hex');
                  return fromHex(value);
                },
                catch: () => fail('invalid-input'),
              });
            const targetMachineDeviceId = yield* Effect.fromResult(
              Bytes.deviceId(yield* parseHex(input.targetMachineDeviceIdHex, 32))
            );
            const conflictSignerDeviceId = yield* Effect.fromResult(
              Bytes.deviceId(yield* parseHex(input.conflictSignerDeviceIdHex, 32))
            );
            const localHead = yield* Effect.fromResult(
              Bytes.recordHash(yield* parseHex(input.localHeadHex, 32))
            );
            const claimedHead = yield* Effect.fromResult(
              Bytes.recordHash(yield* parseHex(input.claimedHeadHex, 32))
            );
            const requestId = yield* Effect.fromResult(
              Bytes.requestId(
                input.requestIdHex !== undefined
                  ? yield* parseHex(input.requestIdHex, 16)
                  : crypto.getRandomValues(new Uint8Array(16))
              )
            );
            const envelope = yield* signForkClaimResolution({
              workspaceId: prepared.binding.workspaceId,
              genesis: prepared.binding.genesis,
              targetMachineDeviceId,
              conflictSignerDeviceId,
              conflictPosition: input.conflictPosition,
              localHead,
              claimedHead,
              requestId,
              signer: ledgerSigner,
            });
            return { envelopeHex: toHex(envelope) };
          })
        ),
      /** Sign one permission prompt response with this admitted non-guest device. The host
       * computes the canonical prompt+outcome digest; callers never supply a digest or signer. */
      signPermissionResponse: (input: Parameters<typeof permissionResponseSubject>[0]) =>
        run(
          Effect.gen(function* () {
            const view = yield* admitted();
            const state = view.inspectState();
            const own = state.devices.get(deviceIdHex(ledgerSigner.deviceId));
            const member = own ? state.members.get(toHex(own.membershipId.toBytes())) : undefined;
            if (
              (own?.kind !== 'personal' && own?.kind !== 'machine') ||
              !member ||
              member.role === 'guest'
            ) {
              return yield* fail('unauthorized');
            }
            const subject = yield* Effect.try({
              try: () => permissionResponseSubject(input),
              catch: () => fail('invalid-input'),
            });
            const ledgerPosition = view.length - 1;
            const signature = yield* signExecutionIntent({
              ...subject,
              genesis: prepared.binding.genesis,
              workspaceId: prepared.binding.workspaceId,
              contentDigest: fromHex(subject.contentDigest),
              ledgerPosition,
              ledgerHead: view.head,
              signer: ledgerSigner,
            });
            return encodeE2eeIntentRecord({
              kind: subject.kind,
              signerDeviceId: ledgerSigner.deviceId,
              ledgerPosition,
              ledgerHead: view.head.toBytes(),
              signature,
            });
          })
        ),
      acceptResponse: (
        ...args: Parameters<ReturnType<typeof makeE2eeRpcClient>['acceptResponse']>
      ) => run(Effect.flatMap(rpcOwner(), (r) => r.acceptResponse(...args))),
      prepareFeature: (
        input: Parameters<ReturnType<typeof makeE2eeRpcClient>['prepareFeature']>[0]
      ) => run(Effect.flatMap(rpcOwner(), (r) => r.prepareFeature(input))),
      acceptFeatureResponse: (
        ...args: Parameters<ReturnType<typeof makeE2eeRpcClient>['acceptFeatureResponse']>
      ) => run(Effect.flatMap(rpcOwner(), (r) => r.acceptFeatureResponse(...args))),
      /** Resolves the machine's route from the admitted ledger; callers run the
       * returned route's network waits outside every session lock. */
      irohPath: (machineId: string) =>
        run(
          Effect.gen(function* () {
            const key = irohTargetDevice(yield* admitted(), machineId);
            if (!key || !irohEndpoint) return undefined;
            return makePersonalIrohRoute(irohEndpoint, key, irohWarming);
          })
        ),
      irohRoute: (machineId: string) =>
        run(
          Effect.gen(function* () {
            const key = irohTargetDevice(yield* admitted(), machineId);
            if (!key) return yield* fail('unsupported');
            return makePersonalIrohRoute(yield* irohOwner(), key, irohWarming);
          })
        ),
    });
  });
  return yield* Scope.provide(work, owner).pipe(
    Effect.onExit((exit) => (Exit.isFailure(exit) ? close : Effect.void))
  );
});
