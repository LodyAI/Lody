import {
  Cause,
  Context,
  Effect,
  Exit,
  Fiber,
  FiberSet,
  Layer,
  Scope,
  Semaphore,
  Result,
} from 'effect';
import {
  VerifiedLedger,
  makeWorkspaceRecovery,
  memoryRecoveryEpochKeys,
  type LedgerJoin,
} from '@lody/e2ee-core';
import {
  wipeRecoveryPackage,
  accountUserId,
  prepareMemberJoin,
  type JoinAnchor,
} from '@lody/e2ee-core/protocol';
import type { E2eeMemberOffer } from '@lody/cloud-api';
import {
  computeMemberJoinRequestMac,
  decodeMemberKeyPackage,
  encodeMemberKeyPackage,
  memberPairingOffer,
  memberCheckpointHolds,
  memberPairingOfferFor,
  memberSafetyNumber,
  MemberOfferSchema,
} from './member';
import {
  prepareVaultRestore,
  recoveryRestoreProgress,
  retryDisplacedOriginal,
  scopedRecoveryVault,
  type PersonalHostRecoveryInput,
} from './recovery-restore';
import {
  Bytes,
  deviceIdHex,
  exportVerifiedState,
  hasVerifiedRecordHash,
  hasVerifiedTip,
  ledgerStateDigest,
  requireLedgerContinuation,
  restoreVerifiedState,
  type LedgerView,
} from '@lody/e2ee-core/protocol';
import {
  ClientApprovalEvidenceStore,
  ClientCustodyWriter,
  ClientInstallationStore,
  ClientPairingOriginalStore,
  DeviceIdentity,
  WorkspaceScope,
  LedgerJoinSource,
  LedgerPinStore,
  LedgerSync,
  LedgerViewSource,
  LedgerViewSourceError,
  type ClientInstallation,
} from '@lody/e2ee-core/services';
import {
  PersonalHostPlatform,
  PersonalHostRemote,
  type PersonalApproval,
  type PersonalExchange,
  type PersonalExchangeResponse,
} from './platform';
import {
  acquirePersonalCustody,
  decode,
  openPreparedIdentity,
  preparePersonalIdentityWithOpened,
  sameBinding,
  type PreparedPersonalIdentity,
} from './installation';
import { assertPersonalAdmission, verifyPersonalHistory, captureHistoryPages } from './admission';
import {
  decodeCheckpointOrigin,
  encodeCheckpointOrigin,
  joinWorkspaceFromAnchor,
  replayedMemberAdmission,
} from './checkpoint-join';
import { verifyPersonalRequest, type PersonalPairingOffer } from './pairing';
import { openPersonalSession } from './session';
import { fail, verifiedAccessLoss } from './errors';
import { boundedBy } from './deadline';
import { toHex, fromHex } from './bytes';
import { sha256 } from '@noble/hashes/sha2.js';

export const RETAINED_EVIDENCE_CHUNK_BYTES = 1024 * 1024;
export const RETAINED_STATE_MAX_BYTES = 512 * 1024 * 1024;
const encode = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
/** Account-wide pairing has no per-workspace offer: the identity is prepared before
 * any approver is known. Its fixed offer carries this placeholder endorser; the real
 * one comes, tag-authenticated, with the approval and replaces it when verifying. */
export const ACCOUNT_PAIRING_ENDORSER = '00'.repeat(32);
/** The fixed per-workspace offer behind an account-pairing identity, so every later
 * request and reopen finds the same identity and journal. */
export function accountPairingOffer(
  scope: { readonly workspaceId: string; readonly genesis: Bytes.GenesisHash },
  pin: { readonly genesisRecordHex: string; readonly membershipId: string },
  /** The lowercase signing key of the revoked identity this request replaces. Each
   * replacement gets its own fixed session, so the revoked key is never reused. */
  replacing?: string
): PersonalPairingOffer {
  const session = replacing
    ? `lody-e2ee/account-pairing-session/v1\0${scope.workspaceId}\0replaces\0${replacing}`
    : `lody-e2ee/account-pairing-session/v1\0${scope.workspaceId}`;
  return {
    version: 1,
    workspaceId: scope.workspaceId,
    genesisHash: toHex(scope.genesis.toBytes()),
    genesisRecordHex: pin.genesisRecordHex,
    endorser: ACCOUNT_PAIRING_ENDORSER,
    membershipId: pin.membershipId,
    pairingSessionId: toHex(sha256(new TextEncoder().encode(session))).slice(0, 32),
  };
}
const parse = <A>(v: Uint8Array) =>
  Effect.try({ try: () => decode(v) as A, catch: (cause) => fail('corrupt', cause) });
const key = (p: PreparedPersonalIdentity, purpose: 'claim' | 'approval') => ({
  ...p.binding,
  pairingSessionId: p.offer.pairingSessionId,
  purpose,
});
/** Portable host of a single independently pinned account/workspace/genesis. No background loop or product activation is implicit. */
export const makePersonalDeviceHost = Effect.fnUntraced(function* () {
  const sourcePlatform = yield* PersonalHostPlatform;
  const platform = Object.freeze({
    ...sourcePlatform,
    scope: Object.freeze({ ...sourcePlatform.scope }),
    confirmsMemberRemoval: sourcePlatform.confirmsMemberRemoval?.bind(sourcePlatform),
    custody: sourcePlatform.custody.bind(sourcePlatform),
    control: sourcePlatform.control.bind(sourcePlatform),
    keys: sourcePlatform.keys.bind(sourcePlatform),
    privateKeys: sourcePlatform.privateKeys?.bind(sourcePlatform),
    evidence: sourcePlatform.evidence.bind(sourcePlatform),
    rpc: sourcePlatform.rpc?.bind(sourcePlatform),
    contentToken: sourcePlatform.contentToken?.bind(sourcePlatform),
    contentStreamGcToken: sourcePlatform.contentStreamGcToken?.bind(sourcePlatform),
    machineSharing: sourcePlatform.machineSharing?.bind(sourcePlatform),
    drainOld: sourcePlatform.drainOld?.bind(sourcePlatform),
  });
  const remote = yield* PersonalHostRemote,
    pairings = yield* ClientPairingOriginalStore,
    installations = yield* ClientInstallationStore,
    writer = yield* ClientCustodyWriter;
  if (
    remote.accountId !== platform.scope.accountId ||
    installations.scope.accountId !== platform.scope.accountId ||
    installations.scope.workspaceId !== platform.scope.workspaceId ||
    !installations.scope.genesis.equals(platform.scope.genesis)
  )
    return yield* fail('scope-mismatch');
  // Capture trusted factories/capabilities once. Later object mutation cannot redirect in-flight ownership.
  const exchange = remote.exchange.bind(remote),
    joinSource = remote.joinSource?.bind(remote),
    drainOld = platform.drainOld?.bind(platform);
  const parent = yield* Scope.Scope;
  const owner = yield* Scope.fork(parent),
    operations = yield* Scope.fork(parent);
  const fibers = yield* Scope.provide(FiberSet.make(), operations),
    serial = yield* Semaphore.make(1);
  let closed = false;
  const guard = Effect.suspend(() => (closed ? Effect.fail(fail('closed')) : Effect.void));
  // Remote calls run under the host's serial permit: each is bounded so a stalled relay
  // releases it. Originals are retained before every call; a retry resends those exact
  // bytes, and an unknown outcome never prepares another identity or key package.
  const bounded = boundedBy(platform.deadlines);
  const close = yield* Effect.cached(
    Effect.uninterruptible(
      Effect.gen(function* () {
        closed = true;
        const exits = [
          yield* Effect.exit(Scope.close(operations, Exit.void)),
          yield* Effect.exit(Scope.close(owner, Exit.void)),
        ];
        const reasons = exits.flatMap((e) => (Exit.isFailure(e) ? e.cause.reasons : []));
        if (reasons.length) yield* Effect.failCause(Cause.fromReasons(reasons));
      })
    )
  );
  yield* Effect.addFinalizer(() => close.pipe(Effect.orDie));
  const run = <A, E>(work: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      yield* guard;
      const fiber = yield* FiberSet.run(
        fibers,
        serial.withPermit(
          Effect.gen(function* () {
            yield* guard;
            const value = yield* work;
            yield* guard;
            return value;
          })
        )
      );
      return yield* Fiber.join(fiber);
    });
  const base = Context.make(PersonalHostPlatform, platform).pipe(
    Context.add(ClientInstallationStore, installations),
    Context.add(ClientCustodyWriter, writer),
    Context.add(ClientPairingOriginalStore, pairings)
  );
  const prepareScoped = (
    offer: PersonalPairingOffer,
    replacement = false,
    existingOnly = false,
    verifiedLostView?: LedgerView
  ) =>
    preparePersonalIdentityWithOpened(offer, replacement, existingOnly, verifiedLostView).pipe(
      Effect.provide(base)
    );
  const prepare = (
    offer: PersonalPairingOffer,
    replacement = false,
    existingOnly = false,
    verifiedLostView?: LedgerView
  ) =>
    Effect.scoped(
      prepareScoped(offer, replacement, existingOnly, verifiedLostView).pipe(
        Effect.map(({ prepared }) => prepared)
      )
    );
  const publicPrepared = (p: PreparedPersonalIdentity) =>
    Object.freeze({
      workspaceId: p.binding.workspaceId,
      pairingSessionId: p.offer.pairingSessionId,
      signingPublicKey: toHex(p.binding.device.toBytes()),
      requestHex: p.requestHex,
    });
  const withIdentity = <A, E, R>(
    p: PreparedPersonalIdentity,
    use: (
      identity: Effect.Success<ReturnType<typeof openPreparedIdentity>>
    ) => Effect.Effect<A, E, R>
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { custody } = yield* acquirePersonalCustody(p).pipe(Effect.provide(base));
        const identity = yield* openPreparedIdentity(p, custody);
        return yield* use(identity);
      })
    );
  const evidence = (
    p: PreparedPersonalIdentity,
    identity: Effect.Success<ReturnType<typeof openPreparedIdentity>>
  ) =>
    Layer.build(
      platform.evidence(p.binding).pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(WorkspaceScope, { genesis: p.binding.genesis }),
            Layer.succeed(DeviceIdentity, {
              signer: identity.device,
              ledgerSigner: identity.ledgerSigner,
              encryptionKeyPair: identity.device.encryption,
            })
          )
        )
      )
    ).pipe(Effect.map((ctx) => Context.get(ctx, ClientApprovalEvidenceStore)));
  type RetainedDescriptor = {
    kind: 'retained';
    headHex: string;
    length: number;
    stateDigestHex: string;
    offset: string;
  };
  const concatChunks = (chunks: readonly Uint8Array[]) => {
    const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const out = new Uint8Array(total);
    let pos = 0;
    for (const chunk of chunks) {
      out.set(chunk, pos);
      pos += chunk.byteLength;
    }
    return out;
  };
  const encodeRetainedChunks = (descriptor: RetainedDescriptor, bytes: Uint8Array) => {
    const chunks: Uint8Array[] = [encode({ version: 1, ...descriptor })];
    for (let pos = 0; pos < bytes.byteLength; pos += RETAINED_EVIDENCE_CHUNK_BYTES) {
      chunks.push(
        bytes.slice(pos, Math.min(pos + RETAINED_EVIDENCE_CHUNK_BYTES, bytes.byteLength))
      );
    }
    return chunks;
  };
  const decodeRetainedChunks = (chunks: readonly Uint8Array[]) => {
    if (chunks.length >= 2 && chunks[0]?.[0] === 0x7b) {
      try {
        const parsed = decode(chunks[0]) as Record<string, unknown>;
        if (
          parsed &&
          parsed.version === 1 &&
          parsed.kind === 'retained' &&
          typeof parsed.headHex === 'string' &&
          typeof parsed.length === 'number' &&
          typeof parsed.stateDigestHex === 'string' &&
          typeof parsed.offset === 'string'
        ) {
          return {
            header: {
              kind: 'retained' as const,
              headHex: parsed.headHex,
              length: parsed.length,
              stateDigestHex: parsed.stateDigestHex,
              offset: parsed.offset,
            },
            bytes: concatChunks(chunks.slice(1)),
          };
        }
      } catch {
        return { header: undefined, bytes: concatChunks(chunks) };
      }
    }
    return { header: undefined, bytes: concatChunks(chunks) };
  };
  const verifyApproval = (
    p: PreparedPersonalIdentity,
    descriptor: {
      kind: string;
      headHex?: string;
      length?: number;
      stateDigestHex?: string;
      offset?: string;
    },
    pages?: unknown,
    retainedBytes?: Uint8Array,
    checkpointJoin?: LedgerJoin
  ) =>
    Effect.gen(function* () {
      const request = yield* Effect.fromResult(verifyPersonalRequest(p.offer, p.requestHex));
      let approval: PersonalApproval;
      if (descriptor.kind === 'history' && Array.isArray(pages)) {
        const view = yield* verifyPersonalHistory(p.offer, pages);
        approval = { kind: 'history', offer: p.offer, pages, view };
      } else if (descriptor.kind === 'checkpoint' && checkpointJoin) {
        approval = {
          kind: 'checkpoint',
          offer: p.offer,
          origin: checkpointJoin.origin,
          view: checkpointJoin.view,
        };
      } else if (
        descriptor.kind === 'retained' &&
        retainedBytes instanceof Uint8Array &&
        typeof descriptor.headHex === 'string' &&
        typeof descriptor.length === 'number' &&
        Number.isSafeInteger(descriptor.length) &&
        descriptor.length >= 1 &&
        typeof descriptor.offset === 'string' &&
        descriptor.offset.length > 0
      ) {
        const head = yield* Effect.fromResult(Bytes.recordHash(fromHex(descriptor.headHex))).pipe(
          Effect.mapError((cause) => fail('corrupt', cause))
        );
        const expectedDigest =
          typeof descriptor.stateDigestHex === 'string'
            ? yield* Effect.fromResult(Bytes.recordHash(fromHex(descriptor.stateDigestHex))).pipe(
                Effect.mapError((cause) => fail('corrupt', cause))
              )
            : undefined;
        const view = yield* Effect.fromResult(
          restoreVerifiedState({
            bytes: retainedBytes,
            genesis: p.binding.genesis,
            head,
            length: descriptor.length,
            ...(expectedDigest ? { stateDigest: expectedDigest } : {}),
            budget: RETAINED_STATE_MAX_BYTES,
          })
        ).pipe(Effect.mapError((cause) => fail('corrupt', cause)));
        const stateDigest =
          expectedDigest ??
          (yield* Effect.fromResult(ledgerStateDigest(view)).pipe(
            Effect.mapError((cause) => fail('corrupt', cause))
          ));
        approval = {
          kind: 'retained',
          offer: p.offer,
          view,
          state: {
            bytes: new Uint8Array(retainedBytes),
            genesis: p.binding.genesis,
            head: view.head,
            length: view.length,
            stateDigest,
          },
          offset: descriptor.offset,
        };
      } else return yield* fail('approval-required');
      yield* Effect.fromResult(assertPersonalAdmission(p.binding, request, approval.view));
      return approval;
    });
  const loadApproval = (
    p: PreparedPersonalIdentity,
    preopened?: Effect.Success<ReturnType<typeof openPreparedIdentity>>
  ) => {
    const body = (identity: Effect.Success<ReturnType<typeof openPreparedIdentity>>) =>
      Effect.gen(function* () {
        const row = yield* pairings.load(key(p, 'approval'));
        if (!row) return yield* fail('approval-required');
        const saved = yield* parse<{
          version: number;
          offer: PersonalPairingOffer;
          requestHex: string;
          kind: string;
          headHex?: string;
          length?: number;
          stateDigestHex?: string;
          offset?: string;
        }>(row.original);
        if (
          saved.version !== 1 ||
          saved.requestHex !== p.requestHex ||
          JSON.stringify(saved.offer) !== JSON.stringify(p.offer)
        )
          return yield* fail('conflict');
        let pages: unknown;
        let retainedBytes: Uint8Array | undefined;
        let checkpointJoin: LedgerJoin | undefined;
        if (saved.kind === 'history') {
          const store = yield* evidence(p, identity),
            chunks = yield* store.load(p.offer.pairingSessionId);
          if (!chunks) return yield* fail('corrupt');
          pages = yield* Effect.forEach(chunks, (chunk) => parse(chunk));
        } else if (saved.kind === 'checkpoint') {
          const store = yield* evidence(p, identity),
            chunks = yield* store.load(p.offer.pairingSessionId);
          if (!chunks) return yield* fail('corrupt');
          checkpointJoin = yield* decodeCheckpointOrigin(p.binding.genesis, chunks);
        } else if (saved.kind === 'retained') {
          const store = yield* evidence(p, identity),
            chunks = yield* store.load(p.offer.pairingSessionId);
          if (!chunks || chunks.length === 0) return yield* fail('corrupt');
          retainedBytes = decodeRetainedChunks(chunks).bytes;
        }
        return yield* verifyApproval(p, saved, pages, retainedBytes, checkpointJoin);
      });
    return preopened ? Effect.scoped(body(preopened)) : withIdentity(p, body);
  };
  const isLegacyUpgradeReceipt = (row: { readonly receipt: Uint8Array | null } | null) =>
    Effect.gen(function* () {
      if (!row?.receipt) return false;
      const decoded = yield* parse<{ kind?: unknown }>(row.receipt).pipe(
        Effect.catch(() => Effect.succeed(null))
      );
      return decoded?.kind === 'upgrade-required';
    });
  const memberUpgradeRequired = new Set<string>();
  const isMissingMemberRequest = (cause: unknown): boolean => {
    const inspect = (value: unknown, depth: number): boolean => {
      if (!value || typeof value !== 'object' || depth > 4) return false;
      const obj = value as { reason?: unknown; code?: unknown; cause?: unknown };
      if (obj.reason === 'not-found') return true;
      if (
        typeof obj.code === 'string' &&
        /^(?:e2ee_)?(?:(?:member[-_]join|invite|invitation)[-_]not[-_]found|not[-_]found|member[-_]unauthorized)$/.test(
          obj.code
        )
      )
        return true;
      return inspect(obj.cause, depth + 1);
    };
    return inspect(cause, 0);
  };
  const acceptCheckpointWithIdentity = (
    p: PreparedPersonalIdentity,
    identity: Effect.Success<ReturnType<typeof openPreparedIdentity>>,
    joined: LedgerJoin,
    holds?: (view: LedgerView) => boolean
  ) =>
    Effect.gen(function* () {
      if (yield* pairings.load(key(p, 'approval'))) return yield* loadApproval(p, identity);
      const chunks = encodeCheckpointOrigin(joined.origin);
      const verified = yield* decodeCheckpointOrigin(p.binding.genesis, chunks);
      const descriptor = { kind: 'checkpoint' as const };
      const approval = yield* verifyApproval(p, descriptor, undefined, undefined, verified);
      if (holds && !holds(approval.view)) return yield* fail('conflict');
      const store = yield* evidence(p, identity);
      const recoverExisting = Effect.gen(function* () {
        const existing = yield* store.load(p.offer.pairingSessionId);
        if (!existing) return null;
        const recovered = yield* decodeCheckpointOrigin(p.binding.genesis, existing);
        const recoveredApproval = yield* verifyApproval(
          p,
          descriptor,
          undefined,
          undefined,
          recovered
        );
        if (holds && !holds(recoveredApproval.view)) return yield* fail('conflict');
        return recoveredApproval;
      });
      let finalApproval = yield* recoverExisting;
      if (!finalApproval) {
        const retained = yield* Effect.result(store.retain(p.offer.pairingSessionId, chunks));
        if (Result.isFailure(retained)) {
          const recoveredApproval = yield* recoverExisting;
          if (!recoveredApproval) return yield* Effect.fail(retained.failure);
          finalApproval = recoveredApproval;
        } else {
          finalApproval = approval;
        }
      }
      const cas = yield* Effect.result(
        pairings.compareAndSet(key(p, 'approval'), null, {
          revision: 1,
          original: encode({
            version: 1,
            offer: p.offer,
            requestHex: p.requestHex,
            ...descriptor,
          }),
          receipt: null,
        })
      );
      if (Result.isFailure(cas)) {
        if (yield* pairings.load(key(p, 'approval'))) return yield* loadApproval(p, identity);
        return yield* Effect.fail(cas.failure);
      }
      return finalApproval;
    });
  const exchangeOriginal = (p: PreparedPersonalIdentity, action: PersonalExchange['action']) =>
    withIdentity(p, (identity) =>
      Effect.gen(function* () {
        const original = {
          version: 1 as const,
          accountId: p.binding.accountId,
          workspaceId: p.binding.workspaceId,
          genesisHash: toHex(p.binding.genesis.toBytes()),
          pairingSessionId: p.offer.pairingSessionId,
          requestHex: p.requestHex,
        };
        const slot = key(p, 'claim');
        const previous = yield* pairings.load(slot);
        if (!previous)
          yield* pairings.compareAndSet(slot, null, {
            revision: 1,
            original: encode(original),
            receipt: null,
          });
        const row = yield* pairings.load(slot);
        if (!row || toHex(row.original) !== toHex(encode(original))) return yield* fail('conflict');
        let response: PersonalExchangeResponse;
        if (row.receipt && !(yield* isLegacyUpgradeReceipt(row)))
          response = yield* parse<PersonalExchangeResponse>(row.receipt);
        else {
          yield* guard;
          response = yield* bounded(exchange({ ...original, action }));
          yield* guard;
          response = yield* Effect.try({
            try: () => ({
              version: response.version,
              accountId: response.accountId,
              workspaceId: response.workspaceId,
              genesisHash: response.genesisHash,
              pairingSessionId: response.pairingSessionId,
              requestHex: response.requestHex,
              status: response.status,
              ...(response.history !== undefined
                ? { history: Result.getOrThrow(captureHistoryPages(response.history)) }
                : {}),
            }),
            catch: (cause) => fail('invalid-input', cause),
          });
        }
        // Explicit echo comparison before interpreting relay state. No foreign cleanup or identity replacement.
        if (
          !response ||
          response.version !== 1 ||
          Object.keys(original).some(
            (k) =>
              original[k as keyof typeof original] !== response[k as keyof PersonalExchangeResponse]
          ) ||
          !['pending', 'admitting', 'cancelled', 'conflict', 'approved'].includes(response.status)
        )
          return yield* fail('scope-mismatch');
        if (response.status === 'pending' || response.status === 'admitting')
          return { status: response.status } as const;
        if (response.status === 'approved') {
          if (yield* pairings.load(key(p, 'approval'))) {
            yield* loadApproval(p, identity);
            return { status: 'approved' as const };
          }
          if (response.history) {
            const descriptor = { kind: 'history' as const };
            yield* verifyApproval(p, descriptor, response.history);
            const store = yield* evidence(p, identity);
            yield* store.retain(
              p.offer.pairingSessionId,
              response.history.map((page) => encode(page))
            );
            yield* pairings.compareAndSet(key(p, 'approval'), null, {
              revision: 1,
              original: encode({
                version: 1,
                offer: p.offer,
                requestHex: p.requestHex,
                ...descriptor,
              }),
              receipt: null,
            });
          } else {
            if (!joinSource) return yield* fail('unsupported');
            const anchor: JoinAnchor =
              p.offer.checkpointPosition !== undefined && p.offer.checkpointHash !== undefined
                ? {
                    kind: 'checkpoint',
                    genesis: p.binding.genesis,
                    position: p.offer.checkpointPosition,
                    checkpointHash: Result.getOrThrow(
                      Bytes.recordHash(fromHex(p.offer.checkpointHash))
                    ),
                  }
                : { kind: 'genesis', genesis: p.binding.genesis };
            yield* guard;
            const joined = yield* bounded(
              joinWorkspaceFromAnchor({ anchor }).pipe(
                Effect.provide(Layer.succeed(LedgerJoinSource, joinSource(identity.credential)))
              )
            );
            yield* guard;
            yield* acceptCheckpointWithIdentity(p, identity, joined);
          }
          if (!row.receipt || (yield* isLegacyUpgradeReceipt(row))) {
            yield* pairings.compareAndSet(slot, row.revision, {
              ...row,
              revision: row.revision + 1,
              receipt: encode({ ...original, status: 'approved' }),
            });
          }
          return { status: 'approved' as const };
        }
        if (!row.receipt || (yield* isLegacyUpgradeReceipt(row))) {
          yield* pairings.compareAndSet(slot, row.revision, {
            ...row,
            revision: row.revision + 1,
            receipt: encode({ ...original, status: response.status }),
          });
        }
        return { status: response.status } as const;
      })
    );
  const activateReplacement = (p: PreparedPersonalIdentity, approval: PersonalApproval) =>
    Effect.gen(function* () {
      const previous = p.replacing;
      if (!previous) return undefined;
      if (
        !drainOld ||
        (approval.kind !== 'history' &&
          approval.kind !== 'checkpoint' &&
          approval.kind !== 'retained')
      )
        return yield* fail('unsupported');
      // Qualify existing durable pins with the replacement's actual full signed history before draining any healthy owner.
      const lost = yield* withIdentity(p, (identity) =>
        Effect.gen(function* () {
          const ctx = yield* Layer.build(
            platform.control(p.binding, identity.credential, approval)
          );
          const sync = Context.get(ctx, LedgerSync);
          const checked = yield* Layer.build(
            VerifiedLedger.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(WorkspaceScope, { genesis: p.binding.genesis }),
                  Layer.succeed(LedgerPinStore, Context.get(ctx, LedgerPinStore)),
                  Layer.succeed(LedgerViewSource, {
                    current: () =>
                      sync.current().pipe(
                        Effect.map((s) => s.view),
                        Effect.mapError((cause) => new LedgerViewSourceError({ cause }))
                      ),
                  })
                )
              )
            )
          );
          const view = yield* Context.get(checked, VerifiedLedger).current();
          yield* Effect.fromResult(requireLedgerContinuation(approval.view, view));
          yield* Effect.fromResult(assertPersonalAdmission(p.binding, identity.request, view));
          return verifiedAccessLoss(view, deviceIdHex(previous.deviceId)) !== null;
        })
      );
      yield* drainOld(previous);
      yield* guard;
      // The verified ledger holds both this device's admission and the signed removal of the
      // identity it replaces, so that identity's protection key goes first: a restart before
      // the switch below repeats both. A failed deletion never blocks the new pairing.
      if (lost)
        yield* Effect.scoped(
          acquirePersonalCustody({ binding: previous, offer: p.offer, replacing: null }).pipe(
            Effect.provide(base),
            Effect.flatMap(({ custody }) => custody.delete())
          )
        ).pipe(Effect.ignore);
      yield* writer.run(
        Effect.uninterruptible(
          Effect.gen(function* () {
            let old = yield* installations.read();
            if (old && sameBinding(old.binding, p.binding) && old.phase === 'ready')
              return undefined;
            if (!old || !sameBinding(old.binding, previous)) return yield* fail('conflict');
            if (old.phase !== 'retired') {
              old = { ...old, revision: old.revision + 1, phase: 'retired' };
              yield* installations.compareAndSet(old.revision - 1, old);
            }
            const next = {
              binding: p.binding,
              revision: old.revision + 1,
              phase: 'protected' as const,
              wrapped: p.wrapped,
            };
            yield* installations.replace({ binding: old.binding, revision: old.revision }, next);
            // A lost response is resumed through read; ordinary CAS never changes identity.
            yield* withIdentity({ ...p, replacing: null }, () => Effect.void);
            yield* installations.compareAndSet(next.revision, {
              ...next,
              revision: next.revision + 1,
              phase: 'ready',
            });
            return undefined;
          })
        )
      );
      return undefined;
    });
  /** This installation's account-pairing originals: the offer its current identity was
   * requested under, and the replacement candidate requested for it, if any. */
  const accountOriginals = (current: ClientInstallation) =>
    Effect.gen(function* () {
      const self = toHex(current.binding.device.toBytes());
      let own: PersonalPairingOffer | null = null;
      const bySession = new Map<
        string,
        {
          readonly offer: PersonalPairingOffer;
          readonly device: string;
          readonly deviceId: string;
        }
      >();
      let cursor: string | null = null;
      while (true) {
        const listed: Effect.Success<ReturnType<ClientPairingOriginalStore['Service']['list']>> =
          yield* pairings.list(current.binding, cursor, 64);
        for (const entry of listed.entries) {
          if (entry.key.purpose !== 'request') continue;
          const saved = yield* parse<{
            binding?: { device?: unknown; deviceId?: unknown; installationId?: unknown };
            offer?: PersonalPairingOffer;
          }>(entry.value.original);
          if (saved.offer?.endorser !== ACCOUNT_PAIRING_ENDORSER) continue;
          const mine =
            saved.binding?.device === self &&
            saved.binding.installationId === current.binding.installationId;
          if (mine) own = saved.offer;
          else if (
            typeof saved.binding?.device === 'string' &&
            typeof saved.binding?.deviceId === 'string'
          ) {
            bySession.set(saved.offer.pairingSessionId, {
              offer: saved.offer,
              device: saved.binding.device,
              deviceId: saved.binding.deviceId,
            });
          }
        }
        if (listed.next === null) break;
        if (listed.next === cursor) return yield* fail('corrupt');
        cursor = listed.next;
      }
      let candidate: PersonalPairingOffer | null = null;
      let candidateDevice: string | null = null;
      let candidateDeviceId: string | null = null;
      let chainDevice = self;
      const visited = new Set<string>();
      while (true) {
        const successor = accountPairingOffer(
          platform.scope,
          { genesisRecordHex: '', membershipId: '' },
          chainDevice
        ).pairingSessionId;
        if (visited.has(successor)) break;
        visited.add(successor);
        const next = bySession.get(successor);
        if (!next) break;
        candidate = next.offer;
        candidateDevice = next.device;
        candidateDeviceId = next.deviceId;
        chainDevice = next.device;
      }
      return { own, candidate, candidateDevice, candidateDeviceId, self };
    });
  /** The identity account pairing works with. A replacement is created only when the
   * complete signed history, verified here from the pinned genesis, classifies the
   * current identity as revoked or its member removed; the revoked key is never reused.
   * Without that evidence the current or pending identity is reused as before. */
  const accountIdentity = (
    pin: { genesisRecordHex: string; membershipId: string },
    history?: unknown,
    verifiedView?: LedgerView
  ) =>
    Effect.gen(function* () {
      const base = accountPairingOffer(platform.scope, pin);
      const current = yield* installations.read();
      if (!current) return yield* prepare(base);
      const { own, candidate, candidateDevice, candidateDeviceId, self } =
        yield* accountOriginals(current);
      const view =
        verifiedView !== undefined
          ? verifiedView
          : history !== undefined
            ? yield* verifyPersonalHistory(base, history)
            : undefined;
      if (candidate) {
        if (view !== undefined && candidateDevice && candidateDeviceId) {
          const parsedCandidateId = yield* Effect.fromResult(
            Bytes.deviceId(fromHex(candidateDeviceId))
          ).pipe(Effect.mapError(() => fail('corrupt')));
          if (verifiedAccessLoss(view, deviceIdHex(parsedCandidateId))) {
            return yield* prepare(
              accountPairingOffer(platform.scope, pin, candidateDevice),
              true,
              false,
              view
            );
          }
        }
        return yield* prepare(candidate, true, true);
      }
      if (view !== undefined && verifiedAccessLoss(view, deviceIdHex(current.binding.deviceId)))
        return yield* prepare(accountPairingOffer(platform.scope, pin, self), true, false, view);
      if (current.phase !== 'ready') return yield* prepare(base);
      return yield* prepare(own ?? base);
    });
  const sameChain = (a: LedgerView, b: LedgerView) =>
    a.length >= b.length
      ? Result.getOrElse(hasVerifiedTip(a, { head: b.head, length: b.length }), () => false)
      : Result.getOrElse(hasVerifiedTip(b, { head: a.head, length: a.length }), () => false);
  const recoverPriorApproval = (
    p: PreparedPersonalIdentity,
    priorChunks: readonly Uint8Array[],
    holds?: (view: LedgerView) => boolean
  ) =>
    Effect.gen(function* () {
      const decoded = decodeRetainedChunks(priorChunks);
      let priorApproval: PersonalApproval;
      let descriptor: { kind: 'history' } | RetainedDescriptor;
      if (decoded.header) {
        descriptor = decoded.header;
        priorApproval = yield* verifyApproval(p, decoded.header, undefined, decoded.bytes);
      } else {
        const priorPages = yield* Effect.forEach(priorChunks, (chunk) => parse(chunk));
        descriptor = { kind: 'history' as const };
        priorApproval = yield* verifyApproval(p, descriptor, priorPages);
      }
      if (holds && !holds(priorApproval.view)) return yield* fail('conflict');
      yield* pairings.compareAndSet(key(p, 'approval'), null, {
        revision: 1,
        original: encode({
          version: 1,
          offer: p.offer,
          requestHex: p.requestHex,
          ...descriptor,
        }),
        receipt: null,
      });
      return priorApproval;
    });
  /** Verify the complete signed history and this identity's admission, then retain
   * the pages and the approval original. */
  const acceptHistoryFor = (
    p: PreparedPersonalIdentity,
    source: unknown,
    /** A further condition on the verified history, checked before anything is retained. */
    holds?: (view: LedgerView) => boolean
  ) =>
    Effect.gen(function* () {
      const pages = yield* Effect.fromResult(captureHistoryPages(source));
      const descriptor = { kind: 'history' as const };
      const approval = yield* verifyApproval(p, descriptor, pages);
      if (holds && !holds(approval.view)) return yield* fail('conflict');
      if (yield* pairings.load(key(p, 'approval'))) {
        const approved = yield* loadApproval(p);
        if (!sameChain(approved.view, approval.view) || (holds && !holds(approved.view)))
          return yield* fail('conflict');
        return approved;
      }
      return yield* withIdentity(p, (identity) =>
        Effect.gen(function* () {
          const store = yield* evidence(p, identity);
          const priorChunks = yield* store.load(p.offer.pairingSessionId);
          if (priorChunks && priorChunks.length > 0) {
            return yield* recoverPriorApproval(
              p,
              priorChunks,
              (priorView) => sameChain(priorView, approval.view) && (!holds || holds(priorView))
            );
          }
          yield* store.retain(
            p.offer.pairingSessionId,
            pages.map((page) => encode(page))
          );
          yield* pairings.compareAndSet(key(p, 'approval'), null, {
            revision: 1,
            original: encode({
              version: 1,
              offer: p.offer,
              requestHex: p.requestHex,
              ...descriptor,
            }),
            receipt: null,
          });
          return approval;
        })
      );
    });
  const acceptCheckpointFor = (
    p: PreparedPersonalIdentity,
    joined: LedgerJoin,
    holds?: (view: LedgerView) => boolean
  ) => withIdentity(p, (identity) => acceptCheckpointWithIdentity(p, identity, joined, holds));
  const acceptAccountCheckpoint = (input: {
    genesisRecordHex: string;
    membershipId: string;
    joined: LedgerJoin;
    offer?: PersonalPairingOffer;
  }) =>
    Effect.flatMap(
      input.offer ? prepare(input.offer) : accountIdentity(input, undefined, input.joined.view),
      (p) => acceptCheckpointFor(p, input.joined)
    );
  const acceptRetainedFor = (
    p: PreparedPersonalIdentity,
    view: LedgerView,
    offset: string,
    holds?: (view: LedgerView) => boolean
  ) =>
    Effect.gen(function* () {
      if (holds && !holds(view)) return yield* fail('conflict');
      if (yield* pairings.load(key(p, 'approval'))) {
        const approved = yield* loadApproval(p);
        if (!sameChain(approved.view, view) || (holds && !holds(approved.view)))
          return yield* fail('conflict');
        return approved;
      }
      return yield* withIdentity(p, (identity) =>
        Effect.gen(function* () {
          const store = yield* evidence(p, identity);
          const priorChunks = yield* store.load(p.offer.pairingSessionId);
          if (priorChunks && priorChunks.length > 0) {
            return yield* recoverPriorApproval(
              p,
              priorChunks,
              (priorView) => sameChain(priorView, view) && (!holds || holds(priorView))
            );
          }
          const exported = yield* Effect.fromResult(
            exportVerifiedState(view, RETAINED_STATE_MAX_BYTES)
          ).pipe(Effect.mapError((cause) => fail('corrupt', cause)));
          const descriptor: RetainedDescriptor = {
            kind: 'retained' as const,
            headHex: toHex(exported.head.toBytes()),
            length: exported.length,
            stateDigestHex: toHex(exported.stateDigest.toBytes()),
            offset,
          };
          const approval = yield* verifyApproval(p, descriptor, undefined, exported.bytes);
          if (holds && !holds(approval.view)) return yield* fail('conflict');
          yield* store.retain(
            p.offer.pairingSessionId,
            encodeRetainedChunks(descriptor, exported.bytes)
          );
          yield* pairings.compareAndSet(key(p, 'approval'), null, {
            revision: 1,
            original: encode({
              version: 1,
              offer: p.offer,
              requestHex: p.requestHex,
              ...descriptor,
            }),
            receipt: null,
          });
          return approval;
        })
      );
    });
  /** Account pairing (formats-v1 §17.2): verify the complete signed history and this
   * device's admission, then retain the pages and approval. */
  const acceptAccountHistory = (input: {
    genesisRecordHex: string;
    membershipId: string;
    pages: unknown;
    offer?: PersonalPairingOffer;
    admissionRecordHash?: Uint8Array;
  }) =>
    Effect.gen(function* () {
      const admissionHash = input.admissionRecordHash
        ? yield* Effect.fromResult(Bytes.recordHash(input.admissionRecordHash)).pipe(
            Effect.mapError((cause) => fail('corrupt', cause))
          )
        : undefined;
      const holds = admissionHash
        ? (view: LedgerView) =>
            Result.getOrElse(hasVerifiedRecordHash(view, admissionHash), () => false)
        : undefined;
      const p = yield* input.offer ? prepare(input.offer) : accountIdentity(input);
      return yield* acceptHistoryFor(p, input.pages, holds);
    });
  const prepareRetainedScoped = (offer: PersonalPairingOffer) =>
    prepareScoped(offer, false, true).pipe(
      Effect.catchIf(
        (error) => (error as { code?: string }).code === 'conflict',
        () => prepareScoped(offer, true, true)
      )
    );
  const accountOpenScoped = (offer: PersonalPairingOffer, existingOnly: boolean) =>
    Effect.gen(function* () {
      const retainedOrNew = (selected: PersonalPairingOffer) =>
        existingOnly ? prepareRetainedScoped(selected) : prepareScoped(selected);
      const current = yield* installations.read();
      if (!current || current.phase !== 'ready') return yield* retainedOrNew(offer);
      const { own, candidate } = yield* accountOriginals(current);
      if (candidate) {
        const result = yield* prepareScoped(candidate, true, true);
        if (yield* pairings.load(key(result.prepared, 'approval'))) return result;
      }
      return yield* retainedOrNew(own ?? offer);
    });
  /** An existing identity for this offer, current or the replacement candidate a member
   * join after an ended one prepares; never creates one. */
  const prepareRetained = (offer: PersonalPairingOffer) =>
    Effect.scoped(prepareRetainedScoped(offer).pipe(Effect.map(({ prepared }) => prepared)));
  const restoreRecovery = (input: PersonalHostRecoveryInput) =>
    Effect.scoped(
      Effect.gen(function* () {
        const scopedVault = yield* scopedRecoveryVault(input.vault, input.reference);
        // Package authentication precedes allocating a local device or accepting server pins.
        const pin = yield* Effect.acquireUseRelease(
          scopedVault.readEntry(input.reference),
          (bundle) =>
            Effect.succeed({
              genesisHash: bundle.genesis,
              genesisRecordHex: toHex(bundle.trust.genesisRecord),
              membershipId: bundle.membershipId,
              trustHead: bundle.trust.head,
              trustLength: bundle.trust.length,
            }),
          (bundle) => Effect.sync(() => wipeRecoveryPackage(bundle))
        );
        if (pin.genesisHash !== toHex(platform.scope.genesis.toBytes()))
          return yield* fail('scope-mismatch');
        const offer = input.offer ? { ...input.offer } : accountPairingOffer(platform.scope, pin);
        if (
          offer.workspaceId !== platform.scope.workspaceId ||
          offer.genesisHash !== pin.genesisHash ||
          offer.genesisRecordHex !== pin.genesisRecordHex ||
          offer.membershipId !== pin.membershipId
        )
          return yield* fail('scope-mismatch');
        const trustTip = {
          head: Result.getOrThrow(Bytes.recordHash(fromHex(pin.trustHead))),
          length: pin.trustLength,
        };
        const readInitial = () =>
          input.ledger
            ? Effect.map(input.ledger(), (loaded) => {
                const isWrapped =
                  typeof loaded === 'object' &&
                  loaded !== null &&
                  'view' in loaded &&
                  typeof (loaded as { view?: unknown }).view === 'object';
                return {
                  pages: undefined as import('./admission').PersonalHistoryPages | undefined,
                  view: isWrapped ? (loaded as { view: LedgerView }).view : (loaded as LedgerView),
                  offset: isWrapped ? (loaded as { offset?: string }).offset : undefined,
                };
              })
            : Effect.flatMap(input.pages(), (pages) =>
                Effect.map(verifyPersonalHistory(offer, pages), (view) => ({
                  pages,
                  view,
                  offset: pages.at(-1)?.position,
                }))
              );
        let snapshot = yield* readInitial();
        if (!Result.getOrElse(hasVerifiedTip(snapshot.view, trustTip), () => false))
          return yield* fail('history-conflict');
        const initial = snapshot.view;
        let dirty = false;
        const current = () =>
          Effect.gen(function* () {
            if (!dirty) return snapshot.view;
            const next = yield* readInitial();
            yield* Effect.fromResult(requireLedgerContinuation(snapshot.view, next.view));
            if (!Result.getOrElse(hasVerifiedTip(next.view, trustTip), () => false))
              return yield* fail('history-conflict');
            snapshot = next;
            dirty = false;
            return next.view;
          });
        const user = yield* Effect.fromResult(accountUserId(platform.scope.accountId));
        const member = initial.inspectState().members.get(pin.membershipId);
        if (!member || !member.userId.equals(user)) return yield* fail('scope-mismatch');
        const account = offer.endorser === ACCOUNT_PAIRING_ENDORSER;
        const p = account
          ? yield* accountIdentity(pin, snapshot.pages, initial)
          : yield* prepare(offer);
        const lost = account ? null : verifiedAccessLoss(initial, deviceIdHex(p.binding.deviceId));
        if (lost) return yield* Effect.fail(lost);
        const progress = recoveryRestoreProgress(input.local, platform.scope.workspaceId);
        yield* progress.begin();
        const keys = memoryRecoveryEpochKeys();
        yield* Effect.addFinalizer(() => Effect.sync(() => keys.dispose()));
        const result = yield* withIdentity(p, (identity) =>
          Effect.gen(function* () {
            const plan = yield* prepareVaultRestore({
              vault: scopedVault,
              local: input.local,
              reference: input.reference,
              ports: (anchor) =>
                Effect.gen(function* () {
                  if (
                    !anchor.genesis.equals(p.binding.genesis) ||
                    toHex(anchor.membershipId.toBytes()) !== pin.membershipId
                  )
                    return yield* fail('scope-mismatch');
                  return {
                    personalSigner: identity.ledgerSigner,
                    ledger: current,
                    fetchCurrentEnvelope: input.fetchCurrentEnvelope,
                    installed: keys,
                    submitOriginalAsRecovery: (record, recovery, credential, evidence) =>
                      input
                        .submitOriginalAsRecovery(
                          record,
                          recovery,
                          credential,
                          evidence,
                          identity.request.credentialHash
                        )
                        .pipe(
                          Effect.ensuring(
                            Effect.sync(() => {
                              dirty = true;
                            })
                          )
                        ),
                    acquirePersonal: () => Effect.fail(fail('unsupported')),
                  };
                }),
            });
            const workflow = yield* makeWorkspaceRecovery(plan.workflow);
            return yield* retryDisplacedOriginal(
              workflow.restoreFromRecovery({
                personal: {
                  ...identity.device,
                  encryptionPublicKey: identity.device.enc,
                  ledgerSigner: identity.ledgerSigner,
                },
                submitOriginalAsRecovery: plan.submitOriginalAsRecovery,
              })
            );
          })
        );
        if (result.outcome !== 'Committed') return { outcome: result.outcome, offer };
        if (dirty) yield* current();
        const verifiedTip = { head: snapshot.view.head, length: snapshot.view.length };
        const holdsVerified = (view: LedgerView) =>
          view.length >= verifiedTip.length
            ? Result.getOrElse(hasVerifiedTip(view, verifiedTip), () => false)
            : Result.getOrElse(
                hasVerifiedTip(snapshot.view, { head: view.head, length: view.length }),
                () => false
              );
        const approval = input.ledger
          ? yield* acceptRetainedFor(
              p,
              snapshot.view,
              snapshot.offset ?? `p1:${platform.scope.workspaceId}:${snapshot.view.length}:0`,
              holdsVerified
            )
          : yield* acceptHistoryFor(p, snapshot.pages ?? (yield* input.pages()), holdsVerified);
        yield* activateReplacement(p, approval);
        // Only the admitted session installs recovered opaque keys, through the same
        // InstalledEpochKeys commitment/protection/readback boundary as normal reception.
        yield* openPersonalSession({ ...p, replacing: null }, approval, {
          recovered: keys.entries(),
          requiredTip: verifiedTip,
        }).pipe(Effect.provide(base));
        yield* progress.finish(result.partialEpochKey);
        return {
          outcome: 'Committed' as const,
          partialEpochKey: result.partialEpochKey,
          offer,
        };
      })
    );
  /** The member join retained for this identity: the exact invitation and its public
   * key package, written once before any network and reused on every retry. */
  type MemberOriginal = {
    version: 1;
    kind: 'member';
    offer: E2eeMemberOffer;
    keyPackageHex: string;
    requestMac?: string;
    /** Persisted as `false` before the initial relay submit; absent on legacy records (treated as submitted). */
    submitted?: boolean;
  };
  type MemberSubmittedMarker = {
    version: 1;
    kind: 'member-submitted';
    requestId: string;
    keyPackageHex: string;
  };
  const memberSubmittedKey = (p: PreparedPersonalIdentity) => ({
    ...p.binding,
    pairingSessionId: toHex(
      sha256(
        new TextEncoder().encode(`lody-e2ee/member-submit-receipt/v1\0${p.offer.pairingSessionId}`)
      )
    ).slice(0, 32),
    purpose: 'claim' as const,
  });
  const isMemberSubmitted = (p: PreparedPersonalIdentity, saved: MemberOriginal) =>
    Effect.gen(function* () {
      if (saved.submitted !== false) return true;
      const row = yield* pairings.load(memberSubmittedKey(p));
      if (!row) return false;
      const marker = yield* parse<MemberSubmittedMarker>(row.original).pipe(
        Effect.catch(() => Effect.succeed(null))
      );
      return Boolean(
        marker &&
        marker.version === 1 &&
        marker.kind === 'member-submitted' &&
        marker.requestId === p.offer.pairingSessionId &&
        marker.keyPackageHex === saved.keyPackageHex
      );
    });
  const markMemberSubmitted = (p: PreparedPersonalIdentity, saved: MemberOriginal) =>
    pairings.compareAndSet(memberSubmittedKey(p), null, {
      revision: 1,
      original: encode({
        version: 1,
        kind: 'member-submitted',
        requestId: p.offer.pairingSessionId,
        keyPackageHex: saved.keyPackageHex,
      } satisfies MemberSubmittedMarker),
      receipt: null,
    });
  const memberOriginal = (p: PreparedPersonalIdentity) =>
    Effect.gen(function* () {
      const row = yield* pairings.load(key(p, 'claim'));
      // A settled join (its terminal receipt written) is over: never pending or claimable.
      if (!row || (row.receipt && !(yield* isLegacyUpgradeReceipt(row)))) return null;
      const saved = yield* parse<MemberOriginal>(row.original);
      if (saved.version !== 1 || saved.kind !== 'member') return yield* fail('conflict');
      return saved;
    });
  /** Earlier member joins of this identity that the relay confirms ended (rejected,
   * cancelled, expired or revoked) get the exact terminal receipt the installation
   * accepts as settled, so the never-admitted device can request another membership.
   * An approved join is immutable. Only confirmed member removal permits a new
   * installation, whose own admission must be verified before activation. */
  const settleOtherMembers = (next: PersonalPairingOffer) =>
    Effect.gen(function* () {
      const current = yield* installations.read();
      if (!current) return false;
      let replace = false;
      let cursor: string | null = null;
      while (true) {
        const listed: Effect.Success<ReturnType<ClientPairingOriginalStore['Service']['list']>> =
          yield* pairings.list(current.binding, cursor, 64);
        for (const entry of listed.entries) {
          if (
            entry.key.purpose !== 'claim' ||
            entry.key.pairingSessionId === next.pairingSessionId ||
            (entry.value.receipt && !(yield* isLegacyUpgradeReceipt(entry.value)))
          )
            continue;
          const saved = yield* parse<{ kind?: string } & Partial<MemberOriginal>>(
            entry.value.original
          );
          if (saved.kind !== 'member') continue;
          if (yield* pairings.load({ ...entry.key, purpose: 'approval' })) {
            if (
              !platform.confirmsMemberRemoval ||
              !(yield* platform.confirmsMemberRemoval(current.binding, next))
            )
              return yield* fail('conflict');
            replace = true;
            continue;
          }
          const request = yield* pairings.load({ ...entry.key, purpose: 'request' });
          if (!request) return yield* fail('corrupt');
          const { requestHex } = yield* parse<{ requestHex: string }>(request.original);
          const port = platform.members;
          if (!port?.retire) return yield* fail('unsupported');
          yield* guard;
          const reply = yield* bounded(
            port.retire({
              token: saved.offer!.token,
              keyPackageHex: saved.keyPackageHex!,
            })
          );
          yield* guard;
          if (reply.state !== 'cancelled') return yield* fail('conflict');
          yield* pairings.compareAndSet(entry.key, entry.value.revision, {
            ...entry.value,
            revision: entry.value.revision + 1,
            receipt: encode({
              version: 1,
              accountId: entry.key.accountId,
              workspaceId: entry.key.workspaceId,
              genesisHash: toHex(entry.key.genesis.toBytes()),
              pairingSessionId: entry.key.pairingSessionId,
              requestHex,
              status: 'cancelled',
            }),
          });
          memberUpgradeRequired.delete(entry.key.pairingSessionId);
        }
        if (listed.next === null) break;
        if (listed.next === cursor) return yield* fail('corrupt');
        cursor = listed.next;
      }
      return replace;
    });
  const relay = () => {
    const port = platform.members;
    return port?.submit && port.claim
      ? Effect.succeed({ submit: port.submit.bind(port), claim: port.claim.bind(port) })
      : Effect.fail(fail('unsupported'));
  };
  /** Joining a team: sign a core JoinRequest with this workspace's prepared device and
   * submit its key package. The original is retained before the network; a retry of the
   * same invitation resubmits it and never signs another. */
  const prepareMember = (source: E2eeMemberOffer, options?: { readonly linkSecret?: string }) =>
    Effect.gen(function* () {
      const ports = yield* relay();
      const { p, offer, pairingOffer, saved, requestMac } = yield* Effect.scoped(
        Effect.gen(function* () {
          const offer = yield* Effect.try({
            try: () => MemberOfferSchema.parse(source),
            catch: (cause) => fail('invalid-input', cause),
          });
          if (
            offer.workspaceId !== platform.scope.workspaceId ||
            offer.genesisHash !== toHex(platform.scope.genesis.toBytes())
          )
            return yield* fail('scope-mismatch');
          const pairingOffer = yield* Effect.try({
            try: () => memberPairingOffer(platform.scope.accountId, offer),
            catch: (cause) => fail('invalid-input', cause),
          });
          const replace = yield* settleOtherMembers(pairingOffer);
          const { prepared: p, opened } = yield* prepareScoped(pairingOffer, replace).pipe(
            Effect.catchIf(
              (error) => !replace && (error as { code?: string }).code === 'conflict',
              () => prepareScoped(pairingOffer, true)
            )
          );
          let saved = yield* memberOriginal(p);
          if (saved && JSON.stringify(saved.offer) !== JSON.stringify(offer))
            return yield* fail('conflict');
          if (!saved) {
            const buildKeyPackage = (
              identity: Effect.Success<ReturnType<typeof openPreparedIdentity>>
            ) =>
              Effect.gen(function* () {
                const joined = yield* prepareMemberJoin({
                  genesis: p.binding.genesis,
                  requestId: Result.getOrThrow(
                    Bytes.requestId(fromHex(pairingOffer.pairingSessionId))
                  ),
                  userId: yield* Effect.fromResult(accountUserId(platform.scope.accountId)),
                  expiresAt: offer.expiresAt,
                  signer: identity.ledgerSigner,
                });
                // The identity already bound its credential to this request id.
                return encodeMemberKeyPackage({
                  evidence: joined.evidence,
                  credentialHash: identity.request.credentialHash,
                  bindingSignature: fromHex(identity.request.bindingSignature),
                });
              });
            // Reused identity buffers are wiped when this Scope closes before network I/O.
            const keyPackageHex = opened
              ? yield* buildKeyPackage(opened)
              : yield* withIdentity(p, buildKeyPackage);
            const mac =
              options?.linkSecret === undefined
                ? undefined
                : yield* Effect.try({
                    try: () =>
                      computeMemberJoinRequestMac({
                        linkSecret: options.linkSecret!,
                        workspaceId: offer.workspaceId,
                        genesisHash: offer.genesisHash,
                        token: offer.token,
                        keyPackageHex,
                      }),
                    catch: (cause) => fail('invalid-input', cause),
                  });
            const original: MemberOriginal = {
              version: 1,
              kind: 'member',
              offer,
              keyPackageHex,
              ...(mac === undefined ? {} : { requestMac: mac }),
              submitted: false,
            };
            yield* pairings.compareAndSet(key(p, 'claim'), null, {
              revision: 1,
              original: encode(original),
              receipt: null,
            });
            saved = yield* memberOriginal(p);
            if (!saved || saved.keyPackageHex !== keyPackageHex) return yield* fail('conflict');
          }
          const requestMac =
            saved.requestMac ??
            (options?.linkSecret === undefined
              ? undefined
              : yield* Effect.try({
                  try: () =>
                    computeMemberJoinRequestMac({
                      linkSecret: options.linkSecret!,
                      workspaceId: offer.workspaceId,
                      genesisHash: offer.genesisHash,
                      token: offer.token,
                      keyPackageHex: saved!.keyPackageHex,
                    }),
                  catch: (cause) => fail('invalid-input', cause),
                }));
          return { p, offer, pairingOffer, saved, requestMac };
        })
      );
      yield* guard;
      const reply = yield* bounded(
        ports.submit({
          token: offer.token,
          keyPackageHex: saved.keyPackageHex,
          ...(requestMac === undefined ? {} : { requestMac }),
        })
      );
      yield* guard;
      if (
        reply.accountId !== platform.scope.accountId ||
        reply.workspaceId !== offer.workspaceId ||
        reply.keyPackageHex !== saved.keyPackageHex ||
        reply.requestId !== pairingOffer.pairingSessionId
      )
        return yield* fail('scope-mismatch');
      yield* markMemberSubmitted(p, saved);
      return { request: reply, offer: pairingOffer };
    });
  /** The join retained behind an identity offer: only an offer this account derived from
   * the retained invitation qualifies, so a personal pairing identity never reads as one. */
  const retainedMember = (pairingOffer: PersonalPairingOffer) =>
    Effect.gen(function* () {
      const current = yield* installations.read();
      if (!current) return null;
      // Older clients pinned the new invitation before conflicting on the old approval.
      // Only a missing request index is an orphan. Never discard a failed reopen.
      if (
        platform.confirmsMemberRemoval &&
        !(yield* pairings.load({
          ...current.binding,
          pairingSessionId: pairingOffer.pairingSessionId,
          purpose: 'request',
        })) &&
        (yield* platform.confirmsMemberRemoval(current.binding, pairingOffer))
      )
        return null;
      const p = yield* prepareRetained(pairingOffer);
      const saved = yield* memberOriginal(p);
      if (!saved) return null;
      // Compare with the request id this join was signed for, not a fresh derivation: a join
      // retained before email ids became token-derived, or before offers were signed, keeps
      // its original request and stays claimable.
      const derived = yield* Effect.try({
        try: () =>
          memberPairingOfferFor(
            MemberOfferSchema.parse(saved.offer),
            toHex(decodeMemberKeyPackage(saved.keyPackageHex).request.requestId.toBytes())
          ),
        catch: (cause) => fail('corrupt', cause),
      });
      if (JSON.stringify(derived) !== JSON.stringify(p.offer)) return yield* fail('conflict');
      return { p, saved };
    });
  /** The relay's `committed` is only a hint: admission is accepted from this device's
   * own verified full signed history, through the same approval original as pairing. */
  const claimMember = (
    pairingOffer: PersonalPairingOffer,
    requestId: string,
    recoveryAnchor?: { readonly checkpointPosition: number; readonly checkpointHash: string }
  ) =>
    Effect.gen(function* () {
      const ports = yield* relay();
      const found = yield* retainedMember(pairingOffer);
      if (!found || found.p.offer.pairingSessionId !== requestId)
        return yield* fail('approval-required');
      const { p, saved } = found;
      if (yield* pairings.load(key(p, 'approval'))) {
        yield* loadApproval(p);
        return { state: 'committed' as const };
      }
      if (recoveryAnchor !== undefined) {
        if (
          !Number.isSafeInteger(recoveryAnchor.checkpointPosition) ||
          recoveryAnchor.checkpointPosition < 0 ||
          !/^[0-9a-f]{64}$/.test(recoveryAnchor.checkpointHash)
        )
          return yield* fail('invalid-input');
      }
      yield* guard;
      const alreadySubmitted = yield* isMemberSubmitted(p, saved);
      const resubmitSaved = () =>
        bounded(
          ports.submit({
            token: saved.offer.token,
            keyPackageHex: saved.keyPackageHex,
            ...(saved.requestMac === undefined ? {} : { requestMac: saved.requestMac }),
          })
        );
      const reply = !alreadySubmitted
        ? yield* resubmitSaved()
        : yield* bounded(ports.claim({ workspaceId: p.binding.workspaceId, requestId })).pipe(
            Effect.catchIf(isMissingMemberRequest, () => resubmitSaved())
          );
      yield* guard;
      if (
        reply.accountId !== platform.scope.accountId ||
        reply.workspaceId !== p.binding.workspaceId ||
        reply.requestId !== requestId ||
        reply.keyPackageHex !== saved.keyPackageHex
      )
        return yield* fail('scope-mismatch');
      if (!alreadySubmitted) yield* markMemberSubmitted(p, saved);
      if (reply.state !== 'committed') return { state: reply.state };
      if (!joinSource) return yield* fail('unsupported');
      const invitation = yield* Effect.try({
        try: () => MemberOfferSchema.parse(saved.offer),
        catch: (cause) => fail('corrupt', cause),
      });
      const anchor: JoinAnchor = recoveryAnchor
        ? {
            kind: 'checkpoint',
            genesis: p.binding.genesis,
            position: recoveryAnchor.checkpointPosition,
            checkpointHash: Result.getOrThrow(
              Bytes.recordHash(fromHex(recoveryAnchor.checkpointHash))
            ),
          }
        : invitation.mode === 'email'
          ? { kind: 'first-use', genesis: p.binding.genesis }
          : {
              kind: 'checkpoint',
              genesis: p.binding.genesis,
              position: invitation.checkpointPosition,
              checkpointHash: Result.getOrThrow(
                Bytes.recordHash(fromHex(invitation.checkpointHash))
              ),
            };
      const joined = yield* withIdentity(p, (identity) =>
        Effect.gen(function* () {
          yield* guard;
          const result = yield* bounded(
            joinWorkspaceFromAnchor({ anchor }).pipe(
              Effect.provide(Layer.succeed(LedgerJoinSource, joinSource(identity.credential)))
            )
          ).pipe(
            Effect.tapError((error) =>
              (error as { code?: unknown }).code === 'upgrade-required'
                ? Effect.sync(() => {
                    memberUpgradeRequired.add(requestId);
                  })
                : Effect.void
            )
          );
          memberUpgradeRequired.delete(requestId);
          yield* guard;
          return result;
        })
      );
      if (recoveryAnchor !== undefined) {
        const proof = yield* Effect.try({
          try: () => decodeMemberKeyPackage(saved.keyPackageHex),
          catch: (cause) => fail('corrupt', cause),
        });
        if (
          !replayedMemberAdmission(joined, {
            requestId: proof.request.requestId,
            userId: proof.request.userId,
            controlPublicKey: proof.request.keyBundle.controlPublicKey,
            signingPublicKey: proof.request.keyBundle.signingPublicKey,
            encryptionPublicKey: proof.request.keyBundle.encryptionPublicKey,
            transportPublicKey: proof.request.keyBundle.transportPublicKey,
          })
        )
          return yield* fail('conflict');
      }
      yield* acceptCheckpointFor(
        p,
        joined,
        (view) => invitation.mode === 'email' || memberCheckpointHolds(view, invitation)
      );
      return { state: 'committed' as const };
    });
  /** Cancel a never-admitted member join on the relay and journal to allow another invitation. */
  const cancelMember = (pairingOffer: PersonalPairingOffer, expectedRequestId?: string) =>
    Effect.gen(function* () {
      const found = yield* retainedMember(pairingOffer);
      if (!found) return { state: 'cancelled' as const };
      const { p, saved } = found;
      if (expectedRequestId !== undefined && p.offer.pairingSessionId !== expectedRequestId)
        return yield* fail('conflict');
      if (yield* pairings.load(key(p, 'approval'))) return { state: 'committed' as const };
      const port = platform.members;
      if (!port?.retire) return yield* fail('unsupported');
      yield* guard;
      const reply = yield* bounded(
        port.retire({
          token: saved.offer.token,
          keyPackageHex: saved.keyPackageHex,
          cancelPending: true,
        })
      );
      yield* guard;
      if (reply.state !== 'cancelled') return { state: reply.state };
      const claimKey = key(p, 'claim');
      const currentClaim = yield* pairings.load(claimKey);
      if (currentClaim && !currentClaim.receipt) {
        yield* pairings.compareAndSet(claimKey, currentClaim.revision, {
          ...currentClaim,
          revision: currentClaim.revision + 1,
          receipt: encode({
            version: 1,
            accountId: claimKey.accountId,
            workspaceId: claimKey.workspaceId,
            genesisHash: toHex(claimKey.genesis.toBytes()),
            pairingSessionId: claimKey.pairingSessionId,
            requestHex: p.requestHex,
            status: 'cancelled',
          }),
        });
      }
      memberUpgradeRequired.delete(p.offer.pairingSessionId);
      return { state: 'cancelled' as const };
    });
  return Object.freeze({
    close: () => close,
    /** Join a team from an independently transferred member invitation. Returns the
     * relay's request and the identity offer to retain for this workspace. */
    prepareMember: (offer: E2eeMemberOffer, options?: { readonly linkSecret?: string }) =>
      run(prepareMember(offer, options)),
    /** Accept this device's admission once its signed history shows it; the retained
     * identity offer then opens the workspace like any approved pairing. */
    claimMember: (
      pairingOffer: PersonalPairingOffer,
      requestId: string,
      recoveryAnchor?: { readonly checkpointPosition: number; readonly checkpointHash: string }
    ) => run(claimMember(pairingOffer, requestId, recoveryAnchor)),
    cancelMember: (pairingOffer: PersonalPairingOffer, expectedRequestId?: string) =>
      run(cancelMember(pairingOffer, expectedRequestId)),
    /** The retained invitation behind an identity offer, or null for a personal pairing. */
    memberJoin: (pairingOffer: PersonalPairingOffer) =>
      run(
        Effect.gen(function* () {
          const found = yield* retainedMember(pairingOffer);
          if (!found) return null;
          // This device's retained approval original exists only after its admission was
          // accepted from the verified history. It is a display hint for a reopened page,
          // which still claims once; it grants nothing.
          const joined = !!(yield* pairings.load(key(found.p, 'approval')));
          const upgradeRequired = memberUpgradeRequired.has(found.p.offer.pairingSessionId);
          const unsubmitted = !joined && !(yield* isMemberSubmitted(found.p, found.saved));
          return {
            offer: found.saved.offer,
            requestId: found.p.offer.pairingSessionId,
            safetyNumber: memberSafetyNumber(found.saved.keyPackageHex),
            ...(joined ? { joined: true as const } : {}),
            ...(unsubmitted ? { submitted: false as const } : {}),
            ...(upgradeRequired ? { upgradeRequired: true as const } : {}),
          };
        })
      ),
    /** Recover this pinned workspace from an authenticated vault; no private key escapes. */
    restoreRecovery: (input: PersonalHostRecoveryInput) => run(restoreRecovery(input)),
    /** Account pairing: create or reuse this workspace's identity for a verified
     * genesis record and membership. Protection comes from the platform's custody. */
    /** `history`, when given, is the complete public signed history; it is verified here
     * and only decides whether a revoked identity gets its replacement. */
    prepareAccount: (pin: {
      genesisRecordHex: string;
      membershipId: string;
      history?: unknown;
      verifiedView?: LedgerView;
    }) => run(accountIdentity(pin, pin.history, pin.verifiedView).pipe(Effect.map(publicPrepared))),
    acceptAccountCheckpoint: (input: Parameters<typeof acceptAccountCheckpoint>[0]) =>
      run(Effect.asVoid(acceptAccountCheckpoint(input))),
    acceptAccountHistory: (input: Parameters<typeof acceptAccountHistory>[0]) =>
      run(Effect.asVoid(acceptAccountHistory(input))),
    prepare: (offer: PersonalPairingOffer, replacement = false) =>
      run(prepare(offer, replacement).pipe(Effect.map(publicPrepared))),
    begin: (offer: PersonalPairingOffer, replacement = false) =>
      run(Effect.flatMap(prepare(offer, replacement), (p) => exchangeOriginal(p, 'begin'))),
    claim: (offer: PersonalPairingOffer, replacement = false, existingOnly = false) =>
      run(
        Effect.gen(function* () {
          const p = yield* prepare(offer, replacement, existingOnly);
          const existing = yield* pairings.load(key(p, 'approval'));
          if (existing) {
            yield* loadApproval(p);
            return { status: 'approved' as const };
          }
          const result = yield* exchangeOriginal(p, 'claim');
          if (result.status === 'approved') yield* loadApproval(p);
          return result;
        })
      ),
    cancel: (offer: PersonalPairingOffer, replacement = false, existingOnly = false) =>
      run(
        Effect.flatMap(prepare(offer, replacement, existingOnly), (p) =>
          exchangeOriginal(p, 'cancel')
        )
      ),
    scope: platform.scope,
    deviceCredential: () =>
      run(
        Effect.scoped(
          Effect.gen(function* () {
            const current = yield* installations.read();
            if (!current) return null;
            const { own, candidate } = yield* accountOriginals(current);
            const selected = candidate ?? own;
            if (!selected) return null;
            const { prepared, opened } = yield* prepareRetainedScoped(selected);
            if (opened) return toHex(opened.credential);
            return yield* withIdentity(prepared, (identity) =>
              Effect.succeed(toHex(identity.credential))
            );
          })
        )
      ),
    capabilities: Object.freeze({
      rpc: !!platform.rpc,
      iroh: !!(platform.rpc && platform.iroh),
      contentToken: !!platform.contentToken,
      machineSharing: !!platform.machineSharing,
      members: !!platform.members,
      memberJoin: !!(platform.members?.submit && platform.members.claim && joinSource),
    }),
    open: (offer: PersonalPairingOffer, replacement = false, existingOnly = false) =>
      run(
        Effect.gen(function* () {
          let ownedScope: Scope.Closeable | null = yield* Scope.fork(owner);
          const takeScope = (): Scope.Closeable => {
            const scope = ownedScope;
            ownedScope = null;
            return scope!;
          };
          const closeOwned = () =>
            ownedScope ? Scope.close(takeScope(), Exit.void).pipe(Effect.orDie) : Effect.void;
          return yield* Effect.gen(function* () {
            // A member join's replacement identity opens, and is activated, from its offer.
            const { prepared: p, opened } = yield* (
              !replacement && offer.endorser === ACCOUNT_PAIRING_ENDORSER
                ? accountOpenScoped(offer, existingOnly)
                : existingOnly && !replacement
                  ? prepareRetainedScoped(offer)
                  : prepareScoped(offer, replacement, existingOnly)
            ).pipe(Scope.provide(ownedScope!));
            const approval = yield* loadApproval(p, opened);
            if (p.replacing) {
              yield* closeOwned();
              yield* activateReplacement(p, approval);
              yield* guard;
              return yield* Scope.provide(
                openPersonalSession({ ...p, replacing: null }, approval).pipe(Effect.provide(base)),
                owner
              );
            }
            yield* guard;
            const preopened = opened ? { identity: opened, scope: takeScope() } : undefined;
            if (!preopened) yield* closeOwned();
            return yield* Scope.provide(
              openPersonalSession({ ...p, replacing: null }, approval, { preopened }).pipe(
                Effect.provide(base)
              ),
              owner
            );
          }).pipe(Effect.onExit((exit) => (Exit.isFailure(exit) ? closeOwned() : Effect.void)));
        })
      ),
  });
});
