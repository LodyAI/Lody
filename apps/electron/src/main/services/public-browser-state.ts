import { parseBrowserAddress } from '@lody/shared/browser-url'
import type {
  ElectronPublicBrowserBounds,
  ElectronPublicBrowserState
} from '@lody/shared/electron-ipc'

export const PUBLIC_BROWSER_PARTITION = 'persist:lody-public-browser'

export type PublicWebUrl = string & { readonly __brand: 'PublicWebUrl' }

export type PublicBrowserObservation = {
  committedUrl?: string
  committedTitle?: string
  canGoBack: boolean
  canGoForward: boolean
}

type ElectronNavigationError = {
  code?: unknown
  errno?: unknown
}

const ALLOWED_PUBLIC_BROWSER_PERMISSIONS = new Set<string>([
  'clipboard-sanitized-write',
  'fullscreen'
])

const POPUP_FEATURE_PATTERN = /\b(?:width|height|left|top|popup)\s*=/i

export const isNavigationAbortError = (error: unknown): boolean => {
  if (typeof error !== 'object' || error === null) return false
  const candidate = error as ElectronNavigationError
  return candidate.code === 'ERR_ABORTED' || candidate.code === -3 || candidate.errno === -3
}

export const mergePublicBrowserState = (
  previous: ElectronPublicBrowserState,
  observation: PublicBrowserObservation,
  patch: Partial<ElectronPublicBrowserState> = {}
): ElectronPublicBrowserState => ({
  ...previous,
  url: patch.url ?? previous.url ?? observation.committedUrl,
  title: patch.title ?? previous.title ?? observation.committedTitle,
  canGoBack: observation.canGoBack,
  canGoForward: observation.canGoForward,
  ...patch
})

export function parsePublicWebUrl(rawUrl: string): PublicWebUrl | null {
  try {
    const parsed = parseBrowserAddress(rawUrl)
    return parsed.engine === 'public-web' ? (parsed.logicalUrl as PublicWebUrl) : null
  } catch {
    return null
  }
}

export function assertPublicWebUrl(rawUrl: string): PublicWebUrl {
  const url = parsePublicWebUrl(rawUrl)
  if (!url) {
    throw new Error('Public browser only accepts public HTTP(S) destinations.')
  }
  return url
}

export function sanitizePublicBrowserUserAgent(rawUserAgent: string): string {
  const cleaned = rawUserAgent
    .replace(/\s+Electron\/[^\s]+/gi, '')
    .replace(/\s+Lody(?:OSS|Nightly|Desktop)?\/[^\s]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  return cleaned || rawUserAgent
}

export function isAllowedPublicBrowserPermission(permission: string): boolean {
  return ALLOWED_PUBLIC_BROWSER_PERMISSIONS.has(permission)
}

export function isPopupNavigationAllowed(rawUrl: string): boolean {
  const trimmed = rawUrl.trim().toLowerCase()
  return trimmed === '' || trimmed === 'about:blank' || parsePublicWebUrl(rawUrl) !== null
}

export function shouldAllowPublicBrowserPopup(details: {
  url: string
  disposition: string
  features?: string
}): boolean {
  if (!isPopupNavigationAllowed(details.url)) return false
  if (details.disposition === 'new-window') return true
  return Boolean(details.features && POPUP_FEATURE_PATTERN.test(details.features))
}

export function normalizePublicBrowserBounds(
  contentSize: readonly [number, number],
  bounds: ElectronPublicBrowserBounds,
  zoomFactor = 1
): { x: number; y: number; width: number; height: number } {
  const contentWidth = Math.max(0, Math.floor(contentSize[0]))
  const contentHeight = Math.max(0, Math.floor(contentSize[1]))
  if (contentWidth < 1 || contentHeight < 1) {
    throw new Error('Host window content area is empty.')
  }
  const scale = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1
  const scaledLeft = bounds.x * scale
  const scaledTop = bounds.y * scale
  const scaledRight = (bounds.x + bounds.width) * scale
  const scaledBottom = (bounds.y + bounds.height) * scale
  if (
    !Number.isFinite(scaledLeft) ||
    !Number.isFinite(scaledTop) ||
    !Number.isFinite(scaledRight) ||
    !Number.isFinite(scaledBottom)
  ) {
    throw new Error('Public browser bounds are invalid.')
  }
  if (
    scaledRight <= 0 ||
    scaledBottom <= 0 ||
    scaledLeft >= contentWidth ||
    scaledTop >= contentHeight
  ) {
    throw new Error('Public browser bounds are outside the host window content area.')
  }
  const left = Math.max(0, Math.min(contentWidth - 1, Math.round(scaledLeft)))
  const top = Math.max(0, Math.min(contentHeight - 1, Math.round(scaledTop)))
  const right = Math.max(left + 1, Math.min(contentWidth, Math.round(scaledRight)))
  const bottom = Math.max(top + 1, Math.min(contentHeight, Math.round(scaledBottom)))
  return {
    x: left,
    y: top,
    width: right - left,
    height: bottom - top
  }
}
