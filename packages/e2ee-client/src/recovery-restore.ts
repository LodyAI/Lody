/** Authenticated recovery helpers for personal-device hosts. Explicit recovery
 * preserves admission and custody checks; product rollout belongs to the host. */
import { Effect, Exit, Result, Schema, type Scope } from 'effect';
import {
  Bytes,
  makeWorkspaceRecovery,
  RecoveryVaultError,
  type LedgerView,
  type RecoveryEntryReference,
  type RecoveryPrivatePackage,
  type RecoveryVault,
  type WorkspaceRecoveryInput,
  type WorkspaceRestorePlan,
} from '@lody/e2ee-core';
import {
  exportVerifiedState,
  extendLedgerEffect,
  hashRecordBytes,
  hasVerifiedTip,
  requireLedgerContinuation,
  restoreVerifiedState,
  verifyLedgerEffect,
  wipeRecoveryPackage,
} from '@lody/e2ee-core/protocol';
import { fromHex, toHex } from './bytes';

const copyRecoveryPackage = (value: RecoveryPrivatePackage): RecoveryPrivatePackage => ({
  ...value,
  signatureSeed: new Uint8Array(value.signatureSeed),
  transportPublic: new Uint8Array(value.transportPublic),
  encryptionPublic: new Uint8Array(value.encryptionPublic),
  transportPrivate: new Uint8Array(value.transportPrivate),
  encryptionPrivate: new Uint8Array(value.encryptionPrivate),
  credentialSecret: new Uint8Array(value.credentialSecret),
  trust: { ...value.trust, genesisRecord: new Uint8Array(value.trust.genesisRecord) },
});

/**
 * Scope-bound wrapper around `vault` that reads and decrypts `reference` at most once
 * within a single restore attempt, returning owned copies to each caller and wiping the
 * retained copy when the enclosing Scope closes.
 */
export const scopedRecoveryVault = (
  vault: RecoveryVault,
  reference: RecoveryEntryReference,
  initialIndex?: Effect.Success<ReturnType<RecoveryVault['readIndex']>>
): Effect.Effect<RecoveryVault, never, Scope.Scope> =>
  Effect.gen(function* () {
    let held: RecoveryPrivatePackage | undefined;
    let cachedIndex = initialIndex;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (held) {
          wipeRecoveryPackage(held);
          held = undefined;
        }
      })
    );
    return {
      ...vault,
      readIndex: () =>
        cachedIndex
          ? Effect.succeed(cachedIndex)
          : Effect.tap(vault.readIndex(), (index) =>
              Effect.sync(() => {
                cachedIndex = index;
              })
            ),
      readEntry: (ref) =>
        ref.entryId === reference.entryId && ref.digest === reference.digest
          ? held
            ? Effect.sync(() => copyRecoveryPackage(held!))
            : Effect.map(vault.readEntry(ref), (bundle) => {
                held = bundle;
                return copyRecoveryPackage(bundle);
              })
          : vault.readEntry(ref),
    };
  });

/** Workspaces this vault can restore: the live entries of its authenticated index. */
export const listVaultWorkspaces = (
  vault: RecoveryVault
): Effect.Effect<readonly RecoveryEntryReference[], unknown> =>
  vault.readIndex().pipe(Effect.map((index) => index.value.entries.filter((ref) => !ref.retired)));

/** What an authenticated package establishes, and the only input to the ports. */
export interface VaultRestoreAnchor {
  readonly genesis: Bytes.GenesisHash;
  readonly membershipId: Bytes.MembershipId;
  readonly recovery: Bytes.SigningPublicKey;
  readonly genesisRecord: Uint8Array;
  readonly trustTip?: { readonly head: Bytes.RecordHash; readonly length: number };
  readonly local?: WorkspaceRecoveryInput['local'];
}

/** The platform's connections, opened only once the package names the workspace. */
export interface VaultRestorePorts {
  /** The new personal device, created once the package names the workspace. */
  readonly personalSigner: WorkspaceRecoveryInput['personalSigner'];
  readonly ledger: () => Effect.Effect<LedgerView, unknown>;
  readonly fetchCurrentEnvelope: WorkspaceRecoveryInput['fetchCurrentEnvelope'];
  readonly installed: WorkspaceRecoveryInput['installed'];
  readonly submitOriginalAsRecovery: WorkspaceRestorePlan['submitOriginalAsRecovery'];
  readonly acquirePersonal: WorkspaceRestorePlan['acquirePersonal'];
}

export interface VaultRestoreInput {
  readonly vault: RecoveryVault;
  readonly local: WorkspaceRecoveryInput['local'];
  readonly reference: RecoveryEntryReference;
  readonly ports: (
    anchor: VaultRestoreAnchor
  ) => Effect.Effect<VaultRestorePorts, unknown, Scope.Scope>;
}

/**
 * Build a restore plan whose genesis comes only from the authenticated package.
 * Core then verifies the ledger from it, the package checkpoint and the current
 * available committed epoch before R admits the new device. Private keys are wiped here.
 */
export const prepareVaultRestore = Effect.fnUntraced(function* (input: VaultRestoreInput) {
  const { anchor, trust } = yield* Effect.acquireUseRelease(
    input.vault.readEntry(input.reference),
    (bundle) =>
      Effect.try({
        try: () => ({
          anchor: {
            genesis: Result.getOrThrow(Bytes.genesisHash(fromHex(bundle.genesis))),
            membershipId: Result.getOrThrow(Bytes.membershipId(fromHex(bundle.membershipId))),
            recovery: Result.getOrThrow(Bytes.signingPublicKey(bundle.transportPublic)),
            genesisRecord: new Uint8Array(bundle.trust.genesisRecord),
            trustTip: {
              head: Result.getOrThrow(Bytes.recordHash(fromHex(bundle.trust.head))),
              length: bundle.trust.length,
            },
            local: input.local,
          },
          trust: { ...bundle.trust, genesisRecord: new Uint8Array(bundle.trust.genesisRecord) },
        }),
        catch: () => new RecoveryVaultError({ code: 'authentication' }),
      }),
    (bundle) => Effect.sync(() => wipeRecoveryPackage(bundle))
  );
  const ports = yield* input.ports(anchor);
  const plan: WorkspaceRestorePlan = {
    workflow: {
      vault: input.vault,
      local: input.local,
      genesis: anchor.genesis,
      membershipId: anchor.membershipId,
      personalSigner: ports.personalSigner,
      ledger: ports.ledger,
      installed: ports.installed,
      trust,
      fetchCurrentEnvelope: ports.fetchCurrentEnvelope,
      // A restore submits only through R; setup belongs to a personal device.
      submitOriginal: () => Effect.fail(new RecoveryVaultError({ code: 'invalid-input' })),
    },
    submitOriginalAsRecovery: ports.submitOriginalAsRecovery,
    acquirePersonal: ports.acquirePersonal,
  };
  return plan;
});

/** One page of the service's ledger history. */
export interface RecoveryHistoryPage {
  readonly startIndex: number;
  readonly recordsHex: readonly string[];
  readonly nextCursor: string | null;
  readonly checkpoint: unknown;
  readonly position?: string;
}

/** Read a complete history without an arbitrary page-count cap; continuations carry the
 * cursor and fail closed if the server stalls or loops. */
export const readRecoveryHistory = Effect.fnUntraced(function* <P extends RecoveryHistoryPage, E>(
  read: (next?: {
    readonly cursor: string;
    readonly checkpoint: P['checkpoint'];
  }) => Effect.Effect<P, E>
) {
  const first = yield* read();
  const pages = [first];
  for (let cursor = first.nextCursor; cursor;) {
    const nextPage = yield* read({ cursor, checkpoint: first.checkpoint });
    pages.push(nextPage);
    if (nextPage.nextCursor === null) break;
    if (!nextPage.recordsHex.length || nextPage.nextCursor === cursor)
      return yield* Effect.fail(new RecoveryVaultError({ code: 'storage' }));
    cursor = nextPage.nextCursor;
  }
  return pages;
});

const RecoveryCheckpointSchema = Schema.Struct({ headHash: Schema.String, length: Schema.Number });
const RECOVERY_LEDGER_CHUNK_BYTES = 200 * 1024;
const RECOVERY_PERSIST_EVERY_PAGES = 16;
const RECOVERY_PERSIST_INTERVAL_MS = 5_000;

export interface PersistedRecoveryLedgerInput<P extends RecoveryHistoryPage, E> {
  readonly workspaceId: string;
  readonly genesis: Bytes.GenesisHash;
  readonly local: WorkspaceRecoveryInput['local'];
  readonly expectedTip?: { readonly head: Bytes.RecordHash; readonly length: number };
  readonly persistEveryPages?: number;
  readonly readPage: (
    query: { readonly fromIndex: number; readonly limit: number } | { readonly cursor: string }
  ) => Effect.Effect<P, E>;
}

export const persistedRecoveryLedgerWithOffset =
  <P extends RecoveryHistoryPage, E>(input: PersistedRecoveryLedgerInput<P, E>) =>
  () =>
    Effect.gen(function* () {
      const genesisHex = toHex(input.genesis.toBytes());
      const metaKey = `restore-ledger/${input.workspaceId}/meta`;
      const chunkPrefix = `restore-ledger/${input.workspaceId}/c/`;
      const chunkKey = (gen: number, length: number, headHex: string, index: number) =>
        `${chunkPrefix}${gen}/${length}/${headHex.slice(0, 16)}/${index}`;
      const legacyChunkKey = (gen: number, index: number) => `${chunkPrefix}${gen}/${index}`;
      const encodeJson = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
      const sameBytes = (a: Uint8Array, b: Uint8Array) =>
        a.byteLength === b.byteLength && a.every((byte, idx) => byte === b[idx]);
      const parseMeta = (raw: Uint8Array) => {
        try {
          const parsed = JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>;
          if (
            !parsed ||
            typeof parsed !== 'object' ||
            parsed.v !== 1 ||
            parsed.genesis !== genesisHex ||
            typeof parsed.length !== 'number' ||
            !Number.isSafeInteger(parsed.length) ||
            parsed.length < 1 ||
            typeof parsed.head !== 'string'
          )
            return undefined;
          const head = Bytes.recordHash(fromHex(parsed.head));
          if (Result.isFailure(head)) return undefined;
          const gen =
            typeof parsed.gen === 'number' && Number.isSafeInteger(parsed.gen) && parsed.gen >= 1
              ? parsed.gen
              : 0;
          const chunkCount =
            typeof parsed.chunkCount === 'number' &&
            Number.isSafeInteger(parsed.chunkCount) &&
            parsed.chunkCount >= 1
              ? parsed.chunkCount
              : undefined;
          const totalBytes =
            typeof parsed.totalBytes === 'number' &&
            Number.isSafeInteger(parsed.totalBytes) &&
            parsed.totalBytes >= 1
              ? parsed.totalBytes
              : undefined;
          let stateDigestHash: Bytes.RecordHash | undefined;
          if (typeof parsed.stateDigest === 'string') {
            try {
              const digest = Bytes.recordHash(fromHex(parsed.stateDigest));
              if (Result.isSuccess(digest)) stateDigestHash = digest.success;
            } catch {
              stateDigestHash = undefined;
            }
          }
          const offset =
            typeof parsed.offset === 'string' && parsed.offset.length > 0
              ? parsed.offset
              : undefined;
          return {
            v: 1 as const,
            genesis: genesisHex,
            gen,
            length: parsed.length,
            head: parsed.head,
            headHash: head.success,
            stateDigestHash,
            chunkCount,
            totalBytes,
            offset,
          };
        } catch {
          return undefined;
        }
      };
      const loadViewFromMeta = (
        parsed: NonNullable<ReturnType<typeof parseMeta>>
      ): Effect.Effect<LedgerView | undefined> =>
        Effect.result(
          Effect.gen(function* () {
            if (
              !parsed.stateDigestHash ||
              parsed.gen < 1 ||
              parsed.chunkCount === undefined ||
              parsed.totalBytes === undefined
            )
              return undefined;
            const chunks: Uint8Array[] = [];
            let total = 0;
            for (let i = 0; i < parsed.chunkCount; i++) {
              let chunk = yield* input.local.read(
                chunkKey(parsed.gen, parsed.length, parsed.head, i)
              );
              if (!chunk) chunk = yield* input.local.read(legacyChunkKey(parsed.gen, i));
              if (!chunk) return undefined;
              chunks.push(chunk);
              total += chunk.byteLength;
            }
            if (total !== parsed.totalBytes) return undefined;
            const combined = new Uint8Array(total);
            let offset = 0;
            for (const chunk of chunks) {
              combined.set(chunk, offset);
              offset += chunk.byteLength;
            }
            const loaded = yield* Effect.fromResult(
              restoreVerifiedState({
                bytes: combined,
                genesis: input.genesis,
                head: parsed.headHash,
                length: parsed.length,
                stateDigest: parsed.stateDigestHash,
              })
            );
            if (loaded.length !== parsed.length || toHex(loaded.head.toBytes()) !== parsed.head)
              return undefined;
            return loaded;
          })
        ).pipe(Effect.map((r) => (Result.isSuccess(r) ? r.success : undefined)));

      const reclaimOldChunks = (committedGen: number) =>
        Effect.gen(function* () {
          if (!input.local.delete) return;
          const entries = yield* input.local.list(chunkPrefix);
          for (const entry of entries) {
            const rest = entry.key.slice(chunkPrefix.length);
            const slash = rest.indexOf('/');
            if (slash <= 0) continue;
            const entryGen = Number(rest.slice(0, slash));
            if (Number.isSafeInteger(entryGen) && entryGen < committedGen) {
              yield* input.local.delete(entry.key);
            }
          }
        }).pipe(Effect.catch(() => Effect.void));

      let metaRaw = yield* input.local.read(metaKey);
      let nextGen = 1;
      let persistedPin: { readonly head: Bytes.RecordHash; readonly length: number } | undefined;
      let lastOffset: string | undefined;
      let view: LedgerView | undefined;

      if (metaRaw) {
        const parsed = parseMeta(metaRaw);
        if (parsed) {
          nextGen = parsed.gen + 1;
          persistedPin = { head: parsed.headHash, length: parsed.length };
          const loaded = yield* loadViewFromMeta(parsed);
          if (loaded) {
            if (
              input.expectedTip &&
              loaded.length >= input.expectedTip.length &&
              !Result.getOrElse(hasVerifiedTip(loaded, input.expectedTip), () => false)
            )
              return yield* Effect.fail(new RecoveryVaultError({ code: 'authentication' }));
            view = loaded;
            if (typeof parsed.offset === 'string' && parsed.offset.length > 0)
              lastOffset = parsed.offset;
          }
        }
      }

      const checkRequiredTips = (candidate: LedgerView, isTerminal: boolean) =>
        Effect.gen(function* () {
          if (
            input.expectedTip &&
            (isTerminal || candidate.length >= input.expectedTip.length) &&
            (candidate.length < input.expectedTip.length ||
              !Result.getOrElse(hasVerifiedTip(candidate, input.expectedTip), () => false))
          )
            return yield* Effect.fail(new RecoveryVaultError({ code: 'authentication' }));
          if (
            persistedPin &&
            (isTerminal || candidate.length >= persistedPin.length) &&
            (candidate.length < persistedPin.length ||
              !Result.getOrElse(hasVerifiedTip(candidate, persistedPin), () => false))
          )
            return yield* Effect.fail(new RecoveryVaultError({ code: 'authentication' }));
        });

      const persist = (
        current: LedgerView,
        currentOffset: string | undefined
      ): Effect.Effect<
        { readonly view: LedgerView; readonly offset: string | undefined },
        RecoveryVaultError
      > =>
        Effect.gen(function* () {
          if (persistedPin && current.length < persistedPin.length)
            return { view: current, offset: currentOffset };
          const target = current;
          const targetOffset = currentOffset;
          const storageError = () => new RecoveryVaultError({ code: 'storage' });
          for (let attempt = 0; attempt < 3; attempt++) {
            const exported = exportVerifiedState(target);
            if (Result.isFailure(exported)) return yield* Effect.fail(storageError());
            const bytes = exported.success.bytes;
            const stateDigestHex = toHex(exported.success.stateDigest.toBytes());
            const chunkCount = Math.ceil(bytes.byteLength / RECOVERY_LEDGER_CHUNK_BYTES);
            const gen = nextGen++;
            const headHex = toHex(target.head.toBytes());
            for (let i = 0; i < chunkCount; i++) {
              const start = i * RECOVERY_LEDGER_CHUNK_BYTES;
              const slice = bytes.slice(
                start,
                Math.min(start + RECOVERY_LEDGER_CHUNK_BYTES, bytes.byteLength)
              );
              const key = chunkKey(gen, target.length, headHex, i);
              const wrote = yield* input.local
                .compareAndSwap(key, null, slice)
                .pipe(Effect.mapError(storageError));
              if (wrote === 'Committed') continue;
              const existing = yield* input.local.read(key).pipe(Effect.mapError(storageError));
              if (!existing || !sameBytes(existing, slice))
                return yield* Effect.fail(storageError());
            }
            const nextMeta = encodeJson({
              v: 1,
              genesis: genesisHex,
              gen,
              length: target.length,
              head: headHex,
              stateDigest: stateDigestHex,
              chunkCount,
              totalBytes: bytes.byteLength,
              ...(targetOffset ? { offset: targetOffset } : {}),
            });
            const swapped = yield* input.local
              .compareAndSwap(metaKey, metaRaw, nextMeta)
              .pipe(Effect.mapError(storageError));
            if (swapped === 'Committed') {
              metaRaw = nextMeta;
              persistedPin = { head: target.head, length: target.length };
              yield* reclaimOldChunks(gen);
              return { view: target, offset: targetOffset };
            }
            const winningRaw = yield* input.local.read(metaKey).pipe(Effect.mapError(storageError));
            if (!winningRaw) return yield* Effect.fail(storageError());
            const winningMeta = parseMeta(winningRaw);
            if (!winningMeta)
              return yield* Effect.fail(new RecoveryVaultError({ code: 'authentication' }));
            metaRaw = winningRaw;
            nextGen = Math.max(nextGen, winningMeta.gen + 1);
            persistedPin = { head: winningMeta.headHash, length: winningMeta.length };
            const winningOffset =
              typeof winningMeta.offset === 'string' && winningMeta.offset.length > 0
                ? winningMeta.offset
                : undefined;
            const winningView = yield* loadViewFromMeta(winningMeta);
            if (!winningView) {
              if (target.length >= winningMeta.length) {
                if (
                  !Result.getOrElse(
                    hasVerifiedTip(target, {
                      head: winningMeta.headHash,
                      length: winningMeta.length,
                    }),
                    () => false
                  )
                )
                  return yield* Effect.fail(new RecoveryVaultError({ code: 'authentication' }));
                continue;
              }
              return yield* Effect.fail(storageError());
            }
            if (winningView.length >= target.length) {
              yield* Effect.fromResult(requireLedgerContinuation(target, winningView)).pipe(
                Effect.mapError(() => new RecoveryVaultError({ code: 'authentication' }))
              );
              yield* checkRequiredTips(winningView, false);
              return { view: winningView, offset: winningOffset };
            }
            yield* Effect.fromResult(requireLedgerContinuation(winningView, target)).pipe(
              Effect.mapError(() => new RecoveryVaultError({ code: 'authentication' }))
            );
          }
          return yield* Effect.fail(storageError());
        });

      let cursor: string | undefined;
      let dirty = false;
      let pagesSincePersist = 0;
      let lastPersistAt = Date.now();

      const persistEveryPages = Math.max(
        1,
        input.persistEveryPages ?? RECOVERY_PERSIST_EVERY_PAGES
      );
      const flushProgress = (force: boolean) =>
        Effect.gen(function* () {
          if (!dirty || !view) return false;
          const now = Date.now();
          if (
            !force &&
            pagesSincePersist < persistEveryPages &&
            now - lastPersistAt < RECOVERY_PERSIST_INTERVAL_MS
          )
            return false;
          const beforeLength = view.length;
          const persisted = yield* persist(view, lastOffset);
          view = persisted.view;
          lastOffset = persisted.offset;
          dirty = false;
          pagesSincePersist = 0;
          lastPersistAt = Date.now();
          return persisted.view.length > beforeLength;
        });

      const scan = Effect.gen(function* () {
        while (true) {
          const page = yield* cursor
            ? input.readPage({ cursor })
            : input.readPage({ fromIndex: view ? view.length : 0, limit: 129 });
          const boundary = yield* Effect.try({
            try: () =>
              Result.getOrThrow(
                Schema.decodeUnknownResult(RecoveryCheckpointSchema)(page.checkpoint)
              ),
            catch: () => new RecoveryVaultError({ code: 'storage' }),
          });
          if (!Number.isSafeInteger(boundary.length) || boundary.length < 1)
            return yield* Effect.fail(new RecoveryVaultError({ code: 'storage' }));
          const expectedStart = view ? view.length : 0;
          const pageEnd = page.startIndex + page.recordsHex.length;
          if (boundary.length < expectedStart)
            return yield* Effect.fail(new RecoveryVaultError({ code: 'authentication' }));
          if (cursor !== undefined) {
            if (page.startIndex !== expectedStart)
              return yield* Effect.fail(new RecoveryVaultError({ code: 'storage' }));
          } else if (
            page.startIndex > expectedStart ||
            (page.startIndex < expectedStart && pageEnd < expectedStart)
          ) {
            return yield* Effect.fail(new RecoveryVaultError({ code: 'storage' }));
          }
          const pageOffset =
            typeof page.position === 'string' && page.position.length > 0
              ? page.position
              : lastOffset;
          if (page.recordsHex.length > 0) {
            const allRecords = yield* Effect.try({
              try: () => page.recordsHex.map(fromHex),
              catch: () => new RecoveryVaultError({ code: 'authentication' }),
            });
            const skip = expectedStart - page.startIndex;
            if (skip > 0 && view) {
              if (!hashRecordBytes(allRecords[skip - 1]!).equals(view.head))
                return yield* Effect.fail(new RecoveryVaultError({ code: 'authentication' }));
            }
            const records = skip > 0 ? allRecords.slice(skip) : allRecords;
            if (records.length > 0) {
              const nextLength = expectedStart + records.length;
              if (nextLength > boundary.length)
                return yield* Effect.fail(new RecoveryVaultError({ code: 'authentication' }));
              const nextCheckpoint = {
                head: hashRecordBytes(records.at(-1)!),
                length: nextLength,
              };
              const candidate = yield* (
                view
                  ? extendLedgerEffect(view, records, nextCheckpoint)
                  : verifyLedgerEffect({
                      anchor: input.genesis,
                      records,
                      checkpoint: nextCheckpoint,
                    })
              ).pipe(Effect.mapError(() => new RecoveryVaultError({ code: 'authentication' })));
              if (
                page.nextCursor === null &&
                (candidate.length !== boundary.length ||
                  toHex(candidate.head.toBytes()) !== boundary.headHash)
              )
                return yield* Effect.fail(new RecoveryVaultError({ code: 'authentication' }));
              yield* checkRequiredTips(candidate, page.nextCursor === null);
              view = candidate;
              lastOffset = pageOffset;
              dirty = true;
              pagesSincePersist++;
              const advancedByPeer = yield* flushProgress(page.nextCursor === null);
              if (advancedByPeer) {
                cursor = undefined;
                continue;
              }
            }
          } else if (pageOffset) {
            lastOffset = pageOffset;
          }
          if (page.nextCursor === null) {
            if (
              !view ||
              view.length !== boundary.length ||
              toHex(view.head.toBytes()) !== boundary.headHash
            )
              return yield* Effect.fail(new RecoveryVaultError({ code: 'authentication' }));
            yield* checkRequiredTips(view, true);
            yield* flushProgress(true);
            return { view, ...(lastOffset ? { offset: lastOffset } : {}) };
          }
          if (!page.recordsHex.length || page.nextCursor === cursor)
            return yield* Effect.fail(new RecoveryVaultError({ code: 'storage' }));
          cursor = page.nextCursor;
        }
      });

      return yield* scan.pipe(Effect.onError(() => flushProgress(true).pipe(Effect.ignore)));
    }) as Effect.Effect<{ readonly view: LedgerView; readonly offset?: string }, unknown>;

export const persistedRecoveryLedger =
  <P extends RecoveryHistoryPage, E>(input: PersistedRecoveryLedgerInput<P, E>) =>
  () =>
    Effect.map(persistedRecoveryLedgerWithOffset(input)(), ({ view }) => view);

/** Replay the complete served history from the package's genesis. Each call rereads it,
 * because a restore must see its own admission. */
export const recoveryLedger =
  (input: {
    readonly genesis: Bytes.GenesisHash;
    readonly pages: () => Effect.Effect<readonly RecoveryHistoryPage[], unknown>;
  }) =>
  () =>
    Effect.gen(function* () {
      const pages = yield* input.pages();
      const { records, checkpoint } = yield* Effect.try({
        try: () => {
          const last = pages.at(-1);
          const point = Result.getOrThrow(
            Schema.decodeUnknownResult(RecoveryCheckpointSchema)(last?.checkpoint)
          );
          if (!Number.isSafeInteger(point.length) || point.length < 1 || last?.nextCursor !== null)
            throw new Error('invalid recovery checkpoint');
          const records: Uint8Array[] = [];
          for (const page of pages) {
            const boundary = Result.getOrThrow(
              Schema.decodeUnknownResult(RecoveryCheckpointSchema)(page.checkpoint)
            );
            if (page.startIndex !== records.length || boundary.length < records.length)
              throw new Error('inconsistent recovery page');
            records.push(...page.recordsHex.map(fromHex));
          }
          if (records.length !== point.length) throw new Error('incomplete recovery history');
          return {
            records,
            checkpoint: {
              head: Result.getOrThrow(Bytes.recordHash(fromHex(point.headHash))),
              length: point.length,
            },
          };
        },
        catch: () => new RecoveryVaultError({ code: 'authentication' }),
      });
      return yield* verifyLedgerEffect({ anchor: input.genesis, records, checkpoint });
    }) as Effect.Effect<LedgerView, unknown>;

const restoreProgressKey = (workspaceId: string) => `restore-progress/${workspaceId}`;
const RESTORE_OPEN = new TextEncoder().encode('open');
const RESTORE_PARTIAL = new TextEncoder().encode('partial');
const RESTORE_DONE = new TextEncoder().encode('done');
const isOpen = (value: Uint8Array | null) =>
  value !== null && new TextDecoder().decode(value) === 'open';

const isIncomplete = (value: Uint8Array | null) =>
  value !== null && ['open', 'partial'].includes(new TextDecoder().decode(value));

/** True until admission, adoption and current-epoch key recovery have completed.
 * Partial recovery stays retryable through R without another device admission. */
export const recoveryRestoreIncomplete = (
  local: WorkspaceRecoveryInput['local'],
  workspaceId: string
) => Effect.map(local.read(restoreProgressKey(workspaceId)), isIncomplete);

/** Durable progress of one workspace's restore, shared by `restoreVaultWorkspaces` and
 * the personal host's single-workspace restore. `begin` marks the restore open (a
 * finished marker from an earlier vault is reopened, so it cannot hide this attempt's
 * failure); `finish` records `partial` or `done` and fails as `conflict` when another
 * writer moved the marker, so an unrecorded restore is never reported as finished. */
export const recoveryRestoreProgress = (
  local: WorkspaceRecoveryInput['local'],
  workspaceId: string
) => {
  const key = restoreProgressKey(workspaceId);
  return {
    begin: () =>
      Effect.gen(function* () {
        const progress = yield* local.read(key);
        if (isOpen(progress)) return;
        const opened = yield* local.compareAndSwap(key, progress, RESTORE_OPEN);
        if (opened !== 'Committed')
          return yield* Effect.fail(new RecoveryVaultError({ code: 'conflict' }));
      }),
    finish: (partialEpochKey: boolean | undefined) =>
      Effect.gen(function* () {
        const finished = yield* local.compareAndSwap(
          key,
          RESTORE_OPEN,
          partialEpochKey === true ? RESTORE_PARTIAL : RESTORE_DONE
        );
        if (finished !== 'Committed')
          return yield* Effect.fail(new RecoveryVaultError({ code: 'conflict' }));
      }),
  };
};

/** One workspace a vault can restore onto this device. */
export interface RecoveryRestoreTarget {
  readonly id: string;
  readonly name: string;
  readonly genesisHash: string;
  /**
   * Whether this device already holds an identity for the workspace. `'unknown'` means the
   * check itself failed (for example a busy lease): nothing is restored over it, and the
   * workspace is reported `Failed` so the caller can retry, unless an earlier restore of
   * it is open or partial, which resumes as usual.
   */
  readonly hasIdentity: () => boolean | 'unknown';
  /** Optionally stage a raw first history page before package I/O, so independent
   * workspace reads can batch. This grants no trust and allocates no identity;
   * connect must authenticate it against the package and consume it only once. */
  readonly prepareHistory?: () => Effect.Effect<void>;
  /** Connect only once the authenticated package names the workspace. */
  readonly connect: (anchor: VaultRestoreAnchor) => Effect.Effect<
    VaultRestorePorts & {
      /** The new personal device: its transport identity, encryption key and ledger signer. */
      readonly personal: {
        readonly publicKey: Bytes.SigningPublicKey;
        readonly encryptionPublicKey: Bytes.EncryptionPublicKey;
        readonly ledgerSigner: VaultRestorePorts['personalSigner'];
      };
      readonly recovered: () => readonly (readonly [number, Bytes.EpochKey])[];
      /** Adopt the identity and install the keys. Must be safe to repeat. */
      readonly adopt: (
        recovered: readonly (readonly [number, Bytes.EpochKey])[]
      ) => Effect.Effect<void, unknown>;
    },
    unknown,
    Scope.Scope
  >;
}

/** One workspace's restore outcome. Only a committed restore can be partial: admitted,
 * with newer epoch keys still to be installed by a later restore. `Unconfirmed` is a
 * wait that ran out while the restore continues; `not-backed-up` means the vault has no
 * package for the workspace. */
export type RestoreOutcome =
  | { readonly outcome: 'Committed'; readonly partialEpochKey?: true }
  | {
      readonly outcome: 'Pending' | 'Conflict' | 'Unconfirmed' | 'not-backed-up';
      readonly partialEpochKey?: never;
    }
  | {
      readonly outcome: 'Failed';
      readonly partialEpochKey?: never;
      readonly code?: string;
    };

/** A workspace's restore result, keyed by ID because names repeat. */
export type VaultWorkspaceRestoreResult = RestoreOutcome & {
  readonly workspaceId: string;
  readonly name: string;
};

/** The outcome a restore workflow result reports, keeping its partial marker. */
export const restoreOutcome = (result: {
  readonly outcome: 'Committed' | 'Conflict' | 'Pending';
  readonly partialEpochKey?: boolean;
}): RestoreOutcome =>
  result.outcome === 'Committed'
    ? result.partialEpochKey === true
      ? { outcome: 'Committed', partialEpochKey: true }
      : { outcome: 'Committed' }
    : { outcome: result.outcome };

/** Run a recovery workflow again after `Conflict`. Core signs a new original only once the
 * verified ledger shows another record at its position, and then needs another run. */
export const retryDisplacedOriginal = <A extends { readonly outcome: string }, E, R>(
  work: Effect.Effect<A, E, R>
): Effect.Effect<A, E, R> =>
  Effect.gen(function* () {
    let result = yield* work;
    for (let retries = 0; retries < 3 && result.outcome === 'Conflict'; retries++)
      result = yield* work;
    return result;
  });

/**
 * Restore every workspace a vault covers and this account can name. The genesis comes
 * only from the authenticated package; ledger, checkpoint and key commitment are core's
 * checks. Durable progress keeps a workspace retryable until its keys are installed, and
 * one workspace's failure never stops the others.
 */
export const restoreVaultWorkspaces = Effect.fnUntraced(function* (input: {
  readonly vault: RecoveryVault;
  readonly local: WorkspaceRecoveryInput['local'];
  readonly targets: readonly RecoveryRestoreTarget[];
  /** Observation only, after that attempt's scope has drained. Observer failure cannot undo it. */
  readonly onResult?: (result: VaultWorkspaceRestoreResult) => Effect.Effect<void>;
}) {
  const results = new Map<number, VaultWorkspaceRestoreResult>();
  const report = Effect.fnUntraced(function* (
    position: number,
    result: VaultWorkspaceRestoreResult
  ) {
    results.set(position, result);
    if (input.onResult) yield* Effect.exit(input.onResult(result));
  });
  const lanes = new Map<
    string,
    Array<{ reference: RecoveryEntryReference; target: RecoveryRestoreTarget; position: number }>
  >();
  const references = yield* listVaultWorkspaces(input.vault);
  for (const [position, reference] of references.entries()) {
    const target = input.targets.find((row) => row.genesisHash === reference.genesis);
    if (!target) continue;
    const lane = lanes.get(target.id) ?? [];
    lane.push({ reference, target, position });
    lanes.set(target.id, lane);
  }
  // Different workspaces own separate journals/identities. Old membership
  // references for one workspace must retain their original serial order.
  yield* Effect.forEach(
    lanes.values(),
    (lane) =>
      Effect.gen(function* () {
        for (const { reference, target, position } of lane) {
          const progress = yield* input.local.read(restoreProgressKey(target.id));
          const identity = target.hasIdentity();
          if (identity === 'unknown' && !isIncomplete(progress)) {
            yield* report(position, {
              workspaceId: target.id,
              name: target.name,
              outcome: 'Failed',
            });
            continue;
          }
          if (identity === true && !isIncomplete(progress)) continue;
          if (target.prepareHistory) yield* target.prepareHistory();
          const attempt = Effect.scoped(
            Effect.gen(function* () {
              const marker = recoveryRestoreProgress(input.local, target.id);
              yield* marker.begin();
              let connected:
                | Effect.Success<ReturnType<RecoveryRestoreTarget['connect']>>
                | undefined;
              const plan = yield* prepareVaultRestore({
                vault: input.vault,
                local: input.local,
                reference,
                ports: (anchor) =>
                  Effect.tap(target.connect(anchor), (ports) =>
                    Effect.sync(() => {
                      connected = ports;
                    })
                  ),
              });
              const workflow = yield* makeWorkspaceRecovery(plan.workflow);
              const result = yield* retryDisplacedOriginal(
                workflow.restoreFromRecovery({
                  personal: connected!.personal,
                  submitOriginalAsRecovery: plan.submitOriginalAsRecovery,
                })
              );
              if (result.outcome === 'Committed') {
                yield* connected!.adopt(connected!.recovered());
                yield* marker.finish(result.partialEpochKey);
              }
              return restoreOutcome(result);
            })
          );
          const exit = yield* Effect.exit(attempt);
          yield* report(position, {
            workspaceId: target.id,
            name: target.name,
            ...(Exit.isSuccess(exit) ? exit.value : { outcome: 'Failed' as const }),
          });
        }
      }),
    { concurrency: 4, discard: true }
  );
  return [...results].sort(([a], [b]) => a - b).map(([, result]) => result);
});

/** Restore transport for a personal host. The host owns identity and installation;
 * these ports relay only signed history, R envelopes and the exact admission. */
export interface PersonalHostRecoveryInput {
  /** Exact retained offer when repairing an already admitted installation. It cannot replace package pins. */
  readonly offer?: import('./pairing').PersonalPairingOffer;
  readonly vault: RecoveryVault;
  readonly local: WorkspaceRecoveryInput['local'];
  readonly reference: RecoveryEntryReference;
  readonly pages: () => Effect.Effect<import('./admission').PersonalHistoryPages, unknown>;
  /** Optional persisted paged ledger reader (5D-2) that resumes R recovery across interruptions. */
  readonly ledger?: () => Effect.Effect<
    LedgerView | { readonly view: LedgerView; readonly offset?: string },
    unknown
  >;
  readonly fetchCurrentEnvelope: WorkspaceRecoveryInput['fetchCurrentEnvelope'];
  readonly submitOriginalAsRecovery: (
    ...args: [
      ...Parameters<WorkspaceRestorePlan['submitOriginalAsRecovery']>,
      deviceCredentialHash: string,
    ]
  ) => ReturnType<WorkspaceRestorePlan['submitOriginalAsRecovery']>;
}

/** Vault setup transports; personal signing and installed keys remain in the admitted session. */
export type PersonalRecoverySetupInput = Pick<
  WorkspaceRecoveryInput,
  'vault' | 'local' | 'fetchCurrentEnvelope'
> & {
  /** Skip the redundant leading control.refresh() when the caller just opened the session. */
  readonly skipInitialRefresh?: boolean;
  readonly submitOriginal: (
    ...args: Parameters<WorkspaceRecoveryInput['submitOriginal']>
  ) => Effect.Effect<
    import('@lody/e2ee-core').RecoverySubmitResult & {
      readonly historyPage?: import('@lody/cloud-api').E2eeWorkspaceHistoryPage;
    },
    unknown
  >;
};

/** Vault abandonment transports; revokes this device's journaled R without holding V. */
export type PersonalRecoveryAbandonInput = Pick<
  PersonalRecoverySetupInput,
  'local' | 'submitOriginal' | 'skipInitialRefresh'
> & {
  readonly vaultId: string;
};
