import type {
  NavGroupRow,
  NavLocateRow,
  NavPage,
  NavSessionRow,
  NavigationList,
  NavigationPart,
  NavigationWatchEvent
} from '@lody/components/hooks/use-navigation-view'
import type {
  CanonicalAcpCommandSummary,
  CanonicalAcpConfigOption,
  CanonicalAcpConfigOptionChoice,
  CanonicalAcpModelSummary,
  CanonicalAcpSessionModeSummary,
  CanonicalBotRow,
  CanonicalInteractionRow,
  CanonicalMachineFlockRow,
  CanonicalRuntimeStateRow,
  CanonicalScheduleRow,
  CanonicalSessionMetaRow,
  CanonicalViewWatchEvent,
  CanonicalWorkspaceCatalogRow
} from '@lody/components/providers/canonical-app-server-registry'
import type {
  NextHistoryAnchorState,
  NextHistoryCoverage,
  NextHistoryPage,
  NextHistoryRowDetail,
  NextHistorySyncKind,
  NextHistoryWatchEvent,
  NextMessageRow,
  NextSessionFactsResult,
  NextTurnOrdering
} from '@lody/components/providers/canonical-next-history-reader'
import {
  CanonicalClientError,
  assertExpectedScope,
  isNonEmptyString,
  isNonNegativeInt,
  isPlainRecord,
  isValidU32Id,
  parseOptionalBool,
  parseOptionalNonNegativeInt,
  parseOptionalString,
  utf8ByteLength,
  type CanonicalAppendOutcome,
  type CanonicalAppendRow,
  type CanonicalAttachResult,
  type CanonicalPage,
  type CanonicalRow,
  type CanonicalWatchEvent
} from './errors-and-validation'

export const DEFAULT_NAVIGATION_WINDOW_BYTES = 65_536
export const NAVIGATION_MAX_PAGE_LIMIT = 128

export function parseAttachResult(
  raw: unknown,
  expectedWorkspaceId: string
): CanonicalAttachResult {
  if (!isPlainRecord(raw)) {
    throw new CanonicalClientError('invalidRequest', 'workspace/attach returned non-object result')
  }
  if (!isValidU32Id(raw.scopeId)) {
    throw new CanonicalClientError('invalidRequest', 'workspace/attach returned invalid scopeId')
  }
  if (raw.workspaceId !== expectedWorkspaceId) {
    throw new CanonicalClientError(
      'unauthorized',
      `workspace/attach returned mismatched workspaceId`
    )
  }
  if (!isNonEmptyString(raw.machineId)) {
    throw new CanonicalClientError('invalidRequest', 'workspace/attach missing machineId')
  }
  if (!isNonEmptyString(raw.userId)) {
    throw new CanonicalClientError('invalidRequest', 'workspace/attach missing userId')
  }
  if (!isPlainRecord(raw.capabilities)) {
    throw new CanonicalClientError('invalidRequest', 'workspace/attach missing capabilities')
  }
  const caps = raw.capabilities
  const history = Boolean(caps.history)
  const inputReceipt = Boolean(caps.inputReceipt)
  const inputSubmit = Boolean(caps.inputSubmit) && inputReceipt
  const turnStop = Boolean(caps.turnStop)
  return {
    scopeId: raw.scopeId,
    workspaceId: expectedWorkspaceId,
    machineId: raw.machineId,
    userId: raw.userId,
    capabilities: {
      history,
      inputSubmit,
      inputReceipt,
      turnStop,
      ...(typeof caps.pageReplace === 'boolean' ? { pageReplace: caps.pageReplace } : {}),
      ...(typeof caps.viewDelta === 'number' || caps.viewDelta === null
        ? { viewDelta: caps.viewDelta }
        : {})
    }
  }
}

export function parseCanonicalPage(raw: unknown): CanonicalPage {
  if (!isPlainRecord(raw)) {
    throw new CanonicalClientError('invalidRequest', 'Malformed canonical page payload')
  }
  // Accept nested `{ info }` if an extended harness emits it, or flattened wire `PageInfo`.
  const info = isPlainRecord(raw.info) ? raw.info : raw
  if (typeof raw.revision !== 'number' || !Number.isInteger(raw.revision) || raw.revision < 0) {
    throw new CanonicalClientError('invalidRequest', 'Canonical page missing valid revision')
  }
  if (!Array.isArray(raw.items)) {
    throw new CanonicalClientError('invalidRequest', 'Canonical page missing items array')
  }
  const before =
    info.before === null ? null : typeof info.before === 'string' ? info.before : undefined
  const after = info.after === null ? null : typeof info.after === 'string' ? info.after : undefined
  if (before === undefined || after === undefined) {
    throw new CanonicalClientError('gap', 'Canonical page missing explicit before/after cursors')
  }
  const consistency = info.consistency === 'live' ? 'live' : 'snapshot'
  const coverage: NextHistoryCoverage =
    info.coverage === 'complete' || info.coverage === 'partial' || info.coverage === 'limited'
      ? info.coverage
      : 'partial'
  const sync: NextHistorySyncKind =
    info.sync === 'local' ||
    info.sync === 'catchingUp' ||
    info.sync === 'pendingUpload' ||
    info.sync === 'failed'
      ? info.sync
      : 'local'
  return {
    revision: raw.revision,
    items: raw.items as CanonicalRow[],
    before,
    after,
    consistency,
    coverage,
    ...(info.coverageReason !== undefined
      ? { coverageReason: info.coverageReason as string | null }
      : {}),
    ...(info.anchor !== undefined ? { anchor: info.anchor as NextHistoryAnchorState | null } : {}),
    sync,
    ...(info.syncDetail !== undefined ? { syncDetail: info.syncDetail as string | null } : {})
  }
}

export function applyCanonicalAppend(
  current: CanonicalPage,
  append: CanonicalAppendOutcome
): CanonicalPage {
  if (
    append.base !== current.revision ||
    append.revision === append.base ||
    append.rows.length === 0 ||
    append.rows.length > current.items.length
  ) {
    throw new CanonicalClientError('gap', 'Append baseline mismatch')
  }
  const byId = new Map<string, CanonicalAppendRow>()
  for (const row of append.rows) {
    if (!isNonEmptyString(row.id) || byId.has(row.id)) {
      throw new CanonicalClientError('gap', 'Append row id invalid or duplicated')
    }
    byId.set(row.id, row)
  }
  let applied = 0
  const items = current.items.map((row) => {
    const patch = byId.get(row.id)
    if (!patch) return row
    if (patch.version === row.version || patch.offset !== utf8ByteLength(row.body)) {
      throw new CanonicalClientError('gap', 'Append row version or UTF-8 byte offset mismatch')
    }
    applied += 1
    return {
      ...row,
      version: patch.version,
      body: row.body + patch.text
    }
  })
  if (applied !== byId.size) {
    throw new CanonicalClientError('gap', 'Append referenced unknown row')
  }
  return {
    revision: append.revision,
    items,
    before: append.info.before,
    after: append.info.after,
    consistency: append.info.consistency,
    coverage: append.info.coverage,
    ...(append.info.coverageReason !== undefined
      ? { coverageReason: append.info.coverageReason }
      : {}),
    ...(append.info.anchor !== undefined ? { anchor: append.info.anchor } : {}),
    sync: append.info.sync,
    ...(append.info.syncDetail !== undefined ? { syncDetail: append.info.syncDetail } : {})
  }
}

export function applyCanonicalRowReplace(
  current: CanonicalPage,
  revision: number,
  row: CanonicalRow
): CanonicalPage {
  let found = false
  const items = current.items.map((existing) => {
    if (existing.id !== row.id) return existing
    found = true
    return row
  })
  if (!found) {
    items.push(row)
  }
  return { ...current, revision, items }
}

export function parseRefreshOutcome(
  rawJson: string
): { kind: 'unchanged' } | { kind: 'snapshot'; page: CanonicalPage } {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch (cause) {
    throw new CanonicalClientError('invalidRequest', 'Invalid JSON from receive_refresh', { cause })
  }
  if (parsed === null || parsed === 'unchanged') {
    return { kind: 'unchanged' }
  }
  if (isPlainRecord(parsed)) {
    if (parsed.kind === 'unchanged' || parsed.state === 'unchanged' || parsed.unchanged === true) {
      return { kind: 'unchanged' }
    }
    if (isPlainRecord(parsed.page)) {
      return { kind: 'snapshot', page: parseCanonicalPage(parsed.page) }
    }
  }
  return { kind: 'snapshot', page: parseCanonicalPage(parsed) }
}

export function toNextMessageRow(row: CanonicalRow): NextMessageRow {
  const detail = row.detail
  const normalizedDetail: NextHistoryRowDetail =
    isPlainRecord(detail) &&
    (detail.kind === 'turn' || detail.kind === 'message' || detail.kind === 'unavailable')
      ? (detail as unknown as NextHistoryRowDetail)
      : { kind: 'unavailable' }
  return {
    id: row.id,
    version: row.version,
    body: row.body,
    detail: normalizedDetail
  }
}

export function toNextHistoryPage(page: CanonicalPage): NextHistoryPage {
  return {
    revision: page.revision,
    items: page.items.map(toNextMessageRow),
    info: {
      before: page.before,
      after: page.after,
      consistency: page.consistency,
      coverage: page.coverage,
      ...(page.coverageReason !== undefined ? { coverageReason: page.coverageReason } : {}),
      ...(page.anchor !== undefined ? { anchor: page.anchor } : {}),
      sync: page.sync,
      ...(page.syncDetail !== undefined ? { syncDetail: page.syncDetail } : {})
    }
  }
}

export function mapWatchEventToHistory(event: CanonicalWatchEvent): NextHistoryWatchEvent {
  switch (event.kind) {
    case 'snapshot':
      return { kind: 'snapshot', page: toNextHistoryPage(event.page) }
    case 'replacePage':
      return { kind: 'replacePage', page: toNextHistoryPage(event.page) }
    case 'replaceRow':
      return {
        kind: 'replaceRow',
        revision: event.revision,
        row: toNextMessageRow(event.row)
      }
    case 'append': {
      const updatedIds = new Set(event.append.rows.map((r) => r.id))
      const items = event.page
        ? event.page.items.filter((row) => updatedIds.has(row.id)).map(toNextMessageRow)
        : event.append.rows.map((row) => ({
            id: row.id,
            version: row.version,
            body: row.text,
            detail: { kind: 'unavailable' as const }
          }))
      return {
        kind: 'append',
        revision: event.append.revision,
        items,
        info: event.append.info
      }
    }
    case 'closed':
      return {
        kind: 'closed',
        ...(event.reason !== undefined ? { reason: event.reason } : {})
      }
    case 'invalidated':
      return {
        kind: 'invalidated',
        scopeId: event.scopeId,
        ...(event.reason !== undefined ? { reason: event.reason } : {})
      }
  }
}

export function clampNavigationRows(limit: number): number {
  if (!Number.isFinite(limit)) return NAVIGATION_MAX_PAGE_LIMIT
  return Math.max(1, Math.min(NAVIGATION_MAX_PAGE_LIMIT, Math.floor(limit)))
}

function buildWireNavigationList(list: NavigationList): Record<string, unknown> {
  if (list.kind === 'active') {
    const wire: Record<string, unknown> = {
      kind: 'active',
      scope: list.scope,
      groupBy: list.groupBy,
      zone: list.zone
    }
    if (list.owners !== undefined) wire.owners = list.owners
    if (list.machines !== undefined) wire.machines = list.machines
    if (list.projects !== undefined) wire.projects = list.projects
    if (list.search !== undefined) wire.search = list.search
    return wire
  }
  const wire: Record<string, unknown> = {
    kind: 'archive',
    scope: list.scope,
    projectGroup: list.projectGroup,
    sort: list.sort
  }
  if (list.search !== undefined) wire.search = list.search
  return wire
}

function buildWireNavigationPart(part: NavigationPart): Record<string, unknown> {
  switch (part.kind) {
    case 'groups':
      return { kind: 'groups' }
    case 'roots':
      return { kind: 'roots', group: part.group, layout: part.layout }
    case 'children':
      return { kind: 'children', parent: part.parent, layout: part.layout }
    case 'locate':
      return {
        kind: 'locate',
        sessionId: part.sessionId,
        ...(part.layout !== undefined ? { layout: part.layout } : {})
      }
  }
}

export function buildNavigationQuery(
  workspaceId: string,
  list: NavigationList,
  part: NavigationPart
): Record<string, unknown> {
  return {
    kind: 'navigation',
    workspaceId,
    list: buildWireNavigationList(list),
    part: buildWireNavigationPart(part)
  }
}

export function unwrapNavGroupRow(row: CanonicalRow): NavGroupRow | null {
  const detail = row.detail
  if (!isPlainRecord(detail) || detail.kind === 'unavailable') return null
  if (detail.kind !== 'navGroup' || !isPlainRecord(detail.group)) return null
  return detail.group as unknown as NavGroupRow
}

export function unwrapNavSessionRow(row: CanonicalRow): NavSessionRow | null {
  const detail = row.detail
  if (!isPlainRecord(detail) || detail.kind === 'unavailable') return null
  if (detail.kind !== 'navSession' || !isPlainRecord(detail.session)) return null
  return detail.session as unknown as NavSessionRow
}

export function unwrapNavLocateRow(row: CanonicalRow): NavLocateRow | null {
  const detail = row.detail
  if (!isPlainRecord(detail) || detail.kind === 'unavailable') return null
  if (detail.kind !== 'navLocate' || !isPlainRecord(detail.locate)) return null
  return detail.locate as unknown as NavLocateRow
}

export function unwrapRuntimeStateRow(row: CanonicalRow): CanonicalRuntimeStateRow | null {
  const detail = row.detail
  if (!isPlainRecord(detail) || detail.kind === 'unavailable') return null
  if (detail.kind !== 'runtimeState' || !isPlainRecord(detail.state)) return null
  const s = detail.state
  if (
    typeof s.agent !== 'string' ||
    typeof s.access !== 'string' ||
    typeof s.meta !== 'string' ||
    typeof s.permissions !== 'string' ||
    typeof s.cloud !== 'string'
  ) {
    return null
  }
  return s as unknown as CanonicalRuntimeStateRow
}

export function unwrapInteractionRow(row: CanonicalRow): CanonicalInteractionRow | null {
  const detail = row.detail
  if (!isPlainRecord(detail) || detail.kind === 'unavailable') return null
  if (detail.kind !== 'interaction' || !isPlainRecord(detail.interaction)) return null
  const item = detail.interaction
  if (
    !isNonEmptyString(item.requestId) ||
    !isNonEmptyString(item.bindingToken) ||
    !Array.isArray(item.options) ||
    typeof item.requestedAtMs !== 'number'
  ) {
    return null
  }
  return item as unknown as CanonicalInteractionRow
}

export function unwrapWorkspaceCatalogRow(row: CanonicalRow): CanonicalWorkspaceCatalogRow | null {
  const detail = row.detail
  if (!isPlainRecord(detail) || detail.kind === 'unavailable') return null
  if (detail.kind !== 'workspaceCatalog' || !isPlainRecord(detail.entry)) return null
  const entry = detail.entry
  if (!isNonEmptyString(entry.id) || typeof entry.kind !== 'string') return null
  if (
    entry.kind !== 'pinSection' &&
    entry.kind !== 'mcpServer' &&
    entry.kind !== 'agentRole' &&
    entry.kind !== 'bot' &&
    entry.kind !== 'memoryRepo' &&
    entry.kind !== 'projectGroup' &&
    entry.kind !== 'projectMcpDefault' &&
    entry.kind !== 'gitCommitIdentity'
  ) {
    return null
  }
  return entry as unknown as CanonicalWorkspaceCatalogRow
}

function parseAcpSessionModes(value: unknown): readonly CanonicalAcpSessionModeSummary[] | null {
  if (!Array.isArray(value)) return null
  const out: CanonicalAcpSessionModeSummary[] = []
  for (const item of value) {
    if (!isPlainRecord(item) || !isNonEmptyString(item.id) || typeof item.name !== 'string') {
      return null
    }
    const desc = parseOptionalString(item.description)
    if (!desc.ok) return null
    out.push({
      id: item.id,
      name: item.name,
      ...(desc.value !== undefined ? { description: desc.value } : {})
    })
  }
  return out
}

function parseAcpModels(value: unknown): readonly CanonicalAcpModelSummary[] | null {
  if (!Array.isArray(value)) return null
  const out: CanonicalAcpModelSummary[] = []
  for (const item of value) {
    if (!isPlainRecord(item) || !isNonEmptyString(item.modelId) || typeof item.name !== 'string') {
      return null
    }
    const desc = parseOptionalString(item.description)
    if (!desc.ok) return null
    out.push({
      modelId: item.modelId,
      name: item.name,
      ...(desc.value !== undefined ? { description: desc.value } : {})
    })
  }
  return out
}

function parseAcpConfigOptionChoices(
  value: unknown
): readonly CanonicalAcpConfigOptionChoice[] | null {
  if (!Array.isArray(value)) return null
  const out: CanonicalAcpConfigOptionChoice[] = []
  for (const item of value) {
    if (!isPlainRecord(item) || !isNonEmptyString(item.value) || typeof item.name !== 'string') {
      return null
    }
    const desc = parseOptionalString(item.description)
    if (!desc.ok) return null
    out.push({
      value: item.value,
      name: item.name,
      ...(desc.value !== undefined ? { description: desc.value } : {})
    })
  }
  return out
}

function parseAcpConfigOptions(value: unknown): readonly CanonicalAcpConfigOption[] | null {
  if (!Array.isArray(value)) return null
  const out: CanonicalAcpConfigOption[] = []
  for (const item of value) {
    if (!isPlainRecord(item) || !isNonEmptyString(item.id) || typeof item.name !== 'string') {
      return null
    }
    const category = parseOptionalString(item.category)
    const currentValue = parseOptionalString(item.currentValue)
    if (!category.ok || !currentValue.ok) return null
    let options: readonly CanonicalAcpConfigOptionChoice[] | undefined
    if (item.options !== undefined) {
      const parsedOptions = parseAcpConfigOptionChoices(item.options)
      if (!parsedOptions) return null
      options = parsedOptions
    }
    out.push({
      id: item.id,
      name: item.name,
      ...(category.value !== undefined ? { category: category.value } : {}),
      ...(currentValue.value !== undefined ? { currentValue: currentValue.value } : {}),
      ...(options !== undefined ? { options } : {})
    })
  }
  return out
}

function parseAcpCommands(value: unknown): readonly CanonicalAcpCommandSummary[] | null {
  if (!Array.isArray(value)) return null
  const out: CanonicalAcpCommandSummary[] = []
  for (const item of value) {
    if (!isPlainRecord(item) || !isNonEmptyString(item.name)) return null
    const desc = parseOptionalString(item.description)
    if (!desc.ok) return null
    out.push({
      name: item.name,
      ...(desc.value !== undefined ? { description: desc.value } : {})
    })
  }
  return out
}

function parseCanonicalMachineFlockRow(entry: unknown): CanonicalMachineFlockRow | null {
  if (!isPlainRecord(entry) || !isNonEmptyString(entry.id) || typeof entry.kind !== 'string') {
    return null
  }
  switch (entry.kind) {
    case 'agentConfig':
    case 'localProject':
    case 'dotlodyPath':
    case 'capability':
      return entry as unknown as CanonicalMachineFlockRow
    case 'acpCapability': {
      if (
        !isNonEmptyString(entry.machineId) ||
        !isNonEmptyString(entry.cliType) ||
        !isNonEmptyString(entry.agentType) ||
        !isNonNegativeInt(entry.fetchedAt) ||
        !isNonNegativeInt(entry.revision)
      ) {
        return null
      }
      const cacheVersion = parseOptionalNonNegativeInt(entry.cacheVersion)
      const provenance = parseOptionalString(entry.provenance)
      const sourceVersion = parseOptionalString(entry.sourceVersion)
      const acknowledgedSteer = parseOptionalBool(entry.acknowledgedSteer)
      const sessionFork = parseOptionalBool(entry.sessionFork)
      const sessionTitle = parseOptionalBool(entry.sessionTitle)
      const systemPrompt = parseOptionalBool(entry.systemPrompt)
      const sessionForkWorktree = parseOptionalBool(entry.sessionForkWorktree)
      if (
        !cacheVersion.ok ||
        !provenance.ok ||
        !sourceVersion.ok ||
        !acknowledgedSteer.ok ||
        !sessionFork.ok ||
        !sessionTitle.ok ||
        !systemPrompt.ok ||
        !sessionForkWorktree.ok
      ) {
        return null
      }
      let goalActions: readonly string[] | undefined
      if (entry.goalActions !== undefined) {
        if (!Array.isArray(entry.goalActions) || !entry.goalActions.every(isNonEmptyString)) {
          return null
        }
        goalActions = [...entry.goalActions]
      }
      let modes: readonly CanonicalAcpSessionModeSummary[] | undefined
      if (entry.modes !== undefined) {
        const parsed = parseAcpSessionModes(entry.modes)
        if (!parsed) return null
        modes = parsed
      }
      let models: readonly CanonicalAcpModelSummary[] | undefined
      if (entry.models !== undefined) {
        const parsed = parseAcpModels(entry.models)
        if (!parsed) return null
        models = parsed
      }
      let configOptions: readonly CanonicalAcpConfigOption[] | undefined
      if (entry.configOptions !== undefined) {
        const parsed = parseAcpConfigOptions(entry.configOptions)
        if (!parsed) return null
        configOptions = parsed
      }
      let availableCommands: readonly CanonicalAcpCommandSummary[] | undefined
      if (entry.availableCommands !== undefined) {
        const parsed = parseAcpCommands(entry.availableCommands)
        if (!parsed) return null
        availableCommands = parsed
      }
      return {
        kind: 'acpCapability',
        id: entry.id,
        machineId: entry.machineId,
        cliType: entry.cliType,
        agentType: entry.agentType,
        ...(cacheVersion.value !== undefined ? { cacheVersion: cacheVersion.value } : {}),
        ...(provenance.value !== undefined ? { provenance: provenance.value } : {}),
        ...(sourceVersion.value !== undefined ? { sourceVersion: sourceVersion.value } : {}),
        ...(acknowledgedSteer.value !== undefined
          ? { acknowledgedSteer: acknowledgedSteer.value }
          : {}),
        ...(sessionFork.value !== undefined ? { sessionFork: sessionFork.value } : {}),
        ...(sessionTitle.value !== undefined ? { sessionTitle: sessionTitle.value } : {}),
        ...(systemPrompt.value !== undefined ? { systemPrompt: systemPrompt.value } : {}),
        ...(sessionForkWorktree.value !== undefined
          ? { sessionForkWorktree: sessionForkWorktree.value }
          : {}),
        ...(goalActions !== undefined ? { goalActions } : {}),
        ...(modes !== undefined ? { modes } : {}),
        ...(models !== undefined ? { models } : {}),
        ...(configOptions !== undefined ? { configOptions } : {}),
        ...(availableCommands !== undefined ? { availableCommands } : {}),
        fetchedAt: entry.fetchedAt,
        revision: entry.revision
      }
    }
    case 'providerSetup': {
      const failureCode = parseOptionalString(entry.failureCode)
      const failureDetail = parseOptionalString(entry.failureDetail)
      if (
        !isNonEmptyString(entry.machineId) ||
        !isNonEmptyString(entry.provider) ||
        !isNonEmptyString(entry.status) ||
        !failureCode.ok ||
        !failureDetail.ok ||
        !isNonNegativeInt(entry.updatedAtMs) ||
        !isNonNegativeInt(entry.revision)
      ) {
        return null
      }
      return {
        kind: 'providerSetup',
        id: entry.id,
        machineId: entry.machineId,
        provider: entry.provider,
        status: entry.status,
        ...(failureCode.value !== undefined ? { failureCode: failureCode.value } : {}),
        ...(failureDetail.value !== undefined ? { failureDetail: failureDetail.value } : {}),
        updatedAtMs: entry.updatedAtMs,
        revision: entry.revision
      }
    }
    case 'rateLimit': {
      if (
        !isNonEmptyString(entry.machineId) ||
        !isNonEmptyString(entry.limitId) ||
        !isNonEmptyString(entry.status) ||
        !isNonNegativeInt(entry.updatedAtMs) ||
        !isNonNegativeInt(entry.revision)
      ) {
        return null
      }
      const agentConfigId = parseOptionalString(entry.agentConfigId)
      const cliType = parseOptionalString(entry.cliType)
      const resetAtMs = parseOptionalNonNegativeInt(entry.resetAtMs)
      if (!agentConfigId.ok || !cliType.ok || !resetAtMs.ok) return null
      return {
        kind: 'rateLimit',
        id: entry.id,
        machineId: entry.machineId,
        ...(agentConfigId.value !== undefined ? { agentConfigId: agentConfigId.value } : {}),
        ...(cliType.value !== undefined ? { cliType: cliType.value } : {}),
        limitId: entry.limitId,
        status: entry.status,
        ...(resetAtMs.value !== undefined ? { resetAtMs: resetAtMs.value } : {}),
        updatedAtMs: entry.updatedAtMs,
        revision: entry.revision
      }
    }
    default:
      return null
  }
}

export function unwrapMachineFlockRow(row: CanonicalRow): CanonicalMachineFlockRow | null {
  const detail = row.detail
  if (!isPlainRecord(detail) || detail.kind === 'unavailable') return null
  if (detail.kind !== 'machineFlock' || !isPlainRecord(detail.entry)) return null
  return parseCanonicalMachineFlockRow(detail.entry)
}

export function unwrapScheduleRow(row: CanonicalRow): CanonicalScheduleRow | null {
  const detail = row.detail
  if (!isPlainRecord(detail) || detail.kind === 'unavailable') return null
  if (detail.kind !== 'schedule' || !isPlainRecord(detail.schedule)) return null
  const sched = detail.schedule
  if (!isNonEmptyString(sched.scheduleId) || typeof sched.title !== 'string') return null
  return sched as unknown as CanonicalScheduleRow
}

export function unwrapBotRow(row: CanonicalRow): CanonicalBotRow | null {
  const detail = row.detail
  if (!isPlainRecord(detail) || detail.kind === 'unavailable') return null
  if (detail.kind !== 'bot' || !isPlainRecord(detail.bot)) return null
  const bot = detail.bot
  if (!isNonEmptyString(bot.id) || typeof bot.name !== 'string') return null
  return bot as unknown as CanonicalBotRow
}

export function unwrapSessionMetaRow(row: CanonicalRow): CanonicalSessionMetaRow | null {
  const detail = row.detail
  if (!isPlainRecord(detail) || detail.kind === 'unavailable') return null
  if (detail.kind !== 'session' || !isNonEmptyString(detail.machineId)) return null
  return {
    id: row.id,
    title: row.body,
    machineId: detail.machineId,
    ...(typeof detail.projectId === 'string' ? { projectId: detail.projectId } : {}),
    ...(typeof detail.projectName === 'string' ? { projectName: detail.projectName } : {}),
    updatedAt: typeof detail.updatedAt === 'number' ? detail.updatedAt : 0,
    createdAt: typeof detail.createdAt === 'number' ? detail.createdAt : 0,
    status: typeof detail.status === 'string' ? detail.status : 'idle',
    archived: detail.archived === true,
    ...(typeof detail.activeTurnId === 'string' ? { activeTurnId: detail.activeTurnId } : {}),
    isPinned: detail.isPinned === true,
    unread: detail.unread === true,
    ...(typeof detail.failedUserMsgId === 'string'
      ? { failedUserMsgId: detail.failedUserMsgId }
      : {}),
    readOnly: detail.readOnly === true
  }
}

export function mapWatchEventToCanonicalData<T>(
  event: CanonicalWatchEvent,
  unwrap: (row: CanonicalRow) => T | null
): CanonicalViewWatchEvent<T> | null {
  const unwrapAll = (page: CanonicalPage): T[] => {
    const items: T[] = []
    for (const row of page.items) {
      const item = unwrap(row)
      if (item !== null) items.push(item)
    }
    return items
  }
  switch (event.kind) {
    case 'snapshot':
      return {
        kind: 'snapshot',
        items: unwrapAll(event.page),
        revision: event.page.revision,
        consistency: event.page.consistency
      }
    case 'replacePage':
      return {
        kind: 'replace',
        items: unwrapAll(event.page),
        revision: event.page.revision,
        consistency: event.page.consistency
      }
    case 'replaceRow': {
      const item = unwrap(event.row)
      if (item === null) {
        return { kind: 'remove', ids: [event.row.id], revision: event.revision }
      }
      return { kind: 'upsert', items: [item], revision: event.revision }
    }
    case 'append':
      return null
    case 'closed':
      return {
        kind: 'closed',
        ...(event.reason !== undefined ? { reason: event.reason } : {})
      }
    case 'invalidated':
      return {
        kind: 'invalidated',
        scopeId: event.scopeId,
        ...(event.reason !== undefined ? { reason: event.reason } : {})
      }
  }
}

export function parseNavigationMoveResult(raw: unknown, idField: 'sessionId' | 'sectionId'): void {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw[idField]) ||
    typeof raw.layoutRevision !== 'number' ||
    !Number.isInteger(raw.layoutRevision) ||
    raw.layoutRevision < 0
  ) {
    throw new CanonicalClientError(
      'invalidRequest',
      `Malformed navigation move result for '${idField}'`
    )
  }
}

export function toNavPage<T>(
  page: CanonicalPage,
  unwrap: (row: CanonicalRow) => T | null
): NavPage<T> {
  const items: T[] = []
  for (const row of page.items) {
    const item = unwrap(row)
    if (item !== null) items.push(item)
  }
  return {
    layoutRevision: page.revision,
    items,
    after: page.after,
    hasAfter: page.after !== null,
    consistency: page.consistency
  }
}

export function mapWatchEventToNavigation<T>(
  event: CanonicalWatchEvent,
  unwrap: (row: CanonicalRow) => T | null
): NavigationWatchEvent<T> | null {
  switch (event.kind) {
    case 'snapshot':
      return { kind: 'snapshot', page: toNavPage(event.page, unwrap) }
    case 'replacePage':
      return { kind: 'replace', page: toNavPage(event.page, unwrap) }
    case 'replaceRow': {
      const item = unwrap(event.row)
      if (item === null) {
        return { kind: 'remove', layoutRevision: event.revision, ids: [event.row.id] }
      }
      return { kind: 'upsert', layoutRevision: event.revision, items: [item] }
    }
    case 'append':
      return null
    case 'closed':
      return {
        kind: 'closed',
        ...(event.reason !== undefined ? { reason: event.reason } : {})
      }
    case 'invalidated':
      return {
        kind: 'invalidated',
        scopeId: event.scopeId,
        ...(event.reason !== undefined ? { reason: event.reason } : {})
      }
  }
}

export function parseTurnOrderResult(
  rawResult: unknown,
  expectedScopeId: number
): NextTurnOrdering {
  assertExpectedScope(rawResult, expectedScopeId)
  if (
    rawResult === 'before' ||
    rawResult === 'equal' ||
    rawResult === 'after' ||
    rawResult === 'unknown'
  ) {
    return rawResult
  }
  if (
    isPlainRecord(rawResult) &&
    (rawResult.ordering === 'before' ||
      rawResult.ordering === 'equal' ||
      rawResult.ordering === 'after' ||
      rawResult.ordering === 'unknown')
  ) {
    return rawResult.ordering
  }
  throw new CanonicalClientError('invalidRequest', 'Unexpected turnOrder response')
}

export function parseSessionFactsResult(
  rawResult: unknown,
  expectedScopeId: number
): NextSessionFactsResult | null {
  if (rawResult === null || rawResult === undefined) return null
  assertExpectedScope(rawResult, expectedScopeId)
  if (isPlainRecord(rawResult) && 'facts' in rawResult) {
    return (rawResult.facts as NextSessionFactsResult | null) ?? null
  }
  return rawResult as NextSessionFactsResult
}
