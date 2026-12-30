export type CatalogKind = 'mcp' | 'role' | 'shortcut'
export type CatalogVisibility = 'private' | 'workspace'
export type CatalogErrorCode =
  | 'unauthorized'
  | 'invalidRequest'
  | 'busy'
  | 'stale'
  | 'unsupported'
  | 'unconfirmed'
  | 'closed'

export interface CatalogCapabilities {
  canCreate: boolean
  canEdit: boolean
  canDelete: boolean
}

export interface CatalogItemBase {
  id: string
  version: string
  editable: boolean
  deletable: boolean
  name: string
  description?: string
  createdAt?: number
  updatedAt?: number
}

export interface McpCatalogItem extends CatalogItemBase {
  transport: 'stdio' | 'http'
  enabledByDefault: boolean
  hasCommand?: boolean
  hasUrl?: boolean
  hasEnv?: boolean
  hasHeaders?: boolean
  hasBearerToken?: boolean
  createdBy?: string
}

export interface RoleRunConfigSummary {
  modelId?: string
  modeId?: string
  configOptionValues?: Record<string, string | boolean>
}

export interface RoleTargetSummary {
  machineId: string
  agentConfigId: string
  alias?: string
  runConfig?: RoleRunConfigSummary
}

export interface RoleCatalogItem extends CatalogItemBase {
  visibility: CatalogVisibility
  ownerUserId: string
  revision: number
  emoji?: string
  promptPrefix?: string
  targets?: RoleTargetSummary[]
}

export interface ShortcutCatalogItem extends CatalogItemBase {
  slug: string
  scope: CatalogVisibility
  revision: string
  bodyEditable: false
  emoji?: string
  bodyDocId?: string
  ownerUserId?: string
  dependencySummary?: string[]
}

export type CatalogItemByKind = {
  mcp: McpCatalogItem
  role: RoleCatalogItem
  shortcut: ShortcutCatalogItem
}

export type CatalogItem = McpCatalogItem | RoleCatalogItem | ShortcutCatalogItem

export interface CatalogListResult<K extends CatalogKind = CatalogKind> {
  kind: K
  items: CatalogItemByKind[K][]
  next: string | null
  total: number
  capabilities: CatalogCapabilities
}

export interface CatalogDetailResult<K extends CatalogKind = CatalogKind> {
  kind: K
  item: CatalogItemByKind[K]
}

export interface CatalogDeleteResult<K extends CatalogKind = CatalogKind> {
  kind: K
  id: string
  deleted: true
}

export interface McpUpdatePatch {
  name?: string
  description?: string | null
  enabledByDefault?: boolean
}

export interface RoleCreateInput {
  id: string
  name: string
  description: string
  promptPrefix: string
  visibility: CatalogVisibility
  emoji?: string
  machineId: string
  agentConfigId: string
  alias?: string
}

export interface RoleUpdatePatch {
  name?: string
  description?: string
  promptPrefix?: string
  visibility?: CatalogVisibility
  emoji?: string | null
}

export interface ShortcutUpdatePatch {
  name?: string
  description?: string | null
  emoji?: string | null
  scope?: CatalogVisibility
}

export interface McpDraft {
  name: string
  description: string
  enabledByDefault: boolean
}

export interface RoleDraft {
  name: string
  description: string
  promptPrefix: string
  visibility: CatalogVisibility
  emoji: string
}

export interface ShortcutDraft {
  name: string
  description: string
  emoji: string
  scope: CatalogVisibility
}

export type CatalogCall = <T>(data: unknown) => Promise<T>

export const CATALOG_DEFAULT_LIMIT = 20
export const CATALOG_MAX_LIMIT = 50
export const CATALOG_MAX_ID_BYTES = 128
export const CATALOG_MAX_NAME_CHARS = 60
export const CATALOG_MAX_DESC_CHARS = 140
export const CATALOG_MAX_EMOJI_CHARS = 8
export const CATALOG_MAX_PROMPT_BYTES = 32_000

const VERSION_RE = /^[0-9a-f]{64}$/
const encoder = new TextEncoder()

function utf8Length(value: string): number {
  return encoder.encode(value).byteLength
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function hasWhitespace(value: string): boolean {
  return /\s/.test(value)
}

export function normalizeCatalogError(error: unknown): CatalogErrorCode | null {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const lower = raw.toLowerCase()
  switch (lower) {
    case 'unauthorized':
      return 'unauthorized'
    case 'invalidrequest':
    case 'invalid_request':
      return 'invalidRequest'
    case 'busy':
      return 'busy'
    case 'stale':
      return 'stale'
    case 'unsupported':
      return 'unsupported'
    case 'unconfirmed':
      return 'unconfirmed'
    case 'closed':
      return 'closed'
    default:
      return null
  }
}

export function validateCatalogId(raw: string): string {
  if (typeof raw !== 'string') throw new Error('invalidRequest')
  const trimmed = raw.trim()
  if (!trimmed || utf8Length(trimmed) > CATALOG_MAX_ID_BYTES || hasControlChars(trimmed)) {
    throw new Error('invalidRequest')
  }
  return trimmed
}

export function validateRoleId(raw: string): string {
  const trimmed = validateCatalogId(raw)
  if (hasWhitespace(trimmed) || trimmed.includes('@')) {
    throw new Error('invalidRequest')
  }
  return trimmed
}

export function validateCatalogVersion(raw: string): string {
  if (typeof raw !== 'string' || !VERSION_RE.test(raw)) {
    throw new Error('invalidRequest')
  }
  return raw
}

export function validateCatalogLimit(limit?: number): number | undefined {
  if (limit === undefined) return undefined
  if (!Number.isInteger(limit) || limit < 1 || limit > CATALOG_MAX_LIMIT) {
    throw new Error('invalidRequest')
  }
  return limit
}

export function sanitizeName(raw: string): string {
  if (typeof raw !== 'string' || hasControlChars(raw)) throw new Error('invalidRequest')
  const trimmed = raw.trim()
  if (!trimmed || Array.from(trimmed).length > CATALOG_MAX_NAME_CHARS) {
    throw new Error('invalidRequest')
  }
  return trimmed
}

export function sanitizeDescription(raw: string): string {
  if (
    typeof raw !== 'string' ||
    raw.includes('\0') ||
    Array.from(raw).length > CATALOG_MAX_DESC_CHARS
  ) {
    throw new Error('invalidRequest')
  }
  return raw.trim()
}

export function sanitizeEmoji(raw: string): string {
  if (typeof raw !== 'string') throw new Error('invalidRequest')
  const clean = Array.from(raw)
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0
      return !(code < 0x20 || code === 0x7f || /\s/.test(ch))
    })
    .join('')
  if (!clean || Array.from(clean).length > CATALOG_MAX_EMOJI_CHARS) {
    throw new Error('invalidRequest')
  }
  return clean
}

export function sanitizePromptPrefix(raw: string): string {
  if (typeof raw !== 'string' || raw.includes('\0') || utf8Length(raw) > CATALOG_MAX_PROMPT_BYTES) {
    throw new Error('invalidRequest')
  }
  return raw.trim()
}

export function mcpDraftFromItem(item: McpCatalogItem): McpDraft {
  return {
    name: item.name,
    description: item.description ?? '',
    enabledByDefault: item.enabledByDefault
  }
}

export function roleDraftFromItem(item: RoleCatalogItem): RoleDraft {
  return {
    name: item.name,
    description: item.description ?? '',
    promptPrefix: item.promptPrefix ?? '',
    visibility: item.visibility,
    emoji: item.emoji ?? ''
  }
}

export function shortcutDraftFromItem(item: ShortcutCatalogItem): ShortcutDraft {
  return {
    name: item.name,
    description: item.description ?? '',
    emoji: item.emoji ?? '',
    scope: item.scope
  }
}

export function buildMcpUpdateFields(item: McpCatalogItem, draft: McpDraft): McpUpdatePatch | null {
  const patch: McpUpdatePatch = {}
  const name = sanitizeName(draft.name)
  if (name !== item.name) patch.name = name
  const desc = sanitizeDescription(draft.description)
  const prevDesc = item.description ?? ''
  if (desc !== prevDesc) patch.description = desc === '' ? null : desc
  if (draft.enabledByDefault !== item.enabledByDefault) {
    patch.enabledByDefault = draft.enabledByDefault
  }
  return Object.keys(patch).length > 0 ? patch : null
}

export function buildRoleUpdateFields(
  item: RoleCatalogItem,
  draft: RoleDraft
): RoleUpdatePatch | null {
  const patch: RoleUpdatePatch = {}
  const name = sanitizeName(draft.name)
  if (name !== item.name) patch.name = name
  const desc = sanitizeDescription(draft.description)
  if (desc !== (item.description ?? '')) patch.description = desc
  const prompt = sanitizePromptPrefix(draft.promptPrefix)
  if (prompt !== (item.promptPrefix ?? '')) patch.promptPrefix = prompt
  if (draft.visibility !== item.visibility) patch.visibility = draft.visibility
  const prevEmoji = item.emoji ?? ''
  const rawEmoji = draft.emoji.trim()
  if (rawEmoji === '') {
    if (prevEmoji !== '') patch.emoji = null
  } else {
    const emoji = sanitizeEmoji(rawEmoji)
    if (emoji !== prevEmoji) patch.emoji = emoji
  }
  return Object.keys(patch).length > 0 ? patch : null
}

export function buildShortcutUpdateFields(
  item: ShortcutCatalogItem,
  draft: ShortcutDraft
): ShortcutUpdatePatch | null {
  const patch: ShortcutUpdatePatch = {}
  const name = sanitizeName(draft.name)
  if (name !== item.name) patch.name = name
  const desc = sanitizeDescription(draft.description)
  const prevDesc = item.description ?? ''
  if (desc !== prevDesc) patch.description = desc === '' ? null : desc
  const prevEmoji = item.emoji ?? ''
  const rawEmoji = draft.emoji.trim()
  if (rawEmoji === '') {
    if (prevEmoji !== '') patch.emoji = null
  } else {
    const emoji = sanitizeEmoji(rawEmoji)
    if (emoji !== prevEmoji) patch.emoji = emoji
  }
  if (draft.scope !== item.scope) patch.scope = draft.scope
  return Object.keys(patch).length > 0 ? patch : null
}

function assertItemShape<K extends CatalogKind>(
  kind: K,
  value: unknown,
  expectedId?: string
): CatalogItemByKind[K] {
  if (!value || typeof value !== 'object') throw new Error('unconfirmed')
  const item = value as Record<string, unknown>
  if (typeof item.id !== 'string' || !item.id) throw new Error('unconfirmed')
  if (expectedId !== undefined && item.id !== expectedId) throw new Error('unconfirmed')
  if (typeof item.version !== 'string' || !VERSION_RE.test(item.version)) {
    throw new Error('unconfirmed')
  }
  if (typeof item.editable !== 'boolean' || typeof item.deletable !== 'boolean') {
    throw new Error('unconfirmed')
  }
  if (typeof item.name !== 'string' || !item.name) throw new Error('unconfirmed')
  if (kind === 'shortcut' && item.bodyEditable !== false) throw new Error('unconfirmed')
  return value as CatalogItemByKind[K]
}

export function catalogApi(call: CatalogCall) {
  return {
    async list<K extends CatalogKind>(
      kind: K,
      after?: string,
      limit?: number
    ): Promise<CatalogListResult<K>> {
      const pageLimit = validateCatalogLimit(limit)
      const cursor = after !== undefined ? validateCatalogId(after) : undefined
      const result = await call<CatalogListResult<K>>({
        action: 'list',
        kind,
        ...(cursor !== undefined ? { after: cursor } : {}),
        ...(pageLimit !== undefined ? { limit: pageLimit } : {})
      })
      if (
        !result ||
        result.kind !== kind ||
        !Array.isArray(result.items) ||
        typeof result.total !== 'number' ||
        (result.next !== null && typeof result.next !== 'string') ||
        !result.capabilities ||
        typeof result.capabilities.canCreate !== 'boolean' ||
        typeof result.capabilities.canEdit !== 'boolean' ||
        typeof result.capabilities.canDelete !== 'boolean'
      ) {
        throw new Error('unconfirmed')
      }
      for (const item of result.items) assertItemShape(kind, item)
      return result
    },

    async detail<K extends CatalogKind>(kind: K, id: string): Promise<CatalogDetailResult<K>> {
      const validId = validateCatalogId(id)
      const result = await call<CatalogDetailResult<K>>({ action: 'detail', kind, id: validId })
      if (!result || result.kind !== kind) throw new Error('unconfirmed')
      assertItemShape(kind, result.item, validId)
      return result
    },

    async createRole(input: RoleCreateInput): Promise<CatalogDetailResult<'role'>> {
      const id = validateRoleId(input.id)
      const machineId = validateRoleId(input.machineId)
      const agentConfigId = validateRoleId(input.agentConfigId)
      const name = sanitizeName(input.name)
      const description = sanitizeDescription(input.description)
      const promptPrefix = sanitizePromptPrefix(input.promptPrefix)
      const emoji = input.emoji?.trim() ? sanitizeEmoji(input.emoji) : undefined
      const alias = input.alias?.trim() ? sanitizeName(input.alias) : undefined
      const result = await call<CatalogDetailResult<'role'>>({
        action: 'create',
        kind: 'role',
        id,
        fields: {
          name,
          description,
          promptPrefix,
          visibility: input.visibility,
          ...(emoji !== undefined ? { emoji } : {})
        },
        targets: [
          {
            machineId,
            agentConfigId,
            ...(alias !== undefined ? { alias } : {})
          }
        ]
      })
      if (!result || result.kind !== 'role') throw new Error('unconfirmed')
      assertItemShape('role', result.item, id)
      return result
    },

    async update<K extends CatalogKind>(
      kind: K,
      id: string,
      expectedVersion: string,
      fields: K extends 'mcp'
        ? McpUpdatePatch
        : K extends 'role'
          ? RoleUpdatePatch
          : ShortcutUpdatePatch
    ): Promise<CatalogDetailResult<K>> {
      const validId = validateCatalogId(id)
      const validVersion = validateCatalogVersion(expectedVersion)
      if (!fields || Object.keys(fields).length === 0) throw new Error('invalidRequest')
      const result = await call<CatalogDetailResult<K>>({
        action: 'update',
        kind,
        id: validId,
        expectedVersion: validVersion,
        fields
      })
      if (!result || result.kind !== kind) throw new Error('unconfirmed')
      assertItemShape(kind, result.item, validId)
      return result
    },

    async delete<K extends CatalogKind>(
      kind: K,
      id: string,
      expectedVersion: string
    ): Promise<CatalogDeleteResult<K>> {
      const validId = validateCatalogId(id)
      const validVersion = validateCatalogVersion(expectedVersion)
      const result = await call<CatalogDeleteResult<K>>({
        action: 'delete',
        kind,
        id: validId,
        expectedVersion: validVersion
      })
      if (!result || result.kind !== kind || result.id !== validId || result.deleted !== true) {
        throw new Error('unconfirmed')
      }
      return result
    }
  }
}

export type CatalogApi = ReturnType<typeof catalogApi>
