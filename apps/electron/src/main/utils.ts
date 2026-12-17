import type { WebContents } from 'electron'

export function clampInteger(
  value: number | undefined,
  minValue: number,
  maxValue: number,
  defaultValue: number
): number {
  if (!Number.isFinite(value)) return defaultValue
  const rounded = Math.floor(value as number)
  if (rounded < minValue) return minValue
  if (rounded > maxValue) return maxValue
  return rounded
}

export function formatUnknownError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export type WebContentsSendResult =
  | { readonly status: 'sent' }
  | { readonly status: 'disposed' }
  | { readonly status: 'failed'; readonly error: unknown }

const DISPOSED_WEB_CONTENTS_ERROR =
  /object has been destroyed|render frame was disposed|(?:webframemain|webcontents).*(?:disposed|destroyed|accessed)|(?:disposed|destroyed).*webframemain/i

export function isWebContentsUnavailable(sender: WebContents): boolean {
  try {
    return sender.isDestroyed()
  } catch {
    return true
  }
}

function isMainFrameDestroyed(sender: WebContents): boolean {
  try {
    const mainFrame = (sender as { mainFrame?: { isDestroyed?: () => boolean } | null }).mainFrame
    return mainFrame?.isDestroyed?.() === true
  } catch {
    return true
  }
}

function isDisposedWebContentsError(sender: WebContents, error: unknown): boolean {
  if (isWebContentsUnavailable(sender) || isMainFrameDestroyed(sender)) {
    return true
  }
  return DISPOSED_WEB_CONTENTS_ERROR.test(formatUnknownError(error))
}

export function sendToWebContents(
  sender: WebContents,
  channel: string,
  payload: unknown
): WebContentsSendResult {
  if (isWebContentsUnavailable(sender)) {
    return { status: 'disposed' }
  }
  try {
    sender.send(channel, payload)
    return { status: 'sent' }
  } catch (error) {
    if (isDisposedWebContentsError(sender, error)) {
      return { status: 'disposed' }
    }
    return { status: 'failed', error }
  }
}

export function removeWebContentsListener(
  sender: WebContents,
  event: string,
  listener: (...args: never[]) => void
): void {
  const emitter = sender as unknown as {
    off?: (name: string, fn: (...args: never[]) => void) => void
    removeListener?: (name: string, fn: (...args: never[]) => void) => void
  }
  try {
    if (typeof emitter.off === 'function') {
      emitter.off(event, listener)
    } else if (typeof emitter.removeListener === 'function') {
      emitter.removeListener(event, listener)
    }
  } catch {}
}

export function normalizeExternalHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }

  const trimmed = value.trim()
  if (!trimmed) {
    return null
  }

  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return null
    }
    return url.toString()
  } catch {
    return null
  }
}
