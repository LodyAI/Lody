export const COMPOSER_TITLE_MAX_CHARS = 64
export const COMPOSER_TITLE_MAX_BYTES = 256
export const COMPOSER_ID_MAX_BYTES = 256

export interface ComposerDraft {
  title: string
  projectId: string | null
  agentConfigId: string | null
}

export interface ComposerSnapshot {
  revision: number
  draft: ComposerDraft | null
}

export interface ComposerLoadRequest {
  op: 'load'
}

export interface ComposerSaveRequest {
  op: 'save'
  expectedRevision: number
  draft: ComposerDraft
}

export interface ComposerClearRequest {
  op: 'clear'
  expectedRevision: number
}

export type ComposerRequest = ComposerLoadRequest | ComposerSaveRequest | ComposerClearRequest
export type ComposerResult = ComposerSnapshot

export type ReservedCreateAttempt = CreateSessionInput & { sessionId: string }

export interface ComposerPendingCreateRequest {
  op: 'pendingCreate'
}

export interface ComposerReserveCreateRequest {
  op: 'reserveCreate'
  attempt: ReservedCreateAttempt
}

export interface ComposerForgetCreateRequest {
  op: 'forgetCreate'
  sessionId: string
}

export interface ComposerPendingCreateResult {
  attempt: ReservedCreateAttempt | null
}

export type ComposerApi = ReturnType<typeof composerApi>

export function composerApi(call: <T>(action: string, data: unknown) => Promise<T>) {
  return {
    load: () => call<ComposerSnapshot>('nextComposer', { op: 'load' }),
    save: (expectedRevision: number, draft: ComposerDraft) =>
      call<ComposerSnapshot>('nextComposer', {
        op: 'save',
        expectedRevision,
        draft
      } satisfies ComposerSaveRequest),
    clear: (expectedRevision: number) =>
      call<ComposerSnapshot>('nextComposer', {
        op: 'clear',
        expectedRevision
      } satisfies ComposerClearRequest),
    request: (req: ComposerRequest) => call<ComposerSnapshot>('nextComposer', req),
    pendingCreate: async (): Promise<ComposerPendingCreateResult> => {
      const res = await call<unknown>('nextComposer', {
        op: 'pendingCreate'
      } satisfies ComposerPendingCreateRequest)
      return parsePendingCreateResult(res)
    },
    reserveCreate: async (attempt: ReservedCreateAttempt): Promise<ComposerPendingCreateResult> => {
      const payload = serializeReservedCreateAttempt(attempt)
      const res = await call<unknown>('nextComposer', {
        op: 'reserveCreate',
        attempt: payload
      } satisfies ComposerReserveCreateRequest)
      const parsed = parsePendingCreateResult(res)
      if (!parsed.attempt || !reservedCreateAttemptsEqual(parsed.attempt, payload)) {
        throw new Error('invalidResponse')
      }
      return parsed
    },
    forgetCreate: async (sessionId: string): Promise<ComposerPendingCreateResult> => {
      if (typeof sessionId !== 'string' || !isCanonicalUuidV4(sessionId)) {
        throw new Error('invalidRequest')
      }
      const res = await call<unknown>('nextComposer', {
        op: 'forgetCreate',
        sessionId
      } satisfies ComposerForgetCreateRequest)
      return parsePendingCreateResult(res)
    }
  }
}

const textEncoder = new TextEncoder()

function hasControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

export function isValidComposerId(raw: string): boolean {
  return (
    raw.length > 0 &&
    raw === raw.trim() &&
    textEncoder.encode(raw).length <= COMPOSER_ID_MAX_BYTES &&
    !hasControlChars(raw)
  )
}

export function isValidComposerTitle(title: string): boolean {
  return (
    [...title].length <= COMPOSER_TITLE_MAX_CHARS &&
    textEncoder.encode(title).length <= COMPOSER_TITLE_MAX_BYTES &&
    !hasControlChars(title)
  )
}

export function emptyComposerDraft(): ComposerDraft {
  return { title: '', projectId: null, agentConfigId: null }
}

export function isComposerDraftEmpty(draft: ComposerDraft): boolean {
  return draft.title === '' && draft.projectId === null && draft.agentConfigId === null
}

export function composerDraftsEqual(
  a: ComposerDraft | null | undefined,
  b: ComposerDraft | null | undefined
): boolean {
  const left = a ?? emptyComposerDraft()
  const right = b ?? emptyComposerDraft()
  return (
    left.title === right.title &&
    left.projectId === right.projectId &&
    left.agentConfigId === right.agentConfigId
  )
}

export function isStaleComposerError(err: unknown): boolean {
  return err instanceof Error && err.message.trim().toLowerCase() === 'stale'
}

/**
 * A successful create may clear only the exact draft generation that was submitted.
 * Newer edits typed while the create RPC was in flight must be preserved.
 */
export function shouldConsumeDraftOnCreate(
  submittedGen: number,
  currentGen: number,
  submittedDraft: ComposerDraft,
  currentDraft: ComposerDraft
): boolean {
  return submittedGen === currentGen && composerDraftsEqual(submittedDraft, currentDraft)
}

/**
 * Merges a loaded draft snapshot without ever overwriting local input entered
 * before the load RPC returned.
 */
export function mergeLoadedComposerDraft(
  snapshot: ComposerSnapshot,
  localDirty: boolean,
  localDraft: ComposerDraft
): { revision: number; draft: ComposerDraft; source: 'remote' | 'local'; conflict: boolean } {
  if (localDirty) {
    const conflict = snapshot.draft !== null && !composerDraftsEqual(snapshot.draft, localDraft)
    return {
      revision: snapshot.revision,
      draft: localDraft,
      source: 'local',
      conflict
    }
  }
  return {
    revision: snapshot.revision,
    draft: snapshot.draft ?? emptyComposerDraft(),
    source: 'remote',
    conflict: false
  }
}

const pendingFlushByClient = new WeakMap<object, Promise<void>>()

/**
 * Serializes an unmount draft flush with a subsequent reopen on the same client,
 * preventing a newly mounted form from loading a stale revision mid-save.
 */
export function trackComposerFlush(client: object, work: Promise<void>): void {
  const prev = pendingFlushByClient.get(client)
  const chained = (prev ? prev.catch(() => undefined) : Promise.resolve())
    .then(() => work)
    .catch(() => undefined)
  pendingFlushByClient.set(client, chained)
  void chained.finally(() => {
    if (pendingFlushByClient.get(client) === chained) {
      pendingFlushByClient.delete(client)
    }
  })
}

export function awaitPendingComposerFlush(client: object): Promise<void> {
  return pendingFlushByClient.get(client) ?? Promise.resolve()
}

export interface CreateSessionInput {
  title: string
  projectId: string
  agentConfigId: string
}

export interface PendingCreateAttempt extends CreateSessionInput {
  sessionId: string
  unconfirmed: boolean
}

export type PendingCreateResolution =
  | { kind: 'fresh' | 'reuse'; attempt: PendingCreateAttempt }
  | { kind: 'conflict'; pending: PendingCreateAttempt }

export function createSessionInputsEqual(a: CreateSessionInput, b: CreateSessionInput): boolean {
  return a.title === b.title && a.projectId === b.projectId && a.agentConfigId === b.agentConfigId
}

export function reservedCreateAttemptsEqual(
  a: ReservedCreateAttempt,
  b: ReservedCreateAttempt
): boolean {
  return a.sessionId === b.sessionId && createSessionInputsEqual(a, b)
}

const CANONICAL_UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const RESERVED_CREATE_KEYS = ['sessionId', 'title', 'agentConfigId', 'projectId'] as const

export function isCanonicalUuidV4(raw: string): boolean {
  return CANONICAL_UUID_V4_PATTERN.test(raw)
}

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const proto = Object.getPrototypeOf(raw)
  return proto === Object.prototype || proto === null
}

function readReservedCreateAttempt(
  raw: unknown,
  strictKeys: boolean,
  errorCode: 'invalidRequest' | 'invalidResponse'
): ReservedCreateAttempt {
  const validObject = strictKeys
    ? isPlainObject(raw) && Reflect.ownKeys(raw).length === RESERVED_CREATE_KEYS.length
    : Boolean(raw && typeof raw === 'object' && !Array.isArray(raw))
  if (
    !validObject ||
    RESERVED_CREATE_KEYS.some((key) => !Object.prototype.hasOwnProperty.call(raw, key))
  ) {
    throw new Error(errorCode)
  }
  const { sessionId, title, agentConfigId, projectId } = raw as Record<string, unknown>
  if (
    typeof sessionId !== 'string' ||
    !isCanonicalUuidV4(sessionId) ||
    typeof title !== 'string' ||
    title.length === 0 ||
    title.trim() !== title ||
    !isValidComposerTitle(title) ||
    typeof agentConfigId !== 'string' ||
    !isValidComposerId(agentConfigId) ||
    typeof projectId !== 'string' ||
    !isValidComposerId(projectId)
  ) {
    throw new Error(errorCode)
  }
  // Explicitly pick only the 4 protocol fields so extras (e.g. `unconfirmed`) never cross IPC.
  return { sessionId, title, agentConfigId, projectId }
}

function serializeReservedCreateAttempt(attempt: ReservedCreateAttempt): ReservedCreateAttempt {
  return readReservedCreateAttempt(attempt, false, 'invalidRequest')
}

export function parsePendingCreateResult(raw: unknown): ComposerPendingCreateResult {
  if (
    !isPlainObject(raw) ||
    Reflect.ownKeys(raw).length !== 1 ||
    !Object.prototype.hasOwnProperty.call(raw, 'attempt')
  ) {
    throw new Error('invalidResponse')
  }
  if (raw.attempt === null) return { attempt: null }
  return { attempt: readReservedCreateAttempt(raw.attempt, true, 'invalidResponse') }
}

/**
 * Freezes a pre-generated UUIDv4 sessionId before calling `nextNew`.
 * - No pending attempt: mints a fresh attempt via `makeId()`.
 * - Same input as pending attempt: reuses the original `sessionId` for idempotent replay.
 * - Different input while unconfirmed: refuses to swap IDs silently.
 */
export function resolvePendingCreate(
  pending: PendingCreateAttempt | null,
  input: CreateSessionInput,
  makeId: () => string
): PendingCreateResolution {
  if (!pending) {
    return {
      kind: 'fresh',
      attempt: {
        sessionId: makeId(),
        title: input.title,
        projectId: input.projectId,
        agentConfigId: input.agentConfigId,
        unconfirmed: false
      }
    }
  }
  if (createSessionInputsEqual(pending, input)) {
    return { kind: 'reuse', attempt: pending }
  }
  return { kind: 'conflict', pending }
}

/**
 * Keeps the frozen sessionId for timeouts and indeterminate failures.
 * Only clear on definitive pre-creation rejections.
 */
export function classifyNextNewError(err: unknown): 'rejected' | 'unconfirmed' {
  const code = err instanceof Error ? err.message.trim().toLowerCase() : ''
  if (code === 'invalidrequest' || code === 'unauthorized' || code === 'unsupported') {
    return 'rejected'
  }
  return 'unconfirmed'
}
