export type PendingItemState = 'inFlight' | 'unconfirmed'

export interface PendingItem {
  inputId: string
  sessionId: string
  recordedAtMs: number
  updatedAtMs: number
  state: PendingItemState
}

export interface PendingPage {
  items: PendingItem[]
  nextCursor: string | null
  hasMore: boolean
  totalUnresolved: number
}

export interface PendingDismissResult {
  removed: boolean
  receipt: string | null
}

export type NextCall = <T>(action: string, data: unknown) => Promise<T>

export interface PendingApi {
  list: (sessionId: string, cursor?: string, limit?: number) => Promise<PendingPage>
  dismiss: (sessionId: string, inputId: string) => Promise<PendingDismissResult>
}

export const PENDING_PAGE_LIMIT = 20

export function pendingApi(call: NextCall): PendingApi {
  return {
    list: (sessionId, cursor, limit = PENDING_PAGE_LIMIT) =>
      call<PendingPage>('nextPending', {
        op: 'list',
        sessionId,
        limit,
        ...(cursor !== undefined ? { cursor } : {})
      }),
    dismiss: (sessionId, inputId) =>
      call<PendingDismissResult>('nextPending', {
        op: 'dismiss',
        sessionId,
        inputId
      })
  }
}
