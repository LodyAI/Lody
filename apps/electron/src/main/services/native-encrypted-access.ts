import { Effect } from 'effect'
import { EngineKeyringSinkError } from '@lody/e2ee-core/services'
import type { NativeEncryptedAccess } from './native-session-read'
import {
  attachNativeEncryptedWorkspace,
  nativeLocalIdentities,
  nativePendingWipeMarker,
  removeNativeLocalIdentity
} from '@lody/shared/node/native-encrypted-workspace'
import type { NativeRepoConnection } from '@lody/shared/node/native-repo'
import { isNativeLoroStreamsWebSocketEnabled } from '@lody/shared'
import { getIpcServiceDeps } from '../ipc/ipc-service-deps'
import {
  countDesktopE2eeReaders,
  desktopE2eeCloudClient,
  runDesktopE2eeOperation,
  withDesktopE2eeAccount
} from './e2ee-account-runtime'
import type { DesktopEngineKeyringSink } from './e2ee-runtime.mjs'
import {
  attachedNativeWorkspace,
  beginNativeWorkspaceWipe,
  catchUpNativeWorkspace,
  emitNativeSealingHeld,
  isNativeWorkspaceHalted,
  isNativeWorkspaceWiping,
  nativeWorkspaceEpoch,
  rememberNativeWorkspace,
  setNativeWorkspaceHalted,
  takeNativeWorkspace
} from './native-encrypted-workspaces'

type RepoClient = NativeRepoConnection['client']

const denied = () => new Error('native_meta_scope_denied')

export type { NativeEncryptedAccess }

/**
 * Main's side of an encrypted workspace on the native engine
 * (specs/native-engine-cloud-e2ee.md, phase 1). A renderer request is admitted
 * only while that window holds the workspace's E2EE reader lease for the signed-in
 * account; the first admitted request attaches the namespace once.
 */
/**
 * The signed-in account, while `senderId` holds the workspace's E2EE reader lease.
 * Touches no engine: it gates local files the engine left behind.
 */
export async function encryptedReaderAccount(senderId: number, workspaceId: string) {
  const cloud = await desktopE2eeCloudClient()
  await withDesktopE2eeAccount(
    (owner) =>
      owner.accountId === cloud.accountId && owner.readers.get(workspaceId)?.has(senderId)
        ? Effect.void
        : Effect.fail(denied()),
    workspaceId,
    false
  )
  return cloud.accountId
}

export async function admitNativeEncryptedReader(
  senderId: number,
  workspaceId: string,
  connection: { client: RepoClient; dataDir: string }
): Promise<NativeEncryptedAccess> {
  if (isNativeWorkspaceWiping(workspaceId)) throw new Error('native_access_lost')
  const epoch = nativeWorkspaceEpoch(workspaceId)
  const assertStillAdmitted = (accountId: string) => {
    if (isNativeWorkspaceWiping(workspaceId) || nativeWorkspaceEpoch(workspaceId) !== epoch) {
      throw new Error('native_access_lost')
    }
    if (getIpcServiceDeps().authService.getCachedSessionIdentity().userId !== accountId) {
      throw new Error('native_access_lost')
    }
    if (countDesktopE2eeReaders(accountId, workspaceId, senderId) <= 0) {
      throw denied()
    }
  }
  const cloud = await desktopE2eeCloudClient()
  const status = await withDesktopE2eeAccount(
    (owner) =>
      owner.accountId === cloud.accountId && owner.readers.get(workspaceId)?.has(senderId)
        ? owner.host.status(workspaceId)
        : Effect.fail(denied()),
    workspaceId,
    false
  )
  const accountId = cloud.accountId
  if (!status.signingPublicKey) throw denied()
  assertStillAdmitted(accountId)
  if (status.upgradeRequiredAt !== undefined) setNativeWorkspaceHalted(workspaceId, true)
  let handle = attachedNativeWorkspace(workspaceId, accountId)
  if (!handle) {
    const abort = new AbortController()
    handle = attach(accountId, workspaceId, status, connection, abort.signal)
    if (!rememberNativeWorkspace(workspaceId, accountId, handle, epoch, abort)) {
      throw new Error('native_access_lost')
    }
  }
  await handle
  assertStillAdmitted(accountId)
  return {
    accountId,
    membershipId: status.membershipId ?? null,
    mayWrite:
      status.upgradeRequiredAt === undefined &&
      !!status.memberRole &&
      status.memberRole !== 'guest' &&
      status.deviceKind !== 'recovery',
    upgradeRequired: status.upgradeRequiredAt !== undefined,
    readMachineSharing: async (machineId) => {
      const work = await withDesktopE2eeAccount(
        (owner) =>
          owner.accountId === accountId && owner.readers.get(workspaceId)?.size
            ? Effect.succeed(
                owner.host.readMachineSessionAccess(
                  workspaceId,
                  machineId,
                  cloud.client.machineSharing(),
                  (request) => cloud.client.history(request)
                )
              )
            : Effect.fail(denied()),
        workspaceId,
        false
      )
      return runDesktopE2eeOperation(accountId, work)
    }
  }
}

function attach(
  accountId: string,
  workspaceId: string,
  status: { genesisHash: string; signingPublicKey?: string },
  { client, dataDir }: { client: RepoClient; dataDir: string },
  signal?: AbortSignal
) {
  const writer = `personal:${status.signingPublicKey}`
  const call = (operation: string, request: () => Promise<unknown>) =>
    Effect.tryPromise({
      try: request,
      catch: (cause) => new EngineKeyringSinkError({ operation, cause })
    }).pipe(Effect.asVoid)
  const sink: DesktopEngineKeyringSink = {
    configure: (genesis) =>
      call('configure', () => client.keyringConfigure(workspaceId, genesis, { contentVersion: 1 })),
    admit: (devices) => call('admit', () => client.keyringAdmitDevices(workspaceId, devices)),
    installEpoch: (epoch, key) =>
      call('installEpoch', () => client.keyringInstallEpoch(workspaceId, epoch, key)),
    setSealEpoch: (epoch) =>
      call('setSealEpoch', () => client.keyringSetSealEpoch(workspaceId, epoch)),
    holdSealing: () => call('holdSealing', () => client.keyringHoldSealing(workspaceId, writer)),
    releaseSealing: () =>
      call('releaseSealing', () => client.keyringReleaseSealing(workspaceId, writer)),
    installDeviceSigner: (deviceId, signingKey) =>
      client.keyringSetDeviceSigner(workspaceId, writer, deviceId, signingKey)
  }
  /** Main-owned operations need a live reader of this account, not a particular window. */
  const leased = <A>(
    work: (
      owner: Parameters<Parameters<typeof withDesktopE2eeAccount>[0]>[0]
    ) => Effect.Effect<A, unknown>
  ) =>
    withDesktopE2eeAccount(
      (owner) =>
        owner.accountId === accountId && owner.readers.get(workspaceId)?.size
          ? work(owner)
          : Effect.fail(new Error('e2ee_not_open')),
      workspaceId,
      false
    )
  let configureFailures = 0
  let installFailures = 0
  return attachNativeEncryptedWorkspace({
    client,
    workspaceId,
    genesisHash: status.genesisHash,
    writer,
    contentToken: async (rejectedToken) => {
      const assertActive = (requireAttached: boolean) => {
        if (
          signal?.aborted ||
          getIpcServiceDeps().authService.getCachedSessionIdentity().userId !== accountId ||
          isNativeWorkspaceWiping(workspaceId) ||
          (requireAttached && !attachedNativeWorkspace(workspaceId, accountId))
        ) {
          throw new Error('native_access_lost')
        }
      }
      assertActive(false)
      const credential = await leased((owner) => owner.bootstrap.deviceCredential(workspaceId))
      const cloud = await desktopE2eeCloudClient()
      if (cloud.accountId !== accountId) throw new Error('e2ee_account_mismatch')
      assertActive(true)
      let grant
      try {
        grant = await Effect.runPromise(
          cloud.client.contentStreamsToken({
            workspaceId,
            credential,
            ...(rejectedToken ? { rejectedToken } : {})
          }),
          signal ? { signal } : undefined
        )
      } catch (error) {
        assertActive(true)
        throw error
      }
      assertActive(true)
      return grant
    },
    syncKeyring: async () =>
      runDesktopE2eeOperation(
        accountId,
        await leased((owner) => Effect.succeed(owner.host.syncEngineKeyring(workspaceId, sink)))
      ),
    onSealingHeldChange: (held) => emitNativeSealingHeld(workspaceId, held),
    pendingWipe: nativePendingWipeMarker(dataDir, workspaceId),
    identities: nativeLocalIdentities(dataDir, workspaceId),
    onOpenPending: () => catchUpNativeWorkspace(workspaceId),
    onInstallFailure: (error) => {
      if (installFailures++ % 10 === 0)
        console.warn('[native-meta] engine keys not installed yet; retrying', {
          attempts: installFailures,
          code: String((error as Error | null)?.message ?? error)
            .replace(/\?[^\s"']*/g, '?…')
            .slice(0, 120)
        })
    },
    onRemoteConfigureFailure: (error) => {
      if (configureFailures++ % 10 === 0)
        console.warn('[native-meta] content remote not configured yet; retrying', {
          attempts: configureFailures,
          code: String((error as Error | null)?.message ?? error)
            .replace(/\?[^\s"']*/g, '?…')
            .slice(0, 120)
        })
    },
    // The same switch value cli-service hands the embedded daemon, which shares this engine.
    webSocket: isNativeLoroStreamsWebSocketEnabled(
      import.meta.env.VITE_LORO_STREAMS_WS_ENABLED ?? '0'
    ),
    isHalted: () => isNativeWorkspaceHalted(workspaceId),
    ...(signal ? { signal } : {})
  })
}

/**
 * Durable access loss (after the removal receipt): views close, then member
 * removal drops the namespace. Device revocation retires main's writer and drops
 * the namespace only when no other identity of this installation is current
 * (owner decision A, 2026-11-22): `stillCurrent` answers from main's verified
 * ledger. An interrupted drop keeps its marker, written before the host is
 * reached; the next connection finishes it.
 */
export async function removeNativeEncryptedWorkspace(
  workspaceId: string,
  reason: 'member_removed' | 'device_revoked',
  native: {
    dataDir: string
    connect: () => Promise<{ client: RepoClient; dataDir: string }>
    writer: string
    stillCurrent: (writers: readonly string[]) => Promise<boolean>
  }
) {
  const finishWipe = beginNativeWorkspaceWipe(workspaceId)
  try {
    const handle = await takeNativeWorkspace(workspaceId)
    await removeNativeLocalIdentity({
      workspaceId,
      reason,
      ...native,
      ...(handle ? { handle } : {})
    })
  } finally {
    finishWipe()
  }
}
