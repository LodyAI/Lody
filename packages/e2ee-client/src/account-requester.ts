import { Deferred, Effect, Exit, FiberMap, Layer, Result, Scope } from 'effect';
import type { LedgerJoin } from '@lody/e2ee-core';
import type {
  E2eeAppendRecordRequest,
  E2eeAppendRecordReply,
  E2eeWorkspaceHistoryPage,
  E2eeWorkspaceHistoryRequest,
  E2eeWorkspaceBatchReply,
  E2eeAccountPairingMailboxPreview,
} from '@lody/cloud-api';
import { BackendError, LedgerJoinSource, type KeyMailbox } from '@lody/e2ee-core/services';
import type { E2eeAccountPairingRuntime, E2eeWorkspaceRuntime } from '@lody/platform';
import {
  Bytes,
  accountUserId,
  decodeRecord,
  deviceIdHex,
  deviceIdOf,
  deviceTransportKey,
  evidenceKeyBundle,
  extendLedgerEffect,
  hashRecordBytes,
  hasVerifiedTip,
  possessionDigestOf,
  verifyDeviceEvidence,
  verifyLedger,
  type DecodedRecord,
  type LedgerView,
} from '@lody/e2ee-core/protocol';
import { admissionRecordHash as recordHashOf } from './account-pairing';
import type {
  AccountPairingApproverFilter,
  AccountPairingApproverBatch,
  AccountPairingApproverWorkspace,
  AccountPairingRequesterFilter,
  AccountPairingRequesterWorkspace,
} from './account-pairing';
import { verifyPersonalHistory } from './admission';
import { joinWorkspaceFromAdmission } from './checkpoint-join';
import type { makePersonalDeviceHost } from './host';
import { decodePersonalRequest } from './pairing';
import { fromHex, toHex } from './bytes';

/** One-shot authenticated-receiver input. Scope and cryptographic checks remain
 * in KeyReceiver; an absent/empty/mismatched preview delegates to the live mailbox. */
export function accountPairingMailboxPreview(
  mailbox: KeyMailbox['Service'],
  preview: E2eeAccountPairingMailboxPreview
): KeyMailbox['Service'] {
  let available = preview.items.length > 0;
  let statusAvailable = false;
  return {
    put: mailbox.put.bind(mailbox),
    read: mailbox.read.bind(mailbox),
    report: mailbox.report.bind(mailbox),
    repair: mailbox.repair.bind(mailbox),
    fetch: (epoch, cursor, limit) =>
      Effect.suspend(() => {
        const use =
          available && epoch === preview.epoch && cursor === null && preview.items.length <= limit;
        available = false;
        statusAvailable = use;
        if (!use) return mailbox.fetch(epoch, cursor, limit);
        return Effect.try({
          try: () => ({
            items: preview.items.map((item) => ({
              sender: item.sender,
              frame: fromHex(item.frameHex),
            })),
            next: null,
          }),
          catch: (cause) => cause,
        }).pipe(
          Effect.mapError(
            () => new BackendError({ service: 'KeyMailbox', reason: 'invalid-response' })
          )
        );
      }),
    status: (slot) =>
      Effect.suspend(() => {
        if (
          statusAvailable &&
          slot.genesis === preview.slot.genesis &&
          slot.epoch === preview.slot.epoch &&
          slot.recipient === preview.slot.recipient
        ) {
          return Effect.succeed({ ...preview.slot });
        }
        return mailbox.status(slot);
      }),
  };
}

/** Batch transport still delegates every original and local settlement to its
 * workspace's existing verifier. Missing/ambiguous batch replies use exact retries. */
export function makeAccountPairingBatch(ports: {
  history(
    items: E2eeWorkspaceHistoryRequest[]
  ): Effect.Effect<E2eeWorkspaceBatchReply<E2eeWorkspaceHistoryPage>, unknown>;
  append(
    items: E2eeAppendRecordRequest[]
  ): Effect.Effect<E2eeWorkspaceBatchReply<E2eeAppendRecordReply>, unknown>;
}): AccountPairingApproverBatch {
  const indexed = <A>(reply: E2eeWorkspaceBatchReply<A>, ids: readonly string[]) =>
    Effect.try({
      try: () => {
        if (
          reply.items.length !== ids.length ||
          new Set(reply.items.map((item) => item.workspaceId)).size !== ids.length ||
          reply.items.some((item) => !ids.includes(item.workspaceId))
        )
          throw fail('invalid-input');
        return new Map(reply.items.map((item) => [item.workspaceId, item]));
      },
      catch: (cause) => cause,
    });
  const ingest = (workspace: AccountPairingApproverWorkspace, page?: E2eeWorkspaceHistoryPage) =>
    page && workspace.ingestHistory
      ? workspace.ingestHistory(page)
      : (workspace.refresh?.() ?? Effect.fail(fail('unsupported')));
  return {
    refresh: Effect.fnUntraced(function* (workspaces) {
      const reply = yield* ports.history(
        workspaces.map((workspace) => ({
          workspaceId: workspace.workspaceId,
          ...(workspace.checkpoint?.position ? { after: workspace.checkpoint.position } : {}),
        }))
      );
      const items = yield* indexed(
        reply,
        workspaces.map((workspace) => workspace.workspaceId)
      );
      return new Map(
        yield* Effect.forEach(
          workspaces,
          (workspace) => {
            const item = items.get(workspace.workspaceId)!;
            return Effect.map(
              Effect.result(
                item.status === 'ok' ? ingest(workspace, item.result) : Effect.fail(fail(item.code))
              ),
              (result) => [workspace.workspaceId, result] as const
            );
          },
          { concurrency: 4 }
        )
      );
    }),
    append: Effect.fnUntraced(function* (workspaces) {
      const reply = yield* ports.append(
        workspaces.map(({ workspace, requestId, record, credentialHash, evidence }) => ({
          workspaceId: workspace.workspaceId,
          requestId,
          recordHex: toHex(record),
          evidenceHex: toHex(evidence),
          credentialHash: toHex(credentialHash),
        }))
      );
      const items = yield* indexed(
        reply,
        workspaces.map(({ workspace }) => workspace.workspaceId)
      );
      return new Map(
        yield* Effect.forEach(
          workspaces,
          ({ workspace, record }) => {
            const item = items.get(workspace.workspaceId)!;
            const settle = Effect.gen(function* () {
              if (item.status !== 'ok') return yield* Effect.fail(fail(item.code));
              yield* ingest(workspace, item.result.historyPage);
              if (!workspace.settleAppend) return yield* Effect.fail(fail('unsupported'));
              yield* workspace.settleAppend(record);
            });
            return Effect.map(
              Effect.result(settle),
              (result) => [workspace.workspaceId, result] as const
            );
          },
          { concurrency: 4 }
        )
      );
    }),
  };
}

/**
 * New-device side of account-wide pairing on a portable host (mobile, Web). The
 * shared workflow (`./account-pairing`) owns tags, expiry and terminal states; this
 * module turns one workspace's host into its requester port, and routes an account's
 * runtime calls to per-workspace runtimes. Identity protection is never chosen here:
 * each workspace host keeps its platform's own custody (Keychain/Keystore, web-crypto).
 */

const fail = (code: string) => Object.assign(new Error(`e2ee_${code}`), { code });
/** The snapshot endorser of an admission: its record signer's Ed25519 transport key, which
 * endorsements still name until phase 5 retires them. */
const endorserOf = (view: LedgerView, signer: Bytes.DeviceId): { endorser?: string } => {
  const key = deviceTransportKey(view, signer);
  return Result.isSuccess(key) ? { endorser: toHex(key.success.toBytes()) } : {};
};

/** The record in verified history pages whose hash is `hash`, if any. */
const admissionIn = (
  history: readonly E2eeWorkspaceHistoryPage[],
  hash: Uint8Array
): Uint8Array | undefined =>
  history
    .flatMap((page) => page.recordsHex)
    .map(fromHex)
    .find((bytes) => toHex(recordHashOf(bytes)) === toHex(hash));

/**
 * Whether a decoded record is an ordinary personal `admitDevice` (tag 4) that admits the
 * device this request asked for: the requested row's key bundle (its deviceId hashes all
 * four public keys), which must also be this device's retained key bundle, admitted as a
 * current personal device of this account's membership. The row's own `possess/v3`
 * evidence must verify for that membership; its digest may differ from the record's when
 * an admission still in force is delivered again for a newer request.
 */
const isRequestedDeviceActive = (
  view: LedgerView,
  decoded: DecodedRecord,
  membershipId: string,
  requested: { readonly possessionEvidence: Uint8Array }
): boolean => {
  const body = decoded.body;
  if (
    body.type !== 'ordinary' ||
    body.operation.type !== 'admitDevice' ||
    body.operation.kind !== 'personal'
  )
    return false;
  const asked = evidenceKeyBundle(requested.possessionEvidence);
  if (Result.isFailure(asked)) return false;
  const admittedId = toHex(deviceIdOf(body.operation.keyBundle));
  if (admittedId !== toHex(deviceIdOf(asked.success))) return false;
  const device = view.inspectState().devices.get(deviceIdHex(fromHex(admittedId)));
  if (device?.kind !== 'personal' || toHex(device.membershipId.toBytes()) !== membershipId)
    return false;
  return Result.isSuccess(
    verifyDeviceEvidence(requested.possessionEvidence, {
      genesis: view.genesis,
      targetMembershipId: device.membershipId,
      kind: 'personal',
      keyBundle: asked.success,
      possessionDigest: possessionDigestOf(requested.possessionEvidence),
    })
  );
};

const admitsIdentity = (
  view: LedgerView,
  decoded: DecodedRecord,
  membershipId: string,
  requested: { readonly possessionEvidence: Uint8Array },
  identity: AccountPairingIdentity
): boolean => {
  if (!isRequestedDeviceActive(view, decoded, membershipId, requested)) return false;
  const body = decoded.body;
  if (body.type !== 'ordinary' || body.operation.type !== 'admitDevice') return false;
  const retained = evidenceKeyBundle(identity.possessionEvidence);
  if (Result.isFailure(retained)) return false;
  return toHex(deviceIdOf(body.operation.keyBundle)) === toHex(deviceIdOf(retained.success));
};

/** The account-pairing identity of one workspace on this device. */
export interface AccountPairingIdentity {
  /** `possess/v3` evidence for `membershipId` (core `prepareDeviceAdmission`); it names
   * the device's key bundle, so the request row carries no separate keys. */
  readonly possessionEvidence: Uint8Array;
  readonly credentialHash: Uint8Array;
}

/**
 * One workspace's portable host, as account pairing uses it. Implemented by the
 * personal device host over its platform's custody; every method stays within that
 * one pinned account/workspace/genesis.
 */
export interface AccountPairingIdentityHost {
  readonly workspaceId: string;
  readonly genesisHash: string;
  /** Creates this workspace's identity once, or reuses the retained one, bound to
   * the verified genesis record and membership. `history` is the complete public signed
   * history the workflow verified; a host that verifies it again from its own pinned
   * genesis may prepare a replacement identity when it classifies the retained one as
   * revoked or its member removed. Without that classification nothing is replaced. */
  prepareAccountIdentity(pin: {
    readonly genesisRecordHex: string;
    readonly membershipId: string;
    readonly history?: readonly E2eeWorkspaceHistoryPage[];
    readonly verifiedView?: LedgerView;
  }): Effect.Effect<AccountPairingIdentity, unknown>;
  /** An unfinished per-workspace pairing exchange already journaled on this device. */
  pendingPersonalJoin(): Effect.Effect<{ readonly pairingSessionId: string } | null, unknown>;
  /** Installs from the complete verified history once it holds this device's approved
   * admission (formats-v1 §17.2). `pairingSessionId` keys the journal; `endorser` is the
   * signer of the authenticated admission record when it is an ordinary signed record. */
  acceptAccountHistory(input: {
    readonly genesisRecordHex: string;
    readonly membershipId: string;
    readonly pairingSessionId: string;
    readonly pages: readonly E2eeWorkspaceHistoryPage[];
    readonly admissionRecordHash?: Uint8Array;
    readonly endorser?: string;
  }): Effect.Effect<void, unknown>;
  /** Installs from a checkpoint-joined admission origin (specs/e2ee/snapshot-join.md). */
  acceptAccountCheckpoint?(input: {
    readonly genesisRecordHex: string;
    readonly membershipId: string;
    readonly pairingSessionId: string;
    readonly joined: LedgerJoin;
    readonly endorser?: string;
  }): Effect.Effect<void, unknown>;
  /** Optional: open and receive keys from a preview before refreshing if needed. */
  activate?(preview?: E2eeAccountPairingMailboxPreview): Effect.Effect<void, unknown>;
  isLocallyJoined?(): Effect.Effect<boolean, unknown>;
  deviceCredential?(): Effect.Effect<string | null, unknown>;
  readonly needsRevocationCheck?: boolean;
}

/** The portable personal device host of one workspace, as account pairing uses it.
 * Identity protection stays with the host's platform custody. */
export function personalHostAccountPairing(
  host: Pick<
    Effect.Success<ReturnType<typeof makePersonalDeviceHost>>,
    'scope' | 'prepareAccount' | 'acceptAccountHistory' | 'acceptAccountCheckpoint'
  > &
    Partial<Pick<Effect.Success<ReturnType<typeof makePersonalDeviceHost>>, 'deviceCredential'>>
): AccountPairingIdentityHost {
  return {
    workspaceId: host.scope.workspaceId,
    genesisHash: toHex(host.scope.genesis.toBytes()),
    prepareAccountIdentity: (pin) =>
      Effect.map(
        host.prepareAccount({
          genesisRecordHex: pin.genesisRecordHex,
          membershipId: pin.membershipId,
          ...(pin.history ? { history: pin.history } : {}),
          ...(pin.verifiedView ? { verifiedView: pin.verifiedView } : {}),
        }),
        (prepared) => {
          const request = decodePersonalRequest(prepared.requestHex);
          return {
            possessionEvidence: fromHex(request.possessionEvidence),
            credentialHash: fromHex(request.credentialHash),
          };
        }
      ),
    // Not tracked on portable hosts yet: an unfinished per-workspace join there is
    // not reported as blocked (recorded limit).
    pendingPersonalJoin: () => Effect.succeed(null),
    ...(host.deviceCredential ? { deviceCredential: host.deviceCredential } : {}),
    acceptAccountHistory: (input) =>
      host.acceptAccountHistory({
        genesisRecordHex: input.genesisRecordHex,
        membershipId: input.membershipId,
        pages: input.pages,
        ...(input.admissionRecordHash ? { admissionRecordHash: input.admissionRecordHash } : {}),
      }),
    acceptAccountCheckpoint: (input) =>
      host.acceptAccountCheckpoint({
        genesisRecordHex: input.genesisRecordHex,
        membershipId: input.membershipId,
        joined: input.joined,
      }),
  };
}

export interface AccountPairingWorkspaceHint {
  readonly workspaceId: string;
  readonly name: string;
  readonly genesisHash: string;
  readonly membershipId?: string;
}

/**
 * Requester ports for the shared workflow. For each workspace the device is not yet
 * in, the identity proves possession for the membership that the verified history
 * assigns to this account's crypto user. On accept, the admission record is found
 * by its tag-authenticated ledger hash and its signer becomes the endorser.
 */
export function makePortableAccountPairingRequester(input: {
  workspaces: () => readonly AccountPairingWorkspaceHint[];
  /** The workspace's host, or `null` when this device already has an active
   * personal identity there and needs no pairing. `hint` is the routing hint being listed. */
  host: (
    workspaceId: string,
    hint: AccountPairingWorkspaceHint
  ) => Effect.Effect<AccountPairingIdentityHost | null, unknown>;
  history: (
    request: E2eeWorkspaceHistoryRequest,
    options?: { readonly useDeviceCredential?: boolean }
  ) => Effect.Effect<E2eeWorkspaceHistoryPage, unknown>;
  /** Optional batch transport. Failed batches retain the single-history fallback. */
  historyBatch?: (
    items: E2eeWorkspaceHistoryRequest[]
  ) => Effect.Effect<E2eeWorkspaceBatchReply<E2eeWorkspaceHistoryPage>, unknown>;
  /** Positional history and streamed checkpoint snapshot routes for checkpoint-based account pairing. */
  joinSource?: (
    workspaceId: string,
    genesis: Bytes.GenesisHash,
    options?: { readonly useDeviceCredential?: boolean }
  ) => LedgerJoinSource['Service'];
  /** The signed-in account; its encoded user ID finds this account's ledger member. */
  accountId: string;
  diagnostics?: (tag: string, error: unknown) => void;
  /** Verifies the complete history from the trusted genesis pin; defaults to
   * `verifyPersonalHistory`. A host may map its failures to its own public codes. */
  verifyHistory?: (
    pin: { workspaceId: string; genesisHash: string; genesisRecordHex: string },
    pages: readonly E2eeWorkspaceHistoryPage[]
  ) => Effect.Effect<LedgerView, unknown>;
}): (
  hints?: readonly AccountPairingWorkspaceHint[],
  filter?: AccountPairingRequesterFilter
) => Effect.Effect<readonly AccountPairingRequesterWorkspace[], unknown> {
  const remember = input.diagnostics ?? (() => {});
  const cachedByWorkspace = new Map<
    string,
    {
      genesisHash: string;
      genesisRecordHex: string;
      history: E2eeWorkspaceHistoryPage[];
      view: LedgerView;
      length: number;
      headHash: string;
      position: string;
    }
  >();
  const firstPages = new Map<string, E2eeWorkspaceHistoryPage>();
  const cachedAdmissions = new Map<
    string,
    Effect.Success<ReturnType<typeof joinWorkspaceFromAdmission>>
  >();
  const catchUpAdmission = Effect.fnUntraced(function* (
    hint: AccountPairingWorkspaceHint,
    cached: Effect.Success<ReturnType<typeof joinWorkspaceFromAdmission>>
  ) {
    const genesis = Result.getOrThrow(Bytes.genesisHash(fromHex(hint.genesisHash)));
    const source = input.joinSource!(hint.workspaceId, genesis);
    let view = cached.view;
    const appended: Uint8Array[] = [];
    let lastOffset =
      cached.origin.kind === 'checkpoint'
        ? (cached.origin.checkpoint.suffix?.offset ?? cached.origin.checkpoint.offset)
        : (cached.origin.suffix?.offset ?? '');
    let lastTipLength = view.length;
    let caughtUp = false;
    for (let page = 0; page < 16_384; page++) {
      const response = yield* source.readRecords(view.length, 128);
      if (response.tip.length < view.length) return yield* Effect.fail(fail('invalid-ledger'));
      lastTipLength = response.tip.length;
      if (response.records.length === 0) {
        if (response.tip.length !== view.length || !response.tip.head.equals(view.head))
          return yield* Effect.fail(fail('invalid-ledger'));
        caughtUp = true;
        break;
      }
      const nextLength = view.length + response.records.length;
      view = yield* extendLedgerEffect(view, response.records, {
        head: hashRecordBytes(response.records.at(-1)!),
        length: nextLength,
      }).pipe(
        Effect.mapError((error) => {
          const code =
            error && typeof error === 'object' && 'code' in error
              ? (error as { code: unknown }).code
              : null;
          return code === 'upgrade-required' ? fail('upgrade-required') : fail('invalid-ledger');
        })
      );
      appended.push(...response.records);
      lastOffset = response.nextOffset;
      if (view.length >= response.tip.length) {
        if (response.tip.length === view.length && !response.tip.head.equals(view.head))
          return yield* Effect.fail(fail('invalid-ledger'));
        caughtUp = true;
        break;
      }
    }
    if (!caughtUp || view.length < lastTipLength) return yield* Effect.fail(fail('invalid-ledger'));
    if (appended.length === 0) return cached;
    const nextOrigin: LedgerJoin['origin'] =
      cached.origin.kind === 'checkpoint'
        ? {
            kind: 'checkpoint',
            checkpoint: {
              ...cached.origin.checkpoint,
              suffix: {
                records: [...(cached.origin.checkpoint.suffix?.records ?? []), ...appended],
                offset: lastOffset,
              },
            },
          }
        : {
            ...cached.origin,
            suffix: {
              records: [...(cached.origin.suffix?.records ?? []), ...appended],
              offset: lastOffset,
            },
          };
    return {
      ...cached,
      view,
      origin: nextOrigin,
    };
  });
  const admissionJoin = Effect.fnUntraced(function* (
    hint: AccountPairingWorkspaceHint,
    admissionRecordHash: Uint8Array
  ) {
    const key = `${hint.workspaceId}:${hint.genesisHash}:${toHex(admissionRecordHash)}`;
    const existing = cachedAdmissions.get(key);
    if (existing) {
      const fresh = yield* catchUpAdmission(hint, existing);
      cachedAdmissions.set(key, fresh);
      return fresh;
    }
    const genesis = Result.getOrThrow(Bytes.genesisHash(fromHex(hint.genesisHash)));
    const recordHash = Result.getOrThrow(Bytes.recordHash(admissionRecordHash));
    const joined = yield* joinWorkspaceFromAdmission({
      genesis,
      admissionRecordHash: recordHash,
    }).pipe(
      Effect.provide(Layer.succeed(LedgerJoinSource, input.joinSource!(hint.workspaceId, genesis)))
    );
    cachedAdmissions.set(key, joined);
    return joined;
  });
  const pagesFrom = Effect.fnUntraced(function* (
    workspaceId: string,
    firstPage: E2eeWorkspaceHistoryPage,
    useDeviceCredential = true
  ) {
    const all: E2eeWorkspaceHistoryPage[] = [firstPage];
    let cursor = firstPage.nextCursor ?? undefined;
    for (let index = 1; cursor && index < 256; index++) {
      const page = yield* input.history(
        {
          workspaceId,
          cursor,
          checkpoint: firstPage.checkpoint,
        },
        { useDeviceCredential }
      );
      all.push(page);
      if (page.nextCursor === null) return all;
      cursor = page.nextCursor;
    }
    if (cursor) return yield* Effect.fail(fail('ledger_budget_exceeded'));
    return all;
  });
  const pages = Effect.fnUntraced(function* (workspaceId: string, useDeviceCredential = true) {
    const prefetched = firstPages.get(workspaceId);
    firstPages.delete(workspaceId);
    const firstPage =
      prefetched ?? (yield* input.history({ workspaceId }, { useDeviceCredential }));
    return yield* pagesFrom(workspaceId, firstPage, useDeviceCredential);
  });
  /** The full signed history, verified from the genesis this device already trusts.
   * When `identity()` already verified a prefix, `accept()` asks only for records
   * after `position` and re-verifies or reuses the prefix without re-downloading. */
  const verified = Effect.fnUntraced(function* (
    hint: AccountPairingWorkspaceHint,
    useDeviceCredential = true
  ) {
    const cached = cachedByWorkspace.get(hint.workspaceId);
    let history: E2eeWorkspaceHistoryPage[] | undefined;
    if (cached && cached.genesisHash === hint.genesisHash && cached.position) {
      const prefetched = firstPages.get(hint.workspaceId);
      firstPages.delete(hint.workspaceId);
      const deltaFirst =
        prefetched ??
        (yield* input.history(
          {
            workspaceId: hint.workspaceId,
            after: cached.position,
          },
          { useDeviceCredential }
        ));
      if (deltaFirst.startIndex === cached.length) {
        const deltaPages = yield* pagesFrom(hint.workspaceId, deltaFirst, useDeviceCredential);
        const appended = deltaPages.some((page) => page.recordsHex.length > 0);
        if (
          !appended &&
          deltaFirst.checkpoint.length === cached.length &&
          deltaFirst.checkpoint.headHash === cached.headHash
        ) {
          return {
            history: cached.history,
            view: cached.view,
            genesisRecordHex: cached.genesisRecordHex,
          };
        }
        const nonEmptyDelta = deltaPages.filter((page) => page.recordsHex.length > 0);
        const combined = [...cached.history, ...nonEmptyDelta];
        const finalPosition = deltaPages.at(-1)?.position;
        if (combined.length <= 256 && deltaPages.at(-1)?.nextCursor === null) {
          history = combined.map((page, index) => ({
            ...page,
            checkpoint: deltaFirst.checkpoint,
            nextCursor: index < combined.length - 1 ? (page.nextCursor ?? page.position) : null,
            ...(index === combined.length - 1 && finalPosition ? { position: finalPosition } : {}),
          }));
        }
      } else if (deltaFirst.startIndex === 0) {
        history = yield* pagesFrom(hint.workspaceId, deltaFirst, useDeviceCredential);
      }
    }
    if (!history) history = yield* pages(hint.workspaceId, useDeviceCredential);
    const genesisRecordHex = history[0]?.recordsHex[0];
    if (!genesisRecordHex) return yield* Effect.fail(fail('invalid-ledger'));
    const view = yield* (input.verifyHistory ?? verifyPersonalHistory)(
      { workspaceId: hint.workspaceId, genesisHash: hint.genesisHash, genesisRecordHex },
      history
    );
    const lastPage = history.at(-1);
    if (lastPage?.position) {
      cachedByWorkspace.set(hint.workspaceId, {
        genesisHash: hint.genesisHash,
        genesisRecordHex,
        history,
        view,
        length: lastPage.checkpoint.length,
        headHash: lastPage.checkpoint.headHash,
        position: lastPage.position,
      });
    }
    return { history, view, genesisRecordHex };
  });
  /** This account's single active membership in a verified view. A wrong answer
   * from the service only makes the possession proof fail; it is never pinned. */
  const membership = Effect.fnUntraced(function* (view: LedgerView) {
    const userId = accountUserId(input.accountId);
    if (Result.isFailure(userId)) return yield* Effect.fail(fail('missing-binding'));
    const mine = [...view.inspectState().members.entries()].filter(([, member]) =>
      member.userId.equals(userId.success)
    );
    if (mine.length !== 1) return yield* Effect.fail(fail('missing-binding'));
    return mine[0]![0];
  });

  return Effect.fnUntraced(function* (
    hints?: readonly AccountPairingWorkspaceHint[],
    filter?: AccountPairingRequesterFilter
  ) {
    const result: AccountPairingRequesterWorkspace[] = [];
    const byId = new Map<string, AccountPairingWorkspaceHint>();
    for (const hint of input.workspaces()) byId.set(hint.workspaceId, hint);
    for (const hint of hints ?? [])
      if (!byId.has(hint.workspaceId)) byId.set(hint.workspaceId, hint);
    // Never open a workspace host this step cannot use.
    const listed = [...byId.values()].filter(
      (hint) =>
        (filter?.workspaceId === undefined || filter.workspaceId === hint.workspaceId) &&
        (!filter?.geneses || filter.geneses.has(hint.genesisHash))
    );
    // Bounded parallel lookups; the result keeps the hint order.
    const hosts = yield* Effect.forEach(
      listed,
      (hint) =>
        input.host(hint.workspaceId, hint).pipe(
          Effect.catch((error) => {
            remember('account-pairing-host', error);
            if (filter?.workspaceId !== undefined) return Effect.fail(error);
            return Effect.succeed(null);
          })
        ),
      { concurrency: 4 }
    );
    const missing = listed.filter(
      (hint, index) => !input.joinSource && hosts[index] && !cachedByWorkspace.has(hint.workspaceId)
    );
    if (input.historyBatch && missing.length) {
      const batch = yield* Effect.result(
        input.historyBatch(missing.map(({ workspaceId }) => ({ workspaceId })))
      );
      if (Result.isSuccess(batch))
        for (const item of batch.success.items) {
          if (
            item.status === 'ok' &&
            missing.some(
              (hint) =>
                hint.workspaceId === item.workspaceId &&
                hint.genesisHash === item.result.genesisHash
            ) &&
            item.result.workspaceId === item.workspaceId
          )
            firstPages.set(item.workspaceId, item.result);
        }
    }
    const prepareHistoryBatch = input.historyBatch
      ? Effect.fnUntraced(function* (workspaceIds: readonly string[]) {
          const wanted = listed.filter(
            (hint, index) =>
              hosts[index] &&
              workspaceIds.includes(hint.workspaceId) &&
              !firstPages.has(hint.workspaceId)
          );
          if (!wanted.length) return;
          const batch = yield* input.historyBatch!(
            wanted.map(({ workspaceId }) => {
              const cached = cachedByWorkspace.get(workspaceId);
              return { workspaceId, ...(cached?.position ? { after: cached.position } : {}) };
            })
          );
          for (const item of batch.items)
            if (
              item.status === 'ok' &&
              item.result.workspaceId === item.workspaceId &&
              wanted.some(
                (hint) =>
                  hint.workspaceId === item.workspaceId &&
                  hint.genesisHash === item.result.genesisHash
              )
            )
              firstPages.set(item.workspaceId, item.result);
        })
      : undefined;
    for (const [index, hint] of listed.entries()) {
      const host = hosts[index];
      if (!host || host.genesisHash !== hint.genesisHash) continue;
      result.push({
        workspaceId: hint.workspaceId,
        name: hint.name,
        genesis: fromHex(hint.genesisHash),
        ...(!input.joinSource && prepareHistoryBatch ? { prepareHistoryBatch } : {}),
        ...(host.isLocallyJoined ? { isLocallyJoined: host.isLocallyJoined } : {}),
        identity: () =>
          Effect.gen(function* () {
            if (input.joinSource) {
              const genesis = Result.getOrThrow(Bytes.genesisHash(fromHex(hint.genesisHash)));
              const source = input.joinSource(hint.workspaceId, genesis, {
                useDeviceCredential: false,
              });
              const first = yield* source.readRecords(0, 1);
              const genesisRecord = first.records[0];
              if (
                !genesisRecord ||
                toHex(hashRecordBytes(genesisRecord).toBytes()) !== hint.genesisHash
              )
                return yield* Effect.fail(fail('invalid-ledger'));
              let membershipId: string | undefined =
                typeof hint.membershipId === 'string' && /^[0-9a-f]{32}$/.test(hint.membershipId)
                  ? hint.membershipId
                  : undefined;
              if (!membershipId) {
                const decodedGenesis = decodeRecord(genesisRecord);
                const userId = accountUserId(input.accountId);
                if (
                  Result.isSuccess(decodedGenesis) &&
                  decodedGenesis.success.body.type === 'genesis' &&
                  Result.isSuccess(userId) &&
                  decodedGenesis.success.body.userId.equals(userId.success)
                ) {
                  membershipId = toHex(decodedGenesis.success.body.membershipId.toBytes());
                }
              }
              const verifiedView = host.needsRevocationCheck
                ? yield* Effect.gen(function* () {
                    const genesisRecordHash = hashRecordBytes(genesisRecord);
                    if (first.tip.length < 1) return yield* Effect.fail(fail('invalid-ledger'));
                    let view = yield* Effect.fromResult(
                      verifyLedger({
                        anchor: genesis,
                        records: [genesisRecord],
                        checkpoint: { head: genesisRecordHash, length: 1 },
                      })
                    ).pipe(Effect.mapError(() => fail('invalid-ledger')));
                    if (first.tip.length === 1) {
                      if (!first.tip.head.equals(genesisRecordHash))
                        return yield* Effect.fail(fail('invalid-ledger'));
                      return view;
                    }
                    const expectedLength = first.tip.length;
                    const expectedHead = first.tip.head;
                    let expectedHeadMatched = false;
                    let highWaterLength = expectedLength;
                    for (let page = 0; page < 16_384; page++) {
                      const response = yield* source.readRecords(view.length, 128);
                      if (
                        response.tip.length < highWaterLength ||
                        response.tip.length < view.length
                      )
                        return yield* Effect.fail(fail('invalid-ledger'));
                      if (
                        response.tip.length === expectedLength &&
                        !response.tip.head.equals(expectedHead)
                      )
                        return yield* Effect.fail(fail('invalid-ledger'));
                      highWaterLength = response.tip.length;
                      if (response.records.length === 0) {
                        if (
                          view.length < expectedLength ||
                          !expectedHeadMatched ||
                          response.tip.length !== view.length ||
                          !response.tip.head.equals(view.head)
                        )
                          return yield* Effect.fail(fail('invalid-ledger'));
                        return view;
                      }
                      const nextLength = view.length + response.records.length;
                      view = yield* extendLedgerEffect(view, response.records, {
                        head: hashRecordBytes(response.records.at(-1)!),
                        length: nextLength,
                      }).pipe(
                        Effect.mapError((error) => {
                          const code =
                            error && typeof error === 'object' && 'code' in error
                              ? (error as { code: unknown }).code
                              : null;
                          return code === 'upgrade-required'
                            ? fail('upgrade-required')
                            : fail('invalid-ledger');
                        })
                      );
                      if (!expectedHeadMatched && view.length >= expectedLength) {
                        const hasExpected = Result.getOrElse(
                          hasVerifiedTip(view, { head: expectedHead, length: expectedLength }),
                          () => false
                        );
                        if (!hasExpected) return yield* Effect.fail(fail('invalid-ledger'));
                        expectedHeadMatched = true;
                      }
                      if (view.length >= response.tip.length) {
                        if (
                          view.length < expectedLength ||
                          !expectedHeadMatched ||
                          (response.tip.length === view.length &&
                            !response.tip.head.equals(view.head))
                        )
                          return yield* Effect.fail(fail('invalid-ledger'));
                        return view;
                      }
                    }
                    return yield* Effect.fail(fail('invalid-ledger'));
                  })
                : undefined;
              if (!membershipId && verifiedView) membershipId = yield* membership(verifiedView);
              if (!membershipId) return yield* Effect.fail(fail('missing-binding'));
              const identity = yield* host.prepareAccountIdentity({
                genesisRecordHex: toHex(genesisRecord),
                membershipId,
                ...(verifiedView ? { verifiedView } : {}),
              });
              return {
                possessionEvidence: identity.possessionEvidence,
                credentialHash: identity.credentialHash,
              };
            }
            const checked = yield* verified(hint, false);
            const membershipId = yield* membership(checked.view);
            const identity = yield* host.prepareAccountIdentity({
              genesisRecordHex: checked.genesisRecordHex,
              membershipId,
              history: checked.history,
            });
            return {
              possessionEvidence: identity.possessionEvidence,
              credentialHash: identity.credentialHash,
            };
          }),
        admissionSigner: (admissionRecordHash) =>
          Effect.gen(function* () {
            if (input.joinSource) {
              const joined = yield* admissionJoin(hint, admissionRecordHash);
              const decoded = decodeRecord(joined.admissionRecord);
              if (Result.isFailure(decoded) || decoded.success.body.type !== 'ordinary')
                return yield* Effect.fail(fail('invalid-ledger'));
              return decoded.success.body.signer.toBytes();
            }
            const checked = yield* verified(hint);
            const record = admissionIn(checked.history, admissionRecordHash);
            if (!record) return yield* Effect.fail(fail('missing-binding'));
            const decoded = decodeRecord(record);
            if (Result.isFailure(decoded) || decoded.success.body.type !== 'ordinary')
              return yield* Effect.fail(fail('invalid-ledger'));
            return decoded.success.body.signer.toBytes();
          }),
        verifyActiveAdmission: (admissionRecordHash, requested) =>
          Effect.gen(function* () {
            const readMember = (view: LedgerView) =>
              Effect.gen(function* () {
                const res = yield* Effect.result(membership(view));
                if (Result.isFailure(res)) {
                  const code =
                    res.failure && typeof res.failure === 'object' && 'code' in res.failure
                      ? (res.failure as { code: unknown }).code
                      : null;
                  if (code === 'missing-binding') return null;
                  return yield* Effect.fail(res.failure);
                }
                return res.success;
              });
            if (input.joinSource) {
              const joined = yield* admissionJoin(hint, admissionRecordHash);
              const membershipId = yield* readMember(joined.view);
              if (!membershipId) return false;
              const decoded = decodeRecord(joined.admissionRecord);
              if (Result.isFailure(decoded)) return false;
              return isRequestedDeviceActive(joined.view, decoded.success, membershipId, requested);
            }
            const checked = yield* verified(hint);
            const membershipId = yield* readMember(checked.view);
            if (!membershipId) return false;
            const record = admissionIn(checked.history, admissionRecordHash);
            if (!record) return false;
            const decoded = decodeRecord(record);
            if (Result.isFailure(decoded)) return false;
            return isRequestedDeviceActive(checked.view, decoded.success, membershipId, requested);
          }),
        acceptHistory: (admissionRecordHash, requested, hints) =>
          Effect.gen(function* () {
            if (input.joinSource) {
              if (!host.acceptAccountCheckpoint) return yield* Effect.fail(fail('unsupported'));
              const joined = yield* admissionJoin(hint, admissionRecordHash);
              const membershipId = yield* membership(joined.view);
              const genesisRecordHex = toHex(joined.genesisRecord);
              const identity = yield* host.prepareAccountIdentity({
                genesisRecordHex,
                membershipId,
                verifiedView: joined.view,
              });
              const decoded = decodeRecord(joined.admissionRecord);
              if (
                Result.isFailure(decoded) ||
                !admitsIdentity(joined.view, decoded.success, membershipId, requested, identity)
              )
                return yield* Effect.fail(fail('invalid-ledger'));
              const pairingSessionId = toHex(admissionRecordHash).slice(0, 32);
              const pending = yield* host.pendingPersonalJoin();
              if (pending && pending.pairingSessionId !== pairingSessionId)
                return yield* Effect.fail(fail('pairing-journal-busy'));
              yield* host.acceptAccountCheckpoint({
                genesisRecordHex,
                membershipId,
                pairingSessionId,
                joined,
                ...endorserOf(joined.view, decoded.success.body.signer),
              });
              if (host.activate)
                yield* host
                  .activate(hints?.mailboxPreview)
                  .pipe(
                    Effect.tapError((error) =>
                      Effect.sync(() => remember('account-pairing-activate', error))
                    )
                  );
              return undefined;
            }
            const checked = yield* verified(hint);
            const record = admissionIn(checked.history, admissionRecordHash);
            if (!record) return yield* Effect.fail(fail('missing-binding'));
            const membershipId = yield* membership(checked.view);
            const identity = yield* host.prepareAccountIdentity({
              genesisRecordHex: checked.genesisRecordHex,
              membershipId,
              history: checked.history,
            });
            const decoded = decodeRecord(record);
            if (
              Result.isFailure(decoded) ||
              !admitsIdentity(checked.view, decoded.success, membershipId, requested, identity)
            )
              return yield* Effect.fail(fail('invalid-ledger'));
            const pairingSessionId = toHex(admissionRecordHash).slice(0, 32);
            const pending = yield* host.pendingPersonalJoin();
            if (pending && pending.pairingSessionId !== pairingSessionId)
              return yield* Effect.fail(fail('pairing-journal-busy'));
            yield* host.acceptAccountHistory({
              genesisRecordHex: checked.genesisRecordHex,
              membershipId,
              pairingSessionId,
              pages: checked.history,
              admissionRecordHash,
              ...endorserOf(checked.view, decoded.success.body.signer),
            });
            if (host.activate)
              yield* host
                .activate(hints?.mailboxPreview)
                .pipe(
                  Effect.tapError((error) =>
                    Effect.sync(() => remember('account-pairing-activate', error))
                  )
                );
            return undefined;
          }),
      });
    }
    return result;
  });
}

type AccountPairingMethods = Required<E2eeAccountPairingRuntime>;
const ACCOUNT_METHODS: readonly (keyof AccountPairingMethods)[] = [
  'requestAccountPairing',
  'accountPairingRequest',
  'cancelAccountPairing',
  'accountPairingCode',
  'inspectAccountPairing',
  'approveAccountPairing',
  'declineAccountPairing',
];

/** One open workspace session of this device, as the account-pairing approver uses
 * it (`accountApproval` of the personal session). */
export interface AccountPairingApproverSession {
  readonly binding: {
    readonly device: { toBytes(): Uint8Array };
    readonly deviceId: { toBytes(): Uint8Array };
  };
  readonly accountApproval: {
    sign(row: {
      possessionEvidence: Uint8Array;
    }): Effect.Effect<{ requestId: string; record: Uint8Array; evidence: Uint8Array }, unknown>;
    /** The admission still in force for the row's device, delivered again instead of signed. */
    original?(row: { possessionEvidence: Uint8Array }): Effect.Effect<Uint8Array | null, unknown>;
    settle(
      record: Uint8Array,
      refresh?: boolean
    ): Effect.Effect<'committed' | 'lost' | 'unknown', unknown>;
    checkpoint?(): Effect.Effect<{ headHash: string; length: number; position?: string }, unknown>;
    ingest?(page: E2eeWorkspaceHistoryPage): Effect.Effect<void, unknown>;
    prepareDelivery?(
      recipient: string
    ): Effect.Effect<{ id: string; frameHex: string } | null, unknown>;
    access(): Effect.Effect<{ workspaceId: string; credential: string }, unknown>;
  };
  refresh(): Effect.Effect<unknown, unknown>;
  /** This session's existing key round (receive, reports, distribution, repair). Its
   * distributor targets only devices of the verified ledger and journals each envelope,
   * so a later round retries the same id and bytes. `distribute` only reconciles and
   * sends this device's deliveries; an implementation without modes runs a full round. */
  keyRound(
    mode?: 'full' | 'distribute',
    recipients?: readonly string[]
  ): Effect.Effect<unknown, unknown>;
  /** Positive mailbox evidence for `device` at the current epoch: 'delivered', or a
   * public retryable `e2ee_*` code. */
  keyDeliveryEvidence(device: string): Effect.Effect<string, unknown>;
  /** Ends this holder's use; the runtime closes a reader it opened for approval. */
  release?(): Effect.Effect<void, unknown>;
}

/** Background key delivery after an admission commits. `delivered` rests on mailbox
 * evidence for the admitted device, never on a finished round. `retrying` carries the
 * code of the attempt that will be retried; `ended` is final (terminal cause, retry
 * bound, or the approving session is no longer available to this account). */
export interface AccountPairingKeyDeliveryEvent {
  readonly workspaceId: string;
  readonly requestId: string;
  /** The admitted device's signing key, lowercase hex. */
  readonly device: string;
  readonly state: 'running' | 'retrying' | 'delivered' | 'ended';
  /** Public `e2ee_*` code; never a cause, key or token. */
  readonly code?: string;
}
/** One ledger catch-up. Timing out cancels it and the round still runs. */
export const ACCOUNT_APPROVAL_REFRESH_TIMEOUT_MS = 30_000;
/** Member key delivery backoff: eight retries over about 14 minutes. The first ones are
 * short, so a requester waiting for its key is not held back by a transient refusal right
 * after approval; the tail keeps the desktop's 5 min cap. */
export const KEY_DELIVERY_RETRY_DELAYS = [
  500, 1_500, 4_000, 10_000, 40_000, 160_000, 300_000, 300_000,
] as const;
/** Causes after which this device can never deliver; retrying would only repeat them. */
const TERMINAL_KEY_DELIVERY = new Set([
  'e2ee_member_removed',
  'e2ee_device_revoked',
  'e2ee_missing-binding',
  'e2ee_restart-required',
]);
const keyDeliveryCode = (cause: unknown) => {
  const code =
    cause && typeof cause === 'object' && 'code' in cause
      ? (cause as { code: unknown }).code
      : null;
  return typeof code === 'string' && /^[a-z0-9_-]{1,64}$/.test(code)
    ? `e2ee_${code}`
    : 'e2ee_key_delivery_failed';
};

/**
 * Approver ports for the shared workflow on a portable host. Each workspace where
 * this device has an open, admitted personal session signs the new device's
 * `AdmitDevice` locally, appends the journaled original bound to the new device's
 * credential hash, and delivers a snapshot invitation (Owner/Admin) or none (Member).
 */
export function makePortableAccountPairingApprover(input: {
  workspaces: () => readonly AccountPairingWorkspaceHint[];
  /** This device's admitted session in the workspace, or `null` when it has none. */
  session: (workspaceId: string) => Effect.Effect<AccountPairingApproverSession | null, unknown>;
  /** The account-authenticated ledger append. */
  appendRecord: (request: E2eeAppendRecordRequest) => Effect.Effect<unknown, unknown>;
  historyBatch?: (
    items: E2eeWorkspaceHistoryRequest[]
  ) => Effect.Effect<E2eeWorkspaceBatchReply<E2eeWorkspaceHistoryPage>, unknown>;
  appendRecordsBatch?: (
    items: E2eeAppendRecordRequest[]
  ) => Effect.Effect<E2eeWorkspaceBatchReply<E2eeAppendRecordReply>, unknown>;
  /** Observes the background key delivery started after each committed admission. */
  onKeyDelivery?: (event: AccountPairingKeyDeliveryEvent) => void;
  /** Due-retry schedule; tests inject `sleep` instead of waiting. */
  keyDeliveryRetry?: {
    readonly delays?: readonly number[];
    readonly sleep?: (ms: number) => Effect.Effect<void>;
  };
  /** Bounded local diagnostics for failures no caller awaits (a background release). */
  diagnostics?: (scope: string, cause: unknown) => void;
}): (
  filter?: AccountPairingApproverFilter
) => Effect.Effect<readonly AccountPairingApproverWorkspace[], unknown> {
  const batch =
    input.historyBatch && input.appendRecordsBatch
      ? makeAccountPairingBatch({ history: input.historyBatch, append: input.appendRecordsBatch })
      : undefined;
  const remember = (scope: string) => (cause: unknown) =>
    Effect.sync(() => {
      try {
        input.diagnostics?.(scope, cause);
      } catch {
        /* Diagnostics never fail the caller. */
      }
    });
  const releaseQuietly = (session: AccountPairingApproverSession, scope: string) =>
    session.release ? session.release().pipe(Effect.catch(remember(scope))) : Effect.void;
  /** One delivery per workspace and device. Its fibers are detached from the approval
   * that starts them (the approval returns first) and leave the map when they end; a
   * new delivery for the same device interrupts and awaits the previous one. */
  const deliveries = Effect.runSync(
    Effect.provideService(FiberMap.make<string, void, never>(), Scope.Scope, Scope.makeUnsafe())
  );
  // Sessions opened before a later workspace fails are not returned, so the caller
  // cannot release them: release them here on any failure.
  const list = Effect.fnUntraced(function* (
    opened: AccountPairingApproverSession[],
    filter?: AccountPairingApproverFilter
  ) {
    const result: AccountPairingApproverWorkspace[] = [];
    const listed = input
      .workspaces()
      .filter(
        (hint) =>
          (!filter?.workspaceIds || filter.workspaceIds.has(hint.workspaceId)) &&
          (!filter?.geneses || filter.geneses.has(hint.genesisHash))
      );
    // Bounded parallel lookups in hint order. A failed lookup does not interrupt the
    // others: lookups already running settle and are recorded as opened, so the caller's
    // release covers them; lookups not yet started are skipped.
    let failed = false;
    const exits = yield* Effect.forEach(
      listed,
      (hint) =>
        Effect.suspend(() =>
          failed
            ? Effect.succeed(Exit.succeed(null))
            : Effect.exit(
                input.session(hint.workspaceId).pipe(
                  Effect.onExit((exit) =>
                    Effect.sync(() => {
                      if (Exit.isFailure(exit)) failed = true;
                      else if (exit.value) opened.push(exit.value);
                    })
                  )
                )
              )
        ),
      { concurrency: 4 }
    );
    const failure = exits.find(Exit.isFailure);
    if (failure) return yield* Effect.failCause(failure.cause);
    for (const [index, hint] of listed.entries()) {
      const exit = exits[index]!;
      const session = Exit.isSuccess(exit) ? exit.value : null;
      if (!session) continue;
      const approval = session.accountApproval;
      const { workspaceId } = hint;
      const boundary = approval.checkpoint
        ? yield* Effect.result(approval.checkpoint())
        : undefined;
      result.push({
        workspaceId,
        name: hint.name,
        genesis: fromHex(hint.genesisHash),
        deviceId: session.binding.deviceId.toBytes(),
        ...(boundary && Result.isSuccess(boundary) ? { checkpoint: boundary.success } : {}),
        ...(batch && approval.ingest ? { batch } : {}),
        ...(approval.ingest
          ? { ingestHistory: (page: E2eeWorkspaceHistoryPage) => approval.ingest!(page) }
          : {}),
        settleAppend: (record) =>
          Effect.gen(function* () {
            const settled = yield* approval.settle(record, false);
            if (settled !== 'committed')
              return yield* Effect.fail(
                fail(settled === 'lost' ? 'admission-lost' : 'append_unconfirmed')
              );
          }),
        ...(approval.prepareDelivery
          ? {
              prepareDelivery: (recipient: Uint8Array) =>
                approval.prepareDelivery!(toHex(recipient)),
            }
          : {}),
        delivered: (recipient, requestId) =>
          Effect.sync(() =>
            input.onKeyDelivery?.({
              workspaceId,
              requestId,
              device: toHex(recipient),
              state: 'delivered',
            })
          ),
        refresh: () => Effect.asVoid(session.refresh()),
        sign: (row) => approval.sign(row),
        ...(approval.original
          ? { original: (row: { possessionEvidence: Uint8Array }) => approval.original!(row) }
          : {}),
        append: (requestId, record, credentialHash, evidence) =>
          Effect.gen(function* () {
            const appended = yield* Effect.result(
              input.appendRecord({
                workspaceId,
                requestId,
                recordHex: toHex(record),
                evidenceHex: toHex(evidence),
                credentialHash: toHex(credentialHash),
              })
            );
            // Verified reads beat lost acknowledgements: settle from the ledger.
            const page = Result.isSuccess(appended)
              ? (appended.success as E2eeAppendRecordReply | null)?.historyPage
              : undefined;
            if (page && approval.ingest) yield* approval.ingest(page);
            const settled = yield* approval.settle(record, !(page && approval.ingest));
            if (settled === 'committed') return undefined;
            if (settled === 'lost') return yield* Effect.fail(fail('admission-lost'));
            if (Result.isFailure(appended)) return yield* Effect.fail(appended.failure);
            return yield* Effect.fail(fail('append_unconfirmed'));
          }),
        access: () => approval.access(),
        // Failures reach the workflow, which records them; a failed close stays retryable.
        release: () => session.release?.() ?? Effect.void,
        // Approval returns first; the session's own key round sends the new device the
        // current epoch key, as on the desktop. Each attempt ends with mailbox evidence;
        // anything short of `delivered` is retried on the bounded due schedule. Every
        // retry asks for the session again, so a signed-out or switched account ends the
        // delivery and a closed reader is reopened by the runtime. The delivery is bound
        // to the approving session's own device: a session of another account for the
        // same workspace (its own device) ends it before any call. A failure never undoes
        // the admission.
        deliverKeys: (deviceBytes, requestId) =>
          Effect.gen(function* () {
            const device = toHex(deviceBytes);
            const deliveryKey = `${workspaceId}:${device}`;
            // The replaced delivery has released its session once this returns.
            yield* FiberMap.remove(deliveries, deliveryKey);
            const delays = input.keyDeliveryRetry?.delays ?? KEY_DELIVERY_RETRY_DELAYS;
            const sleep = input.keyDeliveryRetry?.sleep ?? ((ms: number) => Effect.sleep(ms));
            const report = (state: AccountPairingKeyDeliveryEvent['state'], code?: string) => {
              try {
                input.onKeyDelivery?.({
                  workspaceId,
                  requestId,
                  device,
                  state,
                  ...(code ? { code } : {}),
                });
              } catch {
                /* An observer never affects delivery. */
              }
            };
            const acquire = Effect.suspend(() => input.session(workspaceId)).pipe(
              Effect.orElseSucceed(() => null)
            );
            const release = (held: AccountPairingApproverSession | null) =>
              held ? releaseQuietly(held, 'account-pairing-key-delivery-release') : Effect.void;
            const owner = toHex(session.binding.device.toBytes());
            // The mailbox refuses a sender behind the ledger, so a retry catches up first.
            // The round then resends the saved original or supersedes it from the new ledger;
            // a failed or timed-out catch-up does not skip the round.
            const attempt = (held: AccountPairingApproverSession | null, retry: number) =>
              Effect.gen(function* () {
                if (!held) return 'e2ee_key_delivery_closed';
                if (toHex(held.binding.device.toBytes()) !== owner)
                  return 'e2ee_key_delivery_owner_changed';
                if (retry > 0)
                  yield* Effect.result(
                    held.refresh().pipe(Effect.timeoutOption(ACCOUNT_APPROVAL_REFRESH_TIMEOUT_MS))
                  );
                // The first attempt only distributes: the admission just committed on this
                // already-current device, so receive/repair would only delay the envelope.
                // A retry runs the full round, which first receives a key this device lacks.
                const round = yield* Effect.result(
                  held.keyRound(retry === 0 ? 'distribute' : 'full', [device])
                );
                const evidence = yield* Effect.result(held.keyDeliveryEvidence(device));
                if (Result.isSuccess(evidence) && evidence.success === 'delivered')
                  return 'delivered';
                if (Result.isFailure(round)) return keyDeliveryCode(round.failure);
                return Result.isSuccess(evidence)
                  ? evidence.success
                  : keyDeliveryCode(evidence.failure);
              });
            // The first hold is taken before approval continues, so the workflow may
            // release its own listing session without closing the reader underneath.
            let first: AccountPairingApproverSession | null = yield* acquire;
            const takeFirst = Effect.sync(() => {
              const held = first;
              first = null;
              return held;
            });
            // Completes when attempt 0 ends, however it ends, and never after a backoff.
            const firstPass = yield* Deferred.make<void>();
            const deliver = Effect.gen(function* () {
              for (let retry = 0; ; retry++) {
                // Each attempt holds its own session only while it runs, so the delivery
                // never keeps a reader open across the backoff.
                const code = yield* Effect.acquireUseRelease(
                  retry === 0 ? takeFirst : acquire,
                  (held) => attempt(held, retry),
                  release
                );
                if (retry === 0) yield* Deferred.succeed(firstPass, undefined);
                if (code === 'delivered') return report('delivered');
                if (
                  code === 'e2ee_key_delivery_closed' ||
                  code === 'e2ee_key_delivery_owner_changed' ||
                  TERMINAL_KEY_DELIVERY.has(code) ||
                  retry >= delays.length
                )
                  return report('ended', code);
                report('retrying', code);
                yield* sleep(delays[retry]!);
              }
            }).pipe(
              Effect.catchDefect((defect) =>
                Effect.sync(() => report('ended', keyDeliveryCode(defect)))
              ),
              Effect.ensuring(
                Effect.suspend(() =>
                  Deferred.succeed(firstPass, undefined).pipe(Effect.andThen(release(first)))
                )
              )
            );
            report('running');
            yield* FiberMap.run(deliveries, deliveryKey, deliver);
            return Deferred.await(firstPass);
          }),
      });
    }
    return result;
  });
  return (filter?: AccountPairingApproverFilter) => {
    const opened: AccountPairingApproverSession[] = [];
    return list(opened, filter).pipe(
      Effect.onError(() =>
        Effect.forEach(opened, (session) => releaseQuietly(session, 'account-pairing-release'), {
          discard: true,
        })
      )
    );
  };
}

/**
 * One account-level `E2eeWorkspaceRuntime` over per-workspace runtimes. Only the
 * listed `methods` exist: callers detect capabilities by presence, so nothing is
 * advertised that per-workspace runtimes do not implement. Each routes by the
 * workspace ID in its first argument (or that argument's `workspaceId`); account
 * pairing methods go to `accountPairing`. A call naming no open workspace is refused.
 */
export function makeAccountE2eeRuntime(input: {
  runtimeFor: (workspaceId: string) => E2eeWorkspaceRuntime | undefined;
  methods: readonly Exclude<keyof E2eeWorkspaceRuntime, 'account' | keyof AccountPairingMethods>[];
  account: E2eeWorkspaceRuntime['account'];
  accountPairing?: E2eeAccountPairingRuntime;
}): E2eeWorkspaceRuntime {
  const workspaceOf = (args: readonly unknown[]): string | undefined => {
    const first = args[0];
    if (typeof first === 'string') return first;
    if (first && typeof first === 'object' && 'workspaceId' in first) {
      const id = (first as { workspaceId: unknown }).workspaceId;
      return typeof id === 'string' ? id : undefined;
    }
    return undefined;
  };
  const runtime: Record<string, unknown> = { account: input.account };
  for (const name of input.methods)
    runtime[name] = (...args: unknown[]) => {
      const workspaceId = workspaceOf(args);
      const target = workspaceId ? input.runtimeFor(workspaceId) : undefined;
      const method = target?.[name];
      if (typeof method !== 'function') return Promise.reject(fail('unsupported'));
      return (method as (...values: unknown[]) => unknown).apply(target, args);
    };
  for (const name of ACCOUNT_METHODS) {
    const method = input.accountPairing?.[name];
    if (method) runtime[name] = method.bind(input.accountPairing);
  }
  return runtime as unknown as E2eeWorkspaceRuntime;
}
