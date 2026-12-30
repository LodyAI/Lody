export const TERMINAL_INPUT_MAX_BYTES = 16_384
export const TERMINAL_POLL_TIMEOUT_MS = 1_500

export interface TerminalEntry {
  terminalId: string
  title: string
  attached: boolean
}
export interface TerminalAttachResult {
  terminalId: string
  title: string
  scrollback: string
  truncated: boolean
}
export type TerminalEvent =
  | { type: 'data'; terminalId: string; data: string; replay?: boolean }
  | { type: 'title'; terminalId: string; title: string }
  | { type: 'exit'; terminalId: string; exitCode: number; signal?: string }
export interface TerminalPollResult {
  events: TerminalEvent[]
  truncated: boolean
  dropped: number
}
export type TerminalRequest =
  | { op: 'list'; sessionId: string }
  | { op: 'open'; sessionId: string; cols?: number; rows?: number }
  | { op: 'attach'; sessionId: string; terminalId: string; cols?: number; rows?: number }
  | { op: 'input'; sessionId: string; terminalId: string; data: string }
  | { op: 'resize'; sessionId: string; terminalId: string; cols: number; rows: number }
  | { op: 'detach'; sessionId: string; terminalId: string }
  | { op: 'close'; sessionId: string; terminalId: string }
  | { op: 'poll'; timeoutMs?: number }

export type TerminalCall = <T>(action: string, data: unknown) => Promise<T>
export type TerminalApi = ReturnType<typeof terminalApi>

const encoder = new TextEncoder()
const MAX_QUEUED_INPUT = 256 * 1024

export function clampTerminalSize(cols: number, rows: number): { cols: number; rows: number } {
  const c = Number.isFinite(cols) ? Math.trunc(cols) : 80
  const r = Number.isFinite(rows) ? Math.trunc(rows) : 24
  return { cols: Math.min(500, Math.max(1, c)), rows: Math.min(200, Math.max(1, r)) }
}

// xterm may emit a large paste in a single event. Preserve scalar boundaries
// and order. Never send a suffix if a preceding chunk was not confirmed.
export function terminalInput(
  write: (chunk: string) => Promise<unknown>,
  onError: (error: unknown) => void
) {
  let queued = 0
  let stopped = false
  let pending = Promise.resolve()
  function stop() {
    stopped = true
  }
  function fail(error: unknown) {
    if (stopped) return
    stop()
    onError(error)
  }
  function push(text: string) {
    if (stopped || !text) return
    const bytes = encoder.encode(text).length
    if (queued + bytes > MAX_QUEUED_INPUT) {
      fail(new Error('budgetTooSmall'))
      return
    }
    queued += bytes
    pending = pending
      .then(async () => {
        for (let i = 0; !stopped && i < text.length;) {
          // Every UTF-16 code unit contributes at most three UTF-8 bytes.
          let end = Math.min(i + Math.floor(TERMINAL_INPUT_MAX_BYTES / 3), text.length)
          if (
            end !== text.length &&
            text.charCodeAt(end - 1) >= 0xd800 &&
            text.charCodeAt(end - 1) <= 0xdbff
          )
            end--
          await write(text.slice(i, end))
          i = end
        }
        queued -= bytes
      })
      .catch(fail)
    return pending
  }
  return { push, stop }
}

/** Filters a poll batch strictly to the active terminal binding and signals redraw/exit. */
export function filterPollBatch(batch: TerminalPollResult, boundTerminalId: string) {
  const data: Array<{ data: string; replay: boolean }> = []
  let title: string | null = null
  let exit: { exitCode: number; signal?: string } | null = null
  for (const ev of batch.events) {
    if (ev.terminalId !== boundTerminalId) continue
    if (ev.type === 'data') data.push({ data: ev.data, replay: ev.replay === true })
    else if (ev.type === 'title') title = ev.title
    else if (ev.type === 'exit')
      exit =
        ev.signal !== undefined
          ? { exitCode: ev.exitCode, signal: ev.signal }
          : { exitCode: ev.exitCode }
  }
  return { data, title, exit, needsReattach: batch.truncated }
}

export function terminalApi(call: TerminalCall) {
  // The server has one event queue and one long poll per window. A new
  // binding must not race a previous poll or an in-flight detach.
  let barrier = Promise.resolve()
  function send<T>(req: TerminalRequest) {
    const dispatch = () => call<T>('nextTerminal', req)
    if (req.op === 'input' || req.op === 'resize') return dispatch()
    const pending = barrier.then(dispatch)
    barrier = pending.then(
      () => undefined,
      () => undefined
    )
    return pending
  }
  const sized = (size?: { cols: number; rows: number }) =>
    size ? clampTerminalSize(size.cols, size.rows) : {}
  return {
    list: (sessionId: string) => send<{ terminals: TerminalEntry[] }>({ op: 'list', sessionId }),
    open: (sessionId: string, size?: { cols: number; rows: number }) =>
      send<{ terminalId: string }>({ op: 'open', sessionId, ...sized(size) }),
    attach: async (
      sessionId: string,
      terminalId: string,
      size?: { cols: number; rows: number }
    ) => {
      const result = await send<TerminalAttachResult>({
        op: 'attach',
        sessionId,
        terminalId,
        ...sized(size)
      })
      if (result.terminalId !== terminalId) throw new Error('stale')
      return result
    },
    input: (sessionId: string, terminalId: string, data: string) =>
      send<{ ok: true }>({ op: 'input', sessionId, terminalId, data }),
    resize: (sessionId: string, terminalId: string, cols: number, rows: number) =>
      send<{ ok: true }>({ op: 'resize', sessionId, terminalId, ...clampTerminalSize(cols, rows) }),
    detach: (sessionId: string, terminalId: string) =>
      send<{ ok: true }>({ op: 'detach', sessionId, terminalId }),
    close: (sessionId: string, terminalId: string) =>
      send<{ ok: true }>({ op: 'close', sessionId, terminalId }),
    poll: (timeoutMs = TERMINAL_POLL_TIMEOUT_MS) =>
      send<TerminalPollResult>({
        op: 'poll',
        timeoutMs: Math.min(5_000, Math.max(0, Math.trunc(timeoutMs)))
      })
  }
}
