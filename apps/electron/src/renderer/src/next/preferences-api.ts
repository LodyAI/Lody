export type PreferenceScope =
  | { kind: 'host' }
  | { kind: 'workspace' }
  | { kind: 'machine' }
  | { kind: 'project'; projectId: string }
  | { kind: 'session'; sessionId: string }

export type PreferenceKey =
  | 'conversationSearch.enabled'
  | 'machine.defaultMcpServerIds'
  | 'project.defaultMcpServerIds'
  | 'session.title'
  | 'session.isPinned'
  | 'session.titleSource'
  | 'session.isArchived'

export type PreferenceChange =
  | { key: PreferenceKey; mode: 'set'; value: unknown; expectedVersion?: string }
  | { key: PreferenceKey; mode: 'clear'; expectedVersion?: string }

export interface PreferenceEntry {
  key: PreferenceKey
  explicit: unknown
  effective: unknown
  source: 'explicit' | 'default' | 'machine' | 'hostStore' | 'readOnly'
  writable: boolean
  readOnlyReason?: string
  casSupported: boolean
  version?: string
  canClear: boolean
  persistence: 'localFile' | 'metaFlock' | 'machineFlock' | 'workspaceFlock'
  sync: 'localOnly' | 'workspaceMeta' | 'workspaceFlock'
  effect: 'immediate' | 'nextTurn'
}

export interface PreferenceGap {
  scope: string
  reason: string
  detail: string
}

export interface PreferencesListResult {
  op: 'list'
  scope: PreferenceScope
  supported: boolean
  items: PreferenceEntry[]
  nextCursor: string | null
  gaps: PreferenceGap[]
}

export interface PreferencesChangeResult {
  op: 'change'
  scope: PreferenceScope
  status: 'applied' | 'unchanged' | 'conflict'
  items: PreferenceEntry[]
}

export type PreferencesCall = <T>(data: unknown) => Promise<T>

export interface PreferencesViewState {
  entries: PreferenceEntry[]
  gaps: PreferenceGap[]
  nextCursor: string | null
  titleDraft: string | null
  mcpDraft: string | null
}

export function emptyPreferencesViewState(): PreferencesViewState {
  return { entries: [], gaps: [], nextCursor: null, titleDraft: null, mcpDraft: null }
}

export function isPreferenceAccessLostError(error: unknown): boolean {
  const code = error instanceof Error ? error.message : ''
  return code === 'unauthorized' || code === 'closed'
}

export function reducePreferenceFailure(
  current: PreferencesViewState,
  error: unknown
): { state: PreferencesViewState; accessLost: boolean; retryableConflict: boolean } {
  if (isPreferenceAccessLostError(error)) {
    return {
      state: emptyPreferencesViewState(),
      accessLost: true,
      retryableConflict: false
    }
  }
  const code = error instanceof Error ? error.message : ''
  return {
    state: current,
    accessLost: false,
    retryableConflict: code === 'stale'
  }
}

export const MAX_PREF_ID_BYTES = 128
export const MAX_MCP_DEFAULT_IDS = 64
export const MAX_PREF_TITLE_BYTES = 256
export const MAX_PREF_TITLE_CHARS = 200
export const MAX_PREF_PAGE_LIMIT = 50

const encoder = new TextEncoder()
const HEX64 = /^[0-9a-f]{64}$/

function hasCtlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

export function utf8Bytes(raw: string): number {
  return encoder.encode(raw).byteLength
}

export function validatePrefId(raw: string): string {
  if (
    typeof raw !== 'string' ||
    !raw ||
    raw !== raw.trim() ||
    utf8Bytes(raw) > MAX_PREF_ID_BYTES ||
    hasCtlChars(raw)
  ) {
    throw new Error('invalidRequest')
  }
  return raw
}

export function validateSessionTitle(raw: string): string {
  if (typeof raw !== 'string') throw new Error('invalidRequest')
  const trimmed = raw.trim()
  if (
    !trimmed ||
    Array.from(trimmed).length > MAX_PREF_TITLE_CHARS ||
    utf8Bytes(trimmed) > MAX_PREF_TITLE_BYTES ||
    hasCtlChars(trimmed)
  ) {
    throw new Error('invalidRequest')
  }
  return trimmed
}

function keyScope(key: PreferenceKey): PreferenceScope['kind'] {
  if (key === 'conversationSearch.enabled') return 'host'
  if (key === 'machine.defaultMcpServerIds') return 'machine'
  if (key === 'project.defaultMcpServerIds') return 'project'
  return 'session'
}

function isWritableKey(key: PreferenceKey): boolean {
  return (
    key === 'conversationSearch.enabled' ||
    key === 'machine.defaultMcpServerIds' ||
    key === 'project.defaultMcpServerIds' ||
    key === 'session.title' ||
    key === 'session.isPinned'
  )
}

function isCasKey(key: PreferenceKey): boolean {
  return (
    key === 'machine.defaultMcpServerIds' ||
    key === 'project.defaultMcpServerIds' ||
    key === 'session.title' ||
    key === 'session.isPinned'
  )
}

function isMcpDefaultKey(key: PreferenceKey): boolean {
  return key === 'machine.defaultMcpServerIds' || key === 'project.defaultMcpServerIds'
}

export function validateMcpServerIds(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > MAX_MCP_DEFAULT_IDS) {
    throw new Error('invalidRequest')
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error('invalidRequest')
    const valid = validatePrefId(item.trim())
    if (!seen.has(valid)) {
      seen.add(valid)
      out.push(valid)
    }
  }
  return out
}

export function parseMcpServerIdListInput(raw: string): string[] {
  if (typeof raw !== 'string') throw new Error('invalidRequest')
  const trimmed = raw.trim()
  if (!trimmed) return []
  return validateMcpServerIds(trimmed.split(/[\s,]+/).filter(Boolean))
}

function buildMcpDefaultChange(
  key: 'machine.defaultMcpServerIds' | 'project.defaultMcpServerIds',
  action: readonly string[] | 'clear',
  expectedVersion: string
): PreferenceChange {
  if (!HEX64.test(expectedVersion)) throw new Error('invalidRequest')
  if (action === 'clear') {
    return { key, mode: 'clear', expectedVersion }
  }
  return { key, mode: 'set', value: validateMcpServerIds(action), expectedVersion }
}

export function buildMachineDefaultMcpChange(
  action: readonly string[] | 'clear',
  expectedVersion: string
): PreferenceChange {
  return buildMcpDefaultChange('machine.defaultMcpServerIds', action, expectedVersion)
}

export function buildProjectDefaultMcpChange(
  action: readonly string[] | 'clear',
  expectedVersion: string
): PreferenceChange {
  return buildMcpDefaultChange('project.defaultMcpServerIds', action, expectedVersion)
}

function validateScope(scope: PreferenceScope): PreferenceScope {
  if (scope.kind === 'session') {
    return { kind: 'session', sessionId: validatePrefId(scope.sessionId) }
  }
  if (scope.kind === 'project') {
    return { kind: 'project', projectId: validatePrefId(scope.projectId) }
  }
  return { kind: scope.kind }
}

export function buildHostSearchSet(enabled: boolean): PreferenceChange {
  if (typeof enabled !== 'boolean') throw new Error('invalidRequest')
  return { key: 'conversationSearch.enabled', mode: 'set', value: enabled }
}

export function buildHostSearchClear(): PreferenceChange {
  return { key: 'conversationSearch.enabled', mode: 'clear' }
}

export function buildSessionTitleSet(title: string, expectedVersion: string): PreferenceChange {
  if (!HEX64.test(expectedVersion)) throw new Error('invalidRequest')
  return {
    key: 'session.title',
    mode: 'set',
    value: validateSessionTitle(title),
    expectedVersion
  }
}

export function buildSessionPinChange(
  action: boolean | 'clear',
  expectedVersion: string
): PreferenceChange {
  if (!HEX64.test(expectedVersion)) throw new Error('invalidRequest')
  if (action === 'clear') {
    return { key: 'session.isPinned', mode: 'clear', expectedVersion }
  }
  if (typeof action !== 'boolean') throw new Error('invalidRequest')
  return { key: 'session.isPinned', mode: 'set', value: action, expectedVersion }
}

export function mergePreferenceEntries(
  current: readonly PreferenceEntry[],
  updates: readonly PreferenceEntry[]
): PreferenceEntry[] {
  if (updates.length === 0) return current.slice()
  const byKey = new Map(updates.map((entry) => [entry.key, entry]))
  const next = current.map((entry) => {
    const replacement = byKey.get(entry.key)
    if (!replacement) return entry
    byKey.delete(entry.key)
    return replacement
  })
  for (const extra of byKey.values()) next.push(extra)
  return next
}

export function preferencesApi(call: PreferencesCall) {
  return {
    list: (
      scope: PreferenceScope,
      options?: { keys?: PreferenceKey[]; cursor?: string; limit?: number }
    ) => {
      const validScope = validateScope(scope)
      const limit = options?.limit
      if (
        limit !== undefined &&
        (!Number.isInteger(limit) || limit < 1 || limit > MAX_PREF_PAGE_LIMIT)
      ) {
        throw new Error('invalidRequest')
      }
      return call<PreferencesListResult>({
        op: 'list',
        scope: validScope,
        ...(options?.keys ? { keys: options.keys } : {}),
        ...(options?.cursor ? { cursor: options.cursor } : {}),
        ...(limit !== undefined ? { limit } : {})
      })
    },
    change: (scope: PreferenceScope, changes: PreferenceChange[]) => {
      const validScope = validateScope(scope)
      if (validScope.kind === 'workspace') {
        throw new Error('unsupported')
      }
      if (!changes.length || changes.length > 8) throw new Error('invalidRequest')
      const seen = new Set<PreferenceKey>()
      for (const change of changes) {
        if (
          seen.has(change.key) ||
          keyScope(change.key) !== validScope.kind ||
          !isWritableKey(change.key) ||
          (change.mode !== 'set' && change.mode !== 'clear')
        ) {
          throw new Error('invalidRequest')
        }
        seen.add(change.key)
        if (isCasKey(change.key)) {
          if (!change.expectedVersion || !HEX64.test(change.expectedVersion)) {
            throw new Error('invalidRequest')
          }
        } else if (change.expectedVersion !== undefined) {
          throw new Error('invalidRequest')
        }
        if (change.key === 'session.title') {
          if (change.mode !== 'set' || typeof change.value !== 'string') {
            throw new Error('invalidRequest')
          }
          validateSessionTitle(change.value)
        } else if (isMcpDefaultKey(change.key)) {
          if (change.mode === 'set') {
            validateMcpServerIds(change.value)
          }
        } else if (change.mode === 'set' && typeof change.value !== 'boolean') {
          throw new Error('invalidRequest')
        }
      }
      return call<PreferencesChangeResult>({
        op: 'change',
        scope: validScope,
        changes
      })
    }
  }
}

export type PreferencesApi = ReturnType<typeof preferencesApi>
