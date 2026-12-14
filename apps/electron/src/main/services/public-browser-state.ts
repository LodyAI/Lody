import { parseBrowserAddress } from '@lody/shared/browser-url'
import type { ElectronPublicBrowserState } from '@lody/shared/electron-ipc'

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

export type PublicBrowserReloadSnapshot = {
  readonly navigationSequence: number
  readonly committedUrl: string
}

export function shouldReloadAfterAsyncSessionOp(
  snapshot: PublicBrowserReloadSnapshot,
  current: PublicBrowserReloadSnapshot
): boolean {
  return (
    current.navigationSequence === snapshot.navigationSequence &&
    current.committedUrl === snapshot.committedUrl
  )
}
