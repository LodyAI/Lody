export const RELATIONS_MAX_ID_BYTES = 128
export const RELATIONS_MAX_CURSOR_BYTES = 512
export const RELATIONS_PAGE_LIMIT = 20

export type ParentSource = 'physical' | 'explicit' | 'detached' | 'openedBy' | 'none'

export type RelationEdge =
  | {
      status: 'available'
      navigable: true
      id: string
      title: string
      sessionState: string
      archived: boolean
      isTabClosed: boolean
      collaborationStopped: boolean
    }
  | {
      status: 'unavailable'
      navigable: false
    }

export interface RelationSessionInfo {
  id: string
  title: string
  status: string
  archived: boolean
  isTabClosed: boolean
  collaborationStopped: boolean
  activeTurnId?: string
}

export interface RelationRunnable {
  isRoot: boolean
  archived: boolean
  isTabClosed: boolean
  collaborationStopped: boolean
  effectiveCollaborationStopped: boolean
  collaborationStoppedCoverage: 'complete' | 'partial'
  hasPendingWork: boolean
  pendingCheck: 'metadataOnly'
  canSend: boolean
  canStop: boolean
  canArchive: boolean
  archiveScope: 'containmentOnly'
  canRestore: boolean
  canSetParent: boolean
}

export type ChildKind = 'physical' | 'logical'

export interface RelationChildItem {
  id: string
  kind: ChildKind
  title: string
  sessionState: string
  archived: boolean
  isTabClosed: boolean
  collaborationStopped: boolean
  navigable: true
}

export interface RelationChildren {
  coverage: 'unavailable' | 'complete' | 'partial'
  reason?: string
  items: RelationChildItem[]
  nextCursor?: string
}

export interface RelationsChildrenResult {
  op: 'children'
  sessionId: string
  revision: number
  coverage: 'complete' | 'partial'
  items: RelationChildItem[]
  nextCursor?: string
}

export interface RelationsGetResult {
  op: 'get'
  revision: number
  session: RelationSessionInfo
  runnable: RelationRunnable
  parentSource: ParentSource
  parentSession?: RelationEdge
  parentConversation?: RelationEdge
  openedBy?: RelationEdge
  openedByRoot?: RelationEdge
  openedByNavigable: boolean
  ancestors: RelationEdge[]
  ancestorsTruncated: boolean
  cycleDetected: boolean
  children: RelationChildren
}

export type DelegationStateFilter = 'active' | 'finished'

export type DelegationTarget =
  | {
      status: string
      accessible: true
      navigable: true
      sessionId: string
      title: string
      sessionState: string
      archived: boolean
    }
  | {
      status: string
      accessible: false
      navigable: false
    }

export interface DelegationItem {
  operationId: string
  kind: string
  state: string
  createdAt?: string
  deadlineAt?: string
  finishedAt?: string
  targets: DelegationTarget[]
}

export type DelegationsResult =
  | {
      op: 'delegations'
      ok: true
      sessionId: string
      delegations: DelegationItem[]
      nextCursor?: string
    }
  | {
      op: 'delegations'
      ok: false
      errorCode: string
      error: string
      retryable: boolean
    }

export type RelationsRequest =
  | { op: 'get'; sessionId: string }
  | { op: 'children'; sessionId: string; limit?: number; cursor?: string }
  | {
      op: 'delegations'
      sessionId: string
      state?: DelegationStateFilter
      limit?: number
      cursor?: string
    }

export type RelationsCall = <T>(data: unknown) => Promise<T>

/** Returns the target session ID only when an edge is explicitly available and navigable. */
export function navigableEdgeId(edge: RelationEdge | undefined, allow = true): string | null {
  if (!allow || !edge || edge.status !== 'available' || edge.navigable !== true) return null
  const id = edge.id.trim()
  return id.length > 0 && id.length <= RELATIONS_MAX_ID_BYTES ? id : null
}

/** Returns the target session ID only when a delegation target is accessible and navigable. */
export function navigableTargetId(target: DelegationTarget): string | null {
  if (target.accessible !== true || target.navigable !== true) return null
  const id = target.sessionId.trim()
  return id.length > 0 && id.length <= RELATIONS_MAX_ID_BYTES ? id : null
}

/** Enforces the contract rule that `openedBy` is unnavigable when `openedByRoot` is unavailable. */
export function isOpenedByNavigable(
  data: Pick<RelationsGetResult, 'openedBy' | 'openedByRoot' | 'openedByNavigable'>
): boolean {
  if (!data.openedByNavigable) return false
  if (data.openedByRoot && data.openedByRoot.status !== 'available') return false
  return navigableEdgeId(data.openedBy) !== null
}

/** Returns the child session ID only when the child item is explicitly navigable. */
export function navigableChildId(item: RelationChildItem | undefined): string | null {
  if (!item || item.navigable !== true) return null
  const id = item.id.trim()
  return id.length > 0 && id.length <= RELATIONS_MAX_ID_BYTES ? id : null
}

/**
 * Appends a paginated `children` response only when it matches the active Meta revision.
 * On a revision mismatch, refuses to splice old and new cuts together.
 */
export function mergeChildrenPage(
  current: { revision: number; items: RelationChildItem[] },
  page: RelationsChildrenResult
):
  | {
      ok: true
      revision: number
      coverage: 'complete' | 'partial'
      items: RelationChildItem[]
      nextCursor?: string
    }
  | { ok: false; reason: 'staleRevision' } {
  if (page.revision !== current.revision) {
    return { ok: false, reason: 'staleRevision' }
  }
  const seen = new Set(current.items.map((item) => item.id))
  const merged = [...current.items]
  for (const item of page.items) {
    if (!seen.has(item.id)) {
      seen.add(item.id)
      merged.push(item)
    }
  }
  return {
    ok: true,
    revision: page.revision,
    coverage: page.coverage,
    items: merged,
    ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {})
  }
}

export function isStaleRelationsError(error: unknown): boolean {
  return error instanceof Error && error.message.trim().toLowerCase() === 'stale'
}

export function relationsApi(call: RelationsCall) {
  return {
    get: (sessionId: string) => call<RelationsGetResult>({ op: 'get', sessionId }),
    children: (sessionId: string, params?: { limit?: number; cursor?: string }) => {
      const req: Extract<RelationsRequest, { op: 'children' }> = {
        op: 'children',
        sessionId
      }
      if (params?.limit !== undefined) {
        req.limit = Math.min(RELATIONS_PAGE_LIMIT, Math.max(1, Math.trunc(params.limit)))
      }
      if (params?.cursor !== undefined) req.cursor = params.cursor
      return call<RelationsChildrenResult>(req)
    },
    delegations: (
      sessionId: string,
      params?: { state?: DelegationStateFilter; limit?: number; cursor?: string }
    ) => {
      const req: Extract<RelationsRequest, { op: 'delegations' }> = {
        op: 'delegations',
        sessionId
      }
      if (params?.state !== undefined) req.state = params.state
      if (params?.limit !== undefined) {
        req.limit = Math.min(RELATIONS_PAGE_LIMIT, Math.max(1, Math.trunc(params.limit)))
      }
      if (params?.cursor !== undefined) req.cursor = params.cursor
      return call<DelegationsResult>(req)
    }
  }
}
