import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent
} from 'react'
import type { Client } from './client'
import {
  FILES_CHUNK_BYTES,
  FILES_INLINE_BUDGET_BYTES,
  FILES_LARGE_TEXT_WINDOW_BYTES,
  FILES_MAX_EDIT_BYTES,
  FILES_READ_PAGE_BYTES,
  appendFileBlocks,
  computeNextWindowRange,
  computePrevWindowRange,
  createFileStreamState,
  decodeFileWindow,
  encodeTextForSave,
  finalizeTextFormat,
  isDescriptorFormatEditable,
  nextFileReadOffset,
  type FileBlockErrorCode,
  type FileEditFormat,
  type FileStreamState,
  type FilesCapabilities,
  type FilesDescriptor,
  type FilesDirEntry,
  type FilesDiskState,
  type FilesItemTooLarge,
  type FilesSaveConflictReason,
  type FilesSaveOutcomeResult,
  type FilesSaveResult,
  type FilesSearchEntry
} from './files-api'
import './files.css'
import type { Copy } from './i18n'

const LIST_LIMIT = 32
const MAX_PAGE_CURSORS = 32
const READ_BYTES = FILES_INLINE_BUDGET_BYTES
const READ_PAGE_BYTES = FILES_READ_PAGE_BYTES
const CHUNK_BYTES = FILES_CHUNK_BYTES
const MAX_EDIT_BYTES = FILES_MAX_EDIT_BYTES

type ContextState = {
  hostInstance: string
  capabilityGeneration: number
  capabilities: FilesCapabilities
}

type BannerTone = 'error' | 'warning' | 'ok' | 'info'
type PanelBanner = { tone: BannerTone; message: string; code?: string }

type SavePhase =
  | { phase: 'idle' }
  | { phase: 'saving'; saveId?: string; sent: number; total: number }
  | {
      phase: 'staged'
      saveId: string
      sent: number
      total: number
      code?: string
    }
  | {
      phase: 'unknown'
      saveId: string
      code?: string
      detail: string
      contentMatched?: boolean
    }
  | {
      phase: 'conflict'
      reason: FilesSaveConflictReason
      diskState: FilesDiskState
      diskDigest?: string
    }
  | { phase: 'saved' }

type OpenFileState = {
  path: string
  descriptor: FilesDescriptor
  text: string
  draft: string
  loadedBytes: number
  eof: boolean
  nextOffset: number | null
  largeWindow?: { startOffset: number; endOffset: number }
  editFormat: FileEditFormat | null
  streamError: FileBlockErrorCode | null
  loadingMore: boolean
  editing: boolean
  loadingForEdit: boolean
}

type PendingNav = { kind: 'file'; path: string } | { kind: 'back' } | { kind: 'close' }
type NavLoading = 'idle' | 'dir' | 'search' | 'file'

type PagedListState<T> = {
  entries: (T | FilesItemTooLarge)[]
  revision: string | null
  currentCursor: string | undefined
  prevCursors: (string | undefined)[]
  pageNumber: number
  nextCursor: string | null
  coverage: 'complete' | 'partial' | 'limited'
  limitedReason?: string
}

type PageLoadOpts = {
  cursor?: string
  ifRevision?: string
  expectedRevision?: string | null
  prevCursors?: (string | undefined)[]
  pageNumber?: number
}

function emptyPagedList<T>(): PagedListState<T> {
  return {
    entries: [],
    revision: null,
    currentCursor: undefined,
    prevCursors: [],
    pageNumber: 1,
    nextCursor: null,
    coverage: 'complete'
  }
}

function dedupePagedEntries<T extends FilesDirEntry | FilesSearchEntry>(
  entries: readonly (T | FilesItemTooLarge)[],
  keyOf: (entry: T) => string
): (T | FilesItemTooLarge)[] {
  const seen = new Set<string>()
  const out: (T | FilesItemTooLarge)[] = []
  for (const entry of entries) {
    const key = isTooLarge(entry) ? `tl:${entry.itemId}` : `e:${keyOf(entry)}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(entry)
    if (out.length >= LIST_LIMIT) break
  }
  return out
}

export interface FilesPanelProps {
  client: Client
  copy: Copy
  sessionId: string | null
  onClose: () => void
  onChange: () => void
}

function isTooLarge(
  entry: FilesDirEntry | FilesSearchEntry | FilesItemTooLarge
): entry is FilesItemTooLarge {
  return 'error' in entry && entry.error === 'item_too_large'
}

function joinPath(base: string, name: string): string {
  return base ? `${base}/${name}` : name
}

function parentPath(path: string): string {
  const idx = path.lastIndexOf('/')
  return idx === -1 ? '' : path.slice(0, idx)
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(bin)
}

function rawErrorCode(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim()
  if (typeof error === 'string' && error.trim()) return error.trim()
  return 'unconfirmed'
}

function isWireError(value: unknown): value is { status: 'error'; code: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { status?: unknown }).status === 'error' &&
    typeof (value as { code?: unknown }).code === 'string'
  )
}

export function FilesPanel({ client, copy, sessionId, onClose, onChange }: FilesPanelProps) {
  const isZh = copy.send === '发送'
  const text = useMemo(
    () =>
      isZh
        ? {
            title: '文件',
            close: '关闭',
            refresh: '刷新',
            back: '返回列表',
            noSession: '请先选择会话',
            loading: '加载中…',
            emptyDir: '空目录',
            emptySearch: '无匹配文件',
            searchPlaceholder: '搜索文件…',
            search: '搜索',
            clear: '清除',
            root: '根目录',
            loadMore: '加载更多',
            firstPage: '首页',
            prevPage: '上一页',
            nextPage: '下一页',
            pageBadge: (n: number) => `第 ${n} 页`,
            revisionChanged: '列表已变更，请刷新重读。',
            cursorStalled: '分页游标未推进，请刷新重读。',
            partial: '部分结果',
            limited: '已受限',
            readOnly: '只读',
            edit: '编辑',
            loadingEdit: '读取全稿…',
            tooLargeSave: '超过 10 MiB，只读',
            binary: '二进制',
            unsaved: '未保存',
            save: '保存',
            saving: '保存中…',
            saved: '已保存',
            abort: '取消上传',
            stagedLost: '连接已重连，未提交的分块已释放，请重新保存',
            checkStatus: '查证状态',
            checking: '查证中…',
            reload: '重读磁盘',
            dismiss: '保留编辑',
            discardPrompt: '有未保存修改，确定放弃？',
            discard: '放弃修改',
            stay: '继续编辑',
            saveConflict: '文件冲突',
            saveUnknown: '保存结果未确认，请先查证再操作',
            contentMatched: '磁盘内容已匹配，但未收到提交确认',
            savedNewerDraft: '前一次提交已确认，当前有更新未保存修改',
            saveUnmatchedSnapshot: '提交已确认，但本地快照不匹配，请重读磁盘确认',
            mixedEol: '混合行尾暂只读，避免静默改变格式',
            fileIntegrityError: '文件分块校验失败，已保持只读',
            noBrowseCap: '当前会话不支持浏览',
            noSaveCap: '当前会话不支持保存',
            itemTooLarge: '条目过大',
            bytesUnit: 'B'
          }
        : {
            title: 'Files',
            close: 'Close',
            refresh: 'Refresh',
            back: 'Back',
            noSession: 'Select a session first',
            loading: 'Loading…',
            emptyDir: 'Empty directory',
            emptySearch: 'No matching files',
            searchPlaceholder: 'Search files…',
            search: 'Search',
            clear: 'Clear',
            root: 'root',
            loadMore: 'Load more',
            firstPage: 'First',
            prevPage: 'Previous',
            nextPage: 'Next',
            pageBadge: (n: number) => `Page ${n}`,
            revisionChanged: 'Listing changed; refresh to reload.',
            cursorStalled: 'Pagination cursor did not advance; refresh to reload.',
            partial: 'Partial',
            limited: 'Limited',
            readOnly: 'Read-only',
            edit: 'Edit',
            loadingEdit: 'Loading full file…',
            tooLargeSave: '> 10 MiB, read-only',
            binary: 'Binary',
            unsaved: 'Unsaved',
            save: 'Save',
            saving: 'Saving…',
            saved: 'Saved',
            abort: 'Abort upload',
            stagedLost: 'Reconnected; uncommitted staged chunks were cleared. Save again.',
            checkStatus: 'Check status',
            checking: 'Checking…',
            reload: 'Reload',
            dismiss: 'Keep draft',
            discardPrompt: 'Discard unsaved changes?',
            discard: 'Discard',
            stay: 'Keep editing',
            saveConflict: 'Conflict',
            saveUnknown: 'Save unconfirmed; check status before retrying',
            contentMatched: 'Disk content matches, receipt unconfirmed',
            savedNewerDraft: 'Previous save confirmed; newer edits remain unsaved',
            saveUnmatchedSnapshot:
              'Save confirmed without a matching snapshot; reload disk to verify',
            mixedEol: 'Mixed line endings are read-only to avoid losing format',
            fileIntegrityError: 'File stream validation failed; kept read-only',
            noBrowseCap: 'File browsing unavailable',
            noSaveCap: 'Saving unavailable',
            itemTooLarge: 'Item too large',
            bytesUnit: 'B'
          },
    [isZh]
  )
  // Keep latest localized copy in a ref so locale changes never re-run lifecycle effects or callbacks.
  const textRef = useRef(text)
  useLayoutEffect(() => {
    textRef.current = text
  }, [text])

  // Generation fence invalidates every in-flight response on session/client switch or unmount.
  const scopeGenRef = useRef(0)
  const navReqRef = useRef(0)
  const fileReqRef = useRef(0)
  const ownerKeyRef = useRef<string | null>(null)
  const initializedRef = useRef(false)
  const stayBtnRef = useRef<HTMLButtonElement | null>(null)
  const guardRef = useRef<HTMLDivElement | null>(null)
  const saveStateRef = useRef<SavePhase>({ phase: 'idle' })
  const committingSaveIdRef = useRef<string | null>(null)
  const saveSnapshotRef = useRef<{
    saveId: string
    path: string
    text: string
    bytes: number
  } | null>(null)
  const openFileRef = useRef<OpenFileState | null>(null)
  const fileStreamRef = useRef<{
    handle: string
    version: string
    state: FileStreamState
  } | null>(null)

  const [ctx, setCtx] = useState<ContextState | null>(null)
  const [ctxLoading, setCtxLoading] = useState(false)
  const [banner, setBanner] = useState<PanelBanner | null>(null)

  const [dirPath, setDirPath] = useState('')
  const [dirPage, setDirPage] = useState<PagedListState<FilesDirEntry>>(() => emptyPagedList())

  const [searchDraft, setSearchDraft] = useState('')
  const [activeQuery, setActiveQuery] = useState<string | null>(null)
  const [searchPage, setSearchPage] = useState<PagedListState<FilesSearchEntry>>(() =>
    emptyPagedList()
  )

  const [openFile, setOpenFile] = useState<OpenFileState | null>(null)
  const [navLoading, setNavLoading] = useState<NavLoading>('idle')
  const [saveState, setSaveState] = useState<SavePhase>({ phase: 'idle' })
  const [checkingStatus, setCheckingStatus] = useState(false)
  const [pendingNav, setPendingNav] = useState<PendingNav | null>(null)

  const dirLoading = navLoading === 'dir'
  const searchLoading = navLoading === 'search'
  const fileLoading = navLoading === 'file'
  const navBusy = navLoading !== 'idle'

  const beginNav = useCallback((kind: Exclude<NavLoading, 'idle'>): number => {
    const reqId = ++navReqRef.current
    setNavLoading(kind)
    return reqId
  }, [])

  const cancelNav = useCallback(() => {
    navReqRef.current += 1
    setNavLoading('idle')
  }, [])

  const finishNav = useCallback((gen: number, reqId: number) => {
    if (scopeGenRef.current === gen && navReqRef.current === reqId) {
      setNavLoading('idle')
    }
  }, [])

  useEffect(() => {
    saveStateRef.current = saveState
  }, [saveState])

  useEffect(() => {
    openFileRef.current = openFile
  }, [openFile])

  const isDirty = openFile !== null && openFile.draft !== openFile.text
  const canBrowse = ctx?.capabilities.codeCollabV3LocalBrowse === 1
  const canSaveCap = ctx?.capabilities.codeCollabV3LocalSave === 1
  const fileEligibleForEdit =
    openFile !== null &&
    openFile.descriptor.kind === 'text' &&
    Boolean(openFile.descriptor.digest) &&
    openFile.descriptor.rawBytes <= MAX_EDIT_BYTES &&
    openFile.streamError === null &&
    isDescriptorFormatEditable(openFile.descriptor.format) === null &&
    canSaveCap
  const canEditFile =
    fileEligibleForEdit &&
    openFile.editing &&
    openFile.eof &&
    openFile.nextOffset === null &&
    openFile.editFormat !== null &&
    openFile.loadedBytes === openFile.descriptor.rawBytes
  const saveLocked = saveState.phase === 'saving' || saveState.phase === 'unknown' || checkingStatus

  const applyPagedResponse = useCallback(
    <T extends FilesDirEntry | FilesSearchEntry>(
      res: {
        revision: string
        entries: (T | FilesItemTooLarge)[]
        nextCursor: string | null
        coverage: 'complete' | 'partial' | 'limited'
        limitedReason?: string
      },
      opts: PageLoadOpts,
      keyOf: (entry: T) => string,
      setPage: (next: PagedListState<T>) => void
    ) => {
      const prevCursors = (opts.prevCursors ?? []).slice(-MAX_PAGE_CURSORS)
      const expected = opts.expectedRevision ?? null
      // Code Collab v3 forbids combining `cursor` and `ifRevision` on the wire;
      // reject mixed-revision cursor pages client-side so entries never merge across versions.
      if (opts.cursor !== undefined && expected !== null && res.revision !== expected) {
        setPage(emptyPagedList())
        setBanner({ tone: 'warning', message: textRef.current.revisionChanged })
        return
      }
      // A filtered page can be empty even when the scan has advanced.
      if (
        res.nextCursor !== null &&
        (!res.nextCursor || res.nextCursor === opts.cursor || prevCursors.includes(res.nextCursor))
      ) {
        setPage(emptyPagedList())
        setBanner({ tone: 'warning', message: textRef.current.cursorStalled })
        return
      }
      setPage({
        entries: dedupePagedEntries(res.entries, keyOf),
        revision: res.revision,
        currentCursor: opts.cursor,
        prevCursors,
        pageNumber: opts.pageNumber ?? 1,
        nextCursor: res.nextCursor,
        coverage: res.coverage,
        limitedReason: res.limitedReason
      })
    },
    []
  )

  const loadDir = useCallback(
    async (
      activeCtx: ContextState,
      activeSessionId: string,
      gen: number,
      path: string,
      opts: PageLoadOpts = {}
    ) => {
      const reqId = beginNav('dir')
      const ifRevision = opts.cursor === undefined ? opts.ifRevision : undefined
      if (opts.cursor === undefined) setBanner(null)
      try {
        const res = await client.files({
          op: 'dir',
          sessionId: activeSessionId,
          hostInstance: activeCtx.hostInstance,
          capabilityGeneration: activeCtx.capabilityGeneration,
          path,
          limit: LIST_LIMIT,
          ...(opts.cursor ? { cursor: opts.cursor } : {}),
          ...(ifRevision ? { ifRevision } : {})
        })
        if (scopeGenRef.current !== gen || navReqRef.current !== reqId) return
        if (res.status === 'error') {
          setBanner({ tone: 'error', message: res.code, code: res.code })
          return
        }
        if (res.status === 'unchanged') {
          initializedRef.current = true
          return
        }
        initializedRef.current = true
        setDirPath(path)
        applyPagedResponse(res, opts, (entry) => entry.name, setDirPage)
      } catch (err) {
        if (scopeGenRef.current !== gen || navReqRef.current !== reqId) return
        const code = rawErrorCode(err)
        setBanner({ tone: 'error', message: code, code })
      } finally {
        finishNav(gen, reqId)
      }
    },
    [applyPagedResponse, beginNav, client, finishNav]
  )

  const loadSearch = useCallback(
    async (
      activeCtx: ContextState,
      activeSessionId: string,
      gen: number,
      query: string,
      opts: PageLoadOpts = {}
    ) => {
      const reqId = beginNav('search')
      const ifRevision = opts.cursor === undefined ? opts.ifRevision : undefined
      if (opts.cursor === undefined) setBanner(null)
      try {
        const res = await client.files({
          op: 'search',
          sessionId: activeSessionId,
          hostInstance: activeCtx.hostInstance,
          capabilityGeneration: activeCtx.capabilityGeneration,
          q: query,
          limit: LIST_LIMIT,
          ...(opts.cursor ? { cursor: opts.cursor } : {}),
          ...(ifRevision ? { ifRevision } : {})
        })
        if (scopeGenRef.current !== gen || navReqRef.current !== reqId) return
        if (res.status === 'error') {
          setBanner({ tone: 'error', message: res.code, code: res.code })
          return
        }
        if (res.status === 'unchanged') {
          initializedRef.current = true
          return
        }
        initializedRef.current = true
        setActiveQuery(query)
        applyPagedResponse(res, opts, (entry) => entry.path, setSearchPage)
      } catch (err) {
        if (scopeGenRef.current !== gen || navReqRef.current !== reqId) return
        const code = rawErrorCode(err)
        setBanner({ tone: 'error', message: code, code })
      } finally {
        finishNav(gen, reqId)
      }
    },
    [applyPagedResponse, beginNav, client, finishNav]
  )

  const loadContextAndRoot = useCallback(
    async (activeSessionId: string, gen: number, preserveView: boolean) => {
      setCtxLoading(true)
      if (!preserveView) setBanner(null)
      try {
        const res = await client.files({ op: 'context', sessionId: activeSessionId })
        if (scopeGenRef.current !== gen) return
        if (res.status === 'error') {
          setCtx(null)
          setBanner({ tone: 'error', message: res.code, code: res.code })
          return
        }
        const nextCtx: ContextState = {
          hostInstance: res.hostInstance,
          capabilityGeneration: res.capabilityGeneration,
          capabilities: res.capabilities
        }
        setCtx(nextCtx)
        if (res.capabilities.codeCollabV3LocalBrowse === 1) {
          if (!preserveView) await loadDir(nextCtx, activeSessionId, gen, '')
        } else {
          initializedRef.current = true
          if (!preserveView) {
            setBanner({ tone: 'warning', message: textRef.current.noBrowseCap })
          }
        }
      } catch (err) {
        if (scopeGenRef.current !== gen) return
        const code = rawErrorCode(err)
        setCtx(null)
        setBanner({ tone: 'error', message: code, code })
      } finally {
        if (scopeGenRef.current === gen) setCtxLoading(false)
      }
    },
    [client, loadDir]
  )

  useEffect(() => {
    const ownerKey = sessionId
      ? `${client.workspaceId}\0${client.machineId}\0${client.userId}\0${sessionId}`
      : null
    const sameOwner = ownerKey !== null && ownerKeyRef.current === ownerKey
    // StrictMode remounts after cleanup invalidates mount #1's generation;
    // only preserve view state once this owner has completed initial load.
    const preserveView = sameOwner && initializedRef.current
    ownerKeyRef.current = ownerKey
    const gen = ++scopeGenRef.current
    cancelNav()
    if (!sameOwner) {
      initializedRef.current = false
      fileReqRef.current += 1
      fileStreamRef.current = null
      committingSaveIdRef.current = null
      saveSnapshotRef.current = null
      setCtx(null)
      setBanner(null)
      setDirPath('')
      setDirPage(emptyPagedList())
      setSearchDraft('')
      setActiveQuery(null)
      setSearchPage(emptyPagedList())
      setOpenFile(null)
      setSaveState({ phase: 'idle' })
      setCheckingStatus(false)
      setPendingNav(null)
    } else {
      // Transient reconnect on the same owner: keep draft & unconfirmed commit state.
      // Per save-contract §5, uncommitted server-side staged chunks are cleared on close.
      setCheckingStatus(false)
      const prevSave = saveStateRef.current
      const inFlightCommitId = committingSaveIdRef.current
      if (inFlightCommitId) {
        committingSaveIdRef.current = null
        setSaveState({
          phase: 'unknown',
          saveId: inFlightCommitId,
          detail: textRef.current.saveUnknown
        })
      } else if (prevSave.phase === 'staged' || (prevSave.phase === 'saving' && prevSave.saveId)) {
        saveSnapshotRef.current = null
        setSaveState({ phase: 'idle' })
        setBanner({ tone: 'warning', message: textRef.current.stagedLost })
      } else if (prevSave.phase === 'saving') {
        saveSnapshotRef.current = null
        setSaveState({ phase: 'idle' })
      }
    }
    if (sessionId) {
      void loadContextAndRoot(sessionId, gen, preserveView)
    }
    return () => {
      scopeGenRef.current += 1
      navReqRef.current += 1
    }
  }, [cancelNav, client, loadContextAndRoot, sessionId])

  useEffect(() => {
    if (pendingNav) stayBtnRef.current?.focus()
  }, [pendingNav])

  const formatStreamError = useCallback((code: FileBlockErrorCode): string => {
    if (code === 'too_large') return textRef.current.tooLargeSave
    if (code === 'mixed_eol') return textRef.current.mixedEol
    return `${textRef.current.fileIntegrityError}: ${code}`
  }, [])

  const openFilePath = useCallback(
    async (path: string) => {
      if (!ctx || !sessionId || !canBrowse) return
      const gen = scopeGenRef.current
      const reqId = beginNav('file')
      const fReqId = ++fileReqRef.current
      fileStreamRef.current = null
      setBanner(null)
      saveSnapshotRef.current = null
      setSaveState({ phase: 'idle' })
      setPendingNav(null)
      try {
        let res = await client.files({
          op: 'file',
          sessionId,
          hostInstance: ctx.hostInstance,
          capabilityGeneration: ctx.capabilityGeneration,
          path,
          requireDigest: true,
          inlineBudgetBytes: READ_BYTES
        })
        if (
          scopeGenRef.current !== gen ||
          navReqRef.current !== reqId ||
          fileReqRef.current !== fReqId
        ) {
          return
        }
        // >10 MiB local files are rejected when `requireDigest: true`. Retry once
        // with `requireDigest: false` and a fixed 32 KiB inline window so Rust opens
        // a read-only chunked handle without reading or hashing the whole file.
        if (res.status === 'error' && res.code === 'too_large') {
          res = await client.files({
            op: 'file',
            sessionId,
            hostInstance: ctx.hostInstance,
            capabilityGeneration: ctx.capabilityGeneration,
            path,
            requireDigest: false,
            inlineBudgetBytes: FILES_LARGE_TEXT_WINDOW_BYTES
          })
          if (
            scopeGenRef.current !== gen ||
            navReqRef.current !== reqId ||
            fileReqRef.current !== fReqId
          ) {
            return
          }
        }
        if (res.status === 'error') {
          setBanner({ tone: 'error', message: res.code, code: res.code })
          return
        }
        if (res.status === 'unchanged' || !('file' in res)) return
        const desc = res.file
        const isBinary = desc.kind === 'binary'
        if (isBinary) {
          if (desc.rawBytes > MAX_EDIT_BYTES) {
            let initialBlocks = res.inlineBlocks
            if (!initialBlocks || initialBlocks.length === 0) {
              const firstWin = await client.files({
                op: 'read',
                sessionId,
                hostInstance: ctx.hostInstance,
                capabilityGeneration: ctx.capabilityGeneration,
                handle: desc.handle,
                offset: 0,
                length: Math.min(FILES_LARGE_TEXT_WINDOW_BYTES, desc.rawBytes)
              })
              if (
                scopeGenRef.current !== gen ||
                navReqRef.current !== reqId ||
                fileReqRef.current !== fReqId
              ) {
                return
              }
              if (firstWin.status === 'error') {
                setBanner({ tone: 'error', message: firstWin.code, code: firstWin.code })
                return
              }
              initialBlocks = firstWin.blocks
            }
            const decoded = decodeFileWindow(
              desc,
              0,
              FILES_LARGE_TEXT_WINDOW_BYTES,
              initialBlocks,
              {
                alignStart: false,
                alignEnd: true
              }
            )
            if (decoded.ok) {
              setOpenFile({
                path,
                descriptor: desc,
                text: decoded.text,
                draft: decoded.text,
                loadedBytes: decoded.endOffset - decoded.startOffset,
                eof: decoded.endOffset >= desc.rawBytes,
                nextOffset: decoded.endOffset < desc.rawBytes ? decoded.endOffset : null,
                largeWindow: { startOffset: decoded.startOffset, endOffset: decoded.endOffset },
                editFormat: null,
                streamError: null,
                loadingMore: false,
                editing: false,
                loadingForEdit: false
              })
              return
            }
            if (decoded.error !== 'unsupported_encoding' && decoded.error !== 'invalid_encoding') {
              setBanner({
                tone: 'error',
                message: textRef.current.fileIntegrityError,
                code: decoded.error
              })
              return
            }
          }
          setOpenFile({
            path,
            descriptor: desc,
            text: '',
            draft: '',
            loadedBytes: 0,
            eof: true,
            nextOffset: null,
            editFormat: null,
            streamError: null,
            loadingMore: false,
            editing: false,
            loadingForEdit: false
          })
          return
        }
        const formatErr = isDescriptorFormatEditable(desc.format)
        const stream = createFileStreamState(desc, MAX_EDIT_BYTES)
        if (stream.error === null) {
          // Do not trust `res.nextOffset === null` as EOF; only `loadedBytes === rawBytes` is EOF.
          appendFileBlocks(stream, res.inlineBlocks, {
            requireProgress: false,
            reportedNextOffset: res.nextOffset
          })
        }
        // When `op: "file"` suppresses inlineBlocks for a non-empty text file, read page 1 on demand.
        if (stream.error === null && stream.loadedBytes === 0 && stream.rawBytes > 0) {
          const firstPage = await client.files({
            op: 'read',
            sessionId,
            hostInstance: ctx.hostInstance,
            capabilityGeneration: ctx.capabilityGeneration,
            handle: desc.handle,
            offset: 0,
            length: READ_PAGE_BYTES
          })
          if (
            scopeGenRef.current !== gen ||
            navReqRef.current !== reqId ||
            fileReqRef.current !== fReqId
          ) {
            return
          }
          if (firstPage.status === 'error') {
            setBanner({ tone: 'error', message: firstPage.code, code: firstPage.code })
            return
          }
          appendFileBlocks(stream, firstPage.blocks, {
            requireProgress: true,
            reportedNextOffset: firstPage.nextOffset
          })
        }
        fileStreamRef.current = { handle: desc.handle, version: desc.version, state: stream }
        let streamError: FileBlockErrorCode | null = stream.error ?? formatErr
        let displayText = stream.text
        let editFormat: FileEditFormat | null = null
        if (streamError === null && stream.eof) {
          const finalized = finalizeTextFormat(stream, desc.format)
          if (finalized.ok) {
            displayText = finalized.text
            editFormat = finalized.format
          } else {
            streamError = finalized.error
          }
        }
        if (streamError !== null) {
          setBanner({ tone: 'warning', message: formatStreamError(streamError), code: streamError })
        }
        const nextOffset = streamError === null ? nextFileReadOffset(stream) : null
        const autoEdit =
          streamError === null &&
          stream.eof &&
          editFormat !== null &&
          nextOffset === null &&
          Boolean(desc.digest) &&
          desc.rawBytes <= CHUNK_BYTES &&
          ctx.capabilities.codeCollabV3LocalSave === 1
        setOpenFile({
          path,
          descriptor: desc,
          text: displayText,
          draft: displayText,
          loadedBytes: stream.loadedBytes,
          eof: stream.eof,
          nextOffset,
          editFormat,
          streamError,
          loadingMore: false,
          editing: autoEdit,
          loadingForEdit: false
        })
      } catch (err) {
        if (
          scopeGenRef.current !== gen ||
          navReqRef.current !== reqId ||
          fileReqRef.current !== fReqId
        ) {
          return
        }
        const code = rawErrorCode(err)
        setBanner({ tone: 'error', message: code, code })
      } finally {
        if (fileReqRef.current === fReqId) finishNav(gen, reqId)
      }
    },
    [beginNav, canBrowse, client, ctx, finishNav, formatStreamError, sessionId]
  )

  const abortStagedIfNeeded = useCallback(
    (phase: SavePhase) => {
      if (!sessionId || phase.phase !== 'staged') return
      void client.files({ op: 'saveAbort', sessionId, saveId: phase.saveId }).catch(() => undefined)
    },
    [client, sessionId]
  )

  const performNav = useCallback(
    (nav: PendingNav) => {
      abortStagedIfNeeded(saveState)
      setPendingNav(null)
      if (nav.kind === 'close') {
        cancelNav()
        fileReqRef.current += 1
        fileStreamRef.current = null
        saveSnapshotRef.current = null
        onClose()
        return
      }
      if (nav.kind === 'file') {
        void openFilePath(nav.path)
        return
      }
      cancelNav()
      fileReqRef.current += 1
      fileStreamRef.current = null
      setOpenFile(null)
      saveSnapshotRef.current = null
      setSaveState({ phase: 'idle' })
      setBanner(null)
    },
    [abortStagedIfNeeded, cancelNav, onClose, openFilePath, saveState]
  )

  const requestNav = useCallback(
    (nav: PendingNav) => {
      if (
        isDirty ||
        saveState.phase === 'unknown' ||
        saveState.phase === 'saving' ||
        saveState.phase === 'staged'
      ) {
        setPendingNav(nav)
        // Outer dialog Escape delegates a click to `next-files-close`; keep focus trapped here.
        stayBtnRef.current?.focus()
        return
      }
      performNav(nav)
    },
    [isDirty, performNav, saveState.phase]
  )

  const handleGuardKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab' || !guardRef.current) return
    const items = Array.from(
      guardRef.current.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')
    )
    if (items.length === 0) return
    const first = items[0]
    const last = items[items.length - 1]
    if (!first || !last) return
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  const handleTurnLargeWindow = async (direction: 'first' | 'prev' | 'next') => {
    if (!ctx || !sessionId || !canBrowse || !openFile?.largeWindow || openFile.loadingMore) return
    const desc = openFile.descriptor
    const range =
      direction === 'first'
        ? { offset: 0, length: Math.min(FILES_LARGE_TEXT_WINDOW_BYTES, desc.rawBytes) }
        : direction === 'prev'
          ? computePrevWindowRange(openFile.largeWindow.startOffset, FILES_LARGE_TEXT_WINDOW_BYTES)
          : computeNextWindowRange(
              openFile.largeWindow.endOffset,
              desc.rawBytes,
              FILES_LARGE_TEXT_WINDOW_BYTES
            )
    if (!range) return
    const gen = scopeGenRef.current
    const fReqId = fileReqRef.current
    const targetPath = openFile.path
    const handle = desc.handle
    const version = desc.version
    setOpenFile((prev) =>
      prev && prev.path === targetPath && prev.descriptor.handle === handle
        ? { ...prev, loadingMore: true }
        : prev
    )
    setBanner(null)
    try {
      const res = await client.files({
        op: 'read',
        sessionId,
        hostInstance: ctx.hostInstance,
        capabilityGeneration: ctx.capabilityGeneration,
        handle,
        offset: range.offset,
        length: range.length
      })
      if (scopeGenRef.current !== gen || fileReqRef.current !== fReqId) return
      if (res.status === 'error') {
        setBanner({ tone: 'error', message: res.code, code: res.code })
        setOpenFile((prev) =>
          prev && prev.path === targetPath && prev.descriptor.handle === handle
            ? { ...prev, loadingMore: false }
            : prev
        )
        return
      }
      const decoded = decodeFileWindow(
        desc,
        range.offset,
        FILES_LARGE_TEXT_WINDOW_BYTES,
        res.blocks,
        {
          alignStart: direction === 'prev' && range.offset > 0,
          alignEnd: direction !== 'prev'
        }
      )
      if (!decoded.ok) {
        if (decoded.error === 'unsupported_encoding' || decoded.error === 'invalid_encoding') {
          // A later window revealed binary/invalid UTF-8 bytes; fall back to binary view.
          setOpenFile((prev) =>
            prev &&
            prev.path === targetPath &&
            prev.descriptor.handle === handle &&
            prev.descriptor.version === version
              ? {
                  ...prev,
                  text: '',
                  draft: '',
                  loadedBytes: 0,
                  eof: true,
                  nextOffset: null,
                  largeWindow: undefined,
                  loadingMore: false
                }
              : prev
          )
          return
        }
        setBanner({ tone: 'error', message: text.fileIntegrityError, code: decoded.error })
        setOpenFile((prev) =>
          prev && prev.path === targetPath && prev.descriptor.handle === handle
            ? { ...prev, loadingMore: false }
            : prev
        )
        return
      }
      // Replace window text directly without caching prior pages.
      setOpenFile((prev) => {
        if (
          !prev ||
          prev.path !== targetPath ||
          prev.descriptor.handle !== handle ||
          prev.descriptor.version !== version
        ) {
          return prev
        }
        return {
          ...prev,
          text: decoded.text,
          draft: decoded.text,
          loadedBytes: decoded.endOffset - decoded.startOffset,
          eof: decoded.endOffset >= desc.rawBytes,
          nextOffset: decoded.endOffset < desc.rawBytes ? decoded.endOffset : null,
          largeWindow: { startOffset: decoded.startOffset, endOffset: decoded.endOffset },
          loadingMore: false
        }
      })
    } catch (err) {
      if (scopeGenRef.current !== gen || fileReqRef.current !== fReqId) return
      setBanner({ tone: 'error', message: err instanceof Error ? err.message : 'error' })
      setOpenFile((prev) =>
        prev && prev.path === targetPath && prev.descriptor.handle === handle
          ? { ...prev, loadingMore: false }
          : prev
      )
    }
  }

  const handleLoadMoreContent = async () => {
    if (!ctx || !sessionId || !openFile || openFile.loadingMore || openFile.loadingForEdit) return
    const streamEntry = fileStreamRef.current
    if (
      !streamEntry ||
      streamEntry.handle !== openFile.descriptor.handle ||
      streamEntry.version !== openFile.descriptor.version
    ) {
      return
    }
    const stream = streamEntry.state
    const offset = nextFileReadOffset(stream)
    if (offset === null) return
    const gen = scopeGenRef.current
    const fReqId = fileReqRef.current
    const targetPath = openFile.path
    const handle = openFile.descriptor.handle
    const version = openFile.descriptor.version
    const descriptorFormat = openFile.descriptor.format
    setOpenFile((prev) =>
      prev &&
      prev.path === targetPath &&
      prev.descriptor.handle === handle &&
      prev.descriptor.version === version
        ? { ...prev, loadingMore: true }
        : prev
    )
    try {
      const res = await client.files({
        op: 'read',
        sessionId,
        hostInstance: ctx.hostInstance,
        capabilityGeneration: ctx.capabilityGeneration,
        handle,
        offset,
        length: READ_PAGE_BYTES
      })
      if (scopeGenRef.current !== gen || fileReqRef.current !== fReqId) return
      if (res.status === 'error') {
        setBanner({ tone: 'error', message: res.code, code: res.code })
        setOpenFile((prev) =>
          prev &&
          prev.path === targetPath &&
          prev.descriptor.handle === handle &&
          prev.descriptor.version === version
            ? { ...prev, loadingMore: false }
            : prev
        )
        return
      }
      appendFileBlocks(stream, res.blocks, {
        requireProgress: true,
        reportedNextOffset: res.nextOffset
      })
      let streamError: FileBlockErrorCode | null =
        stream.error ?? isDescriptorFormatEditable(descriptorFormat)
      let nextText = stream.text
      let editFormat: FileEditFormat | null = null
      if (streamError === null && stream.eof) {
        const finalized = finalizeTextFormat(stream, descriptorFormat)
        if (finalized.ok) {
          nextText = finalized.text
          editFormat = finalized.format
        } else {
          streamError = finalized.error
        }
      }
      if (streamError !== null) {
        setBanner({ tone: 'warning', message: formatStreamError(streamError), code: streamError })
      }
      const nextOffset = streamError === null ? nextFileReadOffset(stream) : null
      setOpenFile((prev) => {
        if (
          !prev ||
          prev.path !== targetPath ||
          prev.descriptor.handle !== handle ||
          prev.descriptor.version !== version
        ) {
          return prev
        }
        return {
          ...prev,
          text: nextText,
          draft: nextText,
          loadedBytes: stream.loadedBytes,
          eof: stream.eof,
          nextOffset,
          editFormat,
          streamError,
          loadingMore: false
        }
      })
    } catch (err) {
      if (scopeGenRef.current !== gen || fileReqRef.current !== fReqId) return
      const code = rawErrorCode(err)
      setBanner({ tone: 'error', message: code, code })
      setOpenFile((prev) =>
        prev &&
        prev.path === targetPath &&
        prev.descriptor.handle === handle &&
        prev.descriptor.version === version
          ? { ...prev, loadingMore: false }
          : prev
      )
    }
  }

  // Only load the remaining file pages when the user explicitly enters edit mode.
  const handleEnterEdit = async () => {
    if (!ctx || !sessionId || !openFile || !fileEligibleForEdit || openFile.loadingForEdit) return
    const streamEntry = fileStreamRef.current
    if (
      !streamEntry ||
      streamEntry.handle !== openFile.descriptor.handle ||
      streamEntry.version !== openFile.descriptor.version
    ) {
      setBanner({ tone: 'warning', message: formatStreamError('version_mismatch') })
      return
    }
    const stream = streamEntry.state
    if (stream.error !== null) {
      setBanner({ tone: 'warning', message: formatStreamError(stream.error), code: stream.error })
      return
    }
    if (stream.eof) {
      if (openFile.editFormat !== null && openFile.loadedBytes === openFile.descriptor.rawBytes) {
        setOpenFile((prev) => (prev ? { ...prev, editing: true } : prev))
      }
      return
    }
    const gen = scopeGenRef.current
    const fReqId = fileReqRef.current
    const targetPath = openFile.path
    const handle = openFile.descriptor.handle
    const version = openFile.descriptor.version
    const descriptorFormat = openFile.descriptor.format
    setBanner(null)
    setOpenFile((prev) =>
      prev &&
      prev.path === targetPath &&
      prev.descriptor.handle === handle &&
      prev.descriptor.version === version
        ? { ...prev, loadingForEdit: true }
        : prev
    )
    try {
      while (!stream.eof && stream.error === null) {
        const offset = nextFileReadOffset(stream)
        if (offset === null) break
        if (offset > MAX_EDIT_BYTES) {
          stream.error = 'too_large'
          break
        }
        const res = await client.files({
          op: 'read',
          sessionId,
          hostInstance: ctx.hostInstance,
          capabilityGeneration: ctx.capabilityGeneration,
          handle,
          offset,
          length: READ_PAGE_BYTES
        })
        if (scopeGenRef.current !== gen || fileReqRef.current !== fReqId) return
        if (res.status === 'error') {
          setBanner({ tone: 'error', message: res.code, code: res.code })
          setOpenFile((prev) =>
            prev &&
            prev.path === targetPath &&
            prev.descriptor.handle === handle &&
            prev.descriptor.version === version
              ? { ...prev, loadingForEdit: false, editing: false }
              : prev
          )
          return
        }
        appendFileBlocks(stream, res.blocks, {
          requireProgress: true,
          reportedNextOffset: res.nextOffset
        })
      }
      if (scopeGenRef.current !== gen || fileReqRef.current !== fReqId) return
      if (stream.error !== null) {
        const errCode = stream.error
        setBanner({ tone: 'warning', message: formatStreamError(errCode), code: errCode })
        setOpenFile((prev) =>
          prev &&
          prev.path === targetPath &&
          prev.descriptor.handle === handle &&
          prev.descriptor.version === version
            ? {
                ...prev,
                loadedBytes: stream.loadedBytes,
                nextOffset: null,
                streamError: errCode,
                editing: false,
                loadingForEdit: false
              }
            : prev
        )
        return
      }
      const finalized = finalizeTextFormat(stream, descriptorFormat)
      if (!finalized.ok) {
        setBanner({
          tone: 'warning',
          message: formatStreamError(finalized.error),
          code: finalized.error
        })
        setOpenFile((prev) =>
          prev &&
          prev.path === targetPath &&
          prev.descriptor.handle === handle &&
          prev.descriptor.version === version
            ? {
                ...prev,
                text: stream.text,
                draft: stream.text,
                loadedBytes: stream.loadedBytes,
                eof: stream.eof,
                nextOffset: null,
                editFormat: null,
                streamError: finalized.error,
                editing: false,
                loadingForEdit: false
              }
            : prev
        )
        return
      }
      setOpenFile((prev) => {
        if (
          !prev ||
          prev.path !== targetPath ||
          prev.descriptor.handle !== handle ||
          prev.descriptor.version !== version
        ) {
          return prev
        }
        return {
          ...prev,
          text: finalized.text,
          draft: finalized.text,
          loadedBytes: stream.loadedBytes,
          eof: true,
          nextOffset: null,
          editFormat: finalized.format,
          streamError: null,
          editing: true,
          loadingForEdit: false
        }
      })
    } catch (err) {
      if (scopeGenRef.current !== gen || fileReqRef.current !== fReqId) return
      const code = rawErrorCode(err)
      setBanner({ tone: 'error', message: code, code })
      setOpenFile((prev) =>
        prev &&
        prev.path === targetPath &&
        prev.descriptor.handle === handle &&
        prev.descriptor.version === version
          ? { ...prev, loadingForEdit: false, editing: false }
          : prev
      )
    }
  }

  const clearSaveSnapshot = (saveId: string) => {
    if (saveSnapshotRef.current?.saveId === saveId) {
      saveSnapshotRef.current = null
    }
  }

  // Only advance `text` using the exact snapshot captured when `saveId` was submitted.
  // Never fall back to live `openFile.draft`, which may contain newer unsaved edits.
  const applyConfirmedSave = (
    targetPath: string,
    saveId: string,
    version: string,
    digest: string,
    rawBytes: number
  ) => {
    const snapshot =
      saveSnapshotRef.current?.saveId === saveId && saveSnapshotRef.current.path === targetPath
        ? saveSnapshotRef.current
        : null
    clearSaveSnapshot(saveId)
    if (!snapshot || snapshot.bytes !== rawBytes) {
      setSaveState({ phase: 'idle' })
      setBanner({ tone: 'warning', message: text.saveUnmatchedSnapshot })
      onChange()
      return
    }
    const matchesCurrentDraft =
      openFileRef.current?.path === targetPath && openFileRef.current.draft === snapshot.text
    setOpenFile((prev) => {
      if (!prev || prev.path !== targetPath) return prev
      return {
        ...prev,
        text: snapshot.text,
        loadedBytes: snapshot.bytes,
        descriptor: {
          ...prev.descriptor,
          version,
          digest,
          rawBytes
        }
      }
    })
    if (matchesCurrentDraft) {
      setSaveState({ phase: 'saved' })
    } else {
      setSaveState({ phase: 'idle' })
      setBanner({ tone: 'info', message: text.savedNewerDraft })
    }
    onChange()
  }

  const applySaveOutcome = (res: FilesSaveOutcomeResult, targetPath: string, saveId: string) => {
    if (isWireError(res)) {
      clearSaveSnapshot(saveId)
      setSaveState({ phase: 'idle' })
      setBanner({ tone: 'error', message: res.code, code: res.code })
      if (res.code === 'context_mismatch' && sessionId) {
        void loadContextAndRoot(sessionId, scopeGenRef.current, true)
      }
      return
    }
    if (res.outcome === 'saved') {
      applyConfirmedSave(targetPath, saveId, res.version, res.digest, res.rawBytes)
      return
    }
    if (res.outcome === 'conflict') {
      clearSaveSnapshot(saveId)
      setSaveState({
        phase: 'conflict',
        reason: res.reason,
        diskState: res.diskState,
        diskDigest: res.diskDigest
      })
      return
    }
    if (res.outcome === 'aborted' || res.outcome === 'expired') {
      clearSaveSnapshot(saveId)
      setSaveState({ phase: 'idle' })
      setBanner({ tone: 'warning', message: res.outcome, code: res.outcome })
      return
    }
    setSaveState({
      phase: 'unknown',
      saveId: res.saveId || saveId,
      code: res.outcome,
      detail: text.saveUnknown
    })
  }

  const applySaveStatusResult = (res: FilesSaveResult, targetPath: string, saveId: string) => {
    if (res.status === 'ok') {
      applyConfirmedSave(targetPath, saveId, res.version, res.digest, res.rawBytes)
      return
    }
    if (res.status === 'conflict') {
      clearSaveSnapshot(saveId)
      setSaveState({
        phase: 'conflict',
        reason: res.reason,
        diskState: res.diskState,
        diskDigest: res.diskDigest
      })
      return
    }
    if (res.status === 'error') {
      setSaveState({ phase: 'unknown', saveId, code: res.code, detail: text.saveUnknown })
      if (res.code === 'context_mismatch' && sessionId) {
        void loadContextAndRoot(sessionId, scopeGenRef.current, true)
      }
      return
    }
    if (res.status === 'aborted' || res.status === 'upload_expired') {
      clearSaveSnapshot(saveId)
      setSaveState({ phase: 'idle' })
      setBanner({ tone: 'warning', message: res.status, code: res.status })
      return
    }
    // `content_matches` proves disk bytes match only, NOT receipt confirmation: keep unconfirmed!
    if (res.status === 'content_matches') {
      setSaveState({
        phase: 'unknown',
        saveId,
        code: 'content_matches',
        detail: text.contentMatched,
        contentMatched: true
      })
      return
    }
    setSaveState({ phase: 'unknown', saveId, code: res.status, detail: text.saveUnknown })
  }

  const handleSave = async () => {
    if (
      !ctx ||
      !sessionId ||
      !openFile ||
      !canEditFile ||
      !openFile.editFormat ||
      saveLocked ||
      !isDirty
    ) {
      return
    }
    const baseDigest = openFile.descriptor.digest
    if (!baseDigest) return
    const encoded = encodeTextForSave(openFile.draft, openFile.editFormat)
    if (encoded.byteLength > MAX_EDIT_BYTES) {
      setBanner({ tone: 'warning', message: text.tooLargeSave })
      return
    }
    const chunkCount = Math.max(1, Math.ceil(encoded.byteLength / CHUNK_BYTES))
    const gen = scopeGenRef.current
    const fReqId = fileReqRef.current
    const targetPath = openFile.path
    const expectedVersion = openFile.descriptor.version
    const draftSnapshot = openFile.draft
    setSaveState({ phase: 'saving', sent: 0, total: chunkCount })
    setBanner(null)

    let saveId = ''
    try {
      const beginRes = await client.files({
        op: 'saveBegin',
        sessionId,
        hostInstance: ctx.hostInstance,
        capabilityGeneration: ctx.capabilityGeneration,
        path: targetPath,
        expectedVersion,
        baseDigest,
        ...(openFile.descriptor.format ? { format: openFile.descriptor.format } : {})
      })
      if (scopeGenRef.current !== gen || fileReqRef.current !== fReqId) return
      if (isWireError(beginRes)) {
        setSaveState({ phase: 'idle' })
        setBanner({ tone: 'error', message: beginRes.code, code: beginRes.code })
        if (beginRes.code === 'context_mismatch') {
          void loadContextAndRoot(sessionId, gen, true)
        }
        return
      }
      saveId = beginRes.saveId
      saveSnapshotRef.current = {
        saveId,
        path: targetPath,
        text: draftSnapshot,
        bytes: encoded.byteLength
      }
      setSaveState({ phase: 'saving', saveId, sent: 0, total: chunkCount })
    } catch (err) {
      if (scopeGenRef.current !== gen || fileReqRef.current !== fReqId) return
      const code = rawErrorCode(err)
      setSaveState({ phase: 'idle' })
      setBanner({ tone: 'error', message: code, code })
      return
    }

    // Upload raw base64 chunks sequentially (no renderer digest, bounded memory).
    for (let index = 0; index < chunkCount; index += 1) {
      const start = index * CHUNK_BYTES
      const slice = encoded.subarray(start, Math.min(encoded.byteLength, start + CHUNK_BYTES))
      try {
        const chunkRes = await client.files({
          op: 'saveChunk',
          sessionId,
          saveId,
          index,
          data: bytesToBase64(slice)
        })
        if (scopeGenRef.current !== gen || fileReqRef.current !== fReqId) return
        if (isWireError(chunkRes)) {
          setSaveState({
            phase: 'staged',
            saveId,
            sent: index,
            total: chunkCount,
            code: chunkRes.code
          })
          setBanner({ tone: 'error', message: chunkRes.code, code: chunkRes.code })
          return
        }
        setSaveState({ phase: 'saving', saveId, sent: index + 1, total: chunkCount })
      } catch (err) {
        if (scopeGenRef.current !== gen || fileReqRef.current !== fReqId) return
        const code = rawErrorCode(err)
        setSaveState({ phase: 'staged', saveId, sent: index, total: chunkCount, code })
        setBanner({ tone: 'error', message: code, code })
        return
      }
    }

    // Single-shot commit: NEVER auto-retry on error or "unknown".
    committingSaveIdRef.current = saveId
    try {
      const commitRes = await client.files({
        op: 'saveCommit',
        sessionId,
        saveId,
        chunkCount
      })
      if (committingSaveIdRef.current === saveId) committingSaveIdRef.current = null
      if (scopeGenRef.current !== gen || fileReqRef.current !== fReqId) return
      applySaveOutcome(commitRes, targetPath, saveId)
    } catch (err) {
      if (committingSaveIdRef.current === saveId) committingSaveIdRef.current = null
      if (scopeGenRef.current !== gen || fileReqRef.current !== fReqId) return
      const code = rawErrorCode(err)
      setSaveState({ phase: 'unknown', saveId, code, detail: text.saveUnknown })
    }
  }

  const handleAbortStaged = async () => {
    if (!sessionId || saveState.phase !== 'staged') return
    const gen = scopeGenRef.current
    const fReqId = fileReqRef.current
    const saveId = saveState.saveId
    const targetPath = openFile?.path ?? ''
    try {
      const res = await client.files({ op: 'saveAbort', sessionId, saveId })
      if (scopeGenRef.current !== gen || fileReqRef.current !== fReqId) return
      applySaveOutcome(res, targetPath, saveId)
    } catch (err) {
      if (scopeGenRef.current !== gen || fileReqRef.current !== fReqId) return
      clearSaveSnapshot(saveId)
      const code = rawErrorCode(err)
      setSaveState({ phase: 'idle' })
      setBanner({ tone: 'warning', message: code, code })
    }
  }

  const handleCheckSaveStatus = async () => {
    if (!ctx || !sessionId || !openFile || saveState.phase !== 'unknown' || checkingStatus) return
    const gen = scopeGenRef.current
    const fReqId = fileReqRef.current
    const targetPath = openFile.path
    const saveId = saveState.saveId
    setCheckingStatus(true)
    try {
      const res = await client.files({
        op: 'saveStatus',
        sessionId,
        hostInstance: ctx.hostInstance,
        capabilityGeneration: ctx.capabilityGeneration,
        saveId
      })
      if (scopeGenRef.current !== gen || fileReqRef.current !== fReqId) return
      applySaveStatusResult(res, targetPath, saveId)
    } catch (err) {
      if (scopeGenRef.current !== gen || fileReqRef.current !== fReqId) return
      const code = rawErrorCode(err)
      setSaveState({ phase: 'unknown', saveId, code, detail: text.saveUnknown })
    } finally {
      if (scopeGenRef.current === gen && fileReqRef.current === fReqId) setCheckingStatus(false)
    }
  }

  const handleSearchSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!ctx || !sessionId || !canBrowse) return
    const trimmed = searchDraft.trim()
    if (!trimmed) {
      cancelNav()
      setActiveQuery(null)
      void loadDir(ctx, sessionId, scopeGenRef.current, dirPath)
      return
    }
    void loadSearch(ctx, sessionId, scopeGenRef.current, trimmed)
  }

  const pathSegments = dirPath ? dirPath.split('/') : []

  return (
    <section className="nxf-panel" data-testid="next-files-panel" aria-label={text.title}>
      <header className="nxf-head">
        <span className="nxf-title">{text.title}</span>
        <div className="nxf-head-actions">
          {sessionId ? (
            <button
              type="button"
              className="nxf-btn nx-focusable"
              disabled={ctxLoading || navBusy || Boolean(pendingNav)}
              onClick={() => {
                if (openFile) requestNav({ kind: 'file', path: openFile.path })
                else if (ctx && canBrowse && activeQuery) {
                  void loadSearch(ctx, sessionId, scopeGenRef.current, activeQuery, {
                    ifRevision:
                      searchPage.pageNumber === 1 ? (searchPage.revision ?? undefined) : undefined
                  })
                } else if (ctx && canBrowse) {
                  void loadDir(ctx, sessionId, scopeGenRef.current, dirPath, {
                    ifRevision:
                      dirPage.pageNumber === 1 ? (dirPage.revision ?? undefined) : undefined
                  })
                } else void loadContextAndRoot(sessionId, scopeGenRef.current, false)
              }}
            >
              {text.refresh}
            </button>
          ) : null}
          <button
            type="button"
            className="nxf-btn nxf-btn-icon nx-focusable"
            aria-label={text.close}
            title={text.close}
            data-testid="next-files-close"
            onClick={() => requestNav({ kind: 'close' })}
          >
            ×
          </button>
        </div>
      </header>

      {!sessionId ? (
        <div className="nxf-empty">{text.noSession}</div>
      ) : (
        <>
          {pendingNav ? (
            <div
              ref={guardRef}
              className="nxf-banner nxf-guard"
              data-tone="warning"
              data-testid="next-files-guard"
              role="alertdialog"
              aria-modal="true"
              onKeyDown={handleGuardKeyDown}
            >
              <span>
                {saveState.phase === 'unknown'
                  ? saveState.detail
                  : saveState.phase === 'saving'
                    ? text.saving
                    : text.discardPrompt}
              </span>
              <div className="nxf-banner-actions">
                <button
                  ref={stayBtnRef}
                  type="button"
                  className="nxf-btn nx-focusable"
                  data-testid="next-files-guard-stay"
                  onClick={() => setPendingNav(null)}
                >
                  {text.stay}
                </button>
                {saveState.phase === 'unknown' ? (
                  <button
                    type="button"
                    className="nxf-btn nx-focusable"
                    data-testid="next-files-check-status"
                    disabled={checkingStatus}
                    onClick={() => void handleCheckSaveStatus()}
                  >
                    {checkingStatus ? text.checking : text.checkStatus}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="nxf-btn nx-focusable"
                  data-testid="next-files-guard-discard"
                  disabled={saveState.phase === 'saving'}
                  onClick={() => performNav(pendingNav)}
                >
                  {text.discard}
                </button>
              </div>
            </div>
          ) : null}

          {banner ? (
            <div className="nxf-banner" data-tone={banner.tone}>
              <span>
                {banner.message}
                {banner.code && banner.code !== banner.message ? (
                  <>
                    {' '}
                    <span className="nxf-code">({banner.code})</span>
                  </>
                ) : null}
              </span>
            </div>
          ) : null}

          {openFile ? (
            <div className="nxf-viewer">
              <div className="nxf-file-meta">
                <button
                  type="button"
                  className="nxf-btn nx-focusable"
                  onClick={() => requestNav({ kind: 'back' })}
                >
                  {text.back}
                </button>
                <span className="nxf-file-path" title={openFile.path}>
                  {openFile.path}
                </span>
                <div className="nxf-badges">
                  {isDirty ? (
                    <span className="nxf-badge" data-tone="warning">
                      {text.unsaved}
                    </span>
                  ) : null}
                  {openFile.largeWindow ? (
                    <span className="nxf-badge">{text.tooLargeSave}</span>
                  ) : openFile.descriptor.kind === 'binary' ? (
                    <span className="nxf-badge">{text.binary}</span>
                  ) : !canEditFile ? (
                    <span className="nxf-badge">
                      {openFile.descriptor.rawBytes > MAX_EDIT_BYTES
                        ? text.tooLargeSave
                        : !canSaveCap
                          ? text.noSaveCap
                          : text.readOnly}
                    </span>
                  ) : null}
                </div>
              </div>

              {saveState.phase === 'conflict' ? (
                <div className="nxf-banner" data-tone="warning">
                  <span>
                    {text.saveConflict}: <span className="nxf-code">{saveState.reason}</span> /{' '}
                    <span className="nxf-code">{saveState.diskState}</span>
                  </span>
                  <div className="nxf-banner-actions">
                    <button
                      type="button"
                      className="nxf-btn nx-focusable"
                      onClick={() => void openFilePath(openFile.path)}
                    >
                      {text.reload}
                    </button>
                    <button
                      type="button"
                      className="nxf-btn nx-focusable"
                      onClick={() => setSaveState({ phase: 'idle' })}
                    >
                      {text.dismiss}
                    </button>
                  </div>
                </div>
              ) : null}

              {saveState.phase === 'staged' ? (
                <div className="nxf-banner" data-tone="warning">
                  <span>
                    {saveState.sent}/{saveState.total}
                    {saveState.code ? (
                      <>
                        {' '}
                        <span className="nxf-code">({saveState.code})</span>
                      </>
                    ) : null}
                  </span>
                  <div className="nxf-banner-actions">
                    <button
                      type="button"
                      className="nxf-btn nx-focusable"
                      data-testid="next-files-abort"
                      onClick={() => void handleAbortStaged()}
                    >
                      {text.abort}
                    </button>
                  </div>
                </div>
              ) : null}

              {saveState.phase === 'unknown' ? (
                <div className="nxf-banner" data-tone="warning">
                  <span>
                    {saveState.detail}
                    {saveState.code ? (
                      <>
                        {' '}
                        <span className="nxf-code">({saveState.code})</span>
                      </>
                    ) : null}
                  </span>
                  <div className="nxf-banner-actions">
                    <button
                      type="button"
                      className="nxf-btn nx-focusable"
                      data-testid="next-files-check-status"
                      disabled={checkingStatus}
                      onClick={() => void handleCheckSaveStatus()}
                    >
                      {checkingStatus ? text.checking : text.checkStatus}
                    </button>
                    <button
                      type="button"
                      className="nxf-btn nx-focusable"
                      disabled={checkingStatus}
                      onClick={() => void openFilePath(openFile.path)}
                    >
                      {text.reload}
                    </button>
                  </div>
                </div>
              ) : null}

              {saveState.phase === 'saved' && !isDirty ? (
                <div className="nxf-banner" data-tone="ok">
                  <span>{text.saved}</span>
                </div>
              ) : null}

              {openFile.descriptor.kind === 'binary' && !openFile.largeWindow ? (
                <div className="nxf-empty">
                  {text.binary} · {openFile.descriptor.rawBytes} {text.bytesUnit}
                </div>
              ) : (
                <textarea
                  className="nxf-editor nx-scroll"
                  data-testid="next-files-editor"
                  value={openFile.draft}
                  readOnly={
                    Boolean(openFile.largeWindow) ||
                    !canEditFile ||
                    saveState.phase === 'unknown' ||
                    Boolean(pendingNav)
                  }
                  disabled={Boolean(pendingNav)}
                  spellCheck={false}
                  onChange={(event) => {
                    if (openFile.largeWindow) return
                    const value = event.target.value
                    setOpenFile((prev) => (prev ? { ...prev, draft: value } : prev))
                    if (saveState.phase === 'saved') setSaveState({ phase: 'idle' })
                  }}
                />
              )}

              <footer className="nxf-viewer-foot">
                <span className="nxf-code" data-testid="next-files-range">
                  {openFile.largeWindow
                    ? `${openFile.largeWindow.startOffset}–${openFile.largeWindow.endOffset} / ${openFile.descriptor.rawBytes} ${text.bytesUnit}`
                    : `${openFile.descriptor.rawBytes} ${text.bytesUnit}`}
                </span>
                <div className="nxf-foot-actions">
                  {openFile.largeWindow ? (
                    <>
                      <button
                        type="button"
                        className="nxf-btn nx-focusable"
                        data-testid="next-files-win-first"
                        disabled={
                          openFile.loadingMore ||
                          Boolean(pendingNav) ||
                          openFile.largeWindow.startOffset === 0
                        }
                        onClick={() => void handleTurnLargeWindow('first')}
                      >
                        {text.firstPage}
                      </button>
                      <button
                        type="button"
                        className="nxf-btn nx-focusable"
                        data-testid="next-files-win-prev"
                        disabled={
                          openFile.loadingMore ||
                          Boolean(pendingNav) ||
                          openFile.largeWindow.startOffset === 0
                        }
                        onClick={() => void handleTurnLargeWindow('prev')}
                      >
                        {text.prevPage}
                      </button>
                      <button
                        type="button"
                        className="nxf-btn nx-focusable"
                        data-testid="next-files-win-next"
                        disabled={
                          openFile.loadingMore ||
                          Boolean(pendingNav) ||
                          openFile.largeWindow.endOffset >= openFile.descriptor.rawBytes
                        }
                        onClick={() => void handleTurnLargeWindow('next')}
                      >
                        {openFile.loadingMore ? text.loading : text.nextPage}
                      </button>
                    </>
                  ) : openFile.nextOffset !== null && openFile.descriptor.kind !== 'binary' ? (
                    <button
                      type="button"
                      className="nxf-btn nx-focusable"
                      disabled={
                        openFile.loadingMore || openFile.loadingForEdit || Boolean(pendingNav)
                      }
                      onClick={() => void handleLoadMoreContent()}
                    >
                      {openFile.loadingMore ? text.loading : text.loadMore}
                    </button>
                  ) : null}
                  {fileEligibleForEdit && !openFile.editing ? (
                    <button
                      type="button"
                      className="nxf-btn nx-focusable"
                      data-testid="next-files-edit"
                      disabled={openFile.loadingForEdit || Boolean(pendingNav)}
                      onClick={() => void handleEnterEdit()}
                    >
                      {openFile.loadingForEdit ? text.loadingEdit : text.edit}
                    </button>
                  ) : null}
                  {canEditFile ? (
                    <button
                      type="button"
                      className="nxf-btn nxf-btn-primary nx-focusable"
                      data-testid="next-files-save"
                      disabled={!isDirty || saveLocked || Boolean(pendingNav)}
                      onClick={() => void handleSave()}
                    >
                      {saveState.phase === 'saving'
                        ? `${text.saving} ${saveState.sent}/${saveState.total}`
                        : text.save}
                    </button>
                  ) : null}
                </div>
              </footer>
            </div>
          ) : (
            <div className="nxf-body">
              <div className="nxf-controls">
                <form className="nxf-search-row" onSubmit={handleSearchSubmit}>
                  <input
                    className="nxf-input"
                    type="search"
                    data-testid="next-files-search"
                    value={searchDraft}
                    placeholder={text.searchPlaceholder}
                    disabled={!canBrowse}
                    onChange={(event) => setSearchDraft(event.target.value)}
                  />
                  {activeQuery ? (
                    <button
                      type="button"
                      className="nxf-btn nx-focusable"
                      onClick={() => {
                        cancelNav()
                        setSearchDraft('')
                        setActiveQuery(null)
                        if (ctx && canBrowse) {
                          void loadDir(ctx, sessionId, scopeGenRef.current, dirPath)
                        }
                      }}
                    >
                      {text.clear}
                    </button>
                  ) : (
                    <button
                      type="submit"
                      className="nxf-btn nx-focusable"
                      disabled={!canBrowse || searchLoading}
                    >
                      {text.search}
                    </button>
                  )}
                </form>

                {!activeQuery ? (
                  <div className="nxf-crumbs">
                    <button
                      type="button"
                      className="nxf-crumb nx-focusable"
                      disabled={!canBrowse || dirPath === ''}
                      onClick={() => {
                        if (ctx) void loadDir(ctx, sessionId, scopeGenRef.current, '')
                      }}
                    >
                      {text.root}
                    </button>
                    {pathSegments.map((seg, index) => {
                      const target = pathSegments.slice(0, index + 1).join('/')
                      return (
                        <span key={target}>
                          /
                          <button
                            type="button"
                            className="nxf-crumb nx-focusable"
                            onClick={() => {
                              if (ctx) void loadDir(ctx, sessionId, scopeGenRef.current, target)
                            }}
                          >
                            {seg}
                          </button>
                        </span>
                      )
                    })}
                  </div>
                ) : null}
              </div>

              <div className="nxf-list nx-scroll">
                {ctxLoading || fileLoading ? (
                  <div className="nxf-empty">{text.loading}</div>
                ) : activeQuery ? (
                  searchPage.entries.length === 0 &&
                  !searchPage.nextCursor &&
                  searchPage.pageNumber === 1 ? (
                    <div className="nxf-empty">
                      {searchLoading ? text.loading : text.emptySearch}
                    </div>
                  ) : (
                    <>
                      {searchPage.entries.map((entry, idx) =>
                        isTooLarge(entry) ? (
                          <div
                            key={`tl-${entry.itemId}-${idx}`}
                            className="nxf-row"
                            data-muted="true"
                          >
                            <span className="nxf-row-icon">!</span>
                            <span className="nxf-row-name">{text.itemTooLarge}</span>
                          </div>
                        ) : (
                          <button
                            key={entry.path}
                            type="button"
                            className="nxf-row nx-focusable"
                            onClick={() => requestNav({ kind: 'file', path: entry.path })}
                          >
                            <span className="nxf-row-icon">·</span>
                            <span className="nxf-row-name" title={entry.path}>
                              {entry.path}
                            </span>
                          </button>
                        )
                      )}
                      {searchPage.nextCursor ||
                      searchPage.pageNumber > 1 ||
                      searchPage.coverage !== 'complete' ? (
                        <div className="nxf-more">
                          <span>
                            {searchPage.coverage === 'limited'
                              ? text.limited
                              : searchPage.coverage === 'partial'
                                ? text.partial
                                : ''}
                            {searchPage.pageNumber > 1 || searchPage.nextCursor
                              ? `${searchPage.coverage !== 'complete' ? ' · ' : ''}${text.pageBadge(searchPage.pageNumber)}`
                              : ''}
                          </span>
                          {searchPage.pageNumber > 1 ? (
                            <button
                              type="button"
                              className="nxf-btn nx-focusable"
                              disabled={searchLoading}
                              onClick={() => {
                                if (ctx) {
                                  void loadSearch(ctx, sessionId, scopeGenRef.current, activeQuery)
                                }
                              }}
                            >
                              {text.firstPage}
                            </button>
                          ) : null}
                          {searchPage.prevCursors.length > 0 ? (
                            <button
                              type="button"
                              className="nxf-btn nx-focusable"
                              disabled={searchLoading}
                              onClick={() => {
                                if (ctx) {
                                  const prevCursor =
                                    searchPage.prevCursors[searchPage.prevCursors.length - 1]
                                  void loadSearch(
                                    ctx,
                                    sessionId,
                                    scopeGenRef.current,
                                    activeQuery,
                                    {
                                      cursor: prevCursor,
                                      prevCursors: searchPage.prevCursors.slice(0, -1),
                                      pageNumber: Math.max(1, searchPage.pageNumber - 1),
                                      expectedRevision: searchPage.revision
                                    }
                                  )
                                }
                              }}
                            >
                              {text.prevPage}
                            </button>
                          ) : null}
                          {searchPage.nextCursor ? (
                            <button
                              type="button"
                              className="nxf-btn nx-focusable"
                              disabled={searchLoading}
                              onClick={() => {
                                if (ctx && searchPage.nextCursor) {
                                  void loadSearch(
                                    ctx,
                                    sessionId,
                                    scopeGenRef.current,
                                    activeQuery,
                                    {
                                      cursor: searchPage.nextCursor,
                                      prevCursors: [
                                        ...searchPage.prevCursors,
                                        searchPage.currentCursor
                                      ],
                                      pageNumber: searchPage.pageNumber + 1,
                                      expectedRevision: searchPage.revision
                                    }
                                  )
                                }
                              }}
                            >
                              {searchLoading ? text.loading : text.loadMore}
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                    </>
                  )
                ) : (
                  <>
                    {dirPath ? (
                      <button
                        type="button"
                        className="nxf-row nx-focusable"
                        onClick={() => {
                          if (ctx) {
                            void loadDir(ctx, sessionId, scopeGenRef.current, parentPath(dirPath))
                          }
                        }}
                      >
                        <span className="nxf-row-icon">↑</span>
                        <span className="nxf-row-name">..</span>
                      </button>
                    ) : null}
                    {dirPage.entries.length === 0 ? (
                      <div className="nxf-empty">{dirLoading ? text.loading : text.emptyDir}</div>
                    ) : (
                      dirPage.entries.map((entry, idx) => {
                        if (isTooLarge(entry)) {
                          return (
                            <div
                              key={`tl-${entry.itemId}-${idx}`}
                              className="nxf-row"
                              data-muted="true"
                            >
                              <span className="nxf-row-icon">!</span>
                              <span className="nxf-row-name">{text.itemTooLarge}</span>
                            </div>
                          )
                        }
                        const isDir = entry.kind === 'dir'
                        const isFile = entry.kind === 'file'
                        const fullPath = joinPath(dirPath, entry.name)
                        return (
                          <button
                            key={fullPath}
                            type="button"
                            className="nxf-row nx-focusable"
                            data-muted={!isDir && !isFile}
                            disabled={!isDir && !isFile}
                            onClick={() => {
                              if (isDir && ctx) {
                                void loadDir(ctx, sessionId, scopeGenRef.current, fullPath)
                              } else if (isFile) {
                                requestNav({ kind: 'file', path: fullPath })
                              }
                            }}
                          >
                            <span className="nxf-row-icon">{isDir ? '▸' : isFile ? '·' : '↗'}</span>
                            <span className="nxf-row-name" title={fullPath}>
                              {entry.name}
                            </span>
                            {!isDir && !isFile ? (
                              <span className="nxf-row-meta">{entry.kind}</span>
                            ) : null}
                          </button>
                        )
                      })
                    )}
                    {dirPage.nextCursor ||
                    dirPage.pageNumber > 1 ||
                    dirPage.coverage !== 'complete' ? (
                      <div className="nxf-more">
                        <span title={dirPage.limitedReason}>
                          {dirPage.coverage === 'limited'
                            ? text.limited
                            : dirPage.coverage === 'partial'
                              ? text.partial
                              : ''}
                          {dirPage.pageNumber > 1 || dirPage.nextCursor
                            ? `${dirPage.coverage !== 'complete' ? ' · ' : ''}${text.pageBadge(dirPage.pageNumber)}`
                            : ''}
                        </span>
                        {dirPage.pageNumber > 1 ? (
                          <button
                            type="button"
                            className="nxf-btn nx-focusable"
                            disabled={dirLoading}
                            onClick={() => {
                              if (ctx) {
                                void loadDir(ctx, sessionId, scopeGenRef.current, dirPath)
                              }
                            }}
                          >
                            {text.firstPage}
                          </button>
                        ) : null}
                        {dirPage.prevCursors.length > 0 ? (
                          <button
                            type="button"
                            className="nxf-btn nx-focusable"
                            disabled={dirLoading}
                            onClick={() => {
                              if (ctx) {
                                const prevCursor =
                                  dirPage.prevCursors[dirPage.prevCursors.length - 1]
                                void loadDir(ctx, sessionId, scopeGenRef.current, dirPath, {
                                  cursor: prevCursor,
                                  prevCursors: dirPage.prevCursors.slice(0, -1),
                                  pageNumber: Math.max(1, dirPage.pageNumber - 1),
                                  expectedRevision: dirPage.revision
                                })
                              }
                            }}
                          >
                            {text.prevPage}
                          </button>
                        ) : null}
                        {dirPage.nextCursor ? (
                          <button
                            type="button"
                            className="nxf-btn nx-focusable"
                            disabled={dirLoading}
                            onClick={() => {
                              if (ctx && dirPage.nextCursor) {
                                void loadDir(ctx, sessionId, scopeGenRef.current, dirPath, {
                                  cursor: dirPage.nextCursor,
                                  prevCursors: [...dirPage.prevCursors, dirPage.currentCursor],
                                  pageNumber: dirPage.pageNumber + 1,
                                  expectedRevision: dirPage.revision
                                })
                              }
                            }}
                          >
                            {dirLoading ? text.loading : text.loadMore}
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  )
}
