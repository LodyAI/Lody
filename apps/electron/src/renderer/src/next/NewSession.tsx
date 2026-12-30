import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { Client } from './client'
import type { Copy } from './i18n'

type ChoiceKind = 'project' | 'agent'
type ChoiceItem = { id: string; name: string }
type ChoiceState = {
  items: ChoiceItem[]
  after: string | undefined
  next: string | null
  failedAfter: string | undefined
  selected: ChoiceItem | null
  loading: boolean
  loaded: boolean
  error: string | null
}

const MAX_TITLE_LEN = 64

function emptyChoices(): ChoiceState {
  return {
    items: [],
    after: undefined,
    next: null,
    failedAfter: undefined,
    selected: null,
    loading: false,
    loaded: false,
    error: null
  }
}

interface NewSessionProps {
  client: Client | null
  copy: Copy
  onCreated: (sessionId: string) => void
  onClose: () => void
}

export function NewSession({ client, copy, onCreated, onClose }: NewSessionProps) {
  const genRef = useRef(0)
  const [title, setTitle] = useState('')
  const [project, setProject] = useState<ChoiceState>(emptyChoices)
  const [agent, setAgent] = useState<ChoiceState>(emptyChoices)
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)

  const setKindState = (kind: ChoiceKind, updater: (prev: ChoiceState) => ChoiceState) => {
    if (kind === 'project') setProject(updater)
    else setAgent(updater)
  }

  const loadPage = async (active: Client, gen: number, kind: ChoiceKind, after?: string) => {
    setKindState(kind, (prev) => ({ ...prev, loading: true, error: null, failedAfter: undefined }))
    try {
      const res = await active.choices(kind, after)
      if (genRef.current !== gen) return
      setKindState(kind, (prev) => {
        // Default only when the entire catalog fits on the first page with one item.
        const selected =
          prev.selected ??
          (!after && res.items.length === 1 && res.next === null ? (res.items[0] ?? null) : null)
        return {
          items: res.items,
          after,
          next: res.next,
          failedAfter: undefined,
          selected,
          loading: false,
          loaded: true,
          error: null
        }
      })
    } catch {
      if (genRef.current !== gen) return
      setKindState(kind, (prev) => ({
        ...prev,
        failedAfter: after,
        loading: false,
        loaded: true,
        error: copy.choicesLoadFailed
      }))
    }
  }

  useEffect(() => {
    const gen = ++genRef.current
    setCreateError(null)
    setCreating(false)
    setProject(emptyChoices())
    setAgent(emptyChoices())
    if (!client) return
    void loadPage(client, gen, 'project')
    void loadPage(client, gen, 'agent')
    return () => {
      genRef.current += 1
    }
  }, [client])

  const trimmedTitle = title.trim()
  const titleValid = trimmedTitle.length > 0 && trimmedTitle.length <= MAX_TITLE_LEN
  const canSubmit = Boolean(client && !creating && titleValid && project.selected && agent.selected)

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!client || !canSubmit || !project.selected || !agent.selected) return
    const gen = genRef.current
    setCreating(true)
    setCreateError(null)
    try {
      const sessionId = await client.create(trimmedTitle, project.selected.id, agent.selected.id)
      if (genRef.current !== gen) return
      onCreated(sessionId)
      onClose()
    } catch {
      if (genRef.current !== gen) return
      setCreating(false)
      setCreateError(copy.createFailed)
    }
  }

  const renderSelect = (
    kind: ChoiceKind,
    state: ChoiceState,
    testId: string,
    label: string,
    placeholder: string,
    emptyText: string
  ) => {
    const selectedOnPage =
      state.selected !== null && state.items.some((item) => item.id === state.selected?.id)
    const disabled = !client || creating || (state.items.length === 0 && state.selected === null)
    return (
      <div className="nx-new-field">
        <div className="nx-new-select-row">
          <select
            data-testid={testId}
            className="nx-select nx-focusable"
            aria-label={label}
            value={state.selected?.id ?? ''}
            disabled={disabled}
            onChange={(event) => {
              const value = event.target.value
              setKindState(kind, (prev) => ({
                ...prev,
                selected:
                  prev.items.find((item) => item.id === value) ??
                  (prev.selected?.id === value ? prev.selected : null)
              }))
            }}
          >
            <option value="" disabled>
              {state.loaded && state.items.length === 0 && !state.selected
                ? emptyText
                : placeholder}
            </option>
            {state.selected && !selectedOnPage ? (
              <option value={state.selected.id}>{state.selected.name}</option>
            ) : null}
            {state.items.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
          {state.after !== undefined ? (
            <button
              type="button"
              className="nx-btn-ghost nx-focusable nx-new-more"
              title={copy.firstPage}
              aria-label={copy.firstPage}
              disabled={!client || state.loading || creating}
              onClick={() => {
                if (client) void loadPage(client, genRef.current, kind)
              }}
            >
              ↺
            </button>
          ) : null}
          {state.next !== null ? (
            <button
              type="button"
              className="nx-btn-ghost nx-focusable nx-new-more"
              disabled={!client || state.loading || creating}
              onClick={() => {
                if (client && state.next !== null) {
                  void loadPage(client, genRef.current, kind, state.next)
                }
              }}
            >
              {state.loading ? copy.loadingMoreBody : copy.nextPage}
            </button>
          ) : null}
        </div>
        {state.error ? (
          <div className="nx-new-select-row">
            <span className="nx-new-error">{state.error}</span>
            <button
              type="button"
              className="nx-btn-ghost nx-focusable nx-new-more"
              disabled={!client || state.loading || creating}
              onClick={() => {
                if (client) void loadPage(client, genRef.current, kind, state.failedAfter)
              }}
            >
              {copy.retry}
            </button>
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <form className="nx-new-form nx-no-drag" onSubmit={(event) => void handleSubmit(event)}>
      <input
        data-testid="next-new-title"
        className="nx-new-input nx-focusable"
        type="text"
        value={title}
        maxLength={MAX_TITLE_LEN}
        placeholder={copy.newTitlePlaceholder}
        aria-label={copy.newTitlePlaceholder}
        disabled={creating}
        autoFocus
        onChange={(event) => setTitle(event.target.value)}
      />
      {renderSelect(
        'project',
        project,
        'next-new-project',
        copy.newProjectLabel,
        copy.selectProject,
        copy.noProjects
      )}
      {renderSelect(
        'agent',
        agent,
        'next-new-agent',
        copy.newAgentLabel,
        copy.selectAgent,
        copy.noAgents
      )}
      {createError ? <div className="nx-new-error">{createError}</div> : null}
      <div className="nx-new-actions">
        <button
          type="button"
          className="nx-btn-ghost nx-focusable"
          disabled={creating}
          onClick={onClose}
        >
          {copy.dismiss}
        </button>
        <button
          type="submit"
          data-testid="next-create"
          className="nx-send nx-new-submit nx-focusable"
          disabled={!canSubmit}
        >
          {creating ? copy.creatingSession : copy.createSession}
        </button>
      </div>
    </form>
  )
}
