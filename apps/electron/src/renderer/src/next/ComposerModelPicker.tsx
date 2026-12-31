import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  agentOnPage,
  sessionModelChange,
  type AgentCapabilitiesResult,
  type AgentCapabilityKind,
  type AgentChoiceItem,
  type AgentConfigItem,
  type AgentConfigOptionItem,
  type StagedSelection
} from './agents-api'
import type { Client } from './client'
import {
  COMPOSER_MODEL_PAGE_SIZE,
  advanceCursorPager,
  applyStagedSelectOption,
  applySummaryPatch,
  classifyComposerModelError,
  currentModeValue,
  currentModelValue,
  currentOptionValue,
  emptyCursorPager,
  filterSessionConfigOptions,
  formatComposerTriggerLabel,
  getComposerModelLockReason,
  retreatCursorPager,
  summaryFromSelection,
  type BoundedCursorPager,
  type SessionModelSummary
} from './composer-model'
import './composer-model.css'
import type { Copy } from './i18n'

interface ComposerModelPickerProps {
  client: Client | null
  sessionId: string | null
  sessionStatus?: string
  activeTurnId?: string | null
  archived: boolean
  connected: boolean
  copy: Copy
}

const TABS: readonly AgentCapabilityKind[] = ['models', 'modes', 'options']

/**
 * Compact per-session model / mode / config-option selector for the composer.
 * Loads one bounded page (`COMPOSER_MODEL_PAGE_SIZE`) at a time on demand
 * without auto-fetching full catalogs, strictly targets the current session
 * via `nextAgents.selectSessionModel` CAS token, and updates `triggerLabel`
 * and CAS state immediately after apply.
 */
export function ComposerModelPicker({
  client,
  sessionId,
  sessionStatus,
  activeTurnId,
  archived,
  connected,
  copy
}: ComposerModelPickerProps) {
  const isZh = copy.send === '发送'
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<AgentCapabilityKind>('models')
  const [loading, setLoading] = useState(false)
  const [applying, setApplying] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const [agentPager, setAgentPager] = useState<BoundedCursorPager>(emptyCursorPager)
  const [capPager, setCapPager] = useState<BoundedCursorPager>(emptyCursorPager)
  const [selectedAgent, setSelectedAgent] = useState<AgentConfigItem | null>(null)
  const [currentAgentId, setCurrentAgentId] = useState<string | null>(null)
  const [cap, setCap] = useState<AgentCapabilitiesResult | null>(null)
  const [staged, setStaged] = useState<StagedSelection | null>(null)
  const [summary, setSummary] = useState<SessionModelSummary | null>(null)

  const clientGenRef = useRef(0)
  const sessionGenRef = useRef(0)
  const reqGenRef = useRef(0)
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const applyingSessionsRef = useRef<Map<string, symbol>>(new Map())
  const containerRef = useRef<HTMLDivElement | null>(null)

  const applyingKey = (cGen: number, sid: string | null) => `${cGen}\0${sid ?? ''}`

  const resetPanel = useCallback((sid: string | null) => {
    reqGenRef.current += 1
    setLoading(false)
    setApplying(
      Boolean(sid && applyingSessionsRef.current.has(applyingKey(clientGenRef.current, sid)))
    )
    setError(null)
    setNotice(null)
    setAgentPager(emptyCursorPager())
    setCapPager(emptyCursorPager())
    setSelectedAgent(null)
    setCurrentAgentId(null)
    setCap(null)
    setStaged(null)
  }, [])

  useEffect(() => {
    clientGenRef.current += 1
    setOpen(false)
    setSummary(null)
    resetPanel(sessionIdRef.current)
  }, [client, resetPanel])

  useEffect(() => {
    sessionGenRef.current += 1
    setOpen(false)
    setTab('models')
    setSummary(null)
    resetPanel(sessionId)
  }, [sessionId, resetPanel])

  useEffect(() => {
    if (!connected || archived) setOpen(false)
  }, [archived, connected])

  const loadCapPage = useCallback(
    async (
      agent: AgentConfigItem,
      kind: AgentCapabilityKind,
      pager: BoundedCursorPager,
      keepStaged: boolean
    ) => {
      if (!client || !sessionId || !connected || archived) return
      const cGen = clientGenRef.current
      const sGen = sessionGenRef.current
      const rGen = ++reqGenRef.current
      setLoading(true)
      setError(null)
      setNotice(null)
      if (!keepStaged) setStaged(null)
      try {
        const result = await client.agents.capabilities(
          agent.id,
          kind,
          pager.current,
          COMPOSER_MODEL_PAGE_SIZE,
          sessionId
        )
        if (
          clientGenRef.current !== cGen ||
          sessionGenRef.current !== sGen ||
          reqGenRef.current !== rGen
        ) {
          return
        }
        setCap(result)
        setCapPager({ ...pager, next: result.next })
        if (result.selection) {
          setSummary(summaryFromSelection(result.selection))
          setStaged((prev) =>
            keepStaged && prev && prev.token === result.selection?.token ? prev : null
          )
        }
      } catch (err) {
        if (
          clientGenRef.current !== cGen ||
          sessionGenRef.current !== sGen ||
          reqGenRef.current !== rGen
        ) {
          return
        }
        setCap(null)
        setError(classifyComposerModelError(err, isZh))
      } finally {
        if (
          clientGenRef.current === cGen &&
          sessionGenRef.current === sGen &&
          reqGenRef.current === rGen
        ) {
          setLoading(false)
        }
      }
    },
    [archived, client, connected, isZh, sessionId]
  )

  const loadAgentPage = useCallback(
    async (pager: BoundedCursorPager, kind: AgentCapabilityKind) => {
      if (!client || !sessionId || !connected || archived) return
      const cGen = clientGenRef.current
      const sGen = sessionGenRef.current
      const rGen = ++reqGenRef.current
      setLoading(true)
      setError(null)
      setNotice(null)
      setCap(null)
      setStaged(null)
      try {
        const list = await client.agents.list(pager.current, COMPOSER_MODEL_PAGE_SIZE, sessionId)
        if (
          clientGenRef.current !== cGen ||
          sessionGenRef.current !== sGen ||
          reqGenRef.current !== rGen
        ) {
          return
        }
        setCurrentAgentId(list.currentAgentId)
        setAgentPager({ ...pager, next: list.next })
        const matched = agentOnPage(list, list.currentAgentId)
        setSelectedAgent(matched)
        if (!matched) {
          setCapPager(emptyCursorPager())
          setLoading(false)
          return
        }
        const firstCapPager = emptyCursorPager()
        const result = await client.agents.capabilities(
          matched.id,
          kind,
          firstCapPager.current,
          COMPOSER_MODEL_PAGE_SIZE,
          sessionId
        )
        if (
          clientGenRef.current !== cGen ||
          sessionGenRef.current !== sGen ||
          reqGenRef.current !== rGen
        ) {
          return
        }
        setCap(result)
        setCapPager({ ...firstCapPager, next: result.next })
        if (result.selection) setSummary(summaryFromSelection(result.selection))
      } catch (err) {
        if (
          clientGenRef.current !== cGen ||
          sessionGenRef.current !== sGen ||
          reqGenRef.current !== rGen
        ) {
          return
        }
        setSelectedAgent(null)
        setCap(null)
        setError(classifyComposerModelError(err, isZh))
      } finally {
        if (
          clientGenRef.current === cGen &&
          sessionGenRef.current === sGen &&
          reqGenRef.current === rGen
        ) {
          setLoading(false)
        }
      }
    },
    [archived, client, connected, isZh, sessionId]
  )

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (
        containerRef.current &&
        event.target instanceof Node &&
        !containerRef.current.contains(event.target)
      ) {
        setOpen(false)
        setStaged(null)
        setCap(null)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setOpen(false)
        setStaged(null)
        setCap(null)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const selection = cap?.selection ?? null
  const optionItems = useMemo(
    () =>
      cap?.kind === 'options' && cap.available
        ? filterSessionConfigOptions(cap.items as AgentConfigOptionItem[])
        : [],
    [cap]
  )
  const choiceItems = useMemo(
    () => (cap && cap.kind !== 'options' && cap.available ? (cap.items as AgentChoiceItem[]) : []),
    [cap]
  )
  const lockReason = getComposerModelLockReason({
    connected,
    archived,
    status: sessionStatus,
    activeTurnId,
    selectedAgent,
    selection,
    available: Boolean(cap?.available)
  })
  const payload = sessionModelChange(sessionId, selectedAgent, cap, staged)
  const activeApplyingKey = applyingKey(clientGenRef.current, sessionId)
  const isSessionApplying = applying || applyingSessionsRef.current.has(activeApplyingKey)
  const canApply = !loading && !isSessionApplying && lockReason === null && payload !== null

  const updateStaged = (updater: (prev: StagedSelection) => StagedSelection) => {
    if (!selection?.token) return
    setError(null)
    setNotice(null)
    setStaged((prev) => {
      const base: StagedSelection =
        prev && prev.token === selection.token
          ? prev
          : { token: selection.token, model: null, mode: null, options: {} }
      return updater(base)
    })
  }

  const handleApply = async () => {
    if (!client || !sessionId || loading || lockReason !== null || !payload) return
    const cGen = clientGenRef.current
    const sGen = sessionGenRef.current
    const applyKey = applyingKey(cGen, sessionId)
    // Synchronous ref guard blocks duplicate same-frame clicks without releasing
    // another session's in-flight save when switching conversations.
    if (applyingSessionsRef.current.has(applyKey)) return
    const ownerToken = Symbol('composer-model-apply')
    applyingSessionsRef.current.set(applyKey, ownerToken)
    const rGen = ++reqGenRef.current
    setApplying(true)
    setError(null)
    setNotice(null)
    try {
      const res = await client.agents.selectSessionModel(payload)
      if (
        clientGenRef.current !== cGen ||
        sessionGenRef.current !== sGen ||
        reqGenRef.current !== rGen
      ) {
        return
      }
      // Update trigger label immediately and drop the old CAS snapshot.
      setSummary((prev) => applySummaryPatch(prev, payload))
      setStaged(null)
      setCap(null)
      if (!res.capabilityVerified) {
        setNotice(
          isZh
            ? '已保存至当前会话，但未完成能力校验。'
            : 'Saved for this session; capability verification was unavailable.'
        )
        if (selectedAgent) {
          void loadCapPage(selectedAgent, tab, capPager, false)
        }
        return
      }
      setOpen(false)
    } catch (err) {
      if (
        clientGenRef.current !== cGen ||
        sessionGenRef.current !== sGen ||
        reqGenRef.current !== rGen
      ) {
        return
      }
      setError(classifyComposerModelError(err, isZh))
    } finally {
      if (applyingSessionsRef.current.get(applyKey) === ownerToken) {
        applyingSessionsRef.current.delete(applyKey)
      }
      if (
        clientGenRef.current === cGen &&
        sessionGenRef.current === sGen &&
        reqGenRef.current === rGen
      ) {
        setApplying(applyingSessionsRef.current.has(applyKey))
      }
    }
  }

  if (!client || !sessionId || archived || !connected) return null

  const tabLabel = (kind: AgentCapabilityKind) => {
    if (kind === 'models') return isZh ? '模型' : 'Model'
    if (kind === 'modes') return isZh ? '模式' : 'Mode'
    return isZh ? '选项' : 'Options'
  }

  const lockMessage = (() => {
    switch (lockReason) {
      case 'busy':
        return isZh
          ? '会话正在运行，结束后可切换。'
          : 'Session is active. Switch after it finishes.'
      case 'requires_new_session':
        return isZh
          ? '当前绑定不支持原地切换，请新建会话。'
          : 'This binding cannot switch in place. Start a new session.'
      case 'needs_review':
        return isZh
          ? '当前 Agent 配置需要复核或已停用。'
          : 'Agent configuration needs review or is disabled.'
      case 'missing_binding':
        return currentAgentId && agentPager.next
          ? isZh
            ? '当前会话 Agent 不在此页，可继续翻页定位。'
            : 'Current session agent is not on this page. Turn the page to locate it.'
          : isZh
            ? '当前会话未绑定可编辑的 Agent 配置。'
            : 'No editable agent binding for this session.'
      case 'unavailable':
        return isZh ? '当前页暂无可选能力。' : 'No options available for this tab.'
      default:
        return null
    }
  })()

  const closePopover = () => {
    reqGenRef.current += 1
    setOpen(false)
    setStaged(null)
    setCap(null)
  }

  return (
    <div ref={containerRef} className="nx-composer-model">
      <button
        type="button"
        data-testid="next-composer-model-toggle"
        className="nx-composer-model-trigger nx-focusable"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => {
          if (open) {
            closePopover()
          } else {
            setOpen(true)
            void loadAgentPage(emptyCursorPager(), tab)
          }
        }}
      >
        <span>{formatComposerTriggerLabel(summary, sessionId, isZh)}</span>
      </button>

      {open ? (
        <div
          role="dialog"
          aria-label={isZh ? '当前会话模型与模式' : 'Current session model and mode'}
          data-testid="next-composer-model-popover"
          className="nx-composer-model-popover"
        >
          <div className="nx-composer-model-head">
            <span>{isZh ? '仅作用于当前会话' : 'This session only'}</span>
            <button
              type="button"
              className="nx-btn-ghost nx-focusable"
              disabled={loading || isSessionApplying}
              onClick={() =>
                selectedAgent
                  ? void loadCapPage(selectedAgent, tab, capPager, false)
                  : void loadAgentPage(agentPager, tab)
              }
            >
              {isZh ? '刷新' : 'Reload'}
            </button>
          </div>

          {!selectedAgent &&
          (agentPager.page > 0 || agentPager.prev.length > 0 || agentPager.next) ? (
            <div className="nx-composer-model-pager" data-testid="next-composer-agent-pager">
              {agentPager.page > 0 ? (
                <button
                  type="button"
                  className="nx-btn-ghost nx-focusable"
                  disabled={loading}
                  onClick={() => void loadAgentPage(emptyCursorPager(), tab)}
                >
                  {copy.firstPage}
                </button>
              ) : null}
              <button
                type="button"
                className="nx-btn-ghost nx-focusable"
                disabled={loading || agentPager.prev.length === 0}
                onClick={() => void loadAgentPage(retreatCursorPager(agentPager), tab)}
              >
                {copy.prevPage}
              </button>
              <button
                type="button"
                className="nx-btn-ghost nx-focusable"
                disabled={loading || !agentPager.next}
                onClick={() => {
                  const next = advanceCursorPager(agentPager, agentPager.next)
                  if (next) void loadAgentPage(next, tab)
                }}
              >
                {copy.nextPage}
              </button>
            </div>
          ) : null}

          {selectedAgent ? (
            <div className="nx-composer-model-tabs" role="tablist">
              {TABS.map((kind) => (
                <button
                  key={kind}
                  type="button"
                  role="tab"
                  aria-selected={tab === kind}
                  data-testid={`next-composer-tab-${kind}`}
                  className="nx-chip-toggle nx-focusable"
                  disabled={isSessionApplying}
                  onClick={() => {
                    if (kind === tab) return
                    setTab(kind)
                    void loadCapPage(selectedAgent, kind, emptyCursorPager(), true)
                  }}
                >
                  {tabLabel(kind)}
                </button>
              ))}
            </div>
          ) : null}

          {loading ? (
            <p className="nx-composer-model-note">
              {isZh ? '正在读取当前会话选项…' : 'Loading session options…'}
            </p>
          ) : null}

          {!loading && lockMessage ? (
            <p className="nx-composer-model-note" data-testid="next-composer-model-lock">
              {lockMessage}
            </p>
          ) : null}

          {!loading && lockReason === null && cap?.kind === 'models'
            ? (() => {
                const selectedValue = currentModelValue(selection, staged)
                const hasSelectedOnPage =
                  !selectedValue || choiceItems.some((item) => item.id === selectedValue)
                if (choiceItems.length === 0 && !selectedValue) return null
                return (
                  <div className="nx-composer-model-field">
                    <label htmlFor="nx-session-model-select">{tabLabel('models')}</label>
                    <select
                      id="nx-session-model-select"
                      data-testid="next-composer-model-select"
                      className="nx-select nx-focusable"
                      value={selectedValue}
                      disabled={isSessionApplying}
                      onChange={(event) => {
                        const id = event.target.value
                        const name = choiceItems.find((item) => item.id === id)?.name ?? id
                        updateStaged((prev) => ({
                          ...prev,
                          model: id ? { kind: 'set', id, name } : { kind: 'clear' }
                        }))
                      }}
                    >
                      <option value="">{isZh ? '默认' : 'Default'}</option>
                      {!hasSelectedOnPage ? (
                        <option value={selectedValue}>
                          {selectedValue} ({isZh ? '当前' : 'current'})
                        </option>
                      ) : null}
                      {choiceItems.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name}
                        </option>
                      ))}
                    </select>
                  </div>
                )
              })()
            : null}

          {!loading && lockReason === null && cap?.kind === 'modes'
            ? (() => {
                const selectedValue = currentModeValue(selection, staged)
                const hasSelectedOnPage =
                  !selectedValue || choiceItems.some((item) => item.id === selectedValue)
                if (choiceItems.length === 0 && !selectedValue) return null
                return (
                  <div className="nx-composer-model-field">
                    <label htmlFor="nx-session-mode-select">{tabLabel('modes')}</label>
                    <select
                      id="nx-session-mode-select"
                      data-testid="next-composer-mode-select"
                      className="nx-select nx-focusable"
                      value={selectedValue}
                      disabled={isSessionApplying}
                      onChange={(event) => {
                        const id = event.target.value
                        const name = choiceItems.find((item) => item.id === id)?.name ?? id
                        updateStaged((prev) => ({
                          ...prev,
                          mode: id ? { kind: 'set', id, name } : { kind: 'clear' }
                        }))
                      }}
                    >
                      <option value="">{isZh ? '默认' : 'Default'}</option>
                      {!hasSelectedOnPage ? (
                        <option value={selectedValue}>
                          {selectedValue} ({isZh ? '当前' : 'current'})
                        </option>
                      ) : null}
                      {choiceItems.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name}
                        </option>
                      ))}
                    </select>
                  </div>
                )
              })()
            : null}

          {!loading && lockReason === null && cap?.kind === 'options'
            ? optionItems.map((opt) => {
                const value = currentOptionValue(selection, staged, opt.id)
                if (opt.type === 'boolean') {
                  return (
                    <label
                      key={opt.id}
                      className="nx-composer-model-check"
                      data-testid={`next-composer-option-${opt.id}`}
                    >
                      <span>{opt.name}</span>
                      <input
                        type="checkbox"
                        checked={value === true}
                        disabled={isSessionApplying}
                        onChange={(event) =>
                          updateStaged((prev) => ({
                            ...prev,
                            options: { ...prev.options, [opt.id]: event.target.checked }
                          }))
                        }
                      />
                    </label>
                  )
                }
                const selectValue = typeof value === 'string' ? value : ''
                const hasValueOnPage =
                  !selectValue || (opt.choices ?? []).some((choice) => choice.value === selectValue)
                return (
                  <div key={opt.id} className="nx-composer-model-field">
                    <label htmlFor={`nx-session-opt-${opt.id}`}>{opt.name}</label>
                    <select
                      id={`nx-session-opt-${opt.id}`}
                      data-testid={`next-composer-option-${opt.id}`}
                      className="nx-select nx-focusable"
                      value={selectValue}
                      disabled={isSessionApplying}
                      onChange={(event) =>
                        updateStaged((prev) => ({
                          ...prev,
                          options: applyStagedSelectOption(prev.options, opt.id, event.target.value)
                        }))
                      }
                    >
                      <option value="">{isZh ? '默认' : 'Default'}</option>
                      {!hasValueOnPage ? (
                        <option value={selectValue}>
                          {selectValue} ({isZh ? '当前' : 'current'})
                        </option>
                      ) : null}
                      {(opt.choices ?? []).map((choice) => (
                        <option key={choice.value} value={choice.value}>
                          {choice.name}
                        </option>
                      ))}
                    </select>
                  </div>
                )
              })
            : null}

          {selectedAgent && (capPager.page > 0 || capPager.prev.length > 0 || capPager.next) ? (
            <div className="nx-composer-model-pager" data-testid="next-composer-cap-pager">
              {capPager.page > 0 ? (
                <button
                  type="button"
                  className="nx-btn-ghost nx-focusable"
                  disabled={loading || isSessionApplying}
                  onClick={() => void loadCapPage(selectedAgent, tab, emptyCursorPager(), true)}
                >
                  {copy.firstPage}
                </button>
              ) : null}
              <button
                type="button"
                className="nx-btn-ghost nx-focusable"
                disabled={loading || isSessionApplying || capPager.prev.length === 0}
                onClick={() =>
                  void loadCapPage(selectedAgent, tab, retreatCursorPager(capPager), true)
                }
              >
                {copy.prevPage}
              </button>
              <button
                type="button"
                className="nx-btn-ghost nx-focusable"
                disabled={loading || isSessionApplying || !capPager.next}
                onClick={() => {
                  const next = advanceCursorPager(capPager, capPager.next)
                  if (next) void loadCapPage(selectedAgent, tab, next, true)
                }}
              >
                {copy.nextPage}
              </button>
            </div>
          ) : null}

          {error ? (
            <p
              role="alert"
              className="nx-composer-model-note"
              data-tone="error"
              data-testid="next-composer-model-error"
            >
              {error}
            </p>
          ) : null}

          {notice ? (
            <p
              role="status"
              className="nx-composer-model-note"
              data-testid="next-composer-model-notice"
            >
              {notice}
            </p>
          ) : null}

          <div className="nx-composer-model-actions">
            <button type="button" className="nx-btn-ghost nx-focusable" onClick={closePopover}>
              {copy.dismiss}
            </button>
            {lockReason === null ? (
              <button
                type="button"
                className="nx-chip-toggle nx-focusable"
                data-testid="next-composer-model-apply"
                disabled={!canApply}
                onClick={() => void handleApply()}
              >
                {isSessionApplying
                  ? isZh
                    ? '应用中…'
                    : 'Applying…'
                  : isZh
                    ? '应用到当前会话'
                    : 'Apply'}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}
