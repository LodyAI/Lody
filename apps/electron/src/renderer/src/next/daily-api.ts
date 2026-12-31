export interface DailyClient {
  workspaceId: string
  machineId: string
  userId: string
  revoked: AbortSignal
  doc<T>(data: unknown): Promise<T>
}

export interface OutlineRow {
  anchor: string
  depth: number
  text: string
  editable: boolean
  truncated: boolean
  todo: 'todo' | 'done' | null
  collapsed: boolean
  hasChildren: boolean
}

interface Page {
  version: string
  items: OutlineRow[]
  next: string | null
  operationId: string | null
  appliedOperationIds: string[]
  writable: boolean
  registered: boolean
}

type Todo = 'todo' | 'done' | 'none'
type Change =
  | { kind: 'append'; text: string }
  | { kind: 'replace'; anchor: string; start: 0; end: number; text: string }
  | { kind: 'setTodo'; anchor: string; state: Todo }
type Receipt = {
  operationId: string
  state: 'saved' | 'conflict' | 'unknown'
  anchor: string | null
}
type Draft = {
  change: Change
  version: string
  phase: 'draft' | 'conflict' | 'checking'
  pendingRead?: boolean
  operationId?: string
  resultAnchor?: string | null
}
export interface DailyScheduler {
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>
  clearTimeout(handle: ReturnType<typeof setTimeout>): void
}
type Problem = 'load' | 'watch' | 'denied' | 'full' | 'length' | 'moved'
export interface DailyState {
  page: Page | null
  draft: Draft | null
  busy: 'read' | 'write' | null
  problem: Problem | null
  saved: boolean
  hasPrevious: boolean
}

export const initialDailyState: DailyState = {
  page: null,
  draft: null,
  busy: 'read',
  problem: null,
  saved: false,
  hasPrevious: false
}

const encoder = new TextEncoder()
const pageSize = 20
const maxDrafts = 16
const maxWaitBusyRetries = 3
const waitBusyDelays = [250, 1000, 2000] as const
const defaultScheduler: DailyScheduler = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle)
}

export function localDay(now = new Date()) {
  return [
    String(now.getFullYear()).padStart(4, '0'),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0')
  ].join('-')
}

export function shiftDay(day: string, amount: number) {
  const date = new Date(day + 'T12:00:00')
  date.setDate(date.getDate() + amount)
  return localDay(date)
}

export function canEditRow(
  row?: OutlineRow
): row is OutlineRow & { editable: true; truncated: false } {
  return Boolean(row?.editable && !row.truncated)
}

function anchorOf(draft: Draft | null) {
  if (!draft) return null
  return draft.change.kind === 'append' ? (draft.resultAnchor ?? null) : draft.change.anchor
}

export function activeRow({ page, draft }: DailyState) {
  return page?.items.find((row) => row.anchor === anchorOf(draft))
}

export function canWrite(state: DailyState) {
  return (
    !!state.page?.writable &&
    !!state.page.operationId &&
    !state.busy &&
    state.problem !== 'watch' &&
    state.problem !== 'denied' &&
    state.problem !== 'load'
  )
}

export function canSave(state: DailyState) {
  const { draft, page } = state
  if (
    !draft ||
    !page ||
    !canWrite(state) ||
    state.problem === 'length' ||
    draft.phase !== 'draft' ||
    draft.version !== page.version
  )
    return false
  const { change } = draft
  if (change.kind === 'append') return !!change.text.trim()
  const row = activeRow(state)
  if (!canEditRow(row)) return false
  if (change.kind === 'setTodo') return (row.todo ?? 'none') !== change.state
  return change.text !== row.text && change.end === row.text.length
}

function isError(error: unknown, code: string) {
  return error instanceof Error && error.message === code
}

// One instance per renderer. Retain only bounded local input and unconfirmed
// operation IDs across panel closes. Never cache a page, handle or write ticket.
export function createDailyStore(options?: { scheduler?: DailyScheduler }) {
  const scheduler = options?.scheduler ?? defaultScheduler
  let owner = ''
  let signal: AbortSignal | undefined
  let records = new Map<string, Draft>()
  const clear = () => records.clear()
  let transitions = Promise.resolve()

  function transition(action: () => Promise<void>) {
    const next = transitions.then(action)
    transitions = next.catch(() => undefined)
    return next
  }

  const identity = (client: DailyClient) =>
    JSON.stringify([client.workspaceId, client.machineId, client.userId])
  function dailyView(client: DailyClient, date: string, emit: (state: DailyState) => void) {
    const key = identity(client)
    if (key !== owner) {
      clear()
      records = new Map()
      owner = key
    }
    if (signal !== client.revoked) {
      signal?.removeEventListener('abort', clear)
      signal = client.revoked
      signal.addEventListener('abort', clear, { once: true })
    }
    const drafts = records
    const state = { ...initialDailyState }
    let closed = false
    let visible = true
    let handle: string | null = null
    let start: string | null = null
    let history: (string | null)[] = []
    let waiting = false
    let refreshQueued = false
    let waitBusyRetries = 0
    let waitRetryTimer: ReturnType<typeof setTimeout> | null = null
    const live = () =>
      !closed && !client.revoked.aborted && records === drafts && client.revoked === signal

    function cancelWaitRetry() {
      if (waitRetryTimer !== null) {
        scheduler.clearTimeout(waitRetryTimer)
        waitRetryTimer = null
      }
    }

    function publish() {
      if (!live()) return
      state.hasPrevious = history.length > 0 || start !== null
      emit({ ...state })
    }

    function keep(draft: Draft | null) {
      state.draft = draft
      if (draft) drafts.set(date, draft)
      else drafts.delete(date)
    }

    async function release(id: string) {
      await client.doc<null>({ op: 'close', handle: id }).catch(() => undefined)
    }

    function close() {
      if (closed) return
      closed = true
      cancelWaitRetry()
      client.revoked.removeEventListener('abort', deny)
      const id = handle
      handle = null
      if (id !== null) void transition(() => release(id))
    }

    function deny() {
      drafts.clear()
      close()
      emit({ ...initialDailyState, problem: 'denied', busy: null })
    }

    // An outstanding wait belongs only to this handle. A notification racing
    // a read or edit queues one new observation, never another write.
    function observe() {
      if (
        !live() ||
        !visible ||
        !handle ||
        !state.page ||
        state.busy ||
        state.problem === 'watch' ||
        state.problem === 'load'
      ) {
        cancelWaitRetry()
        return
      }
      if (refreshQueued) {
        cancelWaitRetry()
        void read()
        return
      }
      if (waiting || waitRetryTimer !== null) return
      waiting = true
      const version = state.page.version
      void client
        .doc<{ changed: boolean }>({ op: 'wait', handle, version })
        .then(
          ({ changed }) => {
            waitBusyRetries = 0
            if (live() && changed && version === state.page?.version) refreshQueued = true
          },
          (error: unknown) => {
            if (!live()) return
            if (isError(error, 'unauthorized')) return deny()
            if (version !== state.page?.version || state.busy) return
            if (isError(error, 'stale')) {
              waitBusyRetries = 0
              refreshQueued = true
            } else if (isError(error, 'busy') && visible && waitBusyRetries < maxWaitBusyRetries) {
              const delay =
                waitBusyDelays[waitBusyRetries] ?? waitBusyDelays[waitBusyDelays.length - 1]
              waitBusyRetries += 1
              waitRetryTimer = scheduler.setTimeout(() => {
                waitRetryTimer = null
                observe()
              }, delay)
            } else {
              waitBusyRetries = 0
              state.problem = 'watch'
              publish()
            }
          }
        )
        .finally(() => {
          waiting = false
          observe()
        })
    }

    async function read(anchor = start, trail = history, after?: string) {
      if (!live() || !handle || state.busy) return
      cancelWaitRetry()
      const id = handle
      const oldPage = state.page
      const pending = drafts.get(date)
      const operationIds = pending?.operationId ? [pending.operationId] : []
      const request = (position: { anchor?: string; after?: string; version?: string }) =>
        client.doc<Page>({
          op: 'read',
          handle: id,
          limit: pageSize,
          ...position,
          ...(operationIds.length ? { operationIds } : {})
        })
      refreshQueued = false
      state.busy = 'read'
      state.problem = null
      publish()
      try {
        let next: Page
        try {
          next = await request(
            after ? { after, version: oldPage?.version } : anchor ? { anchor } : {}
          )
        } catch (error) {
          if (!live() || !isError(error, 'stale') || (!after && !anchor)) throw error
          // The cursor or stable row disappeared. Never use the first row of
          // the replacement page as the target of an existing edit.
          anchor = null
          trail = []
          after = undefined
          next = await request({})
          state.problem = 'moved'
        }
        if (!live()) return
        start = after ? (next.items[0]?.anchor ?? null) : anchor
        history = trail
        state.page = next
        const draft = drafts.get(date)
        if (
          draft?.operationId &&
          operationIds.includes(draft.operationId) &&
          next.appliedOperationIds.includes(draft.operationId)
        ) {
          keep(null)
          state.saved = true
        } else if (draft) {
          if (draft.phase === 'draft' && draft.version !== next.version) {
            if (draft.change.kind === 'append' && draft.pendingRead && !draft.operationId) {
              const { pendingRead: _pendingRead, ...rebased } = draft
              keep({ ...rebased, version: next.version })
            } else {
              keep({ ...draft, phase: 'conflict' })
            }
          } else if (draft.pendingRead) {
            const { pendingRead: _pendingRead, ...settled } = draft
            keep(settled)
          } else {
            keep(draft)
          }
        }
        waitBusyRetries = 0
      } catch (error) {
        if (!live()) return
        if (isError(error, 'unauthorized')) return deny()
        state.page = null
        state.problem = 'load'
      } finally {
        if (live()) {
          state.busy = null
          publish()
          observe()
        }
      }
    }

    async function open() {
      if (client.revoked.aborted) return deny()
      if (!live()) return
      state.draft = drafts.get(date) ?? null
      client.revoked.addEventListener('abort', deny, { once: true })
      await transition(async () => {
        if (!live()) return
        try {
          const result = await client.doc<{ handle: string }>({
            op: 'open',
            binding: 'dailyOutline',
            date
          })
          if (!live()) return release(result.handle)
          handle = result.handle
          state.busy = null
        } catch (error) {
          if (!live()) return
          if (isError(error, 'unauthorized')) return deny()
          state.problem = 'load'
          state.busy = null
          publish()
        }
      })
      if (live() && handle) await read(anchorOf(state.draft))
    }

    async function save() {
      const { page, draft } = state
      if (!live() || !handle || !page?.operationId || !draft || !canSave(state)) return
      const { change } = draft
      const { operationId, version } = page
      if (
        change.kind !== 'setTodo' &&
        (encoder.encode(change.text).length > 4096 || /\p{Surrogate}/u.test(change.text))
      ) {
        state.problem = 'length'
        publish()
        return
      }
      // Consume the ticket before dispatch. Closing or losing this connection
      // leaves the original operation available only for read-back verification.
      state.busy = 'write'
      state.page = { ...page, operationId: null }
      state.problem = null
      state.saved = false
      keep({ ...draft, phase: 'checking', operationId })
      publish()
      let seek = start
      try {
        const reply = await client.doc<Receipt>({
          op: 'edit',
          handle,
          version,
          operationId,
          change
        })
        if (!live()) return
        if (reply.operationId === operationId) {
          if (reply.state === 'conflict') {
            keep({ ...draft, phase: 'conflict' })
          } else if (reply.state === 'saved') {
            keep({ ...draft, phase: 'checking', operationId, resultAnchor: reply.anchor })
            if (
              change.kind === 'append' &&
              reply.anchor &&
              (page.next || page.items.length >= pageSize)
            ) {
              seek = reply.anchor
            }
          }
        }
      } catch (error) {
        if (!live()) return
        if (isError(error, 'unauthorized')) return deny()
        // Unknown, including a lost reply. Only a read can clear the echo.
      }
      if (!live()) return
      state.busy = null
      await read(seek, seek === start ? history : [...history, start].slice(-32))
    }

    function begin(change: Change) {
      if (!live() || state.draft || !state.page) return
      const typing =
        change.kind === 'append' &&
        state.busy === 'read' &&
        state.page.writable &&
        state.page.operationId
      if (!typing && !canWrite(state)) return
      if (drafts.size >= maxDrafts) {
        state.problem = 'full'
        publish()
        return
      }
      state.saved = false
      state.problem = null
      keep({
        version: state.page.version,
        phase: 'draft',
        change,
        ...(typing ? { pendingRead: true } : {})
      })
      publish()
    }

    function edit(anchor: string) {
      const row = state.page?.items.find((item) => item.anchor === anchor)
      if (canEditRow(row)) {
        begin({ kind: 'replace', anchor, text: row.text, start: 0, end: row.text.length })
      }
    }

    function text(value: string) {
      if (!live() || state.busy === 'write' || !state.page?.writable) return
      const draft = state.draft
      if (draft?.phase === 'checking' || draft?.change.kind === 'setTodo') return
      if (value.length > 8192) {
        state.problem = 'length'
        publish()
        return
      }
      if (!draft) {
        if (value) begin({ kind: 'append', text: value })
        return
      }
      if (state.problem === 'length') state.problem = null
      keep(
        !value && draft.change.kind === 'append'
          ? null
          : { ...draft, change: { ...draft.change, text: value } }
      )
      publish()
    }

    async function todo(anchor: string, target: Todo) {
      if (state.draft || !canEditRow(state.page?.items.find((row) => row.anchor === anchor))) return
      begin({ kind: 'setTodo', anchor, state: target })
      await save()
    }

    function rebase() {
      const { page, draft } = state
      if (!live() || !page || !canWrite(state) || draft?.phase !== 'conflict') return
      const { change } = draft
      const row = activeRow(state)
      if (change.kind !== 'append' && !canEditRow(row)) return
      keep({
        version: page.version,
        phase: 'draft',
        change: change.kind === 'replace' && row ? { ...change, end: row.text.length } : change
      })
      publish()
    }

    function cancel() {
      if (!live() || state.draft?.phase === 'checking') return
      keep(null)
      if (state.problem === 'length') state.problem = null
      publish()
    }

    return {
      open,
      close,
      save,
      edit,
      text,
      rebase,
      todo,
      cancel,
      locate() {
        const anchor = anchorOf(state.draft)
        if (anchor && state.draft?.phase === 'conflict') return read(anchor, [])
      },
      next() {
        if (state.draft || !state.page?.next) return
        return read(null, [...history, start].slice(-32), state.page.next)
      },
      previous() {
        if (!state.draft) return read(history.at(-1) ?? null, history.slice(0, -1))
      },
      first() {
        if (!state.draft) return read(null, [])
      },
      refresh() {
        if (!live() || state.busy) return
        if (handle) return read()
        state.busy = 'read'
        publish()
        return open()
      },
      setVisible(show: boolean) {
        visible = show
        if (!show) {
          cancelWaitRetry()
          return
        }
        if (!live()) return
        cancelWaitRetry()
        waitBusyRetries = 0
        refreshQueued = true
        observe()
      }
    }
  }

  return Object.assign(dailyView, {
    resumeDate(client: DailyClient) {
      if (!client.revoked.aborted && identity(client) === owner) {
        return Array.from(records.keys()).at(-1) ?? localDay()
      }
      return localDay()
    }
  })
}

export type DailyView = ReturnType<ReturnType<typeof createDailyStore>>
