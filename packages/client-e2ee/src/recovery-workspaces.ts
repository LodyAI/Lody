import { Cause, Deferred, Effect, Exit, Option, Result } from 'effect';
import { readWorkspaceRecoveryProgress, type RecoveryVault } from '@lody/e2ee-core';
import type { RecoveryVaultLocalStore } from '@lody/e2ee-core/services';
import { api, type E2eeAppendRecordRequest, type E2eeWorkspaceHistoryPage } from '@lody/cloud-api';
import { accountPairingOffer, type PersonalPairingOffer } from '@lody/e2ee-client';
import {
  persistedRecoveryLedgerWithOffset,
  readRecoveryHistory,
  recoveryRestoreIncomplete,
  restoreOutcome,
  scopedRecoveryVault,
  type VaultWorkspaceRestoreResult,
} from '@lody/e2ee-client/recovery-restore';
import {
  recoveryFetchEnvelope,
  recoveryWorkspaceStatus,
  type OwnRecoveryRevocation,
  type RecoveryVaultMethodsSummary,
  type RecoveryWorkspaceStatus,
  type VaultReplacementWorkspace,
} from '@lody/e2ee-client/vault-replacement';
import {
  Bytes,
  getCommittedEpochStagingKey,
  decodeRecord,
  hashRecordBytes,
  hasVerifiedRecordHash,
  wipeRecoveryPackage,
} from '@lody/e2ee-core/protocol';
import { decodeEpochStagedGroup, ownEpochStagedGroupKey } from '@lody/e2ee-core/host';
import { personalEntryPins } from './entry-pins';
import type { PersonalEntryRecovery } from './entry';
import {
  makeClientRecovery,
  recoveryFailure,
  recoveryRpc,
  type ClientRecoveryOptions,
  type ClientRecoveryReplaceCreate,
  createsPasskeyVault,
  type ClientRecoveryUnlock,
  type ClientRecoveryVaultSource,
} from './recovery';
import { clientRecoveryJournal } from './recovery-journal';
import { hex, raw, historyPage } from './network';
/** One workspace's result: a restore outcome, or a setup's `recoverable` /
 * `not-admitted` (a setup that did not finish is `Pending`, `Failed` or `Unconfirmed`). */
export type RecoveryWorkspaceResult =
  | VaultWorkspaceRestoreResult
  | {
      readonly workspaceId: string;
      readonly name: string;
      readonly outcome: 'recoverable' | 'not-admitted';
      readonly partialEpochKey?: never;
    };
export type RecoveryWorkspaceProgress = {
  results: RecoveryWorkspaceResult[];
  waiting: boolean;
  pending: boolean;
};
/** Non-secret account plan. `covered` workspaces have a usable identity on this device and
 * no unfinished restore; every other listed workspace is `uncovered`. */
export type RecoveryWorkspacePlan = {
  readonly hasVault: boolean;
  readonly replacing: boolean;
  readonly methods?: RecoveryVaultMethodsSummary;
  readonly replacingMethods?: RecoveryVaultMethodsSummary;
  readonly covered: readonly {
    readonly id: string;
    readonly name: string;
    readonly status: RecoveryWorkspaceStatus;
  }[];
  readonly uncovered: readonly { readonly id: string; readonly name: string }[];
};
export type RecoveryPasskeyState = {
  readonly passkeys: readonly { readonly entryId: string; readonly label: string }[];
  /** Removals this device began but did not finish: these may still unlock the vault. */
  readonly pending: readonly { readonly entryId: string; readonly label: string }[];
};
type Observe = (progress: RecoveryWorkspaceProgress) => void;
const workspaceWait = '30 seconds';
export type RecoveryWorkspacesOptions = ClientRecoveryOptions & {
  readonly commands: PersonalEntryRecovery;
};
/** One vault unlock for the selected workspaces. The caller fixes platform and passkey; pins use that platform's constant namespace. */
/**
 * The original already in verified history at the position `record` would take, matched
 * by record hash. The hash covers the body only and signatures are randomized, so an
 * earlier attempt's checkpoint has other bytes: the landed original is resumed and
 * reported, never resubmitted under a fresh signature.
 */
export function landedOriginal(
  pages: readonly { readonly recordsHex: readonly string[] }[],
  record: Uint8Array
): Uint8Array | undefined {
  const target = hex(hashRecordBytes(record).toBytes());
  for (const page of pages)
    for (const original of page.recordsHex) {
      const bytes = raw(original);
      const decoded = decodeRecord(bytes);
      if (Result.isSuccess(decoded) && hex(hashRecordBytes(bytes).toBytes()) === target)
        return bytes;
    }
  return undefined;
}

export function makeRecoveryWorkspaces(options: RecoveryWorkspacesOptions) {
  const recovery = makeClientRecovery(options);
  const pins = personalEntryPins(`lody-e2ee:${options.platform}:v1:entry-pins`);
  let disposed = false;
  const check = () => {
    if (!options.enabled()) throw new Error('e2ee_recovery_disabled');
    const current = options.currentSession();
    if (
      disposed ||
      current?.accountId !== options.accountId ||
      current.sessionId !== options.sessionId
    ) {
      throw new Error('e2ee_recovery_cancelled');
    }
  };
  const request = <A>(work: () => Promise<A>) =>
    Effect.tryPromise({
      try: async () => {
        check();
        const value = await work();
        check();
        return value;
      },
      catch: recoveryFailure,
    });
  const rpc = <A>(work: () => Promise<A>) =>
    recoveryRpc(work, check).pipe(Effect.mapError(recoveryFailure));
  /** A record that no longer extends the tail is refused by code, not answered `conflict`.
   * Core re-signs only on the verified ledger, so any other cause of this code stays safe. */
  const appendRecord = (request: E2eeAppendRecordRequest) =>
    rpc(() =>
      options.client.action(api.e2eeWorkspaces.appendRecord, request).catch((error: unknown) => {
        const code = (error as { data?: { code?: unknown } } | null)?.data?.code;
        if (code === 'e2ee_unauthorized_transition')
          return { status: 'conflict' as const, historyPage: undefined };
        throw error;
      })
    );
  const workspaceList = () => rpc(() => options.client.query(api.e2eeMembers.workspaces, {}));
  const readHistoryPage = (
    workspaceId: string,
    query: { readonly fromIndex: number; readonly limit: number } | { readonly cursor: string }
  ) =>
    rpc(async () =>
      historyPage.parse(
        await options.client.action(api.e2eeWorkspaces.history, {
          workspaceId,
          ...query,
        })
      )
    );
  const pages = (workspaceId: string) =>
    readRecoveryHistory<E2eeWorkspaceHistoryPage, Error>((next) =>
      readHistoryPage(workspaceId, next ? { cursor: next.cursor } : { fromIndex: 0, limit: 129 })
    );
  const envelope = (
    workspaceId: string,
    view: () => Effect.Effect<import('@lody/e2ee-core').LedgerView, unknown>
  ) =>
    recoveryFetchEnvelope({
      mailbox: (credential) => ({
        fetch: (epoch, cursor, limit) =>
          rpc(() =>
            options.client.query(api.e2eeMailbox.fetch, {
              workspaceId,
              credential,
              epoch,
              cursor,
              limit,
            })
          ).pipe(
            Effect.map((reply) => ({
              items: reply.items.map((row) => ({ sender: row.sender, frame: raw(row.frameHex) })),
            }))
          ),
      }),
      deliver: () => Effect.void,
      staged: (credential, epoch) =>
        Effect.gen(function* () {
          const key = getCommittedEpochStagingKey(yield* view(), epoch);
          if (Result.isFailure(key)) return null;
          // The verified locator also carries a local signer; only the four wire
          // fields belong in Convex arguments. The group is still verified by core.
          const wireKey = yield* Effect.fromResult(ownEpochStagedGroupKey(key.success));
          const group = yield* rpc(() =>
            options.client.query(api.e2eeEpochStaging.readGroup, {
              workspaceId,
              credential,
              key: wireKey,
            })
          );
          return group === null ? null : yield* Effect.fromResult(decodeEpochStagedGroup(group));
        }),
    });
  const submitOriginalFor =
    (workspaceId: string) =>
    (
      record: Uint8Array,
      registration: import('@lody/e2ee-core').RecoveryCredentialRegistration | null,
      evidence: Uint8Array | null
    ) =>
      appendRecord({
        workspaceId,
        requestId: hex(hashRecordBytes(record).toBytes()),
        recordHex: hex(record),
        ...(evidence ? { evidenceHex: hex(evidence) } : {}),
        ...(registration ? { credentialHash: hex(registration.recoveryCredentialHash) } : {}),
      }).pipe(
        Effect.map((reply) => {
          const parsed = historyPage.safeParse(reply.historyPage);
          return {
            outcome: reply.status === 'committed' ? ('Committed' as const) : ('Conflict' as const),
            record: record.slice(),
            ...(parsed.success ? { historyPage: parsed.data } : {}),
          };
        })
      );
  type Kind = 'restore' | 'setup';
  type Workspace = { id: string; name: string; genesisHash: string };
  const attempt = (
    kind: Kind,
    workspace: Workspace,
    vault: RecoveryVault,
    local: RecoveryVaultLocalStore['Service']
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        if (kind === 'restore') {
          const index = yield* vault.readIndex();
          const reference = index.value.entries.find(
            (ref) => !ref.retired && ref.genesis === workspace.genesisHash
          );
          if (!reference) return { outcome: 'not-backed-up' } as const;
          const scopedVault = yield* scopedRecoveryVault(vault, reference, index);
          const { offer, genesis, trustTip } = yield* Effect.acquireUseRelease(
            scopedVault.readEntry(reference),
            (bundle) =>
              Effect.sync(() => {
                const genesis = Result.getOrThrow(Bytes.genesisHash(raw(bundle.genesis)));
                return {
                  genesis,
                  trustTip: {
                    head: Result.getOrThrow(Bytes.recordHash(raw(bundle.trust.head))),
                    length: bundle.trust.length,
                  },
                  offer: accountPairingOffer(
                    {
                      workspaceId: workspace.id,
                      genesis,
                    },
                    {
                      genesisRecordHex: hex(bundle.trust.genesisRecord),
                      membershipId: bundle.membershipId,
                    }
                  ),
                };
              }),
            (bundle) => Effect.sync(() => wipeRecoveryPackage(bundle))
          );
          let cachedPages: E2eeWorkspaceHistoryPage[] | null = null;
          let cachedState: {
            readonly view: import('@lody/e2ee-core').LedgerView;
            readonly offset?: string;
          } | null = null;
          const read = () =>
            cachedPages
              ? Effect.succeed(cachedPages)
              : Effect.tap(pages(workspace.id), (rows) =>
                  Effect.sync(() => {
                    cachedPages = rows;
                  })
                );
          const loadPersistedState = persistedRecoveryLedgerWithOffset({
            workspaceId: workspace.id,
            genesis,
            local,
            expectedTip: trustTip,
            readPage: (query) => readHistoryPage(workspace.id, query),
          });
          const persistedState = () =>
            cachedState
              ? Effect.succeed(cachedState)
              : Effect.tap(loadPersistedState(), (state) =>
                  Effect.sync(() => {
                    cachedState = state;
                  })
                );
          const fetchCurrentEnvelope = envelope(workspace.id, () =>
            Effect.map(persistedState(), ({ view }) => view)
          );
          const routed = () =>
            Effect.map(pins.read(options.accountId, workspace.id), (pin) =>
              pin && pin.phase !== 'cancelled' ? pin.offer : undefined
            );
          const restoreVia = (retained: PersonalPairingOffer | undefined) =>
            Effect.tryPromise({
              try: async () => {
                check();
                const value = await restoreWith(retained);
                check();
                return value;
              },
              catch: (error) => error,
            });
          const restoreWith = (retained: PersonalPairingOffer | undefined) =>
            options.commands.restore(workspace.id, retained ?? offer, {
              vault: scopedVault,
              local,
              reference,
              offer: retained,
              pages: read,
              ledger: persistedState,
              fetchCurrentEnvelope,
              submitOriginalAsRecovery: (record, _identity, credential, evidence, credentialHash) =>
                Effect.acquireUseRelease(
                  Effect.succeed(credential),
                  (borrowed) =>
                    Effect.gen(function* () {
                      const currentState = yield* persistedState();
                      if (
                        Result.getOrElse(
                          hasVerifiedRecordHash(currentState.view, hashRecordBytes(record)),
                          () => false
                        )
                      ) {
                        return { outcome: 'Committed' as const, record: new Uint8Array(record) };
                      }
                      const signerCredential = hex(borrowed);
                      const reply = yield* appendRecord({
                        workspaceId: workspace.id,
                        requestId: hex(hashRecordBytes(record).toBytes()),
                        recordHex: hex(record),
                        ...(evidence ? { evidenceHex: hex(evidence), credentialHash } : {}),
                        signerCredential,
                      }).pipe(
                        Effect.ensuring(
                          Effect.sync(() => {
                            cachedPages = null;
                            cachedState = null;
                          })
                        )
                      );
                      return {
                        outcome:
                          reply.status === 'committed'
                            ? ('Committed' as const)
                            : ('Conflict' as const),
                        record: record.slice(),
                      };
                    }),
                  (borrowed) => Effect.sync(() => borrowed.fill(0))
                ),
            });
          const retained = yield* routed();
          const result = yield* restoreVia(retained).pipe(
            Effect.catchIf(
              (error) =>
                retained !== undefined &&
                error instanceof Error &&
                error.message === 'e2ee_device_revoked',
              () =>
                Effect.flatMap(routed(), (next) =>
                  next === undefined
                    ? restoreVia(undefined)
                    : Effect.fail(new Error('e2ee_recovery_conflict'))
                )
            ),
            Effect.mapError(recoveryFailure)
          );
          return restoreOutcome(result);
        }
        // A reused session may have been opened for reading. Authorize every backup
        // against the current replacement state before borrowing workspace keys.
        const state = yield* rpc(() =>
          options.client.query(api.e2eeRecoveryVault.replacementState, {})
        );
        if (vault.vaultId !== state.current || state.replacing !== null)
          return yield* Effect.fail(new Error('e2ee_recovery_conflict'));
        const pin = yield* pins.read(options.accountId, workspace.id);
        if (pin?.phase !== 'ready') return { outcome: 'not-admitted' } as const;
        const result = yield* request(() =>
          options.commands.setup(workspace.id, {
            vault,
            local,
            fetchCurrentEnvelope: envelope(workspace.id, () =>
              Effect.map(
                persistedRecoveryLedgerWithOffset({
                  workspaceId: workspace.id,
                  genesis: Result.getOrThrow(Bytes.genesisHash(raw(pin.offer.genesisHash))),
                  local,
                  readPage: (query) => readHistoryPage(workspace.id, query),
                })(),
                ({ view }) => view
              )
            ),
            submitOriginal: submitOriginalFor(workspace.id),
          })
        );
        return {
          outcome:
            result.outcome === 'Committed' && result.recoverable
              ? ('recoverable' as const)
              : ('Pending' as const),
        };
      })
    );
  type Run = (
    kind: Kind,
    unlock: ClientRecoveryVaultSource,
    selected: readonly string[],
    observe?: Observe,
    reserved?: boolean,
    prefetchedPlan?: RecoveryWorkspacePlan
  ) => Effect.Effect<RecoveryWorkspaceResult[], unknown>;
  const plannedWorkspaces = new WeakMap<RecoveryWorkspacePlan, readonly Workspace[]>();
  let active: { ready: Deferred.Deferred<Run, unknown> } | undefined;
  const batch = (
    kind: Kind,
    unlock: ClientRecoveryVaultSource,
    selected: readonly string[],
    observe?: Observe,
    prefetchedPlan?: RecoveryWorkspacePlan
  ): Effect.Effect<RecoveryWorkspaceResult[], unknown> =>
    Effect.suspend(() => {
      check();
      // A session already holds an open vault, so there is none left to create.
      if (active && createsPasskeyVault(unlock))
        return Effect.flatMap(Deferred.await(active.ready), () =>
          Effect.fail(recoveryFailure({ code: 'exists' }))
        );
      if (active)
        return Effect.flatMap(Deferred.await(active.ready), (run) =>
          run(kind, unlock, selected, observe, false, prefetchedPlan)
        );
      const owner = { ready: Deferred.makeUnsafe<Run, unknown>() };
      active = owner;
      return recovery
        .withVault(unlock, false, (vault, _passkey, local) =>
          Effect.scoped(
            Effect.gen(function* () {
              const scope = yield* Effect.scope;
              const idle = Deferred.makeUnsafe<void>();
              // Reserve the first batch before publishing this session to later callers.
              let pending = 1;
              let accepting = true;
              const jobs = new Map<
                string,
                { kind: Kind; done: Deferred.Deferred<RecoveryWorkspaceResult> }
              >();
              const release = () => {
                if (--pending === 0) {
                  accepting = false;
                  if (active === owner) active = undefined;
                  Deferred.doneUnsafe(idle, Effect.void);
                }
              };
              const run: Run = (nextKind, nextUnlock, ids, observe, reserved = false, nextPlan) =>
                Effect.suspend(() => {
                  // Admission and retirement are synchronous; never fork into a closing Scope.
                  if (!accepting) return batch(nextKind, nextUnlock, ids, observe, nextPlan);
                  if (!reserved) pending++;
                  return Effect.gen(function* () {
                    const results = new Map<string, RecoveryWorkspaceResult>();
                    const unfinished = new Set<string>();
                    let chosen: Workspace[] = [];
                    const snapshot = () =>
                      chosen.flatMap((w) => (results.has(w.id) ? [{ ...results.get(w.id)! }] : []));
                    const emit = () => {
                      try {
                        observe?.({
                          results: snapshot(),
                          waiting: results.size < chosen.length,
                          pending: unfinished.size > 0,
                        });
                      } catch {
                        /* A view cannot cancel a producer or replace its result. */
                      }
                    };
                    const work = yield* Effect.gen(function* () {
                      const visible =
                        (nextPlan ? plannedWorkspaces.get(nextPlan) : undefined) ??
                        (yield* workspaceList());
                      chosen = visible.filter((w) => ids.includes(w.id));
                      return yield* Effect.forEach(chosen, (workspace) =>
                        Effect.gen(function* () {
                          let job = jobs.get(workspace.id);
                          if (job && job.kind !== nextKind) {
                            results.set(workspace.id, {
                              workspaceId: workspace.id,
                              name: workspace.name,
                              outcome: 'Unconfirmed',
                            });
                            return { workspace, done: undefined };
                          }
                          if (!job) {
                            job = {
                              kind: nextKind,
                              done: Deferred.makeUnsafe<RecoveryWorkspaceResult>(),
                            };
                            const owned = job;
                            jobs.set(workspace.id, owned);
                            pending++;
                            yield* Effect.gen(function* () {
                              const result = yield* Effect.exit(
                                attempt(nextKind, workspace, vault, local)
                              );
                              // Remove settled attempts: failure/Pending must remain retryable.
                              if (jobs.get(workspace.id) === owned) jobs.delete(workspace.id);
                              const settled: RecoveryWorkspaceResult = {
                                workspaceId: workspace.id,
                                name: workspace.name,
                                ...(Exit.isSuccess(result)
                                  ? result.value
                                  : {
                                      outcome: 'Failed' as const,
                                      code: recoveryFailure(Cause.squash(result.cause)).message,
                                    }),
                              };
                              yield* Deferred.succeed(owned.done, settled);
                            }).pipe(
                              Effect.ensuring(Effect.sync(release)),
                              Effect.uninterruptible,
                              Effect.forkIn(scope)
                            );
                          }
                          unfinished.add(workspace.id);
                          return { workspace, done: job.done };
                        })
                      );
                    }).pipe(Effect.ensuring(Effect.sync(release)));
                    emit();
                    yield* Effect.forEach(
                      work,
                      ({ workspace, done }) =>
                        !done
                          ? Effect.void
                          : Effect.gen(function* () {
                              // Only this waiter is interruptible. The original producer, vault,
                              // PRF, journal and submitted bytes remain owned until real settlement.
                              const local = yield* Deferred.await(done).pipe(
                                Effect.timeoutOption(workspaceWait),
                                Effect.interruptible
                              );
                              if (Option.isNone(local)) {
                                results.set(workspace.id, {
                                  workspaceId: workspace.id,
                                  name: workspace.name,
                                  outcome: 'Unconfirmed',
                                });
                                emit();
                              }
                              const result = Option.isSome(local)
                                ? local.value
                                : yield* Deferred.await(done);
                              results.set(workspace.id, result);
                              unfinished.delete(workspace.id);
                              emit();
                            }),
                      { concurrency: 'unbounded' }
                    );
                    return snapshot();
                  }).pipe(Effect.uninterruptible);
                });
              yield* Deferred.succeed(owner.ready, run);
              return yield* run(kind, unlock, selected, observe, true, prefetchedPlan).pipe(
                Effect.ensuring(Deferred.await(idle))
              );
            })
          )
        )
        .pipe(
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              if (active === owner) active = undefined;
              if (Exit.isFailure(exit)) yield* Deferred.failCause(owner.ready, exit.cause);
            })
          ),
          Effect.uninterruptible
        );
    });
  const passkeyState = (vault: RecoveryVault) =>
    Effect.gen(function* () {
      const passkeys = (yield* vault.listPasskeys()).map(({ entryId, label }) => ({
        entryId,
        label,
      }));
      const pending = (yield* vault.pendingPasskeyRemovals()).map(({ entryId, label }) => ({
        entryId,
        label,
      }));
      return { passkeys, pending } satisfies RecoveryPasskeyState;
    });
  const plan = (): Effect.Effect<RecoveryWorkspacePlan, unknown> =>
    Effect.scoped(
      Effect.gen(function* () {
        const [state, visible] = yield* Effect.all(
          [
            rpc(() => options.client.query(api.e2eeRecoveryVault.replacementState, {})),
            workspaceList(),
          ],
          { concurrency: 'unbounded' }
        );
        const local = yield* clientRecoveryJournal(options.accountId, check, options.platform);
        const progress = state.current
          ? yield* readWorkspaceRecoveryProgress(local, state.current)
          : [];
        const covered: RecoveryWorkspacePlan['covered'][number][] = [];
        const uncovered: { id: string; name: string }[] = [];
        const listed = yield* Effect.exit(pins.listAccountPins(options.accountId));
        if (Exit.isFailure(listed)) return yield* Effect.fail(new Error('e2ee_recovery_storage'));
        const readyIds = new Set(listed.value.ready.map((pin) => pin.offer.workspaceId));
        const corruptIds = listed.value.corruptWorkspaceIds;
        for (const workspace of visible) {
          const row = { id: workspace.id, name: workspace.name };
          if (corruptIds.has(workspace.id)) {
            // A workspace pin that cannot be read leaves it unknown rather than acting on it.
            covered.push({ ...row, status: { kind: 'unknown' } });
            continue;
          }
          // A partial restore leaves its pin ready but still lacks the newest key. As on
          // desktop it stays uncovered, so the next restore finishes it.
          if (
            !readyIds.has(workspace.id) ||
            (yield* recoveryRestoreIncomplete(local, workspace.id))
          ) {
            uncovered.push(row);
            continue;
          }
          covered.push({
            ...row,
            status: yield* recoveryWorkspaceStatus(
              progress.find((entry) => entry.genesis === workspace.genesisHash),
              Effect.tryPromise(() => options.commands.ledgerDevices(workspace.id)).pipe(
                Effect.timeout(workspaceWait)
              )
            ),
          });
        }
        const [methods, replacingMethods] = yield* Effect.all(
          [
            state.current ? recovery.methods(state.current, { local }) : Effect.succeed(undefined),
            state.replacing
              ? recovery.methods(state.replacing, { isReplacing: true, local })
              : Effect.succeed(undefined),
          ],
          { concurrency: 'unbounded' }
        );
        yield* Effect.try({ try: check, catch: recoveryFailure });
        const result: RecoveryWorkspacePlan = {
          ...(methods ? { methods } : {}),
          ...(replacingMethods ? { replacingMethods } : {}),
          hasVault: state.current !== null,
          replacing: state.replacing !== null,
          covered,
          uncovered,
        };
        plannedWorkspaces.set(result, visible);
        return result;
      })
    ).pipe(Effect.mapError(recoveryFailure));
  const rawRequest = <A>(work: () => Promise<A>) =>
    Effect.tryPromise({
      try: async () => {
        check();
        const value = await work();
        check();
        return value;
      },
      catch: (error) => error,
    });
  const loadCoveredPinsFailClosed = () =>
    Effect.gen(function* () {
      const listed = yield* Effect.exit(pins.listAccountPins(options.accountId));
      if (Exit.isFailure(listed) || listed.value.corruptWorkspaceIds.size > 0) {
        return yield* Effect.fail({ code: 'storage' });
      }
      const readyPins = new Map(listed.value.ready.map((pin) => [pin.offer.workspaceId, pin]));
      const visible = yield* workspaceList();
      return visible
        .filter((workspace) => readyPins.has(workspace.id))
        .map((workspace) => ({ workspace, pin: readyPins.get(workspace.id)! }));
    });
  const preflightReplacement = () =>
    Effect.gen(function* () {
      if (!options.commands.revokeOtherRecoveryDevices || !options.commands.abandonRecovery) {
        return yield* Effect.fail({ code: 'disabled' });
      }
      yield* loadCoveredPinsFailClosed();
    }).pipe(Effect.mapError(recoveryFailure));
  const openReplacementWorkspaces = (
    vault: RecoveryVault,
    local: RecoveryVaultLocalStore['Service']
  ): Effect.Effect<readonly VaultReplacementWorkspace[], unknown> =>
    Effect.gen(function* () {
      const revokeOther = options.commands.revokeOtherRecoveryDevices;
      if (!revokeOther) return yield* Effect.fail({ code: 'disabled' });
      const covered = yield* loadCoveredPinsFailClosed();
      return covered.map(({ workspace, pin }): VaultReplacementWorkspace => {
        const ports = {
          vault,
          local,
          fetchCurrentEnvelope: envelope(workspace.id, () =>
            Effect.map(
              persistedRecoveryLedgerWithOffset({
                workspaceId: workspace.id,
                genesis: Result.getOrThrow(Bytes.genesisHash(raw(pin.offer.genesisHash))),
                local,
                readPage: (query) => readHistoryPage(workspace.id, query),
              })(),
              ({ view }) => view
            )
          ),
          submitOriginal: submitOriginalFor(workspace.id),
        };
        return {
          id: workspace.id,
          name: workspace.name,
          setup: () =>
            rawRequest(() => options.commands.setup(workspace.id, ports)).pipe(
              Effect.map((result) => ({
                outcome: result.outcome,
                status: { recoverable: result.recoverable },
              }))
            ),
          revokeOtherRecoveryDevices: (req) =>
            rawRequest(() =>
              revokeOther(workspace.id, {
                ...ports,
                ...(req?.compromised !== undefined ? { compromised: req.compromised } : {}),
              })
            ),
        };
      });
    });
  const openAbandonWorkspaces = (
    vaultId: string,
    local: RecoveryVaultLocalStore['Service']
  ): Effect.Effect<
    readonly {
      readonly name: string;
      readonly revokeOwnRecoveryDevice: () => Effect.Effect<OwnRecoveryRevocation, unknown>;
    }[],
    unknown
  > =>
    Effect.gen(function* () {
      const abandon = options.commands.abandonRecovery;
      if (!abandon) return yield* Effect.fail({ code: 'disabled' });
      const covered = yield* loadCoveredPinsFailClosed();
      return covered.map(({ workspace }) => ({
        name: workspace.name,
        revokeOwnRecoveryDevice: () =>
          rawRequest(() =>
            abandon(workspace.id, {
              vaultId,
              local,
              submitOriginal: submitOriginalFor(workspace.id),
            })
          ),
      }));
    });
  return {
    ...recovery,
    listWorkspaces: () => workspaceList(),
    plan,
    beginReplacement: (saveAndRead: (file: Uint8Array) => Promise<Uint8Array>) =>
      preflightReplacement().pipe(Effect.andThen(recovery.beginReplacement(saveAndRead))),
    replaceVault: (input: {
      readonly create: ClientRecoveryReplaceCreate;
      readonly compromised: boolean;
    }) =>
      preflightReplacement().pipe(
        Effect.andThen(
          recovery.replace({
            create: input.create,
            compromised: input.compromised,
            openWorkspaces: openReplacementWorkspaces,
          })
        )
      ),
    continueReplacement: (input: {
      readonly unlock: ClientRecoveryUnlock;
      readonly compromised: boolean;
    }) =>
      recovery.continueReplacement({
        unlock: input.unlock,
        compromised: input.compromised,
        openWorkspaces: openReplacementWorkspaces,
      }),
    abandonReplacement: () => recovery.abandonReplacement({ openAbandonWorkspaces }),
    /** Open the vault and report only its non-secret identity and live workspace count. */
    inspect: (unlock: ClientRecoveryUnlock) =>
      recovery.withVault(unlock, false, (vault) =>
        Effect.map(vault.readIndex(), (index) => ({
          vaultId: vault.vaultId,
          workspaces: index.value.entries.filter((entry) => !entry.retired).length,
        }))
      ),
    passkeys: (unlock: ClientRecoveryUnlock) => recovery.withVault(unlock, false, passkeyState),
    /** An unfinished removal is reported as such, never as removed or as a plain failure.
     * A confirmed removal stands even when the list cannot be read again: it is returned
     * without lists, so the caller drops its old list and reads it with a fresh unlock. */
    removePasskey: (
      unlock: ClientRecoveryUnlock,
      entryId: string
    ): Effect.Effect<({ removed: boolean } & RecoveryPasskeyState) | { removed: true }, unknown> =>
      recovery.withVault(unlock, true, (vault) =>
        Effect.gen(function* () {
          const removed = yield* Effect.exit(vault.removePasskey(entryId));
          const state = yield* Effect.exit(passkeyState(vault));
          if (Exit.isFailure(state)) {
            if (Exit.isSuccess(removed)) return { removed: true as const };
            return yield* Effect.failCause(removed.cause);
          }
          if (
            Exit.isFailure(removed) &&
            !state.value.pending.some((row) => row.entryId === entryId)
          )
            return yield* Effect.failCause(removed.cause);
          return { removed: Exit.isSuccess(removed), ...state.value };
        })
      ),
    restore: (
      unlock: ClientRecoveryUnlock,
      selected: readonly string[],
      observe?: Observe,
      prefetchedPlan?: RecoveryWorkspacePlan
    ) => batch('restore', unlock, [...selected], observe, prefetchedPlan),
    setup: (unlock: ClientRecoveryUnlock, selected: readonly string[], observe?: Observe) =>
      batch('setup', unlock, [...selected], observe),
    /** Create the account's first vault with a passkey and set up the selected workspaces
     * from that same open vault: two passkey prompts (register, then the PRF check) instead
     * of a third one to unlock the vault again for setup. `onCreated` hears the public vault
     * ID as soon as the vault exists, before any workspace result. */
    createWithPasskeyAndSetup: (
      label: string,
      selected: readonly string[],
      observe?: Observe,
      onCreated?: (vaultId: string) => void
    ) =>
      batch(
        'setup',
        { createPasskey: label, ...(onCreated ? { onCreated } : {}) },
        [...selected],
        observe
      ),
    dispose: () => {
      disposed = true;
      pins.close();
      recovery.dispose();
    },
  };
}
