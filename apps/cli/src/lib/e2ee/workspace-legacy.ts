import { deviceByTransportKey, transportKeyHex } from '@lody/e2ee-core/protocol';
import { E2EE_HISTORY_MAX_PAGE_RECORDS } from '@lody/cloud-api';
import { decodeE2eeIntentRecord } from '@lody/shared';
import { verifyExecutionIntent } from '@lody/e2ee-core/protocol';
import { eraseIdentityPluginCustody } from '../../plugins/identity-plugin-vault';
import { accountIdFromUserId } from '@lody/e2ee-core/protocol';
import { withE2eeTestClock } from '@lody/shared/node/e2ee-clock';
import {
  daemonLossObserver,
  daemonLossProbeEnabled,
  readDaemonLossAuthority,
} from './client-loss-observer';
import { makeLazyMachineSharingHost, sharingRemoteFromTransport } from '@lody/e2ee-machine-sharing';
import { openSqliteMachineSharingStore } from '@lody/e2ee-machine-sharing/sqlite';
import { authorizeEncryptedSchedule } from './schedule-execution-authorization';
import {
  getScheduleIdFromRoomId,
  scheduleDeclarationSubject,
  type ScheduleDocument,
  type ScheduleAuthorizationRequest,
} from '@lody/shared';
import {
  makeEncryptedFeatureReceiver,
  makeEncryptedFeatureAuthorization,
  type EncryptedFeatureHandler,
} from './feature-rpc';
import { makeEncryptedRpcReceiver } from './realtime-rpc';
import { runMachineIrohListener } from './iroh-listener';
import { loadIrohNative, proxyUrlFromEnv } from '@lody/iroh-native';
import { makeLedgerCatchUp, withLedgerCatchUp } from './rpc-ledger-catch-up';
import { makeContentLedgerCatchUp } from './content-ledger-catch-up';
import { e2eeRpcResource } from '@lody/loro-streams-rpc/e2ee-resource';
import { getLogger } from '../../utils/logger';
import { encryptedMemberRequester, lazyExecutionJournal } from './agent-execution';
import { makeE2eeRpcNative, E2eeRpcOriginals } from '@lody/loro-streams-rpc/e2ee-native';
import { createLoroStreamsJsonStreamClient } from '@lody/loro-streams-rpc';
import {
  makeEncryptedRpcListener,
  makeEncryptedStreamsChannel,
  type E2eeRpcTiming,
} from '@lody/loro-streams-rpc/e2ee-streams';
import type {
  E2eeDispatchInput,
  E2eeDispatchAck,
  E2eeFeatureInput,
  E2eePreparedDispatch,
} from '@lody/shared/e2ee-rpc';
import type {
  LocalMachineRpcRequest,
  LocalMachineRpcResponse,
} from '@lody/shared/local-machine-rpc';
import { makeVerifiedExecutionIntent } from './execution-intent-verification';
import { Bytes as IntentBytes } from '@lody/e2ee-core/protocol';
import {
  E2EE_INTENT_KIND,
  encodeE2eeIntentRecord,
  turnExecutionDigest,
} from '@lody/shared/e2ee-execution-intent';
import type { LoroDoc } from 'loro-crdt';
import { isCloudE2eeMemberRemoved, isCloudE2eeDeviceRevoked } from '../cloud-e2ee-errors';
import {
  isNativeLoroStreamsWebSocketEnabled,
  isSessionDocRoomId,
  loroStreamsWebSocketOptions,
  type SessionId,
  type LoroStreamsTokenAuth,
} from '@lody/shared';
import { resolveCliLoroStreamsWebSocketEnabled } from '@/platform/presence';
import { createPresenceWebSocketAuthLegacy } from '@/lib/loro/presence-legacy';
import { leaseE2eeIdentity } from '@lody/shared/node/e2ee-identity';
import { randomBytes } from 'node:crypto';
import type { LocalE2eePrepareRequestV2 } from '@lody/shared/e2ee-local-pairing';
import type { E2eeWorkspaceHistoryPage } from '@lody/cloud-api';
import {
  MachineBootstrapV2DataSchema,
  MachineBootstrapV2Schema,
  signMachineBootstrapV2,
  verifyMachineBootstrapV2,
} from '@lody/shared/e2ee-remote-pairing';
import { constants, existsSync, mkdirSync } from 'node:fs';
import { link, mkdir, open, readFile, rename, rm, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Effect, Exit, Scope, Result, Fiber, Schedule } from 'effect';
import { z } from 'zod';
import type { PayloadProtectionProvider } from '@loro-dev/streams-crdt';
import type { CloudE2eePort, CloudStreamsTokenPort } from '@lody/platform';
import {
  BackendError,
  EngineKeyringSinkError,
  KeyMailbox,
  type EngineKeyringSink,
} from '@lody/e2ee-core/services';
import type { RepoClient } from '@loro-dev/loro-repo-client';
import { finishPendingNativeWipe } from '../loro/native-workspace-meta';

type ProcessPendingHaltEntry = {
  readonly client: RepoClient;
  readonly workspaceId: string;
  readonly writer: string;
  readonly handle: NativeEncryptedWorkspace;
};
const processPendingHaltEntries = new Set<ProcessPendingHaltEntry>();
let processNativeHaltRetryTimer: ReturnType<typeof setTimeout> | undefined;
const clearProcessNativeHaltTimerIfEmpty = () => {
  if (processPendingHaltEntries.size === 0 && processNativeHaltRetryTimer !== undefined) {
    clearTimeout(processNativeHaltRetryTimer);
    processNativeHaltRetryTimer = undefined;
  }
};
const runProcessHaltAttempt = (entry: ProcessPendingHaltEntry) => {
  void entry.handle.haltSealing().then(
    () => {
      if (processPendingHaltEntries.delete(entry)) {
        entry.handle.close();
        clearProcessNativeHaltTimerIfEmpty();
      }
    },
    (cause) => {
      getLogger('e2ee').warn('[e2ee] native engine haltSealing failed; retrying', { cause });
      if (processPendingHaltEntries.has(entry)) {
        scheduleProcessNativeHaltRetry();
      }
    }
  );
};
const scheduleProcessNativeHaltRetry = () => {
  if (processNativeHaltRetryTimer !== undefined || processPendingHaltEntries.size === 0) return;
  processNativeHaltRetryTimer = setTimeout(() => {
    processNativeHaltRetryTimer = undefined;
    for (const entry of [...processPendingHaltEntries]) {
      runProcessHaltAttempt(entry);
    }
  }, 1_000);
  processNativeHaltRetryTimer.unref?.();
};
const handOffPendingHaltHandle = (
  client: RepoClient,
  workspaceId: string,
  writer: string,
  handle: NativeEncryptedWorkspace,
  options?: { readonly immediate?: boolean }
) => {
  let entry: ProcessPendingHaltEntry | undefined;
  for (const existing of processPendingHaltEntries) {
    if (existing.handle === handle) {
      entry = existing;
      break;
    }
  }
  if (!entry) {
    entry = { client, workspaceId, writer, handle };
    processPendingHaltEntries.add(entry);
  }
  if (options?.immediate) {
    runProcessHaltAttempt(entry);
  } else {
    scheduleProcessNativeHaltRetry();
  }
};
const cancelPendingHaltForIdentity = (client: RepoClient, workspaceId: string, writer: string) => {
  for (const entry of [...processPendingHaltEntries]) {
    if (entry.client === client && entry.workspaceId === workspaceId && entry.writer === writer) {
      processPendingHaltEntries.delete(entry);
      entry.handle.close();
    }
  }
  clearProcessNativeHaltTimerIfEmpty();
};
import {
  attachNativeEncryptedWorkspace,
  nativeLocalIdentities,
  nativePendingWipeMarker,
  nativeWriterSigningKey,
  type NativeEncryptedWorkspace,
} from '@lody/shared/node/native-encrypted-workspace';
import { decodeEpochStagedGroup } from '@lody/e2ee-core/host';
import {
  encryptedWorkspaceNamespace,
  encryptedWorkspaceResolver,
  encryptedWorkspaceRoom,
  createWorkspaceEpochTransitionLegacy,
  type WorkspaceStreamsContent,
} from '@lody/shared/workspace-streams-content';
import { makeCliE2eeCustody, type MachineKeyring } from './custody';
import {
  eraseRemovedWorkspace,
  readRemoval,
  readRevokedDevice,
  recordRemovalReceipt,
  repositoryDirectory,
  roostDirectoryExists,
  wipeRevokedRoost,
} from './removal-erasure';
import { cliE2eeIdentityDirectory } from './retained-binding';
export { cliE2eeIdentityDirectory };
import { authorityStamp, type AuthorityStamp } from './authority-clock';
import { makeCliE2eeRuntime } from './runtime';
import {
  makeCliE2eeExecutionAuthorization,
  authorizeCliE2eeSessionTarget,
  type CliE2eeSessionReadTarget,
} from './execution-authorization';
import { openMachinePairingJournal, MachinePairingJournalError } from './pairing-journal';

/** Fast enough for the 900s client-loss envelope; a successful check refreshes the
 * verified ledger through the same single-flight owner used by every other trigger. */
const AUTHORITY_CHECK_INTERVAL_MS = 5 * 60_000;
/** Longest gap between background ledger retries after a failure. */
const BACKGROUND_RETRY_MAX_MS = 5 * 60_000;
/** Inbound machine-control work is a hint, not a reason to check per frame. */
const AUTHORITY_CHECK_DEBOUNCE_MS = 30_000;

const Binding = z
  .object({
    workspaceId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    genesisHash: z.string().regex(/^[0-9a-f]{64}$/),
    /** Present only in bindings retained from v1 handoffs; v2 reads it from the anchor. */
    genesisRecordHex: z
      .string()
      .regex(/^(?:[0-9a-f]{2}){1,8192}$/)
      .optional(),
  })
  .strict();
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const bytes = (value: string) => new Uint8Array(Buffer.from(value, 'hex'));
const machineDevicePath = (directory: string, genesisHash: string) =>
  join(directory, 'custody', `${genesisHash}.machine.device`);
/**
 * The verified ledger keeps a revoked device's keys in its history, and core never
 * readmits them. Before a new offer, retire this workspace's identity when it is
 * known revoked: a device-bound receipt from the daemon, or the service's exact
 * `e2ee_device_revoked` answer to this identity's own credential. Any other outcome
 * is unknown and keeps the identity. The original is archived for historical
 * evidence, never deleted or reused; other workspaces and membership are untouched.
 */
const roostWipeRequiresExclusiveLease = Symbol();
async function retireRevokedMachineIdentity(
  options: {
    accountId: string;
    workspaceId: string;
    genesisHash: string;
    keyring?: MachineKeyring;
    cloud?: Pick<CloudE2eePort, 'getContentToken'>;
  },
  exclusive: boolean
) {
  const directory = cliE2eeIdentityDirectory(options.accountId, options.workspaceId);
  const device = machineDevicePath(directory, options.genesisHash);
  if (!existsSync(device)) return;
  const cloud = options.cloud;
  const receipt = await readRevokedDevice(directory);
  const matchingReceipt = receipt?.genesisHash === options.genesisHash ? receipt : null;
  // Offline local-agent preparation needs no second OS-keyring subprocess when no
  // revocation receipt exists for this workspace.
  if (!matchingReceipt && !cloud) return;
  const revoked = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const custody = yield* makeCliE2eeCustody({
          directory: join(directory, 'custody'),
          requireOsProtection: existsSync(`${directory}.require-os`),
          keyring: options.keyring,
        });
        const { Bytes } = yield* Effect.promise(() => import('@lody/e2ee-core/protocol'));
        const genesis = yield* Effect.fromResult(Bytes.genesisHash(bytes(options.genesisHash)));
        const current = yield* custody.openDevice(genesis);
        const key = hex(current.publicKey.toBytes());
        if (matchingReceipt?.signingPublicKey === key) return key;
        if (!cloud) return undefined;
        const credential = yield* custody.deviceCredential(genesis, current.deviceId);
        const exact = yield* Effect.tryPromise({
          try: () => cloud.getContentToken({ workspaceId: options.workspaceId, credential }),
          catch: (cause) => cause,
        }).pipe(
          Effect.match({
            onSuccess: () => false,
            onFailure: (cause) => isCloudE2eeDeviceRevoked(cause),
          })
        );
        return exact ? key : undefined;
      })
    ).pipe(Effect.catch(() => Effect.succeed(undefined)))
  );
  if (!revoked) return;
  const roost = join(repositoryDirectory(directory, options.genesisHash, revoked), 'roost');
  if (await roostDirectoryExists(roost)) {
    if (!exclusive) return roostWipeRequiresExclusiveLease;
    await rm(roost, { recursive: true, force: true });
  }
  await eraseIdentityPluginCustody(
    join(repositoryDirectory(directory, options.genesisHash, revoked), 'plugins')
  );
  await rename(
    device,
    join(directory, 'custody', `${options.genesisHash}-${revoked}.machine-revoked.device`)
  );
  return undefined;
}

/** Public pairing evidence is retained only through the trusted local approval
 * path. This operation neither admits a device nor obtains cloud credentials. */
export async function retainCliE2eeWorkspaceBinding(
  accountId: string,
  input: z.input<typeof Binding>
) {
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* leaseE2eeIdentity(cliE2eeIdentityDirectory(accountId, input.workspaceId));
        return yield* Effect.tryPromise({
          try: () => retainBinding(accountId, input),
          catch: (error) => error,
        });
      })
    )
  );
}

/** Public pairing evidence is retained only through the trusted local approval
 * path. This operation neither admits a device nor obtains cloud credentials. */
async function retainBinding(accountId: string, input: z.input<typeof Binding>) {
  const binding = Binding.parse(input);
  const directory = cliE2eeIdentityDirectory(accountId, binding.workspaceId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const destination = join(directory, 'binding.json');
  const temporary = join(directory, `binding-${randomBytes(16).toString('hex')}.pending`);
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(binding));
    await handle.sync();
    await handle.close();
    await link(temporary, destination).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    });
    const actual = Binding.parse(
      JSON.parse(await (await import('node:fs/promises')).readFile(destination, 'utf8'))
    );
    // A binding retained with its genesis record also serves a v2 handoff that pins the hash.
    if (
      actual.workspaceId !== binding.workspaceId ||
      actual.genesisHash !== binding.genesisHash ||
      (binding.genesisRecordHex !== undefined &&
        actual.genesisRecordHex !== binding.genesisRecordHex)
    )
      throw new Error('e2ee_binding_conflict');
  } finally {
    await handle.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
  }
}

/**
 * The workspace's canonical genesis record. A v1 binding retained it; a v2 machine reads it
 * once from the first history page its own credential returns, keeps only bytes whose
 * record hash is the pinned genesis hash, and retains them beside the binding. The pinned
 * hash, not the service, decides; a mismatch is a conflict and retains nothing.
 */
async function genesisRecordFor(
  directory: string,
  binding: z.infer<typeof Binding>,
  firstPage: () => Promise<E2eeWorkspaceHistoryPage>
) {
  if (binding.genesisRecordHex) return bytes(binding.genesisRecordHex);
  const { hashRecordBytes } = await import('@lody/e2ee-core/protocol');
  const matches = (record: Uint8Array) => {
    try {
      return hex(hashRecordBytes(record).toBytes()) === binding.genesisHash;
    } catch {
      return false;
    }
  };
  const destination = join(directory, `genesis-${binding.genesisHash}.record`);
  const retained = await readFile(destination).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return null;
  });
  if (retained) {
    if (!matches(retained)) throw new Error('e2ee_binding_conflict');
    return new Uint8Array(retained);
  }
  const page = await firstPage();
  const first = page.startIndex === 0 ? page.recordsHex[0] : undefined;
  if (!first || first.length > 16384 || !/^(?:[0-9a-f]{2})+$/.test(first) || !matches(bytes(first)))
    throw new Error('e2ee_binding_conflict');
  const record = bytes(first);
  const temporary = join(directory, `genesis-${randomBytes(16).toString('hex')}.pending`);
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(record);
    await handle.sync();
    await handle.close();
    await link(temporary, destination).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    });
  } finally {
    await handle.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
  }
  if (!matches(await readFile(destination))) throw new Error('e2ee_binding_conflict');
  return record;
}

function mailbox(
  port: CloudE2eePort,
  workspaceId: string,
  credential: string,
  signal?: AbortSignal
): KeyMailbox['Service'] {
  const call = <A>(work: () => Promise<A>) =>
    Effect.tryPromise({
      try: work,
      catch: () => new BackendError({ service: 'KeyMailbox', reason: 'unavailable' }),
    });
  const access = { workspaceId, credential };
  return {
    put: (id, frame) =>
      call(async () => {
        await port.mailboxCall('put', { ...access, id, frameHex: hex(frame) }, signal);
      }),
    read: (id) =>
      call(async () => {
        const value = await port.mailboxCall('read', { ...access, id }, signal);
        return value === null ? null : bytes(value);
      }),
    report: (report, publication) =>
      call(async () => {
        await port.mailboxCall(
          'report',
          {
            ...access,
            reportHex: hex(report),
            ...(publication ? { publicationHex: hex(publication) } : {}),
          },
          signal
        );
      }),
    fetch: (epoch, cursor, limit) =>
      call(async () => {
        const page = await port.mailboxCall('fetch', { ...access, epoch, cursor, limit }, signal);
        return {
          ...page,
          items: page.items.map((item) => ({ sender: item.sender, frame: bytes(item.frameHex) })),
        };
      }),
    status: (slot) => call(() => port.mailboxCall('status', { ...access, slot }, signal)),
    repair: (slot, id, rejectedDigest) =>
      call(async () => {
        await port.mailboxCall(
          'repair',
          {
            ...access,
            slot,
            id,
            ...(rejectedDigest ? { rejectedDigest } : {}),
          },
          signal
        );
      }),
  };
}

/** @deprecated Promise entry for the existing same-user control consumer. */
export async function prepareCliE2eeMachineLegacy(
  options: Parameters<typeof prepareMachine>[0] & {
    /** Lets a new offer learn this identity's exact revocation; absent stays offline. */
    cloud?: Pick<CloudE2eePort, 'getContentToken'>;
  }
) {
  const priorRemoval = await readRemoval(
    cliE2eeIdentityDirectory(options.accountId, options.workspaceId)
  );
  if (priorRemoval) {
    if (
      priorRemoval.membership.kind === 'known' &&
      priorRemoval.membership.id === options.membershipId
    )
      throw new Error('e2ee_member_removed');
    if (await eraseRemovedWorkspace(options))
      await unlink(
        join(cliE2eeIdentityDirectory(options.accountId, options.workspaceId), 'removed.json')
      );
  }
  const prepare = (exclusive: boolean) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* leaseE2eeIdentity(
            cliE2eeIdentityDirectory(options.accountId, options.workspaceId),
            exclusive
          );
          return yield* Effect.tryPromise({
            try: async () => {
              if (
                (await retireRevokedMachineIdentity(options, exclusive)) ===
                roostWipeRequiresExclusiveLease
              )
                return roostWipeRequiresExclusiveLease;
              return prepareMachine(options);
            },
            catch: (error) => error,
          });
        })
      )
    );
  const result = await prepare(false);
  if (typeof result !== 'symbol') return result;
  const retried = await prepare(true);
  if (typeof retried === 'symbol') throw new Error('e2ee_identity_busy');
  return retried;
}

/** Build the retained machine identity, possession proof and fixed credential
 * binding for the desktop-generated pairing session. No admission or cloud I/O. */
async function prepareMachine(
  options: Omit<LocalE2eePrepareRequestV2, 'type' | 'version'> & {
    keyring?: MachineKeyring;
  }
) {
  const binding = Binding.parse({
    workspaceId: options.workspaceId,
    genesisHash: options.genesisHash,
  });
  await retainBinding(options.accountId, binding);
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const directory = cliE2eeIdentityDirectory(options.accountId, options.workspaceId);
        const journal = yield* openMachinePairingJournal(directory);
        const custody = makeCliE2eeCustody({
          directory: join(directory, 'custody'),
          requireOsProtection: existsSync(`${directory}.require-os`),
          keyring: options.keyring,
        });
        return yield* journal
          .prepare(
            {
              version: 2,
              machineId: options.machineId,
              accountId: options.accountId,
              workspaceId: binding.workspaceId,
              genesisHash: binding.genesisHash,
              approverDeviceId: options.approverDeviceId,
              approverSigningPublicKey: options.approverSigningPublicKey,
              checkpointPosition: options.checkpointPosition,
              checkpointHash: options.checkpointHash,
              membershipId: options.membershipId,
              pairingSessionId: options.pairingSessionId,
            },
            custody
          )
          .pipe(
            Effect.catchIf(
              (error) => error instanceof MachinePairingJournalError && error.code === 'superseded',
              () =>
                Effect.succeed({
                  superseded: true as const,
                  pairingSessionId: options.pairingSessionId,
                })
            )
          );
      })
    )
  );
}

/** Registered execution facade: daemon Lody.create and isolated command managers
 * borrow one scoped native workspace. The native owner itself does no network
 * work on open. Delete this facade when those application owners compose Effects.
 */
type CliE2eeWorkspaceOptions = {
  /** Required to enable local Schedule signing; must match the admitted device. */
  machineId?: string;
  accountId: string;
  workspaceId: string;
  genesisHash: string;
  expectedSigningPublicKey?: string;
  cloud: CloudE2eePort;
  onUnavailable: () => void;
  /** A latest ledger read verified in full. `startedAt` was taken before its network I/O. */
  onAuthorityConfirmed?: (startedAt: AuthorityStamp) => void;
  onWindowNotice?: (
    active: boolean,
    window?: import('./execution-authorization').E2eeAccessWindow
  ) => void;
  /** Stop and drain the document/execution owner. Invoked outside the refresh flight.
   * `recorded` is true only when the exact removal receipt was durably written. */
  onRemoved?: (reason: 'member-removed' | 'device-revoked', recorded: boolean) => Promise<void>;
  /** The durable `upgrade-required` halt was recorded; cancel running turns. */
  onUpgradeRequired?: () => void;
  keyring?: MachineKeyring;
  signal?: AbortSignal;
};
const Activation = z
  .object({
    genesisHash: z.string().regex(/^[0-9a-f]{64}$/),
    signingPublicKey: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

export function openCliE2eeWorkspaceLegacy(options: CliE2eeWorkspaceOptions) {
  return openWorkspace(options, true);
}

/** A pending pairing verifies ledger bytes only; it cannot receive keys or attach content. */
export async function openCliE2eePairingRuntimeLegacy(options: CliE2eeWorkspaceOptions) {
  const pending = await openWorkspace(options, false);
  return { status: pending.status, refresh: pending.refresh, close: pending.close };
}

/** Validate only locally retained pairing intent before a Fleet ownership transition. */
export async function validateCliE2eePairingIntentLegacy(options: {
  accountId: string;
  workspaceId: string;
  genesisHash: string;
  machineId: string;
  pairingSessionId: string;
  approverDeviceId: string;
  approverSigningPublicKey?: string;
  deviceId: string;
  /** The anchor `prepare` pinned; `activate` must echo it exactly (formats-v1 §16.2). */
  checkpointPosition?: number;
  checkpointHash?: string;
}) {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* leaseE2eeIdentity(cliE2eeIdentityDirectory(options.accountId, options.workspaceId));
        const journal = yield* openMachinePairingJournal(
          cliE2eeIdentityDirectory(options.accountId, options.workspaceId)
        );
        const retained = yield* journal.retained(options.pairingSessionId);
        if (
          retained.expected.accountId !== options.accountId ||
          retained.expected.machineId !== options.machineId ||
          retained.expected.workspaceId !== options.workspaceId ||
          retained.expected.genesisHash !== options.genesisHash ||
          retained.expected.approverDeviceId !== options.approverDeviceId ||
          (options.approverSigningPublicKey !== undefined &&
            retained.expected.approverSigningPublicKey !== options.approverSigningPublicKey) ||
          retained.material.deviceId !== options.deviceId ||
          (options.checkpointPosition !== undefined &&
            (retained.expected.checkpointPosition !== options.checkpointPosition ||
              retained.expected.checkpointHash !== options.checkpointHash))
        )
          return yield* Effect.fail(new Error('e2ee_binding_conflict'));
        return undefined;
      })
    )
  );
}

/** Native Effect activation; leases identity, propagates cancellation/timeout to cloud I/O,
 * closes temporary native owner before writing `activation.json`, and fences commit on expiry/abort. */
export const activateCliE2eeWorkspace = Effect.fnUntraced(function* (options: ActivationOptions) {
  const now = options.now ?? Date.now;
  const deadline = options.timeoutMs === undefined ? undefined : now() + options.timeoutMs;
  const assertCanCommit = (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    options.signal?.throwIfAborted();
    if (deadline !== undefined && now() >= deadline) throw new Error('e2ee_waiting_for_key');
  };
  return yield* Effect.scoped(
    Effect.gen(function* () {
      yield* leaseE2eeIdentity(cliE2eeIdentityDirectory(options.accountId, options.workspaceId));
      const work = Effect.tryPromise({
        try: async (fiberSignal) => {
          const activeSignal = options.signal
            ? AbortSignal.any([fiberSignal, options.signal])
            : fiberSignal;
          assertCanCommit(activeSignal);
          const pending = await openWorkspace(
            { ...options, signal: activeSignal },
            false,
            pairingIntent(options)
          );
          let marker: z.infer<typeof Activation>;
          try {
            await pending.refresh();
            assertCanCommit(activeSignal);
            marker = await verifiedActivation(pending, options);
          } finally {
            // Publish the Fleet startup hint only after the temporary native owner has
            // actually released its SQLite/custody resources.
            await pending.close();
          }
          assertCanCommit(activeSignal);
          await publishActivation(options, marker, () => assertCanCommit(activeSignal));
          if (options.remotePairing !== false) {
            assertCanCommit(activeSignal);
            await pending.completeRemotePairing(options.pairingSessionId, activeSignal);
          }
        },
        catch: (error) => error,
      });
      return yield* options.timeoutMs !== undefined
        ? work.pipe(
            Effect.timeoutOrElse({
              duration: Math.max(0, options.timeoutMs),
              orElse: () => Effect.fail(new Error('e2ee_waiting_for_key')),
            })
          )
        : work;
    })
  );
});

/** @deprecated Promise entry; retain the identity lease through activation publication. */
export async function activateCliE2eeWorkspaceLegacy(options: ActivationOptions) {
  return Effect.runPromise(activateCliE2eeWorkspace(options));
}

type ActivationOptions = CliE2eeWorkspaceOptions & {
  pairingSessionId: string;
  /** The approving personal device the handoff or command pinned. */
  approverDeviceId: string;
  approverSigningPublicKey?: string;
  /** This machine's deviceId from its own retained material. */
  expectedDeviceId: string;
  checkpointPosition?: number;
  checkpointHash?: string;
  /** `false` for same-machine desktop pairing, which has no relay machine-pairing session
   * to complete. Defaults to `true`. */
  remotePairing?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  now?: () => number;
};
const pairingIntent = (options: ActivationOptions): PairingIntent => ({
  pairingSessionId: options.pairingSessionId,
  approverDeviceId: options.approverDeviceId,
  ...(options.approverSigningPublicKey !== undefined
    ? { approverSigningPublicKey: options.approverSigningPublicKey }
    : {}),
  deviceId: options.expectedDeviceId,
  ...(options.checkpointPosition !== undefined
    ? { checkpointPosition: options.checkpointPosition }
    : {}),
  ...(options.checkpointHash !== undefined ? { checkpointHash: options.checkpointHash } : {}),
});
type PairingOwner = Awaited<ReturnType<typeof openWorkspace>>;

/** Core's verified ledger must show this exact device admitted and its current key installed. */
async function verifiedActivation(pending: PairingOwner, options: ActivationOptions) {
  const status = await pending.status();
  if (options.expectedDeviceId !== status.deviceId) throw new Error('e2ee_binding_conflict');
  pending.assertPairingConfirmed({ length: status.length, headHash: status.headHash });
  if (!status.hasCurrentKey) throw new Error('e2ee_waiting_for_key');
  const directory = cliE2eeIdentityDirectory(options.accountId, options.workspaceId);
  const remainingStops = readUpgradeRequiredStops(directory, options.genesisHash);
  if (remainingStops.length > 0) throw new Error('e2ee_upgrade_required');
  return Activation.parse({
    genesisHash: options.genesisHash,
    signingPublicKey: status.devicePublicKey,
  });
}

/** The startup hint. Written under the identity lease and only after verification. */
async function publishActivation(
  options: ActivationOptions,
  marker: z.infer<typeof Activation>,
  assertCanCommit?: () => void
) {
  assertCanCommit?.();
  const directory = cliE2eeIdentityDirectory(options.accountId, options.workspaceId);
  const destination = join(directory, 'activation.json');
  const temporary = join(directory, `activation-${randomBytes(16).toString('hex')}.pending`);
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(marker));
    await handle.sync();
    await handle.close();
    assertCanCommit?.();
    await link(temporary, destination).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    });
    const actual = Activation.parse(JSON.parse(await readFile(destination, 'utf8')));
    if (actual.genesisHash !== marker.genesisHash) throw new Error('e2ee_binding_conflict');
    // This startup hint may follow a newly approved device after custody loss.
    // Admission and key installation above, not the old hint, grant authority.
    if (actual.signingPublicKey !== marker.signingPublicKey) {
      assertCanCommit?.();
      await rename(temporary, destination);
    }
  } finally {
    await handle.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
  }
}

/** Same-machine desktop activation that keeps its native owner. The owner's own Scope
 * holds the only identity lease from open through `activation.json` to the returned
 * active handle; no content replica exists until the caller attaches rooms to it.
 * The ledger is read from the pinned anchor like any other open.
 * The caller owns the returned handle and must close it if it does not start a runtime. */
export async function activateAndPromoteCliE2eeWorkspaceLegacy(
  options: Omit<ActivationOptions, 'remotePairing'>
) {
  const pending = await openWorkspace(options, false, pairingIntent(options));
  try {
    await pending.settleRefresh();
    const first = await pending.status();
    let confirmed = true;
    try {
      pending.assertPairingConfirmed();
    } catch {
      confirmed = false;
    }
    if (!confirmed || !first.hasCurrentKey) await pending.refresh();
    await publishActivation(options, await verifiedActivation(pending, options));
    pending.promote();
    return pending;
  } catch (error) {
    await pending.close();
    throw error;
  }
}

type PairingIntent = {
  pairingSessionId: string;
  approverDeviceId: string;
  approverSigningPublicKey?: string;
  deviceId: string;
  checkpointPosition?: number;
  checkpointHash?: string;
};

const SUPPORTED_SNAPSHOT_VERSION = 7;
const SUPPORTED_STATE_CAPABILITIES = new Set<number>([1, 2]);
const UPGRADE_HALTS_DB = 'upgrade-halts.sqlite';

type UpgradeRequiredStopEntry = {
  readonly genesisHash: string;
  readonly position: number;
  readonly headHash: string;
  readonly requiredVersion: number;
  readonly requiredCapabilities: readonly number[];
};

function encodeCapabilities(caps?: readonly number[]): string {
  if (!caps || caps.length === 0) return '';
  return [...new Set(caps)].sort((a, b) => a - b).join(',');
}

function decodeCapabilities(raw: unknown): number[] {
  if (typeof raw !== 'string') throw new Error('e2ee_upgrade_required');
  if (raw === '') return [];
  const parts = raw.split(',');
  const out: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) throw new Error('e2ee_upgrade_required');
    const num = Number(part);
    if (!Number.isSafeInteger(num) || num < 0) throw new Error('e2ee_upgrade_required');
    out.push(num);
  }
  return out;
}

function openUpgradeHaltsDb(directory: string, create: boolean): DatabaseSync | null {
  const dbPath = join(directory, UPGRADE_HALTS_DB);
  if (!create && !existsSync(dbPath)) return null;
  if (create) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS upgrade_halts(genesis_hash TEXT NOT NULL, position INTEGER NOT NULL, head_hash TEXT NOT NULL, required_version INTEGER NOT NULL DEFAULT 0, required_capabilities TEXT NOT NULL DEFAULT '', PRIMARY KEY(genesis_hash, position, head_hash, required_version, required_capabilities))"
    );
    const cols = db.prepare('PRAGMA table_info(upgrade_halts)').all() as Array<{ name?: string }>;
    if (!cols.some((col) => col.name === 'required_capabilities')) {
      db.exec(
        "ALTER TABLE upgrade_halts ADD COLUMN required_capabilities TEXT NOT NULL DEFAULT ''"
      );
    }
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      undefined;
    }
    throw error;
  }
}

export function readUpgradeRequiredStops(
  directory: string,
  genesisHash: string
): UpgradeRequiredStopEntry[] {
  let db: DatabaseSync | null = null;
  try {
    db = openUpgradeHaltsDb(directory, false);
    if (!db) return [];
    const rows = db
      .prepare(
        'SELECT genesis_hash, position, head_hash, required_version, required_capabilities FROM upgrade_halts WHERE genesis_hash=? ORDER BY position ASC, required_version ASC'
      )
      .all(genesisHash) as Array<{
      genesis_hash?: unknown;
      position?: unknown;
      head_hash?: unknown;
      required_version?: unknown;
      required_capabilities?: unknown;
    }>;
    const stops: UpgradeRequiredStopEntry[] = [];
    for (const row of rows) {
      if (
        typeof row.genesis_hash !== 'string' ||
        typeof row.position !== 'number' ||
        !Number.isSafeInteger(row.position) ||
        row.position < 0 ||
        typeof row.head_hash !== 'string' ||
        !/^[0-9a-f]{64}$/.test(row.head_hash) ||
        typeof row.required_version !== 'number' ||
        !Number.isSafeInteger(row.required_version) ||
        row.required_version < 0
      ) {
        throw new Error('e2ee_upgrade_required');
      }
      stops.push({
        genesisHash: row.genesis_hash,
        position: row.position,
        headHash: row.head_hash,
        requiredVersion: row.required_version,
        requiredCapabilities: decodeCapabilities(row.required_capabilities ?? ''),
      });
    }
    return stops;
  } catch {
    throw new Error('e2ee_upgrade_required');
  } finally {
    try {
      db?.close();
    } catch {
      undefined;
    }
  }
}

function earliestUpgradeRequiredPosition(directory: string, genesisHash: string): number | null {
  try {
    const stops = readUpgradeRequiredStops(directory, genesisHash);
    return stops.length > 0 ? stops[0]!.position : null;
  } catch {
    return 0;
  }
}

function recordUpgradeRequiredStop(
  directory: string,
  genesisHash: string,
  halt: {
    readonly position: number;
    readonly head: { toBytes(): Uint8Array };
    readonly requiredVersion?: number;
    readonly requiredCapabilities?: readonly number[];
  }
): void {
  const db = openUpgradeHaltsDb(directory, true)!;
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        'INSERT OR IGNORE INTO upgrade_halts(genesis_hash, position, head_hash, required_version, required_capabilities) VALUES(?,?,?,?,?)'
      ).run(
        genesisHash,
        halt.position,
        hex(halt.head.toBytes()),
        halt.requiredVersion ?? 0,
        encodeCapabilities(halt.requiredCapabilities)
      );
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}

function isStopSupportedByClient(stop: UpgradeRequiredStopEntry): boolean {
  if (stop.requiredVersion > SUPPORTED_SNAPSHOT_VERSION) return false;
  return stop.requiredCapabilities.every((code) => SUPPORTED_STATE_CAPABILITIES.has(code));
}

function canClearUpgradeStop(
  stop: UpgradeRequiredStopEntry,
  view: import('@lody/e2ee-core/protocol').LedgerView,
  hasVerifiedTipFn: typeof import('@lody/e2ee-core/protocol').hasVerifiedTip,
  recordHashFn: typeof import('@lody/e2ee-core/protocol').Bytes.recordHash
): boolean {
  if (!isStopSupportedByClient(stop)) return false;
  const head = recordHashFn(bytes(stop.headHash));
  if (Result.isFailure(head)) return false;
  return Result.getOrElse(
    hasVerifiedTipFn(view, { length: stop.position + 1, head: head.success }),
    () => false
  );
}

function hasCommittedRuntimeOrigin(
  runtimeDirectory: string,
  directory: string,
  genesisHash: string
): boolean {
  const historyPath = join(runtimeDirectory, 'history.sqlite');
  if (!existsSync(historyPath)) return false;
  let connection: DatabaseSync | undefined;
  try {
    connection = new DatabaseSync(historyPath, { readOnly: true });
    const cache = connection.prepare('SELECT origin FROM cache WHERE id=1').get() as
      | { origin?: unknown }
      | undefined;
    if (typeof cache?.origin === 'string') return true;
    if (!existsSync(join(directory, `genesis-${genesisHash}.record`))) return false;
    const row = connection.prepare('SELECT 1 AS ok FROM records WHERE position=0').get() as
      | { ok?: unknown }
      | undefined;
    return row?.ok === 1;
  } catch {
    return false;
  } finally {
    try {
      connection?.close();
    } catch {
      undefined;
    }
  }
}

function hasCommittedAdmissionOnFormalPin(
  runtimeDirectory: string,
  directory: string,
  genesisHash: string,
  admissionHash: string | null,
  admissionPosition: number | null,
  hashRecord: (record: Uint8Array) => { toBytes(): Uint8Array }
): boolean {
  if (!admissionHash || admissionPosition === null) return false;
  if (!hasCommittedRuntimeOrigin(runtimeDirectory, directory, genesisHash)) return false;
  const pinPath = join(runtimeDirectory, 'ledger-pin.sqlite');
  const historyPath = join(runtimeDirectory, 'history.sqlite');
  if (!existsSync(pinPath) || !existsSync(historyPath)) return false;
  let pinDb: DatabaseSync | undefined;
  let histDb: DatabaseSync | undefined;
  try {
    pinDb = new DatabaseSync(pinPath, { readOnly: true });
    const pinRow = pinDb
      .prepare('SELECT count,head FROM ledger_pin WHERE id=1 AND genesis=?')
      .get(genesisHash) as { count?: unknown; head?: unknown } | undefined;
    if (
      typeof pinRow?.count !== 'number' ||
      !Number.isSafeInteger(pinRow.count) ||
      pinRow.count <= admissionPosition ||
      !(pinRow.head instanceof Uint8Array)
    ) {
      return false;
    }
    const pinLength = pinRow.count;
    const pinHeadHex = hex(pinRow.head);
    histDb = new DatabaseSync(historyPath, { readOnly: true });
    const tipRow = histDb
      .prepare('SELECT record FROM records WHERE position=?')
      .get(pinLength - 1) as { record?: unknown } | undefined;
    if (!(tipRow?.record instanceof Uint8Array)) return false;
    if (hex(hashRecord(tipRow.record).toBytes()) !== pinHeadHex) return false;
    const admitRow = histDb
      .prepare('SELECT record FROM records WHERE position=?')
      .get(admissionPosition) as { record?: unknown } | undefined;
    if (!(admitRow?.record instanceof Uint8Array)) return false;
    return hex(hashRecord(admitRow.record).toBytes()) === admissionHash;
  } catch {
    return false;
  } finally {
    try {
      pinDb?.close();
    } catch {
      undefined;
    }
    try {
      histDb?.close();
    } catch {
      undefined;
    }
  }
}

async function openWorkspace(
  options: CliE2eeWorkspaceOptions,
  requireActivation: boolean,
  pairing?: PairingIntent
) {
  if (await eraseRemovedWorkspace(options)) {
    await finishPendingNativeWipe(options.workspaceId).catch(() => undefined);
    throw new Error('e2ee_member_removed');
  }
  const directory = cliE2eeIdentityDirectory(options.accountId, options.workspaceId);
  const revoked = await readRevokedDevice(directory);
  if (revoked) await wipeRevokedRoost(directory, revoked);
  const scope = Effect.runSync(Scope.make());
  try {
    await Effect.runPromise(leaseE2eeIdentity(directory).pipe(Scope.provide(scope)));
    return await openWorkspaceOwned(scope, options, requireActivation, pairing);
  } catch (error) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    throw error;
  }
}

export function makeSegmentedBeforeAnchorBackfill(options: {
  readonly workspaceId: string;
  readonly genesisHex: string;
  readonly credential: string;
  readonly getHistory: CloudE2eePort['getHistory'];
  readonly ledger: () => Effect.Effect<import('@lody/e2ee-core/protocol').LedgerView, unknown>;
  readonly forkJournal: () => import('./realtime-journal').RealtimeJournal;
  readonly pageLimit?: number;
  readonly signal?: AbortSignal;
}) {
  const limit = options.pageLimit ?? E2EE_HISTORY_MAX_PAGE_RECORDS;
  return (position: number) =>
    Effect.gen(function* () {
      const view = yield* options.ledger();
      const progressScope = {
        workspaceId: options.workspaceId,
        genesis: options.genesisHex,
        targetPosition: position,
      };
      const saved = options.forkJournal().readBackfillProgress(progressScope);
      let nextIndex = saved ? saved.nextIndex : position;
      let cursor: string | null = saved ? saved.cursor : null;
      const hashByPosition = new Map<number, string>(
        saved ? Object.entries(saved.verifiedHashes).map(([k, v]) => [Number(k), v]) : []
      );
      const { Bytes, decodeRecord, hashRecordBytes } = yield* Effect.promise(
        () => import('@lody/e2ee-core/protocol')
      );
      for (let pageCount = 0; pageCount < 256 && nextIndex < view.length; pageCount++) {
        const historyPage = yield* Effect.tryPromise({
          try: () =>
            options.getHistory(
              cursor
                ? { workspaceId: options.workspaceId, credential: options.credential, cursor }
                : {
                    workspaceId: options.workspaceId,
                    credential: options.credential,
                    fromIndex: nextIndex,
                    limit,
                  },
              options.signal
            ),
          catch: () => null,
        });
        if (!historyPage || historyPage.recordsHex.length === 0) {
          return null;
        }
        if (historyPage.startIndex !== nextIndex) {
          options.forkJournal().clearBackfillProgress(progressScope);
          return null;
        }
        for (let idx = 0; idx < historyPage.recordsHex.length; idx++) {
          const pos = nextIndex + idx;
          if (pos >= view.length) break;
          const raw = bytes(historyPage.recordsHex[idx]!);
          const actual = hex(hashRecordBytes(raw).toBytes());
          if (pos > position) {
            const decoded = decodeRecord(raw);
            const priorHash = hashByPosition.get(pos - 1);
            if (
              Result.isFailure(decoded) ||
              decoded.success.body.type !== 'ordinary' ||
              !priorHash ||
              hex(decoded.success.body.previousHash.toBytes()) !== priorHash
            ) {
              options.forkJournal().clearBackfillProgress(progressScope);
              return null;
            }
          }
          hashByPosition.set(pos, actual);
        }
        nextIndex = Math.min(view.length, nextIndex + historyPage.recordsHex.length);
        cursor = historyPage.nextCursor;
        if (nextIndex < view.length) {
          options.forkJournal().saveBackfillProgress({
            ...progressScope,
            nextIndex,
            cursor,
            verifiedHashes: Object.fromEntries(
              [...hashByPosition.entries()].map(([k, v]) => [String(k), v])
            ),
          });
          if (!cursor) break;
        }
      }
      if (nextIndex < view.length) return null;
      const headAtTip = hashByPosition.get(view.length - 1);
      const targetHash = hashByPosition.get(position);
      if (!headAtTip || !targetHash || headAtTip !== hex(view.head.toBytes())) {
        options.forkJournal().clearBackfillProgress(progressScope);
        return null;
      }
      options.forkJournal().clearBackfillProgress(progressScope);
      return Result.getOrThrow(Bytes.recordHash(bytes(targetHash)));
    }).pipe(Effect.catch(() => Effect.succeed(null)));
}

export function makeForkClaimFeatureHandler(
  applyForkClaimResolution: (
    envelopeBytes: Uint8Array
  ) => Promise<import('./execution-authorization').ForkClaimResolutionOutcome>,
  handleFeature?: EncryptedFeatureHandler,
  listPendingOwnerConflicts?: () => Promise<{
    readonly workspaceId: string;
    readonly genesis: string;
    readonly targetMachineDeviceId: string;
    readonly conflicts: ReadonlyArray<{
      readonly conflictSignerDeviceId: string;
      readonly conflictPosition: number;
      readonly localHead: string;
      readonly claimedHead: string;
      readonly recordedAt: number;
    }>;
  }>
): EncryptedFeatureHandler {
  return async (request, context) => {
    if (request.method === 'machine/resolve-fork-claim') {
      const outcome = await applyForkClaimResolution(bytes(request.params.envelopeHex));
      return outcome._tag === 'Applied'
        ? {
            ok: true,
            result: {
              type: 'machine/resolve-fork-claim',
              outcome: outcome.outcome,
              pendingOwnerConflicts: outcome.pendingOwnerConflicts,
              resumed: outcome.resumed,
            },
          }
        : { ok: false, error: outcome.reason, code: outcome.reason };
    }
    if (request.method === 'machine/list-fork-conflicts' && listPendingOwnerConflicts) {
      const listing = await listPendingOwnerConflicts();
      return {
        ok: true,
        result: {
          type: 'machine/list-fork-conflicts',
          workspaceId: listing.workspaceId,
          genesis: listing.genesis,
          targetMachineDeviceId: listing.targetMachineDeviceId,
          conflicts: [...listing.conflicts],
        },
      };
    }
    if (!handleFeature) return { ok: false, error: 'not_supported', code: 'not_supported' };
    return handleFeature(request, context);
  };
}

async function openWorkspaceOwned(
  scope: Scope.Closeable,
  options: CliE2eeWorkspaceOptions,
  openedActive: boolean,
  openedPairing?: PairingIntent
) {
  // A pairing owner may be promoted in place into the active owner (see `promote`).
  let requireActivation = openedActive;
  let pairing = openedPairing;
  // The active owner's callbacks; an in-place promotion receives them on `adopt`.
  const hooks: Pick<
    CliE2eeWorkspaceOptions,
    'onUnavailable' | 'onAuthorityConfirmed' | 'onRemoved' | 'onUpgradeRequired'
  > = {
    onUnavailable: options.onUnavailable,
    onAuthorityConfirmed: options.onAuthorityConfirmed,
    onRemoved: options.onRemoved,
    ...(options.onUpgradeRequired ? { onUpgradeRequired: options.onUpgradeRequired } : {}),
  };
  let authorityConfirmedAt: AuthorityStamp | undefined;
  let credentialFailureHandler: (cause: unknown) => void = () => {};
  let onNativeUpgradeHalt: (() => void) | undefined;
  const directory = cliE2eeIdentityDirectory(options.accountId, options.workspaceId);
  let activation: z.infer<typeof Activation> | undefined;
  if (requireActivation) {
    const marker = await open(
      join(directory, 'activation.json'),
      constants.O_RDONLY | constants.O_NOFOLLOW
    ).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      throw new Error('e2ee_pairing_required', { cause: error });
    });
    try {
      const info = await marker.stat();
      if (!info.isFile() || info.size > 256) throw new Error('e2ee_binding_conflict');
      activation = Activation.parse(JSON.parse(await marker.readFile('utf8')));
      if (activation.genesisHash !== options.genesisHash) throw new Error('e2ee_binding_conflict');
    } finally {
      await marker.close();
    }
  }
  const bindingFile = await open(
    join(directory, 'binding.json'),
    constants.O_RDONLY | constants.O_NOFOLLOW
  ).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    throw new Error('e2ee_pairing_required', { cause: error });
  });
  let binding: z.infer<typeof Binding>;
  try {
    const info = await bindingFile.stat();
    if (!info.isFile() || info.size > 18000) throw new Error('e2ee_binding_conflict');
    binding = Binding.parse(JSON.parse(await bindingFile.readFile('utf8')));
  } finally {
    await bindingFile.close();
  }
  if (binding.workspaceId !== options.workspaceId || binding.genesisHash !== options.genesisHash)
    throw new Error('e2ee_binding_conflict');
  // A stale activation hint survives custody loss. Check the actual device
  // original before opening custody (which could otherwise initialize a new
  // empty store and probe the keyring). Only a missing original needs pairing;
  // permission, descriptor and corrupt-file failures keep their normal errors.
  const original = await open(
    join(directory, 'custody', `${binding.genesisHash}.machine.device`),
    constants.O_RDONLY | constants.O_NOFOLLOW
  ).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    throw new Error('e2ee_pairing_required', { cause: error });
  });
  await original.close();
  const run = <A, E>(work: Effect.Effect<A, E, Scope.Scope>) =>
    Effect.runPromise(withE2eeTestClock(work.pipe(Scope.provide(scope))));
  let clientLossAuthority:
    | { view: import('@lody/e2ee-core/protocol').LedgerView; generation: number }
    | undefined;
  let onUnknownClaimHook: (() => void) | undefined;
  let onVerifiedLedgerRetryHook: (() => void) | undefined;
  const opened = await run(
    Effect.gen(function* () {
      const custody = yield* makeCliE2eeCustody({
        directory: join(directory, 'custody'),
        requireOsProtection: existsSync(`${directory}.require-os`),
        keyring: options.keyring,
      });
      const { Bytes, hashRecordBytes } = yield* Effect.promise(
        () => import('@lody/e2ee-core/protocol')
      );
      const genesis = yield* Effect.fromResult(Bytes.genesisHash(bytes(binding.genesisHash)));
      // Existing workspace opens never generate an identity or a replacement credential.
      // CLI workspace custody is machine-only: this daemon's credential is the machine
      // device. A revoked desktop personal device therefore remains a ledger record the
      // machine must pull (length 15); a revoked machine is refused by the credential
      // endpoint with the exact code.
      const device = yield* custody.openDevice(genesis);
      if (activation && activation.signingPublicKey !== hex(device.publicKey.toBytes()))
        throw new Error('e2ee_binding_conflict');
      const revoked = yield* Effect.tryPromise(() => readRevokedDevice(directory));
      if (
        revoked?.genesisHash === binding.genesisHash &&
        revoked.signingPublicKey === hex(device.publicKey.toBytes())
      )
        throw new Error('e2ee_device_revoked');
      const credential = yield* custody.deviceCredential(genesis, device.deviceId);
      const runtimeDirectory = join(directory, 'runtime', hex(device.publicKey.toBytes()));
      const pendingUpgradeStops = yield* Effect.try({
        try: () => readUpgradeRequiredStops(directory, binding.genesisHash),
        catch: (error) => (error instanceof Error ? error : new Error('e2ee_upgrade_required')),
      });
      let genesisRecord: Uint8Array | undefined;
      let checkpointJoin:
        | {
            readonly genesis: import('@lody/e2ee-core/protocol').Bytes.GenesisHash;
            readonly origin: Extract<
              Parameters<typeof makeCliE2eeRuntime>[0]['checkpointJoin'],
              object
            >['origin'];
            readonly view: import('@lody/e2ee-core/protocol').LedgerView;
          }
        | undefined;
      let tempSuffixDbPath: string | undefined;
      let preConfirmedPairing = false;
      let preConfirmedTip: { readonly length: number; readonly headHash: string } | undefined;
      let preConfirmedReadStartedAt: AuthorityStamp | undefined;
      let clearSnapshotSessionId: string | undefined;
      let committedAdmissionCheck: { readonly hash: string; readonly position: number } | undefined;
      let hasCommittedRuntime = hasCommittedRuntimeOrigin(
        runtimeDirectory,
        directory,
        binding.genesisHash
      );

      if (pairing) {
        const activePairing = pairing;
        const pairingAnchor = yield* Effect.scoped(
          Effect.gen(function* () {
            const journal = yield* openMachinePairingJournal(directory);
            const retained = yield* journal
              .retained(activePairing.pairingSessionId)
              .pipe(Effect.mapError(() => new Error('e2ee_binding_conflict')));
            if (
              retained.expected.accountId !== options.accountId ||
              retained.expected.workspaceId !== options.workspaceId ||
              retained.expected.genesisHash !== binding.genesisHash ||
              retained.expected.approverDeviceId !== activePairing.approverDeviceId ||
              (activePairing.approverSigningPublicKey !== undefined &&
                retained.expected.approverSigningPublicKey !==
                  activePairing.approverSigningPublicKey) ||
              retained.material.deviceId !== activePairing.deviceId
            ) {
              return yield* Effect.fail(new Error('e2ee_binding_conflict'));
            }
            if (
              (activePairing.checkpointPosition !== undefined &&
                activePairing.checkpointPosition !== retained.expected.checkpointPosition) ||
              (activePairing.checkpointHash !== undefined &&
                activePairing.checkpointHash !== retained.expected.checkpointHash)
            ) {
              return yield* Effect.fail(new Error('e2ee_binding_conflict'));
            }
            return retained;
          })
        );
        hasCommittedRuntime = hasCommittedAdmissionOnFormalPin(
          runtimeDirectory,
          directory,
          binding.genesisHash,
          pairingAnchor.admissionHash,
          pairingAnchor.admissionPosition,
          hashRecordBytes
        );
        if (
          hasCommittedRuntime &&
          pairingAnchor.admissionHash !== null &&
          pairingAnchor.admissionPosition !== null
        ) {
          committedAdmissionCheck = {
            hash: pairingAnchor.admissionHash,
            position: pairingAnchor.admissionPosition,
          };
        }
        if (!hasCommittedRuntime) {
          const {
            decodeRecord,
            deviceIdOf,
            extendLedgerEffect,
            hasVerifiedTip,
            LedgerError,
            verifyLedgerEffect,
          } = yield* Effect.promise(() => import('@lody/e2ee-core/protocol'));
          const { joinFromAnchor, upgradeHaltOf } = yield* Effect.promise(
            () => import('@lody/e2ee-core')
          );
          const { LedgerJoinSource, LedgerLogError } = yield* Effect.promise(
            () => import('@lody/e2ee-core/services')
          );
          const { CliSnapshotReadError, makeCliLedgerJoinSource } = yield* Effect.promise(
            () => import('./join-source')
          );
          const recordUpgradeStop = (error: unknown) => {
            const halt = upgradeHaltOf(error);
            let stop:
              | {
                  readonly position: number;
                  readonly head: { toBytes(): Uint8Array };
                  readonly requiredVersion?: number;
                  readonly requiredCapabilities?: readonly number[];
                }
              | undefined = halt ?? undefined;
            if (!stop) {
              const isSnapshotOrManifestUpgrade =
                (error instanceof LedgerError && error.code === 'upgrade-required') ||
                (error instanceof LedgerLogError &&
                  error.cause instanceof CliSnapshotReadError &&
                  error.cause.code === 'upgrade-required');
              if (isSnapshotOrManifestUpgrade) {
                const anchorHead = Bytes.recordHash(bytes(pairingAnchor.anchor.checkpointHash));
                if (Result.isSuccess(anchorHead)) {
                  const rawCause =
                    error instanceof LedgerLogError && error.cause instanceof CliSnapshotReadError
                      ? error.cause.cause
                      : error;
                  const detectedVersion =
                    rawCause &&
                    typeof rawCause === 'object' &&
                    'requiredVersion' in rawCause &&
                    typeof (rawCause as { requiredVersion?: unknown }).requiredVersion ===
                      'number' &&
                    Number.isSafeInteger(
                      (rawCause as { requiredVersion: number }).requiredVersion
                    ) &&
                    (rawCause as { requiredVersion: number }).requiredVersion >
                      SUPPORTED_SNAPSHOT_VERSION
                      ? (rawCause as { requiredVersion: number }).requiredVersion
                      : undefined;
                  const detectedCaps =
                    rawCause &&
                    typeof rawCause === 'object' &&
                    'requiredCapabilities' in rawCause &&
                    Array.isArray(
                      (rawCause as { requiredCapabilities?: unknown }).requiredCapabilities
                    )
                      ? (
                          rawCause as { requiredCapabilities: unknown[] }
                        ).requiredCapabilities.filter(
                          (item): item is number =>
                            typeof item === 'number' && Number.isSafeInteger(item) && item >= 0
                        )
                      : undefined;
                  stop = {
                    position: pairingAnchor.anchor.checkpointPosition,
                    head: anchorHead.success,
                    ...(detectedVersion !== undefined
                      ? { requiredVersion: detectedVersion }
                      : detectedCaps && detectedCaps.length > 0
                        ? { requiredCapabilities: detectedCaps }
                        : { requiredVersion: SUPPORTED_SNAPSHOT_VERSION + 1 }),
                  };
                }
              }
            }
            if (!stop) return Effect.fail(error);
            const finalStop = stop;
            return Effect.try({
              try: () => recordUpgradeRequiredStop(directory, binding.genesisHash, finalStop),
              catch: () => new Error('e2ee_upgrade_required'),
            }).pipe(
              Effect.andThen(
                Effect.sync(() => hooks.onUpgradeRequired?.()).pipe(Effect.ignoreCause)
              ),
              Effect.andThen(Effect.fail(new Error('e2ee_upgrade_required')))
            );
          };
          const suffixDbFile = join(
            directory,
            `pairing-suffix-${randomBytes(12).toString('hex')}.sqlite`
          );
          yield* Effect.addFinalizer(() =>
            Effect.tryPromise({
              try: async () => {
                for (const suffix of ['', '-wal', '-shm']) {
                  await unlink(suffixDbFile + suffix).catch(() => undefined);
                }
              },
              catch: () => undefined,
            }).pipe(Effect.ignoreCause)
          );
          const suffixDb = yield* Effect.acquireRelease(
            Effect.sync(() => {
              const connection = new DatabaseSync(suffixDbFile);
              connection.exec(
                'PRAGMA journal_mode=WAL; CREATE TABLE pages(seq INTEGER PRIMARY KEY AUTOINCREMENT, page_json TEXT NOT NULL)'
              );
              return connection;
            }),
            (connection) =>
              Effect.sync(() => {
                try {
                  connection.close();
                } catch {
                  undefined;
                }
              })
          );
          const insertPage = suffixDb.prepare('INSERT INTO pages(page_json) VALUES(?)');
          let candidateView: import('@lody/e2ee-core/protocol').LedgerView | undefined;
          let candidateAdmissionRecord: Uint8Array | null = null;
          let candidateAdmissionPosition: number | null = null;
          let firstGenesisPage: E2eeWorkspaceHistoryPage | undefined;
          let joinedOrigin:
            | Extract<Parameters<typeof makeCliE2eeRuntime>[0]['checkpointJoin'], object>['origin']
            | undefined;
          let joinedView: import('@lody/e2ee-core/protocol').LedgerView | undefined;
          const inspectAdmission = (rawRecords: readonly Uint8Array[], startPosition: number) => {
            if (candidateAdmissionRecord) return;
            for (let i = 0; i < rawRecords.length; i++) {
              const rec = rawRecords[i]!;
              const decoded = decodeRecord(rec);
              if (Result.isFailure(decoded)) continue;
              const body = decoded.success.body;
              if (
                body.type === 'ordinary' &&
                body.operation.type === 'admitDevice' &&
                body.operation.kind === 'machine' &&
                body.operation.machineId === pairingAnchor.expected.machineId &&
                hex(deviceIdOf(body.operation.keyBundle)) === pairingAnchor.material.deviceId
              ) {
                candidateAdmissionRecord = new Uint8Array(rec);
                candidateAdmissionPosition = startPosition + i;
                break;
              }
            }
          };
          preConfirmedReadStartedAt = authorityStamp();
          if (pairingAnchor.anchor.checkpointPosition > 0) {
            const joinSource = makeCliLedgerJoinSource({
              workspaceId: options.workspaceId,
              genesisHex: binding.genesisHash,
              credential,
              cloud: options.cloud,
              persistence: {
                directory,
                pairingSessionId: activePairing.pairingSessionId,
              },
              ...(options.signal ? { signal: options.signal } : {}),
            });
            const checkpointHash = yield* Effect.fromResult(
              Bytes.recordHash(bytes(pairingAnchor.anchor.checkpointHash))
            );
            const joined = yield* joinFromAnchor({
              kind: 'checkpoint',
              genesis,
              position: pairingAnchor.anchor.checkpointPosition,
              checkpointHash,
            }).pipe(
              Effect.provideService(LedgerJoinSource, joinSource),
              Effect.catch(recordUpgradeStop)
            );
            if (joined.origin.kind !== 'checkpoint') {
              return yield* Effect.fail(new Error('e2ee_binding_conflict'));
            }
            candidateView = joined.view;
            joinedOrigin = joined.origin;
            joinedView = joined.view;
          }
          let suffixCursor: string | undefined;
          let suffixCheckpoint: Parameters<CloudE2eePort['getHistory']>[0]['checkpoint'];
          do {
            const expectedNextIndex = candidateView ? candidateView.length : 0;
            const suffixPage = yield* Effect.tryPromise({
              try: () =>
                options.cloud.getHistory(
                  {
                    workspaceId: options.workspaceId,
                    credential,
                    ...(suffixCursor
                      ? { cursor: suffixCursor, checkpoint: suffixCheckpoint }
                      : {
                          fromIndex: expectedNextIndex,
                          limit: E2EE_HISTORY_MAX_PAGE_RECORDS,
                        }),
                  },
                  options.signal
                ),
              catch: (error) => (options.signal?.aborted ? options.signal.reason : error),
            });
            suffixCheckpoint ??= { ...suffixPage.checkpoint };
            if (
              suffixPage.workspaceId !== options.workspaceId ||
              suffixPage.genesisHash !== binding.genesisHash ||
              suffixPage.checkpoint.length !== suffixCheckpoint.length ||
              suffixPage.checkpoint.headHash !== suffixCheckpoint.headHash ||
              suffixPage.startIndex !== expectedNextIndex ||
              suffixPage.recordsHex.length > E2EE_HISTORY_MAX_PAGE_RECORDS ||
              expectedNextIndex + suffixPage.recordsHex.length > suffixCheckpoint.length
            ) {
              return yield* Effect.fail(new Error('e2ee_binding_conflict'));
            }
            if (suffixPage.nextCursor !== null && suffixPage.recordsHex.length === 0) {
              return yield* Effect.fail(new Error('e2ee_binding_conflict'));
            }
            if (suffixPage.recordsHex.length > 0) {
              const rawRecords = suffixPage.recordsHex.map(bytes);
              const tipHash = hashRecordBytes(rawRecords.at(-1)!);
              if (!candidateView) {
                if (hex(hashRecordBytes(rawRecords[0]!).toBytes()) !== binding.genesisHash) {
                  return yield* Effect.fail(new Error('e2ee_binding_conflict'));
                }
                candidateView = yield* verifyLedgerEffect({
                  anchor: genesis,
                  records: rawRecords,
                  checkpoint: {
                    length: rawRecords.length,
                    head: tipHash,
                  },
                }).pipe(Effect.catch(recordUpgradeStop));
                firstGenesisPage = suffixPage;
              } else {
                candidateView = yield* extendLedgerEffect(candidateView, rawRecords, {
                  length: candidateView.length + rawRecords.length,
                  head: tipHash,
                }).pipe(Effect.catch(recordUpgradeStop));
              }
              inspectAdmission(rawRecords, expectedNextIndex);
              insertPage.run(JSON.stringify(suffixPage));
            }
            suffixCursor = suffixPage.nextCursor ?? undefined;
          } while (suffixCursor);
          if (
            !suffixCheckpoint ||
            !candidateView ||
            candidateView.length !== suffixCheckpoint.length ||
            hex(candidateView.head.toBytes()) !== suffixCheckpoint.headHash
          ) {
            return yield* Effect.fail(new Error('e2ee_binding_conflict'));
          }
          const currentStops = yield* Effect.try({
            try: () => readUpgradeRequiredStops(directory, binding.genesisHash),
            catch: () => new Error('e2ee_upgrade_required'),
          });
          for (const stop of currentStops) {
            if (!canClearUpgradeStop(stop, candidateView, hasVerifiedTip, Bytes.recordHash)) {
              return yield* Effect.fail(new Error('e2ee_upgrade_required'));
            }
          }
          preConfirmedTip = yield* Effect.scoped(
            Effect.gen(function* () {
              const journal = yield* openMachinePairingJournal(directory);
              return yield* journal.confirm(pairingAnchor.expected, candidateView, {
                admissionRecord: candidateAdmissionRecord,
                position: candidateAdmissionPosition,
              });
            })
          );
          if (joinedOrigin && joinedView) {
            clearSnapshotSessionId = activePairing.pairingSessionId;
            checkpointJoin = {
              genesis,
              origin: joinedOrigin,
              view: joinedView,
            };
          } else {
            genesisRecord = yield* Effect.tryPromise({
              try: () => genesisRecordFor(directory, binding, async () => firstGenesisPage!),
              catch: (error) => (options.signal?.aborted ? options.signal.reason : error),
            });
          }
          tempSuffixDbPath = suffixDbFile;
          preConfirmedPairing = true;
        }
      }

      const hasRetainedGenesisFile = existsSync(
        join(directory, `genesis-${binding.genesisHash}.record`)
      );
      if (
        !checkpointJoin &&
        !genesisRecord &&
        (!hasCommittedRuntime || binding.genesisRecordHex || hasRetainedGenesisFile)
      ) {
        genesisRecord = yield* Effect.tryPromise({
          try: () =>
            genesisRecordFor(directory, binding, () =>
              options.cloud.getHistory(
                { workspaceId: options.workspaceId, credential, fromIndex: 0, limit: 1 },
                options.signal
              )
            ),
          catch: (error) => (options.signal?.aborted ? options.signal.reason : error),
        });
        if (hex(hashRecordBytes(genesisRecord).toBytes()) !== binding.genesisHash)
          throw new Error('e2ee_binding_conflict');
      }
      const readEpochGroup = options.cloud.readEpochGroup?.bind(options.cloud);
      const runtime = yield* makeCliE2eeRuntime({
        directory: runtimeDirectory,
        workspaceId: options.workspaceId,
        custody,
        device,
        ...(genesisRecord ? { genesisRecord } : {}),
        ...(checkpointJoin ? { checkpointJoin } : {}),
        ...(!genesisRecord && !checkpointJoin ? { genesisHash: genesis } : {}),
        onUpgradeRequired: () => {
          onNativeUpgradeHalt?.();
          hooks.onUpgradeRequired?.();
        },
        checkWorkspaceUpgradeHalt: () =>
          earliestUpgradeRequiredPosition(directory, binding.genesisHash),
        onVerifiedLedger: (
          view: import('@lody/e2ee-core/protocol').LedgerView,
          generation: number
        ) => {
          if (daemonLossProbeEnabled) {
            clientLossAuthority = { view, generation };
            daemonLossObserver.changed();
          }
          onVerifiedLedgerRetryHook?.();
        },
        mailbox: mailbox(options.cloud, options.workspaceId, credential, options.signal),
        staging: readEpochGroup
          ? {
              readGroup: (key) =>
                Effect.tryPromise({
                  try: () =>
                    readEpochGroup(
                      { workspaceId: options.workspaceId, credential, key },
                      options.signal
                    ),
                  catch: () =>
                    new BackendError({ service: 'EpochStagingStore', reason: 'unavailable' }),
                }).pipe(
                  Effect.flatMap((group) =>
                    group === null
                      ? Effect.succeed(null)
                      : Effect.fromResult(decodeEpochStagedGroup(group)).pipe(
                          Effect.mapError(
                            () =>
                              new BackendError({
                                service: 'EpochStagingStore',
                                reason: 'invalid-response',
                              })
                          )
                        )
                  )
                ),
            }
          : undefined,
      });
      if (tempSuffixDbPath) {
        const readDb = new DatabaseSync(tempSuffixDbPath, { readOnly: true });
        try {
          const selectBatch = readDb.prepare(
            'SELECT seq, page_json FROM pages WHERE seq > ? ORDER BY seq ASC LIMIT 32'
          );
          let lastSeq = 0;
          for (;;) {
            const rows = selectBatch.all(lastSeq) as Array<{ seq: number; page_json: string }>;
            if (rows.length === 0) break;
            for (const row of rows) {
              const suffixPage = JSON.parse(row.page_json) as E2eeWorkspaceHistoryPage;
              yield* runtime.ingest(suffixPage);
              lastSeq = row.seq;
            }
          }
        } finally {
          readDb.close();
        }
        for (const suffix of ['', '-wal', '-shm']) {
          yield* Effect.tryPromise({
            try: () => unlink(tempSuffixDbPath! + suffix),
            catch: () => undefined,
          }).pipe(Effect.ignoreCause);
        }
      }
      if (clearSnapshotSessionId) {
        const { clearPersistedSnapshotDownloads } = yield* Effect.promise(
          () => import('./join-source')
        );
        clearPersistedSnapshotDownloads(directory, clearSnapshotSessionId);
      }
      if (committedAdmissionCheck) {
        const { hasVerifiedTip } = yield* Effect.promise(() => import('@lody/e2ee-core/protocol'));
        const formalView = yield* runtime.verifiedViewForMaintenance();
        const admitHead = yield* Effect.fromResult(
          Bytes.recordHash(bytes(committedAdmissionCheck.hash))
        );
        const onChain = Result.getOrElse(
          hasVerifiedTip(formalView, {
            length: committedAdmissionCheck.position + 1,
            head: admitHead,
          }),
          () => false
        );
        if (!onChain) {
          return yield* Effect.fail(new Error('e2ee_binding_conflict'));
        }
      }
      const stopsAfterCommit = yield* Effect.try({
        try: () => readUpgradeRequiredStops(directory, binding.genesisHash),
        catch: () => new Error('e2ee_upgrade_required'),
      });
      const pinStopsAfterCommit = yield* runtime
        .pendingPinUpgradeStops()
        .pipe(Effect.mapError(() => new Error('e2ee_upgrade_required')));
      if (
        stopsAfterCommit.length > 0 ||
        pendingUpgradeStops.length > 0 ||
        pinStopsAfterCommit.length > 0
      ) {
        const { extendLedgerEffect, hasVerifiedTip } = yield* Effect.promise(
          () => import('@lody/e2ee-core/protocol')
        );
        const { upgradeHaltOf } = yield* Effect.promise(() => import('@lody/e2ee-core'));
        let formalView = yield* runtime.verifiedViewForMaintenance();
        const maxSupportedStopPos = [
          ...stopsAfterCommit
            .filter((stop) => isStopSupportedByClient(stop))
            .map((stop) => stop.position),
          ...pinStopsAfterCommit.map((stop) => stop.position),
        ].reduce((max, pos) => Math.max(max, pos), -1);
        const catchupDbFile = join(
          directory,
          `recovery-catchup-${randomBytes(12).toString('hex')}.sqlite`
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() =>
              Effect.tryPromise({
                try: async () => {
                  for (const suffix of ['', '-wal', '-shm']) {
                    await unlink(catchupDbFile + suffix).catch(() => undefined);
                  }
                },
                catch: () => undefined,
              }).pipe(Effect.ignoreCause)
            );
            const catchupDb = yield* Effect.acquireRelease(
              Effect.sync(() => {
                const connection = new DatabaseSync(catchupDbFile);
                connection.exec(
                  'PRAGMA journal_mode=WAL; CREATE TABLE pages(seq INTEGER PRIMARY KEY AUTOINCREMENT, page_json TEXT NOT NULL)'
                );
                return connection;
              }),
              (connection) =>
                Effect.sync(() => {
                  try {
                    connection.close();
                  } catch {
                    undefined;
                  }
                })
            );
            const insertCatchupPage = catchupDb.prepare('INSERT INTO pages(page_json) VALUES(?)');
            let catchupPageCount = 0;
            if (
              stopsAfterCommit.every((stop) => isStopSupportedByClient(stop)) &&
              maxSupportedStopPos >= formalView.length
            ) {
              let candidateView = formalView;
              let catchupCursor: string | undefined;
              let catchupCheckpoint: Parameters<CloudE2eePort['getHistory']>[0]['checkpoint'];
              do {
                const expectedNextIndex = candidateView.length;
                const nextPage = yield* Effect.tryPromise({
                  try: () =>
                    options.cloud.getHistory(
                      {
                        workspaceId: options.workspaceId,
                        credential,
                        ...(catchupCursor
                          ? { cursor: catchupCursor, checkpoint: catchupCheckpoint }
                          : {
                              fromIndex: expectedNextIndex,
                              limit: E2EE_HISTORY_MAX_PAGE_RECORDS,
                            }),
                      },
                      options.signal
                    ),
                  catch: () => new Error('e2ee_upgrade_required'),
                });
                catchupCheckpoint ??= { ...nextPage.checkpoint };
                if (
                  nextPage.workspaceId !== options.workspaceId ||
                  nextPage.genesisHash !== binding.genesisHash ||
                  nextPage.checkpoint.length !== catchupCheckpoint.length ||
                  nextPage.checkpoint.headHash !== catchupCheckpoint.headHash ||
                  nextPage.startIndex !== expectedNextIndex ||
                  nextPage.recordsHex.length > E2EE_HISTORY_MAX_PAGE_RECORDS ||
                  expectedNextIndex + nextPage.recordsHex.length > catchupCheckpoint.length ||
                  (nextPage.nextCursor !== null && nextPage.recordsHex.length === 0)
                ) {
                  return yield* Effect.fail(new Error('e2ee_upgrade_required'));
                }
                if (nextPage.recordsHex.length > 0) {
                  const rawRecords = nextPage.recordsHex.map(bytes);
                  candidateView = yield* extendLedgerEffect(candidateView, rawRecords, {
                    length: candidateView.length + rawRecords.length,
                    head: hashRecordBytes(rawRecords.at(-1)!),
                  }).pipe(
                    Effect.catch((error) => {
                      const halt = upgradeHaltOf(error);
                      if (!halt) return Effect.fail(new Error('e2ee_upgrade_required'));
                      return Effect.try({
                        try: () => recordUpgradeRequiredStop(directory, binding.genesisHash, halt),
                        catch: () => new Error('e2ee_upgrade_required'),
                      }).pipe(
                        Effect.andThen(
                          Effect.sync(() => hooks.onUpgradeRequired?.()).pipe(Effect.ignoreCause)
                        ),
                        Effect.andThen(Effect.fail(new Error('e2ee_upgrade_required')))
                      );
                    })
                  );
                  insertCatchupPage.run(JSON.stringify(nextPage));
                  catchupPageCount += 1;
                }
                catchupCursor = nextPage.nextCursor ?? undefined;
              } while (catchupCursor && candidateView.length <= maxSupportedStopPos);
              formalView = candidateView;
            }
            const verifyStopsAgainstView = (
              wsStops: readonly UpgradeRequiredStopEntry[],
              pStops: readonly { readonly position: number; readonly headHex: string }[],
              view: import('@lody/e2ee-core/protocol').LedgerView
            ) =>
              Effect.gen(function* () {
                for (const stop of wsStops) {
                  if (!canClearUpgradeStop(stop, view, hasVerifiedTip, Bytes.recordHash)) {
                    return yield* Effect.fail(new Error('e2ee_upgrade_required'));
                  }
                }
                for (const pinStop of pStops) {
                  const head = Bytes.recordHash(bytes(pinStop.headHex));
                  if (Result.isFailure(head)) {
                    return yield* Effect.fail(new Error('e2ee_upgrade_required'));
                  }
                  const verifiedPast = hasVerifiedTip(view, {
                    head: head.success,
                    length: pinStop.position + 1,
                  });
                  if (Result.isFailure(verifiedPast) || !verifiedPast.success) {
                    return yield* Effect.fail(new Error('e2ee_upgrade_required'));
                  }
                }
              });
            yield* verifyStopsAgainstView(stopsAfterCommit, pinStopsAfterCommit, formalView);
            const commitLockDb = yield* Effect.acquireRelease(
              Effect.try({
                try: () => {
                  const conn = openUpgradeHaltsDb(directory, true)!;
                  conn.exec('BEGIN IMMEDIATE');
                  return conn;
                },
                catch: () => new Error('e2ee_upgrade_required'),
              }),
              (conn) =>
                Effect.sync(() => {
                  try {
                    conn.exec('ROLLBACK');
                  } catch {
                    undefined;
                  }
                  try {
                    conn.close();
                  } catch {
                    undefined;
                  }
                })
            );
            const preCommitWorkspaceStops = yield* Effect.try({
              try: () => {
                const rows = commitLockDb
                  .prepare(
                    'SELECT genesis_hash, position, head_hash, required_version, required_capabilities FROM upgrade_halts WHERE genesis_hash=? ORDER BY position ASC, required_version ASC'
                  )
                  .all(binding.genesisHash) as Array<{
                  genesis_hash?: unknown;
                  position?: unknown;
                  head_hash?: unknown;
                  required_version?: unknown;
                  required_capabilities?: unknown;
                }>;
                return rows.map((row): UpgradeRequiredStopEntry => {
                  if (
                    typeof row.genesis_hash !== 'string' ||
                    typeof row.position !== 'number' ||
                    !Number.isSafeInteger(row.position) ||
                    row.position < 0 ||
                    typeof row.head_hash !== 'string' ||
                    !/^[0-9a-f]{64}$/.test(row.head_hash) ||
                    typeof row.required_version !== 'number' ||
                    !Number.isSafeInteger(row.required_version) ||
                    row.required_version < 0
                  ) {
                    throw new Error('e2ee_upgrade_required');
                  }
                  return {
                    genesisHash: row.genesis_hash,
                    position: row.position,
                    headHash: row.head_hash,
                    requiredVersion: row.required_version,
                    requiredCapabilities: decodeCapabilities(row.required_capabilities ?? ''),
                  };
                });
              },
              catch: () => new Error('e2ee_upgrade_required'),
            });
            const preCommitPinStops = yield* runtime
              .pendingPinUpgradeStops()
              .pipe(Effect.mapError(() => new Error('e2ee_upgrade_required')));
            yield* verifyStopsAgainstView(preCommitWorkspaceStops, preCommitPinStops, formalView);
            if (catchupPageCount > 0) {
              const readCatchupPages = function* (): Generator<E2eeWorkspaceHistoryPage> {
                for (const row of catchupDb
                  .prepare('SELECT page_json FROM pages ORDER BY seq ASC')
                  .iterate() as Iterable<{ page_json: string }>) {
                  yield JSON.parse(row.page_json) as E2eeWorkspaceHistoryPage;
                }
              };
              yield* runtime
                .commitVerifiedRecoveryPages(readCatchupPages)
                .pipe(Effect.mapError(() => new Error('e2ee_upgrade_required')));
            } else if (preCommitPinStops.length > 0) {
              yield* runtime
                .reconcilePinUpgradeStops()
                .pipe(Effect.mapError(() => new Error('e2ee_upgrade_required')));
            }
            yield* Effect.try({
              try: () => {
                const del = commitLockDb.prepare(
                  'DELETE FROM upgrade_halts WHERE genesis_hash=? AND position=? AND head_hash=? AND required_version=? AND required_capabilities=?'
                );
                for (const stop of preCommitWorkspaceStops) {
                  del.run(
                    stop.genesisHash,
                    stop.position,
                    stop.headHash,
                    stop.requiredVersion,
                    encodeCapabilities(stop.requiredCapabilities)
                  );
                }
                commitLockDb.exec('COMMIT');
              },
              catch: () => new Error('e2ee_upgrade_required'),
            });
          })
        );
        const recheckedStops = yield* Effect.try({
          try: () => readUpgradeRequiredStops(directory, binding.genesisHash),
          catch: () => new Error('e2ee_upgrade_required'),
        });
        const recheckedPinStops = yield* runtime
          .pendingPinUpgradeStops()
          .pipe(Effect.mapError(() => new Error('e2ee_upgrade_required')));
        if (recheckedStops.length > 0 || recheckedPinStops.length > 0) {
          return yield* Effect.fail(new Error('e2ee_upgrade_required'));
        }
      }
      let sharing: Effect.Success<ReturnType<typeof makeLazyMachineSharingHost>> | undefined;
      const sharingRemote = options.cloud.machineSharing
        ? sharingRemoteFromTransport(options.cloud.machineSharing)
        : undefined;
      const forkJournal = lazyExecutionJournal(
        join(
          repositoryDirectory(directory, binding.genesisHash, hex(device.publicKey.toBytes())),
          'fork-claims.sqlite'
        ),
        Date.now
      );
      const executionAuthorization = yield* makeCliE2eeExecutionAuthorization({
        workspaceId: options.workspaceId,
        credential,
        cloud: options.cloud,
        forkJournal,
        onUnknownLedgerClaim: () => onUnknownClaimHook?.(),
        backfillBeforeAnchor: makeSegmentedBeforeAnchorBackfill({
          workspaceId: options.workspaceId,
          genesisHex: binding.genesisHash,
          credential,
          getHistory: (input, signal) => options.cloud.getHistory(input, signal),
          ledger: () => runtime.executionLedger(),
          forkJournal,
          signal: options.signal,
        }),
        sessionSharing: (requester, sessionId, sessionOwnerUserId) =>
          Effect.gen(function* () {
            const state = (yield* runtime.executionLedger()).inspectState();
            const signer = deviceByTransportKey(state, requester);
            const member = signer && state.members.get(hex(signer.membershipId.toBytes()));
            const account = member && accountIdFromUserId(member.userId);
            if (account && Result.isSuccess(account) && account.success === sessionOwnerUserId)
              return { allowed: true, isCurrent: () => true };
            const machine = deviceByTransportKey(state, device.publicKey);
            if (!sharingRemote || !sharing || machine?.kind !== 'machine' || !machine.machineId)
              return { allowed: false, isCurrent: () => false };
            const { view, isCurrent } = yield* sharing.readSessionAccess(
              machine.machineId,
              sharingRemote
            );
            return {
              isCurrent,
              allowed:
                !view.removed &&
                !view.unavailable &&
                view.sessions.some(
                  (row) =>
                    row.sessionId === sessionId &&
                    (row.audience === 'team' ||
                      (account &&
                        Result.isSuccess(account) &&
                        row.audience.userId === account.success))
                ),
            };
          }),
        onCredentialFailure: (cause) => credentialFailureHandler(cause),
        runtime,
        sharing: sharingRemote
          ? (requester, localProjectId) =>
              Effect.gen(function* () {
                const state = (yield* runtime.executionLedger()).inspectState();
                const machine = deviceByTransportKey(state, device.publicKey);
                if (!sharing || machine?.kind !== 'machine' || !machine.machineId)
                  return { allowed: false };
                return yield* sharing.authorize(
                  machine.machineId,
                  requester,
                  localProjectId,
                  sharingRemote
                );
              })
          : undefined,
      });
      sharing = yield* makeLazyMachineSharingHost({
        store: openSqliteMachineSharingStore(
          join(directory, 'runtime', hex(device.publicKey.toBytes()), 'machine-sharing.sqlite')
        ),
        workspaceId: options.workspaceId,
        genesisHash: binding.genesisHash,
        signer: device.ledgerSigner,
        ledger: () => runtime.executionLedger(),
        admissionHistory: runtime.sharingAdmissionHistory,
        readEpochKey: runtime.readSharingEpochKey,
        credential,
        refreshLedger: () => executionAuthorization.refreshLedger,
      });
      return {
        sharing,
        sharingRemote,
        runtime,
        executionAuthorization,
        credential,
        custody,
        signingPublicKey: hex(device.publicKey.toBytes()),
        preConfirmedPairing,
        preConfirmedTip,
        preConfirmedReadStartedAt,
      };
    })
  ).catch(async (error) => {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    throw error;
  });
  const initialStatus = await run(opened.runtime.status());
  let lastKnownMembershipId: string | null = initialStatus.membershipId;
  const tokensInUse = new Set<
    Awaited<Effect.Success<ReturnType<NonNullable<CloudE2eePort['createContentTokenProvider']>>>>
  >();
  const epochTransition = createWorkspaceEpochTransitionLegacy({
    ...initialStatus,
    epoch: initialStatus.writeEpoch ?? initialStatus.epoch,
    // Select the epoch a slow key install finished, through a fresh verified read.
    onLateInstallation: () => void refreshInBackground(false),
  });
  epochTransition.observe(initialStatus);
  let ledgerBlocked = false;
  let pairingConfirmedTip: { readonly length: number; readonly headHash: string } | null = null;
  let pairingFailure: unknown;
  let ledgerRetryAttempts = 0;
  let ledgerRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshRetryAttempts = 0;
  let refreshRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let authorityCheckTimer: ReturnType<typeof setInterval> | undefined;
  let authorityCheckWakeTimer: ReturnType<typeof setTimeout> | undefined;
  let authorityCheckRequested = false;
  let authorityCheckInFlight: Promise<void> | undefined;
  let closed = false;
  let refresh: Promise<void> | undefined;
  let pending = false;
  let closeReceipt: Promise<void> | undefined;
  let resolvedBucket: string | undefined;
  const bindings = new Map<
    string,
    Promise<Effect.Success<ReturnType<typeof opened.runtime.binding>>>
  >();
  // Waiting encrypted turns recheck on these events; their timer is only a fallback.
  // A room ID names one document's new frame; none means a confirmed ledger read.
  const evidenceListeners = new Set<(roomId?: string) => void>();
  const pendingEvidence = new Set<string | undefined>();
  let evidenceTimer: ReturnType<typeof setImmediate> | undefined;
  const notifyExecutionEvidence = (roomId?: string) => {
    if (closed || evidenceListeners.size === 0) return;
    pendingEvidence.add(roomId);
    // After the current import completes, and once per batch of frames.
    evidenceTimer ??= setImmediate(() => {
      evidenceTimer = undefined;
      const rooms = [...pendingEvidence];
      pendingEvidence.clear();
      const all = rooms.includes(undefined);
      for (const listener of [...evidenceListeners]) {
        try {
          if (all) listener();
          else for (const room of rooms) listener(room);
        } catch {
          /* A subscriber fault cannot break decryption or the ledger refresh. */
        }
      }
    });
  };
  const rpc = makeE2eeRpcNative({
    workspaceId: options.workspaceId,
    requesterDevice: opened.signingPublicKey,
    authorizeTarget: (machineId) =>
      opened.sharingRemote
        ? opened.sharing
            .authorize(machineId, opened.signingPublicKey, undefined, opened.sharingRemote)
            .pipe(Effect.map((result) => result.allowed || result.reason === 'policy-unavailable'))
        : Effect.succeed(true),
    originals: new E2eeRpcOriginals(
      join(
        repositoryDirectory(directory, binding.genesisHash, opened.signingPublicKey),
        'rpc-originals.sqlite'
      )
    ),
    ledger: () => opened.runtime.executionLedger(),
    signIntent: (request) => opened.runtime.signExecutionIntent(request),
    binding: (resource) => opened.runtime.realtimeBinding(resource),
  });
  const rpcJournal = lazyExecutionJournal(
    join(
      repositoryDirectory(directory, binding.genesisHash, opened.signingPublicKey),
      'rpc-receipts.sqlite'
    ),
    Date.now
  );
  await run(Effect.addFinalizer(() => rpc.close().pipe(Effect.orDie)));
  // Realtime dispatch, the durable execution origin and feature requests reopen frames.
  const catchUpLedger = makeLedgerCatchUp({
    genesis: binding.genesisHash,
    resource: e2eeRpcResource,
    ledger: () => opened.runtime.executionLedger(),
    catchUp: async () => {
      // An older round may finish after an independent authority read advances
      // the ledger. Join it without extending it, then receive the current key
      // through the same refresh owner if it is still missing. Never reset retries.
      await (refresh ?? refreshInBackground(false));
      if (closed) return;
      const status = await run(opened.runtime.status());
      if (!closed && !status.hasCurrentKey) await refreshInBackground(false);
    },
    // Two epoch integers and an outcome only; never the frame or its plaintext.
    observe: (event) => getLogger('e2ee').warn('[e2ee] rpc request epoch rejected', event),
  });
  const dispatchNative = withLedgerCatchUp(rpc, catchUpLedger);
  const contentCatchUp = makeContentLedgerCatchUp({
    isClosed: () => closed,
    keyPending: (epoch, unknownAuthority) =>
      run(opened.runtime.keyPending(epoch, unknownAuthority)),
    catchUp: async () => {
      // Join an older round without extending it; if that round left the current
      // key missing, run at most one follow-up inside this spaced reception.
      const joined = Boolean(refresh);
      await (refresh ?? refreshInBackground(false));
      if (closed) return;
      if (joined && !(await run(opened.runtime.status())).hasCurrentKey)
        await refreshInBackground(false);
    },
  });
  let rpcFiber: Fiber.Fiber<never, unknown> | undefined;
  let irohFiber: Fiber.Fiber<never, unknown> | undefined;
  type FeatureCall = { input: E2eeFeatureInput };
  let featureChannel:
    | Promise<{
        send: (
          prepared: E2eePreparedDispatch,
          call: FeatureCall,
          timeoutMs: number
        ) => Effect.Effect<LocalMachineRpcResponse | null, unknown>;
      }>
    | undefined;
  const openFeatureChannel = () => {
    const started = (featureChannel ??= run(
      Effect.gen(function* () {
        const channelScope = yield* Scope.fork(yield* Effect.scope);
        return yield* Effect.gen(function* () {
          const client = yield* openRpcStreamsClient();
          return yield* makeEncryptedStreamsChannel<FeatureCall, LocalMachineRpcResponse>({
            workspaceId: options.workspaceId,
            requesterDevice: opened.signingPublicKey,
            client,
            acceptResponse: async (_prepared, call, frame) =>
              (await run(dispatchNative.acceptFeatureResponse(call.input, frame))) ?? undefined,
            admit: async () => {
              if ((await run(opened.runtime.upgradeRequired())) !== null)
                throw new Error('e2ee_upgrade_required');
            },
          });
        }).pipe(
          Scope.provide(channelScope),
          Effect.onError((cause) => Scope.close(channelScope, Exit.failCause(cause)))
        );
      })
    ));
    started.catch(() => {
      if (featureChannel === started) featureChannel = undefined;
    });
    return started;
  };
  const stopRpc = () =>
    run(
      Effect.all(
        [rpcFiber, irohFiber].flatMap((fiber) => (fiber ? [Fiber.interrupt(fiber)] : [])),
        {
          concurrency: 'unbounded',
          discard: true,
        }
      )
    );
  const content: WorkspaceStreamsContent = {
    mode: 'protected',
    namespace: encryptedWorkspaceNamespace(binding.genesisHash),
    snapshotUpload: {
      // SDK schedules only after local writes, suppresses a competing writer
      // until maxBytesSinceRemoteSnapshot, and checks the remote snapshot before exporting a new one.
      canUpload: () => !closed && !ledgerBlocked,
      debounceMs: 30_000,
      minBytesSinceRemoteSnapshot: 1024 * 1024,
      maxBytesSinceRemoteSnapshot: 4 * 1024 * 1024,
    },
    resolve: encryptedWorkspaceResolver(options.workspaceId, (room) => {
      const descriptor = encryptedWorkspaceRoom(options.workspaceId, room);
      const protectedProvider = epochTransition.provider((writeEpoch) => {
        const getForEpoch = () => {
          const key = `${descriptor.resource}:${writeEpoch}`;
          let value = bindings.get(key);
          if (!value) {
            value = run(opened.runtime.binding(descriptor.resource, descriptor.model, writeEpoch));
            bindings.set(key, value);
            value.catch(() => {
              if (bindings.get(key) === value) bindings.delete(key);
            });
          }
          return value;
        };
        return {
          maxSealOverheadBytes: 4096,
          seal: async (input) => run((await getForEpoch()).seal(input)),
          open: async (input) => {
            const originalFrame = {
              ...input,
              context: { ...input.context },
              sealed: Uint8Array.from(input.sealed),
              header: Uint8Array.from(input.header),
              additionalData: Uint8Array.from(input.additionalData),
            };
            const result = await contentCatchUp.openWithCatchUp(
              descriptor.model,
              originalFrame,
              async () => run((await getForEpoch()).openAuthenticated(originalFrame))
            );
            if (
              descriptor.model === 'loro' &&
              descriptor.resource.startsWith('doc:') &&
              (isSessionDocRoomId(descriptor.resource.slice(4)) ||
                getScheduleIdFromRoomId(descriptor.resource.slice(4))) &&
              originalFrame.context.kind === 'update_batch'
            ) {
              // A remote change to a session or schedule may carry a waiting input.
              notifyExecutionEvidence(descriptor.resource.slice(4));
            }
            return result.plaintext;
          },
        } satisfies PayloadProtectionProvider;
      });
      return {
        ...protectedProvider,
        seal: async (input) => {
          // A seal runs inside the SDK save queue. Request recovery without
          // awaiting it here: the queue must exit before any refresh can finish.
          if (ledgerBlocked) {
            retryLedger();
            throw new Error('e2ee_invalid_ledger');
          }
          return protectedProvider.seal(input);
        },
      };
    }),
  };
  const createTokenProvider = (rpcOnly?: true) =>
    Effect.gen(function* () {
      if (closed) throw new Error('e2ee_closed');
      if (!options.cloud.createContentTokenProvider) throw new Error('e2ee_content_unavailable');
      const provider = yield* options.cloud.createContentTokenProvider({
        workspaceId: options.workspaceId,
        credential: opened.credential,
        ...(rpcOnly ? { rpcOnly } : {}),
      });
      const latchBucket = () => {
        const next = provider.getBucketId();
        if (next) resolvedBucket = next;
      };
      latchBucket();
      const observe =
        (auth: LoroStreamsTokenAuth): LoroStreamsTokenAuth =>
        (context) =>
          auth(context).pipe(
            Effect.tap(() => Effect.sync(latchBucket)),
            Effect.tapCause((cause) =>
              Effect.sync(() => {
                for (const reason of cause.reasons) {
                  if (reason._tag === 'Fail') credentialFailureHandler(reason.error);
                  if (reason._tag === 'Die') credentialFailureHandler(reason.defect);
                }
              })
            )
          );
      const observed = {
        ...provider,
        getToken: observe(provider.getToken),
        createAuthCallback: () => observe(provider.createAuthCallback()),
      };
      tokensInUse.add(observed);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          tokensInUse.delete(observed);
        })
      );
      return observed;
    });
  const openRpcStreamsClient = (signal?: AbortSignal) =>
    Effect.gen(function* () {
      const provider = yield* createTokenProvider(true);
      const authCallback = provider.createAuthCallback();
      yield* authCallback();
      const bucketId = provider.getBucketId();
      const gatewayBaseUrl = provider.getGatewayBaseUrl();
      if (!bucketId || bucketId === 'lody' || !gatewayBaseUrl)
        return yield* Effect.fail(new Error('e2ee_content_configuration'));
      const webSocketEnabled = resolveCliLoroStreamsWebSocketEnabled(
        undefined,
        process.env.LODY_LORO_STREAMS_WS_ENABLED
      );
      return createLoroStreamsJsonStreamClient({
        bucketId,
        getBaseUrl: provider.getGatewayBaseUrl,
        getToken: () => Effect.runPromise(provider.getToken()),
        auth: (context) => Effect.runPromise(authCallback(context)),
        ...loroStreamsWebSocketOptions(
          webSocketEnabled,
          gatewayBaseUrl,
          `${options.workspaceId}:e2ee-rpc:${opened.signingPublicKey}`,
          createPresenceWebSocketAuthLegacy(authCallback)
        ),
        ...(signal
          ? {
              fetchImpl: (url: string, init?: RequestInit) => {
                let isWsProbe = false;
                try {
                  isWsProbe = /\/ds\/ws$/u.test(new URL(url).pathname);
                } catch {
                  isWsProbe = false;
                }
                return fetch(url, {
                  ...init,
                  ...(isWsProbe
                    ? {}
                    : { signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal }),
                });
              },
            }
          : {}),
      });
    });
  const tokens: CloudStreamsTokenPort = {
    createTokenProvider: () => createTokenProvider(),
    // E2EE never attaches the old Machine RPC or presence token consumers.
    createTokenProviderLegacy: () => {
      throw new Error('e2ee_plaintext_channel_disabled');
    },
  };
  /** This machine's writer in the native engine keyring (K1: bound to this connection). */
  const nativeWriter = `machine:${opened.signingPublicKey}`;
  let nativeEngine:
    | {
        handle: NativeEncryptedWorkspace;
        dataDir: string;
        client: RepoClient;
        workspaceId: string;
        writer: string;
      }
    | undefined;
  let inFlightNativeEngine:
    | {
        handle: NativeEncryptedWorkspace;
        dataDir: string;
        client: RepoClient;
        workspaceId: string;
        writer: string;
      }
    | undefined;
  let nativeEngineHaltPending = false;
  let nativeHaltRetryTimer: ReturnType<typeof setTimeout> | undefined;
  const clearNativeHaltRetry = () => {
    if (nativeHaltRetryTimer !== undefined) {
      clearTimeout(nativeHaltRetryTimer);
      nativeHaltRetryTimer = undefined;
    }
  };
  const scheduleNativeHaltRetry = () => {
    if (closed || nativeHaltRetryTimer !== undefined) return;
    nativeHaltRetryTimer = setTimeout(() => {
      nativeHaltRetryTimer = undefined;
      if (!closed && opened.runtime.hasExternalUpgradeHalt()) {
        enforceNativeHalt();
      }
    }, 1_000);
    nativeHaltRetryTimer.unref?.();
  };
  const enforceNativeHalt = () => {
    clearNativeHaltRetry();
    if (closed) return;
    const currentEngine = nativeEngine ?? inFlightNativeEngine;
    if (!currentEngine) return;
    const handle = currentEngine.handle;
    nativeEngineHaltPending = true;
    void handle.haltSealing().then(
      () => {
        if ((nativeEngine ?? inFlightNativeEngine)?.handle === handle) {
          nativeEngineHaltPending = false;
        }
      },
      (cause) => {
        getLogger('e2ee').warn('[e2ee] native engine haltSealing failed; retrying', { cause });
        if (closed) {
          handOffPendingHaltHandle(
            currentEngine.client,
            currentEngine.workspaceId,
            currentEngine.writer,
            handle
          );
        } else {
          scheduleNativeHaltRetry();
        }
      }
    );
  };
  onNativeUpgradeHalt = enforceNativeHalt;
  /**
   * Native engine mode (specs/native-engine-cloud-e2ee.md, phase 1): the engine
   * seals and opens this workspace's rooms with keys this verified runtime installs.
   * Called once by the document owner after this workspace opened (admission done).
   */
  const attachNativeEngine = async (client: RepoClient, dataDir: string) => {
    if (closed) throw new Error('e2ee_closed');
    if (opened.runtime.hasExternalUpgradeHalt()) throw new Error('e2ee_upgrade_required');
    if (nativeEngine) throw new Error('e2ee_native_engine_attached');
    const { Bytes } = await import('@lody/e2ee-core/protocol');
    const genesis = Result.getOrThrow(Bytes.genesisHash(bytes(binding.genesisHash)));
    const key = Result.getOrThrow(Bytes.signingPublicKey(bytes(opened.signingPublicKey)));
    const ws = options.workspaceId;
    const call =
      (operation: string, request: () => Promise<unknown>) =>
      (): Effect.Effect<void, EngineKeyringSinkError> =>
        Effect.tryPromise({
          try: request,
          catch: (cause) => new EngineKeyringSinkError({ operation, cause }),
        }).pipe(Effect.asVoid);
    const sink: EngineKeyringSink['Service'] = {
      configure: (value) =>
        call('configure', () => client.keyringConfigure(ws, value, { contentVersion: 1 }))(),
      admit: (devices) => call('admit', () => client.keyringAdmitDevices(ws, devices))(),
      installEpoch: (epoch, value) =>
        call('installEpoch', () => client.keyringInstallEpoch(ws, epoch, value))(),
      setSealEpoch: (epoch) => call('setSealEpoch', () => client.keyringSetSealEpoch(ws, epoch))(),
      installSigner: () =>
        opened.custody
          .withEngineDeviceKey(genesis, key, ({ deviceId, signingKey }) =>
            client.keyringSetDeviceSigner(ws, nativeWriter, deviceId, signingKey)
          )
          .pipe(
            Effect.asVoid,
            Effect.mapError(
              (cause) => new EngineKeyringSinkError({ operation: 'installSigner', cause })
            )
          ),
      holdSealing: call('holdSealing', () => client.keyringHoldSealing(ws, nativeWriter)),
      releaseSealing: call('releaseSealing', () => client.keyringReleaseSealing(ws, nativeWriter)),
    };
    const attached = await attachNativeEncryptedWorkspace({
      client,
      workspaceId: ws,
      genesisHash: binding.genesisHash,
      writer: nativeWriter,
      contentToken: async (rejectedToken) => {
        try {
          return await options.cloud.getContentToken({
            workspaceId: ws,
            credential: opened.credential,
            ...(rejectedToken ? { rejectedToken } : {}),
          });
        } catch (cause) {
          credentialFailureHandler(cause);
          throw cause;
        }
      },
      syncKeyring: async () => {
        const result = await run(opened.runtime.syncEngineKeyring(sink));
        if (!closed && !opened.runtime.hasExternalUpgradeHalt()) {
          cancelPendingHaltForIdentity(client, ws, nativeWriter);
        }
        return result;
      },
      pendingWipe: nativePendingWipeMarker(dataDir, ws),
      identities: nativeLocalIdentities(dataDir, ws),
      onOpenPending: () => contentCatchUp.pending(),
      ...(options.machineId ? { machineId: options.machineId } : {}),
      webSocket: isNativeLoroStreamsWebSocketEnabled(process.env.LODY_LORO_STREAMS_WS_ENABLED),
      isHalted: () => opened.runtime.hasExternalUpgradeHalt(),
      onHandleCreated: (handle) => {
        inFlightNativeEngine = { handle, dataDir, client, workspaceId: ws, writer: nativeWriter };
      },
    }).finally(() => {
      inFlightNativeEngine = undefined;
    });
    if (closed) {
      if (opened.runtime.hasExternalUpgradeHalt()) {
        try {
          await attached.haltSealing();
          attached.close();
        } catch (cause) {
          getLogger('e2ee').warn('[e2ee] native engine haltSealing failed during close; retrying', {
            cause,
          });
          handOffPendingHaltHandle(client, ws, nativeWriter, attached);
        }
      } else {
        attached.close();
      }
      throw new Error('e2ee_closed');
    }
    if (opened.runtime.hasExternalUpgradeHalt()) {
      try {
        await attached.haltSealing();
        attached.close();
      } catch (cause) {
        getLogger('e2ee').warn('[e2ee] native engine haltSealing failed during attach; retrying', {
          cause,
        });
        handOffPendingHaltHandle(client, ws, nativeWriter, attached);
      }
      throw new Error('e2ee_upgrade_required');
    }
    cancelPendingHaltForIdentity(client, ws, nativeWriter);
    nativeEngine = { handle: attached, dataDir, client, workspaceId: ws, writer: nativeWriter };
  };
  let memberRemoved = false;
  let deviceRevoked = false;
  let removalReceipt: Promise<void> | undefined;
  let removalRecorded: Promise<boolean> | undefined;
  const isClosed = () => closed;
  const confirmPairing = async (
    intent: PairingIntent
  ): Promise<{ readonly length: number; readonly headHash: string }> =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const journal = yield* openMachinePairingJournal(directory);
          const retained = yield* journal.retained(intent.pairingSessionId);
          if (
            retained.expected.accountId !== options.accountId ||
            retained.expected.workspaceId !== options.workspaceId ||
            retained.expected.genesisHash !== options.genesisHash ||
            retained.expected.approverDeviceId !== intent.approverDeviceId ||
            (intent.approverSigningPublicKey !== undefined &&
              retained.expected.approverSigningPublicKey !== intent.approverSigningPublicKey) ||
            (intent.checkpointPosition !== undefined &&
              retained.expected.checkpointPosition !== intent.checkpointPosition) ||
            (intent.checkpointHash !== undefined &&
              retained.expected.checkpointHash !== intent.checkpointHash) ||
            retained.material.deviceId !== intent.deviceId
          )
            return yield* Effect.fail(new Error('e2ee_binding_conflict'));
          if (retained.admissionPosition !== null) {
            const single = yield* opened.runtime.pairingEvidenceAt(retained.admissionPosition);
            return yield* journal.confirm(retained.expected, single.view, {
              admissionRecord: single.admissionRecord,
              position: single.position,
            });
          }
          const found = yield* opened.runtime.findAdmissionRecord(
            retained.expected.machineId,
            retained.material.deviceId
          );
          return yield* journal.confirm(retained.expected, found.view, {
            admissionRecord: found.admissionRecord,
            position: found.position,
          });
        })
      )
    );
  const clearLedgerRetry = () => {
    if (ledgerRetryTimer !== undefined) clearTimeout(ledgerRetryTimer);
    ledgerRetryTimer = undefined;
  };
  const clearRefreshRetry = () => {
    if (refreshRetryTimer !== undefined) clearTimeout(refreshRetryTimer);
    refreshRetryTimer = undefined;
  };
  // A failed ledger read keeps retrying while the workspace is open: waiting inputs
  // depend on it. Doubling from one second, never longer than five minutes apart
  // (owner decision 2026-11-10); success resets the backoff.
  const backgroundRetryDelay = (attempt: number, firstMs: number) =>
    Math.min(firstMs * 2 ** Math.min(attempt, 16), BACKGROUND_RETRY_MAX_MS);
  const scheduleRefreshRetry = () => {
    if (closed || refreshRetryTimer !== undefined) return;
    refreshRetryTimer = setTimeout(
      () => {
        refreshRetryTimer = undefined;
        void refreshInBackground(false);
      },
      backgroundRetryDelay(refreshRetryAttempts, 1_000)
    );
    refreshRetryAttempts++;
    refreshRetryTimer.unref?.();
  };
  const clearAuthorityCheck = () => {
    if (authorityCheckTimer !== undefined) clearInterval(authorityCheckTimer);
    authorityCheckTimer = undefined;
    if (authorityCheckWakeTimer !== undefined) clearTimeout(authorityCheckWakeTimer);
    authorityCheckWakeTimer = undefined;
    authorityCheckRequested = false;
  };
  const retryLedger = (): void => {
    if (closed || !ledgerBlocked || refresh) return;
    clearLedgerRetry();
    ledgerRetryAttempts++;
    void refreshInBackground(false);
  };
  const scheduleLedgerRetry = () => {
    if (closed || !ledgerBlocked || ledgerRetryTimer !== undefined) return;
    ledgerRetryTimer = setTimeout(
      () => {
        ledgerRetryTimer = undefined;
        retryLedger();
      },
      backgroundRetryDelay(ledgerRetryAttempts, 250)
    );
    ledgerRetryTimer.unref?.();
  };
  const startMemberRemoval = (reason: 'member-removed' | 'device-revoked' = 'member-removed') => {
    if (removalReceipt) return;
    memberRemoved = reason === 'member-removed';
    deviceRevoked = reason === 'device-revoked';
    closed = true;
    opened.executionAuthorization.invalidate();
    opened.sharing.stop();
    ledgerBlocked = true;
    clearLedgerRetry();
    clearRefreshRetry();
    clearAuthorityCheck();
    clearNativeHaltRetry();
    contentCatchUp.close();
    removalRecorded = (async (): Promise<boolean> => {
      if (!memberRemoved && !deviceRevoked) return false;
      const removedStatus = memberRemoved ? await run(opened.runtime.status()) : undefined;
      return await Effect.runPromise(
        Effect.scoped(
          recordRemovalReceipt({
            directory,
            genesisHash: options.genesisHash,
            signingPublicKey: opened.signingPublicKey,
            credential: opened.credential,
            custody: opened.custody,
            kind: memberRemoved ? 'member-removed' : 'device-revoked',
            knownMembershipId: removedStatus?.membershipId ?? lastKnownMembershipId,
          })
        )
      );
    })();
    removalReceipt = (async () => {
      /** Recording or draining failed: nothing is erased. */
      const failures: unknown[] = [];
      /** The engine failed (host down, drop busy): the marker finishes it later. */
      const nativeFailures: unknown[] = [];
      const native = nativeEngine;
      const retired = deviceRevoked
        ? native?.handle.retireWriter().catch((cause: unknown) => {
            nativeFailures.push(cause);
          })
        : undefined;
      let recorded = false;
      try {
        recorded = await removalRecorded;
      } catch (cause) {
        failures.push(cause);
      }
      if (recorded && memberRemoved && native)
        await nativePendingWipeMarker(native.dataDir, options.workspaceId)
          .write()
          .catch((cause: unknown) => nativeFailures.push(cause));
      await retired;
      /** Owner decision A: the last current identity of this installation wipes. */
      let wipeRevoked = false;
      if (recorded && deviceRevoked && native) {
        const { deviceByTransportKey } = await import('@lody/e2ee-core/protocol');
        const stillCurrent = async (writers: readonly string[]) => {
          const state = (await run(opened.runtime.executionLedger())).inspectState();
          return writers.some((writer) => {
            const key = nativeWriterSigningKey(writer);
            const device =
              state.devices.get(key as import('@lody/e2ee-core/protocol').DeviceIdHex) ??
              deviceByTransportKey(state, key);
            return !!device && state.members.has(hex(device.membershipId.toBytes()));
          });
        };
        wipeRevoked = await native.handle.decideRevocation(stillCurrent).catch((cause) => {
          nativeFailures.push(cause);
          return false;
        });
        if (wipeRevoked)
          await nativePendingWipeMarker(native.dataDir, options.workspaceId)
            .write()
            .catch((cause: unknown) => nativeFailures.push(cause));
      }
      try {
        // Even a local persistence failure must stop the execution owner.
        await hooks.onRemoved?.(reason, recorded);
      } catch (cause) {
        if (!failures.includes(cause)) failures.push(cause);
      }
      try {
        await close();
      } catch (cause) {
        if (!failures.includes(cause)) failures.push(cause);
      }
      if (failures.length === 0 && deviceRevoked && recorded) {
        try {
          await wipeRevokedRoost(directory, {
            kind: 'device-revoked',
            genesisHash: options.genesisHash,
            signingPublicKey: opened.signingPublicKey,
          });
        } catch (cause) {
          failures.push(cause);
        }
      }
      if (failures.length === 0 && deviceRevoked) {
        try {
          await eraseIdentityPluginCustody(
            join(
              repositoryDirectory(directory, binding.genesisHash, opened.signingPublicKey),
              'plugins'
            )
          );
        } catch (cause) {
          failures.push(cause);
        }
      }
      if (failures.length === 0 && wipeRevoked)
        await native?.handle.wipe().catch((cause: unknown) => nativeFailures.push(cause));
      if (failures.length === 0 && memberRemoved) {
        if (recorded)
          await native?.handle.wipe().catch((cause: unknown) => nativeFailures.push(cause));
        try {
          await eraseRemovedWorkspace({
            ...options,
            expectedSigningPublicKey: opened.signingPublicKey,
          });
        } catch (cause) {
          failures.push(cause);
        }
      }
      const all = [...failures, ...nativeFailures];
      if (all.length === 1) throw all[0];
      if (all.length > 1) throw new AggregateError(all, 'e2ee_removal_failed');
    })();
    void removalReceipt.catch(() => {
      try {
        hooks.onUnavailable();
      } catch {}
    });
  };
  credentialFailureHandler = (cause) => {
    if (isCloudE2eeMemberRemoved(cause)) startMemberRemoval('member-removed');
    else if (isCloudE2eeDeviceRevoked(cause)) startMemberRemoval('device-revoked');
  };
  let skipInitialHistoryFetch = opened.preConfirmedPairing;
  const refreshInBackground = (resetRetries = true) => {
    if (closed) return Promise.resolve();
    if (resetRetries) {
      clearLedgerRetry();
      ledgerRetryAttempts = 0;
      clearRefreshRetry();
      refreshRetryAttempts = 0;
    }
    pending = true;
    if (refresh) return refresh;
    if (pairing && !skipInitialHistoryFetch) pairingConfirmedTip = null;
    refresh = (async () => {
      while (pending && !isClosed()) {
        pending = false;
        let movedBack = false;
        let cursor: string | undefined;
        let refreshedTip: { readonly length: number; readonly headHash: string };
        if (skipInitialHistoryFetch) {
          skipInitialHistoryFetch = false;
          const startedAt = opened.preConfirmedReadStartedAt ?? authorityStamp();
          const confirmRead = opened.executionAuthorization.beginLatestRead(startedAt);
          const status = await run(opened.runtime.status());
          if (status.membershipId) lastKnownMembershipId = status.membershipId;
          epochTransition.observe(status);
          confirmRead();
          authorityConfirmedAt = startedAt;
          hooks.onAuthorityConfirmed?.(startedAt);
          onVerifiedLedgerRetryHook?.();
          refreshedTip = { length: status.length, headHash: status.headHash };
          pairingConfirmedTip =
            opened.preConfirmedTip &&
            opened.preConfirmedTip.length === refreshedTip.length &&
            opened.preConfirmedTip.headHash === refreshedTip.headHash
              ? opened.preConfirmedTip
              : null;
        } else {
          if (pairing) pairingConfirmedTip = null;
          const startedAt = authorityStamp();
          const confirmRead = opened.executionAuthorization.beginLatestRead();
          let status = await run(opened.runtime.status());
          if (status.membershipId) lastKnownMembershipId = status.membershipId;
          const trusted = status;
          let checkpoint: Parameters<CloudE2eePort['getHistory']>[0]['checkpoint'];
          do {
            const page = await options.cloud
              .getHistory(
                {
                  workspaceId: options.workspaceId,
                  credential: opened.credential,
                  ...(cursor
                    ? { cursor, checkpoint }
                    : {
                        fromIndex: status.position ? status.length : 0,
                        limit: E2EE_HISTORY_MAX_PAGE_RECORDS,
                      }),
                },
                options.signal
              )
              .catch(async (historyError: unknown) => {
                if (options.signal?.aborted) throw historyError;
                try {
                  await options.cloud.getContentToken(
                    {
                      workspaceId: options.workspaceId,
                      credential: opened.credential,
                    },
                    options.signal
                  );
                } catch (cause) {
                  if (isCloudE2eeMemberRemoved(cause) || isCloudE2eeDeviceRevoked(cause))
                    throw cause;
                }
                throw historyError;
              });
            if (closed) return;
            checkpoint ??= { ...page.checkpoint };
            if (
              page.checkpoint.length !== checkpoint.length ||
              page.checkpoint.headHash !== checkpoint.headHash
            ) {
              opened.executionAuthorization.endOutageWindow();
              throw new Error('e2ee_ledger_checkpoint_changed');
            }
            // Ingest accepts a known older prefix for overlapping reads; that proves nothing fresh.
            movedBack ||=
              page.checkpoint.length < trusted.length ||
              (page.checkpoint.length === trusted.length &&
                page.checkpoint.headHash !== trusted.headHash);
            status = await run(opened.runtime.ingest(page)).catch((error) => {
              // Unexpected defects are fenced too, without classifying them as
              // transient storage or weakening the verification boundary.
              ledgerBlocked = true;
              throw error;
            });
            ledgerBlocked = false;
            ledgerRetryAttempts = 0;
            if (status.membershipId) lastKnownMembershipId = status.membershipId;
            epochTransition.observe(status);
            cursor = page.nextCursor ?? undefined;
          } while (cursor && !isClosed());
          refreshedTip = { length: status.length, headHash: status.headHash };
          // Later key work has its own failures; they do not undo this confirmation.
          if (movedBack) opened.executionAuthorization.endOutageWindow();
          else if (!cursor && !closed) {
            confirmRead();
            authorityConfirmedAt = startedAt;
            hooks.onAuthorityConfirmed?.(startedAt);
            onVerifiedLedgerRetryHook?.();
          }
        }
        let waitingForKey = false;
        if (!closed) {
          if (
            pairing &&
            (!pairingConfirmedTip ||
              pairingConfirmedTip.length !== refreshedTip.length ||
              pairingConfirmedTip.headHash !== refreshedTip.headHash)
          ) {
            pairingConfirmedTip = await confirmPairing(pairing);
          }
          if (epochTransition.needsUpdate()) {
            const transitioned = await epochTransition.transition({
              install: async () => {
                // The refresh above verified the ledger. If the key for its epoch is
                // already installed, a slow earlier install finished: select it without
                // waiting on the mailbox again, which on a slow link would time out again.
                let installed = await run(opened.runtime.status());
                if (!installed.hasCurrentKey) {
                  await run(opened.runtime.receiveKeys());
                  installed = await run(opened.runtime.status());
                }
                if (installed.hasCurrentKey && installed.epoch > epochTransition.epoch()) {
                  for (const token of tokensInUse) await run(token.invalidate());
                }
                return installed;
              },
            });
            if (!transitioned && !closed) waitingForKey = true;
          } else if (requireActivation || pairing) {
            await run(opened.runtime.receiveKeys());
          }
        }
        if (!closed) await nativeEngine?.handle.refresh();
        if (waitingForKey) {
          scheduleRefreshRetry();
        } else {
          refreshRetryAttempts = 0;
          clearRefreshRetry();
        }
        // A confirmed read, and any key it installed, may admit a waiting turn.
        if (!cursor && !movedBack) notifyExecutionEvidence();
      }
    })()
      .catch(async (error: unknown) => {
        if (pairing) pairingFailure = error;
        credentialFailureHandler(error);
        try {
          hooks.onUnavailable();
        } catch {
          /* Diagnostic sinks cannot turn a background retry into an unhandled rejection. */
        }
        if (!ledgerBlocked) scheduleRefreshRetry();
      })
      .finally(() => {
        refresh = undefined;
        scheduleLedgerRetry();
      });
    return refresh;
  };
  const checkAuthority = (): Promise<void> => {
    if (closed) return Promise.resolve();
    if (authorityCheckInFlight) return authorityCheckInFlight;
    authorityCheckRequested = false;
    authorityCheckInFlight = (async () => {
      let unavailable = false;
      try {
        await options.cloud.getContentToken({
          workspaceId: options.workspaceId,
          credential: opened.credential,
        });
      } catch (cause) {
        if (isCloudE2eeMemberRemoved(cause) || isCloudE2eeDeviceRevoked(cause)) {
          credentialFailureHandler(cause);
          return;
        }
        // A generic refusal, JWT failure or network error establishes no loss.
        // Still ask the ledger path below so an ordinary transient outage can
        // recover without waiting for the next interval.
        unavailable = true;
      }
      if (closed) return;
      if (unavailable) {
        try {
          hooks.onUnavailable();
        } catch {
          /* Diagnostic sinks cannot turn a background check into an unhandled rejection. */
        }
      }
      await refreshInBackground(false);
    })()
      .catch(() => {
        try {
          hooks.onUnavailable();
        } catch {
          /* Diagnostic sinks cannot turn a background check into an unhandled rejection. */
        }
      })
      .finally(() => {
        authorityCheckInFlight = undefined;
        if (authorityCheckRequested && !closed) requestAuthorityCheck();
      });
    return authorityCheckInFlight;
  };
  const requestAuthorityCheck = () => {
    if (closed || pairing || !requireActivation) return;
    authorityCheckRequested = true;
    if (authorityCheckWakeTimer !== undefined || authorityCheckInFlight) return;
    authorityCheckWakeTimer = setTimeout(() => {
      authorityCheckWakeTimer = undefined;
      if (!authorityCheckRequested || closed) return;
      void checkAuthority();
    }, AUTHORITY_CHECK_DEBOUNCE_MS);
    authorityCheckWakeTimer.unref?.();
  };
  const startAuthorityCheck = () => {
    if (closed || pairing || !requireActivation || authorityCheckTimer !== undefined) return;
    authorityCheckTimer = setInterval(() => {
      void checkAuthority();
    }, AUTHORITY_CHECK_INTERVAL_MS);
    authorityCheckTimer.unref?.();
  };
  const close = () => {
    closed = true;
    if (evidenceTimer !== undefined) clearImmediate(evidenceTimer);
    evidenceTimer = undefined;
    evidenceListeners.clear();
    opened.executionAuthorization.invalidate();
    opened.sharing.stop();
    clearLedgerRetry();
    clearRefreshRetry();
    clearAuthorityCheck();
    clearNativeHaltRetry();
    contentCatchUp.close();
    const closingEngine = nativeEngine ?? inFlightNativeEngine;
    if (closingEngine?.handle) {
      if (nativeEngineHaltPending || opened.runtime.hasExternalUpgradeHalt()) {
        handOffPendingHaltHandle(
          closingEngine.client,
          closingEngine.workspaceId,
          closingEngine.writer,
          closingEngine.handle,
          { immediate: true }
        );
      } else {
        closingEngine.handle.close();
      }
    }
    return (closeReceipt ??= (async () => {
      await stopRpc();
      await epochTransition.close();
      await refresh;
      // History/snapshot diagnosis may start while close drains those flights.
      // Keep custody alive through identity verification and the durable receipt,
      // never await the parent drain/full erasure that calls back into close.
      const failures: unknown[] = [];
      try {
        await removalRecorded;
      } catch (cause) {
        failures.push(cause);
      }
      try {
        await Effect.runPromise(Scope.close(scope, Exit.void));
      } catch (cause) {
        failures.push(cause);
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, 'e2ee_close_failed');
    })());
  };
  // Startup is one of the three refresh triggers; no network request is awaited by open.
  void refreshInBackground();
  // A revoked credential need not reach an idle daemon through token expiry or a
  // workspace access-list change. Keep a bounded authenticated check plus a ledger
  // refresh so the exact refusal or the next verified record arrives on its own.
  // In J08 the daemon's machine credential stays valid, so the ledger refresh is
  // what observes the revoked desktop; a revoked machine takes the exact-code path.
  startAuthorityCheck();
  onUnknownClaimHook = () => requestAuthorityCheck();
  let retryingPendingClaims = false;
  const triggerPendingClaimRetry = () => {
    if (closed || retryingPendingClaims) return;
    retryingPendingClaims = true;
    void run(opened.executionAuthorization.retryPendingLedgerClaims())
      .catch(() => undefined)
      .finally(() => {
        retryingPendingClaims = false;
      });
  };
  onVerifiedLedgerRetryHook = triggerPendingClaimRetry;
  triggerPendingClaimRetry();
  const intentGenesis = Result.getOrThrow(IntentBytes.genesisHash(bytes(binding.genesisHash)));
  const authorizeScheduleExecution = (
    request: ScheduleAuthorizationRequest,
    doc: LoroDoc,
    executionTarget?: { localProjectId?: string }
  ) =>
    authorizeEncryptedSchedule({
      workspaceId: options.workspaceId,
      genesis: intentGenesis,
      request,
      doc,
      executionTarget,
      ledger: () => opened.runtime.executionLedger(),
      refreshLedger: opened.executionAuthorization.refreshLedger,
      checkLedgerClaim: opened.executionAuthorization.checkLedgerClaim,
      authorizeExecution: opened.executionAuthorization.authorizeExecution,
      isExecutionOpen: () => !closed,
    });
  const resolveVerifiedExecutionOriginal = makeVerifiedExecutionIntent({
    workspaceId: options.workspaceId,
    genesis: intentGenesis,
    selfDevice: opened.signingPublicKey,
    isClosed: () => closed,
    readIncoming: (intent) => rpc.readIncoming({ ...intent, inputConfig: intent.inputConfig }),
    openDispatch: dispatchNative.openDispatch,
    ledger: () => opened.runtime.executionLedger(),
    refreshLedger: opened.executionAuthorization.refreshLedger,
    authorizeExecution: opened.executionAuthorization.authorizeExecution,
    checkLedgerClaim: opened.executionAuthorization.checkLedgerClaim,
  });
  /** This machine's own signed intent for an input it writes, in the same commit
   * (owner decision 2026-11-10): derived work, scheduled runs and automations. */
  const signMachineInput = (input: {
    sessionId: string;
    targetMachineId: string;
    userTurnId: string;
    inputConfig: unknown;
    derivedFrom?: unknown;
    scheduleRun?: unknown;
  }) =>
    run(
      Effect.gen(function* () {
        if (closed) return yield* Effect.fail(new Error('e2ee_closed'));
        const digest = turnExecutionDigest(input);
        if (!digest) return yield* Effect.fail(new Error('e2ee_signature_invalid'));
        const signed = yield* opened.runtime.signExecutionIntent({
          kind: E2EE_INTENT_KIND.machineInput,
          workspaceId: options.workspaceId,
          targetMachineId: input.targetMachineId,
          scope: input.sessionId,
          messageId: input.userTurnId,
          contentDigest: bytes(digest),
        });
        return encodeE2eeIntentRecord({
          kind: E2EE_INTENT_KIND.machineInput,
          ...signed,
        });
      })
    );
  return {
    /** OSS import requires this account's admitted machine and the installed current epoch. */
    authorizeImport: async () => {
      await refreshInBackground();
      await run(
        Effect.gen(function* () {
          if (closed || ledgerBlocked || !requireActivation)
            return yield* Effect.fail(
              new Error(
                'e2ee_import_unauthorized: Migration requires this account’s active approved non-guest CLI machine in the target workspace.'
              )
            );
          const state = (yield* opened.runtime.executionLedger()).inspectState();
          const device = deviceByTransportKey(state, opened.signingPublicKey);
          const member = device && state.members.get(hex(device.membershipId.toBytes()));
          const account = member && accountIdFromUserId(member.userId);
          if (
            !device ||
            device.kind !== 'machine' ||
            device.machineId !== options.machineId ||
            !member ||
            member.role === 'guest' ||
            !account ||
            Result.isFailure(account) ||
            account.success !== options.accountId
          )
            return yield* Effect.fail(
              new Error(
                'e2ee_import_unauthorized: Migration requires this account’s active approved non-guest CLI machine in the target workspace.'
              )
            );
          const status = yield* opened.runtime.status();
          if (!status.hasCurrentKey || status.position === null)
            return yield* Effect.fail(
              new Error(
                'e2ee_import_current_key_required: Install the current workspace epoch key on this paired CLI machine, then retry.'
              )
            );
        })
      );
    },
    attachmentToken: async () => {
      if (closed) throw new Error('e2ee_closed');
      const result = await options.cloud.getContentToken({
        workspaceId: options.workspaceId,
        credential: opened.credential,
      });
      if (closed || !result.attachmentToken) throw new Error('e2ee_attachment_unavailable');
      return result.attachmentToken;
    },
    inspectClientLossAuthority: (requesterDevice: string, membershipId?: string) =>
      daemonLossProbeEnabled
        ? readDaemonLossAuthority(
            clientLossAuthority,
            opened.signingPublicKey,
            requesterDevice,
            membershipId
          )
        : null,
    /** This machine's signing key: the only author of derived inputs. */
    signingPublicKey: opened.signingPublicKey,
    verifyDeclaredWorkflowGrant: (
      signature: import('@lody/shared/plugins/machine-rpc').DeclaredGrantSignature,
      machineId: string
    ) =>
      run(
        Effect.gen(function* () {
          const { request: original, signer } = yield* rpc.openDeclaredWorkflowGrant(
            machineId,
            signature
          );
          if (
            !original ||
            original.params.grant.targetDevice !== opened.signingPublicKey ||
            original.workspaceId !== options.workspaceId ||
            closed
          )
            throw Error('Workflow approval unavailable');
          const auth = yield* opened.executionAuthorization.authorizeOwnedExecution(
            options.workspaceId,
            signer,
            true
          );
          const state = (yield* opened.runtime.executionLedger()).inspectState();
          const current =
            auth._tag === 'Authorized' && auth.principal === 'owner' && auth.isCurrent;
          if (!current || !current() || deviceByTransportKey(state, signer)?.kind !== 'personal')
            throw Error('Workflow approval forbidden');
          return { approval: original.params.grant, isCurrent: () => !closed && current() };
        })
      ),
    pluginAuthoritySignal: opened.executionAuthorization.authoritySignal,
    repositoryDirectory: repositoryDirectory(
      directory,
      binding.genesisHash,
      opened.signingPublicKey
    ),
    authorizeScheduleExecution,
    authorizeScheduleExecutionLegacy: (request: ScheduleAuthorizationRequest, doc: LoroDoc) =>
      run(authorizeScheduleExecution(request, doc)),
    applyForkClaimResolution: (envelopeBytes: Uint8Array) =>
      run(opened.executionAuthorization.applyForkClaimResolution(envelopeBytes)),
    listForkConflicts: (filter?: {
      readonly status?: 'pending' | 'resolved';
      readonly ownerOnly?: boolean;
    }) => run(opened.executionAuthorization.listForkConflicts(filter)),
    resolveVerifiedExecutionOriginal,
    ledgerIdentity: {
      ownsDevice: (device: string) =>
        opened.runtime.executionLedger().pipe(
          Effect.map((view) => {
            const state = view.inspectState();
            const own = deviceByTransportKey(state, opened.signingPublicKey);
            const entry = deviceByTransportKey(state, device);
            return !!own && !!entry && own.membershipId.equals(entry.membershipId);
          })
        ),
      memberDevice: (cryptoUserId: string) =>
        opened.runtime.executionLedger().pipe(
          Effect.map((view) => {
            const state = view.inspectState();
            for (const entry of state.devices.values()) {
              const member = state.members.get(hex(entry.membershipId.toBytes()));
              if (
                entry.kind === 'personal' &&
                member &&
                hex(member.userId.toBytes()) === cryptoUserId
              )
                return transportKeyHex(entry);
            }
            return undefined;
          })
        ),
    },
    authorizeSessionTarget: (target: CliE2eeSessionReadTarget) =>
      authorizeCliE2eeSessionTarget(
        {
          runtime: opened.runtime,
          sourceDevice: opened.signingPublicKey,
          readPolicy: opened.sharingRemote
            ? (machineId) => opened.sharing.read(machineId, opened.sharingRemote!)
            : undefined,
        },
        target
      ),
    authorizeMachineTarget: (machineId: string, localProjectId?: string) =>
      Effect.gen(function* () {
        const state = (yield* opened.runtime.executionLedger()).inspectState();
        const own = deviceByTransportKey(state, opened.signingPublicKey);
        for (const device of state.devices.values())
          if (
            device.kind === 'machine' &&
            device.machineId === machineId &&
            own?.membershipId.equals(device.membershipId)
          )
            return true;
        if (!opened.sharingRemote) return false;
        const result = yield* opened.sharing.authorize(
          machineId,
          opened.signingPublicKey,
          localProjectId,
          opened.sharingRemote
        );
        return result.allowed;
      }),
    /** Machine custody can endorse only schedules addressed to this admitted machine. */
    signScheduleDeclaration: (
      document: Pick<ScheduleDocument, 'definition' | 'prompt' | 'message'>,
      manualRunKey?: string
    ) =>
      run(
        Effect.gen(function* () {
          if (closed) return yield* Effect.fail(new Error('e2ee_closed'));
          const state = (yield* opened.runtime.executionLedger()).inspectState();
          const self = deviceByTransportKey(state, opened.signingPublicKey);
          if (
            !options.machineId ||
            self?.kind !== 'machine' ||
            self.machineId !== options.machineId ||
            document.definition.machineId !== options.machineId
          )
            return yield* Effect.fail(
              new Error(
                'Machine keys can sign schedules only for this machine; use a personal device in the desktop app to manage schedules on another machine'
              )
            );
          const subject = yield* Effect.try(() =>
            scheduleDeclarationSubject(document, manualRunKey)
          );
          const signed = yield* opened.runtime.signExecutionIntent({
            ...subject,
            workspaceId: options.workspaceId,
            contentDigest: bytes(subject.contentDigest),
          });
          return encodeE2eeIntentRecord({
            kind: E2EE_INTENT_KIND.scheduleDeclaration,
            ...signed,
          });
        })
      ),
    signMachineInput,
    startRpc: (
      machineId: string,
      offer: (input: E2eeDispatchInput) => Promise<E2eeDispatchAck>,
      trace?: (event: E2eeRpcTiming) => void,
      handleFeature?: EncryptedFeatureHandler,
      resolveHistoryTarget?: (
        sessionId: string
      ) => Promise<{ rootSessionId: string; sessionOwnerUserId?: string; localProjectId?: string }>,
      resolveSessionExecutionScope?: (sessionId: string) => Promise<readonly string[]>
    ) =>
      run(
        Effect.gen(function* () {
          if (rpcFiber || closed) return;
          const featureAuthorization = makeEncryptedFeatureAuthorization({
            authorization: opened.executionAuthorization,
            executionAuthoritySignal: () => opened.runtime.executionAuthoritySignal(),
            resolveHistoryTarget,
            resolveSessionExecutionScope,
            requesterIdentity: (requesterDevice) =>
              opened.runtime.executionLedger().pipe(
                Effect.map((view) => {
                  const state = view.inspectState();
                  const own = deviceByTransportKey(state, opened.signingPublicKey);
                  const signer = deviceByTransportKey(state, requesterDevice);
                  if (!own || !signer || signer.kind === 'recovery') return undefined;
                  // This machine's own membership is its owner: the owner's account.
                  if (own.membershipId.equals(signer.membershipId))
                    return {
                      accountId: options.accountId,
                      executionUserId: options.accountId,
                      personalDevice: signer.kind === 'personal',
                    };
                  const member = state.members.get(hex(signer.membershipId.toBytes()));
                  const account = member && accountIdFromUserId(member.userId);
                  if (!member || !account || !Result.isSuccess(account)) return undefined;
                  return {
                    accountId: account.success,
                    executionUserId: encryptedMemberRequester(hex(member.userId.toBytes())),
                  };
                })
              ),
          });
          const resolveForkClaimFeature = makeForkClaimFeatureHandler(
            (envelopeBytes) =>
              run(opened.executionAuthorization.applyForkClaimResolution(envelopeBytes)),
            handleFeature,
            () => run(opened.executionAuthorization.listPendingOwnerConflicts())
          );
          let attempts = 0;
          rpcFiber = yield* Effect.forkIn(
            Effect.scoped(
              Effect.gen(function* () {
                const controller = new AbortController();
                yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()));
                const client = yield* openRpcStreamsClient(controller.signal);
                // The backend answered again after a failed attempt: refresh the ledger
                // now, so waiting inputs recheck on its success rather than a timer.
                if (attempts++ > 0) void refreshInBackground(false);
                const receive = makeEncryptedRpcReceiver({
                  workspaceId: options.workspaceId,
                  genesis: binding.genesisHash,
                  machineId,
                  native: dispatchNative,
                  journal: rpcJournal,
                  authorize: opened.executionAuthorization.authorizeExecution,
                  isOpen: () => !closed,
                  offer,
                  client,
                  trace,
                });
                const receiveFeature = yield* makeEncryptedFeatureReceiver({
                  workspaceId: options.workspaceId,
                  genesis: binding.genesisHash,
                  machineId,
                  native: dispatchNative,
                  journal: rpcJournal,
                  ...featureAuthorization,
                  isOpen: () => !closed,
                  handle: resolveForkClaimFeature,
                  client,
                });
                let failureReported = false;
                yield* makeEncryptedRpcListener({
                  workspaceId: options.workspaceId,
                  machineId,
                  client,
                  trace,
                  receive: (envelope) =>
                    Effect.gen(function* () {
                      if (receiveFeature && (yield* receiveFeature(envelope))) return;
                      yield* receive(envelope);
                    }).pipe(
                      Effect.tap(() =>
                        Effect.sync(() => {
                          requestAuthorityCheck();
                          if (failureReported) void refreshInBackground(false);
                          failureReported = false;
                        })
                      )
                    ),
                  onFailure: () => {
                    if (!failureReported) {
                      failureReported = true;
                      console.debug(
                        '[e2ee] encrypted RPC request unavailable; durable dispatch remains active'
                      );
                    }
                  },
                });
                return yield* Effect.never;
              })
            ).pipe(
              Effect.retry(
                Schedule.jittered(
                  Schedule.min([Schedule.exponential('1 second'), Schedule.spaced('30 seconds')])
                )
              )
            ),
            scope
          );
          // Iroh is independent of the Streams listener above: either may fail or
          // restart without the other. Both feed the same receivers' journal and claim.
          const relays = options.cloud.irohRelays;
          const iroh = relays ? loadIrohNative(process.env.LODY_IROH_NATIVE_PATH) : undefined;
          if (!relays || !iroh || irohFiber) return;
          irohFiber = yield* Effect.forkIn(
            Effect.scoped(
              Effect.gen(function* () {
                const { Bytes } = yield* Effect.promise(() => import('@lody/e2ee-core/protocol'));
                const genesis = yield* Effect.fromResult(
                  Bytes.genesisHash(bytes(binding.genesisHash))
                );
                const key = yield* Effect.fromResult(
                  Bytes.signingPublicKey(bytes(opened.signingPublicKey))
                );
                const receive = makeEncryptedRpcReceiver({
                  workspaceId: options.workspaceId,
                  genesis: binding.genesisHash,
                  machineId,
                  native: dispatchNative,
                  journal: rpcJournal,
                  authorize: opened.executionAuthorization.authorizeExecution,
                  isOpen: () => !closed,
                  offer,
                  trace,
                });
                const receiveFeature = yield* makeEncryptedFeatureReceiver({
                  workspaceId: options.workspaceId,
                  genesis: binding.genesisHash,
                  machineId,
                  native: dispatchNative,
                  journal: rpcJournal,
                  ...featureAuthorization,
                  isOpen: () => !closed,
                  handle: resolveForkClaimFeature,
                });
                return yield* runMachineIrohListener({
                  native: iroh,
                  relays,
                  withSeed: (open) => opened.custody.withTransportSeed(genesis, key, open),
                  proxyUrl: proxyUrlFromEnv(process.env),
                  onOnline: (online) => console.debug('[e2ee-iroh] relay online', { online }),
                  // Route evidence only: ids and timestamps, never frames or content.
                  onOpen: (endpoint) =>
                    console.debug('[e2ee-iroh] listening', {
                      endpoint: endpoint.endpointId.slice(0, 12),
                    }),
                  handle: (envelope, sink) =>
                    Effect.gen(function* () {
                      console.debug('[e2ee-iroh] request', {
                        requestId: envelope.id,
                        at: Date.now(),
                      });
                      if (receiveFeature && (yield* receiveFeature(envelope, sink))) return;
                      yield* receive(envelope, sink).pipe(
                        Effect.ensuring(Effect.promise(() => sink.end().catch(() => undefined))),
                        Effect.tap(() => Effect.sync(requestAuthorityCheck))
                      );
                    }),
                });
              })
            ).pipe(
              Effect.tapError(() =>
                Effect.sync(() =>
                  console.debug('[e2ee] iroh listener unavailable; Streams RPC remains active')
                )
              ),
              Effect.retry(Schedule.spaced('30 seconds'))
            ),
            scope
          );
        })
      ),
    stopRpc,
    /** `null`: no verified reply within `timeoutMs`; the signed original stays retained. */
    requestFeature: async (
      request: LocalMachineRpcRequest
    ): Promise<LocalMachineRpcResponse | null> => {
      if (closed) throw new Error('e2ee_closed');
      const input: E2eeFeatureInput = { requestId: randomBytes(16).toString('hex'), request };
      const prepared = await run(dispatchNative.prepareFeature(input));
      const channel = await openFeatureChannel();
      return await run(channel.send(prepared, { input }, request.timeoutMs ?? 30_000));
    },
    isExecutionOpen: () => !closed,
    /** New execution evidence: a document's frame (room ID) or a confirmed ledger read. */
    subscribeExecutionEvidence: (listener: (roomId?: string) => void) => {
      evidenceListeners.add(listener);
      return () => {
        evidenceListeners.delete(listener);
      };
    },
    readMachineSharing: (machineId: string) =>
      opened.sharingRemote
        ? run(opened.sharing.read(machineId, opened.sharingRemote))
        : Promise.reject(new Error('e2ee_sharing_unavailable')),
    updateMachineSharing: (
      machineId: string,
      generation: string,
      requestId: string,
      change: import('@lody/platform').E2eeMachineSharingChange
    ) =>
      opened.sharingRemote
        ? run(opened.sharing.write(machineId, generation, requestId, change, opened.sharingRemote))
        : Promise.reject(new Error('e2ee_sharing_unavailable')),
    authorizeExecution: (workspaceId: string, requesterDevice: string, localProjectId?: string) =>
      Effect.suspend(() =>
        closed
          ? Effect.succeed({ _tag: 'Denied' as const, reason: 'closed' as const })
          : opened.executionAuthorization.authorizeExecution(
              workspaceId,
              requesterDevice,
              localProjectId
            )
      ),
    assertPairingConfirmed: (expectedTip?: {
      readonly length: number;
      readonly headHash: string;
    }) => {
      if (
        !pairing ||
        !pairingConfirmedTip ||
        (expectedTip &&
          (pairingConfirmedTip.length !== expectedTip.length ||
            pairingConfirmedTip.headHash !== expectedTip.headHash))
      )
        throw new Error('e2ee_pairing_unconfirmed', { cause: pairingFailure });
    },
    confirmPairing,
    /** Activation only, after `activation.json` is durable: turn this verified pairing
     * owner into the active owner in place. Background work waits for `adopt`. */
    promote: () => {
      if (closed) throw new Error('e2ee_closed');
      if (!pairing || !pairingConfirmedTip) throw new Error('e2ee_pairing_unconfirmed');
      pairing = undefined;
      requireActivation = true;
    },
    /** The runtime owner of a promoted workspace binds its callbacks and starts the
     * bounded authority check. A live read already confirmed during activation is
     * reported once; otherwise (a local handoff) one background read confirms it. */
    adopt: (
      next: Pick<
        CliE2eeWorkspaceOptions,
        'onUnavailable' | 'onAuthorityConfirmed' | 'onRemoved' | 'onUpgradeRequired'
      >
    ) => {
      if (closed || pairing || !requireActivation) throw new Error('e2ee_closed');
      Object.assign(hooks, next);
      if (authorityConfirmedAt) hooks.onAuthorityConfirmed?.(authorityConfirmedAt);
      else void refreshInBackground();
      startAuthorityCheck();
      triggerPendingClaimRetry();
    },
    /** Join the current refresh without requesting another round. */
    settleRefresh: () => refresh ?? Promise.resolve(),
    completeRemotePairing: (pairingSessionId: string, signal?: AbortSignal) =>
      options.cloud.completeMachinePairing?.(
        {
          workspaceId: options.workspaceId,
          credential: opened.credential,
          pairingSessionId,
        },
        signal ?? options.signal
      ) ?? Promise.resolve(),
    content,
    tokens,
    bucketId: () => {
      if (resolvedBucket) return resolvedBucket;
      for (const provider of tokensInUse) {
        const next = provider.getBucketId();
        if (next) return (resolvedBucket = next);
      }
      return undefined;
    },
    status: () =>
      closed
        ? Promise.reject(
            new Error(
              memberRemoved
                ? 'e2ee_member_removed'
                : deviceRevoked
                  ? 'e2ee_device_revoked'
                  : 'e2ee_closed'
            )
          )
        : run(opened.runtime.status()).then((status) => ({
            ...status,
            epochPhase: epochTransition.phase(),
          })),
    refresh: () => refreshInBackground(),
    attachNativeEngine,
    settleRejectedMachineAccess: async () => {
      opened.executionAuthorization.invalidate();
      clearAuthorityCheck();
      await refreshInBackground();
      await removalReceipt;
    },
    /** Actual terminal cleanup receipt; owner close itself never waits for its caller. */
    removalCleanup: () => removalReceipt ?? Promise.resolve(),
    close,
  };
}
export type CliE2eeWorkspaceLegacy = Awaited<ReturnType<typeof openCliE2eeWorkspaceLegacy>>;

function withMachineBootstrapLease<A>(
  accountId: string,
  workspaceId: string,
  work: () => Promise<A>
) {
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* leaseE2eeIdentity(cliE2eeIdentityDirectory(accountId, workspaceId));
        return yield* Effect.tryPromise({ try: work, catch: (error) => error });
      })
    )
  );
}
/** Device-authenticated routing metadata, written only after verified current-key installation. */
export async function retainCliE2eeMachineBootstrapLegacy(
  input: z.infer<typeof MachineBootstrapV2DataSchema>,
  keyring?: MachineKeyring
) {
  const value = MachineBootstrapV2DataSchema.parse(input);
  return withMachineBootstrapLease(value.accountId, value.workspaceId, () =>
    retainMachineBootstrap(value, keyring)
  );
}
async function retainMachineBootstrap(
  input: z.infer<typeof MachineBootstrapV2DataSchema>,
  keyring?: MachineKeyring
) {
  const unsigned = MachineBootstrapV2DataSchema.parse(input);
  const value = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const custody = yield* makeCliE2eeCustody({
          directory: join(
            cliE2eeIdentityDirectory(unsigned.accountId, unsigned.workspaceId),
            'custody'
          ),
          requireOsProtection: existsSync(
            `${cliE2eeIdentityDirectory(unsigned.accountId, unsigned.workspaceId)}.require-os`
          ),
          keyring,
        });
        const { Bytes } = yield* Effect.promise(() => import('@lody/e2ee-core/protocol'));
        const device = yield* custody.openDevice(
          Result.getOrThrow(Bytes.genesisHash(bytes(unsigned.genesisHash)))
        );
        if (hex(device.deviceId) !== unsigned.deviceId)
          return yield* Effect.fail(new Error('e2ee_binding_conflict'));
        const { deviceId: _deviceId, ...data } = unsigned;
        return yield* signMachineBootstrapV2(data, device.ledgerSigner);
      })
    )
  );
  const directory = cliE2eeIdentityDirectory(value.accountId, value.workspaceId);
  const temporary = join(directory, `remote-bootstrap-${randomBytes(16).toString('hex')}.pending`);
  const file = await open(temporary, 'wx', 0o600);
  try {
    await file.writeFile(JSON.stringify(value));
    await file.sync();
    await file.close();
    await rename(temporary, join(directory, 'remote-bootstrap.json'));
  } finally {
    await file.close();
    await unlink(temporary).catch(() => undefined);
  }
}
/** Reopen existing protected credentials only. The leased temporary owner closes before Fleet opens. */
export async function loadCliE2eeMachineBootstrapLegacy(
  reference: string,
  machineId: string,
  keyring?: MachineKeyring
) {
  const [accountId, workspaceId, extra] = reference.split('/');
  if (!accountId || !workspaceId || extra !== undefined) throw new Error('e2ee_pairing_required');
  if (await eraseRemovedWorkspace({ accountId, workspaceId, keyring }))
    throw new Error('e2ee_member_removed');
  return withMachineBootstrapLease(accountId, workspaceId, () =>
    loadMachineBootstrap(reference, machineId, keyring)
  );
}
async function loadMachineBootstrap(
  reference: string,
  machineId: string,
  keyring?: MachineKeyring
) {
  const [accountId, workspaceId, extra] = reference.split('/');
  if (!accountId || !workspaceId || extra !== undefined) throw new Error('e2ee_pairing_required');
  const directory = cliE2eeIdentityDirectory(accountId, workspaceId);
  const file = await open(
    join(directory, 'remote-bootstrap.json'),
    constants.O_RDONLY | constants.O_NOFOLLOW
  );
  let bootstrap: z.infer<typeof MachineBootstrapV2Schema>;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 2048) throw new Error('e2ee_pairing_required');
    // A record from a v1 pairing names no deviceId: that machine pairs again.
    const parsed = MachineBootstrapV2Schema.safeParse(JSON.parse(await file.readFile('utf8')));
    if (!parsed.success) throw new Error('e2ee_pairing_required');
    bootstrap = parsed.data;
  } finally {
    await file.close();
  }
  if (
    bootstrap.accountId !== accountId ||
    bootstrap.workspaceId !== workspaceId ||
    bootstrap.machineId !== machineId
  )
    throw new Error('e2ee_binding_conflict');
  const marker = Activation.parse(
    JSON.parse(await readFile(join(directory, 'activation.json'), 'utf8'))
  );
  if (marker.genesisHash !== bootstrap.genesisHash) throw new Error('e2ee_pairing_required');
  const original = await open(
    join(directory, 'custody', `${bootstrap.genesisHash}.machine.device`),
    constants.O_RDONLY | constants.O_NOFOLLOW
  );
  await original.close();
  const credential = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const custody = yield* makeCliE2eeCustody({
          directory: join(directory, 'custody'),
          requireOsProtection: existsSync(`${directory}.require-os`),
          keyring,
        });
        const { Bytes } = yield* Effect.promise(() => import('@lody/e2ee-core/protocol'));
        const genesis = Result.getOrThrow(Bytes.genesisHash(bytes(bootstrap.genesisHash)));
        const device = yield* custody.openDevice(genesis);
        if (
          hex(device.deviceId) !== bootstrap.deviceId ||
          hex(device.publicKey.toBytes()) !== marker.signingPublicKey
        )
          return yield* Effect.fail(new Error('e2ee_binding_conflict'));
        const verified = yield* verifyMachineBootstrapV2(
          bootstrap,
          device.ledgerSigner.keyBundle.signingPublicKey
        );
        if (!verified) return yield* Effect.fail(new Error('e2ee_binding_conflict'));
        return yield* custody.deviceCredential(genesis, device.deviceId);
      })
    )
  );
  return { bootstrap, credential };
}
