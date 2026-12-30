export type DraftLoadResult = { status: 'ok'; revision: string; body: string }

export type DraftSaveResult =
  | { status: 'saved' | 'cleared'; revision: string }
  | { status: 'conflict'; revision: string; body: string }

export interface DraftApi {
  load(sessionId: string): Promise<DraftLoadResult>
  save(sessionId: string, expectedRevision: string, body: string): Promise<DraftSaveResult>
}

export interface DraftClient {
  drafts: DraftApi
}

export interface DraftSnapshot {
  client: DraftClient | null
  sessionId: string | null
  value: string
  pending: boolean
}

export function draftApi(call: <T>(action: string, data: unknown) => Promise<T>): DraftApi {
  return {
    load: (sessionId) => call<DraftLoadResult>('nextDrafts', { op: 'load', sessionId }),
    save: (sessionId, expectedRevision, body) =>
      call<DraftSaveResult>('nextDrafts', { op: 'save', sessionId, expectedRevision, body })
  }
}

type QueuedWrite = {
  body: string
  seq: number
  storedBody?: string
}

type Entry = {
  revision: string
  loaded: boolean
  dirty: boolean
  seq: number
  inFlight: boolean
  inFlightBody: string | null
  loading: Promise<void> | null
  queued: QueuedWrite | null
}

function makeEntry(): Entry {
  return {
    revision: '',
    loaded: false,
    dirty: false,
    seq: 0,
    inFlight: false,
    inFlightBody: null,
    loading: null,
    queued: null
  }
}

function errText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

export interface DraftControllerCallbacks {
  setValue: (sessionId: string, value: string) => void
  onStored: (sessionId: string, body: string) => void
  onError: (error: string | null) => void
}

export function createDraftController(callbacks: DraftControllerCallbacks) {
  const entries = new Map<string, Entry>()
  let epoch = 0
  let current: DraftSnapshot = { client: null, sessionId: null, value: '', pending: false }
  let appliedLoad: { sid: string; body: string } | null = null

  function getEntry(sid: string): Entry {
    let entry = entries.get(sid)
    if (!entry) {
      entry = makeEntry()
      entries.set(sid, entry)
    }
    return entry
  }

  function pruneIfIdle(sid: string, entry: Entry) {
    if (
      current.sessionId !== sid &&
      !entry.inFlight &&
      !entry.loading &&
      !entry.queued &&
      !entry.dirty
    ) {
      entries.delete(sid)
    }
  }

  function flush(client: DraftClient, runEpoch: number, sid: string) {
    const entry = entries.get(sid)
    if (!entry || entry.inFlight) return
    const next = entry.queued
    if (!next) {
      pruneIfIdle(sid, entry)
      return
    }
    entry.queued = null
    entry.inFlight = true
    entry.inFlightBody = next.body

    const send = async () => {
      try {
        const hadLoad = Boolean(entry.loading)
        if (entry.loading) await entry.loading
        if (runEpoch !== epoch || current.client !== client) return
        if (hadLoad && !entry.loaded) {
          entry.dirty = true
          return
        }
        const result = await client.drafts.save(sid, entry.revision, next.body)
        if (runEpoch !== epoch || current.client !== client) return
        entry.revision = result.revision
        entry.loaded = true
        if (result.status === 'conflict') {
          if (result.body === next.body) {
            entry.dirty = next.seq !== entry.seq
            callbacks.onError(null)
            if (!entry.queued && next.seq === entry.seq && next.storedBody !== undefined) {
              if (current.sessionId !== sid || next.body === '') {
                callbacks.onStored(sid, next.storedBody)
              }
            }
          } else {
            entry.queued = null
            callbacks.onError('conflict')
          }
          return
        }
        callbacks.onError(null)
        if (!entry.queued && next.seq === entry.seq) {
          entry.dirty = false
          if (next.storedBody !== undefined && (current.sessionId !== sid || next.body === '')) {
            callbacks.onStored(sid, next.storedBody)
          }
        }
      } catch (reason) {
        if (runEpoch !== epoch || current.client !== client) return
        callbacks.onError(errText(reason))
      } finally {
        if (runEpoch === epoch && current.client === client) {
          entry.inFlight = false
          entry.inFlightBody = null
          if (entry.queued) flush(client, runEpoch, sid)
          else pruneIfIdle(sid, entry)
        }
      }
    }
    void send()
  }

  function enqueue(client: DraftClient, sid: string, body: string, storedBody?: string) {
    const entry = getEntry(sid)
    entry.seq += 1
    entry.queued = { body, seq: entry.seq, storedBody }
    flush(client, epoch, sid)
  }

  function load(client: DraftClient, runEpoch: number, sid: string) {
    const entry = getEntry(sid)
    if (entry.loaded || entry.loading || entry.inFlight) return
    const startSeq = entry.seq
    const task = client.drafts
      .load(sid)
      .then((res) => {
        if (runEpoch !== epoch || current.client !== client) return
        entry.revision = res.revision
        entry.loaded = true
        callbacks.onError(null)
        const isCurrent = current.sessionId === sid
        if (entry.seq !== startSeq || !isCurrent || current.pending) return
        if (current.value === '' && res.body !== '') {
          appliedLoad = { sid, body: res.body }
          callbacks.setValue(sid, res.body)
        } else if (current.value !== '' && current.value !== res.body) {
          entry.dirty = true
        }
      })
      .catch((reason: unknown) => {
        if (runEpoch !== epoch || current.client !== client) return
        callbacks.onError(errText(reason))
      })
      .finally(() => {
        if (runEpoch !== epoch || current.client !== client) return
        entry.loading = null
        if (entry.queued && !entry.inFlight) flush(client, runEpoch, sid)
        else pruneIfIdle(sid, entry)
      })
    entry.loading = task
  }

  function sync(next: DraftSnapshot) {
    const prev = current
    current = next

    if (prev.client !== next.client) {
      epoch += 1
      entries.clear()
      appliedLoad = null
      callbacks.onError(null)
      if (next.client && next.sessionId) load(next.client, epoch, next.sessionId)
      return
    }

    if (prev.sessionId !== next.sessionId) {
      appliedLoad = null
      if (prev.client && prev.sessionId) {
        const old = entries.get(prev.sessionId)
        const shouldSave =
          (!prev.pending || prev.value !== '') && (prev.value !== '' || Boolean(old?.dirty))
        if (shouldSave) enqueue(prev.client, prev.sessionId, prev.value, prev.value)
        else if (old) pruneIfIdle(prev.sessionId, old)
      }
      if (next.client && next.sessionId) load(next.client, epoch, next.sessionId)
      return
    }

    if (next.sessionId && prev.value !== next.value) {
      if (appliedLoad && appliedLoad.sid === next.sessionId && appliedLoad.body === next.value) {
        appliedLoad = null
        return
      }
      if (!next.pending || next.value !== '') {
        const entry = getEntry(next.sessionId)
        entry.seq += 1
        entry.dirty = true
      }
    }
  }

  function clearSent(sid: string, body?: string) {
    const client = current.client
    if (!client) return
    if (current.sessionId === sid) {
      if (current.value !== '' && (body === undefined || current.value !== body)) return
    } else {
      const entry = entries.get(sid)
      const pendingBody = entry?.queued?.body ?? entry?.inFlightBody
      if (pendingBody && (body === undefined || pendingBody !== body)) return
    }
    enqueue(client, sid, '', body)
  }

  function dispose() {
    epoch += 1
    entries.clear()
    appliedLoad = null
  }

  return { sync, clearSent, dispose }
}
