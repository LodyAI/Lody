/** Delivers the current value synchronously. An unknown native state is hidden.
 * A visible window may still lack focus, so callers marking content as read
 * must check that separately. This is not an authorization signal. */
export function subscribeWindowVisibility(listener: (visible: boolean) => void): () => void {
  let nativeVisible = false
  let previous: boolean | undefined
  let active = false
  const publish = () => {
    const visible = nativeVisible && document.visibilityState === 'visible'
    if (!active || previous === visible) return
    previous = visible
    listener(visible)
  }
  const stop = window.ipc?.on('app.windowVisible', (state) => {
    nativeVisible =
      typeof state === 'object' && state !== null && 'visible' in state && state.visible === true
    publish()
  })
  document.addEventListener('visibilitychange', publish)
  active = true
  publish()
  return () => {
    active = false
    document.removeEventListener('visibilitychange', publish)
    stop?.()
  }
}
