export type ScheduleCall = <T>(action: string, data: unknown) => Promise<T>

export type ScheduleTrigger =
  | { kind: 'manual' }
  | { kind: 'once'; at: string }
  | { kind: 'cron'; expression: string; timeZone: string }
  | { kind: 'interval'; everyMs: number; anchorAt: string }

type Destination =
  | { kind: 'new_session' }
  | { kind: 'own_session'; epoch: number }
  | { kind: 'existing_session'; sessionId: string }

export interface ScheduleDraft {
  title: string
  machineId: string
  trigger: ScheduleTrigger
  overlapPolicy: 'skip' | 'queue_one'
  misfirePolicy: { kind: 'skip' | 'run_once' }
  retryPolicy: { dispatchMaxAttempts: number; dispatchMaxAgeMs: number }
  agent: {
    agentConfigId: string
    agentRole?: Record<string, unknown>
    modeId?: string
    modelId?: string
    configOptionValues?: Record<string, string | boolean>
    memory?: { providerId: string; memoryId: string }
  }
  destination: Destination
  project?: Record<string, unknown>
  mcpServerIds?: string[]
  prompt: string
}

export interface ScheduleSummary {
  scheduleId: string
  title: string
  machineId: string
  enabled: boolean
  trigger: ScheduleTrigger
  destination: Destination
  agentConfigId: string
  elevatedPermissions: boolean
}

export interface SchedulePage {
  op: 'list'
  items: ScheduleSummary[]
  nextOffset?: number
}

interface ScheduleVersion {
  contentRevision: number
  activationId: string
  definitionFingerprint: string
  lastContentActivityId?: string
}

export interface ScheduleDetail {
  op: 'get'
  schedule: ScheduleVersion & {
    scheduleId: string
    machineId: string
    title: string
    promptText: string
    rule: ScheduleTrigger
    destination: Destination
  }
  version: ScheduleVersion
  editable: boolean
  editUnavailableReason?: string
  draft?: ScheduleDraft
}

const encoder = new TextEncoder()

export function createScheduleRequestId(): string {
  return crypto.randomUUID().replaceAll('-', '')
}

export function newScheduleDraft(machineId: string): ScheduleDraft {
  return {
    machineId,
    title: '',
    prompt: '',
    trigger: { kind: 'manual' },
    agent: { agentConfigId: '' },
    destination: { kind: 'new_session' },
    overlapPolicy: 'skip',
    misfirePolicy: { kind: 'skip' },
    retryPolicy: { dispatchMaxAttempts: 5, dispatchMaxAgeMs: 86_400_000 }
  }
}

export function validateScheduleDraft(draft: ScheduleDraft, machineId: string) {
  const titleLen = Array.from(draft.title.trim()).length
  if (titleLen < 1 || titleLen > 200) return 'invalidTitle'
  if (!machineId || draft.machineId !== machineId) return 'unauthorized'
  if (!draft.agent?.agentConfigId?.trim()) return 'invalidAgent'
  if (
    !['skip', 'queue_one'].includes(draft.overlapPolicy) ||
    !['skip', 'run_once'].includes(draft.misfirePolicy?.kind)
  )
    return 'invalidRequest'
  const retry = draft.retryPolicy
  if (
    !retry ||
    !Number.isInteger(retry.dispatchMaxAttempts) ||
    retry.dispatchMaxAttempts < 1 ||
    retry.dispatchMaxAttempts > 5 ||
    !Number.isInteger(retry.dispatchMaxAgeMs) ||
    retry.dispatchMaxAgeMs < 1 ||
    retry.dispatchMaxAgeMs > 86_400_000
  )
    return 'invalidRequest'
  const dest = draft.destination
  if (
    !dest ||
    !['existing_session', 'new_session', 'own_session'].includes(dest.kind) ||
    (dest.kind === 'own_session' && (!Number.isSafeInteger(dest.epoch) || dest.epoch < 0)) ||
    (draft.project !== undefined && dest.kind !== 'new_session') ||
    (dest.kind === 'existing_session' && !dest.sessionId.trim())
  )
    return 'invalidDestination'
  const trigger = draft.trigger
  if (!trigger || !['manual', 'once', 'interval', 'cron'].includes(trigger.kind))
    return 'invalidTrigger'
  const keys = Object.keys(trigger).length
  if (trigger.kind === 'manual' && keys !== 1) return 'invalidTrigger'
  if (trigger.kind === 'once' && (keys !== 2 || !trigger.at?.trim())) return 'invalidTrigger'
  if (
    trigger.kind === 'cron' &&
    (keys !== 3 || !trigger.expression?.trim() || !trigger.timeZone?.trim())
  )
    return 'invalidTrigger'
  if (
    trigger.kind === 'interval' &&
    (keys !== 3 ||
      !Number.isSafeInteger(trigger.everyMs) ||
      trigger.everyMs < 60_000 ||
      !trigger.anchorAt?.trim())
  )
    return 'invalidTrigger'
  if (!draft.prompt.trim() || encoder.encode(draft.prompt).length > 32 * 1024)
    return 'invalidPrompt'
  if (encoder.encode(JSON.stringify(draft)).length > 48 * 1024) return 'budgetTooSmall'
  return null
}

// A record omits project, MCP, agent and message fields. Only an explicitly
// editable, matching full draft can be used as the base for a write.
export function editableSchedule(detail: ScheduleDetail, machineId: string): ScheduleDraft | null {
  const { schedule, version, draft } = detail
  if (
    detail.editable !== true ||
    detail.editUnavailableReason ||
    !draft ||
    schedule.machineId !== machineId ||
    !Number.isSafeInteger(version?.contentRevision) ||
    version.contentRevision < 0 ||
    version.contentRevision !== schedule.contentRevision ||
    !version.activationId ||
    version.activationId !== schedule.activationId ||
    !version.definitionFingerprint ||
    version.definitionFingerprint !== schedule.definitionFingerprint ||
    (version.lastContentActivityId !== undefined && !version.lastContentActivityId?.trim()) ||
    draft.title !== schedule.title ||
    draft.prompt !== schedule.promptText ||
    validateScheduleDraft(draft, machineId)
  )
    return null
  return draft
}

type ScheduleEdit = Partial<Pick<ScheduleDraft, 'title' | 'prompt' | 'trigger'>>

export function scheduleChanges(base: ScheduleDraft, draft: ScheduleDraft): ScheduleEdit {
  const changes: ScheduleEdit = {}
  if (base.title !== draft.title.trim()) changes.title = draft.title.trim()
  if (base.prompt !== draft.prompt) changes.prompt = draft.prompt
  if (JSON.stringify(base.trigger) !== JSON.stringify(draft.trigger))
    changes.trigger = draft.trigger
  return changes
}

export function reapplyScheduleChanges(
  base: ScheduleDraft,
  draft: ScheduleDraft,
  latest: ScheduleDraft
) {
  const changes = scheduleChanges(base, draft)
  const before = base.trigger
  const local = draft.trigger
  const saved = latest.trigger
  if (before.kind === 'cron' && local.kind === 'cron' && saved.kind === 'cron') {
    changes.trigger = {
      ...saved,
      expression: local.expression === before.expression ? saved.expression : local.expression,
      timeZone: local.timeZone === before.timeZone ? saved.timeZone : local.timeZone
    }
  }
  return { ...latest, ...changes }
}

// A read after a lost reply can prove acceptance by activity ID. Seeing the
// same title or prompt alone never proves who submitted it.
export function reviewSchedule(
  previous: ScheduleDetail | undefined,
  latest: ScheduleDetail,
  requestId: string,
  draft: ScheduleDraft
) {
  const current = editableSchedule(latest, draft.machineId)
  if (!current) return 'readonly'
  if (previous && previous.schedule.scheduleId !== latest.schedule.scheduleId) return 'readonly'
  if (latest.version.lastContentActivityId === requestId) return 'recorded'
  if (!previous) return 'changed'
  const base = editableSchedule(previous, draft.machineId)
  if (!base) return 'readonly'
  // Never carry a prompt across a changed agent, project, destination or
  // permission context. Both full snapshots originate from the same host.
  const context = (value: ScheduleDraft) =>
    JSON.stringify({ ...value, title: null, prompt: null, trigger: null })
  if (context(base) !== context(current)) return 'changed'
  if (JSON.stringify(previous.version) === JSON.stringify(latest.version)) return 'unchanged'
  return 'review'
}

function assertId(id: string): string {
  if (!/^[a-zA-Z0-9_-]{1,50}$/.test(id)) throw new Error('invalidRequest')
  return id
}

const status = {
  create: 'saved',
  edit: 'saved',
  pause: 'paused',
  resume: 'resumed',
  run: 'requested',
  delete: 'deleted'
} as const

export function scheduleApi(call: ScheduleCall) {
  function mutate(
    op: keyof typeof status,
    scheduleId: string,
    params?: { requestId: string; draft?: ScheduleDraft; expectedVersion?: ScheduleVersion }
  ) {
    assertId(scheduleId)
    if (params) assertId(params.requestId)
    return call<{ op: string; scheduleId: string; requestId?: string; status: string }>(
      'nextSchedule',
      { op, scheduleId, ...params }
    ).then(
      (result) => {
        if (
          !result ||
          result.op !== op ||
          result.scheduleId !== scheduleId ||
          result.requestId !== params?.requestId ||
          result.status !== status[op]
        )
          throw new Error('unconfirmed')
        return result
      },
      (error: unknown) => {
        if (
          error instanceof Error &&
          [
            'busy',
            'stale',
            'unauthorized',
            'invalidRequest',
            'unsupported',
            'budgetTooSmall'
          ].includes(error.message)
        ) {
          throw error
        }
        throw new Error('unconfirmed')
      }
    )
  }
  return {
    list: ({ query = '', limit = 20, offset = 0 } = {}) => {
      const filter = query.trim()
      if (
        filter.includes('\0') ||
        encoder.encode(filter).length > 128 ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 50 ||
        !Number.isInteger(offset) ||
        offset < 0 ||
        offset > 100_000
      )
        throw new Error('invalidRequest')
      return call<SchedulePage>('nextSchedule', {
        op: 'list',
        ...(filter ? { query: filter } : {}),
        limit,
        offset
      })
    },
    get: async (scheduleId: string) => {
      const result = await call<ScheduleDetail>('nextSchedule', {
        op: 'get',
        scheduleId: assertId(scheduleId)
      })
      if (result.op !== 'get' || result.schedule.scheduleId !== scheduleId) throw new Error('stale')
      return result
    },
    create: (scheduleId: string, requestId: string, draft: ScheduleDraft) => {
      if (validateScheduleDraft(draft, draft.machineId)) throw new Error('invalidRequest')
      return mutate('create', scheduleId, { requestId, draft })
    },
    edit: (detail: ScheduleDetail, requestId: string, changes: ScheduleEdit) => {
      const base = editableSchedule(detail, detail.schedule.machineId)
      if (!base) throw new Error('unsupported')
      const keys = Object.keys(changes)
      if (!keys.length || keys.some((key) => !['title', 'prompt', 'trigger'].includes(key)))
        throw new Error('invalidRequest')
      const draft = { ...base, ...changes }
      if (validateScheduleDraft(draft, base.machineId)) throw new Error('invalidRequest')
      return mutate('edit', detail.schedule.scheduleId, {
        requestId,
        draft,
        expectedVersion: detail.version
      })
    },
    pause: (id: string, requestId: string) => mutate('pause', id, { requestId }),
    resume: (id: string, requestId: string) => mutate('resume', id, { requestId }),
    run: (id: string, requestId: string) => mutate('run', id, { requestId }),
    delete: (id: string) => mutate('delete', id)
  }
}
