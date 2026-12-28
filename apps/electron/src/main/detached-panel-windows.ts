import {
  screen,
  type BrowserWindow,
  type HandlerDetails,
  type WindowOpenHandlerResponse
} from 'electron'
import { randomUUID } from 'node:crypto'
import { STATIC_HTML_PREVIEW_URL } from '@lody/shared/local-file-preview'
import type {
  DetachedPanelWindowAction,
  DetachedPanelWindowOptions
} from '@lody/shared/electron-ipc'
import { computeDetachedBounds, createCompanionPreparationStore } from './companion-window-policy'
import { createCompanionWindowResponse, type CompanionWindowHandle } from './companion-windows'
import { focusMainWindow } from './window'
import { windowShortcuts } from './window-shortcuts'
import { isAppQuitting } from './window-state'

const DETACHED_PANEL_NAME_PREFIX = 'lody-detached-panel-'
const MAX_DETACHED_WINDOWS_PER_OWNER = 12
const PREPARATION_TTL_MS = 5_000
const REVEAL_DEADLINE_MS = 2_000

const detachedWindows = new Map<string, CompanionWindowHandle>()

function countOwnerDetachedWindows(owner: BrowserWindow): number {
  let count = 0
  for (const record of detachedWindows.values()) {
    if (record.owner === owner && !record.window.isDestroyed()) count += 1
  }
  return count
}

const preparations = createCompanionPreparationStore<BrowserWindow, DetachedPanelWindowOptions>({
  prefix: DETACHED_PANEL_NAME_PREFIX,
  ttlMs: PREPARATION_TTL_MS,
  maxPerOwner: MAX_DETACHED_WINDOWS_PER_OWNER,
  now: () => performance.now(),
  isOwnerAlive: (owner) => !owner.isDestroyed() && !isAppQuitting(),
  countActiveForOwner: countOwnerDetachedWindows,
  generateId: () => randomUUID()
})

export function prepareDetachedPanelWindow(
  owner: BrowserWindow,
  options: DetachedPanelWindowOptions
): string | null {
  return preparations.prepare(owner, options)
}

export function allowDetachedPanelWindow(
  owner: BrowserWindow,
  details: HandlerDetails
): WindowOpenHandlerResponse | undefined {
  if (details.url !== 'about:blank' || !preparations.matchesPrefix(details.frameName)) {
    return undefined
  }
  const preparation = preparations.consume(owner, details.frameName)
  if (!preparation) return { action: 'deny' }

  const ownerBounds = owner.getBounds()
  const referencePoint =
    preparation.payload.screenX !== undefined && preparation.payload.screenY !== undefined
      ? { x: Math.round(preparation.payload.screenX), y: Math.round(preparation.payload.screenY) }
      : {
          x: Math.round(ownerBounds.x + ownerBounds.width / 2),
          y: Math.round(ownerBounds.y + ownerBounds.height / 2)
        }
  const bounds = computeDetachedBounds(
    ownerBounds,
    screen.getDisplayNearestPoint(referencePoint).workArea,
    preparation.payload
  )

  return createCompanionWindowResponse({
    owner,
    name: preparation.name,
    openedAt: preparation.createdAt,
    outlivesOpener: false,
    revealDeadlineMs: REVEAL_DEADLINE_MS,
    overrideBrowserWindowOptions: {
      ...bounds,
      title: preparation.payload.title ?? 'Lody'
    },
    allowFrameNavigation: ({ isMainFrame, url, frame }) =>
      !isMainFrame &&
      url === STATIC_HTML_PREVIEW_URL &&
      (!frame?.url || frame.url === 'about:blank'),
    onCreated: (handle) => {
      detachedWindows.set(handle.name, handle)
      if (preparation.payload.shortcutPassthrough) {
        windowShortcuts.markPassthroughWindow(handle.window)
      }
    },
    onRevealTimeout: (handle) => {
      if (handle.owner.isDestroyed()) return
      handle.reveal()
      focusMainWindow(handle.window)
    },
    onOwnerLoss: (handle) => {
      preparations.clearOwner(handle.owner)
      if (detachedWindows.get(handle.name) === handle) detachedWindows.delete(handle.name)
      if (!handle.window.isDestroyed()) handle.window.destroy()
    },
    onClosed: (handle) => {
      if (detachedWindows.get(handle.name) === handle) detachedWindows.delete(handle.name)
    }
  })
}

export function updateDetachedPanelWindow(
  owner: BrowserWindow,
  name: string,
  action: DetachedPanelWindowAction
): boolean {
  const record = detachedWindows.get(name)
  if (!record || record.owner !== owner || record.window.isDestroyed()) {
    throw new Error('Unknown detached panel window')
  }
  switch (action.type) {
    case 'show':
      record.reveal()
      focusMainWindow(record.window)
      return record.window.isAlwaysOnTop()
    case 'pin':
      record.window.setAlwaysOnTop(action.pinned)
      return record.window.isAlwaysOnTop()
  }
}

export function getDetachedPanelWindow(owner: BrowserWindow, name: string): BrowserWindow | null {
  const record = detachedWindows.get(name)
  if (!record || record.owner !== owner || record.window.isDestroyed()) {
    return null
  }
  return record.window
}
