// One quit that relaunches the app, requested by a renderer. Quit runs through
// the desktop quit barrier, which a renderer's Stay answer or an unconfirmed CLI
// exit can cancel. `app.relaunch()` cannot be withdrawn once called, so it is
// deferred to `will-quit`, the point where the quit can no longer be cancelled.
import { app } from 'electron'

export type RelaunchQuitOutcome = 'quitting' | 'cancelled'

let pending: {
  resolve: (outcome: RelaunchQuitOutcome) => void
  execPath?: string
} | null = null

/** Quit and relaunch; settles `cancelled` when the app stays running. */
export function quitAndRelaunch(execPath?: string): Promise<RelaunchQuitOutcome> {
  if (pending) return Promise.resolve('cancelled')
  return new Promise((resolve) => {
    pending = { resolve, execPath }
    app.quit()
  })
}

/** `will-quit`: the quit is final. */
export function relaunchIfRequested(): void {
  if (!pending) return
  if (pending.execPath) app.relaunch({ execPath: pending.execPath, args: process.argv.slice(1) })
  else app.relaunch()
  pending.resolve('quitting')
  pending = null
}

/** The quit barrier kept the app running. */
export function cancelRequestedRelaunch(): void {
  pending?.resolve('cancelled')
  pending = null
}
