// One quit that relaunches the app, requested by a renderer or updater. Quit
// runs through the desktop quit barrier, which a renderer's Stay answer or an
// unconfirmed CLI exit can cancel. `app.relaunch()` cannot be withdrawn once
// called, so it is deferred to `will-quit`, the point where the quit can no
// longer be cancelled.
import { app, type RelaunchOptions } from 'electron'

export type RelaunchQuitOutcome = 'quitting' | 'cancelled'

let pending: {
  resolve: (outcome: RelaunchQuitOutcome) => void
  options?: RelaunchOptions
} | null = null

/** Quit and relaunch; settles `cancelled` when the app stays running. */
export function quitAndRelaunch(options?: RelaunchOptions): Promise<RelaunchQuitOutcome> {
  if (pending) return Promise.resolve('cancelled')
  return new Promise((resolve) => {
    pending = { resolve, options }
    app.quit()
  })
}

/** `will-quit`: the quit is final. */
export function relaunchIfRequested(): void {
  if (!pending) return
  const { resolve, options } = pending
  pending = null
  if (options) {
    app.relaunch(options)
  } else {
    app.relaunch()
  }
  resolve('quitting')
}

/** The quit barrier kept the app running. */
export function cancelRequestedRelaunch(): void {
  const current = pending
  pending = null
  current?.resolve('cancelled')
}
