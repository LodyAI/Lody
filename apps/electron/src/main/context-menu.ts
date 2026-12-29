import { clipboard, Menu, type BrowserWindow, type MenuItemConstructorOptions } from 'electron'
import { buildContextMenuTemplate, type ContextMenuLabels } from './context-menu-template'
import { editableHistoryStore } from './editable-history-state'
import { translateMenu } from './menu'

/**
 * Give a product window the context menu Electron does not ship. One handler
 * covers every surface the window renders — conversation text, the composer,
 * search fields, settings inputs — because Chromium reports what was clicked
 * and which edit actions are currently legal.
 *
 * Labels follow the PRODUCT language rather than Chromium's packaged locale, so
 * a Chinese app says 复制 on an English OS. The menu bar's own edit items use
 * bare roles and therefore do not; this is the better behaviour, and the two
 * can converge later.
 */
export function installContextMenu(window: BrowserWindow): void {
  window.webContents.on('context-menu', (_event, params) => {
    const custom = editableHistoryStore.get(window.webContents)
    const template = buildContextMenuTemplate(
      params,
      resolveContextMenuLabels(),
      custom?.active ? { canUndo: custom.canUndo, canRedo: custom.canRedo } : undefined
    )
    if (template.length === 0 || window.isDestroyed()) {
      return
    }
    const menuItems: MenuItemConstructorOptions[] = template.map((item) => {
      if (!('action' in item)) return item
      if (item.action === 'copyLink') {
        return { label: item.label, click: () => clipboard.writeText(params.linkURL) }
      }
      const menuAction = item.action === 'undo' ? 'edit-undo' : 'edit-redo'
      return {
        label: item.label,
        enabled: item.enabled,
        click: () => {
          if (!window.isDestroyed()) {
            window.webContents.send('app.menuAction', menuAction)
          }
        }
      }
    })
    Menu.buildFromTemplate(menuItems).popup({ window })
  })
}

export function resolveContextMenuLabels(): ContextMenuLabels {
  return {
    undo: translateMenu('common.undo', 'Undo'),
    redo: translateMenu('common.redo', 'Redo'),
    cut: translateMenu('common.cut', 'Cut'),
    copy: translateMenu('common.copy', 'Copy'),
    copyLink: translateMenu('common.copyLink', 'Copy Link'),
    paste: translateMenu('common.paste', 'Paste'),
    selectAll: translateMenu('common.selectAll', 'Select All')
  }
}
