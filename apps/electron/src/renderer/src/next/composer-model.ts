import type {
  AgentConfigItem,
  AgentConfigOptionItem,
  AgentSessionSelection,
  StagedSelection
} from './agents-api'

export const COMPOSER_MODEL_PAGE_SIZE = 20
export const MAX_COMPOSER_CURSOR_HISTORY = 32

export type ComposerModelLockReason =
  | 'disconnected'
  | 'archived'
  | 'busy'
  | 'missing_binding'
  | 'needs_review'
  | 'requires_new_session'
  | 'unavailable'
  | null

export interface BoundedCursorPager {
  readonly current: string | undefined
  readonly prev: readonly (string | undefined)[]
  readonly next: string | null
  readonly page: number
}

const EDITABLE_STATUSES = new Set(['idle', 'failed', 'error'])

export function emptyCursorPager(): BoundedCursorPager {
  return { current: undefined, prev: [], next: null, page: 0 }
}

/**
 * Advances a sliding cursor window capped at `MAX_COMPOSER_CURSOR_HISTORY`
 * recent pages. Drops the oldest entries past the cap so users can keep paging
 * forward indefinitely while still returning to the first page or stepping back.
 * Rejects immediate duplicate or cyclic cursors within the retained window.
 */
export function advanceCursorPager(
  pager: BoundedCursorPager,
  nextCursor: string | null
): BoundedCursorPager | null {
  if (!nextCursor) return null
  if (nextCursor === pager.current || pager.prev.includes(nextCursor)) return null
  const combined = [...pager.prev, pager.current]
  const prev =
    combined.length > MAX_COMPOSER_CURSOR_HISTORY
      ? combined.slice(combined.length - MAX_COMPOSER_CURSOR_HISTORY)
      : combined
  return {
    current: nextCursor,
    prev,
    next: null,
    page: pager.page + 1
  }
}

export function retreatCursorPager(pager: BoundedCursorPager): BoundedCursorPager {
  if (pager.prev.length === 0) return emptyCursorPager()
  const prev = pager.prev.slice(0, -1)
  return {
    current: pager.prev[pager.prev.length - 1],
    prev,
    next: null,
    page: Math.max(0, pager.page - 1)
  }
}

/** Updates staged config options without ever storing or sending an empty string. */
export function applyStagedSelectOption(
  options: Record<string, string | boolean>,
  optionId: string,
  rawValue: string
): Record<string, string | boolean> {
  const next = { ...options }
  if (rawValue === '') {
    delete next[optionId]
  } else {
    next[optionId] = rawValue
  }
  return next
}

export function isSessionStatusEditable(
  status: string | undefined,
  activeTurnId?: string | null
): boolean {
  if (activeTurnId) return false
  if (!status) return true
  return EDITABLE_STATUSES.has(status.trim().toLowerCase())
}

export function getComposerModelLockReason(input: {
  connected: boolean
  archived: boolean
  status?: string
  activeTurnId?: string | null
  selectedAgent: AgentConfigItem | null
  selection: AgentSessionSelection | null
  available: boolean
}): ComposerModelLockReason {
  if (!input.connected) return 'disconnected'
  if (input.archived || input.selection?.archived) return 'archived'
  if (!isSessionStatusEditable(input.status, input.activeTurnId)) return 'busy'
  if (!input.selectedAgent || !input.selection) return 'missing_binding'
  if (!input.selectedAgent.enabled || input.selectedAgent.needsReview) return 'needs_review'
  if (input.selection.requiresNewSession) return 'requires_new_session'
  if (!input.available) return 'unavailable'
  return null
}

/** Excludes keys already controlled by dedicated model/mode pickers. */
export function filterSessionConfigOptions(
  items: readonly AgentConfigOptionItem[]
): AgentConfigOptionItem[] {
  return items.filter((item) => {
    if (item.id === 'model' || item.id === 'mode') return false
    if (item.type === 'boolean') return true
    if (item.type === 'select') return Boolean(item.choices && item.choices.length > 0)
    return false
  })
}

export function currentModelValue(
  selection: AgentSessionSelection | null,
  staged: StagedSelection | null
): string {
  if (staged && staged.token === selection?.token && staged.model) {
    return staged.model.kind === 'clear' ? '' : staged.model.id
  }
  const value = selection?.modelId ?? selection?.configOptionValues?.model
  return typeof value === 'string' ? value : ''
}

export function currentModeValue(
  selection: AgentSessionSelection | null,
  staged: StagedSelection | null
): string {
  if (staged && staged.token === selection?.token && staged.mode) {
    return staged.mode.kind === 'clear' ? '' : staged.mode.id
  }
  const value = selection?.modeId ?? selection?.configOptionValues?.mode
  return typeof value === 'string' ? value : ''
}

export function currentOptionValue(
  selection: AgentSessionSelection | null,
  staged: StagedSelection | null,
  optionId: string
): string | boolean | undefined {
  if (staged && staged.token === selection?.token && optionId in staged.options) {
    return staged.options[optionId]
  }
  return selection?.configOptionValues?.[optionId]
}

export interface SessionModelSummary {
  readonly sessionId: string
  readonly modelId: string | null
  readonly modeId: string | null
}

export function summaryFromSelection(selection: AgentSessionSelection): SessionModelSummary {
  const model = selection.modelId ?? selection.configOptionValues?.model
  const mode = selection.modeId ?? selection.configOptionValues?.mode
  return {
    sessionId: selection.sessionId,
    modelId: typeof model === 'string' && model.length > 0 ? model : null,
    modeId: typeof mode === 'string' && mode.length > 0 ? mode : null
  }
}

export function applySummaryPatch(
  prev: SessionModelSummary | null,
  patch: {
    sessionId: string
    modelId?: string | null
    modeId?: string | null
  }
): SessionModelSummary {
  const base =
    prev && prev.sessionId === patch.sessionId
      ? prev
      : {
          sessionId: patch.sessionId,
          modelId: null,
          modeId: null
        }
  return {
    sessionId: patch.sessionId,
    modelId: patch.modelId !== undefined ? patch.modelId : base.modelId,
    modeId: patch.modeId !== undefined ? patch.modeId : base.modeId
  }
}

export function formatComposerTriggerLabel(
  summary: SessionModelSummary | null,
  sessionId: string | null,
  isZh: boolean
): string {
  const active = summary && summary.sessionId === sessionId ? summary : null
  const parts = [active?.modelId, active?.modeId].filter(
    (part): part is string => typeof part === 'string' && part.length > 0
  )
  return parts.length > 0 ? parts.join(' · ') : isZh ? '会话模型' : 'Model & mode'
}

export function classifyComposerModelError(err: unknown, isZh: boolean): string {
  const code = (err instanceof Error ? err.message : String(err ?? '')).trim().toLowerCase()
  if (code === 'stale' || code === 'conflict') {
    return isZh
      ? '会话配置已变化，请刷新后重试。'
      : 'Session settings changed. Reload and try again.'
  }
  if (code === 'busy' || code === 'unavailable') {
    return isZh ? '会话正在运行，结束后再切换。' : 'Session is active. Switch after it finishes.'
  }
  if (code === 'unauthorized') {
    return isZh ? '无权修改当前会话设置。' : 'Not authorized to change this session.'
  }
  return isZh ? '未能更新当前会话设置。' : 'Could not update this session.'
}
