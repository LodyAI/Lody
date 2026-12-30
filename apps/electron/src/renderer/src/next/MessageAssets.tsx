import { useEffect, useId, useRef, useState } from 'react'
import {
  assetsApi,
  decodeVerifiedUtf8,
  formatAssetSize,
  isImagePixelBudgetSafe,
  loadAssetBytes,
  type AssetItem,
  type AssetUnreadableReason,
  type AssetsCall
} from './assets-api'
import './assets.css'
import type { Row } from './client'
import { asMessageDetail, errorMessage } from './helpers'
import type { Copy } from './i18n'

interface MessageAssetsProps {
  client: { assets: AssetsCall }
  sessionId: string
  row: Row
  copy: Copy
}

interface PreviewState {
  assetId: string
  index: number
  kind: 'image' | 'text'
  name: string
  mimeType: string | null
  loading: boolean
  loadedBytes: number
  totalBytes: number
  objectUrl: string | null
  text: string | null
  error: string | null
}

// Keep at most one active decoded image/preview across all messages in a window
// so accumulated image bitmaps cannot exceed the 128 MB renderer budget.
let activePreviewTeardown: (() => void) | null = null

function claimPreviewSlot(teardown: () => void) {
  if (activePreviewTeardown && activePreviewTeardown !== teardown) {
    activePreviewTeardown()
  }
  activePreviewTeardown = teardown
}

function releasePreviewSlot(teardown: () => void) {
  if (activePreviewTeardown === teardown) {
    activePreviewTeardown = null
  }
}

function getLabels(copy: Copy) {
  const isZh = copy.roleUser === '你'
  if (isZh) {
    return {
      toggle: '附件',
      hide: '收起附件',
      loading: '正在加载附件列表…',
      loadingPreview: '正在加载预览…',
      empty: '无附件',
      preview: '预览',
      closePreview: '关闭预览',
      cancel: '取消',
      retry: '重试',
      reload: '重新加载',
      image: '图片',
      text: '文本',
      file: '文件',
      unnamed: '未命名附件',
      stale: '消息已更新，请重新加载附件。',
      unauthorized: '无权读取此附件。',
      closed: '连接已断开。',
      busy: '读取正忙，请稍后重试。',
      unsupported: '当前附件不支持预览或超出大小/像素上限。',
      unconfirmed: '附件校验未通过或结果未确认，请重新加载。',
      tooLarge: '文件或图片尺寸超出预览上限。',
      unsupportedType: '当前类型不支持安全预览。',
      failed: '无法读取附件。',
      reasons: {
        unsupported_remote: '远程附件暂不支持预览',
        cross_session: '跨会话引用已拒绝',
        unauthorized_source: '来源未授权',
        symlink_rejected: '已拒绝符号链接',
        missing: '本地文件不存在',
        too_large: '超出预览大小上限',
        unsupported_type: '不支持安全预览的类型',
        invalid_metadata: '附件元数据无效'
      } satisfies Record<AssetUnreadableReason, string>
    }
  }
  return {
    toggle: 'Attachments',
    hide: 'Hide attachments',
    loading: 'Loading attachments…',
    loadingPreview: 'Loading preview…',
    empty: 'No attachments',
    preview: 'Preview',
    closePreview: 'Close preview',
    cancel: 'Cancel',
    retry: 'Retry',
    reload: 'Reload',
    image: 'Image',
    text: 'Text',
    file: 'File',
    unnamed: 'Untitled attachment',
    stale: 'Message changed. Reload attachments to view the latest version.',
    unauthorized: 'Not authorized to read this attachment.',
    closed: 'Connection closed.',
    busy: 'Too many concurrent reads. Try again.',
    unsupported: 'This attachment is unsupported or exceeds size/pixel limits.',
    unconfirmed: 'Attachment verification failed or was unconfirmed. Reload and try again.',
    tooLarge: 'File or decoded image exceeds the preview limit.',
    unsupportedType: 'This file type cannot be previewed safely.',
    failed: 'Could not read attachment.',
    reasons: {
      unsupported_remote: 'Remote attachment unavailable',
      cross_session: 'Cross-session reference rejected',
      unauthorized_source: 'Unauthorized source',
      symlink_rejected: 'Symlink rejected',
      missing: 'File missing',
      too_large: 'Exceeds preview limit',
      unsupported_type: 'Unsupported file type',
      invalid_metadata: 'Invalid metadata'
    } satisfies Record<AssetUnreadableReason, string>
  }
}

function describeError(
  reason: unknown,
  labels: ReturnType<typeof getLabels>
): { message: string; stale: boolean; revokeList: boolean } {
  const code = errorMessage(reason)
  switch (code) {
    case 'stale':
      return { message: labels.stale, stale: true, revokeList: true }
    case 'unauthorized':
      return { message: labels.unauthorized, stale: false, revokeList: true }
    case 'closed':
      return { message: labels.closed, stale: false, revokeList: true }
    case 'busy':
      return { message: labels.busy, stale: false, revokeList: false }
    case 'unsupported':
      return { message: labels.unsupported, stale: false, revokeList: false }
    case 'unconfirmed':
      return { message: labels.unconfirmed, stale: false, revokeList: false }
    case 'too_large':
      return { message: labels.tooLarge, stale: false, revokeList: false }
    case 'unsupported_type':
      return { message: labels.unsupportedType, stale: false, revokeList: false }
    default:
      return { message: labels.failed, stale: false, revokeList: false }
  }
}

/**
 * Click-to-open, bounded local attachment preview for an authorized stored message.
 * Loads metadata only when expanded, streams at most one preview per window, and
 * immediately revokes `ObjectURL`s on close, row change, revocation, or unmount.
 */
export function MessageAssets({ client, sessionId, row, copy }: MessageAssetsProps) {
  const panelId = useId()
  const detail = asMessageDetail(row)
  const labels = getLabels(copy)
  const rowKey = `${sessionId}\0${row.id}\0${row.version}`

  const [expanded, setExpanded] = useState(false)
  const [listLoading, setListLoading] = useState(false)
  const [items, setItems] = useState<AssetItem[] | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const [listStale, setListStale] = useState(false)
  const [preview, setPreview] = useState<PreviewState | null>(null)

  const mountedRef = useRef(true)
  const activeKeyRef = useRef(rowKey)
  const listEpochRef = useRef(0)
  const previewEpochRef = useRef(0)
  const objectUrlRef = useRef<string | null>(null)

  const revokeUrl = () => {
    const url = objectUrlRef.current
    if (url) {
      objectUrlRef.current = null
      URL.revokeObjectURL(url)
    }
  }

  const teardownRef = useRef<() => void>(() => {})
  teardownRef.current = () => {
    previewEpochRef.current += 1
    revokeUrl()
    if (mountedRef.current) setPreview(null)
  }

  const clearPreview = () => {
    previewEpochRef.current += 1
    revokeUrl()
    releasePreviewSlot(teardownRef.current)
    setPreview(null)
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      listEpochRef.current += 1
      previewEpochRef.current += 1
      revokeUrl()
      releasePreviewSlot(teardownRef.current)
    }
  }, [])

  // Reset and revoke any active ObjectURL immediately when message identity/version changes.
  useEffect(() => {
    if (activeKeyRef.current !== rowKey) {
      activeKeyRef.current = rowKey
      listEpochRef.current += 1
      previewEpochRef.current += 1
      revokeUrl()
      releasePreviewSlot(teardownRef.current)
      setExpanded(false)
      setListLoading(false)
      setItems(null)
      setListError(null)
      setListStale(false)
      setPreview(null)
    }
  }, [rowKey])

  if (!detail) return null

  const loadList = async () => {
    const reqEpoch = ++listEpochRef.current
    const reqKey = rowKey
    setExpanded(true)
    setListLoading(true)
    setListError(null)
    setListStale(false)
    try {
      const response = await assetsApi(client.assets).list(sessionId, row.id, row.version)
      if (
        !mountedRef.current ||
        listEpochRef.current !== reqEpoch ||
        activeKeyRef.current !== reqKey
      ) {
        return
      }
      setItems(response.items)
    } catch (reason) {
      if (
        !mountedRef.current ||
        listEpochRef.current !== reqEpoch ||
        activeKeyRef.current !== reqKey
      ) {
        return
      }
      const info = describeError(reason, labels)
      if (info.revokeList) {
        clearPreview()
        setItems(null)
      }
      setListError(info.message)
      setListStale(info.stale)
    } finally {
      if (
        mountedRef.current &&
        listEpochRef.current === reqEpoch &&
        activeKeyRef.current === reqKey
      ) {
        setListLoading(false)
      }
    }
  }

  const handleToggle = () => {
    if (expanded) {
      listEpochRef.current += 1
      clearPreview()
      setExpanded(false)
      setListLoading(false)
      setItems(null)
      setListError(null)
      setListStale(false)
      return
    }
    void loadList()
  }

  const openPreview = async (item: AssetItem) => {
    if (!item.readable || item.kind === 'file') return
    if (preview?.assetId === item.assetId && preview.index === item.index) {
      clearPreview()
      return
    }
    revokeUrl()
    claimPreviewSlot(teardownRef.current)
    const reqEpoch = ++previewEpochRef.current
    const reqKey = rowKey
    const isStale = () =>
      !mountedRef.current || previewEpochRef.current !== reqEpoch || activeKeyRef.current !== reqKey
    const name = item.name || labels.unnamed

    setPreview({
      assetId: item.assetId,
      index: item.index,
      kind: item.kind,
      name,
      mimeType: item.mimeType,
      loading: true,
      loadedBytes: 0,
      totalBytes: item.sizeBytes ?? 0,
      objectUrl: null,
      text: null,
      error: null
    })

    try {
      const loaded = await loadAssetBytes(
        assetsApi(client.assets),
        {
          sessionId,
          id: row.id,
          version: row.version,
          assetId: item.assetId,
          index: item.index,
          expectedKind: item.kind
        },
        {
          isCancelled: isStale,
          onProgress: (loadedBytes, totalBytes) => {
            if (isStale()) return
            setPreview((prev) =>
              prev && prev.assetId === item.assetId ? { ...prev, loadedBytes, totalBytes } : prev
            )
          }
        }
      )
      if (!loaded || isStale()) return

      if (loaded.kind === 'image') {
        const blob = new Blob([loaded.bytes.buffer as ArrayBuffer], { type: loaded.mimeType })
        const url = URL.createObjectURL(blob)
        if (isStale()) {
          URL.revokeObjectURL(url)
          return
        }
        objectUrlRef.current = url
        setPreview({
          assetId: item.assetId,
          index: item.index,
          kind: 'image',
          name,
          mimeType: loaded.mimeType,
          loading: false,
          loadedBytes: loaded.bytes.byteLength,
          totalBytes: loaded.bytes.byteLength,
          objectUrl: url,
          text: null,
          error: null
        })
      } else {
        const text = decodeVerifiedUtf8(loaded.bytes)
        if (isStale()) return
        setPreview({
          assetId: item.assetId,
          index: item.index,
          kind: 'text',
          name,
          mimeType: loaded.mimeType,
          loading: false,
          loadedBytes: loaded.bytes.byteLength,
          totalBytes: loaded.bytes.byteLength,
          objectUrl: null,
          text,
          error: null
        })
      }
    } catch (reason) {
      if (isStale()) return
      revokeUrl()
      const info = describeError(reason, labels)
      if (info.revokeList) {
        setItems(null)
        setListError(info.message)
        setListStale(info.stale)
        releasePreviewSlot(teardownRef.current)
        setPreview(null)
        return
      }
      setPreview((prev) =>
        prev && prev.assetId === item.assetId
          ? { ...prev, loading: false, objectUrl: null, text: null, error: info.message }
          : prev
      )
    }
  }

  return (
    <div className="nx-asset-root">
      <button
        type="button"
        className="nx-asset-toggle nx-focusable"
        data-testid="next-assets-toggle"
        aria-expanded={expanded}
        aria-controls={expanded ? panelId : undefined}
        onClick={handleToggle}
      >
        {expanded ? labels.hide : labels.toggle}
      </button>

      {expanded ? (
        <section
          id={panelId}
          className="nx-asset-panel"
          data-testid="next-assets-panel"
          aria-live="polite"
        >
          {listError ? (
            <div className="nx-asset-error" data-testid="next-assets-error">
              <span>{listError}</span>
              <button
                type="button"
                className="nx-btn-ghost nx-focusable"
                disabled={listLoading}
                onClick={() => void loadList()}
              >
                {listStale ? labels.reload : labels.retry}
              </button>
            </div>
          ) : null}

          {listLoading && !items ? (
            <div className="nx-asset-empty">{labels.loading}</div>
          ) : items && items.length === 0 ? (
            <div className="nx-asset-empty" data-testid="next-assets-empty">
              {labels.empty}
            </div>
          ) : items ? (
            <ul className="nx-asset-list" data-testid="next-assets-list">
              {items.map((item) => {
                const isOpen = preview?.assetId === item.assetId && preview.index === item.index
                const kindLabel =
                  item.kind === 'image'
                    ? labels.image
                    : item.kind === 'text'
                      ? labels.text
                      : labels.file
                return (
                  <li
                    key={`${item.assetId}:${item.index}`}
                    className="nx-asset-row"
                    data-testid="next-assets-item"
                    data-kind={item.kind}
                    data-readable={String(item.readable)}
                  >
                    <div className="nx-asset-info">
                      <span className="nx-asset-badge">{kindLabel}</span>
                      <span className="nx-asset-name">{item.name || labels.unnamed}</span>
                      {item.sizeBytes !== null ? (
                        <span className="nx-asset-meta">{formatAssetSize(item.sizeBytes)}</span>
                      ) : null}
                      {!item.readable && item.reason ? (
                        <span className="nx-asset-reason">{labels.reasons[item.reason]}</span>
                      ) : null}
                    </div>
                    {item.readable && item.kind !== 'file' ? (
                      <button
                        type="button"
                        className="nx-btn-ghost nx-focusable"
                        data-testid="next-assets-preview-btn"
                        onClick={() => void openPreview(item)}
                      >
                        {isOpen ? labels.closePreview : labels.preview}
                      </button>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          ) : null}

          {preview ? (
            <div className="nx-asset-preview" data-testid="next-assets-preview">
              <div className="nx-asset-preview-head">
                <span className="nx-asset-name">{preview.name}</span>
                <button
                  type="button"
                  className="nx-btn-ghost nx-focusable"
                  data-testid="next-assets-preview-close"
                  onClick={clearPreview}
                >
                  {preview.loading ? labels.cancel : labels.closePreview}
                </button>
              </div>
              {preview.loading ? (
                <div className="nx-asset-empty">
                  {labels.loadingPreview}{' '}
                  {preview.totalBytes > 0
                    ? `${formatAssetSize(preview.loadedBytes)} / ${formatAssetSize(preview.totalBytes)}`
                    : ''}
                </div>
              ) : preview.error ? (
                <div className="nx-asset-error" data-testid="next-assets-preview-error">
                  <span>{preview.error}</span>
                </div>
              ) : preview.kind === 'image' && preview.objectUrl ? (
                <img
                  className="nx-asset-image"
                  data-testid="next-assets-image"
                  src={preview.objectUrl}
                  alt={preview.name}
                  decoding="async"
                  referrerPolicy="no-referrer"
                  onLoad={(event) => {
                    const img = event.currentTarget
                    if (!isImagePixelBudgetSafe(img.naturalWidth, img.naturalHeight)) {
                      revokeUrl()
                      releasePreviewSlot(teardownRef.current)
                      setPreview((prev) =>
                        prev && prev.assetId === preview.assetId && prev.index === preview.index
                          ? { ...prev, objectUrl: null, error: labels.tooLarge }
                          : prev
                      )
                    }
                  }}
                  onError={() => {
                    revokeUrl()
                    releasePreviewSlot(teardownRef.current)
                    setPreview((prev) =>
                      prev && prev.assetId === preview.assetId && prev.index === preview.index
                        ? { ...prev, objectUrl: null, error: labels.failed }
                        : prev
                    )
                  }}
                />
              ) : preview.kind === 'text' && preview.text !== null ? (
                <pre className="nx-asset-text" data-testid="next-assets-text">
                  {preview.text}
                </pre>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  )
}
