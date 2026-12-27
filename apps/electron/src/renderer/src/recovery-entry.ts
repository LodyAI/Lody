import { renderBootFailure, resolveBootFailureLanguage } from '@lody/components/lib/boot-failure'
import { getIpcServices } from '@lody/components/lib/electron-ipc-client'
import { RECOVERY_PAGE_COPY } from './recovery-copy'

// Entry script for `recovery.html`. The main process loads this page after a
// renderer failure (did-fail-load, render-process-gone, preload-error). Error
// context arrives via the URL hash because the same BrowserWindow + preload
// is reused, so this page also has access to the `window.ipc` bridge.
const rootElement = document.getElementById('root')
if (!rootElement) {
  throw new Error('Missing #root element on recovery page.')
}

// Same language rule as the boot-failure page this renders: stored choice, else the OS.
const copy = RECOVERY_PAGE_COPY[resolveBootFailureLanguage()]
document.title = copy.documentTitle

const params = new URLSearchParams(window.location.hash.slice(1))
const rawMessage = params.get('message')?.trim() || null
const message = rawMessage ?? copy.fallbackMessage
const details = params.get('details') ?? ''
const source = params.get('source') ?? 'unknown'

// Reconstruct an Error so the boot-failure UI shows a consistent layout. The
// full payload also lives on disk under app.getPath('logs')/renderer-fatal.log
// in case the URL hash had to be truncated.
const reconstructed = new Error(message)
if (rawMessage === null) {
  // Avoid prepending an English "Error: " prefix onto a localized fallback sentence.
  reconstructed.name = ''
}
if (details) {
  reconstructed.stack = `${message}\n${details}`
}

const buildInfo: Record<string, string> = {
  Runtime: 'electron:recovery',
  Source: source,
  Build: typeof __GIT_COMMIT__ === 'string' ? __GIT_COMMIT__ : 'unknown',
  BuildDate: typeof __BUILD_DATE__ === 'string' ? __BUILD_DATE__ : 'unknown'
}

renderBootFailure(rootElement, reconstructed, {
  buildInfo,
  surface: 'recovery',
  onReload: async () => {
    if (getIpcServices()) {
      try {
        await getIpcServices()!.app.requestRendererReload()
        return
      } catch (error) {
        console.warn('[Lody] requestRendererReload bridge threw', error)
      }
    }
    window.location.reload()
  },
  onCopy: async () => {
    try {
      await getIpcServices()?.app.reportRendererFatalError({
        scope: `recovery:${source}`,
        message,
        details,
        copied: true
      })
    } catch (error) {
      console.warn('[Lody] reportRendererFatalError bridge threw', error)
    }
  }
})
