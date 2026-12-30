/** Call directly from the Add Project button's native click, including keyboard activation. */
export async function chooseProject(
  call: <T>(action: string, data: unknown) => Promise<T>
): Promise<string | null> {
  try {
    const ticket = await window.ipc?.invoke('localProjects.chooseNextDirectory')
    if (ticket === null) return null
    if (typeof ticket === 'string' && /^[0-9a-f]{64}$/u.test(ticket)) {
      const { projectId } = await call<{ projectId: string }>('nextProjects', {
        action: 'addFromDialog',
        ticket
      })
      if (typeof projectId === 'string' && projectId.trim().length > 0) return projectId
    }
  } catch {
    // Electron may include native dialog details. Keep host errors out of the UI.
  }
  throw new Error('project_selection_failed')
}
