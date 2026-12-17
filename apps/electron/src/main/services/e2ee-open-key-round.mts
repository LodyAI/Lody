import { Effect } from 'effect'
import type { E2eeRuntimeStatus } from '@lody/platform'
import { startOpenKeyRound, type OpenKeyRoundSlot } from '@lody/e2ee-client/open-key-round'
import type { AuthService } from './auth-service'
import type { DesktopKeyDeliveryPorts, KeyDeliveryScope } from './e2ee-key-delivery.mjs'

type Identity = ReturnType<AuthService['getCachedSessionIdentity']>

/**
 * After a window opens a workspace, one background round supplies the current key to the
 * active devices that still lack it, on the portable host's schedule. Main owns it, so
 * windows on one workspace share it. It takes no reader: closing the last window, an
 * account change or quit closes the workspace, which aborts and drains the round.
 * A round never borrows a later login, while the limit spans both. Failures stay quiet;
 * the next open after the interval tries again.
 */
export interface DesktopOpenKeyRoundPorts extends Pick<
  DesktopKeyDeliveryPorts,
  'now' | 'timers' | 'cloud' | 'run'
> {
  identity(): Identity
  /** An owner turn bound to the sign-in the workspace was opened under. */
  scope(workspaceId: string, identity: Identity): KeyDeliveryScope
}

/** Main's own readers have ids below one. */
const isWindowReader = (reader: number) => reader > 0

export function makeDesktopOpenKeyRound(ports: DesktopOpenKeyRoundPorts) {
  const slots = new Map<
    string,
    OpenKeyRoundSlot & { readonly generation: number; done: Promise<void> }
  >()
  const keyOf = (accountId: string, workspaceId: string) => `${accountId}\n${workspaceId}`
  const promised = <A extends unknown>(work: () => Promise<A>) =>
    Effect.tryPromise({ try: work, catch: (cause) => cause })
  const sleep = (ms: number) =>
    Effect.callback<void>((resume) => {
      const timers = ports.timers()
      const timer = timers.set(() => resume(Effect.void), ms)
      return Effect.sync(() => timers.clear(timer))
    })

  function schedule(workspaceId: string, opened: E2eeRuntimeStatus) {
    const identity = ports.identity()
    const accountId = identity.userId
    if (!accountId) return
    const key = keyOf(accountId, workspaceId)
    let slot = slots.get(key)
    if (!slot || slot.generation !== identity.generation) {
      slot = {
        generation: identity.generation,
        running: false,
        due: slot?.due ?? 0,
        done: Promise.resolve()
      }
      slots.set(key, slot)
    }
    const round = startOpenKeyRound(
      slot,
      opened,
      (begin) =>
        Effect.gen(function* () {
          const latest = ports.identity()
          if (latest.userId !== accountId || latest.generation !== identity.generation)
            return yield* Effect.fail(new Error('e2ee_account_mismatch'))
          const cloud = yield* promised(() => ports.cloud())
          if (cloud.accountId !== accountId)
            return yield* Effect.fail(new Error('e2ee_account_mismatch'))
          const { client } = cloud
          const work = yield* promised(() =>
            ports.scope(
              workspaceId,
              identity
            )((owner) =>
              [...(owner.readers.get(workspaceId)?.keys() ?? [])].some(isWindowReader)
                ? Effect.map(owner.bootstrap.deviceCredential(workspaceId), (credential) =>
                    owner.host.keyRound(
                      workspaceId,
                      (signal) => client.mailbox({ workspaceId, credential }, signal),
                      (signal) => client.staging({ workspaceId, credential }, signal),
                      (signal) => (request) => client.history(request, signal),
                      'supply'
                    )
                  )
                : Effect.fail(new Error('e2ee_not_open'))
            )
          )
          yield* begin
          return yield* promised(() => ports.run(accountId, work))
        }),
      { sleep, now: Effect.sync(() => ports.now()) }
    )
    if (round)
      slot.done = Effect.runPromise(round).then(
        () => undefined,
        () => undefined
      )
  }
  /** Never awaited by the open, and never fails it: the window already has its reader. */
  function start(workspaceId: string, opened: E2eeRuntimeStatus) {
    try {
      schedule(workspaceId, opened)
    } catch {
      return
    }
  }
  /** Synchronization point for the owning tests. */
  const idle = (accountId: string, workspaceId: string) =>
    slots.get(keyOf(accountId, workspaceId))?.done ?? Promise.resolve()
  return { start, idle }
}
