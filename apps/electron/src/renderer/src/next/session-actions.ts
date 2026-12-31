import type { Row } from './client'

export interface SeenTail {
  revision: number
  id: string
  version: number
}

export type SessionAction =
  | { sessionId: string; action: 'rename'; title: string }
  | { sessionId: string; action: 'archive'; archived: boolean }
  | { sessionId: string; action: 'pin'; pinned: boolean }
  | { sessionId: string; action: 'markRead'; seenTail?: SeenTail }
  | { sessionId: string; action: 'markUnread' }
  | { sessionId: string; action: 'acknowledgeFailure'; failedUserMsgId: string }

export type SessionActionResult = true
export type SessionEdit = {
  command: SessionAction
  state: 'pending' | 'confirmed' | 'failed'
  reason?: string
}
export type SessionEdits = ReadonlyMap<string, SessionEdit>

export function shouldClearMarkUnreadSuppression(edit?: SessionEdit): boolean {
  if (!edit || edit.state !== 'failed' || edit.command.action !== 'markUnread') return false
  return (
    edit.reason === 'invalidRequest' ||
    edit.reason === 'unsupported' ||
    edit.reason === 'unauthorized'
  )
}

export function validSessionTitle(value: string): boolean {
  const title = value.trim()
  return (
    title.length > 0 && [...title].length <= 200 && new TextEncoder().encode(title).length <= 256
  )
}

// The watch remains authoritative. Overlay only fields owned by this action,
// so a concurrent reply or a change from another window survives a rollback.
export function projectSessionEdits(rows: Row[], edits: SessionEdits): Row[] {
  if (edits.size === 0) return rows
  let pinChanged = false
  const next: Row[] = []
  for (const row of rows) {
    const edit = edits.get(row.id)
    const detail = row.detail
    if (!edit || edit.state === 'failed' || detail?.kind !== 'session') {
      next.push(row)
      continue
    }
    const cmd = edit.command
    switch (cmd.action) {
      case 'archive':
        if (detail.archived === cmd.archived) next.push(row)
        break
      case 'rename':
        next.push({ ...row, body: cmd.title })
        break
      case 'pin':
        pinChanged ||= Boolean(detail.isPinned) !== cmd.pinned
        next.push({ ...row, detail: { ...detail, isPinned: cmd.pinned } })
        break
      case 'markRead':
        next.push({ ...row, detail: { ...detail, unread: false } })
        break
      case 'markUnread':
        next.push({ ...row, detail: { ...detail, unread: true } })
        break
      case 'acknowledgeFailure':
        next.push(
          detail.failedUserMsgId === cmd.failedUserMsgId
            ? { ...row, detail: { ...detail, failedUserMsgId: null } }
            : row
        )
        break
    }
  }
  if (pinChanged) {
    const rank = (row: Row) =>
      Number(row.detail?.kind === 'session' && Boolean(row.detail.isPinned))
    next.sort((a, b) => rank(b) - rank(a))
  }
  return next
}

// One instance belongs to one connected window. Only commands on the same
// session serialize. There is no automatic replay after a lost reply.
export function sessionActions(
  manage: (command: SessionAction) => Promise<SessionActionResult>,
  publish: (edits: SessionEdits) => void,
  managed: (sessionId: string) => void
) {
  const edits = new Map<string, SessionEdit>()
  let disposed = false

  function set(id: string, edit: SessionEdit) {
    edits.set(id, edit)
    publish(new Map(edits))
  }

  return {
    async apply(command: SessionAction) {
      const id = command.sessionId
      if (disposed || edits.get(id)?.state === 'pending') return
      set(id, { command, state: 'pending' })
      try {
        if ((await manage(command)) !== true) throw new Error('unconfirmed')
      } catch (error) {
        if (!disposed) {
          set(id, { command, state: 'failed', reason: error instanceof Error ? error.message : '' })
        }
        return
      }
      if (disposed) return
      // The host ack may arrive just before the next list page.
      set(id, { command, state: 'confirmed' })
      managed(id)
    },
    observed() {
      let changed = false
      for (const [id, edit] of edits) {
        if (edit.state === 'confirmed') {
          edits.delete(id)
          changed = true
        }
      }
      if (!disposed && changed) publish(new Map(edits))
    },
    dismiss(id: string) {
      if (!disposed && edits.get(id)?.state === 'failed') {
        edits.delete(id)
        publish(new Map(edits))
      }
    },
    dispose() {
      disposed = true
      edits.clear()
    }
  }
}
