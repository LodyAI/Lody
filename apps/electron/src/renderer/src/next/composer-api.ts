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
    request: (req: ComposerRequest) => call<ComposerSnapshot>('nextComposer', req)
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

const pendingCreateByClient = new WeakMap<object, PendingCreateAttempt>()

export function getPendingCreate(client: object): PendingCreateAttempt | null {
  return pendingCreateByClient.get(client) ?? null
}

export function setPendingCreate(client: object, attempt: PendingCreateAttempt | null): void {
  if (attempt) {
    pendingCreateByClient.set(client, attempt)
  } else {
    pendingCreateByClient.delete(client)
  }
}
