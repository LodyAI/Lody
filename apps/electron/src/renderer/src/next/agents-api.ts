export type AgentCapabilityKind = 'models' | 'modes' | 'options'

export interface AgentSessionDefaults {
  modelId?: string
  modeId?: string
  configOptionValues?: Record<string, string | boolean>
}

export interface AgentConfigItem {
  id: string
  name: string
  cliType: string
  agentType: string
  revision: number
  enabled: boolean
  needsReview: boolean
  hasCustomLaunch: boolean
  envKeyCount: number
  description?: string
  brandId?: string
  sessionDefaults?: AgentSessionDefaults
  hasCapabilities?: boolean
  modelCount?: number
  capabilitiesFetchedAt?: number
}

export interface AgentListResult {
  items: AgentConfigItem[]
  currentAgentId: string | null
  next: string | null
  total: number
  preparingCount: number
  pendingReviewCount: number
}

export interface AgentChoiceItem {
  id: string
  name: string
  description?: string
}

export interface AgentOptionChoice {
  value: string
  name: string
}

export interface AgentConfigOptionItem {
  id: string
  name: string
  type: 'boolean' | 'select'
  choices?: AgentOptionChoice[]
}

export interface AgentSessionSelection extends AgentSessionDefaults {
  sessionId: string
  agentConfigId: string | null
  token: string
  requiresNewSession: boolean
  archived: boolean
}

export interface AgentCapabilitiesResult<T = AgentChoiceItem | AgentConfigOptionItem> {
  configId: string
  selection?: AgentSessionSelection
  kind: AgentCapabilityKind
  available: boolean
  sourceVersion?: string
  fetchedAt?: number
  sessionTitle?: boolean
  sessionFork?: boolean
  items: T[]
  next: string | null
  total: number
}

export interface AgentProbeResult {
  configId: string
  cliType: string
  agentType: string
  success: boolean
  authRequired: boolean
  sourceVersion: string
  modelCount: number
  modeCount: number
  optionCount: number
  sessionFork: boolean
  sessionTitle: boolean
  acknowledgedSteer: boolean
  rateLimitsQuery: boolean
  error?: string
}

export interface AgentBinaryStatusResult {
  agentType: string
  status: string
  version?: string
  current?: string
  required?: string
  error?: string
}

export interface AgentInstallBinaryResult {
  agentType: string
  success: boolean
  version?: string
  error?: string
}

export interface AgentRateLimitsResult {
  configId: string
  updated: boolean
}

export interface AgentDeleteResult {
  ok: boolean
  code?: string
  error?: string
  revision?: number
}

export interface SelectSessionModelInput {
  sessionId: string
  expectedSelection: string
  agentConfigId?: string
  modelId?: string | null
  modeId?: string | null
  configOptionValues?: Record<string, string | boolean | null>
}

export interface SelectSessionModelResult {
  sessionId: string
  agentConfigId: string
  revision?: number
  capabilityVerified: boolean
}

export type AgentsRequest =
  | { action: 'list'; sessionId?: string; after?: string; limit?: number }
  | {
      action: 'capabilities'
      sessionId?: string
      configId: string
      kind: AgentCapabilityKind
      after?: string
      limit?: number
    }
  | {
      action: 'probe'
      configId: string
      force?: boolean
      readModelOptions?: boolean
    }
  | { action: 'binaryStatus'; agentType: string }
  | { action: 'installBinary'; agentType: string }
  | { action: 'rateLimits'; configId: string }
  | { action: 'delete'; operationId: string; configId: string; expectedRevision: number }
  | {
      action: 'rename'
      operationId: string
      configId: string
      expectedRevision: number
      name: string
    }
  | ({ action: 'selectSessionModel' } & SelectSessionModelInput)

export type AgentsResult =
  | AgentListResult
  | AgentCapabilitiesResult
  | AgentProbeResult
  | AgentBinaryStatusResult
  | AgentInstallBinaryResult
  | AgentRateLimitsResult
  | AgentDeleteResult
  | SelectSessionModelResult

export type AgentsCall = <T>(action: string, data: unknown) => Promise<T>

const MAX_PAGE = 50
const MAX_ID_BYTES = 256
const MAX_AGENT_NAME_BYTES = 128
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const utf8Encoder = new TextEncoder()

function utf8Length(value: string): number {
  return utf8Encoder.encode(value).byteLength
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true
  }
  return false
}

function normalizeRenameInput(
  operationId: string,
  configId: string,
  expectedRevision: number,
  name: string
): { operationId: string; configId: string; expectedRevision: number; name: string } {
  if (
    typeof operationId !== 'string' ||
    typeof configId !== 'string' ||
    typeof name !== 'string' ||
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 1
  ) {
    throw new Error('invalidRequest')
  }
  const op = operationId.trim()
  const cfg = configId.trim()
  const trimmedName = name.trim()
  if (
    !UUID_PATTERN.test(op) ||
    !cfg ||
    hasControlChar(cfg) ||
    utf8Length(cfg) > MAX_ID_BYTES ||
    !trimmedName ||
    hasControlChar(trimmedName) ||
    utf8Length(trimmedName) > MAX_AGENT_NAME_BYTES
  ) {
    throw new Error('invalidRequest')
  }
  return { operationId: op, configId: cfg, expectedRevision, name: trimmedName }
}

export function agentOnPage(page: AgentListResult, id: string | null | undefined) {
  return page.items.find((item) => item.id === id) ?? null
}

export type StagedPick = { kind: 'set'; id: string; name: string } | { kind: 'clear' } | null
export interface StagedSelection {
  token: string
  model: StagedPick
  mode: StagedPick
  options: Record<string, string | boolean>
}

// A page may contain another Agent's catalog, and may arrive after a session
// change. Only a choice made against this exact snapshot can contribute edits.
export function sessionModelChange(
  sessionId: string | null,
  selected: AgentConfigItem | null,
  cap: AgentCapabilitiesResult | null,
  staged: StagedSelection | null
): SelectSessionModelInput | null {
  const current = cap?.selection
  if (
    !sessionId ||
    !selected?.enabled ||
    selected.needsReview ||
    !cap?.available ||
    selected.id !== cap.configId ||
    !current ||
    current.sessionId !== sessionId ||
    current.archived ||
    current.requiresNewSession ||
    !current.token ||
    (staged && staged.token !== current.token)
  )
    return null
  const next: SelectSessionModelInput = { sessionId, expectedSelection: current.token }
  if (selected.id !== current.agentConfigId) next.agentConfigId = selected.id
  if (staged) {
    if (staged.model) {
      const model = staged.model.kind === 'clear' ? null : staged.model.id
      if (model !== (current.modelId ?? current.configOptionValues?.model ?? null))
        next.modelId = model
    }
    if (staged.mode) {
      const mode = staged.mode.kind === 'clear' ? null : staged.mode.id
      if (mode !== (current.modeId ?? current.configOptionValues?.mode ?? null)) next.modeId = mode
    }
    const changed = Object.entries(staged.options).filter(
      ([key, value]) =>
        !(key === 'model' && staged.model) &&
        !(key === 'mode' && staged.mode) &&
        current.configOptionValues?.[key] !== value
    )
    if (changed.length) next.configOptionValues = Object.fromEntries(changed)
  }
  return next.agentConfigId !== undefined ||
    next.modelId !== undefined ||
    next.modeId !== undefined ||
    next.configOptionValues
    ? next
    : null
}

function normalizeLimit(limit?: number): number | undefined {
  if (limit === undefined) return undefined
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) {
    throw new Error('invalidRequest')
  }
  return limit
}

function send<T extends AgentsResult>(call: AgentsCall, payload: AgentsRequest): Promise<T> {
  return call<T>('nextAgents', payload)
}

export function agentsApi(call: AgentsCall) {
  return {
    list: (after?: string, limit?: number, sessionId?: string) => {
      const pageLimit = normalizeLimit(limit)
      return send<AgentListResult>(call, {
        action: 'list',
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(after !== undefined ? { after } : {}),
        ...(pageLimit !== undefined ? { limit: pageLimit } : {})
      })
    },
    capabilities: <
      T extends AgentChoiceItem | AgentConfigOptionItem = AgentChoiceItem | AgentConfigOptionItem
    >(
      configId: string,
      kind: AgentCapabilityKind,
      after?: string,
      limit?: number,
      sessionId?: string
    ) => {
      const pageLimit = normalizeLimit(limit)
      return send<AgentCapabilitiesResult<T>>(call, {
        action: 'capabilities',
        ...(sessionId !== undefined ? { sessionId } : {}),
        configId,
        kind,
        ...(after !== undefined ? { after } : {}),
        ...(pageLimit !== undefined ? { limit: pageLimit } : {})
      })
    },
    probe: (configId: string, options?: { force?: boolean; readModelOptions?: boolean }) =>
      send<AgentProbeResult>(call, {
        action: 'probe',
        configId,
        force: options?.force ?? false,
        readModelOptions: options?.readModelOptions ?? false
      }),
    binaryStatus: (agentType: string) =>
      send<AgentBinaryStatusResult>(call, {
        action: 'binaryStatus',
        agentType
      }),
    installBinary: (agentType: string) =>
      send<AgentInstallBinaryResult>(call, {
        action: 'installBinary',
        agentType
      }),
    rateLimits: (configId: string) =>
      send<AgentRateLimitsResult>(call, {
        action: 'rateLimits',
        configId
      }),
    delete: (operationId: string, configId: string, expectedRevision: number) =>
      send<AgentDeleteResult>(call, {
        action: 'delete',
        operationId,
        configId,
        expectedRevision
      }),
    rename: (operationId: string, configId: string, expectedRevision: number, name: string) =>
      send<AgentDeleteResult>(call, {
        action: 'rename',
        ...normalizeRenameInput(operationId, configId, expectedRevision, name)
      }),
    selectSessionModel: (input: SelectSessionModelInput) =>
      send<SelectSessionModelResult>(call, {
        action: 'selectSessionModel',
        ...input
      })
  }
}

export type AgentsApi = ReturnType<typeof agentsApi>
