export interface ProviderEntry {
  agentType: string
  name: string
  configId: string | null
  detected: boolean
  status: 'available' | 'preparing' | 'awaitingAuth' | 'failed' | 'added' | 'unavailable'
}

type Login =
  | { status: 'starting' | 'checking' | 'verified' | 'failed' }
  | { status: 'installing'; percent: number | null }
  | { status: 'authorize'; url: string; userCode: string | null }

type Action = 'add' | 'retry' | 'cancelSetup'
type Call = <T>(action: string, data: unknown) => Promise<T>

export function providerApi(call: Call) {
  return {
    list: () => call<{ items: ProviderEntry[] }>('nextProvider', { action: 'list' }),
    change: (action: Action, { agentType, configId }: ProviderEntry) =>
      call<null>(
        'nextProvider',
        action === 'add' ? { action, agentType } : { action, agentType, configId }
      ),
    signIn: ({ agentType, configId }: ProviderEntry) =>
      call<{ ticket: string }>('nextProvider', { action: 'signIn', agentType, configId }),
    progress: (ticket: string) => call<Login>('nextProvider', { action: 'progress', ticket }),
    cancel: (ticket: string) => call<null>('nextProvider', { action: 'cancelSignIn', ticket })
  }
}

export interface SetupState {
  items: ProviderEntry[]
  current: ProviderEntry | null
  busy: Action | 'list' | 'signIn' | 'cancelSignIn' | null
  login: Login | null
  error: 'request' | 'signIn' | null
}

export const initialSetup: SetupState = {
  items: [],
  current: null,
  busy: 'list',
  login: null,
  error: null
}

export type AgentChoice = { id: string; name: string }

function choose(items: ProviderEntry[], selected?: string): ProviderEntry | null {
  return (
    items.find((row) => row.agentType === selected) ??
    items.find((row) => ['awaitingAuth', 'preparing', 'failed'].includes(row.status)) ??
    items.find((row) => row.status === 'available' && row.detected) ??
    items.find((row) => row.status === 'available') ??
    items.find((row) => row.status === 'added') ??
    items[0] ??
    null
  )
}

// Each mounted panel owns one transient login. Only the daemon owns the
// persistent setup, so closing a panel does not discard a pending configuration.
export function providerFlow(
  api: ReturnType<typeof providerApi>,
  emit: (state: SetupState) => void,
  ready: (choice: AgentChoice) => void
) {
  let state = initialSetup
  let version = 0
  let closed = false
  let ticket: string | null = null

  function update(change: Partial<SetupState>) {
    if (closed) return
    state = { ...state, ...change }
    emit(state)
  }

  function stale(v: number) {
    return closed || version !== v
  }

  function release(token: string) {
    // Unmounting cannot show an error. Connection teardown also stops its login.
    void api.cancel(token).catch(() => undefined)
  }

  function select(row: ProviderEntry | null) {
    if (!closed && !state.busy && !state.login && row?.status === 'added' && row.configId) {
      ready({ id: row.configId, name: row.name })
    }
  }

  async function load(action?: Action, silent = false) {
    if (closed || state.login) return
    const row = state.current
    if (action && (!row || state.busy)) return
    const v = ++version
    if (!silent) update({ busy: action ?? 'list', error: null })
    try {
      if (action && row) await api.change(action, row)
      if (stale(v)) return
      const { items } = await api.list()
      if (stale(v)) return
      update({ items, current: choose(items, row?.agentType), busy: null, error: null })
    } catch {
      if (!stale(v)) update({ busy: null, error: 'request' })
    }
  }

  async function signIn() {
    const row = state.current
    if (closed || !row?.configId || state.busy || state.login) return
    const v = ++version
    update({ busy: 'signIn', error: null })
    try {
      const reply = await api.signIn(row)
      if (stale(v)) return release(reply.ticket)
      ticket = reply.ticket
      update({ busy: null, login: { status: 'starting' } })
    } catch {
      if (!stale(v)) update({ busy: null, error: 'signIn' })
    }
  }

  async function cancel() {
    if (closed || !ticket || state.busy) return
    const v = ++version
    const token = ticket
    update({ busy: 'cancelSignIn', login: null, error: null })
    try {
      await api.cancel(token)
      if (stale(v)) return
      ticket = null
      await load()
    } catch {
      if (!stale(v)) update({ busy: null, login: { status: 'checking' }, error: 'request' })
    }
  }

  async function poll() {
    if (closed || state.busy) return
    if (!ticket) return load(undefined, true)
    const v = ++version
    const row = state.current
    try {
      const login = await api.progress(ticket)
      if (stale(v)) return
      if (login.status !== 'verified' && login.status !== 'failed') {
        update({ login, error: null })
        return
      }
      const { items } = await api.list()
      if (stale(v)) return
      ticket = null
      const current = choose(items, row?.agentType)
      const published =
        login.status === 'verified' &&
        current?.status === 'added' &&
        !!current.configId &&
        current.configId === row?.configId &&
        current.agentType === row?.agentType
      update({ items, current, login: null, error: published ? null : 'signIn' })
      if (published) select(current)
    } catch {
      if (!stale(v)) update({ login: { status: 'checking' }, error: 'request' })
    }
  }

  return {
    load,
    poll,
    signIn,
    cancel,
    use: () => select(state.current),
    pick(agentType: string) {
      if (closed || state.busy || state.login) return
      version++
      update({ current: choose(state.items, agentType), error: null })
    },
    close() {
      closed = true
      if (ticket) release(ticket)
      ticket = null
      state = initialSetup
    }
  }
}
