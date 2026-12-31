import {
  ManagedRuntime,
  Cause,
  Clock,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Result,
  Scope,
  Scheduler,
  Duration,
} from 'effect';
import { importBrowserDevice, type BrowserDevice } from '@lody/e2ee-core/adapters/browser-crypto';
import { RecoveryVaults, makeWorkspaceRecovery, memoryRecoveryEpochKeys } from '@lody/e2ee-core';
import { RecoveryVaultStore, RecoveryVaultLocalStore } from '@lody/e2ee-core/services';
import { accountUserId } from '@lody/e2ee-core/protocol';
import { makePortableAccountPairingApprover } from '../../src/account-requester';
import {
  browserClientCustody,
  browserClientWriter,
} from '@lody/e2ee-core/adapters/browser-custody';
import {
  indexedDbClientStores,
  indexedDbClientInstallationStore,
  indexedDbClientKeyStores,
  indexedDbClientRpcOriginals,
  indexedDbClientApprovalEvidence,
} from '@lody/e2ee-core/adapters/indexeddb';
import {
  Bytes,
  inspectContentFrame,
  hashRecordBytes,
  signGenesisRecord,
  verifyLedger,
  prepareLedgerCommand,
  prepareMemberJoin,
  makeDeviceKeySigner,
  evidenceKeyBundle,
  possessionDigestOf,
  type DeviceKeySigner,
  signDeviceCredentialBinding,
  prepareDeviceAdmission,
  signLedgerRecord,
  prepareEpochEnvelope,
  authenticateInstallationReport,
  decodeInstallationReport,
  decodeRecord,
  prepareLedgerRecord,
  encodeCbor,
  commitEpochKey,
  updateMachineSharingState,
  verifyMachineSharingGeneration,
  sealHistoryPacket,
  getCommittedEpochStagingKey,
  type EpochStagedGroup,
  envelopeRouting,
  deviceByTransportKey,
  deviceIdHex,
  transportKeyHex,
} from '@lody/e2ee-core/protocol';
import {
  DeviceIdentity,
  LedgerViewSource,
  ClientInstallationStore,
  ClientPairingOriginalStore,
  LedgerFeedStore,
  LedgerFeedSource,
  LedgerPinStore,
  LedgerLog,
  LedgerLogError,
  BackendError,
  SubmissionJournal,
  WorkspaceScope,
  KeyMailbox,
  EpochStagingStore,
  EpochPublicationSource,
  InstalledKeyStore,
} from '@lody/e2ee-core/services';
import {
  makeOwnedPersonalDeviceHost,
  makePersonalWorkspaceRuntime,
  personalRuntimeRecovery,
  personalRuntimeAccountRequester,
  type PersonalHostPorts,
  PersonalMachineSharing,
  PersonalCloseIncomplete,
  PersonalRuntimeFailure,
  personalLedgerControl,
  PersonalHostPlatform,
  PersonalHostRemote,
  decodePersonalRequest,
  type PersonalPairingOffer,
  type PersonalExchange,
  type PersonalExchangeResponse,
  accountPairingOffer,
} from '../../src';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import { sha256 } from '@noble/hashes/sha2.js';
import { LedgerFeedError } from '@lody/e2ee-core';
import { toHex, fromHex } from '../../src/bytes';
import { makeStreamsUpdateBinding } from '@lody/e2ee-core/adapters/loro-streams';
import { encryptedWorkspaceRoom } from '@lody/shared/workspace-streams-content';

// Synthetic native iroh port: records what the portable host hands it.
const irohFixture = {
  openedKey: undefined as string | undefined,
  handedSeed: undefined as Uint8Array | undefined,
  targets: [] as string[],
  connected: false,
  requests: [] as string[],
  machine: undefined as string | undefined,
  // Explicit signals for holding the native open in flight.
  gate: undefined as Promise<void> | undefined,
  release: undefined as (() => void) | undefined,
  entered: undefined as (() => void) | undefined,
  closed: 0,
};
import {
  decodeMemberKeyPackage,
  emailMemberRequestId,
  encodeMemberKeyPackage,
  memberPairingOffer,
  signMemberOffer,
} from '../../src/member';
import type { E2eeMemberOffer, E2eeMemberRequest } from '@lody/cloud-api';
let runtimePorts: Layer.Layer<PersonalHostPorts, unknown>;
let runtime: E2eeWorkspaceRuntime;
let runtimeAccount = 'account';
let executorOverride: import('../../src').PersonalRuntimeOptions<unknown>['run'] | undefined;
let executorWork: Promise<unknown> | undefined;
let capturedSeal: { original: Uint8Array; copies: Uint8Array[] } | undefined;
let accountFailure: Cause.Cause<unknown> | undefined;
let tokenEntered: Deferred.Deferred<void>,
  tokenRelease: Deferred.Deferred<void>,
  holdToken = false;
let badToken = false,
  failMailbox = false;
let tokenResult: Promise<unknown> | undefined;
let runtimeLease: string | undefined;
type RuntimeCloseResult =
  | { state: 'closed' }
  | { state: 'failed'; code: string; owner?: import('../../src').PersonalCloseOwner };
let runtimeCloseResults: Promise<RuntimeCloseResult>[] = [];
let runtimeWork: Promise<unknown> | undefined;
let runtimeOpening: Promise<unknown>, runtimeOtherOpen: Promise<unknown> | undefined;
let baseContext: Context.Context<ClientInstallationStore | ClientPairingOriginalStore>;
let scope: Scope.Closeable,
  host: Effect.Success<ReturnType<typeof makeOwnedPersonalDeviceHost>>,
  session: Effect.Success<ReturnType<typeof host.open>> | undefined;
let offer: PersonalPairingOffer,
  owner: BrowserDevice,
  /** The owner's post-quantum ledger signer; records name the owner by its deviceId. */
  ownerLedger: DeviceKeySigner,
  records: Uint8Array[],
  mode: 'create-or-open' | 'open-existing',
  events: string[] = [],
  // Envelopes this device stored for other devices; refused attempts are kept too.
  putAttempts: { id: string; frame: string; recipient: string; stored: boolean }[] = [],
  refusePuts = false,
  // The recipients whose slots reflect their own stores made from `watchedFrom` on;
  // every other slot keeps reporting an installed key.
  watched = new Set<string>(),
  watchedFrom = 0,
  // Backoffs the runtime's member key delivery waited; `holdDeliveryRetry` never ends one.
  deliverySleeps: number[] = [],
  holdDeliveryRetry = false,
  putMark = 0,
  // The open's background key round waits on this gate; diagnostics it reported.
  openRoundSleeps: number[] = [],
  openRoundGate: Promise<void> = new Promise(() => {}),
  releaseOpenRound: () => void = () => {},
  runtimeDiagnostics: string[] = [],
  failKeys = false,
  foreign = false;
let databasePrefix = 'personal';
const FIXED_NOW = 1_800_000_000_000;
/** A complete composer input: members sign only inputs whose agent is chosen. */
const syntheticComposerInput = (text: string) => ({
  prompt: text,
  inputBlocks: [{ type: 'text', text }],
  cliType: 'builtin',
  agentType: 'codex',
});
let fixedClock: Clock.Clock;
let graceElapsed = 0;
let controlledClock:
  | {
      advance(ms: number): Effect.Effect<void>;
      expire(): Effect.Effect<void>;
      entered: Deferred.Deferred<void>;
    }
  | undefined;
let closeFibers: Fiber.Fiber<Exit.Exit<unknown, unknown>>[] = [];
let pendingWork: Fiber.Fiber<unknown, unknown> | undefined;
let failControl = false;
let stagedGroup: EpochStagedGroup | null = null;
let failStaging = false;
let oldSession: typeof session;
/** The runtime's retained offer after this device starts re-pairing with a new offer. */
let runtimeRetained: PersonalPairingOffer | undefined;
/** The installation binding before a replacement, to read its preserved originals. */
let preservedBinding: import('@lody/e2ee-core/services').ClientCustodyBinding | undefined;
let genuineCandidateHistory: string | null = null;
/** Remote deadlines elapse only when a test expires them, never by wall-clock time. */
const deadlineWaiters = new Set<() => void>();
let deadlinesExpired = false;
const deadlineSleep = () =>
  Effect.callback<void>((resume) => {
    const finish = () => resume(Effect.void);
    if (deadlinesExpired) return finish();
    deadlineWaiters.add(finish);
    return Effect.sync(() => {
      deadlineWaiters.delete(finish);
    });
  });
/** A remote call that never answers until the network returns. `landed` appends first. */
let hang: 'feed' | 'append' | 'append-landed' | 'exchange' | null = null;
const signal = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
};
let hangEntered = signal();
const hung = <A>(): Effect.Effect<A> =>
  Effect.suspend(() => {
    hangEntered.resolve();
    return Effect.never;
  });
let otherSession: typeof session;
let trackNextReader = false;
/** The synthetic member relay: one waiting applicant at a time, plus a call log. */
let memberRelay: {
  item?: E2eeMemberRequest;
  others: E2eeMemberRequest[];
  /** What the relay answers when asked for the listed item, if it lies. */
  readAs?: E2eeMemberRequest;
  calls: string[];
  /** Joining side: every key package this account submitted, in order. */
  submitted?: string[];
  /** The relay reports `committed` before the ledger shows the admission. */
  claimLies?: boolean;
  /** The workspace admits nobody more. */
  full?: boolean;
  /** Request ids an approver rejected. */
  rejected?: Set<string>;
  /** The latest invitation this device endorsed, as the relay stored it. */
  invitation?: E2eeMemberOffer;
  invitedEmail?: string;
  /** The item listed before a swap, restored byte for byte. */
  listed?: E2eeMemberRequest;
} = { calls: [], others: [] };
let loseNextAppendReply = false;
let failNextAppend = false;
/** The relay authenticates the admitted device's own credential, as the real one does. */
function memberRelayAccess(access: { workspaceId: string; credential: string }) {
  const claim = decodePersonalRequest(localStorage.getItem('last-request')!);
  if (
    access.workspaceId !== offer.workspaceId ||
    toHex(sha256(fromHex(access.credential))) !== claim.credentialHash
  )
    throw new Error('wrong device credential');
}
/** What the relay records for a submitted key package; `committed` follows the ledger
 * unless the relay is set to claim it early. */
function memberRequestFor(keyPackageHex: string, accountId: string): E2eeMemberRequest {
  const { request } = decodeMemberKeyPackage(keyPackageHex);
  const signingPublicKey = toHex(request.keyBundle.transportPublicKey);
  const admitted = !!deviceByTransportKey(view().inspectState(), signingPublicKey);
  return {
    id: 'relay-join',
    workspaceId: offer.workspaceId,
    accountId,
    keyPackageHex,
    signingPublicKey,
    requestId: toHex(request.requestId.toBytes()),
    source: 'link',
    state:
      admitted || memberRelay.claimLies
        ? 'committed'
        : memberRelay.rejected?.has(toHex(request.requestId.toBytes()))
          ? 'rejected'
          : 'pending',
    expiresAt: request.expiresAt ?? 0,
    offer: joinInvite,
  };
}
/** A synthetic joining device's public key package, signed by its own fresh key. With an
 * email invitation its request id is the one that invitation derives. */
/** Each synthetic applicant's deviceId by its transport key hex: mailbox slots name deviceIds. */
const applicantDeviceIds = new Map<string, string>();
const memberApplicant = (seed: number, requestByte: number, email?: E2eeMemberOffer) =>
  Effect.gen(function* () {
    const genesis = Result.getOrThrow(Bytes.genesisHash(fromHex(offer.genesisHash)));
    const applicant = yield* importBrowserDevice({
      signingPrivate: new Uint8Array(32).fill(seed),
      encryptionPrivate: new Uint8Array(32).fill(seed + 1),
    }).pipe(Scope.provide(scope));
    const applicantLedger = yield* ledgerSignerOf(applicant, seed + 4);
    applicantDeviceIds.set(toHex(applicant.publicKey.toBytes()), toHex(applicantLedger.deviceId));
    const joined = yield* prepareMemberJoin({
      genesis,
      requestId: Result.getOrThrow(
        Bytes.requestId(
          email
            ? fromHex(emailMemberRequestId(email.workspaceId, email.token))
            : new Uint8Array(16).fill(requestByte)
        )
      ),
      userId: Result.getOrThrow(Bytes.userId(new Uint8Array(32).fill(seed + 2))),
      expiresAt: FIXED_NOW + 3_600_000,
      signer: applicantLedger,
    });
    const request = joined.request;
    const credentialHash = toHex(sha256(new Uint8Array(32).fill(seed + 3)));
    const binding = yield* signDeviceCredentialBinding({
      genesis,
      pairingSessionId: request.requestId.toBytes(),
      credentialHash: fromHex(credentialHash),
      signer: applicantLedger,
    });
    const keyPackageHex = encodeMemberKeyPackage({
      evidence: joined.evidence,
      credentialHash,
      bindingSignature: binding,
    });
    return {
      id: 'relay-' + requestByte,
      workspaceId: offer.workspaceId,
      accountId: 'applicant-account',
      keyPackageHex,
      signingPublicKey: toHex(applicant.publicKey.toBytes()),
      requestId: toHex(request.requestId.toBytes()),
      source: email ? ('email' as const) : ('link' as const),
      state: 'pending' as const,
      expiresAt: FIXED_NOW + 3_600_000,
      offer: email ?? memberRelay.invitation!,
    } satisfies E2eeMemberRequest;
  });
let releasedReaders: { device: string; phase: string }[] = [];
let loseBegin = false,
  holdBegin = false,
  entered: Deferred.Deferred<void>,
  heldFiber: Fiber.Fiber<unknown, unknown>;
const key = Result.getOrThrow(Bytes.epochKey(new Uint8Array(32).fill(0x71)));
const view = () =>
  Result.getOrThrow(
    verifyLedger({
      anchor: Result.getOrThrow(Bytes.genesisHash(fromHex(offer.genesisHash))),
      records,
      checkpoint: { head: hashRecordBytes(records.at(-1)!), length: records.length },
    })
  );
const retain = () => localStorage.setItem('remote-records', JSON.stringify(records.map(toHex)));
const changeLastByte = (hex: string) => hex.slice(0, -2) + (hex.endsWith('00') ? '01' : '00');
/** A synthetic device's scoped ledger signer from a fixed signature seed. */
const ledgerSignerOf = (device: BrowserDevice, seed: number) =>
  makeDeviceKeySigner({
    signatureSeed: new Uint8Array(32).fill(seed),
    encryptionPublicKey: device.enc.toBytes(),
    transportPublicKey: device.publicKey.toBytes(),
  }).pipe(Scope.provide(scope));
const ownerDeviceId = () => Result.getOrThrow(Bytes.deviceId(ownerLedger.deviceId));
/** The deviceId records use for a current device named by its transport key hex. */
const currentDeviceId = (transportKeyHex: string) =>
  deviceByTransportKey(view().inspectState(), transportKeyHex)!.deviceId;
/** The owner's other device publishes epoch 1, the next key 0x72 sealed under epoch 0's. */
const remoteRotation = () =>
  Effect.gen(function* () {
    const next = Result.getOrThrow(Bytes.epochKey(new Uint8Array(32).fill(0x72))),
      genesis = Result.getOrThrow(Bytes.genesisHash(fromHex(offer.genesisHash)));
    const body = Result.getOrThrow(
      encodeCbor([
        view().head.toBytes(),
        ownerLedger.deviceId,
        [
          7,
          1,
          Result.getOrThrow(commitEpochKey(genesis, 1, next)).toBytes(),
          Result.getOrThrow(
            sealHistoryPacket({ genesis, epoch: 1, currentKey: next, previousKey: key })
          ),
        ],
      ])
    );
    return yield* signLedgerRecord(
      Result.getOrThrow(prepareLedgerRecord(view(), body)),
      ownerLedger
    );
  });
let raceNextAppend = false;
const stagingDeletes: { recordHash: string; occupiedEpoch: number }[] = [],
  stagedHashes: string[] = [];
let feedReadAfterCalls = 0,
  logReadFromCalls = 0,
  logReadCalls = 0,
  installedLoadEpochs: number[] = [],
  extraMachineSeed = 40;
export async function boot(
  input: typeof mode = 'create-or-open',
  controlledClose = false,
  prefix = 'personal',
  recoveryAccount?: string,
  genesisAccount = recoveryAccount
) {
  graceElapsed = 0;
  databasePrefix = prefix;
  mode = input;
  events = [];
  putAttempts = [];
  refusePuts = false;
  watched = new Set();
  watchedFrom = 0;
  deliverySleeps = [];
  holdDeliveryRetry = false;
  putMark = 0;
  openRoundSleeps = [];
  feedReadAfterCalls = 0;
  logReadFromCalls = 0;
  logReadCalls = 0;
  installedLoadEpochs = [];
  extraMachineSeed = 40;
  openRoundGate = new Promise((resolve) => {
    releaseOpenRound = resolve;
  });
  runtimeDiagnostics = [];
  session = undefined;
  await Effect.runPromise(
    Effect.gen(function* () {
      scope = yield* Scope.make();
      closeFibers = [];
      releasedReaders = [];
      pendingWork = undefined;
      let controlledSleep: Clock.Clock['sleep'] | undefined;
      if (controlledClose) {
        let now = 0;
        const waiting = new Set<{ deadline: number; finish: () => void }>();
        const timerEntered = yield* Deferred.make<void>();
        controlledSleep = (duration) =>
          Effect.callback<void>((resume) => {
            const entry = {
              deadline: now + Duration.toMillis(duration),
              finish: () => resume(Effect.void),
            };
            waiting.add(entry);
            Deferred.doneUnsafe(timerEntered, Effect.void);
            if (entry.deadline <= now) {
              waiting.delete(entry);
              entry.finish();
            }
            return Effect.sync(() => {
              waiting.delete(entry);
            });
          });
        controlledClock = {
          entered: timerEntered,
          expire: () =>
            Effect.sync(() => {
              for (const entry of waiting) {
                waiting.delete(entry);
                entry.finish();
              }
            }),
          advance: (ms) =>
            Effect.sync(() => {
              now += ms;
              for (const entry of waiting)
                if (entry.deadline <= now) {
                  waiting.delete(entry);
                  entry.finish();
                }
            }),
        };
      } else controlledClock = undefined;
      fixedClock = yield* Clock.clockWith((clock) =>
        Effect.succeed({
          currentTimeMillisUnsafe: () => FIXED_NOW + graceElapsed,
          currentTimeMillis: Effect.sync(() => FIXED_NOW + graceElapsed),
          currentTimeNanosUnsafe: () => BigInt(FIXED_NOW) * 1_000_000n,
          currentTimeNanos: Effect.succeed(BigInt(FIXED_NOW) * 1_000_000n),
          monotonicTimeNanosUnsafe: () => BigInt(graceElapsed) * 1_000_000n,
          monotonicTimeNanos: Effect.sync(() => BigInt(graceElapsed) * 1_000_000n),
          sleep: controlledSleep ?? clock.sleep.bind(clock),
        })
      );
      owner = yield* importBrowserDevice({
        signingPrivate: new Uint8Array(32).fill(10),
        encryptionPrivate: new Uint8Array(32).fill(9),
      }).pipe(Scope.provide(scope));
      ownerLedger = yield* ledgerSignerOf(owner, 0x5a);
      const genesis = yield* signGenesisRecord({
        signer: ownerLedger,
        initialKey: key,
        membershipId: Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(10))),
        userId: genesisAccount
          ? Result.getOrThrow(accountUserId(genesisAccount))
          : Result.getOrThrow(Bytes.userId(new Uint8Array(32).fill(8))),
      });
      // Composite signatures are randomized: a reopened page keeps the genesis bytes it
      // published instead of signing the same body again.
      records = localStorage.getItem('remote-records')
        ? JSON.parse(localStorage.getItem('remote-records')!).map(fromHex)
        : [
            genesis.record,
            yield* signLedgerRecord(
              Result.getOrThrow(
                prepareLedgerCommand(
                  Result.getOrThrow(
                    verifyLedger({
                      anchor: genesis.genesis,
                      records: [genesis.record],
                      checkpoint: { head: hashRecordBytes(genesis.record), length: 1 },
                    })
                  ),
                  Result.getOrThrow(Bytes.deviceId(ownerLedger.deviceId)),
                  { _tag: 'DeclareCapabilities', capabilities: [1, 2] }
                )
              ),
              ownerLedger
            ),
          ];
      if (!localStorage.getItem('remote-records')) retain();
      offer = {
        version: 1,
        workspaceId: 'workspace-A',
        genesisHash: toHex(genesis.genesis.toBytes()),
        genesisRecordHex: toHex(records[0]!),
        membershipId: '0a'.repeat(16),
        endorser: toHex(owner.publicKey.toBytes()),
        pairingSessionId: '11'.repeat(16),
      };
      const ws = Layer.succeed(WorkspaceScope, { genesis: genesis.genesis });
      const options = {
        databaseName: `${databasePrefix}-ledger`,
        accountId: recoveryAccount ?? 'account',
        workspaceId: offer.workspaceId,
        mode,
      };
      const base = Layer.mergeAll(
        indexedDbClientStores(options),
        indexedDbClientInstallationStore({ ...options, databaseName: `${databasePrefix}-custody` }),
        browserClientWriter({
          accountId: recoveryAccount ?? 'account',
          workspaceId: offer.workspaceId,
          // Controlled-close boots move every timer by hand; their in-tab calls keep the
          // no-wait conflict, so only the close budget waits on the injected clock.
          ...(controlledClose ? { queueTimeout: 0 } : {}),
        })
      ).pipe(Layer.provide(ws));
      const platform = PersonalHostPlatform.of({
        scope: {
          accountId: recoveryAccount ?? 'account',
          workspaceId: offer.workspaceId,
          genesis: genesis.genesis,
        },
        protection: 'web-crypto',
        confirmsMemberRemoval: (binding) =>
          Effect.sync(
            () => view().classifyDevice?.(deviceIdHex(binding.deviceId)) === 'member-removed'
          ),
        members: {
          createInvitation: (access, input) =>
            Effect.gen(function* () {
              memberRelayAccess(access);
              memberRelay.calls.push('invite:' + input.offer.mode);
              // Like the relay: inviting an email that already has a pending invitation
              // re-sends that one and answers with it.
              if (input.email !== undefined && input.email === memberRelay.invitedEmail)
                return { offer: memberRelay.invitation! };
              memberRelay.invitation = input.offer;
              memberRelay.invitedEmail = input.email;
              // A dishonest relay answers a link with a checkpoint of its own.
              return {
                offer: input.email
                  ? input.offer
                  : { ...input.offer, checkpointHash: 'ff'.repeat(32) },
              };
            }),
          pending: (access) =>
            Effect.sync(() => {
              memberRelayAccess(access);
              memberRelay.calls.push('pending');
              const item = memberRelay.item;
              return {
                invitations: [],
                items: [...(item ? [item] : []), ...memberRelay.others].map((entry) => ({
                  ...entry,
                  applicantName: 'Riley',
                  applicantEmail: 'r@example.test',
                  memberLimitReached: memberRelay.full,
                })),
                hasMore: false,
                seatPreview: null as never,
              };
            }),
          read: (access, requestId) =>
            Effect.sync(() => {
              memberRelayAccess(access);
              memberRelay.calls.push('read');
              const listed = [memberRelay.item!, ...memberRelay.others].find(
                (entry) => entry.requestId === requestId
              );
              if (!listed) throw new Error('unknown request');
              const item =
                memberRelay.readAs && listed === memberRelay.item
                  ? { ...memberRelay.readAs, requestId }
                  : listed;
              const admitted = !!deviceByTransportKey(view().inspectState(), item.signingPublicKey);
              return { ...item, state: admitted ? ('committed' as const) : item.state };
            }),
          reject: (access) =>
            Effect.sync(() => {
              memberRelayAccess(access);
              return { state: 'rejected' as const };
            }),
          revoke: (access) =>
            Effect.sync(() => {
              memberRelayAccess(access);
              return { revoked: true as const };
            }),
          submit: (input) =>
            Effect.sync(() => {
              (memberRelay.submitted ??= []).push(input.keyPackageHex);
              return memberRequestFor(input.keyPackageHex, recoveryAccount ?? 'account');
            }),
          claim: (input) =>
            Effect.sync(() => {
              const keyPackageHex = (memberRelay.submitted ?? []).find(
                (hex) =>
                  toHex(decodeMemberKeyPackage(hex).request.requestId.toBytes()) === input.requestId
              );
              if (!keyPackageHex || input.workspaceId !== offer.workspaceId)
                throw new Error('unknown request');
              return memberRequestFor(keyPackageHex, recoveryAccount ?? 'account');
            }),
          retire: (input) =>
            Effect.sync(() => {
              memberRelay.calls.push(input.cancelPending ? 'retire:cancel-pending' : 'retire');
              // Like the real relay: only an ended or applicant-cancelled request ends.
              const state = memberRequestFor(
                input.keyPackageHex,
                recoveryAccount ?? 'account'
              ).state;
              if (input.cancelPending && state === 'pending') {
                const { request } = decodeMemberKeyPackage(input.keyPackageHex);
                (memberRelay.rejected ??= new Set()).add(toHex(request.requestId.toBytes()));
                return { state: 'cancelled' as const };
              }
              return { state: state === 'rejected' ? ('cancelled' as const) : state };
            }),
        },
        contentToken: (binding, credential, request) =>
          Effect.gen(function* () {
            const current = view();
            if (!current.inspectState().devices.has(deviceIdHex(binding.deviceId)))
              return yield* Effect.fail(new Error('not admitted'));
            const claim = decodePersonalRequest(localStorage.getItem('last-request')!);
            if (toHex(sha256(credential)) !== claim.credentialHash)
              return yield* Effect.fail(new Error('wrong device credential'));
            events.push('content-grant:' + JSON.stringify(request));
            if (holdToken) {
              yield* Deferred.succeed(tokenEntered, undefined);
              yield* Deferred.await(tokenRelease);
            }
            return {
              token: 'synthetic-short-lived-content',
              attachmentToken: 'synthetic-attachment-only',
              bucketId: badToken ? 'lody' : 'protected-fixture',
              gatewayBaseUrl: 'https://streams.example.test',
              expiresIn: 900,
              expiresAt: FIXED_NOW + graceElapsed + 900000,
            };
          }),
        custody: (binding, candidateRequest) =>
          browserClientCustody({
            databaseName: `${databasePrefix}-custody`,
            binding,
            mode,
            candidateRequest,
          }).pipe(Layer.provide(ws)),
        control: (binding, _credential, approval) =>
          Layer.effectContext(
            Effect.gen(function* () {
              if (trackNextReader) {
                trackNextReader = false;
                // Registered first, observed after the real control stores release.
                yield* Effect.addFinalizer(() =>
                  Effect.gen(function* () {
                    const current = yield* Context.get(baseContext, ClientInstallationStore)
                      .read()
                      .pipe(Effect.orDie);
                    if (current)
                      releasedReaders.push({
                        device: toHex(current.binding.device.toBytes()),
                        phase: current.phase,
                      });
                  })
                );
              }
              if (failControl) {
                failControl = false;
                return yield* Effect.fail(new Error('synthetic ledger I/O'));
              }
              const ledgerCtx = yield* Layer.build(
                indexedDbClientStores(options).pipe(Layer.provide(ws))
              );
              const business = yield* Layer.build(
                indexedDbClientStores({
                  ...options,
                  databaseName: databasePrefix + '-submission-' + binding.installationId,
                }).pipe(Layer.provide(ws))
              );
              const source = Layer.succeed(LedgerFeedSource, {
                readAfter: (offset: string) =>
                  Effect.gen(function* () {
                    feedReadAfterCalls++;
                    if (hang === 'feed') return yield* hung<never>();
                    if (localStorage.getItem('synthetic-offline'))
                      return yield* new LedgerFeedError({ code: 'native-unavailable' });
                    const start = offset === '-1' ? 0 : Number(offset.split('/')[1]);
                    return {
                      requestOffset: offset,
                      nextOffset: start === records.length ? offset : 'opaque/' + records.length,
                      records: records.slice(start),
                      upToDate: true,
                    };
                  }),
              });
              const log = Layer.succeed(LedgerLog, {
                readFrom: (_anchor, base) =>
                  Effect.sync(() => {
                    logReadFromCalls++;
                    return {
                      records: records.slice(base.length).map((r) => new Uint8Array(r)),
                      checkpoint: { head: view().head, length: records.length },
                    };
                  }),
                read: () =>
                  Effect.sync(() => {
                    logReadCalls++;
                    return {
                      records: records.map((r) => new Uint8Array(r)),
                      checkpoint: { head: view().head, length: records.length },
                    };
                  }),
                appendCas: (_anchor, expected, record) =>
                  Effect.gen(function* () {
                    if (localStorage.getItem('quota-once') === '1') {
                      localStorage.removeItem('quota-once');
                      return yield* new LedgerLogError({
                        reason: 'self-service-rate-limited',
                        retryAt: 3600000,
                      });
                    }
                    if (hang === 'append') return yield* hung<never>();
                    if (failNextAppend) {
                      failNextAppend = false;
                      return yield* new LedgerLogError({});
                    }
                    if (raceNextAppend) {
                      raceNextAppend = false;
                      records.push(yield* Effect.orDie(remoteRotation()));
                      retain();
                      return yield* new LedgerLogError({});
                    }
                    if (expected.length !== records.length || !expected.head.equals(view().head))
                      return yield* new LedgerLogError({});
                    records.push(new Uint8Array(record));
                    retain();
                    if (hang === 'append-landed') return yield* hung<never>();
                    if (loseNextAppendReply) {
                      // The record landed; only its reply is lost on the way back.
                      loseNextAppendReply = false;
                      return yield* new LedgerLogError({
                        cause: new Error('synthetic lost reply'),
                      });
                    }
                    return undefined;
                  }),
              });
              const ports = Layer.mergeAll(
                ws,
                source,
                log,
                Layer.succeed(LedgerFeedStore, Context.get(ledgerCtx, LedgerFeedStore)),
                Layer.succeed(LedgerPinStore, Context.get(ledgerCtx, LedgerPinStore)),
                Layer.succeed(SubmissionJournal, Context.get(business, SubmissionJournal))
              );
              return yield* Layer.build(
                personalLedgerControl({ approval }).pipe(Layer.provide(ports))
              );
            })
          ),
        keys: (binding) => {
          if (failKeys) {
            failKeys = false;
            return Layer.effectContext(Effect.fail(new Error('synthetic key I/O')));
          }
          const keyStores = Layer.effectContext(
            Effect.gen(function* () {
              const built = yield* Layer.build(
                indexedDbClientKeyStores({
                  databaseName: `${databasePrefix}-custody`,
                  binding,
                  mode,
                })
              );
              const inner = Context.get(built, InstalledKeyStore);
              return Context.add(built, InstalledKeyStore, {
                ...inner,
                load: (epoch) =>
                  Effect.sync(() => {
                    installedLoadEpochs.push(epoch);
                  }).pipe(Effect.andThen(inner.load(epoch))),
              });
            })
          );
          return Layer.mergeAll(
            keyStores,
            Layer.succeed(KeyMailbox, {
              // The watched device's slot holds an envelope only after this device stored one.
              status: (slot) =>
                Effect.succeed({
                  ...slot,
                  revision: 0,
                  status:
                    !watched.has(slot.recipient) ||
                    putAttempts
                      .slice(watchedFrom)
                      .some((item) => item.stored && item.recipient === slot.recipient)
                      ? ('InstallationReported' as const)
                      : ('NeedsEnvelope' as const),
                }),
              fetch: (epoch) =>
                Effect.gen(function* () {
                  if (failMailbox) {
                    failMailbox = false;
                    return yield* new BackendError({
                      service: 'mailbox',
                      reason: 'unavailable',
                      cause: new Error('synthetic temporary mailbox I/O'),
                    });
                  }
                  events.push('fetch');
                  const current = view(),
                    target = current.inspectState().devices.get(deviceIdHex(binding.deviceId));
                  if (
                    !target ||
                    (epoch > 0 && !(epoch === 1 && localStorage.getItem('current-mailbox') === '1'))
                  )
                    return { items: [], next: null };
                  const prepared = yield* prepareEpochEnvelope({
                    context: {
                      genesis: binding.genesis,
                      epoch: Result.getOrThrow(Bytes.epochNumber(epoch)),
                      sender: ownerDeviceId(),
                      recipient: binding.deviceId,
                    },
                    key:
                      epoch === 1
                        ? Result.getOrThrow(Bytes.epochKey(new Uint8Array(32).fill(0x72)))
                        : key,
                    signer: ownerLedger,
                    ledger: () => Effect.succeed(current),
                  });
                  const frame = prepared;
                  return {
                    items: [{ sender: toHex(ownerLedger.deviceId), frame }],
                    next: null,
                  };
                }).pipe(Effect.orDie),
              report: (report) =>
                Effect.fromResult(
                  authenticateInstallationReport({
                    view: view(),
                    genesis: binding.genesis,
                    authenticatedRecipient: binding.deviceId,
                    report,
                  })
                ).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      localStorage.setItem('installation-report', toHex(report));
                      events.push('installation-report');
                    })
                  ),
                  Effect.asVoid,
                  Effect.orDie
                ),
              repair: () =>
                Effect.sync(() => {
                  events.push('repair');
                }),
              put: (id, frame) =>
                Effect.suspend(() => {
                  putAttempts.push({
                    id,
                    frame: toHex(frame),
                    recipient: Result.getOrThrow(envelopeRouting(frame)).recipient,
                    stored: !refusePuts,
                  });
                  if (refusePuts)
                    return Effect.fail(
                      new BackendError({
                        service: 'mailbox',
                        reason: 'unavailable',
                        cause: new Error('synthetic refused envelope storage'),
                      })
                    );
                  events.push('put');
                  return Effect.void;
                }),
              read: (id) =>
                Effect.succeed(
                  ((frame) => (frame ? fromHex(frame) : null))(
                    putAttempts.find((item) => item.id === id && item.stored)?.frame
                  )
                ),
            }),
            Layer.succeed(EpochStagingStore, {
              // A key update this device publishes stages its group here and reads it back.
              stageGroup: (group) =>
                Effect.sync(() => {
                  stagedGroup = group;
                  stagedHashes.push(group.recordHash);
                }),
              readGroup: (key) =>
                Effect.gen(function* () {
                  if (failStaging) {
                    failStaging = false;
                    return yield* Effect.fail(
                      new BackendError({
                        service: 'EpochStagingStore',
                        reason: 'unavailable',
                      })
                    );
                  }
                  return stagedGroup?.recordHash === key.recordHash ? stagedGroup : null;
                }),
              deleteGroup: (key, occupied) =>
                Effect.sync(() => {
                  stagingDeletes.push({
                    recordHash: key.recordHash,
                    occupiedEpoch: occupied.epoch,
                  });
                  if (stagedGroup?.recordHash === key.recordHash) stagedGroup = null;
                }),
            }),
            Layer.succeed(EpochPublicationSource, {
              current: () => Effect.succeed(stagedGroup?.record ?? records[0]),
            })
          );
        },
        evidence: (binding) =>
          indexedDbClientApprovalEvidence({
            databaseName: `${databasePrefix}-custody`,
            binding,
            mode,
          }),
        rpc: (binding) =>
          indexedDbClientRpcOriginals({ databaseName: `${databasePrefix}-custody`, binding, mode }),
        iroh: {
          open: async (seed) => {
            irohFixture.entered?.();
            if (irohFixture.gate) await irohFixture.gate;
            // Derive the public key the native endpoint would use from this exact seed.
            irohFixture.openedKey = await Effect.runPromise(
              Effect.scoped(
                Effect.map(
                  importBrowserDevice({
                    signingPrivate: new Uint8Array(seed),
                    encryptionPrivate: new Uint8Array(32).fill(7),
                  }),
                  (derived) => toHex(derived.publicKey.toBytes())
                )
              )
            );
            irohFixture.handedSeed = seed;
            return {
              connectionPath: async () => (irohFixture.connected ? 'direct' : 'none'),
              hasConnection: async (id) => {
                irohFixture.targets.push(id);
                return irohFixture.connected;
              },
              warm: async () => {
                irohFixture.connected = true;
              },
              call: async (_id, request) => {
                irohFixture.requests.push(new TextDecoder().decode(request));
                const envelope = JSON.parse(new TextDecoder().decode(request)) as { id: string };
                const replies = [
                  new TextEncoder().encode(
                    JSON.stringify({ id: envelope.id, frame: 'cd'.repeat(150) })
                  ),
                ];
                return {
                  nextReply: async () => replies.shift() ?? null,
                  cancel: () => {},
                };
              },
              close: async () => {
                irohFixture.closed++;
              },
            };
          },
        },
        drainOld: () => (session ? session.close() : Effect.void),
        deadlines: { sleep: deadlineSleep },
      });
      const remote = PersonalHostRemote.of({
        accountId: recoveryAccount ?? 'account',
        ...(localStorage.getItem('qualify-approval-history')
          ? {
              history: (_credential: Uint8Array) =>
                Effect.gen(function* () {
                  if (localStorage.getItem('synthetic-offline'))
                    return yield* new LedgerFeedError({ code: 'native-unavailable' });
                  const historyRecords = localStorage.getItem('truncate-approval-history')
                    ? records.slice(0, 1)
                    : records;
                  return [
                    {
                      workspaceId: offer.workspaceId,
                      genesisHash: offer.genesisHash,
                      checkpoint: {
                        length: historyRecords.length,
                        headHash: toHex(hashRecordBytes(historyRecords.at(-1)!).toBytes()),
                      },
                      startIndex: 0,
                      recordsHex: historyRecords.map(toHex),
                      position: 'opaque/' + records.length,
                      nextCursor: null,
                    },
                  ];
                }),
            }
          : {}),
        joinSource: (_credential: Uint8Array) => ({
          readRecords: (fromIndex: number, limit: number) =>
            Effect.gen(function* () {
              if (localStorage.getItem('synthetic-offline')) return yield* new LedgerLogError({});
              const historyRecords = localStorage.getItem('truncate-approval-history')
                ? records.slice(0, 1)
                : records;
              const slice = historyRecords.slice(fromIndex, fromIndex + limit);
              return {
                records: slice.map((r) => new Uint8Array(r)),
                tip: {
                  length: historyRecords.length,
                  head: hashRecordBytes(historyRecords.at(-1)!),
                },
                nextOffset: 'opaque/' + (fromIndex + slice.length),
              };
            }),
          readSnapshot: () => Effect.fail(new LedgerLogError({})),
        }),
        exchange: (request: PersonalExchange) =>
          Effect.gen(function* () {
            if (hang === 'exchange') return yield* hung<never>();
            const prior = localStorage.getItem('request:' + request.pairingSessionId);
            if (prior && prior !== request.requestHex) throw new Error('changed request');
            localStorage.setItem('request:' + request.pairingSessionId, request.requestHex);
            localStorage.setItem('last-request', request.requestHex);
            if (loseBegin) {
              loseBegin = false;
              return yield* Effect.fail(new Error('synthetic unknown relay result'));
            }
            if (holdBegin) {
              yield* Deferred.succeed(entered, undefined);
              return yield* Effect.tryPromise({
                try: (signal) =>
                  new Promise<PersonalExchangeResponse>((_resolve, reject) => {
                    signal.addEventListener(
                      'abort',
                      () => {
                        events.push('network-aborted');
                        reject(new Error('aborted'));
                      },
                      { once: true }
                    );
                  }),
                catch: (cause) => cause,
              });
            }
            const approved =
              request.pairingSessionId === offer.pairingSessionId
                ? localStorage.getItem('approved')
                : null;
            const history =
              request.pairingSessionId === '22'.repeat(16)
                ? localStorage.getItem('candidate-history')
                : null;
            return {
              version: 1,
              accountId: foreign ? 'foreign' : (recoveryAccount ?? 'account'),
              workspaceId: offer.workspaceId,
              genesisHash: offer.genesisHash,
              pairingSessionId: request.pairingSessionId,
              requestHex: request.requestHex,
              status:
                approved || history
                  ? 'approved'
                  : request.action === 'cancel'
                    ? 'cancelled'
                    : 'pending',
              ...(history ? { history: JSON.parse(history) } : {}),
            } satisfies PersonalExchangeResponse;
          }),
      });
      const ownedPorts = Layer.effectContext(
        Effect.gen(function* () {
          const ctx = yield* Layer.build(base);
          baseContext = Context.pick(ClientInstallationStore, ClientPairingOriginalStore)(ctx);
          return ctx.pipe(
            Context.add(PersonalHostPlatform, platform),
            Context.add(PersonalHostRemote, remote)
          );
        })
      );
      runtimePorts = ownedPorts;
      host = yield* makeOwnedPersonalDeviceHost(ownedPorts).pipe(
        Scope.provide(scope),
        Effect.provideService(Clock.Clock, fixedClock)
      );
    })
  );
}
export async function invoke(action: string) {
  const invocation = await Effect.runPromise(
    Effect.result(
      Effect.gen(function* () {
        switch (action) {
          case 'corruptInstallation':
            return yield* Effect.tryPromise({
              try: () =>
                new Promise<boolean>((resolve, reject) => {
                  const request = indexedDB.open(`${databasePrefix}-custody`);
                  request.onerror = () => reject(request.error);
                  request.onsuccess = () => {
                    const db = request.result,
                      tx = db.transaction('installation', 'readwrite'),
                      store = tx.objectStore('installation'),
                      read = store.get(0);
                    read.onsuccess = () => {
                      const row = read.result;
                      row.current.wrapped[0].blob[1] ^= 1;
                      store.put(row, 0);
                    };
                    tx.oncomplete = () => {
                      db.close();
                      resolve(true);
                    };
                    tx.onabort = () => {
                      db.close();
                      reject(tx.error);
                    };
                  };
                }),
              catch: (cause) => cause,
            });
          case 'requestOriginal': {
            const current = yield* Context.get(baseContext, ClientInstallationStore).read();
            if (!current) throw new Error('missing installation');
            const row = yield* Context.get(baseContext, ClientPairingOriginalStore).load({
              ...current.binding,
              pairingSessionId: offer.pairingSessionId,
              purpose: 'request',
            });
            return row
              ? (JSON.parse(new TextDecoder().decode(row.original)).requestHex as string)
              : null;
          }
          case 'openReader':
            trackNextReader = true;
            otherSession = yield* host.open(offer);
            return true;
          case 'releasedReaders':
            return [...releasedReaders];
          case 'otherLedger':
            return { length: (yield* otherSession!.ledger()).length };
          case 'closeOwners': {
            const owners = closeFibers.flatMap((fiber) => {
              const result = fiber.pollUnsafe();
              if (!result || Exit.isFailure(result) || Exit.isSuccess(result.value)) return [];
              const error = Cause.squash(result.value.cause);
              return error instanceof PersonalCloseIncomplete ? [error.owner] : [];
            });
            return {
              shared: owners.every((retained) => retained === owners[0]),
              settled: yield* Effect.forEach(owners, (retained) => retained.settled()),
            };
          }
          case 'currentPhase':
            return (yield* Context.get(baseContext, ClientInstallationStore).read())?.phase;
          case 'startPrepare':
            pendingWork = yield* Effect.forkIn(host.prepare(offer), scope);
            return true;
          case 'startKeyRound':
            pendingWork = yield* Effect.forkIn(session!.keyRound(), scope);
            return true;
          case 'startHostClose':
          case 'startSessionClose': {
            const close = action === 'startHostClose' ? host.close : session!.close;
            for (let index = 0; index < 2; index++)
              closeFibers.push(
                yield* Effect.forkIn(
                  Effect.exit(close()).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 32)),
                  scope,
                  { startImmediately: true }
                )
              );
            return true;
          }
          case 'waitCloseBudget':
            yield* Deferred.await(controlledClock!.entered);
            return true;
          case 'advanceCloseBudget':
            yield* controlledClock!.advance(5000);
            for (const fiber of closeFibers) yield* Fiber.join(fiber);
            return true;
          case 'expireCloseWaiters':
            if (controlledClock) yield* controlledClock.expire();
            return true;
          case 'closeOutcomes':
            return closeFibers.map((fiber) => {
              const result = fiber.pollUnsafe();
              if (!result) return { state: 'pending' };
              if (Exit.isFailure(result)) return { state: 'interrupted' };
              if (Exit.isSuccess(result.value)) return { state: 'closed' };
              const error = Cause.squash(result.value.cause);
              return {
                state: 'failed',
                code:
                  typeof error === 'object' && error !== null && 'code' in error
                    ? error.code
                    : 'unknown',
              };
            });
          case 'joinClose':
            for (const fiber of closeFibers) {
              const result = yield* Fiber.join(fiber);
              if (Exit.isFailure(result)) {
                const error = Cause.squash(result.cause);
                if (error instanceof PersonalCloseIncomplete) yield* error.owner.awaitSettled();
              }
            }
            return pendingWork ? Exit.isFailure(yield* Fiber.await(pendingWork)) : false;
          case 'closeSession':
            yield* session!.close();
            return true;
          case 'offline':
            localStorage.setItem('synthetic-offline', '1');
            return true;
          case 'prepare':
            return yield* host.prepare(offer);
          case 'lostBegin':
            loseBegin = true;
            return yield* host.begin(offer);
          case 'startHeld':
            holdBegin = true;
            entered = yield* Deferred.make<void>();
            heldFiber = yield* Effect.forkIn(host.begin(offer), scope);
            yield* Deferred.await(entered);
            return true;
          case 'heldOutcome':
            return Exit.isFailure(yield* Fiber.await(heldFiber));
          case 'begin':
            return yield* host.begin(offer);
          case 'claim':
            return yield* host.claim(offer);
          case 'foreignClaim':
            foreign = true;
            return yield* host.claim(offer).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  foreign = false;
                })
              )
            );
          case 'approve': {
            const prepared = yield* host.prepare(offer),
              request = decodePersonalRequest(prepared.requestHex);
            const proposal = Result.getOrThrow(
              prepareLedgerCommand(view(), ownerDeviceId(), {
                _tag: 'AdmitDevice',
                kind: 'personal',
                keyBundle: Result.getOrThrow(
                  evidenceKeyBundle(fromHex(request.possessionEvidence))
                ),
                possessionDigest: possessionDigestOf(fromHex(request.possessionEvidence)),
              })
            );
            records.push(yield* signLedgerRecord(proposal, ownerLedger));
            retain();
            localStorage.setItem('approved', '1');
            return true;
          }
          // Account-wide pairing: no per-workspace offer; the endorser arrives with the approval.
          case 'accountPrepare':
            return yield* host.prepareAccount({
              genesisRecordHex: offer.genesisRecordHex,
              membershipId: offer.membershipId,
            });
          case 'accountApproveAndAccept': {
            const pin = {
              genesisRecordHex: offer.genesisRecordHex,
              membershipId: offer.membershipId,
            };
            const prepared = yield* host.prepareAccount(pin),
              request = decodePersonalRequest(prepared.requestHex);
            const proposal = Result.getOrThrow(
              prepareLedgerCommand(view(), ownerDeviceId(), {
                _tag: 'AdmitDevice',
                kind: 'personal',
                keyBundle: Result.getOrThrow(
                  evidenceKeyBundle(fromHex(request.possessionEvidence))
                ),
                possessionDigest: possessionDigestOf(fromHex(request.possessionEvidence)),
              })
            );
            records.push(yield* signLedgerRecord(proposal, ownerLedger));
            retain();
            yield* host.acceptAccountHistory({
              ...pin,
              pages: [
                {
                  workspaceId: offer.workspaceId,
                  genesisHash: offer.genesisHash,
                  checkpoint: { length: records.length, headHash: toHex(view().head.toBytes()) },
                  startIndex: 0,
                  recordsHex: records.map(toHex),
                  position: 'opaque/' + records.length,
                  nextCursor: null,
                },
              ],
            });
            return true;
          }
          // A Member approver cannot sign a snapshot: install from the full history.
          case 'accountApproveByHistory': {
            const pin = {
              genesisRecordHex: offer.genesisRecordHex,
              membershipId: offer.membershipId,
            };
            const prepared = yield* host.prepareAccount(pin),
              request = decodePersonalRequest(prepared.requestHex);
            const proposal = Result.getOrThrow(
              prepareLedgerCommand(view(), ownerDeviceId(), {
                _tag: 'AdmitDevice',
                kind: 'personal',
                keyBundle: Result.getOrThrow(
                  evidenceKeyBundle(fromHex(request.possessionEvidence))
                ),
                possessionDigest: possessionDigestOf(fromHex(request.possessionEvidence)),
              })
            );
            records.push(yield* signLedgerRecord(proposal, ownerLedger));
            retain();
            yield* host.acceptAccountHistory({
              ...pin,
              pages: [
                {
                  workspaceId: offer.workspaceId,
                  genesisHash: offer.genesisHash,
                  checkpoint: { length: records.length, headHash: toHex(view().head.toBytes()) },
                  startIndex: 0,
                  recordsHex: records.map(toHex),
                  position: 'opaque/' + records.length,
                  nextCursor: null,
                },
              ],
            });
            return true;
          }
          case 'accountOpen':
            if (session) yield* session.close();
            session = yield* host.open(
              accountPairingOffer(host.scope, {
                genesisRecordHex: offer.genesisRecordHex,
                membershipId: offer.membershipId,
              })
            );
            return true;
          // This admitted device approves another new device of the same account.
          case 'accountApproveNewDevice': {
            const fresh = yield* importBrowserDevice({
              signingPrivate: new Uint8Array(32).fill(14),
              encryptionPrivate: new Uint8Array(32).fill(15),
            }).pipe(Scope.provide(scope));
            const freshLedger = yield* ledgerSignerOf(fresh, 0x61);
            const proof = yield* prepareDeviceAdmission({
              genesis: Result.getOrThrow(Bytes.genesisHash(fromHex(offer.genesisHash))),
              membershipId: Result.getOrThrow(Bytes.membershipId(fromHex(offer.membershipId))),
              kind: 'personal',

              signer: freshLedger,
            });
            const deliveries: string[] = [];
            const sleeps: number[] = [];
            let delivered: () => void = () => {};
            const settled = new Promise<void>((resolve) => (delivered = resolve));
            const approver = makePortableAccountPairingApprover({
              workspaces: () => [
                { workspaceId: offer.workspaceId, name: 'Alpha', genesisHash: offer.genesisHash },
              ],
              session: () => Effect.succeed(session!),
              onKeyDelivery: (event) => {
                deliveries.push(
                  [event.state, event.device === toHex(freshLedger.deviceId), event.code]
                    .filter((part) => part !== undefined)
                    .join(':')
                );
                if (event.state === 'delivered' || event.state === 'ended') delivered();
              },
              // Only the injected clock moves: the mailbox recovers while the retry waits.
              keyDeliveryRetry: {
                sleep: (ms) =>
                  Effect.sync(() => {
                    sleeps.push(ms);
                    refusePuts = false;
                  }),
              },
              // The service appends the original under the account's authentication.
              appendRecord: (request) =>
                Effect.sync(() => {
                  records.push(fromHex(request.recordHex));
                  retain();
                }),
            });
            const [workspace] = yield* approver();
            const signed = yield* workspace!.sign({
              genesis: fromHex(offer.genesisHash),
              possessionEvidence: proof.evidence,
              credentialHash: new Uint8Array(32).fill(0x66),
            });
            const before = yield* session!.accountApproval.settle(signed.record);
            yield* workspace!.append(
              signed.requestId,
              signed.record,
              new Uint8Array(32).fill(0x66),
              proof.evidence
            );
            // After the admission commits the approver sends the current key to the new
            // device in the background. The first store is refused; the approver's own due
            // retry stores the journaled envelope under the same id, with no other call.
            refusePuts = true;
            watched = new Set([toHex(freshLedger.deviceId)]);
            watchedFrom = putAttempts.length;
            if (!workspace!.deliverKeys) return { delivery: 'not-scheduled' };
            yield* workspace!.deliverKeys(freshLedger.deviceId, signed.requestId);
            yield* Effect.promise(() => settled);
            const refused = putAttempts
              .slice(watchedFrom)
              .filter((item) => !item.stored)
              .map((item) => ({ id: item.id, frame: item.frame }));
            const stored = putAttempts.filter((item) => item.stored);
            const retriedExactly =
              refused.length > 0 &&
              refused.every((item) =>
                stored.some((put) => put.id === item.id && put.frame === item.frame)
              );
            const access = yield* workspace!.access();
            return {
              before,
              deliveries,
              sleeps,
              refused: refused.length > 0,
              retriedExactly,
              length: records.length,
              access: access.workspaceId === offer.workspaceId && access.credential.length === 64,
            };
          }
          case 'accountApproveOriginal': {
            const evidenceOf = (signing: number, encryption: number, seed: number) =>
              Effect.gen(function* () {
                const device = yield* importBrowserDevice({
                  signingPrivate: new Uint8Array(32).fill(signing),
                  encryptionPrivate: new Uint8Array(32).fill(encryption),
                }).pipe(Scope.provide(scope));
                const proof = yield* prepareDeviceAdmission({
                  genesis: Result.getOrThrow(Bytes.genesisHash(fromHex(offer.genesisHash))),
                  membershipId: Result.getOrThrow(Bytes.membershipId(fromHex(offer.membershipId))),
                  kind: 'personal',
                  signer: yield* ledgerSignerOf(device, seed),
                });
                return { possessionEvidence: proof.evidence };
              });
            const original = yield* session!.accountApproval.original(
              yield* evidenceOf(14, 15, 0x61)
            );
            return {
              onLedger:
                original !== null && records.some((item) => toHex(item) === toHex(original)),
              settled: original && (yield* session!.accountApproval.settle(original, false)),
              unadmitted: yield* session!.accountApproval.original(yield* evidenceOf(18, 19, 0x63)),
            };
          }
          case 'accountApproveOriginalAfterSignerRevoked': {
            const genesis = Result.getOrThrow(Bytes.genesisHash(fromHex(offer.genesisHash)));
            const membershipId = Result.getOrThrow(Bytes.membershipId(fromHex(offer.membershipId)));
            const device4 = yield* importBrowserDevice({
              signingPrivate: new Uint8Array(32).fill(20),
              encryptionPrivate: new Uint8Array(32).fill(21),
            }).pipe(Scope.provide(scope));
            const device4Ledger = yield* ledgerSignerOf(device4, 0x64);
            const proof4 = yield* prepareDeviceAdmission({
              genesis,
              membershipId,
              kind: 'personal',
              signer: device4Ledger,
            });
            const admit4 = yield* signLedgerRecord(
              Result.getOrThrow(
                prepareLedgerCommand(
                  view(),
                  Result.getOrThrow(Bytes.deviceId(ownerLedger.deviceId)),
                  {
                    _tag: 'AdmitDevice',
                    kind: 'personal',
                    keyBundle: Result.getOrThrow(evidenceKeyBundle(proof4.evidence)),
                    possessionDigest: possessionDigestOf(proof4.evidence),
                  }
                )
              ),
              ownerLedger
            );
            records.push(admit4);
            const device3 = yield* importBrowserDevice({
              signingPrivate: new Uint8Array(32).fill(14),
              encryptionPrivate: new Uint8Array(32).fill(15),
            }).pipe(Scope.provide(scope));
            const device3Ledger = yield* ledgerSignerOf(device3, 0x61);
            const revokeOwner = yield* signLedgerRecord(
              Result.getOrThrow(
                prepareLedgerCommand(
                  view(),
                  Result.getOrThrow(Bytes.deviceId(device3Ledger.deviceId)),
                  {
                    _tag: 'RevokeDevice',
                    target: Result.getOrThrow(Bytes.deviceId(ownerLedger.deviceId)),
                  }
                )
              ),
              device3Ledger
            );
            records.push(revokeOwner);
            retain();
            const settledWithRefresh = yield* session!.accountApproval.settle(admit4, true);
            const redelivered = yield* session!.accountApproval.original({
              possessionEvidence: proof4.evidence,
            });
            return {
              settledWithRefresh,
              onLedger: redelivered !== null && toHex(redelivered) === toHex(admit4),
              settled: redelivered && (yield* session!.accountApproval.settle(redelivered, false)),
            };
          }
          case 'accountApproveRace': {
            const fresh = yield* importBrowserDevice({
              signingPrivate: new Uint8Array(32).fill(16),
              encryptionPrivate: new Uint8Array(32).fill(17),
            }).pipe(Scope.provide(scope));
            const freshLedger = yield* ledgerSignerOf(fresh, 0x62);
            const evidence = () =>
              Effect.map(
                prepareDeviceAdmission({
                  genesis: Result.getOrThrow(Bytes.genesisHash(fromHex(offer.genesisHash))),
                  membershipId: Result.getOrThrow(Bytes.membershipId(fromHex(offer.membershipId))),
                  kind: 'personal',
                  signer: freshLedger,
                }),
                (proof) => ({ possessionEvidence: proof.evidence })
              );
            const loser = yield* session!.accountApproval.sign(yield* evidence());
            const winner = yield* session!.accountApproval.sign(yield* evidence());
            records.push(winner.record);
            retain();
            return {
              distinct:
                toHex(hashRecordBytes(loser.record).toBytes()) !==
                toHex(hashRecordBytes(winner.record).toBytes()),
              loser: yield* session!.accountApproval.settle(loser.record),
              winner: yield* session!.accountApproval.settle(winner.record),
            };
          }
          // The owner revokes the device this host currently opened.
          case 'revokeOpened': {
            const command = Result.getOrThrow(
              prepareLedgerCommand(view(), ownerDeviceId(), {
                _tag: 'RevokeDevice',
                target: session!.binding.deviceId,
              })
            );
            records.push(yield* signLedgerRecord(command, ownerLedger));
            retain();
            return true;
          }
          case 'hangFeed':
          case 'hangAppend':
          case 'hangAppendLanded':
          case 'hangExchange':
            hangEntered = signal();
            hang = (
              {
                hangFeed: 'feed',
                hangAppend: 'append',
                hangAppendLanded: 'append-landed',
                hangExchange: 'exchange',
              } as const
            )[action as 'hangFeed' | 'hangAppend' | 'hangAppendLanded' | 'hangExchange'];
            return true;
          // Once the hung call is entered, its deadline elapses (now or when it registers).
          case 'expireDeadlines':
            yield* Effect.promise(() => hangEntered.promise);
            deadlinesExpired = true;
            for (const finish of deadlineWaiters) finish();
            deadlineWaiters.clear();
            return true;
          case 'networkBack':
            hang = null;
            deadlinesExpired = false;
            return true;
          // How many signed records revoke the owner's device: one, never a second signature.
          case 'ownerRevocations':
            return records.filter((bytes) => {
              const decoded = decodeRecord(bytes);
              return (
                Result.isSuccess(decoded) &&
                decoded.success.body.type === 'ordinary' &&
                decoded.success.body.operation.type === 'revokeDevice' &&
                decoded.success.body.operation.target.equals(ownerDeviceId())
              );
            }).length;
          case 'rememberBinding': {
            const current = yield* Context.get(baseContext, ClientInstallationStore).read();
            preservedBinding = current!.binding;
            return toHex(current!.binding.device.toBytes());
          }
          // The replaced identity's original request stays retained under its own binding.
          case 'preservedOriginal': {
            const row = yield* Context.get(baseContext, ClientPairingOriginalStore).load({
              ...preservedBinding!,
              pairingSessionId: offer.pairingSessionId,
              purpose: 'request',
            });
            return row
              ? (JSON.parse(new TextDecoder().decode(row.original)).requestHex as string)
              : null;
          }
          case 'currentDevice': {
            const current = yield* Context.get(baseContext, ClientInstallationStore).read();
            return toHex(current!.binding.device.toBytes());
          }
          // A relay altering one byte of the admitting record in the candidate's history.
          case 'forgeCandidateHistory': {
            genuineCandidateHistory = localStorage.getItem('candidate-history');
            const pages = JSON.parse(genuineCandidateHistory!);
            const last: string = pages[0].recordsHex.at(-1);
            pages[0].recordsHex[pages[0].recordsHex.length - 1] = changeLastByte(last);
            localStorage.setItem('candidate-history', JSON.stringify(pages));
            return true;
          }
          case 'restoreCandidateHistory':
            localStorage.setItem('candidate-history', genuineCandidateHistory!);
            return true;
          // Account pairing again after revocation: the history decides a replacement.
          case 'accountPrepareWithHistory':
          case 'accountPrepareWithStaleHistory':
          case 'accountPrepareWithForgedHistory': {
            const shown =
              action === 'accountPrepareWithStaleHistory' ? records.slice(0, -1) : [...records];
            const recordsHex = shown.map(toHex);
            if (action === 'accountPrepareWithForgedHistory')
              recordsHex[recordsHex.length - 1] = changeLastByte(recordsHex.at(-1)!);
            return yield* host.prepareAccount({
              genesisRecordHex: offer.genesisRecordHex,
              membershipId: offer.membershipId,
              history: [
                {
                  workspaceId: offer.workspaceId,
                  genesisHash: offer.genesisHash,
                  checkpoint: {
                    length: shown.length,
                    headHash: toHex(hashRecordBytes(shown.at(-1)!).toBytes()),
                  },
                  startIndex: 0,
                  recordsHex,
                  position: 'opaque/' + shown.length,
                  nextCursor: null,
                },
              ],
            });
          }
          // The owner admits the prepared account replacement; this device installs it
          // from the complete signed history.
          case 'accountAdmitReplacement': {
            const pin = {
              genesisRecordHex: offer.genesisRecordHex,
              membershipId: offer.membershipId,
            };
            const prepared = yield* host.prepareAccount(pin),
              request = decodePersonalRequest(prepared.requestHex);
            const proposal = Result.getOrThrow(
              prepareLedgerCommand(view(), ownerDeviceId(), {
                _tag: 'AdmitDevice',
                kind: 'personal',
                keyBundle: Result.getOrThrow(
                  evidenceKeyBundle(fromHex(request.possessionEvidence))
                ),
                possessionDigest: possessionDigestOf(fromHex(request.possessionEvidence)),
              })
            );
            records.push(yield* signLedgerRecord(proposal, ownerLedger));
            retain();
            yield* host.acceptAccountHistory({
              ...pin,
              pages: [
                {
                  workspaceId: offer.workspaceId,
                  genesisHash: offer.genesisHash,
                  checkpoint: { length: records.length, headHash: toHex(view().head.toBytes()) },
                  startIndex: 0,
                  recordsHex: records.map(toHex),
                  position: 'opaque/' + records.length,
                  nextCursor: null,
                },
              ],
            });
            return request.signingPublicKey;
          }
          case 'openedDevice':
            return toHex(session!.binding.device.toBytes());
          case 'currentRequestForToken': {
            const p = yield* host.prepare(offer);
            localStorage.setItem('last-request', p.requestHex);
            return true;
          }
          case 'openExisting':
            return yield* host.open(offer, false, true);
          case 'open':
            if (session) yield* session.close();
            session = yield* host.open(offer);
            return true;
          case 'cancel':
            return yield* host.cancel(offer);
          case 'retryOffer':
            return yield* host.prepare({ ...offer, pairingSessionId: '22'.repeat(16) });
          case 'claimCandidate':
            return yield* host.claim({ ...offer, pairingSessionId: '22'.repeat(16) }, true);
          case 'openCandidate':
            oldSession = session;
            session = yield* host.open({ ...offer, pairingSessionId: '22'.repeat(16) }, true);
            return true;
          case 'candidateControlFailure':
            failControl = true;
            return yield* host.open({ ...offer, pairingSessionId: '22'.repeat(16) }, true);
          case 'oldOwner':
            return yield* oldSession!.ledger();
          case 'approveCandidate': {
            const p = yield* host.prepare({ ...offer, pairingSessionId: '22'.repeat(16) }, true),
              request = decodePersonalRequest(p.requestHex);
            const proposal = Result.getOrThrow(
              prepareLedgerCommand(view(), ownerDeviceId(), {
                _tag: 'AdmitDevice',
                kind: 'personal',
                keyBundle: Result.getOrThrow(
                  evidenceKeyBundle(fromHex(request.possessionEvidence))
                ),
                possessionDigest: possessionDigestOf(fromHex(request.possessionEvidence)),
              })
            );
            records.push(yield* signLedgerRecord(proposal, ownerLedger));
            retain();
            localStorage.setItem(
              'candidate-history',
              JSON.stringify([
                {
                  workspaceId: offer.workspaceId,
                  genesisHash: offer.genesisHash,
                  checkpoint: { length: records.length, headHash: toHex(view().head.toBytes()) },
                  startIndex: 0,
                  recordsHex: records.map(toHex),
                  position: 'opaque/' + records.length,
                  nextCursor: null,
                },
              ])
            );
            return true;
          }
          case 'poisonSubmission':
            return yield* Effect.scoped(
              Effect.gen(function* () {
                const binding = session!.binding,
                  genesis = binding.genesis;
                const proposal = Result.getOrThrow(
                  prepareLedgerCommand(view(), ownerDeviceId(), {
                    _tag: 'DeclareCapabilities',
                    capabilities: [1],
                  })
                );
                const original = yield* signLedgerRecord(proposal, ownerLedger);
                const context = yield* Layer.build(
                  indexedDbClientStores({
                    databaseName: databasePrefix + '-submission-' + binding.installationId,
                    accountId: binding.accountId,
                    workspaceId: binding.workspaceId,
                    mode: 'open-existing',
                  }).pipe(Layer.provide(Layer.succeed(WorkspaceScope, { genesis })))
                );
                yield* Context.get(context, SubmissionJournal).prepare(genesis, original, null);
                return true;
              })
            );
          case 'resumeForeign':
            return yield* session!.resume();
          case 'forkBeforeApproval':
          case 'addMachine': {
            const machineId = action === 'forkBeforeApproval' ? 'fork-machine' : 'fixture-machine';
            if (action === 'forkBeforeApproval') records = records.slice(0, 2);
            const machine = yield* importBrowserDevice({
              signingPrivate: new Uint8Array(32).fill(12),
              encryptionPrivate: new Uint8Array(32).fill(13),
            }).pipe(Scope.provide(scope));
            const machineLedger = yield* ledgerSignerOf(machine, 0x62);
            const proof = yield* prepareDeviceAdmission({
              genesis: Result.getOrThrow(Bytes.genesisHash(fromHex(offer.genesisHash))),
              membershipId: Result.getOrThrow(Bytes.membershipId(fromHex(offer.membershipId))),
              kind: 'machine',
              machineId,

              signer: machineLedger,
            });
            const proposal = Result.getOrThrow(
              prepareLedgerCommand(view(), ownerDeviceId(), {
                _tag: 'AdmitDevice',
                kind: 'machine',
                machineId,
                replaces: null,
                keyBundle: proof.command.keyBundle,
                possessionDigest: proof.command.possessionDigest,
              })
            );
            records.push(yield* signLedgerRecord(proposal, ownerLedger));
            retain();
            if (machineId === 'fixture-machine')
              irohFixture.machine = toHex(machine.publicKey.toBytes());
            return true;
          }
          case 'addFreshMachine': {
            const seed = ++extraMachineSeed;
            const machineId = `fixture-machine-${seed}`;
            const machine = yield* importBrowserDevice({
              signingPrivate: new Uint8Array(32).fill(seed),
              encryptionPrivate: new Uint8Array(32).fill(seed + 40),
            }).pipe(Scope.provide(scope));
            const machineLedger = yield* ledgerSignerOf(machine, 0xa0 + seed);
            const proof = yield* prepareDeviceAdmission({
              genesis: Result.getOrThrow(Bytes.genesisHash(fromHex(offer.genesisHash))),
              membershipId: Result.getOrThrow(Bytes.membershipId(fromHex(offer.membershipId))),
              kind: 'machine',
              machineId,

              signer: machineLedger,
            });
            const proposal = Result.getOrThrow(
              prepareLedgerCommand(view(), ownerDeviceId(), {
                _tag: 'AdmitDevice',
                kind: 'machine',
                machineId,
                replaces: null,
                keyBundle: proof.command.keyBundle,
                possessionDigest: proof.command.possessionDigest,
              })
            );
            records.push(yield* signLedgerRecord(proposal, ownerLedger));
            retain();
            irohFixture.machine = toHex(machine.publicKey.toBytes());
            return true;
          }
          case 'rpc':
          case 'rpcChanged':
            return yield* session!.prepareDispatch('fixture-machine', {
              sessionId: 'synthetic-session',
              userTurnId: 'synthetic-turn',
              userId: 'synthetic-user',
              timestamp: new Date(FIXED_NOW).toISOString(),
              // `rpcChanged` names no agent, so it is not a member's input and is never signed.
              inputConfig:
                action === 'rpcChanged' ? { changed: true } : syntheticComposerInput('synthetic'),
            });
          case 'candidate':
            return yield* host.prepare({ ...offer, pairingSessionId: '22'.repeat(16) }, true);
          case 'secondCandidate':
            return yield* host.prepare({ ...offer, pairingSessionId: '33'.repeat(16) }, true);
          case 'status':
            return yield* session!.status();
          case 'wrongOffer':
            return yield* host.prepare({ ...offer, genesisHash: '77'.repeat(32) });
          case 'graceLastMillisecond':
            graceElapsed = 899_999;
            return true;
          case 'graceExpired':
            graceElapsed = 900_000;
            return true;
          case 'rotateRemote':
            records.push(yield* remoteRotation());
            retain();
            return true;
          // This device's next CAS loses to the owner's other device rotating the same epoch.
          case 'raceNextRotation':
            raceNextAppend = true;
            return true;
          case 'stagingDeletes':
            return { staged: stagedHashes, deleted: stagingDeletes };
          case 'quotaThenGovern': {
            localStorage.setItem('quota-once', '1');
            const refused = yield* Effect.result(
              session!.execute({ _tag: 'RevokeDevice', target: session!.binding.deviceId })
            );
            const result = yield* session!.execute({
              _tag: 'DeclareCapabilities',
              capabilities: [1],
            });
            yield* session!.acknowledge(result);
            return {
              refusal: Result.isFailure(refused)
                ? (refused.failure as { reason?: string }).reason
                : null,
              outcome: result.outcome,
            };
          }
          case 'currentMailbox':
            localStorage.setItem('current-mailbox', '1');
            return true;
          case 'abandonRemote': {
            const genesis = Result.getOrThrow(Bytes.genesisHash(fromHex(offer.genesisHash)));
            const next = Result.getOrThrow(Bytes.epochKey(new Uint8Array(32).fill(0x73)));
            const operations = [
              [9, [2]],
              [
                11,
                2,
                Result.getOrThrow(commitEpochKey(genesis, 2, next)).toBytes(),
                0,
                Result.getOrThrow(
                  sealHistoryPacket({
                    genesis,
                    epoch: 2,
                    baseEpoch: 0,
                    currentKey: next,
                    previousKey: key,
                  })
                ),
              ],
            ];
            for (const operation of operations) {
              const body = Result.getOrThrow(
                encodeCbor([
                  view().head.toBytes(),
                  ownerLedger.deviceId,
                  operation as import('@lody/e2ee-core/protocol').CborValue,
                ])
              );
              records.push(
                yield* signLedgerRecord(
                  Result.getOrThrow(prepareLedgerRecord(view(), body)),
                  ownerLedger
                )
              );
            }
            retain();
            return true;
          }
          case 'stagingUnavailable':
            failStaging = true;
            return true;
          case 'corruptStaged':
            stagedGroup = { ...stagedGroup!, genesis: '77'.repeat(32) };
            return true;
          case 'stageCurrent': {
            const current = view(),
              epoch = current.inspectState().epoch.number,
              locator = Result.getOrThrow(getCommittedEpochStagingKey(current, epoch)),
              next = Result.getOrThrow(Bytes.epochKey(new Uint8Array(32).fill(0x72)));
            const envelopes = [];
            for (const recipient of [...current.inspectState().devices.keys()]) {
              const frame = yield* prepareEpochEnvelope({
                context: {
                  genesis: Result.getOrThrow(Bytes.genesisHash(fromHex(offer.genesisHash))),
                  epoch: Result.getOrThrow(Bytes.epochNumber(epoch)),
                  sender: ownerDeviceId(),
                  recipient: Result.getOrThrow(Bytes.deviceId(fromHex(recipient))),
                },
                key: next,
                signer: ownerLedger,
                ledger: () => Effect.succeed(current),
              });
              envelopes.push({ recipient, frame });
            }
            stagedGroup = { ...locator, record: records.at(-1)!, envelopes };
            return true;
          }
          case 'ledger': {
            const current = yield* session!.ledger();
            return { length: current.length, head: toHex(current.head.toBytes()) };
          }
          case 'refresh':
            yield* session!.refresh();
            return true;
          case 'keyFailure':
            failKeys = true;
            return yield* session!.keyRound();
          case 'keyRound':
            return yield* session!.keyRound();
          case 'seal':
          case 'sealOldHint': {
            const doc = yield* session!.document(
              'doc:1',
              'loro',
              action === 'sealOldHint' ? 0 : 'current'
            );
            const sealed = yield* doc.seal({
              context: {
                protocol: 'loro-streams-crdt-payload-protection',
                version: 2,
                kind: 'update_batch',
              },
              plaintext: Uint8Array.of(72, 105),
              additionalData: () => new Uint8Array(),
            });
            localStorage.setItem(
              'sealed',
              JSON.stringify({ header: toHex(sealed.header), sealed: toHex(sealed.sealed) })
            );
            return { epoch: Result.getOrThrow(inspectContentFrame(sealed.sealed)).epoch };
          }
          case 'openBody': {
            const doc = yield* session!.document('doc:1', 'loro');
            const sealed = JSON.parse(localStorage.getItem('sealed')!);
            const plaintext = yield* doc.open({
              context: {
                protocol: 'loro-streams-crdt-payload-protection',
                version: 2,
                kind: 'update_batch',
              },
              header: fromHex(sealed.header),
              sealed: fromHex(sealed.sealed),
              additionalData: new Uint8Array(),
            });
            try {
              return Array.from(plaintext);
            } finally {
              plaintext.fill(0);
            }
          }
          case 'revoke': {
            const p = yield* host.prepare(offer);
            const command = Result.getOrThrow(
              prepareLedgerCommand(view(), ownerDeviceId(), {
                _tag: 'RevokeDevice',
                target: currentDeviceId(p.signingPublicKey),
              })
            );
            records.push(yield* signLedgerRecord(command, ownerLedger));
            retain();
            return true;
          }
          case 'receipt': {
            const context = Result.getOrThrow(
              decodeInstallationReport(fromHex(localStorage.getItem('installation-report')!))
            ).context;
            const device = view()
              .inspectState()
              .devices.get(context.recipient as never);
            return {
              ...context,
              transport: device ? toHex(device.keyBundle.transportPublicKey) : null,
            };
          }
          case 'events':
            return [...events];
          case 'close':
            yield* host.close();
            return true;
          default:
            throw new Error('fixture action');
        }
      })
    ).pipe(Effect.provideService(Clock.Clock, fixedClock))
  );
  if (Result.isSuccess(invocation)) return { ok: true as const, value: invocation.success };
  const error = invocation.failure;
  const reason =
    typeof error === 'object' && error !== null
      ? 'reason' in error
        ? error.reason
        : 'code' in error
          ? error.code
          : 'message' in error
            ? error.message
            : 'fixture-error'
      : 'fixture-error';
  return { ok: false as const, reason };
}
export async function stop() {
  await Effect.runPromise(
    Scope.close(scope, Exit.void).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          const unowned = [];
          for (const reason of cause.reasons) {
            const error = Cause.isFailReason(reason)
              ? reason.error
              : Cause.isDieReason(reason)
                ? reason.defect
                : undefined;
            if (error instanceof PersonalCloseIncomplete) yield* error.owner.awaitSettled();
            else unowned.push(reason);
          }
          if (unowned.length) return yield* Effect.failCause(Cause.fromReasons(unowned));
          return undefined;
        })
      )
    )
  );
}

export function startParentClose() {
  closeFibers.push(Effect.runFork(Effect.exit(Scope.close(scope, Exit.void))));
}

export async function bootRuntime(withSharing = false) {
  runtimeAccount = 'account';
  runtimeCloseResults = [];
  runtimeLease = undefined;
  runtime = await Effect.runPromise(
    makePersonalWorkspaceRuntime({
      accountId: 'account',
      workspaceId: offer.workspaceId,
      genesisHash: offer.genesisHash,
      ports: withSharing
        ? Layer.effectContext(
            Effect.gen(function* () {
              const context = yield* Layer.build(runtimePorts),
                platform = Context.get(context, PersonalHostPlatform);
              return context.pipe(
                Context.add(PersonalHostPlatform, {
                  ...platform,
                  machineSharing: (binding, credential) =>
                    Layer.effect(
                      PersonalMachineSharing,
                      Effect.gen(function* () {
                        const device = yield* DeviceIdentity,
                          ledger = yield* LedgerViewSource;
                        if (
                          !device.signer.publicKey.equals(binding.device) ||
                          binding.accountId !== 'account' ||
                          binding.workspaceId !== offer.workspaceId ||
                          !binding.genesis.equals(platform.scope.genesis) ||
                          toHex(sha256(credential)) !==
                            decodePersonalRequest(localStorage.getItem('last-request')!)
                              .credentialHash
                        )
                          return yield* Effect.fail(new Error('wrong sharing assembly binding'));
                        let state: import('@lody/e2ee-core/protocol').MachineSharingState = {
                          sharedWithTeam: false,
                          projects: [],
                          sessions: [],
                        };
                        const read = Effect.fnUntraced(function* (machineId: string) {
                          const policyLedger = yield* ledger.current(),
                            machines = [...policyLedger.inspectState().devices.values()].filter(
                              (d) => d.kind === 'machine' && d.machineId === machineId
                            );
                          if (machines.length !== 1)
                            return yield* Effect.fail(new Error('wrong machine'));
                          const machine = machines[0]!,
                            machineKey = transportKeyHex(machine);
                          const generation = yield* Effect.fromResult(
                            verifyMachineSharingGeneration({
                              ledger: policyLedger,
                              machineId,
                              device: Result.getOrThrow(
                                Bytes.signingPublicKey(fromHex(machineKey))
                              ),
                              admissionChain: records
                                .map((record, index) => ({ record, length: index + 1 }))
                                .filter((row) => {
                                  const parsed = Result.getOrThrow(decodeRecord(row.record));
                                  return (
                                    parsed.body.type === 'ordinary' &&
                                    parsed.body.operation.type === 'admitDevice' &&
                                    parsed.body.operation.kind === 'machine' &&
                                    parsed.body.operation.machineId === machineId
                                  );
                                }),
                            })
                          );
                          return {
                            machineId,
                            generation: generation.generation,
                            ownerMembershipId: toHex(machine.membershipId.toBytes()),
                            head: null,
                            ...state,
                            canManage: true,
                            signer: toHex(binding.device.toBytes()),
                            needsResign: false,
                          };
                        });
                        return PersonalMachineSharing.of({
                          read,
                          update: (machine, generation, requestId, change) =>
                            Effect.gen(function* () {
                              if ((yield* read(machine)).generation !== generation)
                                return yield* Effect.fail(new Error('wrong generation'));
                              state = yield* Effect.fromResult(
                                updateMachineSharingState(state, change)
                              );
                              return { status: 'saved' as const, requestId };
                            }),
                        });
                      })
                    ),
                })
              );
            })
          )
        : runtimePorts,
      retainedOffer: () => Effect.sync(() => runtimeRetained ?? offer),
      account: () =>
        accountFailure
          ? Effect.failCause(accountFailure)
          : Effect.succeed({ userId: runtimeAccount, source: 'offline' as const }),
      ledgerRecords: (checked) =>
        Effect.succeed(
          localStorage.getItem('empty-local-originals')
            ? []
            : records
                .slice(checked.historyStart, checked.length)
                .map((record, index) => ({ position: checked.historyStart + index, record }))
        ),
      // The open's background round waits until a test releases it; it never runs by time.
      openKeyRound: {
        sleep: (ms) =>
          Effect.suspend(() => {
            openRoundSleeps.push(ms);
            return Effect.promise(() => openRoundGate);
          }),
      },
      diagnostics: (scope) => {
        runtimeDiagnostics.push(scope);
      },
      // Only the injected backoff moves: the mailbox recovers while the retry waits.
      keyDeliveryRetry: {
        sleep: (ms) =>
          Effect.suspend(() => {
            deliverySleeps.push(ms);
            return holdDeliveryRetry
              ? Effect.never
              : Effect.sync(() => {
                  refusePuts = false;
                });
          }),
      },
      run: async (program) => {
        if (executorOverride) return await executorOverride(program);
        const exit = await Effect.runPromiseExit(
          program.pipe(Effect.provideService(Clock.Clock, fixedClock))
        );
        if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
        return exit.value;
      },
    }).pipe(Scope.provide(scope), Effect.provideService(Clock.Clock, fixedClock))
  );
}
const runtimeContext = {
  protocol: 'loro-streams-crdt-payload-protection',
  version: 2,
  kind: 'update_batch',
} as const;
let heldApproval: Awaited<ReturnType<NonNullable<typeof runtime.accountApproval>>> | undefined;
let approvalReleaseResult: Promise<{ state: string; code?: string }> | undefined;
/**
 * The shared UI's schedule save through this real portable runtime: the content bridge
 * hands the host the document, and the host signs its declaration. Absent support is a
 * result, so the caller sees why a save cannot be signed.
 */
export async function runtimeSignDeclaration(
  document: Parameters<NonNullable<E2eeWorkspaceRuntime['signScheduleDeclaration']>>[1],
  manualRunKey?: string
) {
  try {
    if (!runtime.signScheduleDeclaration) return { ok: false, reason: 'unsupported' };
    return {
      ok: true,
      value: await runtime.signScheduleDeclaration(offer.workspaceId, document, manualRunKey),
    };
  } catch (error) {
    const e = error as { code?: unknown; reason?: unknown; message?: unknown };
    return { ok: false, reason: e.code ?? e.reason ?? e.message };
  }
}

/** A teammate's portable runtime joining from a link invitation the genesis owner
 * endorsed. Call after `boot` with this account as the device account. */
let joiner: E2eeWorkspaceRuntime;
let joinInvite: import('@lody/cloud-api').E2eeMemberOffer;
let retainedJoin: PersonalPairingOffer;
export async function bootJoiner(accountId: string) {
  memberRelay = { calls: [], others: [] };
  // Retained without an endorsement: joining never relies on the signature.
  joinInvite = {
    version: 2,
    workspaceId: offer.workspaceId,
    genesisHash: offer.genesisHash,
    genesisRecordHex: offer.genesisRecordHex,
    endorser: toHex(ownerLedger.deviceId),
    token: 'cd'.repeat(32),
    mode: 'link',
    expiresAt: FIXED_NOW + 3_600_000,
    checkpointPosition: 0,
    checkpointHash: offer.genesisHash,
  };
  // The application retains the derived identity offer before preparing the join.
  retainedJoin = memberPairingOffer(accountId, joinInvite);
  joiner = await Effect.runPromise(
    makePersonalWorkspaceRuntime({
      accountId,
      workspaceId: offer.workspaceId,
      genesisHash: offer.genesisHash,
      ports: runtimePorts,
      retainedOffer: () => Effect.sync(() => retainedJoin),
      account: () => Effect.succeed({ userId: accountId, source: 'network' as const }),
      ledgerRecords: () =>
        Effect.succeed(records.map((record, position) => ({ record, position }))),
      run: (program) =>
        Effect.runPromise(program.pipe(Effect.provideService(Clock.Clock, fixedClock))),
    }).pipe(Scope.provide(scope), Effect.provideService(Clock.Clock, fixedClock))
  );
}
/** The joined member's schedule save through its own portable runtime. */
export async function joinerSignDeclaration(
  document: Parameters<NonNullable<E2eeWorkspaceRuntime['signScheduleDeclaration']>>[1],
  manualRunKey?: string
) {
  try {
    if (!joiner.signScheduleDeclaration) return { ok: false, reason: 'unsupported' };
    return {
      ok: true,
      value: await joiner.signScheduleDeclaration(offer.workspaceId, document, manualRunKey),
    };
  } catch (error) {
    const e = error as { code?: unknown; reason?: unknown; message?: unknown };
    return { ok: false, reason: e.code ?? e.reason ?? e.message };
  }
}
export async function joinInvoke(action: string, accountId: string) {
  try {
    let value: unknown;
    switch (action) {
      case 'prepare':
        value = await joiner.prepareMemberJoin!(joinInvite);
        break;
      case 'pending':
        value = await joiner.pendingMemberJoin!(offer.workspaceId);
        break;
      case 'claim': {
        const pending = await joiner.pendingMemberJoin!(offer.workspaceId);
        value = await joiner.claimMemberJoin!(offer.workspaceId, pending!.requestId!);
        break;
      }
      case 'submitted':
        value = memberRelay.submitted ?? [];
        break;
      case 'relayClaimsEarly':
        memberRelay.claimLies = true;
        value = true;
        break;
      case 'relayRejects': {
        const { request } = decodeMemberKeyPackage(memberRelay.submitted!.at(-1)!);
        (memberRelay.rejected ??= new Set()).add(toHex(request.requestId.toBytes()));
        value = true;
        break;
      }
      case 'secondInvite':
        // A new link from the admin; the application re-pins its derived identity offer.
        joinInvite = { ...joinInvite, token: 'ef'.repeat(32) };
        retainedJoin = memberPairingOffer(accountId, joinInvite);
        value = true;
        break;
      case 'retires':
        value = memberRelay.calls.filter((call) => call === 'retire').length;
        break;
      case 'cancelPending': {
        const pending = await joiner.pendingMemberJoin!(offer.workspaceId);
        value = await joiner.cancelPendingMemberJoin!(offer.workspaceId, pending!.requestId!);
        break;
      }
      case 'cancelPendingWrongRequest':
        value = await joiner.cancelPendingMemberJoin!(offer.workspaceId, '00'.repeat(32));
        break;
      case 'cancelRetires':
        value = memberRelay.calls.filter((call) => call === 'retire:cancel-pending').length;
        break;
      case 'signingKey':
        value = toHex(
          decodeMemberKeyPackage(memberRelay.submitted!.at(-1)!).request.keyBundle
            .transportPublicKey
        );
        break;
      case 'relayHonest':
        memberRelay.claimLies = false;
        value = true;
        break;
      case 'divergentCheckpoint':
        // The link names a checkpoint hash the ledger the relay serves does not hold.
        joinInvite = { ...joinInvite, checkpointHash: 'ab'.repeat(32) };
        value = true;
        break;
      case 'ownerRemoves': {
        const { request } = decodeMemberKeyPackage(memberRelay.submitted!.at(-1)!);
        const proposal = Result.getOrThrow(
          prepareLedgerCommand(view(), ownerDeviceId(), {
            _tag: 'RemoveMember',
            membershipId: Result.getOrThrow(Bytes.membershipId(request.requestId.toBytes())),
          })
        );
        records.push(await Effect.runPromise(signLedgerRecord(proposal, ownerLedger)));
        retain();
        await joiner.close(offer.workspaceId, accountId);
        value = true;
        break;
      }
      case 'ownerAdmits': {
        // The genesis owner signs the real AdmitMember for exactly the submitted package.
        const { request } = decodeMemberKeyPackage(memberRelay.submitted!.at(-1)!);
        const proposal = Result.getOrThrow(
          prepareLedgerCommand(view(), ownerDeviceId(), {
            _tag: 'AdmitMember',
            membershipId: Result.getOrThrow(Bytes.membershipId(request.requestId.toBytes())),
            request,
          })
        );
        records.push(await Effect.runPromise(signLedgerRecord(proposal, ownerLedger)));
        retain();
        value = records.length;
        break;
      }
      case 'status':
        value = await joiner.status(offer.workspaceId);
        break;
      case 'open': {
        const status = await joiner.open(offer.workspaceId, undefined, accountId);
        value = {
          deviceKind: status.deviceKind,
          memberRole: status.memberRole,
          membershipId: status.membershipId,
        };
        break;
      }
      default:
        throw new Error('unknown join action ' + action);
    }
    return { ok: true as const, value };
  } catch (error) {
    const e = error as { code?: unknown; reason?: unknown; message?: unknown };
    return { ok: false as const, reason: e.code ?? e.reason ?? e.message };
  }
}
/** Hold follow-up work until removal returns. The open round stays asleep throughout. */
export async function removeAndInspectMailbox(
  membership: string,
  scenario: 'deliver' | 'refuse' | 'reopen'
) {
  const before = view().inspectState();
  const start = putAttempts.length;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const work: Promise<unknown>[] = [];
  executorOverride = (program) => {
    const ready = work.length ? gate : Promise.resolve();
    const task = ready.then(() =>
      Effect.runPromise(program.pipe(Effect.provideService(Clock.Clock, fixedClock)))
    );
    work.push(task);
    return task;
  };
  try {
    await runtime.removeMember!(offer.workspaceId, membership);
  } finally {
    executorOverride = undefined;
  }
  if (scenario === 'reopen') {
    await runtime.close(offer.workspaceId, 'account', runtimeLease);
    runtimeLease = (await runtime.open(offer.workspaceId, undefined, 'account')).readerOwner;
  }
  refusePuts = scenario === 'refuse';
  release();
  await Promise.all(work);
  refusePuts = false;
  const attempts = putAttempts.slice(start);
  const deliveries = attempts.map(({ frame, stored }) => {
    const { recipient, epoch } = Result.getOrThrow(envelopeRouting(fromHex(frame)));
    const device = before.devices.get(recipient as ReturnType<typeof deviceIdHex>)!;
    return { epoch, stored, member: toHex(device.membershipId.toBytes()), kind: device.kind };
  });
  if (scenario !== 'refuse') return { deliveries };
  const retry = () => runtime.refresh(offer.workspaceId, { keyMode: 'distribute' });
  await Promise.all([retry(), retry()]);
  const stored = putAttempts.slice(start + attempts.length);
  return {
    deliveries,
    retriedOriginals:
      stored.length === attempts.length &&
      attempts.every(({ id, frame }) =>
        stored.some((item) => item.stored && item.id === id && item.frame === frame)
      ),
  };
}

export async function runtimeInvoke(action: string) {
  try {
    let value: unknown;
    switch (action) {
      case 'accountRequester': {
        const exposed = (
          runtime as typeof runtime & {
            accountRequester: NonNullable<ReturnType<typeof personalRuntimeAccountRequester>>;
          }
        ).accountRequester;
        if (!exposed || exposed !== personalRuntimeAccountRequester(runtime))
          throw new Error('requester must borrow the guarded runtime owner');
        value = await Effect.runPromise(exposed.pendingPersonalJoin());
        break;
      }
      case 'observeCheckpoint':
        value = {
          genesisHash: offer.genesisHash,
          length: view().length,
          headHash: toHex(view().head.toBytes()),
        };
        localStorage.setItem('pre-approval-checkpoint', JSON.stringify(value));
        break;
      case 'openObserved': {
        const status = await runtime.open(
          offer.workspaceId,
          JSON.parse(localStorage.getItem('pre-approval-checkpoint')!),
          'account'
        );
        runtimeLease = status.readerOwner;
        value = status;
        break;
      }
      case 'prepare':
        value = await runtime.preparePersonalJoin!(offer);
        break;
      // Re-pairing this device from a new personal pairing offer.
      case 'repairPrepare':
        runtimeRetained = { ...offer, pairingSessionId: '22'.repeat(16) };
        value = await runtime.preparePersonalJoin!(runtimeRetained);
        break;
      case 'repairForgedGenesis':
        value = await runtime.preparePersonalJoin!({
          ...offer,
          genesisHash: 'ab'.repeat(32),
          pairingSessionId: '44'.repeat(16),
        });
        break;
      case 'repairClaim':
        value = await runtime.claimPersonalJoin!(offer.workspaceId, '22'.repeat(16));
        break;

      case 'claim':
        value = await runtime.claimPersonalJoin!(offer.workspaceId, offer.pairingSessionId);
        break;
      case 'open': {
        const status = await runtime.open(offer.workspaceId, undefined, 'account');
        runtimeLease = status.readerOwner;
        value = status;
        break;
      }
      case 'wrongAccount':
        value = await runtime.open(offer.workspaceId, undefined, 'foreign');
        break;
      case 'wrongWorkspace':
        value = await runtime.open('foreign', undefined, 'account');
        break;
      case 'wrongCheckpoint':
        value = await runtime.open(
          offer.workspaceId,
          { genesisHash: offer.genesisHash, length: 2, headHash: 'cc'.repeat(32) },
          'account'
        );
        break;
      case 'status':
        value = await runtime.status(offer.workspaceId);
        break;
      // Only approval holds the workspace: the last release must close its reader.
      case 'approvalRelease': {
        await runtime.close(offer.workspaceId, 'account', runtimeLease);
        const open = () =>
          runtime.status(offer.workspaceId).then(
            () => true,
            () => false
          );
        const first = await runtime.accountApproval!();
        const second = await runtime.accountApproval!();
        const held = await open();
        await first.release();
        const afterOne = await open();
        await second.release();
        await second.release();
        value = { held, afterOne, afterAll: await open() };
        break;
      }
      case 'approvalHold':
        heldApproval = await runtime.accountApproval!();
        value = true;
        break;
      case 'startApprovalRelease':
        approvalReleaseResult = heldApproval!.release().then(
          () => ({ state: 'released' }),
          (error) => ({ state: 'failed', code: error.code })
        );
        value = true;
        break;
      case 'approvalReleaseResult':
        value = await approvalReleaseResult;
        break;
      case 'approvalSession':
        value = (await runtime.accountApproval!()).device;
        break;
      case 'refresh':
        value = await runtime.refresh(offer.workspaceId);
        break;
      case 'receive':
        value = await runtime.refresh(offer.workspaceId, { keyMode: 'full' });
        break;
      case 'keyFailure':
        failMailbox = true;
        value = await runtime.refresh(offer.workspaceId, { keyMode: 'full' });
        break;
      case 'ledger':
        value = await runtime.ledgerView(offer.workspaceId);
        break;
      case 'irohPath':
        value = await runtime.irohPath!(offer.workspaceId, 'fixture-machine');
        break;
      case 'irohReady':
        value = await runtime.irohReady!(offer.workspaceId, 'fixture-machine');
        break;
      case 'irohCall':
        value = await runtime.irohCall!(
          offer.workspaceId,
          'fixture-machine',
          { id: '11'.repeat(16), frame: 'ab'.repeat(200) },
          1000
        );
        break;
      case 'irohCloseDuringOpen': {
        // Session closes while the first native open is still in flight.
        irohFixture.closed = 0;
        irohFixture.gate = new Promise((resolve) => (irohFixture.release = resolve));
        const entered = new Promise<void>((resolve) => (irohFixture.entered = resolve));
        const ready = runtime.irohReady!(offer.workspaceId, 'fixture-machine').then(
          () => 'ready',
          () => 'failed'
        );
        await entered;
        let closeSettled = false;
        const closing = runtime
          .close(offer.workspaceId, 'account', runtimeLease)
          .finally(() => (closeSettled = true));
        await new Promise((resolve) => setTimeout(resolve, 0));
        const beforeRelease = { closeSettled, closed: irohFixture.closed };
        irohFixture.release!();
        await closing;
        await ready;
        irohFixture.gate = undefined;
        irohFixture.entered = undefined;
        value = { beforeRelease, closed: irohFixture.closed };
        break;
      }
      case 'irohEvidence':
        value = {
          opener: irohFixture.openedKey,
          device: (await runtime.status(offer.workspaceId)).signingPublicKey,
          seedWiped: !!irohFixture.handedSeed?.every((byte) => byte === 0),
          targets: [...new Set(irohFixture.targets)],
          machine: irohFixture.machine,
        };
        break;
      case 'capabilities':
        value = {
          iroh: !!runtime.irohReady && !!runtime.irohCall,
          rpc: !!runtime.prepareDispatch,
          sharing: !!runtime.readMachineSharing,
          manager: !!runtime.managementState,
          personalManager: !!runtime.approvePersonalJoin,
        };
        break;
      case 'grant':
        value = await runtime.contentStreamsToken(offer.workspaceId, 'rejected-exact');
        break;
      case 'rpcGrant':
        value = await runtime.contentStreamsToken(offer.workspaceId, undefined, true);
        break;
      case 'badGrant':
        badToken = true;
        try {
          value = await runtime.contentStreamsToken(offer.workspaceId);
        } finally {
          badToken = false;
        }
        break;
      case 'startGrant':
        holdToken = true;
        tokenEntered = await Effect.runPromise(Deferred.make<void>());
        tokenRelease = await Effect.runPromise(Deferred.make<void>());
        tokenResult = runtime.contentStreamsToken(offer.workspaceId).then(
          (v) => ({ ok: true, value: v }),
          (error) => ({ ok: false, reason: error.code ?? error.reason })
        );
        await Effect.runPromise(Deferred.await(tokenEntered));
        value = true;
        break;
      case 'releaseGrant':
        holdToken = false;
        await Effect.runPromise(Deferred.succeed(tokenRelease, undefined));
        value = await tokenResult;
        break;
      case 'switchAccount':
        runtimeAccount = 'foreign';
        value = true;
        break;
      case 'restoreAccount':
        runtimeAccount = 'account';
        value = true;
        break;
      case 'seal':
      case 'sealOldHint':
      case 'sealMutable': {
        const status = await runtime.status(offer.workspaceId);
        const input = {
          epoch: action === 'sealOldHint' ? 0 : (status.writeEpoch ?? status.epoch),
          room: { kind: 'doc' as const, docId: '1' },
          context: runtimeContext,
          plaintext: Uint8Array.of(72, 105),
          additionalData: Uint8Array.of(9),
        };
        const sealing = runtime.seal(offer.workspaceId, input);
        if (action === 'sealMutable') {
          input.plaintext.fill(0);
          input.additionalData.fill(0);
          input.room.docId = 'foreign';
        }
        const sealed = await sealing;
        localStorage.setItem(
          'runtime-sealed',
          JSON.stringify({ header: toHex(sealed.header), sealed: toHex(sealed.sealed) })
        );
        value = { epoch: Result.getOrThrow(inspectContentFrame(sealed.sealed)).epoch };
        break;
      }
      // The owner's other device seals at its rotated epoch 1 with that epoch's key,
      // which this device has not received.
      case 'sealRemoteRotated': {
        const room = { kind: 'doc' as const, docId: '1' };
        const descriptor = encryptedWorkspaceRoom(offer.workspaceId, room);
        const sealed = await Effect.runPromise(
          Effect.gen(function* () {
            const binding = yield* makeStreamsUpdateBinding({
              genesis: Result.getOrThrow(Bytes.genesisHash(fromHex(offer.genesisHash))),
              resource: descriptor.resource,
              model: descriptor.model,
              writeEpoch: 1,
              signer: ownerLedger,
              ledger: () => Effect.succeed(view()),
              readEpochKey: (epoch) =>
                epoch === 1
                  ? Effect.succeed(Result.getOrThrow(Bytes.epochKey(new Uint8Array(32).fill(0x72))))
                  : Effect.fail(new Error('fixture-missing-key')),
            });
            return yield* binding.seal({
              context: runtimeContext,
              plaintext: Uint8Array.of(72, 105),
              additionalData: () => Uint8Array.of(9),
            });
          }).pipe(Effect.scoped)
        );
        localStorage.setItem(
          'runtime-remote-sealed',
          JSON.stringify({ header: toHex(sealed.header), sealed: toHex(sealed.sealed) })
        );
        value = { epoch: Result.getOrThrow(inspectContentFrame(sealed.sealed)).epoch };
        break;
      }
      case 'openRemote':
      case 'openRemoteFarFuture': {
        const saved = JSON.parse(localStorage.getItem('runtime-remote-sealed')!);
        const sealed = fromHex(saved.sealed);
        // A forged epoch beyond the bounded ledger lookahead.
        if (action === 'openRemoteFarFuture')
          new DataView(sealed.buffer, sealed.byteOffset).setUint32(1, 999_999, false);
        const bytes = await runtime.openContent(offer.workspaceId, {
          room: { kind: 'doc', docId: '1' },
          context: runtimeContext,
          sealed,
          header: fromHex(saved.header),
          additionalData: Uint8Array.of(9),
        });
        try {
          value = [...bytes];
        } finally {
          bytes.fill(0);
        }
        break;
      }
      case 'receiveOnly':
        value = await runtime.refresh(offer.workspaceId, { keyMode: 'receive' });
        break;
      case 'openBody': {
        const saved = JSON.parse(localStorage.getItem('runtime-sealed')!);
        const bytes = await runtime.openContent(offer.workspaceId, {
          room: { kind: 'doc', docId: '1' },
          context: runtimeContext,
          sealed: fromHex(saved.sealed),
          header: fromHex(saved.header),
          additionalData: Uint8Array.of(9),
        });
        try {
          value = [...bytes];
        } finally {
          bytes.fill(0);
        }
        break;
      }
      case 'sharingRead':
        value = await runtime.readMachineSharing!(offer.workspaceId, 'fixture-machine');
        break;
      case 'sharingWrite': {
        const current = await runtime.readMachineSharing!(offer.workspaceId, 'fixture-machine');
        value = await runtime.updateMachineSharing!(
          offer.workspaceId,
          'fixture-machine',
          current.generation,
          'ab'.repeat(16),
          { kind: 'project', localProjectId: 'fixture-project', sharedWithTeam: true }
        );
        break;
      }
      case 'management':
        value = await runtime.managementState!(offer.workspaceId);
        break;
      case 'forbiddenRole':
        value = await runtime.setMemberRole!(offer.workspaceId, '0a'.repeat(16), 'admin');
        break;
      case 'forbiddenTransfer':
        value = await runtime.transferOwnership!(offer.workspaceId, '0a'.repeat(16));
        break;
      case 'memberInvite': {
        const { mode, checkpointHash } = await runtime.createMemberInvitation!({
          workspaceId: offer.workspaceId,
          mode: 'link',
        });
        value = { mode, signed: checkpointHash === memberRelay.invitation!.checkpointHash };
        break;
      }
      case 'memberApplicant':
        memberRelay.item = await Effect.runPromise(memberApplicant(41, 0x51));
        value = memberRelay.item.requestId;
        break;
      case 'memberSwap': {
        // Same request id, a different device: what a relay could try after the preview.
        const other = await Effect.runPromise(memberApplicant(61, 0x51));
        memberRelay.listed = memberRelay.item;
        memberRelay.item = { ...memberRelay.item!, keyPackageHex: other.keyPackageHex };
        value = true;
        break;
      }
      case 'memberRestore':
        // The exact package listed before the swap: signing it again would yield new bytes.
        memberRelay.item = memberRelay.listed!;
        value = true;
        break;
      case 'memberPreviewThird':
        memberRelay.item = await Effect.runPromise(memberApplicant(45, 0x55));
        value = memberRelay.item.requestId;
        break;
      case 'memberPreviewAdmittedElsewhere': {
        const admittedElsewhere = await Effect.runPromise(memberApplicant(51, 0x59));
        const { request } = decodeMemberKeyPackage(admittedElsewhere.keyPackageHex);
        const proposal = Result.getOrThrow(
          prepareLedgerCommand(view(), ownerDeviceId(), {
            _tag: 'AdmitMember',
            membershipId: Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(0x5a))),
            request,
          })
        );
        records.push(await Effect.runPromise(signLedgerRecord(proposal, ownerLedger)));
        retain();
        memberRelay.item = admittedElsewhere;
        value = admittedElsewhere.requestId;
        break;
      }
      case 'memberAdmitSameRequestElsewhere': {
        const other = await Effect.runPromise(memberApplicant(47, 0x55));
        const { request } = decodeMemberKeyPackage(other.keyPackageHex);
        const proposal = Result.getOrThrow(
          prepareLedgerCommand(view(), ownerDeviceId(), {
            _tag: 'AdmitMember',
            membershipId: Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(0x57))),
            request,
          })
        );
        records.push(await Effect.runPromise(signLedgerRecord(proposal, ownerLedger)));
        retain();
        memberRelay.item = { ...memberRelay.item!, keyPackageHex: other.keyPackageHex };
        value = other.signingPublicKey;
        break;
      }
      case 'memberList':
        value = (await runtime.memberJoinRequests!(offer.workspaceId)).items.map(
          (item) => item.requestId
        );
        break;
      case 'memberApprove':
        value = await runtime.approveMemberJoin!(
          offer.workspaceId,
          memberRelay.item!.requestId,
          'explicit',
          memberRelay.item!.keyPackageHex
        );
        break;
      case 'memberReject':
        value = await runtime.rejectMemberJoin!(offer.workspaceId, memberRelay.item!.requestId);
        break;
      case 'memberSetFull':
        memberRelay.full = !memberRelay.full;
        value = true;
        break;
      case 'memberAutomatic':
        value = await runtime.approveMemberJoin!(
          offer.workspaceId,
          memberRelay.item!.requestId,
          'automatic',
          memberRelay.item!.keyPackageHex
        );
        break;
      case 'memberEmailInvite':
        value = (
          await runtime.createMemberInvitation!({
            workspaceId: offer.workspaceId,
            mode: 'email',
            email: 'r@example.test',
          })
        ).mode;
        break;
      case 'memberEmailReinvite':
        value = (
          await runtime.createMemberInvitation!({
            workspaceId: offer.workspaceId,
            mode: 'email',
            email: 'r@example.test',
          })
        ).token;
        break;
      case 'memberInvitationToken':
        value = memberRelay.invitation!.token;
        break;
      case 'memberInvitationCheckpoint': {
        const { checkpointPosition, checkpointHash } = memberRelay.invitation!;
        value = { checkpointPosition, checkpointHash, genesisHash: offer.genesisHash };
        break;
      }
      case 'memberEmailApplicant':
        memberRelay.item = await Effect.runPromise(memberApplicant(91, 0, memberRelay.invitation!));
        value = memberRelay.item.requestId;
        break;
      case 'memberRelaySignedInvitation': {
        // The relay endorses the same pins with a key of its own.
        const relayDevice = await Effect.runPromise(
          importBrowserDevice({
            signingPrivate: new Uint8Array(32).fill(97),
            encryptionPrivate: new Uint8Array(32).fill(98),
          }).pipe(Scope.provide(scope))
        );
        const relayKey = await Effect.runPromise(ledgerSignerOf(relayDevice, 97));
        const { signature: _genuine, ...pins } = memberRelay.invitation!;
        memberRelay.item = {
          ...memberRelay.item!,
          offer: await Effect.runPromise(
            signMemberOffer({ ...pins, endorser: toHex(relayKey.deviceId) }, relayKey)
          ),
        };
        value = true;
        break;
      }
      case 'memberAlteredInvitation':
        // A genuine signature over different pins (here, a later expiry).
        memberRelay.item = {
          ...memberRelay.item!,
          offer: { ...memberRelay.invitation!, expiresAt: memberRelay.invitation!.expiresAt + 1 },
        };
        value = true;
        break;
      case 'memberGenuineInvitation':
        memberRelay.item = { ...memberRelay.item!, offer: memberRelay.invitation! };
        value = true;
        break;
      case 'memberReplayInvitation':
        // Another device presents the same, already admitted email invitation.
        memberRelay.item = await Effect.runPromise(memberApplicant(93, 0, memberRelay.invitation!));
        value = memberRelay.item.requestId;
        break;
      case 'memberSecondApplicant':
        memberRelay.others = [await Effect.runPromise(memberApplicant(71, 0x52))];
        value = memberRelay.others[0]!.requestId;
        break;
      case 'memberReadSecondAsFirst':
        // Asked for the first request, the relay answers with the second's package.
        memberRelay.readAs = memberRelay.others[0];
        value = true;
        break;
      case 'memberReadHonest':
        memberRelay.readAs = undefined;
        value = true;
        break;
      case 'memberSecondAdmitted':
        value = !!deviceByTransportKey(
          view().inspectState(),
          memberRelay.others[0]!.signingPublicKey
        );
        break;
      case 'memberFailNextAppend':
        failNextAppend = true;
        value = true;
        break;
      case 'memberLoseReply':
        loseNextAppendReply = true;
        localStorage.setItem('synthetic-offline', '1');
        value = true;
        break;
      case 'memberOnline':
        localStorage.removeItem('synthetic-offline');
        value = true;
        break;
      case 'memberAdmitted':
        value = !!deviceByTransportKey(view().inspectState(), memberRelay.item!.signingPublicKey);
        break;
      // The mailbox refuses every envelope; only the applicant's slot reports its stores.
      case 'memberRefuseKeys':
        refusePuts = true;
        watched = new Set([applicantDeviceIds.get(memberRelay.item!.signingPublicKey)!]);
        watchedFrom = putAttempts.length;
        value = true;
        break;
      case 'memberHoldRetry':
        holdDeliveryRetry = true;
        value = true;
        break;
      case 'memberAcceptKeys':
        refusePuts = false;
        putMark = putAttempts.length;
        value = true;
        break;
      case 'openRoundRelease':
        releaseOpenRound();
        value = true;
        break;
      case 'openRound':
        value = { sleeps: openRoundSleeps, diagnostics: runtimeDiagnostics };
        break;
      // A further applicant; the earlier one stays admitted and is no longer listed.
      case 'memberNextApplicant':
        memberRelay.item = await Effect.runPromise(memberApplicant(43, 0x53));
        watched.add(applicantDeviceIds.get(memberRelay.item.signingPublicKey)!);
        value = memberRelay.item.requestId;
        break;
      case 'memberDeliveries':
        value = {
          items: (await runtime.memberKeyDeliveries!(offer.workspaceId)).items,
          sleeps: deliverySleeps,
          envelopes: putAttempts
            .slice(watchedFrom)
            .filter((item) => watched.has(item.recipient))
            .map((item) => item.stored),
          // Watched recipients whose envelope was stored since the mailbox accepted them.
          storedSinceAccept: new Set(
            putAttempts
              .slice(putMark)
              .filter((item) => item.stored && watched.has(item.recipient))
              .map((item) => item.recipient)
          ).size,
        };
        break;
      case 'memberRetry':
        value = await runtime.retryMemberKeyDelivery!(
          offer.workspaceId,
          memberRelay.item!.requestId
        );
        break;
      case 'memberRecordCount':
        value = view().length;
        break;
      case 'rpc':
        value = await runtime.prepareDispatch!(offer.workspaceId, 'fixture-machine', {
          sessionId: 'synthetic-session',
          userTurnId: 'runtime-turn',
          userId: 'synthetic-user',
          timestamp: new Date(FIXED_NOW).toISOString(),
          inputConfig: syntheticComposerInput('synthetic'),
        });
        break;
      case 'startOpen':
        runtimeLease = 'fixture-pending-a';
        runtimeOtherOpen = undefined;
        runtimeOpening = runtime.open(offer.workspaceId, undefined, 'account', runtimeLease).then(
          (opened) => ({ ok: true, value: opened }),
          (error) => ({ ok: false, reason: error.code ?? error.reason })
        );
        value = true;
        break;
      case 'startOtherOpen':
        runtimeOtherOpen = runtime
          .open(offer.workspaceId, undefined, 'account', 'fixture-pending-b')
          .then(
            (opened) => ({ ok: true, value: opened }),
            (error) => ({ ok: false, reason: error.code ?? error.reason })
          );
        value = true;
        break;
      case 'closeOtherPending':
        value = await runtime.close(offer.workspaceId, 'account', 'fixture-pending-b');
        break;
      case 'openResults':
        value = {
          primary: await runtimeOpening,
          other: runtimeOtherOpen ? await runtimeOtherOpen : undefined,
        };
        break;
      case 'startRefresh':
      case 'startRepairPrepare':
      case 'startRevokeOwner':
        runtimeWork = (
          action === 'startRefresh'
            ? runtime.refresh(offer.workspaceId)
            : action === 'startRepairPrepare'
              ? runtime.preparePersonalJoin!({ ...offer, pairingSessionId: '22'.repeat(16) })
              : runtime.revokeDevice!(offer.workspaceId, toHex(owner.publicKey.toBytes()))
        ).then(
          (v) => ({ ok: true, value: v }),
          (error) => ({ ok: false, reason: error.code ?? error.reason })
        );
        value = true;
        break;
      case 'revokeOwner':
        value = await runtime.revokeDevice!(offer.workspaceId, toHex(owner.publicKey.toBytes()));
        break;
      case 'revokeMachine':
        value = await runtime.revokeDevice!(offer.workspaceId, irohFixture.machine!);
        break;

      case 'startReceive':
        runtimeWork = runtime.refresh(offer.workspaceId, { keyMode: 'full' }).then(
          (v) => ({ ok: true, value: v }),
          (error) => ({ ok: false, reason: error.code ?? error.reason })
        );
        value = true;
        break;
      case 'startClose':
        runtimeCloseResults.push(
          runtime.close(offer.workspaceId, 'account', runtimeLease).then(
            () => ({ state: 'closed' }),
            (error) => ({
              state: 'failed',
              code: error.code,
              owner: error instanceof PersonalCloseIncomplete ? error.owner : undefined,
            })
          )
        );
        value = true;
        break;
      case 'compoundCloseFailure': {
        const failed = (await Promise.all(runtimeCloseResults)).find((r) => r.state === 'failed');
        if (!failed || failed.state !== 'failed' || !failed.owner)
          throw new Error('missing actual incomplete close');
        accountFailure = Cause.fromReasons([
          ...Cause.fail(
            new PersonalCloseIncomplete({ code: 'close-incomplete', owner: failed.owner })
          ).reasons,
          ...Cause.die(new Error('synthetic auxiliary failure')).reasons,
        ]);
        try {
          await runtime.account();
          throw new Error('compound failure lost');
        } catch (error) {
          value =
            error instanceof PersonalRuntimeFailure &&
            error.cause.reasons.some(
              (reason) =>
                Cause.isFailReason(reason) &&
                reason.error instanceof PersonalCloseIncomplete &&
                reason.error.owner === failed.owner
            );
        } finally {
          accountFailure = undefined;
        }
        break;
      }
      case 'closeResults': {
        const all = await Promise.all(runtimeCloseResults);
        const owners = all.flatMap((r) => (r.state === 'failed' && r.owner ? [r.owner] : []));
        value = {
          outcomes: all.map((r) => (r.state === 'failed' ? { state: r.state, code: r.code } : r)),
          shared: owners.length === all.length && owners.every((o) => o === owners[0]),
        };
        break;
      }
      case 'workResult':
        value = await runtimeWork;
        break;
      case 'close':
        value = await runtime.close(offer.workspaceId, 'account', runtimeLease);
        break;
      case 'closeWrongOwner':
        value = await runtime.close(offer.workspaceId, 'account', 'wrong-reader');
        break;
      case 'updateKeys':
        value = await runtime.updateKeys!(offer.workspaceId);
        break;
      case 'resetTelemetry':
        feedReadAfterCalls = 0;
        logReadFromCalls = 0;
        logReadCalls = 0;
        installedLoadEpochs = [];
        value = true;
        break;
      case 'telemetry':
        value = {
          feedReadAfterCalls,
          logReadFromCalls,
          logReadCalls,
          installedLoadEpochs: [...installedLoadEpochs],
        };
        break;
      case 'concurrentUpdateAndRefresh': {
        await Promise.all([
          runtime.updateKeys!(offer.workspaceId),
          runtime.refresh(offer.workspaceId),
        ]);
        value = true;
        break;
      }
      case 'memberThirdApplicant':
        memberRelay.item = await Effect.runPromise(memberApplicant(75, 0x54));
        value = memberRelay.item.requestId;
        break;
      case 'memberRoles':
        // Membership → role in the relay's genuine ledger.
        value = Object.fromEntries(
          [...view().inspectState().members].map(([id, member]) => [id, member.role])
        );
        break;
      case 'ownerTransfersToFirstMember':
        // The owner's desktop hands ownership to the 0x51 member, which makes this
        // device's membership an administrator.
        records.push(
          await Effect.runPromise(
            signLedgerRecord(
              Result.getOrThrow(
                prepareLedgerCommand(view(), ownerDeviceId(), {
                  _tag: 'TransferOwner',
                  successorMembershipId: Result.getOrThrow(
                    Bytes.membershipId(new Uint8Array(16).fill(0x51))
                  ),
                })
              ),
              ownerLedger
            )
          )
        );
        retain();
        value = true;
        break;
      default:
        throw new Error('unknown runtime action');
    }
    return { ok: true, value };
  } catch (error) {
    const e = error as { code?: unknown; reason?: unknown; message?: unknown };
    return { ok: false, reason: e.code ?? e.reason ?? e.message };
  }
}

/** Observe only directly allocated copies of a public synthetic input, never production keys. */
function observeSealCopy() {
  const Native = Uint8Array,
    original = new Native([61, 62, 63, 64]),
    copies: Uint8Array[] = [];
  capturedSeal = { original, copies };
  globalThis.Uint8Array = new Proxy(Native, {
    construct(target, args, newTarget) {
      const value = Reflect.construct(target, args, newTarget) as Uint8Array;
      if (args[0] === original) copies.push(value);
      return value;
    },
  });
  return () => {
    globalThis.Uint8Array = Native;
  };
}
const capturedSealState = () => ({
  copies: capturedSeal!.copies.length,
  zero: capturedSeal!.copies.every((copy) => copy.every((byte) => byte === 0)),
  callerIntact: capturedSeal!.original.every((byte, index) => byte === 61 + index),
});
const sealObserved = () =>
  runtime.seal(offer.workspaceId, {
    epoch: 0,
    room: { kind: 'doc', docId: '1' },
    context: runtimeContext,
    plaintext: capturedSeal!.original,
    additionalData: new Uint8Array(),
  });
export async function rejectedExecutorCopy(
  executorCase: 'disposed' | 'layer-failed' | 'reject' | 'late'
) {
  const restore = observeSealCopy();
  const managed = ManagedRuntime.make(
    executorCase === 'layer-failed'
      ? Layer.effectDiscard(Effect.fail(new Error('synthetic app Layer failure')))
      : Layer.empty
  );
  let late: Effect.Effect<unknown, unknown> | undefined;
  if (executorCase === 'disposed') await managed.dispose();
  executorOverride =
    executorCase === 'reject' || executorCase === 'late'
      ? (program) => {
          late = program;
          return Promise.reject(new Error('synthetic executor rejection'));
        }
      : (program) => managed.runPromise(program);
  try {
    let rejected = false;
    try {
      await sealObserved();
    } catch {
      rejected = true;
    }
    const beforeLate = capturedSealState();
    let lateRejected = false;
    if (executorCase === 'late') {
      const result = (await Effect.runPromise(late!)) as Exit.Exit<unknown, unknown>;
      lateRejected = Exit.isFailure(result);
    }
    return { rejected, ...beforeLate, lateRejected };
  } finally {
    executorOverride = undefined;
    restore();
    for (const copy of capturedSeal!.copies) copy.fill(0);
    await managed.dispose();
  }
}
export async function startExecutorOwnedSeal() {
  const restore = observeSealCopy();
  executorOverride = (program) => {
    executorWork = Effect.runPromiseExit(
      program.pipe(Effect.provideService(Clock.Clock, fixedClock))
    );
    return Promise.reject(new Error('synthetic waiter rejected after starting owned work'));
  };
  try {
    try {
      await sealObserved();
    } catch {
      /* The entry rejects while its started program retains ownership. */
    }
  } finally {
    executorOverride = undefined;
    restore();
  }
}
export function inspectExecutorOwnedSeal() {
  return capturedSealState();
}
export async function settleExecutorOwnedSeal() {
  await executorWork;
  return capturedSealState();
}

export const runtimeReader = {
  status: () => runtime.status(offer.workspaceId),
  close: () => runtime.close(offer.workspaceId, 'account', runtimeLease),
};

/** Real vault/R crypto, recovered personal admission, protected keys and offline reopen.
 * Remote maps are synthetic; custody/installation are actual browser IndexedDB. */
export async function recoverBrowser(
  options: {
    blockedEpoch?: 'missing' | 'corrupt';
    governance?: boolean;
    wrongAccount?: boolean;
    failInstall?: boolean;
    resume?: boolean;
    revokedRecovery?: boolean;
    tamperedPackage?: boolean;
    repair?: boolean;
    revokePersonal?: boolean;
    /** Restore the revoked identity without its retained offer, as for a cancelled pin. */
    replaceRevoked?: boolean;
    setup?: boolean;
    slowRecoveryIo?: boolean;
    runtime?: boolean;
  } = {}
) {
  await boot('create-or-open', false, 'recovery', options.wrongAccount ? 'def' : 'abc', 'abc');
  const entries = new Map<
    string,
    { readonly entryId: string; readonly revision: number; readonly body: Uint8Array }
  >();
  const journal = new Map<string, Uint8Array>();
  const indices = new Map<
    string,
    {
      readonly entryId: string;
      readonly revision: number;
      readonly body: Uint8Array;
    }
  >();
  const store: RecoveryVaultStore['Service'] = {
    putImmutable: (_id, entry) =>
      Effect.sync(() => {
        entries.set(entry.entryId, entry);
      }),
    readEntry: (_id, id) => Effect.succeed(entries.get(id) ?? null),
    readIndex: (id) => Effect.sync(() => indices.get(id) ?? null),
    compareAndSwapIndex: (id, _expected, next) =>
      Effect.sync(() => {
        indices.set(id, next);
        return 'Committed' as const;
      }),
    deleteUnreferenced: () => Effect.void,
  };
  const local: RecoveryVaultLocalStore['Service'] = {
    read: (key) => Effect.sync(() => journal.get(key)?.slice() ?? null),
    compareAndSwap: (key, expected, next) =>
      Effect.sync(() => {
        const old = journal.get(key) ?? null;
        if (
          (old === null) !== (expected === null) ||
          (old && expected && toHex(old) !== toHex(expected))
        )
          return 'Conflict' as const;
        journal.set(key, next.slice());
        return 'Committed' as const;
      }),
    list: (prefix) =>
      Effect.sync(() =>
        [...journal]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => ({ key, value: value.slice() }))
      ),
  };
  const layers = RecoveryVaults.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(RecoveryVaultStore, store),
        Layer.succeed(RecoveryVaultLocalStore, local)
      )
    )
  );
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const vault = (yield* (yield* RecoveryVaults).create({ locator: 'abc' })).vault;
        const sourceKeys = memoryRecoveryEpochKeys();
        yield* Effect.addFinalizer(() => Effect.sync(() => sourceKeys.dispose()));
        yield* sourceKeys.saveAndReload(0, key);
        let retainedEnvelope: { sender: Bytes.DeviceId; frame: Uint8Array } | undefined;
        const envelope: import('@lody/e2ee-core').WorkspaceRecoveryInput['fetchCurrentEnvelope'] = (
          recipient,
          _epoch,
          identity,
          credential
        ) => {
          if (options.blockedEpoch && view().inspectState().epoch.number > 0) {
            credential.fill(0);
            if (_epoch === 0) return Effect.succeed(retainedEnvelope!);
            return Effect.succeed(
              options.blockedEpoch === 'missing'
                ? { pending: true as const }
                : { sender: ownerDeviceId(), frame: new Uint8Array([1, 2, 3]) }
            );
          }
          return prepareEpochEnvelope({
            context: {
              genesis: view().genesis,
              epoch: Result.getOrThrow(Bytes.epochNumber(0)),
              sender: ownerDeviceId(),
              recipient,
            },
            key,
            signer: ownerLedger,
            ledger: () => Effect.succeed(view()),
          }).pipe(
            Effect.map((frame) => (retainedEnvelope = { sender: ownerDeviceId(), frame })),
            Effect.ensuring(Effect.sync(() => credential.fill(0)))
          );
        };
        const setup = yield* makeWorkspaceRecovery({
          vault,
          local,
          genesis: view().genesis,
          membershipId: Result.getOrThrow(Bytes.membershipId(fromHex(offer.membershipId))),
          personalSigner: ownerLedger,
          ledger: () => Effect.succeed(view()),
          installed: sourceKeys,
          trust: {
            source: 'synthetic-owner',
            genesisRecord: records[0],
            head: toHex(view().head.toBytes()),
            length: view().length,
          },
          fetchCurrentEnvelope: envelope,
          submitOriginal: (record) =>
            Effect.sync(() => {
              records.push(record.slice());
              retain();
              return { outcome: 'Committed' as const, record: record.slice() };
            }),
        });
        yield* setup.setup();
        if (options.blockedEpoch) {
          const next = Result.getOrThrow(Bytes.epochKey(new Uint8Array(32).fill(0x72)));
          const genesis = view().genesis;
          const body = Result.getOrThrow(
            encodeCbor([
              view().head.toBytes(),
              ownerLedger.deviceId,
              [
                7,
                1,
                Result.getOrThrow(commitEpochKey(genesis, 1, next)).toBytes(),
                Result.getOrThrow(
                  sealHistoryPacket({ genesis, epoch: 1, currentKey: next, previousKey: key })
                ),
              ],
            ])
          );
          records.push(
            yield* signLedgerRecord(
              Result.getOrThrow(prepareLedgerRecord(view(), body)),
              ownerLedger
            )
          );
          retain();
        }
        const reference = (yield* vault.readIndex()).value.entries[0];
        if (options.revokedRecovery) {
          const recovery = transportKeyHex(
            [...view().inspectState().devices.values()].find((row) => row.kind === 'recovery')!
          );
          const proposal = yield* Effect.fromResult(
            prepareLedgerCommand(view(), ownerDeviceId(), {
              _tag: 'RevokeDevice',
              target: currentDeviceId(recovery),
            })
          );
          records.push(yield* signLedgerRecord(proposal, ownerLedger));
          retain();
        }
        if (options.tamperedPackage) entries.get(reference.entryId)!.body[25] ^= 1;
        const expireDeadlines = () =>
          Effect.gen(function* () {
            deadlinesExpired = true;
            const waiters = [...deadlineWaiters];
            deadlineWaiters.clear();
            for (const finish of waiters) finish();
            yield* Effect.yieldNow;
          });
        const pages = () =>
          Effect.gen(function* () {
            if (options.slowRecoveryIo) yield* expireDeadlines();
            return [
              {
                workspaceId: offer.workspaceId,
                genesisHash: offer.genesisHash,
                checkpoint: { length: view().length, headHash: toHex(view().head.toBytes()) },
                startIndex: 0,
                recordsHex: records.map(toHex),
                position: 'opaque/' + records.length,
                nextCursor: null,
              },
            ];
          });
        failKeys = options.failInstall ?? false;
        let revokedKey: string | undefined;
        let recoveryRuntime: E2eeWorkspaceRuntime | undefined;
        if (options.runtime) {
          yield* host.close();
          recoveryRuntime = yield* makePersonalWorkspaceRuntime({
            accountId: 'abc',
            workspaceId: offer.workspaceId,
            genesisHash: offer.genesisHash,
            ports: runtimePorts,
            retainedOffer: () => Effect.succeed(offer),
            account: () => Effect.succeed({ userId: 'abc', source: 'network' as const }),
            ledgerRecords: () =>
              Effect.succeed(records.map((record, position) => ({ record, position }))),
            run: Effect.runPromise,
          });
        }
        const restore = () =>
          (recoveryRuntime
            ? personalRuntimeRecovery(recoveryRuntime)!.restore
            : host.restoreRecovery)({
            vault,
            local,
            reference,
            pages,
            fetchCurrentEnvelope: envelope,
            submitOriginalAsRecovery: (record, _identity, credential) =>
              Effect.sync(() => {
                credential.fill(0);
                if (!records.some((old) => toHex(old) === toHex(record)))
                  records.push(record.slice());
                retain();
                return { outcome: 'Committed' as const, record: record.slice() };
              }),
          });
        let result = yield* Effect.result(restore());
        const admittedCount = records.length;
        if (Result.isFailure(result) && options.resume) {
          failKeys = false;
          result = yield* Effect.result(restore());
        }
        if (Result.isFailure(result))
          return {
            ok: false,
            phase: (yield* Context.get(baseContext, ClientInstallationStore).read())?.phase ?? null,
          };
        offer = result.success.offer;
        localStorage.setItem('recovery-offer', JSON.stringify(offer));
        if (recoveryRuntime) {
          const runtime = recoveryRuntime;
          const readerA = yield* Effect.tryPromise(() =>
            runtime.open(offer.workspaceId, undefined, 'abc', 'content-reader')
          );
          const readerB = yield* Effect.tryPromise(() =>
            runtime.open(offer.workspaceId, undefined, 'abc', 'recovery-reader')
          );
          const before = yield* Effect.tryPromise(() => runtime.status(offer.workspaceId));
          if (options.governance) {
            yield* Effect.tryPromise(() =>
              runtime.revokeDevice!(offer.workspaceId, toHex(owner.publicKey.toBytes()))
            );
            const selfKey = before.signingPublicKey!;
            const denied = yield* Effect.result(
              Effect.tryPromise(() => runtime.revokeDevice!(offer.workspaceId, selfKey))
            );
            const stillAdmitted = !!deviceByTransportKey(view().inspectState(), selfKey);
            yield* Effect.tryPromise(() =>
              runtime.revokeDevice!(offer.workspaceId, selfKey, { confirmedRecoveryOnly: true })
            );
            return {
              ok: true,
              guarded: Result.isFailure(denied) && stillAdmitted,
              removed: !deviceByTransportKey(view().inspectState(), selfKey),
            };
          }

          const backedUp = yield* personalRuntimeRecovery(runtime)!.setup({
            vault,
            local,
            fetchCurrentEnvelope: envelope,
            submitOriginal: (record) =>
              Effect.sync(() => {
                if (!records.some((old) => toHex(old) === toHex(record)))
                  records.push(record.slice());
                retain();
                return { outcome: 'Committed' as const, record: record.slice() };
              }),
          });
          yield* Effect.tryPromise(() =>
            runtime.close(offer.workspaceId, 'abc', readerB.readerOwner)
          );
          const after = yield* Effect.tryPromise(() => runtime.status(offer.workspaceId));
          const sealed = yield* Effect.tryPromise(() =>
            runtime.seal(offer.workspaceId, {
              epoch: 0,
              room: { kind: 'doc', docId: 'retained-reader' },
              context: runtimeContext,
              plaintext: new TextEncoder().encode('content after recovery'),
              additionalData: new Uint8Array(),
            })
          );
          yield* Effect.tryPromise(() =>
            runtime.close(offer.workspaceId, 'abc', readerA.readerOwner)
          );
          return {
            ok: true,
            outcome: result.success.outcome,
            sealed: sealed.sealed.length > 64,
            recoveryVerified: backedUp.recoverable,
            sameIdentity: before.signingPublicKey === after.signingPublicKey,
          };
        }
        session = yield* host.open(offer, false, true);
        let recoveryVerified = false;
        let refreshedDuringSetup = false;
        if (options.setup) {
          deadlinesExpired = false;
          const setupVault = options.slowRecoveryIo
            ? (yield* (yield* RecoveryVaults).create({ locator: 'abc-rotated' })).vault
            : vault;
          const setupResult = yield* session.setupRecovery({
            vault: setupVault,
            local,
            fetchCurrentEnvelope: envelope,
            submitOriginal: (record) =>
              Effect.gen(function* () {
                if (options.slowRecoveryIo) {
                  yield* expireDeadlines();
                  deadlinesExpired = false;
                  yield* session!.refresh();
                  refreshedDuringSetup = true;
                }
                if (!records.some((old) => toHex(old) === toHex(record)))
                  records.push(record.slice());
                retain();
                return { outcome: 'Committed' as const, record: record.slice() };
              }),
          });
          recoveryVerified = setupResult.recoverable;
        }
        if (options.repair) {
          // No prior restore intent: model an identity admitted through ordinary pairing.
          for (const name of journal.keys()) if (name.endsWith('/restore')) journal.delete(name);
          yield* session.close();
          session = undefined;
          yield* Effect.tryPromise({
            try: () =>
              new Promise<void>((resolve, reject) => {
                const request = indexedDB.open(`${databasePrefix}-custody`);
                request.onerror = () => reject(request.error);
                request.onsuccess = () => {
                  const db = request.result,
                    tx = db.transaction('data', 'readwrite');
                  const cursor = tx.objectStore('data').openCursor();
                  cursor.onsuccess = () => {
                    const row = cursor.result;
                    if (!row) return;
                    if (row.value.namespace === 'installed') row.delete();
                    row.continue();
                  };
                  tx.oncomplete = () => {
                    db.close();
                    resolve();
                  };
                  tx.onabort = () => {
                    db.close();
                    reject(tx.error);
                  };
                };
              }),
            catch: (cause) => cause,
          });
          if (options.revokePersonal) {
            const installed = yield* Context.get(baseContext, ClientInstallationStore).read();
            revokedKey = toHex(installed!.binding.device.toBytes());
            const command = yield* Effect.fromResult(
              prepareLedgerCommand(view(), ownerDeviceId(), {
                _tag: 'RevokeDevice',
                target: installed!.binding.deviceId,
              })
            );
            records.push(yield* signLedgerRecord(command, ownerLedger));
            retain();
          }
          const repaired = yield* Effect.result(
            host.restoreRecovery({
              ...(options.replaceRevoked ? {} : { offer }),
              vault,
              local,
              reference,
              pages,
              fetchCurrentEnvelope: envelope,
              submitOriginalAsRecovery: (record, _identity, credential) =>
                Effect.sync(() => {
                  credential.fill(0);
                  if (!records.some((old) => toHex(old) === toHex(record)))
                    records.push(record.slice());
                  retain();
                  return { outcome: 'Committed' as const, record: record.slice() };
                }),
            })
          );
          if (Result.isFailure(repaired)) return { ok: false };
          if (repaired.success.offer.pairingSessionId !== offer.pairingSessionId)
            throw new Error('replaced offer');
          session = yield* host.open(offer, false, true);
        }
        const current = yield* session.ledgerState();
        const device = (yield* Context.get(baseContext, ClientInstallationStore).read())!.binding
          .device;
        const state = view().inspectState();
        const progress = journal.get(`restore-progress/${offer.workspaceId}`);
        const document = yield* session.document('document:recovered', 'loro');
        const frame = yield* document.seal({
          context: {
            protocol: 'loro-streams-crdt-payload-protection',
            version: 2,
            kind: 'update_batch',
          },
          plaintext: new TextEncoder().encode('recovered browser content'),
          additionalData: () => new Uint8Array(),
        });
        return {
          ok: true,
          outcome: result.success.outcome,
          partialEpochKey: result.success.partialEpochKey,
          length: current.view.length,
          sealed: frame.sealed.length > 64,
          noDuplicateAdmission: records.length === admittedCount,
          recoveryVerified,
          refreshedDuringSetup,
          progress: progress ? new TextDecoder().decode(progress) : null,
          ...(revokedKey
            ? {
                replaced:
                  toHex(device.toBytes()) !== revokedKey &&
                  !!deviceByTransportKey(state, device) &&
                  !deviceByTransportKey(state, revokedKey),
              }
            : {}),
        };
      }).pipe(Effect.provide(layers))
    )
  );
}

export async function reopenRecoveredBrowser() {
  await stop();
  await boot('open-existing', false, 'recovery', 'abc');
  offer = JSON.parse(localStorage.getItem('recovery-offer')!);
  session = await Effect.runPromise(host.open(offer, false, true));
  return Effect.runPromise(session.status());
}

export function deviceSigningKeyP384(transportKeyHex: string): {
  deviceId: string;
  signingPublicKey: string;
} {
  const entry = deviceByTransportKey(view().inspectState(), transportKeyHex)!;
  return {
    deviceId: toHex(entry.deviceId.toBytes()),
    signingPublicKey: toHex(entry.keyBundle.signingPublicKey),
  };
}
