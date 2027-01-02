import {
  METHOD_ATTACHMENT_CANCEL,
  METHOD_ATTACHMENT_STAGE,
  METHOD_DRAFT_CLEAR,
  METHOD_DRAFT_SAVE,
  METHOD_INPUT_ABANDON,
  METHOD_INPUT_RETRY,
  METHOD_INPUT_SUBMIT,
  METHOD_INTERACTION_HOLD,
  METHOD_INTERACTION_RESPOND,
  METHOD_QUEUE_EDIT,
  METHOD_QUEUE_MOVE,
  METHOD_QUEUE_PROMOTE,
  METHOD_QUEUE_WITHDRAW,
  METHOD_TURN_STOP,
  METHOD_VIEW_READ
} from '@lody/shared/app-server-wire'
import { bytesToBase64 } from '@lody/shared/local-loro-data-plane'
import type { AppServerInputReceipt } from '@lody/components/lib/app-server-input-owner'
import type {
  CanonicalDraftClearResult,
  CanonicalDraftSaveResult,
  CanonicalInputAbandonResult,
  CanonicalInputRetryResult,
  CanonicalInteractionHoldOutcome,
  CanonicalInteractionHoldResult,
  CanonicalInteractionRespondOutcome,
  CanonicalInteractionRespondResult,
  CanonicalQueueEditResult,
  CanonicalQueueMoveResult,
  CanonicalQueuePromoteResult,
  CanonicalQueueWithdrawOutcome,
  CanonicalQueueWithdrawResult
} from '@lody/components/providers/canonical-app-server-registry'
import {
  ATTACHMENT_STAGE_CHUNK_BYTES,
  CanonicalClientError,
  createAbortError,
  isNonEmptyString,
  isPlainRecord,
  parseJsonCall,
  toCanonicalError,
  type CanonicalAttachResult,
  type CanonicalBridgeLike,
  type CanonicalCallOptions,
  type CanonicalDraftClearRequest,
  type CanonicalDraftSaveRequest,
  type CanonicalInputAbandonRequest,
  type CanonicalInputKey,
  type CanonicalInputRetryRequest,
  type CanonicalInputTransport,
  type CanonicalInteractionHoldRequest,
  type CanonicalInteractionRespondRequest,
  type CanonicalQueueEditRequest,
  type CanonicalQueueMoveRequest,
  type CanonicalQueuePromoteRequest,
  type CanonicalQueueWithdrawRequest,
  type CanonicalStageAttachmentsRequest,
  type CanonicalStopOutcome,
  type CanonicalStopTurnRequest,
  type CanonicalSubmitRequest,
  type CanonicalTarget,
  type CanonicalWasmClientLike,
  type ExecuteCanonicalCommandFn,
  type InFlightRequest,
  type ParsedCall
} from './errors-and-validation'

const QUEUE_WITHDRAW_OUTCOMES: ReadonlySet<string> = new Set<string>([
  'withdrawn',
  'started',
  'unconfirmed',
  'missing'
])

const INTERACTION_RESPOND_OUTCOMES: ReadonlySet<string> = new Set<string>([
  'accepted',
  'alreadyAnswered',
  'expired',
  'stale',
  'withdrawn'
])

const INTERACTION_HOLD_OUTCOMES: ReadonlySet<string> = new Set<string>([
  'held',
  'stale',
  'unsupported'
])

function parseStopOutcome(rawJson: string): CanonicalStopOutcome {
  const parsed = JSON.parse(rawJson) as unknown
  if (parsed === 'applied' || parsed === 'stale') return parsed
  throw new CanonicalClientError(
    'invalidRequest',
    `Unexpected turn/stop outcome: ${String(parsed)}`
  )
}

function isReceiptValue(value: unknown): value is AppServerInputReceipt {
  return (
    value === 'unknown' ||
    value === 'accepted' ||
    value === 'savedInOrder' ||
    value === 'taken' ||
    value === 'rejected' ||
    value === 'abandoned'
  )
}

function parseReceipt(rawJson: string): AppServerInputReceipt {
  const parsed = JSON.parse(rawJson) as unknown
  if (isReceiptValue(parsed)) {
    return parsed
  }
  throw new CanonicalClientError('invalidRequest', `Unexpected receipt outcome: ${String(parsed)}`)
}

function parseInputKey(raw: unknown, label: string): CanonicalInputKey {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.inputId) ||
    !isPlainRecord(raw.target) ||
    !isNonEmptyString(raw.target.workspaceId) ||
    !isNonEmptyString(raw.target.sessionId) ||
    !isNonEmptyString(raw.target.machineId)
  ) {
    throw new CanonicalClientError('invalidRequest', `Malformed ${label} key`)
  }
  return {
    target: {
      workspaceId: raw.target.workspaceId,
      sessionId: raw.target.sessionId,
      machineId: raw.target.machineId
    },
    inputId: raw.inputId
  }
}

function parseInputRetryResult(raw: unknown): CanonicalInputRetryResult {
  if (!isPlainRecord(raw) || !isReceiptValue(raw.receipt) || typeof raw.retried !== 'boolean') {
    throw new CanonicalClientError('invalidRequest', 'Malformed input/retry result')
  }
  return {
    key: parseInputKey(raw.key, 'input/retry'),
    receipt: raw.receipt,
    retried: raw.retried
  }
}

function parseInputAbandonResult(raw: unknown): CanonicalInputAbandonResult {
  if (!isPlainRecord(raw) || !isReceiptValue(raw.receipt) || typeof raw.abandoned !== 'boolean') {
    throw new CanonicalClientError('invalidRequest', 'Malformed input/abandon result')
  }
  return {
    key: parseInputKey(raw.key, 'input/abandon'),
    abandoned: raw.abandoned,
    receipt: raw.receipt
  }
}

function parseQueueMoveResult(raw: unknown): CanonicalQueueMoveResult {
  if (
    !isPlainRecord(raw) ||
    typeof raw.moved !== 'boolean' ||
    !isNonEmptyString(raw.queueItemId) ||
    !isNonEmptyString(raw.inputId)
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed queue/move result')
  }
  return {
    moved: raw.moved,
    queueItemId: raw.queueItemId,
    inputId: raw.inputId
  }
}

function parseQueueEditResult(raw: unknown): CanonicalQueueEditResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.queueItemId) ||
    !isNonEmptyString(raw.inputId) ||
    typeof raw.editing !== 'boolean' ||
    typeof raw.paused !== 'boolean'
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed queue/edit result')
  }
  return {
    queueItemId: raw.queueItemId,
    inputId: raw.inputId,
    editing: raw.editing,
    paused: raw.paused,
    ...(typeof raw.text === 'string' ? { text: raw.text } : {}),
    ...(typeof raw.editToken === 'string' ? { editToken: raw.editToken } : {}),
    ...(typeof raw.editingStartedAt === 'number' ? { editingStartedAt: raw.editingStartedAt } : {}),
    ...(typeof raw.version === 'string' ? { version: raw.version } : {}),
    ...(typeof raw.operationId === 'string' ? { operationId: raw.operationId } : {}),
    ...(typeof raw.hasAttachments === 'boolean' ? { hasAttachments: raw.hasAttachments } : {}),
    ...(typeof raw.hasQuotes === 'boolean' ? { hasQuotes: raw.hasQuotes } : {}),
    ...(typeof raw.replayed === 'boolean' ? { replayed: raw.replayed } : {})
  }
}

function parseQueuePromoteResult(raw: unknown): CanonicalQueuePromoteResult {
  if (
    !isPlainRecord(raw) ||
    typeof raw.promoted !== 'boolean' ||
    !isNonEmptyString(raw.queueItemId) ||
    !isNonEmptyString(raw.inputId) ||
    typeof raw.queuePaused !== 'boolean'
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed queue/promote result')
  }
  return {
    promoted: raw.promoted,
    queueItemId: raw.queueItemId,
    inputId: raw.inputId,
    ...(typeof raw.interruptedTurnId === 'string'
      ? { interruptedTurnId: raw.interruptedTurnId }
      : {}),
    queuePaused: raw.queuePaused
  }
}

function parseQueueWithdrawResult(raw: unknown): CanonicalQueueWithdrawResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.queueItemId) ||
    !isNonEmptyString(raw.inputId) ||
    typeof raw.outcome !== 'string' ||
    !QUEUE_WITHDRAW_OUTCOMES.has(raw.outcome)
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed queue/withdraw result')
  }
  return {
    queueItemId: raw.queueItemId,
    inputId: raw.inputId,
    outcome: raw.outcome as CanonicalQueueWithdrawOutcome
  }
}

function parseInteractionRespondResult(raw: unknown): CanonicalInteractionRespondResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.requestId) ||
    typeof raw.outcome !== 'string' ||
    !INTERACTION_RESPOND_OUTCOMES.has(raw.outcome)
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed interaction/respond result')
  }
  return {
    requestId: raw.requestId,
    outcome: raw.outcome as CanonicalInteractionRespondOutcome
  }
}

function parseInteractionHoldResult(raw: unknown): CanonicalInteractionHoldResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.requestId) ||
    typeof raw.outcome !== 'string' ||
    !INTERACTION_HOLD_OUTCOMES.has(raw.outcome)
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed interaction/hold result')
  }
  return {
    requestId: raw.requestId,
    outcome: raw.outcome as CanonicalInteractionHoldOutcome
  }
}

function parseDraftSaveResult(raw: unknown): CanonicalDraftSaveResult {
  if (
    !isPlainRecord(raw) ||
    !isNonEmptyString(raw.draftId) ||
    typeof raw.version !== 'number' ||
    !Number.isInteger(raw.version) ||
    raw.version < 0
  ) {
    throw new CanonicalClientError('invalidRequest', 'Malformed draft/save result')
  }
  return {
    draftId: raw.draftId,
    version: raw.version,
    ...(typeof raw.updatedAtMs === 'number' ? { updatedAtMs: raw.updatedAtMs } : {})
  }
}

function parseDraftClearResult(raw: unknown): CanonicalDraftClearResult {
  if (!isPlainRecord(raw) || !isNonEmptyString(raw.draftId) || typeof raw.cleared !== 'boolean') {
    throw new CanonicalClientError('invalidRequest', 'Malformed draft/clear result')
  }
  return {
    draftId: raw.draftId,
    cleared: raw.cleared
  }
}

function wrapCommandReply(id: number, rawResult: unknown): string {
  return JSON.stringify(
    isPlainRecord(rawResult) && 'result' in rawResult && 'key' in rawResult
      ? 'id' in rawResult
        ? rawResult
        : { id, ...rawResult }
      : { id, result: rawResult }
  )
}

export interface InputOperationsDeps {
  readonly workspaceId: string
  readonly bridge: CanonicalBridgeLike
  readonly defaultTimeoutMs: number
  readonly inFlight: Map<number, InFlightRequest>
  readonly getAliveError: () => CanonicalClientError | null
  readonly getAttachInfo: () => CanonicalAttachResult | null
  readonly getWasmClient: () => CanonicalWasmClientLike | null
  readonly requireOpenClient: () => {
    readonly client: CanonicalWasmClientLike
    readonly info: CanonicalAttachResult
  }
  readonly executeCancelableRead: <T>(
    call: ParsedCall,
    options: CanonicalCallOptions | undefined,
    decodeResult: (result: unknown) => T
  ) => Promise<T>
  readonly executeCanonicalCommand: ExecuteCanonicalCommandFn
}

export interface CanonicalInputOperations {
  lookupReceipt(
    inputKey: CanonicalInputKey,
    callOptions?: CanonicalCallOptions
  ): Promise<AppServerInputReceipt>
  submit(
    input: CanonicalSubmitRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<AppServerInputReceipt>
  stopTurn(
    request: CanonicalStopTurnRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalStopOutcome>
  stageAttachments(
    request: CanonicalStageAttachmentsRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<void>
  cancelAttachmentStaging(
    sessionId: string,
    inputId: string,
    callOptions?: CanonicalCallOptions
  ): Promise<boolean>
  retryInput(
    request: CanonicalInputRetryRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalInputRetryResult>
  abandonInput(
    request: CanonicalInputAbandonRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalInputAbandonResult>
  moveQueuedItem(
    request: CanonicalQueueMoveRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalQueueMoveResult>
  editQueuedItem(
    request: CanonicalQueueEditRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalQueueEditResult>
  promoteQueuedItem(
    request: CanonicalQueuePromoteRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalQueuePromoteResult>
  withdrawQueuedItem(
    request: CanonicalQueueWithdrawRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalQueueWithdrawResult>
  respondInteraction(
    request: CanonicalInteractionRespondRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalInteractionRespondResult>
  holdInteraction(
    request: CanonicalInteractionHoldRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalInteractionHoldResult>
  saveDraft(
    request: CanonicalDraftSaveRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalDraftSaveResult>
  clearDraft(
    request: CanonicalDraftClearRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalDraftClearResult>
  createInputTransport(
    defaultSessionId: string,
    explicitMachineId?: string
  ): CanonicalInputTransport
}

export function createCanonicalInputOperations(
  deps: InputOperationsDeps
): CanonicalInputOperations {
  const {
    workspaceId,
    bridge,
    defaultTimeoutMs,
    inFlight,
    getAliveError,
    getAttachInfo,
    getWasmClient,
    requireOpenClient,
    executeCancelableRead,
    executeCanonicalCommand
  } = deps

  const assertTargetWorkspace = (target: CanonicalTarget): void => {
    if (target.workspaceId !== workspaceId) {
      throw new CanonicalClientError(
        'unauthorized',
        `Target workspaceId '${target.workspaceId}' does not match attached workspace '${workspaceId}'`
      )
    }
  }

  const lookupReceipt = async (
    inputKey: CanonicalInputKey,
    callOptions?: CanonicalCallOptions
  ): Promise<AppServerInputReceipt> => {
    const { client } = requireOpenClient()
    if (callOptions?.signal?.aborted) {
      throw createAbortError()
    }
    let call: ParsedCall
    try {
      call = parseJsonCall(client.lookup(JSON.stringify(inputKey)), METHOD_VIEW_READ)
    } catch (err) {
      throw toCanonicalError(err)
    }
    return executeCancelableRead(call, callOptions, (rawResult) => {
      const handle = getWasmClient()
      if (!handle) {
        throw new CanonicalClientError('closed', 'Canonical workspace client closed')
      }
      return parseReceipt(handle.finish(call.id, wrapCommandReply(call.id, rawResult)))
    })
  }

  const submit = async (
    input: CanonicalSubmitRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<AppServerInputReceipt> => {
    const { client } = requireOpenClient()
    let call: ParsedCall
    try {
      call = parseJsonCall(client.submit(JSON.stringify(input)), METHOD_INPUT_SUBMIT)
    } catch (err) {
      throw toCanonicalError(err)
    }

    return new Promise<AppServerInputReceipt>((resolve, reject) => {
      inFlight.set(call.id, { reject })
      void bridge
        .request(METHOD_INPUT_SUBMIT, call.params, {
          id: call.id,
          timeoutMs: callOptions?.timeoutMs ?? defaultTimeoutMs
        })
        .then(
          (rawResult) => {
            inFlight.delete(call.id)
            const aliveErr = getAliveError()
            if (aliveErr) {
              reject(aliveErr)
              return
            }
            const handle = getWasmClient()
            if (!handle) {
              reject(new CanonicalClientError('closed', 'Canonical workspace client closed'))
              return
            }
            try {
              resolve(parseReceipt(handle.finish(call.id, wrapCommandReply(call.id, rawResult))))
            } catch (err) {
              reject(toCanonicalError(err))
            }
          },
          (rawError) => {
            inFlight.delete(call.id)
            getWasmClient()?.fail(call.id)
            reject(getAliveError() ?? toCanonicalError(rawError))
          }
        )
    })
  }

  const stopTurn = async (
    request: CanonicalStopTurnRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalStopOutcome> => {
    const { client } = requireOpenClient()
    let call: ParsedCall
    try {
      call = parseJsonCall(client.stop(JSON.stringify(request)), METHOD_TURN_STOP)
    } catch (err) {
      throw toCanonicalError(err)
    }

    return new Promise<CanonicalStopOutcome>((resolve, reject) => {
      inFlight.set(call.id, { reject })
      void bridge
        .request(METHOD_TURN_STOP, call.params, {
          id: call.id,
          control: true,
          timeoutMs: callOptions?.timeoutMs ?? defaultTimeoutMs
        })
        .then(
          (rawResult) => {
            inFlight.delete(call.id)
            const aliveErr = getAliveError()
            if (aliveErr) {
              reject(aliveErr)
              return
            }
            const handle = getWasmClient()
            if (!handle) {
              reject(new CanonicalClientError('closed', 'Canonical workspace client closed'))
              return
            }
            try {
              resolve(
                parseStopOutcome(handle.finish(call.id, wrapCommandReply(call.id, rawResult)))
              )
            } catch (err) {
              reject(toCanonicalError(err))
            }
          },
          (rawError) => {
            inFlight.delete(call.id)
            getWasmClient()?.fail(call.id)
            reject(getAliveError() ?? toCanonicalError(rawError))
          }
        )
    })
  }

  const stageAttachments = async (
    request: CanonicalStageAttachmentsRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<void> => {
    requireOpenClient()
    const signal = callOptions?.signal
    const timeoutMs = callOptions?.timeoutMs ?? defaultTimeoutMs
    if (signal?.aborted) {
      throw createAbortError()
    }
    const beginParams: Record<string, unknown> = {
      workspaceId,
      sessionId: request.sessionId,
      inputId: request.inputId,
      op: 'begin',
      text: request.text,
      mode: request.mode,
      attachments: request.attachments.map(({ kind, fileName, mimeType, sizeBytes }) => ({
        kind,
        fileName,
        mimeType,
        sizeBytes
      }))
    }
    if (request.prompt !== undefined) {
      beginParams.prompt = request.prompt
    }
    if (request.expectedTurnId !== undefined) {
      beginParams.expectedTurnId = request.expectedTurnId
    }
    if (request.quotes && request.quotes.length > 0) {
      beginParams.quotes = request.quotes.map(({ id, text }) => ({ id, text }))
    }
    if (request.runConfig !== undefined) {
      beginParams.runConfig = request.runConfig
    }
    if (request.createSession !== undefined) {
      beginParams.createSession = request.createSession
    }
    try {
      await bridge.request(METHOD_ATTACHMENT_STAGE, beginParams, { timeoutMs })
      for (let index = 0; index < request.attachments.length; index += 1) {
        const attachment = request.attachments[index]!
        const bytes = attachment.bytes
        for (let offset = 0; offset < bytes.byteLength; offset += ATTACHMENT_STAGE_CHUNK_BYTES) {
          if (signal?.aborted) {
            throw createAbortError()
          }
          const chunk = bytes.subarray(
            offset,
            Math.min(offset + ATTACHMENT_STAGE_CHUNK_BYTES, bytes.byteLength)
          )
          await bridge.request(
            METHOD_ATTACHMENT_STAGE,
            {
              workspaceId,
              sessionId: request.sessionId,
              inputId: request.inputId,
              op: 'chunk',
              index,
              offset,
              base64: bytesToBase64(chunk)
            },
            { timeoutMs }
          )
        }
      }
    } catch (err) {
      throw getAliveError() ?? toCanonicalError(err)
    }
  }

  const cancelAttachmentStaging = async (
    sessionId: string,
    inputId: string,
    callOptions?: CanonicalCallOptions
  ): Promise<boolean> => {
    requireOpenClient()
    if (callOptions?.signal?.aborted) {
      throw createAbortError()
    }
    try {
      const result = await bridge.request<boolean | { canceled?: boolean }>(
        METHOD_ATTACHMENT_CANCEL,
        { workspaceId, sessionId, inputId },
        { control: true, timeoutMs: callOptions?.timeoutMs ?? defaultTimeoutMs }
      )
      return isPlainRecord(result) && typeof result.canceled === 'boolean'
        ? result.canceled
        : Boolean(result)
    } catch (err) {
      throw getAliveError() ?? toCanonicalError(err)
    }
  }

  const retryInput = async (
    request: CanonicalInputRetryRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalInputRetryResult> => {
    assertTargetWorkspace(request.target)
    return executeCanonicalCommand(
      METHOD_INPUT_RETRY,
      {
        target: request.target,
        inputId: request.inputId,
        ...(request.requestId !== undefined ? { requestId: request.requestId } : {})
      },
      callOptions,
      parseInputRetryResult
    )
  }

  const abandonInput = async (
    request: CanonicalInputAbandonRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalInputAbandonResult> => {
    assertTargetWorkspace(request.target)
    if (request.acknowledgeRemoteMayRun !== true) {
      throw new CanonicalClientError(
        'invalidRequest',
        'input/abandon requires acknowledgeRemoteMayRun: true'
      )
    }
    return executeCanonicalCommand(
      METHOD_INPUT_ABANDON,
      {
        target: request.target,
        inputId: request.inputId,
        acknowledgeRemoteMayRun: true
      },
      callOptions,
      parseInputAbandonResult,
      { control: true }
    )
  }

  const moveQueuedItem = async (
    request: CanonicalQueueMoveRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalQueueMoveResult> => {
    assertTargetWorkspace(request.target)
    if (request.beforeQueueItemId === request.queueItemId) {
      throw new CanonicalClientError(
        'invalidRequest',
        'queue/move beforeQueueItemId cannot equal queueItemId'
      )
    }
    return executeCanonicalCommand(
      METHOD_QUEUE_MOVE,
      {
        target: request.target,
        queueItemId: request.queueItemId,
        inputId: request.inputId,
        ...(request.beforeQueueItemId !== undefined && request.beforeQueueItemId !== null
          ? { beforeQueueItemId: request.beforeQueueItemId }
          : {})
      },
      callOptions,
      parseQueueMoveResult
    )
  }

  const editQueuedItem = async (
    request: CanonicalQueueEditRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalQueueEditResult> => {
    assertTargetWorkspace(request.target)
    const params: Record<string, unknown> = {
      target: request.target,
      queueItemId: request.queueItemId,
      inputId: request.inputId,
      action: request.action
    }
    switch (request.action) {
      case 'start':
        if (request.requestId !== undefined) params.requestId = request.requestId
        break
      case 'renew':
      case 'cancel':
        params.editToken = request.editToken
        break
      case 'save':
        params.editToken = request.editToken
        params.expectedVersion = request.expectedVersion
        params.operationId = request.operationId
        params.text = request.text
        if (request.quotes !== undefined) params.quotes = request.quotes
        if (request.inputBlocks !== undefined) params.inputBlocks = request.inputBlocks
        if (request.runConfig !== undefined) params.runConfig = request.runConfig
        break
    }
    return executeCanonicalCommand(METHOD_QUEUE_EDIT, params, callOptions, parseQueueEditResult)
  }

  const promoteQueuedItem = async (
    request: CanonicalQueuePromoteRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalQueuePromoteResult> => {
    assertTargetWorkspace(request.target)
    return executeCanonicalCommand(
      METHOD_QUEUE_PROMOTE,
      {
        target: request.target,
        queueItemId: request.queueItemId,
        inputId: request.inputId,
        ...(request.interruptExpectedTurnId !== undefined
          ? { interruptExpectedTurnId: request.interruptExpectedTurnId }
          : {})
      },
      callOptions,
      parseQueuePromoteResult
    )
  }

  const withdrawQueuedItem = async (
    request: CanonicalQueueWithdrawRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalQueueWithdrawResult> => {
    assertTargetWorkspace(request.target)
    return executeCanonicalCommand(
      METHOD_QUEUE_WITHDRAW,
      {
        target: request.target,
        queueItemId: request.queueItemId,
        inputId: request.inputId
      },
      callOptions,
      parseQueueWithdrawResult
    )
  }

  const respondInteraction = async (
    request: CanonicalInteractionRespondRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalInteractionRespondResult> => {
    assertTargetWorkspace(request.target)
    if (!isNonEmptyString(request.bindingToken)) {
      throw new CanonicalClientError(
        'invalidRequest',
        'interaction/respond requires a non-empty bindingToken'
      )
    }
    return executeCanonicalCommand(
      METHOD_INTERACTION_RESPOND,
      {
        target: request.target,
        requestId: request.requestId,
        bindingToken: request.bindingToken,
        answer: request.answer,
        ...(request.notes !== undefined ? { notes: request.notes } : {}),
        ...(request.meta !== undefined ? { meta: request.meta } : {})
      },
      callOptions,
      parseInteractionRespondResult
    )
  }

  const holdInteraction = async (
    request: CanonicalInteractionHoldRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalInteractionHoldResult> => {
    assertTargetWorkspace(request.target)
    if (!isNonEmptyString(request.bindingToken)) {
      throw new CanonicalClientError(
        'invalidRequest',
        'interaction/hold requires a non-empty bindingToken'
      )
    }
    return executeCanonicalCommand(
      METHOD_INTERACTION_HOLD,
      {
        target: request.target,
        requestId: request.requestId,
        bindingToken: request.bindingToken
      },
      callOptions,
      parseInteractionHoldResult
    )
  }

  const saveDraft = async (
    request: CanonicalDraftSaveRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalDraftSaveResult> => {
    assertTargetWorkspace(request.target)
    return executeCanonicalCommand(
      METHOD_DRAFT_SAVE,
      {
        target: request.target,
        draftId: request.draftId,
        ...(request.expectedVersion !== undefined
          ? { expectedVersion: request.expectedVersion }
          : {}),
        text: request.text,
        ...(request.quotes !== undefined ? { quotes: request.quotes } : {}),
        ...(request.attachments !== undefined ? { attachments: request.attachments } : {}),
        ...(request.runConfig !== undefined ? { runConfig: request.runConfig } : {})
      },
      callOptions,
      parseDraftSaveResult
    )
  }

  const clearDraft = async (
    request: CanonicalDraftClearRequest,
    callOptions?: CanonicalCallOptions
  ): Promise<CanonicalDraftClearResult> => {
    assertTargetWorkspace(request.target)
    return executeCanonicalCommand(
      METHOD_DRAFT_CLEAR,
      {
        target: request.target,
        draftId: request.draftId,
        ...(request.expectedVersion !== undefined
          ? { expectedVersion: request.expectedVersion }
          : {})
      },
      callOptions,
      parseDraftClearResult
    )
  }

  const createInputTransport = (
    defaultSessionId: string,
    explicitMachineId?: string
  ): CanonicalInputTransport => {
    const resolveTarget = (targetSessionId: string): CanonicalTarget => {
      const machineId = explicitMachineId ?? getAttachInfo()?.machineId
      if (!machineId) {
        throw (
          getAliveError() ??
          new CanonicalClientError('closed', 'Canonical workspace client is not attached')
        )
      }
      return {
        workspaceId,
        sessionId: targetSessionId || defaultSessionId,
        machineId
      }
    }

    return {
      submit(input, callOptions) {
        return submit(input, callOptions)
      },
      lookupReceipt(targetSessionId, inputId, signal) {
        let target: CanonicalTarget
        try {
          target = resolveTarget(targetSessionId)
        } catch (err) {
          return Promise.reject(err)
        }
        return lookupReceipt({ target, inputId }, signal ? { signal } : undefined)
      },
      stopTurn(targetSessionId, expectedTurnId, signal) {
        let target: CanonicalTarget
        try {
          target = resolveTarget(targetSessionId)
        } catch (err) {
          return Promise.reject(err)
        }
        return stopTurn({ target, expectedTurnId }, signal ? { signal } : undefined)
      },
      stageAttachments(params, signal) {
        return stageAttachments(params, signal ? { signal } : undefined)
      },
      cancelAttachmentStaging(targetSessionId, inputId) {
        return cancelAttachmentStaging(targetSessionId || defaultSessionId, inputId)
      },
      retryInput(params, signal) {
        let target: CanonicalTarget
        try {
          target = resolveTarget(params.sessionId)
        } catch (err) {
          return Promise.reject(err)
        }
        return retryInput(
          {
            target,
            inputId: params.inputId,
            ...(params.requestId !== undefined ? { requestId: params.requestId } : {})
          },
          signal ? { signal } : undefined
        )
      },
      abandonInput(params, signal) {
        let target: CanonicalTarget
        try {
          target = resolveTarget(params.sessionId)
        } catch (err) {
          return Promise.reject(err)
        }
        return abandonInput(
          {
            target,
            inputId: params.inputId,
            acknowledgeRemoteMayRun: params.acknowledgeRemoteMayRun
          },
          signal ? { signal } : undefined
        )
      },
      moveQueuedItem(params, signal) {
        let target: CanonicalTarget
        try {
          target = resolveTarget(params.sessionId)
        } catch (err) {
          return Promise.reject(err)
        }
        return moveQueuedItem(
          {
            target,
            queueItemId: params.queueItemId,
            inputId: params.inputId,
            ...(params.beforeQueueItemId !== undefined
              ? { beforeQueueItemId: params.beforeQueueItemId }
              : {})
          },
          signal ? { signal } : undefined
        )
      },
      editQueuedItem(params, signal) {
        let target: CanonicalTarget
        try {
          target = resolveTarget(params.sessionId)
        } catch (err) {
          return Promise.reject(err)
        }
        const { sessionId: _sessionId, ...rest } = params
        return editQueuedItem({ target, ...rest }, signal ? { signal } : undefined)
      },
      promoteQueuedItem(params, signal) {
        let target: CanonicalTarget
        try {
          target = resolveTarget(params.sessionId)
        } catch (err) {
          return Promise.reject(err)
        }
        return promoteQueuedItem(
          {
            target,
            queueItemId: params.queueItemId,
            inputId: params.inputId,
            ...(params.interruptExpectedTurnId !== undefined
              ? { interruptExpectedTurnId: params.interruptExpectedTurnId }
              : {})
          },
          signal ? { signal } : undefined
        )
      },
      withdrawQueuedItem(params, signal) {
        let target: CanonicalTarget
        try {
          target = resolveTarget(params.sessionId)
        } catch (err) {
          return Promise.reject(err)
        }
        return withdrawQueuedItem(
          {
            target,
            queueItemId: params.queueItemId,
            inputId: params.inputId
          },
          signal ? { signal } : undefined
        )
      },
      respondInteraction(params, signal) {
        let target: CanonicalTarget
        try {
          target = resolveTarget(params.sessionId)
        } catch (err) {
          return Promise.reject(err)
        }
        return respondInteraction(
          {
            target,
            requestId: params.requestId,
            bindingToken: params.bindingToken,
            answer: params.answer,
            ...(params.notes !== undefined ? { notes: params.notes } : {}),
            ...(params.meta !== undefined ? { meta: params.meta } : {})
          },
          signal ? { signal } : undefined
        )
      },
      holdInteraction(params, signal) {
        let target: CanonicalTarget
        try {
          target = resolveTarget(params.sessionId)
        } catch (err) {
          return Promise.reject(err)
        }
        return holdInteraction(
          {
            target,
            requestId: params.requestId,
            bindingToken: params.bindingToken
          },
          signal ? { signal } : undefined
        )
      },
      saveDraft(params, signal) {
        let target: CanonicalTarget
        try {
          target = resolveTarget(params.sessionId)
        } catch (err) {
          return Promise.reject(err)
        }
        return saveDraft(
          {
            target,
            draftId: params.draftId,
            ...(params.expectedVersion !== undefined
              ? { expectedVersion: params.expectedVersion }
              : {}),
            text: params.text,
            ...(params.quotes !== undefined ? { quotes: params.quotes } : {}),
            ...(params.attachments !== undefined ? { attachments: params.attachments } : {}),
            ...(params.runConfig !== undefined ? { runConfig: params.runConfig } : {})
          },
          signal ? { signal } : undefined
        )
      },
      clearDraft(params, signal) {
        let target: CanonicalTarget
        try {
          target = resolveTarget(params.sessionId)
        } catch (err) {
          return Promise.reject(err)
        }
        return clearDraft(
          {
            target,
            draftId: params.draftId,
            ...(params.expectedVersion !== undefined
              ? { expectedVersion: params.expectedVersion }
              : {})
          },
          signal ? { signal } : undefined
        )
      }
    }
  }

  return {
    lookupReceipt,
    submit,
    stopTurn,
    stageAttachments,
    cancelAttachmentStaging,
    retryInput,
    abandonInput,
    moveQueuedItem,
    editQueuedItem,
    promoteQueuedItem,
    withdrawQueuedItem,
    respondInteraction,
    holdInteraction,
    saveDraft,
    clearDraft,
    createInputTransport
  }
}
