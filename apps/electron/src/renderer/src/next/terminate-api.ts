export const MAX_TERMINATE_ID_BYTES = 128
export const MAX_TERMINATE_TURN_ID_BYTES = 256

export type TerminateCall = <T>(data: unknown) => Promise<T>

export interface TerminateTarget {
  runtimeId: string
  agentInstanceId: string
  activeTurnId: string | null
  stopping: boolean
}

export interface TerminateTargetResult {
  sessionId: string
  target: TerminateTarget | null
}

export interface TerminateResult {
  sessionId: string
  terminated: true
}

export interface TerminatePromptState {
  sessionId: string
  phase: 'loading' | 'confirm' | 'terminating' | 'error'
  target: TerminateTarget | null
  error?: string
}

const encoder = new TextEncoder()

export function validTerminateToken(raw: string, maxBytes: number): boolean {
  for (const char of raw) {
    const code = char.charCodeAt(0)
    if (code < 32 || (code >= 127 && code <= 159)) return false
  }
  return raw.length > 0 && encoder.encode(raw).byteLength <= maxBytes && raw.trim() === raw
}

function parseTarget(raw: unknown): TerminateTarget {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('unconfirmed')
  }
  const obj = raw as Record<string, unknown>
  if (
    typeof obj.runtimeId !== 'string' ||
    !validTerminateToken(obj.runtimeId, MAX_TERMINATE_ID_BYTES) ||
    typeof obj.agentInstanceId !== 'string' ||
    !validTerminateToken(obj.agentInstanceId, MAX_TERMINATE_ID_BYTES) ||
    typeof obj.stopping !== 'boolean'
  ) {
    throw new Error('unconfirmed')
  }
  const turn = obj.activeTurnId
  if (
    turn !== null &&
    (typeof turn !== 'string' || !validTerminateToken(turn, MAX_TERMINATE_TURN_ID_BYTES))
  ) {
    throw new Error('unconfirmed')
  }
  return {
    runtimeId: obj.runtimeId,
    agentInstanceId: obj.agentInstanceId,
    activeTurnId: turn,
    stopping: obj.stopping
  }
}

export function terminateApi(call: TerminateCall) {
  return {
    async target(sessionId: string): Promise<TerminateTargetResult> {
      if (!validTerminateToken(sessionId, MAX_TERMINATE_ID_BYTES)) {
        throw new Error('invalidRequest')
      }
      const res = await call<unknown>({
        action: 'terminateTarget',
        sessionId
      })
      if (!res || typeof res !== 'object' || Array.isArray(res)) {
        throw new Error('unconfirmed')
      }
      const obj = res as Record<string, unknown>
      if (obj.sessionId !== sessionId) {
        throw new Error('unconfirmed')
      }
      if (obj.target === null) {
        return { sessionId, target: null }
      }
      return { sessionId, target: parseTarget(obj.target) }
    },

    async execute(sessionId: string, target: TerminateTarget): Promise<TerminateResult> {
      if (target.stopping !== false) throw new Error('busy')
      if (
        !validTerminateToken(sessionId, MAX_TERMINATE_ID_BYTES) ||
        !validTerminateToken(target.runtimeId, MAX_TERMINATE_ID_BYTES) ||
        !validTerminateToken(target.agentInstanceId, MAX_TERMINATE_ID_BYTES) ||
        (target.activeTurnId !== null &&
          !validTerminateToken(target.activeTurnId, MAX_TERMINATE_TURN_ID_BYTES))
      ) {
        throw new Error('invalidRequest')
      }
      const res = await call<unknown>({
        action: 'terminate',
        sessionId,
        expectedRuntimeId: target.runtimeId,
        expectedAgentInstanceId: target.agentInstanceId,
        expectedTurnId: target.activeTurnId
      })
      if (!res || typeof res !== 'object' || Array.isArray(res)) {
        throw new Error('unconfirmed')
      }
      const obj = res as Record<string, unknown>
      if (obj.sessionId !== sessionId || obj.terminated !== true) {
        throw new Error('unconfirmed')
      }
      return { sessionId, terminated: true }
    }
  }
}

export function formatTerminateError(err: unknown, zh: boolean): string {
  const code = err instanceof Error ? err.message.trim() : typeof err === 'string' ? err.trim() : ''
  switch (code) {
    case 'stale':
      return zh
        ? '运行实例已变化或已进入下一轮，本次终止已取消。'
        : 'The agent changed or started a new turn. Termination was cancelled.'
    case 'busy':
      return zh ? '会话正在处理其他操作，请稍后再试。' : 'This session is busy. Try again later.'
    case 'unauthorized':
      return zh
        ? '当前窗口无权终止此运行实例。'
        : 'This window is not authorized to terminate this runtime instance.'
    case 'invalidRequest':
      return zh ? '终止请求参数无效。' : 'Invalid terminate request.'
    default:
      return zh
        ? '无法确认终止结果。未自动重试，请重新查看运行状态。'
        : 'Could not confirm termination. Check the agent’s status before trying again.'
  }
}
