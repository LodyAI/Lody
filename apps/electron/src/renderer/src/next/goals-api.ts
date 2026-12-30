export type GoalStatus = 'active' | 'paused' | 'completed' | 'blocked' | 'cleared' | 'failed'
export type GoalAction = 'set' | 'pause' | 'resume' | 'clear'
export type GoalDisposition = 'applied' | 'turn_started' | 'queued' | 'unsupported' | 'error'

export interface SessionGoal {
  objective: string
  status: GoalStatus
  threadId?: string
  tokenBudget: number | null
  tokensUsed?: number
  timeUsedSeconds?: number
  createdAt?: number
  updatedAt?: number
}

export interface GoalsGetResult {
  op: 'get'
  sessionId: string
  goal: SessionGoal | null
}

export interface GoalsControlResult {
  op: 'control'
  sessionId: string
  action: GoalAction
  accepted: boolean
  disposition: GoalDisposition
  error?: string
}

export type GoalsGenerateTitleResult =
  | { op: 'generateTitle'; sessionId: string; success: true; title: string }
  | {
      op: 'generateTitle'
      sessionId: string
      success: false
      errorCode: string
      error: string
    }

export type GoalsCall = <T>(action: string, data: unknown) => Promise<T>

export const MAX_GOAL_SESSION_ID_BYTES = 128
export const MAX_GOAL_OBJECTIVE_CHARS = 512
export const MAX_GOAL_OBJECTIVE_BYTES = 1024

const encoder = new TextEncoder()

function hasControlChars(value: string, allowNewline: boolean): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code === 0x7f || (code < 0x20 && !(allowNewline && code === 0x0a))) {
      return true
    }
  }
  return false
}

export function utf8Length(value: string): number {
  return encoder.encode(value).byteLength
}

export function validateGoalSessionId(sessionId: string): string {
  if (
    typeof sessionId !== 'string' ||
    !sessionId ||
    sessionId !== sessionId.trim() ||
    utf8Length(sessionId) > MAX_GOAL_SESSION_ID_BYTES ||
    hasControlChars(sessionId, false)
  ) {
    throw new Error('invalidRequest')
  }
  return sessionId
}

export function validateGoalObjective(objective: string): string {
  if (typeof objective !== 'string') throw new Error('invalidRequest')
  const normalized = objective.trim()
  if (
    !normalized ||
    Array.from(normalized).length > MAX_GOAL_OBJECTIVE_CHARS ||
    utf8Length(normalized) > MAX_GOAL_OBJECTIVE_BYTES ||
    hasControlChars(normalized, true)
  ) {
    throw new Error('invalidRequest')
  }
  return normalized
}

export function canControlGoal(goal: SessionGoal | null, action: GoalAction): boolean {
  if (action === 'set') return true
  if (!goal) return false
  if (action === 'pause') return goal.status === 'active'
  if (action === 'resume') return goal.status === 'paused'
  return goal.status !== 'cleared'
}

export function goalsApi(call: GoalsCall) {
  function request<T extends GoalsGetResult | GoalsControlResult | GoalsGenerateTitleResult>(
    op: T['op'],
    sessionId: string,
    params?: { action: GoalAction; objective?: string }
  ) {
    return call<T>('nextGoals', {
      op,
      sessionId: validateGoalSessionId(sessionId),
      ...params
    }).then((result) => {
      if (
        result.sessionId !== sessionId ||
        result.op !== op ||
        (result.op === 'control' &&
          (result.action !== params?.action ||
            result.accepted !== ['applied', 'queued', 'turn_started'].includes(result.disposition)))
      ) {
        throw new Error('unconfirmed')
      }
      return result
    })
  }
  return {
    get: (sessionId: string) => request<GoalsGetResult>('get', sessionId),
    control: (sessionId: string, action: GoalAction, objective?: string) => {
      if (action === 'set') {
        if (objective === undefined) throw new Error('invalidRequest')
        return request<GoalsControlResult>('control', sessionId, {
          action,
          objective: validateGoalObjective(objective)
        })
      }
      if (objective !== undefined) throw new Error('invalidRequest')
      return request<GoalsControlResult>('control', sessionId, { action })
    },
    generateTitle: (sessionId: string) =>
      request<GoalsGenerateTitleResult>('generateTitle', sessionId)
  }
}

export type GoalsApi = ReturnType<typeof goalsApi>
