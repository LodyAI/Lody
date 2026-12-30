/**
 * Main-process-only lifecycle controller for a single managed Rust app-server
 * instance (specs/rust-app-server-protocol.zh.md §5.2, §12.4).
 *
 * Pure TypeScript with injected transport, clock, and timers. Exposes no
 * renderer IPC channels, never restarts the server, never treats network state
 * as authorization, and never reports unconfirmed outcomes as success.
 */

export const RUNTIME_NETWORK_CHANGED_METHOD = 'runtime/networkChanged'
export const RUNTIME_SUSPEND_METHOD = 'runtime/suspend'
export const RUNTIME_RESUME_METHOD = 'runtime/resume'
export const RUNTIME_TRIM_MEMORY_METHOD = 'runtime/trimMemory'

export const DEFAULT_NETWORK_DEBOUNCE_MS = 250
export const DEFAULT_REQUEST_TIMEOUT_MS = 5000
export const MAX_SUSPEND_BUDGET_MS = 60_000

export type LifecyclePhase =
  | 'running'
  | 'suspending'
  | 'suspended'
  | 'resuming'
  | 'unknown'
  | 'disposed'

export type LifecycleFailureReason =
  | 'disposed'
  | 'not_managed'
  | 'stale_instance'
  | 'invalid_input'
  | 'cancelled'
  | 'timeout'
  | 'transport_error'
  | 'unconfirmed'
  | 'busy'

export interface ManagedInstanceBinding {
  readonly instanceId: string
  readonly epoch: number
  readonly managed: boolean
}

export interface LifecycleTransport {
  request<TResult = unknown>(
    method: string,
    params: unknown,
    options: { readonly timeoutMs: number; readonly signal: AbortSignal }
  ): Promise<TResult>
}

export interface TimerHandle {
  readonly id: number
}

export interface LifecycleTimers {
  setTimeout(fn: () => void, ms: number): TimerHandle
  clearTimeout(handle: TimerHandle): void
}

export interface NextRuntimeLifecycleOptions {
  readonly binding: ManagedInstanceBinding
  readonly transport: LifecycleTransport
  readonly timers?: LifecycleTimers
  readonly networkDebounceMs?: number
  readonly requestTimeoutMs?: number
  readonly isBindingCurrent?: (binding: ManagedInstanceBinding) => boolean
}

export type LifecycleResult<T> =
  | { readonly ok: true; readonly confirmed: true; readonly value: T }
  | {
      readonly ok: false
      readonly confirmed: false
      readonly reason: LifecycleFailureReason
      readonly state: LifecyclePhase
      readonly rpcCode?: number
    }

export interface NetworkChangedValue {
  readonly instanceId: string
  readonly connectionEpoch: number
  readonly version: number
  readonly online: boolean
  readonly skipped?: boolean
}

export interface SuspendValue {
  readonly instanceId: string
  readonly connectionEpoch: number
  readonly seq: number
  readonly documentLockReleased: true
  readonly encryptedLockReleased: true
}

export interface ResumeValue {
  readonly instanceId: string
  readonly connectionEpoch: number
  readonly seq: number
  readonly cancelledPendingSuspend?: boolean
  readonly alreadyRunning?: true
}

export interface TrimMemoryParams {
  readonly targetBytes?: number
  readonly maxRooms?: number
}

export interface TrimMemoryValue {
  readonly instanceId: string
  readonly connectionEpoch: number
  readonly seq: number
  readonly trimmedRooms: number
  readonly trimmedBytes: number
  readonly pendingWritesPreserved: true
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function extractRpcCode(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined
  const code = error.code
  return typeof code === 'number' && Number.isSafeInteger(code) ? code : undefined
}

function mapRpcCodeToReason(code: number): LifecycleFailureReason {
  if (code === -32003) return 'timeout'
  if (code === -32004 || code === -32001) return 'busy'
  if (code === -32005) return 'unconfirmed'
  if (code === -32002) return 'not_managed'
  if (code === -32602) return 'invalid_input'
  return 'transport_error'
}

function defaultTimers(): LifecycleTimers {
  let nextId = 1
  const handles = new Map<number, ReturnType<typeof setTimeout>>()
  return {
    setTimeout(fn, ms) {
      const id = nextId++
      const ref = setTimeout(() => {
        handles.delete(id)
        fn()
      }, ms)
      handles.set(id, ref)
      return { id }
    },
    clearTimeout(handle) {
      const ref = handles.get(handle.id)
      if (ref !== undefined) {
        clearTimeout(ref)
        handles.delete(handle.id)
      }
    }
  }
}

export class NextRuntimeLifecycle {
  private readonly binding: ManagedInstanceBinding
  private readonly timers: LifecycleTimers
  private readonly requestTimeoutMs: number
  private phase: LifecyclePhase = 'running'
  private seq = 0
  private readonly inFlight = new Set<AbortController>()
  private networkVersion = 0
  private lastConfirmedOnline: boolean | null = null
  private networkTimer?: TimerHandle
  private networkInFlight = false
  private pendingNetwork?: {
    online: boolean
    receipt: PromiseWithResolvers<LifecycleResult<NetworkChangedValue>>
  }
  private pendingSuspend?: {
    timer: TimerHandle
    receipt: PromiseWithResolvers<LifecycleResult<SuspendValue>>
  }
  private activeSuspend?: AbortController
  private resuming?: Promise<LifecycleResult<ResumeValue>>
  private trimInFlight = false
  private pendingTrim?: {
    params: TrimMemoryParams
    receipt: PromiseWithResolvers<LifecycleResult<TrimMemoryValue>>
  }

  private readonly options: NextRuntimeLifecycleOptions

  constructor(options: NextRuntimeLifecycleOptions) {
    this.options = options
    if (!options.binding.instanceId.trim() || !isPositiveSafeInt(options.binding.epoch)) {
      throw new Error('Invalid managed instance binding')
    }
    this.binding = Object.freeze({ ...options.binding })
    this.timers = options.timers ?? defaultTimers()
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  }

  get state(): LifecyclePhase {
    return this.phase
  }

  get instanceId(): string {
    return this.binding.instanceId
  }

  get epoch(): number {
    return this.binding.epoch
  }

  private get identity() {
    return { instanceId: this.instanceId, connectionEpoch: this.epoch }
  }

  private guard(): LifecycleFailureReason | null {
    if (this.phase === 'disposed') return 'disposed'
    if (!this.binding.managed) return 'not_managed'
    if (this.options.isBindingCurrent?.(this.binding) === false) return 'stale_instance'
    return null
  }

  private fail(reason: LifecycleFailureReason, rpcCode?: number): LifecycleResult<never> {
    return {
      ok: false,
      confirmed: false,
      reason,
      state: this.phase,
      ...(rpcCode !== undefined ? { rpcCode } : {})
    }
  }

  private async request(
    method: string,
    params:
      | { version: number; online: boolean }
      | ({ seq: number; budgetMs?: number } & TrimMemoryParams),
    timeoutMs = this.requestTimeoutMs,
    controller = new AbortController()
  ): Promise<LifecycleResult<Record<string, unknown>>> {
    const blocked = this.guard()
    if (blocked) return this.fail(blocked)
    const { signal } = controller
    this.inFlight.add(controller)
    const done = Promise.withResolvers<unknown>()
    const cancel = () => {
      this.timers.clearTimeout(timer)
      done.reject(signal.reason)
    }
    signal.addEventListener('abort', cancel, { once: true })
    const timer = this.timers.setTimeout(() => controller.abort('timeout'), timeoutMs)
    try {
      this.options.transport
        .request(
          method,
          { ...this.identity, ...params },
          {
            signal,
            timeoutMs
          }
        )
        .then(done.resolve, done.reject)
      const value = await done.promise
      const stale = this.guard()
      if (stale) return this.fail(stale)
      if (signal.aborted) return this.fail(signal.reason === 'timeout' ? 'timeout' : 'cancelled')
      if (
        !isRecord(value) ||
        value.instanceId !== this.instanceId ||
        value.connectionEpoch !== this.epoch ||
        ('version' in params ? value.version !== params.version : value.seq !== params.seq)
      )
        return this.fail('unconfirmed')
      return { ok: true, confirmed: true, value }
    } catch (error) {
      const stale = this.guard()
      if (stale) return this.fail(stale)
      if (signal.aborted) return this.fail(signal.reason === 'timeout' ? 'timeout' : 'cancelled')
      const code = extractRpcCode(error)
      return this.fail(code === undefined ? 'transport_error' : mapRpcCodeToReason(code), code)
    } finally {
      this.timers.clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      this.inFlight.delete(controller)
    }
  }

  networkChanged(online: boolean): Promise<LifecycleResult<NetworkChangedValue>> {
    const blocked = this.guard()
    if (blocked) return Promise.resolve(this.fail(blocked))
    if (typeof online !== 'boolean') return Promise.resolve(this.fail('invalid_input'))
    const receipt =
      this.pendingNetwork?.receipt ?? Promise.withResolvers<LifecycleResult<NetworkChangedValue>>()
    this.pendingNetwork = { online, receipt }
    this.scheduleNetworkHint()
    return receipt.promise
  }

  private scheduleNetworkHint(): void {
    if (this.networkTimer || this.networkInFlight || !this.pendingNetwork) return
    this.networkTimer = this.timers.setTimeout(() => {
      this.networkTimer = undefined
      const pending = this.pendingNetwork
      this.pendingNetwork = undefined
      if (!pending) return
      this.networkInFlight = true
      void this.sendNetworkHint(pending.online).then((result) => {
        this.networkInFlight = false
        pending.receipt.resolve(result)
        this.scheduleNetworkHint()
      })
    }, this.options.networkDebounceMs ?? DEFAULT_NETWORK_DEBOUNCE_MS)
  }

  private async sendNetworkHint(online: boolean): Promise<LifecycleResult<NetworkChangedValue>> {
    const blocked = this.guard()
    if (blocked) return this.fail(blocked)
    if (online === this.lastConfirmedOnline) {
      return {
        ok: true,
        confirmed: true,
        value: { ...this.identity, version: this.networkVersion, online, skipped: true }
      }
    }
    const version = ++this.networkVersion
    this.lastConfirmedOnline = null
    const reply = await this.request(RUNTIME_NETWORK_CHANGED_METHOD, { version, online })
    if (!reply.ok) return reply
    if (reply.value.accepted !== true) return this.fail('unconfirmed')
    this.lastConfirmedOnline = online
    return { ok: true, confirmed: true, value: { ...this.identity, version, online } }
  }

  suspend(budgetMs: number, delayMs = 0): Promise<LifecycleResult<SuspendValue>> {
    const blocked = this.guard()
    if (blocked) return Promise.resolve(this.fail(blocked))
    if (
      !isPositiveSafeInt(budgetMs) ||
      budgetMs > MAX_SUSPEND_BUDGET_MS ||
      !isNonNegativeSafeInt(delayMs)
    )
      return Promise.resolve(this.fail('invalid_input'))
    if (this.phase !== 'running' || this.pendingSuspend) return Promise.resolve(this.fail('busy'))
    if (!delayMs) return this.pause(budgetMs)
    const receipt = Promise.withResolvers<LifecycleResult<SuspendValue>>()
    const timer = this.timers.setTimeout(() => {
      this.pendingSuspend = undefined
      receipt.resolve(this.pause(budgetMs))
    }, delayMs)
    this.pendingSuspend = { timer, receipt }
    return receipt.promise
  }

  private async pause(budgetMs: number): Promise<LifecycleResult<SuspendValue>> {
    const seq = ++this.seq
    this.phase = 'suspending'
    const controller = new AbortController()
    this.activeSuspend = controller
    const reply = await this.request(
      RUNTIME_SUSPEND_METHOD,
      { seq, budgetMs },
      budgetMs,
      controller
    )
    if (this.activeSuspend !== controller) return this.fail(this.guard() ?? 'cancelled')
    this.activeSuspend = undefined
    if (
      !reply.ok ||
      reply.value.suspended !== true ||
      reply.value.documentLockReleased !== true ||
      reply.value.encryptedLockReleased !== true
    ) {
      this.phase = 'unknown'
      return reply.ok ? this.fail('unconfirmed') : { ...reply, state: this.phase }
    }
    this.phase = 'suspended'
    return {
      ok: true,
      confirmed: true,
      value: { ...this.identity, seq, documentLockReleased: true, encryptedLockReleased: true }
    }
  }

  /** A wake supersedes any queued suspend, even if only its reply was lost.
   * Reconnect to the same instance must reconcile before admitting client work. */
  resume(options?: { readonly force?: boolean }): Promise<LifecycleResult<ResumeValue>> {
    const blocked = this.guard()
    if (blocked) return Promise.resolve(this.fail(blocked))
    if (this.resuming) return this.resuming
    const queued = this.pendingSuspend
    if (queued) {
      this.timers.clearTimeout(queued.timer)
      this.pendingSuspend = undefined
      queued.receipt.resolve(this.fail('cancelled'))
    }
    if (!options?.force && this.phase === 'running') {
      return Promise.resolve({
        ok: true,
        confirmed: true,
        value: {
          ...this.identity,
          seq: this.seq,
          ...(queued ? { cancelledPendingSuspend: true } : {})
        }
      })
    }
    this.activeSuspend?.abort()
    this.activeSuspend = undefined
    this.resuming = this.reconcile().finally(() => {
      this.resuming = undefined
    })
    return this.resuming
  }

  private async reconcile(): Promise<LifecycleResult<ResumeValue>> {
    const seq = ++this.seq
    this.phase = 'resuming'
    const reply = await this.request(RUNTIME_RESUME_METHOD, { seq })
    const stale = this.guard()
    if (stale) return this.fail(stale)
    const alreadyRunning =
      reply.ok &&
      reply.value.alreadyRunning === true &&
      reply.value.resumed === undefined &&
      reply.value.identityVerified === undefined &&
      reply.value.permissionsVerified === undefined &&
      reply.value.observationsVerified === undefined
    if (
      !reply.ok ||
      (!alreadyRunning &&
        (reply.value.alreadyRunning !== undefined ||
          reply.value.resumed !== true ||
          reply.value.identityVerified !== true ||
          reply.value.permissionsVerified !== true ||
          reply.value.observationsVerified !== true))
    ) {
      this.phase = 'unknown'
      return reply.ok ? this.fail('unconfirmed') : { ...reply, state: this.phase }
    }
    this.phase = 'running'
    return {
      ok: true,
      confirmed: true,
      value: { ...this.identity, seq, ...(alreadyRunning ? { alreadyRunning: true } : {}) }
    }
  }

  trimMemory(params: TrimMemoryParams = {}): Promise<LifecycleResult<TrimMemoryValue>> {
    const blocked = this.guard()
    if (blocked) return Promise.resolve(this.fail(blocked))
    const { targetBytes, maxRooms } = params
    if (
      (targetBytes !== undefined && !isPositiveSafeInt(targetBytes)) ||
      (maxRooms !== undefined && !isPositiveSafeInt(maxRooms))
    ) {
      return Promise.resolve(this.fail('invalid_input'))
    }
    const receipt = Promise.withResolvers<LifecycleResult<TrimMemoryValue>>()
    this.pendingTrim?.receipt.resolve(this.fail('cancelled'))
    this.pendingTrim = {
      params: {
        ...(targetBytes !== undefined ? { targetBytes } : {}),
        ...(maxRooms !== undefined ? { maxRooms } : {})
      },
      receipt
    }
    if (!this.trimInFlight) void this.trim()
    return receipt.promise
  }

  private async trim(): Promise<void> {
    this.trimInFlight = true
    while (this.pendingTrim) {
      const { params, receipt } = this.pendingTrim
      this.pendingTrim = undefined
      const seq = ++this.seq
      const reply = await this.request(RUNTIME_TRIM_MEMORY_METHOD, { seq, ...params })
      if (!reply.ok) {
        receipt.resolve(reply)
      } else {
        const { trimmedRooms, trimmedBytes, pendingWritesPreserved } = reply.value
        receipt.resolve(
          isNonNegativeSafeInt(trimmedRooms) &&
            isNonNegativeSafeInt(trimmedBytes) &&
            pendingWritesPreserved === true
            ? {
                ok: true,
                confirmed: true,
                value: { ...this.identity, seq, trimmedRooms, trimmedBytes, pendingWritesPreserved }
              }
            : this.fail('unconfirmed')
        )
      }
    }
    this.trimInFlight = false
  }

  dispose(): void {
    if (this.phase === 'disposed') return
    this.phase = 'disposed'
    this.activeSuspend = undefined
    if (this.networkTimer) this.timers.clearTimeout(this.networkTimer)
    if (this.pendingSuspend) this.timers.clearTimeout(this.pendingSuspend.timer)
    this.pendingNetwork?.receipt.resolve(this.fail('disposed'))
    this.pendingSuspend?.receipt.resolve(this.fail('disposed'))
    this.pendingTrim?.receipt.resolve(this.fail('disposed'))
    this.pendingNetwork = undefined
    this.pendingSuspend = undefined
    this.pendingTrim = undefined
    for (const controller of this.inFlight) controller.abort()
    this.inFlight.clear()
  }
}
