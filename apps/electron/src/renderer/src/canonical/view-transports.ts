import {
  METHOD_NAVIGATION_MOVE_SECTION,
  METHOD_NAVIGATION_MOVE_SESSION,
  METHOD_SESSION_UPSERT_TURN
} from '@lody/shared/app-server-wire'
import type { CanonicalNavigationTransport } from '@lody/components/hooks/use-navigation-view'
import type { CanonicalWorkspaceDataTransport } from '@lody/components/providers/canonical-app-server-registry'
import type {
  CanonicalHistoryTransport,
  CanonicalWatchHandle,
  NextRangeResult,
  NextSessionFactsResult,
  NextTurnOrdering,
  NextUpsertTurnResult
} from '@lody/components/providers/canonical-next-history-reader'
import {
  CanonicalClientError,
  DEFAULT_DATA_VIEW_MAX_ROWS,
  DEFAULT_DATA_VIEW_WINDOW_BYTES,
  isNonEmptyString,
  type CanonicalCallOptions,
  type CanonicalPage,
  type CanonicalRangeRequest,
  type CanonicalSessionFactsRequest,
  type CanonicalTurnOrderRequest,
  type CanonicalWatchEvent,
  type CanonicalWatchOptions,
  type CanonicalWindow,
  type ExecuteCanonicalCommandFn
} from './errors-and-validation'
import {
  DEFAULT_NAVIGATION_WINDOW_BYTES,
  buildNavigationQuery,
  clampNavigationRows,
  mapWatchEventToCanonicalData,
  mapWatchEventToHistory,
  mapWatchEventToNavigation,
  parseNavigationMoveResult,
  toNavPage,
  toNextHistoryPage,
  unwrapBotRow,
  unwrapInteractionRow,
  unwrapMachineFlockRow,
  unwrapNavGroupRow,
  unwrapNavLocateRow,
  unwrapNavSessionRow,
  unwrapRuntimeStateRow,
  unwrapScheduleRow,
  unwrapSessionMetaRow,
  unwrapWorkspaceCatalogRow
} from './view-decoders'

export interface ViewTransportDeps {
  readonly workspaceId: string
  readonly watch: (
    query: Record<string, unknown>,
    window: CanonicalWindow,
    onEvent: (event: CanonicalWatchEvent) => void,
    watchOptions?: CanonicalWatchOptions
  ) => Promise<CanonicalWatchHandle>
  readonly readPage: (
    query: Record<string, unknown>,
    window: CanonicalWindow,
    callOptions?: CanonicalCallOptions
  ) => Promise<CanonicalPage>
  readonly readRange: (
    request: CanonicalRangeRequest,
    callOptions?: CanonicalCallOptions
  ) => Promise<NextRangeResult>
  readonly readTurnOrder: (
    request: CanonicalTurnOrderRequest,
    callOptions?: CanonicalCallOptions
  ) => Promise<NextTurnOrdering>
  readonly readSessionFacts: (
    request: CanonicalSessionFactsRequest,
    callOptions?: CanonicalCallOptions
  ) => Promise<NextSessionFactsResult | null>
  readonly executeCanonicalCommand: ExecuteCanonicalCommandFn
  readonly dataViewCapabilityCache?: {
    readonly unsupportedKinds: Set<string>
    readonly pendingProbes: Map<string, Promise<void>>
  }
}

export function createCanonicalHistoryTransport(
  deps: ViewTransportDeps,
  defaultSessionId: string
): CanonicalHistoryTransport {
  const {
    workspaceId,
    watch,
    readPage,
    readRange,
    readTurnOrder,
    readSessionFacts,
    executeCanonicalCommand
  } = deps
  return {
    watchHistory(params, onEvent) {
      const targetSessionId = params.sessionId || defaultSessionId
      return watch(
        {
          kind: 'history',
          workspaceId: params.workspaceId || workspaceId,
          sessionId: targetSessionId,
          projection: params.projection
        },
        { at: 'tail', rows: params.rows, bytes: params.bytes },
        (event) => {
          onEvent(mapWatchEventToHistory(event))
        }
      )
    },
    async readHistoryPage(params) {
      const page = await readPage(
        {
          kind: 'history',
          workspaceId: params.workspaceId || workspaceId,
          sessionId: params.sessionId || defaultSessionId,
          projection: params.projection
        },
        { at: params.at, rows: params.rows, bytes: params.bytes }
      )
      return toNextHistoryPage(page)
    },
    readRange(params) {
      return readRange({
        workspaceId: params.workspaceId || workspaceId,
        sessionId: params.sessionId || defaultSessionId,
        id: params.id,
        version: params.version,
        field: params.field,
        start: params.start,
        bytes: params.bytes,
        ...(params.rows !== undefined ? { rows: params.rows } : {})
      })
    },
    readTurnOrder(params) {
      return readTurnOrder({
        workspaceId: params.workspaceId || workspaceId,
        sessionId: params.sessionId || defaultSessionId,
        left: params.left,
        right: params.right
      })
    },
    readSessionFacts(params) {
      return readSessionFacts({
        workspaceId: params.workspaceId || workspaceId,
        sessionId: params.sessionId || defaultSessionId
      })
    },
    upsertTurn(params) {
      return executeCanonicalCommand<NextUpsertTurnResult>(
        METHOD_SESSION_UPSERT_TURN,
        {
          workspaceId: params.workspaceId || workspaceId,
          sessionId: params.sessionId || defaultSessionId,
          turn: params.turn
        },
        undefined,
        (raw) => {
          if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
            throw new CanonicalClientError('invalidRequest', 'Malformed session/upsertTurn result')
          }
          const rec = raw as Record<string, unknown>
          if (
            !isNonEmptyString(rec.sessionId) ||
            !isNonEmptyString(rec.turnId) ||
            typeof rec.matched !== 'boolean' ||
            typeof rec.created !== 'boolean'
          ) {
            throw new CanonicalClientError('invalidRequest', 'Malformed session/upsertTurn result')
          }
          return {
            sessionId: rec.sessionId,
            turnId: rec.turnId,
            matched: rec.matched,
            created: rec.created
          }
        }
      )
    }
  }
}

export function createCanonicalNavigationTransport(
  deps: ViewTransportDeps
): CanonicalNavigationTransport {
  const { workspaceId, watch, readPage, executeCanonicalCommand } = deps
  return {
    watchGroups(params, onEvent) {
      return watch(
        buildNavigationQuery(workspaceId, params.list, { kind: 'groups' }),
        {
          at: 'head',
          rows: clampNavigationRows(params.limit),
          bytes: DEFAULT_NAVIGATION_WINDOW_BYTES
        },
        (event) => {
          const mapped = mapWatchEventToNavigation(event, unwrapNavGroupRow)
          if (mapped) onEvent(mapped)
        }
      )
    },
    watchRoots(params, onEvent) {
      return watch(
        buildNavigationQuery(workspaceId, params.list, params.part),
        {
          at: 'head',
          rows: clampNavigationRows(params.limit),
          bytes: DEFAULT_NAVIGATION_WINDOW_BYTES
        },
        (event) => {
          const mapped = mapWatchEventToNavigation(event, unwrapNavSessionRow)
          if (mapped) onEvent(mapped)
        }
      )
    },
    watchChildren(params, onEvent) {
      return watch(
        buildNavigationQuery(workspaceId, params.list, params.part),
        {
          at: 'head',
          rows: clampNavigationRows(params.limit),
          bytes: DEFAULT_NAVIGATION_WINDOW_BYTES
        },
        (event) => {
          const mapped = mapWatchEventToNavigation(event, unwrapNavSessionRow)
          if (mapped) onEvent(mapped)
        }
      )
    },
    async readMoreGroups(params) {
      const page = await readPage(
        buildNavigationQuery(workspaceId, params.list, { kind: 'groups' }),
        {
          at: { after: params.after },
          rows: clampNavigationRows(params.limit),
          bytes: DEFAULT_NAVIGATION_WINDOW_BYTES
        }
      )
      return toNavPage(page, unwrapNavGroupRow)
    },
    async readMoreRoots(params) {
      const page = await readPage(buildNavigationQuery(workspaceId, params.list, params.part), {
        at: { after: params.after },
        rows: clampNavigationRows(params.limit),
        bytes: DEFAULT_NAVIGATION_WINDOW_BYTES
      })
      return toNavPage(page, unwrapNavSessionRow)
    },
    async readMoreChildren(params) {
      const page = await readPage(buildNavigationQuery(workspaceId, params.list, params.part), {
        at: { after: params.after },
        rows: clampNavigationRows(params.limit),
        bytes: DEFAULT_NAVIGATION_WINDOW_BYTES
      })
      return toNavPage(page, unwrapNavSessionRow)
    },
    async locate(params) {
      const page = await readPage(buildNavigationQuery(workspaceId, params.list, params.part), {
        at: 'tail',
        rows: 1,
        bytes: DEFAULT_NAVIGATION_WINDOW_BYTES
      })
      const first = page.items[0]
      if (!first) return null
      return unwrapNavLocateRow(first)
    },
    async moveSession(sessionId, to, beforeId) {
      if (!isNonEmptyString(sessionId)) {
        throw new CanonicalClientError(
          'invalidRequest',
          'navigation/moveSession requires sessionId'
        )
      }
      if (beforeId !== null && beforeId === sessionId) {
        throw new CanonicalClientError(
          'invalidRequest',
          'navigation/moveSession beforeSessionId cannot equal sessionId'
        )
      }
      const targetGroup =
        to.area === 'focus' ? 'focus' : to.sectionId ? `pinned:${to.sectionId}` : 'pinned'
      await executeCanonicalCommand(
        METHOD_NAVIGATION_MOVE_SESSION,
        {
          workspaceId,
          sessionId,
          targetGroup,
          ...(beforeId !== null ? { beforeSessionId: beforeId } : {})
        },
        undefined,
        (raw) => parseNavigationMoveResult(raw, 'sessionId')
      )
    },
    async moveSection(sectionId, beforeId) {
      if (!isNonEmptyString(sectionId)) {
        throw new CanonicalClientError(
          'invalidRequest',
          'navigation/moveSection requires sectionId'
        )
      }
      if (beforeId !== null && beforeId === sectionId) {
        throw new CanonicalClientError(
          'invalidRequest',
          'navigation/moveSection beforeSectionId cannot equal sectionId'
        )
      }
      await executeCanonicalCommand(
        METHOD_NAVIGATION_MOVE_SECTION,
        {
          workspaceId,
          sectionId,
          ...(beforeId !== null ? { beforeSectionId: beforeId } : {})
        },
        undefined,
        (raw) => parseNavigationMoveResult(raw, 'sectionId')
      )
    }
  }
}

export function createCanonicalWorkspaceDataTransport(
  deps: ViewTransportDeps
): CanonicalWorkspaceDataTransport {
  const { workspaceId, watch, readPage, dataViewCapabilityCache } = deps
  const isUnsupportedErr = (err: unknown): boolean => {
    if (!err || typeof err !== 'object') return false
    const rec = err as { code?: unknown; data?: { code?: unknown } }
    return (
      rec.code === 'unsupported' ||
      rec.code === -32601 ||
      (rec.code === -32005 && (!rec.data?.code || rec.data.code === 'unsupported')) ||
      rec.data?.code === 'unsupported'
    )
  }
  const makeUnsupportedError = (kind: string): CanonicalClientError =>
    new CanonicalClientError('unsupported', `Canonical view ${kind} is unsupported`)
  // Workspace-wide views only: a session view can be unsupported for one session's
  // history backend and supported for the next.
  const guardDataView = async <T>(kind: string, run: () => Promise<T>): Promise<T> => {
    if (!dataViewCapabilityCache) return await run()
    const { unsupportedKinds, pendingProbes } = dataViewCapabilityCache
    if (unsupportedKinds.has(kind)) {
      throw makeUnsupportedError(kind)
    }
    const existingProbe = pendingProbes.get(kind)
    if (existingProbe) {
      await existingProbe
      if (unsupportedKinds.has(kind)) {
        throw makeUnsupportedError(kind)
      }
      return await run()
    }
    let settleProbe!: () => void
    const probe = new Promise<void>((resolve) => {
      settleProbe = resolve
    })
    pendingProbes.set(kind, probe)
    try {
      const result = await run()
      return result
    } catch (err) {
      if (isUnsupportedErr(err)) {
        unsupportedKinds.add(kind)
      }
      throw err
    } finally {
      pendingProbes.delete(kind)
      settleProbe()
    }
  }
  return {
    async readRuntimeState(signal) {
      const page = await guardDataView('runtimeState', () =>
        readPage(
          { kind: 'runtimeState', workspaceId },
          { at: 'tail', rows: 1, bytes: DEFAULT_DATA_VIEW_WINDOW_BYTES },
          signal ? { signal } : undefined
        )
      )
      const first = page.items[0]
      return first ? unwrapRuntimeStateRow(first) : null
    },
    watchWorkspaceCatalog(onEvent) {
      return guardDataView('workspaceCatalog', () =>
        watch(
          { kind: 'workspaceCatalog', workspaceId },
          { at: 'head', rows: DEFAULT_DATA_VIEW_MAX_ROWS, bytes: DEFAULT_DATA_VIEW_WINDOW_BYTES },
          (event) => {
            const mapped = mapWatchEventToCanonicalData(event, unwrapWorkspaceCatalogRow)
            if (mapped) onEvent(mapped)
          }
        )
      )
    },
    watchMachineFlock(machineId, families, onEvent) {
      const query: Record<string, unknown> = {
        kind: 'machineFlock',
        workspaceId,
        machineId
      }
      if (families && families.length > 0) {
        query.families = [...families]
      }
      return guardDataView('machineFlock', () =>
        watch(
          query,
          { at: 'head', rows: DEFAULT_DATA_VIEW_MAX_ROWS, bytes: DEFAULT_DATA_VIEW_WINDOW_BYTES },
          (event) => {
            const mapped = mapWatchEventToCanonicalData(event, unwrapMachineFlockRow)
            if (mapped) onEvent(mapped)
          }
        )
      )
    },
    watchSchedules(onEvent) {
      return guardDataView('schedules', () =>
        watch(
          { kind: 'schedules', workspaceId },
          { at: 'head', rows: DEFAULT_DATA_VIEW_MAX_ROWS, bytes: DEFAULT_DATA_VIEW_WINDOW_BYTES },
          (event) => {
            const mapped = mapWatchEventToCanonicalData(event, unwrapScheduleRow)
            if (mapped) onEvent(mapped)
          }
        )
      )
    },
    watchBots(onEvent) {
      return guardDataView('bots', () =>
        watch(
          { kind: 'bots', workspaceId },
          { at: 'head', rows: DEFAULT_DATA_VIEW_MAX_ROWS, bytes: DEFAULT_DATA_VIEW_WINDOW_BYTES },
          (event) => {
            const mapped = mapWatchEventToCanonicalData(event, unwrapBotRow)
            if (mapped) onEvent(mapped)
          }
        )
      )
    },
    watchInteractions(sessionId, onEvent) {
      return watch(
        { kind: 'interactions', workspaceId, sessionId },
        { at: 'tail', rows: DEFAULT_DATA_VIEW_MAX_ROWS, bytes: DEFAULT_DATA_VIEW_WINDOW_BYTES },
        (event) => {
          const mapped = mapWatchEventToCanonicalData(event, unwrapInteractionRow)
          if (mapped) onEvent(mapped)
        }
      )
    },
    async readSessionMeta(sessionId, signal) {
      const page = await readPage(
        { kind: 'session', workspaceId, sessionId },
        { at: 'tail', rows: 1, bytes: DEFAULT_DATA_VIEW_WINDOW_BYTES },
        signal ? { signal } : undefined
      )
      const first = page.items[0]
      return first ? unwrapSessionMetaRow(first) : null
    }
  }
}
