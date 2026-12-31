import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState
} from 'react'
import {
  attachmentDraftGuards,
  describeFile,
  matchesDescriptor,
  resolveAttachmentMode,
  toComposeMode,
  uploadAttachmentChunks,
  validateAttachments,
  type AttachmentApi,
  type AttachmentDescriptor,
  type AttachmentListItem,
  type AttachmentMode,
  type AttachmentUploadState,
  type ValidationError
} from './attachment-api'
import { createInputId, errorMessage } from './helpers'
import type { Copy } from './i18n'
import { sanitizeQuotesForWire, type Quote } from './quotes'
import type { ComposeMode } from './send-mode'
import './attachments.css'

export interface AttachmentSubmitPayload {
  inputId: string
  text: string
  mode: ComposeMode
  attachments: AttachmentDescriptor[]
  quotes?: Quote[]
}

export interface AttachmentsHandle {
  hasStagedFiles: () => boolean
  /** Synchronous busy flag covering manual/send uploads and in-flight draft operations. */
  isBusy: () => boolean
  /** Explicitly uploads staged files and returns the ready payload only if this attempt succeeded. */
  uploadForSend: (text: string, mode: ComposeMode) => Promise<AttachmentSubmitPayload | null>
  /** Synchronously validates and appends pasted/dropped files to the active scope only. */
  appendFiles: (files: File[]) => boolean
}

export interface AttachmentsProps {
  copy: Copy
  api: AttachmentApi | null
  sessionId: string | null
  connected: boolean
  archived: boolean
  /** Current composer text and mode used when beginning a new attachment upload. */
  draftText: string
  draftQuotes?: readonly Quote[]
  composeMode: ComposeMode
  onStagedCountChange?: (count: number) => void
  onUploadingChange?: (uploading: boolean) => void
  /** Clears an active draft only if its `inputId` matches a confirmed/accepted send. */
  clearedInputId?: { sessionId: string; inputId: string; token: number } | null
  /** Explicit main-flow submit invoked ONLY when the user clicks Submit on a ready draft. */
  onReadySubmit: (payload: AttachmentSubmitPayload) => void
  /** Optional lookup hook for a draft whose `submitted` flag is already true. */
  onLookupSubmitted?: (inputId: string) => void
}

interface ActiveDraft {
  inputId: string
  text: string
  mode: AttachmentMode
  expectedTurnId?: string
  descriptors: AttachmentDescriptor[]
  quotes?: Quote[]
  files: Array<File | null>
  state: AttachmentUploadState | null
  uploading: boolean
  canceling: boolean
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function validationText(err: ValidationError, isZh: boolean): string {
  const map: Record<ValidationError, [string, string]> = {
    too_many: ['最多 8 个附件。', 'At most 8 attachments.'],
    empty: ['请先选择文件。', 'Select at least one file.'],
    invalid_size: ['文件大小无效。', 'Invalid file size.'],
    image_too_large: ['单张图片不能超过 5 MiB。', 'Images must be 5 MiB or smaller.'],
    file_too_large: ['单个文件不能超过 100 MiB。', 'Files must be 100 MiB or smaller.'],
    total_too_large: [
      '附件总大小不能超过 100 MiB。',
      'Total attachments must be 100 MiB or smaller.'
    ],
    steer_forbidden: ['附件消息不支持插话模式。', 'Attachments cannot use steer mode.'],
    missing_turn_id: ['打断并发送需要绑定当前回合。', 'Interrupt & send requires an active turn.']
  }
  return map[err][isZh ? 0 : 1]
}

function isDefinitiveBeginRejection(err: unknown): boolean {
  const code = err instanceof Error ? err.message.trim().toLowerCase() : ''
  return (
    code === 'invalidrequest' ||
    code === 'unauthorized' ||
    code === 'unsupported' ||
    code === 'busy'
  )
}

function isStaleAttachmentError(err: unknown): boolean {
  return err instanceof Error && err.message.trim().toLowerCase() === 'stale'
}

/**
 * Lightweight composer attachment picker, chunked uploader, and resumable draft panel.
 * Performs zero global caching, zero crypto, zero background polling, and never auto-sends.
 */
export const Attachments = forwardRef<AttachmentsHandle, AttachmentsProps>(function Attachments(
  {
    copy,
    api,
    sessionId,
    connected,
    archived,
    draftText,
    draftQuotes,
    composeMode,
    onStagedCountChange,
    onUploadingChange,
    clearedInputId,
    onReadySubmit,
    onLookupSubmitted
  },
  ref
) {
  const isZh = copy.send === '发送'
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const reselectInputRef = useRef<HTMLInputElement | null>(null)
  const reselectIndexRef = useRef<number | null>(null)
  const mountedRef = useRef(true)
  const epochRef = useRef(0)
  const savedEpochRef = useRef(0)
  const opInFlightRef = useRef(false)
  const opTokenRef = useRef(0)
  const apiRef = useRef(api)
  const sessionRef = useRef(sessionId)

  const [staged, setStaged] = useState<Array<{ descriptor: AttachmentDescriptor; file: File }>>([])
  const [draft, setDraft] = useState<ActiveDraft | null>(null)
  const [savedOpen, setSavedOpen] = useState(false)
  const [savedItems, setSavedItems] = useState<AttachmentListItem[]>([])
  const [savedLoading, setSavedLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const stagedRef = useRef(staged)
  const draftRef = useRef(draft)

  useLayoutEffect(() => {
    apiRef.current = api
    sessionRef.current = sessionId
    stagedRef.current = staged
    draftRef.current = draft
  }, [api, draft, sessionId, staged])

  useEffect(() => {
    onStagedCountChange?.(staged.length)
  }, [onStagedCountChange, staged.length])

  useEffect(() => {
    onUploadingChange?.(Boolean(draft?.uploading))
  }, [draft?.uploading, onUploadingChange])

  useEffect(() => {
    if (!clearedInputId || clearedInputId.sessionId !== sessionId) return
    if (draftRef.current?.inputId === clearedInputId.inputId) {
      draftRef.current = null
    }
    setDraft((prev) => (prev && prev.inputId === clearedInputId.inputId ? null : prev))
    setSavedItems((prev) => prev.filter((item) => item.inputId !== clearedInputId.inputId))
  }, [clearedInputId, sessionId])

  const resetAll = useCallback(() => {
    epochRef.current += 1
    savedEpochRef.current += 1
    opTokenRef.current += 1
    opInFlightRef.current = false
    stagedRef.current = []
    draftRef.current = null
    setStaged([])
    setDraft(null)
    setSavedOpen(false)
    setSavedItems([])
    setSavedLoading(false)
    setError(null)
    reselectIndexRef.current = null
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      epochRef.current += 1
      savedEpochRef.current += 1
    }
  }, [])

  // Clear all local file references and state synchronously before paint on scope change.
  useLayoutEffect(() => {
    resetAll()
  }, [api, resetAll, sessionId])

  useLayoutEffect(() => {
    if (!connected) resetAll()
  }, [connected, resetAll])

  const appendFiles = useCallback(
    (incoming: File[]): boolean => {
      if (incoming.length === 0) return false
      if (!apiRef.current || !sessionRef.current || !connected || archived) {
        setError(
          isZh
            ? '当前会话不可添加附件。'
            : 'Attachments cannot be added to this conversation right now.'
        )
        return false
      }
      if (draftRef.current || opInFlightRef.current) {
        setError(
          isZh
            ? '当前已有待发附件草稿，请先完成或取消后再添加文件。'
            : 'Finish or cancel the active attachment draft before adding files.'
        )
        return false
      }
      const next = [...stagedRef.current]
      for (const file of incoming) {
        next.push({ descriptor: describeFile(file), file })
      }
      const err = validateAttachments(
        next.map((n) => n.descriptor),
        composeMode.mode === 'steer' ? { mode: 'send' } : composeMode
      )
      if (err) {
        setError(validationText(err, isZh))
        return false
      }
      setError(null)
      stagedRef.current = next
      setStaged(next)
      return true
    },
    [archived, composeMode, connected, isZh]
  )

  const runUpload = async (
    target: ActiveDraft,
    initialState: AttachmentUploadState
  ): Promise<AttachmentUploadState | null> => {
    if (!api || !sessionId || !connected) return null
    const reqApi = api
    const reqSession = sessionId
    const reqEpoch = ++epochRef.current
    const isCancelled = () =>
      !mountedRef.current ||
      apiRef.current !== reqApi ||
      sessionRef.current !== reqSession ||
      epochRef.current !== reqEpoch

    const uploadingDraft: ActiveDraft = {
      ...target,
      state: initialState,
      uploading: true,
      canceling: false
    }
    setError(null)
    draftRef.current = uploadingDraft
    setDraft(uploadingDraft)

    try {
      const done = await uploadAttachmentChunks({
        api: reqApi,
        sessionId: reqSession,
        inputId: target.inputId,
        descriptors: target.descriptors,
        files: target.files,
        initialState,
        isCancelled,
        onProgress: (state) => {
          if (!isCancelled()) {
            if (draftRef.current?.inputId === target.inputId) {
              draftRef.current = { ...draftRef.current, state }
            }
            setDraft((prev) =>
              prev && prev.inputId === target.inputId ? { ...prev, state } : prev
            )
          }
        }
      })
      if (isCancelled() || !done) return null
      if (draftRef.current?.inputId === target.inputId) {
        draftRef.current = { ...draftRef.current, state: done, uploading: false }
      }
      setDraft((prev) =>
        prev && prev.inputId === target.inputId ? { ...prev, state: done, uploading: false } : prev
      )
      return done
    } catch (err) {
      if (isCancelled()) return null
      if (draftRef.current?.inputId === target.inputId) {
        draftRef.current = { ...draftRef.current, uploading: false }
      }
      setDraft((prev) =>
        prev && prev.inputId === target.inputId ? { ...prev, uploading: false } : prev
      )
      setError(`${isZh ? '上传中断' : 'Upload interrupted'}: ${errorMessage(err)}`)
      return null
    }
  }

  const startUploadWith = async (
    text: string,
    mode: ComposeMode
  ): Promise<AttachmentSubmitPayload | null> => {
    const items = stagedRef.current
    if (
      !api ||
      !sessionId ||
      !connected ||
      archived ||
      opInFlightRef.current ||
      draftRef.current ||
      items.length === 0
    ) {
      return null
    }
    const err = validateAttachments(
      items.map((s) => s.descriptor),
      mode
    )
    if (err) {
      setError(validationText(err, isZh))
      return null
    }
    const resolved = resolveAttachmentMode(mode)
    if (!resolved.ok) {
      setError(validationText(resolved.error, isZh))
      return null
    }
    const inputId = createInputId()
    const descriptors = items.map((s) => s.descriptor)
    const files = items.map((s) => s.file)
    const quotes = sanitizeQuotesForWire(draftQuotes)
    const reqApi = api
    const reqSession = sessionId
    const reqEpoch = ++epochRef.current
    const ownsLock = () =>
      mountedRef.current &&
      apiRef.current === reqApi &&
      sessionRef.current === reqSession &&
      epochRef.current === reqEpoch
    const isCancelled = () => !ownsLock()

    setError(null)
    const active: ActiveDraft = {
      inputId,
      text: text.trim(),
      mode: resolved.mode,
      expectedTurnId: resolved.expectedTurnId,
      descriptors,
      ...(quotes ? { quotes } : {}),
      files,
      state: null,
      uploading: true,
      canceling: false
    }
    const reqOp = ++opTokenRef.current
    opInFlightRef.current = true
    draftRef.current = active
    stagedRef.current = []
    setDraft(active)
    setStaged([])

    try {
      const state = await reqApi.begin({
        sessionId: reqSession,
        inputId,
        text: active.text,
        mode: active.mode,
        expectedTurnId: active.expectedTurnId,
        attachments: descriptors,
        ...(active.quotes ? { quotes: active.quotes } : {})
      })
      if (isCancelled()) return null
      if (state.submitted) {
        const nextDraft = { ...active, state, uploading: false }
        draftRef.current = nextDraft
        setDraft(nextDraft)
        return null
      }
      const done = state.ready ? state : await runUpload(active, state)
      if (!done || !done.ready || done.submitted) return null
      if (done === state) {
        const nextDraft = { ...active, state: done, uploading: false }
        draftRef.current = nextDraft
        setDraft(nextDraft)
      }
      return {
        inputId,
        text: active.text,
        mode: toComposeMode(active.mode, active.expectedTurnId),
        attachments: descriptors,
        ...(active.quotes ? { quotes: active.quotes } : {})
      }
    } catch (err) {
      if (isCancelled()) return null
      if (isDefinitiveBeginRejection(err)) {
        const restored = descriptors.map((descriptor, idx) => ({ descriptor, file: files[idx]! }))
        draftRef.current = null
        stagedRef.current = restored
        setDraft(null)
        setStaged(restored)
        setError(`${isZh ? '初始化上传失败' : 'Could not start upload'}: ${errorMessage(err)}`)
      } else {
        // Keep the original inputId and files on indeterminate begin errors to avoid duplicates.
        const unconfirmedDraft: ActiveDraft = {
          ...active,
          state: null,
          uploading: false,
          canceling: false
        }
        draftRef.current = unconfirmedDraft
        setDraft(unconfirmedDraft)
        setError(
          isZh
            ? `初始化上传结果未确认（${errorMessage(err)}），已保留原草稿，请点击“继续上传”先向服务核实后再重试。`
            : `Upload start unconfirmed (${errorMessage(err)}). Original draft kept; click Resume to verify with the host before retrying.`
        )
      }
      return null
    } finally {
      if (opTokenRef.current === reqOp) opInFlightRef.current = false
    }
  }

  const handleStartUpload = () => {
    void startUploadWith(draftText, composeMode)
  }

  useImperativeHandle(ref, () => ({
    hasStagedFiles: () =>
      stagedRef.current.length > 0 && !draftRef.current && !opInFlightRef.current,
    isBusy: () => opInFlightRef.current || Boolean(draftRef.current?.uploading),
    uploadForSend: (text, mode) => startUploadWith(text, mode),
    appendFiles
  }))

  const handleResumeUpload = async () => {
    const target = draftRef.current
    if (
      !api ||
      !sessionId ||
      !connected ||
      !target ||
      opInFlightRef.current ||
      target.uploading ||
      target.canceling ||
      target.state?.submitted
    )
      return
    const reqApi = api
    const reqSession = sessionId
    const reqEpoch = ++epochRef.current
    const isCancelled = () =>
      !mountedRef.current ||
      apiRef.current !== reqApi ||
      sessionRef.current !== reqSession ||
      epochRef.current !== reqEpoch

    const reqOp = ++opTokenRef.current
    opInFlightRef.current = true
    setError(null)
    try {
      let fresh: AttachmentUploadState
      try {
        fresh = await reqApi.status(reqSession, target.inputId)
      } catch (err) {
        if (isCancelled()) return
        // Only replay begin with the same inputId when the host confirms it is absent (stale).
        if (target.state === null && isStaleAttachmentError(err)) {
          fresh = await reqApi.begin({
            sessionId: reqSession,
            inputId: target.inputId,
            text: target.text,
            mode: target.mode,
            expectedTurnId: target.expectedTurnId,
            attachments: target.descriptors,
            ...(target.quotes ? { quotes: target.quotes } : {})
          })
          if (isCancelled()) return
        } else {
          throw err
        }
      }
      if (isCancelled()) return
      if (fresh.ready || fresh.submitted) {
        const nextDraft = { ...target, state: fresh, uploading: false }
        draftRef.current = nextDraft
        setDraft(nextDraft)
        return
      }
      await runUpload(target, fresh)
    } catch (err) {
      if (isCancelled()) return
      setError(`${isZh ? '查询进度失败' : 'Could not check progress'}: ${errorMessage(err)}`)
    } finally {
      if (opTokenRef.current === reqOp) opInFlightRef.current = false
    }
  }

  const handleCancelDraft = async () => {
    const target = draftRef.current
    if (
      !api ||
      !sessionId ||
      !connected ||
      !target ||
      opInFlightRef.current ||
      target.uploading ||
      target.state?.submitted ||
      target.canceling
    )
      return
    const reqApi = api
    const reqSession = sessionId
    const reqEpoch = ++epochRef.current
    const targetId = target.inputId
    const isCancelled = () =>
      !mountedRef.current ||
      apiRef.current !== reqApi ||
      sessionRef.current !== reqSession ||
      epochRef.current !== reqEpoch

    const reqOp = ++opTokenRef.current
    opInFlightRef.current = true
    setError(null)
    draftRef.current = { ...target, canceling: true }
    setDraft((prev) => (prev && prev.inputId === targetId ? { ...prev, canceling: true } : prev))
    try {
      const ok = await reqApi.cancel(reqSession, targetId)
      if (isCancelled()) return
      let confirmedAbsent = ok
      if (!ok && target.state === null) {
        try {
          await reqApi.status(reqSession, targetId)
        } catch (statusErr) {
          if (isCancelled()) return
          confirmedAbsent = isStaleAttachmentError(statusErr)
        }
      }
      if (confirmedAbsent) {
        savedEpochRef.current += 1
        setSavedLoading(false)
        draftRef.current = null
        setDraft(null)
        setSavedItems((prev) => prev.filter((item) => item.inputId !== targetId))
      } else {
        if (draftRef.current?.inputId === targetId) {
          draftRef.current = { ...draftRef.current, canceling: false }
        }
        setDraft((prev) =>
          prev && prev.inputId === targetId ? { ...prev, canceling: false } : prev
        )
        setError(
          isZh ? '未能取消，请刷新待发列表核实。' : 'Cancel not confirmed. Refresh saved drafts.'
        )
      }
    } catch (err) {
      if (isCancelled()) return
      if (draftRef.current?.inputId === targetId) {
        draftRef.current = { ...draftRef.current, canceling: false }
      }
      setDraft((prev) => (prev && prev.inputId === targetId ? { ...prev, canceling: false } : prev))
      setError(`${isZh ? '取消失败' : 'Cancel failed'}: ${errorMessage(err)}`)
    } finally {
      if (opTokenRef.current === reqOp) opInFlightRef.current = false
    }
  }

  const handleLoadSaved = async () => {
    if (!api || !sessionId || !connected) return
    const reqApi = api
    const reqSession = sessionId
    const reqEpoch = ++savedEpochRef.current
    const isCancelled = () =>
      !mountedRef.current ||
      apiRef.current !== reqApi ||
      sessionRef.current !== reqSession ||
      savedEpochRef.current !== reqEpoch

    setSavedLoading(true)
    if (!draftRef.current?.canceling) setError(null)
    try {
      const res = await reqApi.list(reqSession)
      if (isCancelled()) return
      setSavedItems(res.items)
    } catch (err) {
      if (isCancelled()) return
      setError(`${isZh ? '读取待发附件失败' : 'Could not list drafts'}: ${errorMessage(err)}`)
    } finally {
      if (!isCancelled()) setSavedLoading(false)
    }
  }

  const handleRestoreDraft = async (inputId: string) => {
    if (
      !api ||
      !sessionId ||
      !connected ||
      opInFlightRef.current ||
      draftRef.current?.uploading ||
      draftRef.current?.canceling
    )
      return
    const reqApi = api
    const reqSession = sessionId
    const reqEpoch = ++epochRef.current
    const isCancelled = () =>
      !mountedRef.current ||
      apiRef.current !== reqApi ||
      sessionRef.current !== reqSession ||
      epochRef.current !== reqEpoch

    const reqOp = ++opTokenRef.current
    opInFlightRef.current = true
    setError(null)
    try {
      const orig = await reqApi.original(reqSession, inputId)
      if (isCancelled()) return
      const st = await reqApi.status(reqSession, inputId)
      if (isCancelled()) return
      reselectIndexRef.current = null
      stagedRef.current = []
      setStaged([])
      const restoredQuotes = sanitizeQuotesForWire(orig.quotes)
      const restored: ActiveDraft = {
        inputId,
        text: orig.text,
        mode: orig.mode,
        expectedTurnId: orig.expectedTurnId,
        descriptors: orig.attachments,
        ...(restoredQuotes ? { quotes: restoredQuotes } : {}),
        files: orig.attachments.map(() => null),
        state: st,
        uploading: false,
        canceling: false
      }
      draftRef.current = restored
      setDraft(restored)
      setSavedOpen(false)
    } catch (err) {
      if (isCancelled()) return
      setError(`${isZh ? '恢复草稿失败' : 'Could not restore draft'}: ${errorMessage(err)}`)
    } finally {
      if (opTokenRef.current === reqOp) opInFlightRef.current = false
    }
  }

  if (!api || !sessionId) return null

  const missingIndices =
    draft && !draft.state?.ready && !draft.state?.submitted
      ? draft.descriptors
          .map((desc, idx) =>
            (draft.state?.verified[idx] ?? 0) < desc.sizeBytes && !draft.files[idx] ? idx : -1
          )
          .filter((idx) => idx >= 0)
      : []

  const canStartUpload = connected && !archived && !draft && staged.length > 0
  const { canSubmit, canResume, canReselect, canRestore } = attachmentDraftGuards(
    draft
      ? {
          uploading: draft.uploading,
          canceling: draft.canceling,
          ready: Boolean(draft.state?.ready),
          submitted: Boolean(draft.state?.submitted)
        }
      : null,
    connected,
    archived,
    missingIndices.length > 0
  )

  return (
    <div className="nx-attach" data-testid="next-attach">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        data-testid="next-attach-file-input"
        onChange={(e) => {
          const files = e.target.files ? Array.from(e.target.files) : []
          e.target.value = ''
          appendFiles(files)
        }}
      />
      <input
        ref={reselectInputRef}
        type="file"
        hidden
        data-testid="next-attach-reselect-input"
        onChange={(e) => {
          const file = e.target.files?.[0] ?? null
          e.target.value = ''
          const idx = reselectIndexRef.current
          reselectIndexRef.current = null
          const current = draftRef.current
          if (
            !file ||
            idx === null ||
            !current ||
            opInFlightRef.current ||
            current.uploading ||
            current.canceling ||
            current.state?.submitted
          )
            return
          const expected = current.descriptors[idx]
          if (!expected || !matchesDescriptor(file, expected)) {
            setError(
              isZh
                ? `重选文件不匹配：${expected?.fileName ?? ''}`
                : `Selected file does not match ${expected?.fileName ?? ''}`
            )
            return
          }
          setError(null)
          const nextFiles = [...current.files]
          nextFiles[idx] = file
          const nextDraft = { ...current, files: nextFiles }
          draftRef.current = nextDraft
          setDraft(nextDraft)
        }}
      />

      <div className="nx-attach-bar">
        <button
          type="button"
          className="nx-chip-toggle nx-focusable"
          data-testid="next-attach-add"
          disabled={!connected || archived || Boolean(draft)}
          onClick={() => fileInputRef.current?.click()}
        >
          {isZh ? '附件' : 'Attach'}
        </button>

        {staged.length > 0 && !draft ? (
          <button
            type="button"
            className="nx-btn-ghost nx-focusable"
            data-testid="next-attach-upload"
            disabled={!canStartUpload}
            onClick={() => void handleStartUpload()}
          >
            {isZh ? `上传 (${staged.length})` : `Upload (${staged.length})`}
          </button>
        ) : null}

        <button
          type="button"
          className="nx-chip-toggle nx-focusable"
          data-testid="next-attach-saved-toggle"
          aria-pressed={savedOpen}
          disabled={!connected}
          onClick={() => {
            const next = !savedOpen
            setSavedOpen(next)
            if (next) void handleLoadSaved()
          }}
        >
          {isZh ? '待发附件' : 'Saved'}
        </button>
      </div>

      {error ? (
        <div className="nx-attach-error" role="alert" data-testid="next-attach-error">
          {error}
        </div>
      ) : null}

      {staged.length > 0 && !draft ? (
        <ul className="nx-attach-list">
          {staged.map((item, idx) => (
            <li
              key={`${item.descriptor.fileName}-${idx}`}
              className="nx-attach-item"
              data-testid="next-attach-item"
            >
              <span className="nx-attach-name">
                {item.descriptor.fileName} ({formatBytes(item.descriptor.sizeBytes)})
              </span>
              <button
                type="button"
                className="nx-btn-ghost nx-focusable"
                data-testid="next-attach-remove"
                onClick={() => {
                  if (opInFlightRef.current || draftRef.current) return
                  const next = stagedRef.current.filter((_, i) => i !== idx)
                  stagedRef.current = next
                  setStaged(next)
                }}
              >
                {isZh ? '移除' : 'Remove'}
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      {draft ? (
        <div className="nx-attach-draft" data-testid="next-attach-draft">
          <ul className="nx-attach-list">
            {draft.descriptors.map((desc, idx) => {
              const verified = draft.state?.verified[idx] ?? 0
              const complete = Boolean(
                draft.state?.ready || draft.state?.submitted || verified >= desc.sizeBytes
              )
              const missing = !complete && !draft.files[idx]
              return (
                <li
                  key={`${desc.fileName}-${idx}`}
                  className="nx-attach-item"
                  data-testid="next-attach-item"
                >
                  <span className="nx-attach-name">
                    {desc.fileName} ({formatBytes(verified)} / {formatBytes(desc.sizeBytes)})
                  </span>
                  {missing ? (
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      data-testid="next-attach-reselect"
                      disabled={!canReselect}
                      onClick={() => {
                        reselectIndexRef.current = idx
                        reselectInputRef.current?.click()
                      }}
                    >
                      {isZh ? '重选文件' : 'Reselect'}
                    </button>
                  ) : null}
                </li>
              )
            })}
          </ul>
          <div className="nx-attach-actions">
            {draft.state?.submitted ? (
              <button
                type="button"
                className="nx-btn-ghost nx-focusable"
                data-testid="next-attach-lookup"
                onClick={() => onLookupSubmitted?.(draft.inputId)}
              >
                {isZh ? '已提交，查证' : 'Submitted — check'}
              </button>
            ) : (
              <>
                {canSubmit ? (
                  <button
                    type="button"
                    className="nx-send nx-focusable"
                    data-testid="next-attach-submit"
                    onClick={() => {
                      const current = draftRef.current
                      if (
                        !current ||
                        current.canceling ||
                        !current.state?.ready ||
                        current.state.submitted
                      )
                        return
                      onReadySubmit({
                        inputId: current.inputId,
                        text: current.text,
                        mode: toComposeMode(current.mode, current.expectedTurnId),
                        attachments: current.descriptors,
                        ...(current.quotes ? { quotes: current.quotes } : {})
                      })
                    }}
                  >
                    {isZh ? '发送附件' : 'Submit'}
                  </button>
                ) : null}
                {canResume ? (
                  <button
                    type="button"
                    className="nx-btn-ghost nx-focusable"
                    data-testid="next-attach-resume"
                    onClick={() => void handleResumeUpload()}
                  >
                    {isZh ? '继续上传' : 'Resume'}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="nx-btn-ghost nx-focusable"
                  data-testid="next-attach-cancel"
                  disabled={!connected || draft.uploading || draft.canceling}
                  onClick={() => void handleCancelDraft()}
                >
                  {isZh ? '取消' : 'Cancel'}
                </button>
              </>
            )}
          </div>
        </div>
      ) : null}

      {savedOpen ? (
        <div className="nx-attach-saved" data-testid="next-attach-saved">
          {savedLoading ? (
            <div className="nx-attach-empty">{isZh ? '加载中…' : 'Loading…'}</div>
          ) : savedItems.length === 0 ? (
            <div className="nx-attach-empty">{isZh ? '暂无待发附件。' : 'No saved drafts.'}</div>
          ) : (
            <ul className="nx-attach-list">
              {savedItems.map((item) => (
                <li
                  key={item.inputId}
                  className="nx-attach-item"
                  data-testid="next-attach-saved-item"
                  data-input-id={item.inputId}
                >
                  <span className="nx-attach-name">
                    {item.inputId.slice(0, 8)} ·{' '}
                    {item.submitted
                      ? isZh
                        ? '已提交'
                        : 'Submitted'
                      : item.ready
                        ? isZh
                          ? '可发送'
                          : 'Ready'
                        : isZh
                          ? '未完成'
                          : 'Incomplete'}
                  </span>
                  <button
                    type="button"
                    className="nx-btn-ghost nx-focusable"
                    data-testid="next-attach-restore"
                    disabled={!canRestore || Boolean(draft?.uploading)}
                    onClick={() => void handleRestoreDraft(item.inputId)}
                  >
                    {item.submitted ? (isZh ? '查看' : 'View') : isZh ? '恢复' : 'Restore'}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  )
})
