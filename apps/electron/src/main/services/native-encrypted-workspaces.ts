import type { NativeEncryptedWorkspace } from '@lody/shared/node/native-encrypted-workspace'

/**
 * Encrypted workspaces main has attached to the native engine
 * (specs/native-engine-cloud-e2ee.md, phase 1): one per workspace, for the
 * account whose reader lease admitted it. The E2EE host notifies verified changes
 * here; the native IPC owns attaching, admission and removal.
 */
const attached = new Map<
  string,
  { accountId: string; handle: Promise<NativeEncryptedWorkspace>; abort?: AbortController }
>()
const halted = new Set<string>()
const accessLost = new Set<(workspaceId: string) => void>()
const senderWorkspaceClosed = new Set<(senderId: number, workspaceId: string) => void>()
const bridgeEpochListeners = new Set<
  (event: {
    kind: 'account' | 'workspace'
    workspaceId?: string
    accountId?: string
    reason: string
  }) => void
>()
const workspaceEpochs = new Map<string, number>()
const wipingWorkspaces = new Map<string, number>()
let accountEpoch = 0

function emitBridgeEpochEvent(event: {
  kind: 'account' | 'workspace'
  workspaceId?: string
  accountId?: string
  reason: string
}) {
  for (const listener of [...bridgeEpochListeners]) {
    try {
      listener(event)
    } catch {}
  }
}

function bumpWorkspaceEpoch(workspaceId: string, reason = 'workspace_epoch_bumped') {
  workspaceEpochs.set(workspaceId, (workspaceEpochs.get(workspaceId) ?? 0) + 1)
  emitBridgeEpochEvent({ kind: 'workspace', workspaceId, reason })
}

export function nativeWorkspaceEpoch(workspaceId: string): string {
  return `${accountEpoch}:${workspaceEpochs.get(workspaceId) ?? 0}`
}

export function isNativeWorkspaceWiping(workspaceId: string): boolean {
  return (wipingWorkspaces.get(workspaceId) ?? 0) > 0
}

export function beginNativeWorkspaceWipe(workspaceId: string): () => void {
  bumpWorkspaceEpoch(workspaceId)
  wipingWorkspaces.set(workspaceId, (wipingWorkspaces.get(workspaceId) ?? 0) + 1)
  let done = false
  return () => {
    if (done) return
    done = true
    const next = (wipingWorkspaces.get(workspaceId) ?? 1) - 1
    if (next <= 0) wipingWorkspaces.delete(workspaceId)
    else wipingWorkspaces.set(workspaceId, next)
  }
}

export function isNativeWorkspaceHalted(workspaceId: string) {
  return halted.has(workspaceId)
}

/** Ledger hit an upgrade-required record: hold engine receiving/sealing and stop retry loops. */
export function setNativeWorkspaceHalted(workspaceId: string, nextHalted: boolean) {
  if (nextHalted) {
    halted.add(workspaceId)
    void attached
      .get(workspaceId)
      ?.handle.then((handle) => handle.setHalted(true))
      .catch(() => {})
    return
  }
  halted.delete(workspaceId)
}

export function attachedNativeWorkspace(workspaceId: string, accountId: string) {
  const entry = attached.get(workspaceId)
  return entry?.accountId === accountId ? entry.handle : undefined
}

export function rememberNativeWorkspace(
  workspaceId: string,
  accountId: string,
  handle: Promise<NativeEncryptedWorkspace>,
  expectedEpoch?: string,
  abort?: AbortController
): boolean {
  if (
    isNativeWorkspaceWiping(workspaceId) ||
    (expectedEpoch !== undefined && nativeWorkspaceEpoch(workspaceId) !== expectedEpoch)
  ) {
    abort?.abort()
    void handle.then((resolved) => resolved.close()).catch(() => {})
    return false
  }
  const previous = attached.get(workspaceId)
  if (previous && previous.handle !== handle) {
    previous.abort?.abort()
    void previous.handle.then((resolved) => resolved.close()).catch(() => {})
  }
  const entry = { accountId, handle, ...(abort ? { abort } : {}) }
  attached.set(workspaceId, entry)
  handle.catch(() => {
    if (attached.get(workspaceId) === entry) attached.delete(workspaceId)
  })
  return true
}

/** A key round or ledger ingest succeeded: reinstall (idempotent; failures retry on the next one). */
export function refreshNativeWorkspace(workspaceId: string) {
  halted.delete(workspaceId)
  void attached
    .get(workspaceId)
    ?.handle.then((handle) => handle.refresh())
    .catch(() => {})
}

/** The last reader left: stop reinstalling. Keys stay for other processes on the namespace. */
export function detachNativeWorkspace(workspaceId: string) {
  bumpWorkspaceEpoch(workspaceId)
  emitNativeAccessLost(workspaceId)
  halted.delete(workspaceId)
  const entry = attached.get(workspaceId)
  if (!entry) return
  attached.delete(workspaceId)
  entry.abort?.abort()
  void entry.handle.then((handle) => handle.close()).catch(() => {})
}

export function detachNativeAccount(accountId: string) {
  accountEpoch += 1
  emitBridgeEpochEvent({ kind: 'account', accountId, reason: 'account_detached' })
  for (const [workspaceId, entry] of [...attached]) {
    if (entry.accountId === accountId) detachNativeWorkspace(workspaceId)
  }
}

export function detachNativeAccountsExcept(accountId: string | null) {
  accountEpoch += 1
  emitBridgeEpochEvent({
    kind: 'account',
    ...(accountId ? { accountId } : {}),
    reason: accountId === null ? 'account_signed_out' : 'account_switched'
  })
  for (const [workspaceId, entry] of [...attached]) {
    if (entry.accountId !== accountId) detachNativeWorkspace(workspaceId)
  }
}

/** Closes every view and cached Meta/remote-doc port of `workspaceId` in main. */
export function emitNativeAccessLost(workspaceId: string) {
  for (const listener of [...accessLost]) listener(workspaceId)
}

export function emitNativeSenderWorkspaceClosed(senderId: number, workspaceId: string) {
  for (const listener of [...senderWorkspaceClosed]) listener(senderId, workspaceId)
}

export function onNativeSenderWorkspaceClosed(
  listener: (senderId: number, workspaceId: string) => void
) {
  senderWorkspaceClosed.add(listener)
  return () => senderWorkspaceClosed.delete(listener)
}

/** Removes the attachment for removal; views of the workspace close first. */
export async function takeNativeWorkspace(workspaceId: string) {
  bumpWorkspaceEpoch(workspaceId)
  emitNativeAccessLost(workspaceId)
  halted.delete(workspaceId)
  const entry = attached.get(workspaceId)
  attached.delete(workspaceId)
  entry?.abort?.abort()
  return entry?.handle.catch(() => undefined)
}

let catchUp: ((workspaceId: string) => void) | undefined
/** E2EE IPC owns main's ledger ingest and key receive; it installs this once. */
export function setNativeCatchUp(run: (workspaceId: string) => void) {
  catchUp = run
}
/** The engine holds a room it cannot open yet: one spaced ledger and key catch-up. */
export function catchUpNativeWorkspace(workspaceId: string) {
  catchUp?.(workspaceId)
}

let sealingHeldListener: ((workspaceId: string, held: boolean) => void) | undefined
/** E2EE IPC owns forwarding sealing-held hints to reader windows; it installs this once. */
export function setNativeSealingHeldListener(
  listener: (workspaceId: string, held: boolean) => void
) {
  sealingHeldListener = listener
}
/** Native keyring transitioned into or out of sealing held due to a missing current key. */
export function emitNativeSealingHeld(workspaceId: string, held: boolean) {
  try {
    sealingHeldListener?.(workspaceId, held)
  } catch {}
}

export function onNativeAccessLost(listener: (workspaceId: string) => void) {
  accessLost.add(listener)
  return () => accessLost.delete(listener)
}

/**
 * Subscribes synchronously to monotonic account and workspace access-fence
 * epoch bumps (sign-out, account switch, member removal, device revocation).
 */
export function onNativeBridgeEpochEvent(
  listener: (event: {
    kind: 'account' | 'workspace'
    workspaceId?: string
    accountId?: string
    reason: string
  }) => void
) {
  bridgeEpochListeners.add(listener)
  return () => bridgeEpochListeners.delete(listener)
}
