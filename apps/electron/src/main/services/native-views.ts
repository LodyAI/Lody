/**
 * Window-owned native views and the per-workspace access fence. A view is
 * registered only after it is established, and only if neither its window nor the
 * workspace's access went away meanwhile; a reply started before an access loss is
 * discarded. Owners are opaque keys (a window's `WebContents` in main).
 */
export type NativeViewReleaseReason = 'explicit' | 'invalidated' | 'owner-dropped'

export interface NativeViews<Owner extends object> {
  /** The workspace's access generation, read before admission. */
  generation(workspaceId: string): number
  /** Throws `native_access_lost` when access was lost since `generation`. */
  check(workspaceId: string, generation: number): void
  /** Runs one reply; an access loss or sender loss before or during it discards the reply. */
  fenced<A>(
    workspaceId: string,
    work: (check: () => void) => Promise<A>,
    isOwnerAlive?: () => boolean
  ): Promise<A>
  /**
   * Establishes a view and registers it. A window or access loss during
   * establishment releases the view and fails; a failed `ready` unregisters it.
   */
  establish<A>(input: {
    owner: Owner
    workspaceId: string
    generation: number
    observationId: string
    bucket?: string
    limit: number
    isOwnerAlive?: () => boolean
    start: () => Promise<{
      release: (reason: NativeViewReleaseReason) => void
      ready?: Promise<unknown>
      value: A
    }>
  }): Promise<A>
  /** Releases one of the owner's views. */
  release(owner: Owner, observationId: string): void
  /** Releases every view of an owner whose document went away. */
  drop(owner: Owner): void
  dropWorkspace(owner: Owner, workspaceId: string): void
  /** Access loss: every view of the workspace closes and replies in flight are discarded. */
  loseAccess(workspaceId: string): void
}

type OwnedView = {
  readonly release: (reason: NativeViewReleaseReason) => void
  readonly workspaceId: string
  readonly bucket: string
}

type OwnerState = {
  readonly views: Map<string, OwnedView>
  readonly pendingBuckets: Map<string, number>
  readonly pendingIds: Set<string>
  readonly workspaceGenerations: Map<string, number>
}

function countInBucket(owned: ReadonlyMap<string, OwnedView>, bucket: string): number {
  let count = 0
  for (const entry of owned.values()) {
    if (entry.bucket === bucket) count += 1
  }
  return count
}

function safeRelease(
  release: (reason: NativeViewReleaseReason) => void,
  reason: NativeViewReleaseReason
): void {
  try {
    release(reason)
  } catch {}
}

export function createNativeViews<Owner extends object>(): NativeViews<Owner> {
  const owners = new Map<Owner, OwnerState>()
  const generations = new Map<string, number>()
  const generation = (workspaceId: string) => generations.get(workspaceId) ?? 0
  const check = (workspaceId: string, at: number) => {
    if (generation(workspaceId) !== at) throw new Error('native_access_lost')
  }
  return {
    generation,
    check,
    async fenced(workspaceId, work, isOwnerAlive) {
      const at = generation(workspaceId)
      const verify = () => {
        check(workspaceId, at)
        if (isOwnerAlive && !isOwnerAlive()) throw new Error('native_access_lost')
      }
      verify()
      const result = await work(verify)
      verify()
      return result
    },
    async establish({
      owner,
      workspaceId,
      generation: at,
      observationId,
      bucket = 'default',
      limit,
      isOwnerAlive,
      start
    }) {
      check(workspaceId, at)
      if (isOwnerAlive && !isOwnerAlive()) throw new Error('native_meta_view_closed')
      let state = owners.get(owner)
      if (!state) {
        state = {
          views: new Map(),
          pendingBuckets: new Map(),
          pendingIds: new Set(),
          workspaceGenerations: new Map()
        }
        owners.set(owner, state)
      }
      const ownerWsGen = state.workspaceGenerations.get(workspaceId) ?? 0
      const pendingInBucket = state.pendingBuckets.get(bucket) ?? 0
      if (
        state.views.has(observationId) ||
        state.pendingIds.has(observationId) ||
        countInBucket(state.views, bucket) + pendingInBucket >= limit
      ) {
        throw new Error('native_meta_view_denied')
      }
      state.pendingBuckets.set(bucket, pendingInBucket + 1)
      state.pendingIds.add(observationId)
      let reserved = true
      const releaseReservation = () => {
        if (!reserved) return
        reserved = false
        state.pendingIds.delete(observationId)
        const next = (state.pendingBuckets.get(bucket) ?? 1) - 1
        if (next <= 0) state.pendingBuckets.delete(bucket)
        else state.pendingBuckets.set(bucket, next)
      }
      try {
        const { release, ready, value } = await start()
        if (owners.get(owner) !== state || (isOwnerAlive && !isOwnerAlive())) {
          void ready?.catch(() => {})
          safeRelease(release, 'owner-dropped')
          throw new Error('native_meta_view_closed')
        }
        if ((state.workspaceGenerations.get(workspaceId) ?? 0) !== ownerWsGen) {
          void ready?.catch(() => {})
          safeRelease(release, 'invalidated')
          throw new Error('native_access_lost')
        }
        if (generation(workspaceId) !== at) {
          void ready?.catch(() => {})
          safeRelease(release, 'explicit')
          throw new Error('native_access_lost')
        }
        releaseReservation()
        if (state.views.has(observationId) || countInBucket(state.views, bucket) >= limit) {
          void ready?.catch(() => {})
          safeRelease(release, 'explicit')
          throw new Error('native_meta_view_denied')
        }
        const entry: OwnedView = { release, workspaceId, bucket }
        state.views.set(observationId, entry)
        if (ready) {
          try {
            await ready
          } catch (error) {
            if (state.views.get(observationId) === entry) {
              state.views.delete(observationId)
              safeRelease(release, 'explicit')
            }
            throw error
          }
        }
        if (generation(workspaceId) !== at) {
          if (state.views.get(observationId) === entry) {
            state.views.delete(observationId)
            safeRelease(release, 'explicit')
          }
          throw new Error('native_access_lost')
        }
        if (owners.get(owner) !== state || (isOwnerAlive && !isOwnerAlive())) {
          if (state.views.get(observationId) === entry) {
            state.views.delete(observationId)
            safeRelease(release, 'owner-dropped')
          }
          throw new Error('native_meta_view_closed')
        }
        if ((state.workspaceGenerations.get(workspaceId) ?? 0) !== ownerWsGen) {
          if (state.views.get(observationId) === entry) {
            state.views.delete(observationId)
            safeRelease(release, 'invalidated')
          }
          throw new Error('native_access_lost')
        }
        if (state.views.get(observationId) !== entry) throw new Error('native_meta_view_closed')
        return value
      } finally {
        releaseReservation()
      }
    },
    release(owner, observationId) {
      const state = owners.get(owner)
      const entry = state?.views.get(observationId)
      if (!entry) return
      state?.views.delete(observationId)
      safeRelease(entry.release, 'explicit')
    },
    drop(owner) {
      const state = owners.get(owner)
      if (!state) return
      owners.delete(owner)
      for (const entry of state.views.values()) safeRelease(entry.release, 'owner-dropped')
      state.views.clear()
    },
    dropWorkspace(owner, workspaceId) {
      const state = owners.get(owner)
      if (!state) return
      state.workspaceGenerations.set(
        workspaceId,
        (state.workspaceGenerations.get(workspaceId) ?? 0) + 1
      )
      for (const [observationId, entry] of [...state.views]) {
        if (entry.workspaceId === workspaceId) {
          state.views.delete(observationId)
          safeRelease(entry.release, 'invalidated')
        }
      }
    },
    loseAccess(workspaceId) {
      generations.set(workspaceId, generation(workspaceId) + 1)
      for (const state of owners.values()) {
        for (const [observationId, entry] of [...state.views]) {
          if (entry.workspaceId === workspaceId) {
            state.views.delete(observationId)
            safeRelease(entry.release, 'invalidated')
          }
        }
      }
    }
  }
}
