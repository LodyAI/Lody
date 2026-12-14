import { parseBrowserAddress } from '@lody/shared/browser-url'

export const PUBLIC_BROWSER_PARTITION = 'persist:lody-public-browser'

const ALLOWED_PUBLIC_BROWSER_PERMISSIONS = new Set<string>([
  'clipboard-sanitized-write',
  'fullscreen'
])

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

export function isPublicWebDestination(rawUrl: string): boolean {
  try {
    return parseBrowserAddress(rawUrl).engine === 'public-web'
  } catch {
    return false
  }
}

export function isPopupNavigationAllowed(rawUrl: string): boolean {
  const trimmed = rawUrl.trim().toLowerCase()
  if (trimmed === '' || trimmed === 'about:blank') return true
  return isPublicWebDestination(rawUrl)
}

const POPUP_FEATURE_PATTERN = /\b(?:width|height|left|top|popup)\s*=/i

export function shouldAllowPublicBrowserPopup(details: {
  url: string
  disposition: string
  features?: string
}): boolean {
  if (!isPopupNavigationAllowed(details.url)) return false
  if (details.disposition === 'new-window') return true
  if (details.features && POPUP_FEATURE_PATTERN.test(details.features)) return true
  return false
}
