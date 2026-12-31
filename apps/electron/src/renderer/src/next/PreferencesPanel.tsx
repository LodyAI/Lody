import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  MAX_GIT_IDENTITY_FIELD_BYTES,
  MAX_MCP_DEFAULT_IDS,
  MAX_PREF_TITLE_BYTES,
  MAX_PREF_TITLE_CHARS,
  buildHostSearchClear,
  buildHostSearchSet,
  buildMachineDefaultMcpChange,
  buildProjectDefaultMcpChange,
  buildSessionPinChange,
  buildSessionTitleSet,
  buildWorkspaceGitIdentityChange,
  mergePreferenceEntries,
  parseGitIdentityValue,
  parseMcpServerIdListInput,
  preferencesApi,
  reducePreferenceFailure,
  utf8Bytes,
  validatePrefId,
  validateSessionTitle,
  type GitIdentityDraft,
  type GitIdentityMode,
  type PreferenceEntry,
  type PreferenceGap,
  type PreferenceScope,
  type PreferencesCall
} from './preferences-api'
import { detectLocale } from './i18n'
import { ProjectPicker } from './ProjectPicker'
import {
  ToolPanel,
  toolError,
  useToolGeneration,
  type PanelProps,
  type ToolNotice
} from './WorkspaceTools'
import './preferences.css'

type ScopeTab = 'host' | 'session' | 'workspace' | 'machine' | 'project'
const TABS: readonly ScopeTab[] = ['host', 'session', 'workspace', 'machine', 'project']

const labels = {
  en: {
    host: 'Host',
    session: 'Session',
    workspace: 'Workspace',
    machine: 'Machine',
    project: 'Project',
    loading: 'Loading…',
    noSession: 'Select a conversation to view session preferences.',
    empty: 'No preferences available for this scope.',
    more: 'Load more',
    searchTitle: 'Conversation search index',
    searchEnable: 'Enable search',
    searchDisable: 'Disable search',
    searchReset: 'Reset to default',
    enabled: 'Enabled',
    disabled: 'Disabled',
    noCasNote: 'Local file write (unconditional, no version CAS).',
    titleLabel: 'Session title',
    titleSave: 'Save title',
    titleRestore: 'Use current',
    titleInvalid: 'Enter 1–200 characters (max 256 UTF-8 bytes, no control chars).',
    pinLabel: 'Pinned',
    pin: 'Pin',
    unpin: 'Unpin',
    clear: 'Reset',
    yes: 'Yes',
    no: 'No',
    unset: 'Not set',
    readOnly: 'Read only',
    archiveHint: 'Manage archive state via session actions.',
    titleSourceLabel: 'Title source',
    archivedLabel: 'Archived',
    applied: 'Saved.',
    unchanged: 'No change needed.',
    conflict: 'Changed elsewhere. Review the latest value before saving your draft.',
    projectLabel: 'Project ID',
    projectPlaceholder: 'Enter project ID to inspect',
    projectLoad: 'Check',
    projectEmpty: 'Enter a project ID to inspect available preferences.',
    mcpDefaultTitle: 'Default MCP servers',
    mcpMachineSource: 'Inherited from machine',
    mcpExplicitSource: 'Explicit override',
    mcpDefaultSource: 'Default enabled set',
    mcpNextTurn: 'Applies on next turn (CAS versioned).',
    mcpPlaceholder: 'Comma or newline separated MCP server IDs',
    mcpSave: 'Save defaults',
    mcpInvalid: 'Enter up to 64 valid server IDs (max 128 bytes each).',
    gitIdentityTitle: 'Git commit identity',
    gitIdentityNote: 'Self-only workspace setting, applies on next turn (CAS versioned).',
    gitIdentityDefault: 'Default',
    gitIdentityModeLabel: 'Commit identity mode',
    gitIdentityModes: {
      auto: 'Automatic',
      account: 'Lody account',
      github_noreply: 'GitHub anonymous (noreply)',
      custom: 'Custom name & email'
    } as Record<GitIdentityMode, string>,
    gitIdentityOverride: 'Override my machine Git config',
    gitIdentityName: 'Name',
    gitIdentityEmail: 'Email',
    gitIdentitySave: 'Save identity',
    gitIdentityInvalid:
      'Enter a valid name and commit email (max 256 bytes each; no control chars, <, >, local@lody.local, or missing-email.lody.invalid).'
  },
  zh: {
    host: '本机',
    session: '会话',
    workspace: '工作区',
    machine: '机器',
    project: '项目',
    loading: '正在加载…',
    noSession: '请先选择对话以查看会话偏好。',
    empty: '当前作用域暂无可用偏好。',
    more: '加载更多',
    searchTitle: '对话全文搜索索引',
    searchEnable: '启用搜索',
    searchDisable: '停用搜索',
    searchReset: '恢复默认',
    enabled: '已启用',
    disabled: '已停用',
    noCasNote: '本地文件无条件写入（不支持版本 CAS）。',
    titleLabel: '会话标题',
    titleSave: '保存标题',
    titleRestore: '恢复当前值',
    titleInvalid: '请输入 1–200 个字符（最多 256 字节，不含控制字符）。',
    pinLabel: '置顶',
    pin: '置顶',
    unpin: '取消置顶',
    clear: '重置',
    yes: '是',
    no: '否',
    unset: '未设置',
    readOnly: '只读',
    archiveHint: '归档状态请通过会话操作修改。',
    titleSourceLabel: '标题来源',
    archivedLabel: '已归档',
    applied: '已保存。',
    unchanged: '无变更。',
    conflict: '该字段已被其他操作修改，已保留草稿，请核对最新值后重试。',
    projectLabel: '项目 ID',
    projectPlaceholder: '输入项目 ID 以检查',
    projectLoad: '检查',
    projectEmpty: '输入项目 ID 后检查该作用域可用偏好。',
    mcpDefaultTitle: '默认 MCP 服务器',
    mcpMachineSource: '继承自机器默认',
    mcpExplicitSource: '显式覆盖',
    mcpDefaultSource: '系统默认集合',
    mcpNextTurn: '下一轮生效（支持版本 CAS）。',
    mcpPlaceholder: '逗号或换行分隔的 MCP 服务器 ID',
    mcpSave: '保存默认集合',
    mcpInvalid: '最多输入 64 个有效服务器 ID（每个最多 128 字节）。',
    gitIdentityTitle: 'Git 提交身份',
    gitIdentityNote: '仅影响当前成员在本工作区的提交，下一轮生效（支持版本 CAS）。',
    gitIdentityDefault: '默认',
    gitIdentityModeLabel: '提交身份模式',
    gitIdentityModes: {
      auto: '自动',
      account: 'Lody 账号',
      github_noreply: 'GitHub 匿名邮箱（noreply）',
      custom: '自定义姓名与邮箱'
    } as Record<GitIdentityMode, string>,
    gitIdentityOverride: '覆盖本机 Git 配置',
    gitIdentityName: '姓名',
    gitIdentityEmail: '邮箱',
    gitIdentitySave: '保存身份',
    gitIdentityInvalid:
      '请输入有效的姓名和提交邮箱（各最多 256 字节；不含控制字符、<、>、local@lody.local 或 missing-email.lody.invalid）。'
  }
}

type PrefClient = PanelProps['client'] & { preferences: PreferencesCall }

export function PreferencesPanel({ client, sessionId, onClose, onChange }: PanelProps) {
  const t = labels[detectLocale()]
  const generation = useToolGeneration()
  const titleId = useId()
  const gitModeId = useId()
  const gitNameId = useId()
  const gitEmailId = useId()
  const api = useMemo(
    () => preferencesApi(<T,>(data: unknown) => (client as PrefClient).preferences<T>(data)),
    [client]
  )

  const [tab, setTab] = useState<ScopeTab>('host')
  const [entries, setEntries] = useState<PreferenceEntry[]>([])
  const [gaps, setGaps] = useState<PreferenceGap[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [busy, setBusy] = useState<'list' | 'save' | null>(null)
  const [notice, setNotice] = useState<ToolNotice>(null)
  const [titleDraft, setTitleDraft] = useState<string | null>(null)
  const [mcpDraft, setMcpDraft] = useState<string | null>(null)
  const [gitIdentityDraft, setGitIdentityDraft] = useState<GitIdentityDraft | null>(null)
  const [projectQueryId, setProjectQueryId] = useState<string | null>(null)
  const [accessLost, setAccessLost] = useState(false)
  const loadedRef = useRef(false)
  const keepNoticeRef = useRef(false)

  function clearScopeState(clearProjectQuery = false) {
    loadedRef.current = false
    setEntries([])
    setGaps([])
    setNextCursor(null)
    setTitleDraft(null)
    setMcpDraft(null)
    setGitIdentityDraft(null)
    if (clearProjectQuery) {
      setProjectQueryId((cur) => {
        if (cur !== null && !client.revoked.aborted) keepNoticeRef.current = true
        return null
      })
    }
  }

  function handlePreferenceFailure(error: unknown, fallback: () => ToolNotice) {
    const reduced = reducePreferenceFailure(
      { entries, gaps, nextCursor, titleDraft, mcpDraft, gitIdentityDraft },
      error
    )
    if (reduced.accessLost) {
      setAccessLost(true)
      clearScopeState(true)
      setNotice(toolError(error))
      return
    }
    if (reduced.retryableConflict) {
      setNotice({ tone: 'warn', text: t.conflict })
      return
    }
    setNotice(fallback())
  }

  useEffect(() => {
    const onRevoked = () => {
      generation.current += 1
      setAccessLost(true)
      clearScopeState(true)
      setBusy(null)
      setNotice(toolError(new Error('unauthorized')))
    }
    if (client.revoked.aborted) {
      onRevoked()
      return
    }
    setAccessLost(false)
    client.revoked.addEventListener('abort', onRevoked, { once: true })
    return () => client.revoked.removeEventListener('abort', onRevoked)
  }, [client])

  function currentScope(activeTab: ScopeTab): PreferenceScope | null {
    switch (activeTab) {
      case 'host':
        return { kind: 'host' }
      case 'session':
        return sessionId ? { kind: 'session', sessionId } : null
      case 'workspace':
        return { kind: 'workspace' }
      case 'machine':
        return { kind: 'machine' }
      case 'project':
        return projectQueryId ? { kind: 'project', projectId: projectQueryId } : null
    }
  }

  async function loadScope(activeTab: ScopeTab, cursor?: string) {
    if (client.revoked.aborted) {
      setAccessLost(true)
      clearScopeState(true)
      setBusy(null)
      setNotice(toolError(new Error('unauthorized')))
      return
    }
    const scope = currentScope(activeTab)
    if (!scope) {
      setEntries([])
      setGaps([])
      setNextCursor(null)
      setBusy(null)
      return
    }
    const id = ++generation.current
    setBusy('list')
    if (!cursor) setNotice(null)
    try {
      const res = await api.list(scope, { limit: 20, cursor })
      if (generation.current !== id) return
      setAccessLost(false)
      loadedRef.current = true
      setEntries((prev) => (cursor ? mergePreferenceEntries(prev, res.items) : res.items))
      setGaps(res.gaps)
      setNextCursor(res.nextCursor)
    } catch (error) {
      if (generation.current !== id) return
      handlePreferenceFailure(error, () => toolError(error))
    } finally {
      if (generation.current === id) setBusy(null)
    }
  }

  useEffect(() => {
    clearScopeState()
    if (client.revoked.aborted) {
      keepNoticeRef.current = false
      return
    }
    if (keepNoticeRef.current) {
      keepNoticeRef.current = false
      return
    }
    setNotice(null)
    void loadScope(tab)
  }, [api, client, sessionId, tab, projectQueryId])

  async function apply(
    scope: PreferenceScope,
    changes: Parameters<typeof api.change>[1],
    submittedTitle?: string,
    submittedMcp?: string,
    submittedGit?: GitIdentityDraft | 'clear'
  ) {
    if (busy || accessLost || client.revoked.aborted) return
    const id = ++generation.current
    setBusy('save')
    setNotice(null)
    try {
      const res = await api.change(scope, changes)
      if (generation.current !== id) return
      setEntries((prev) => mergePreferenceEntries(prev, res.items))
      if (res.status === 'conflict') {
        setNotice({ tone: 'warn', text: t.conflict })
        return
      }
      if (submittedTitle !== undefined && res.status === 'applied') {
        setTitleDraft((cur) => (cur === submittedTitle ? null : cur))
      }
      if (submittedMcp !== undefined && res.status === 'applied') {
        setMcpDraft((cur) => (cur === submittedMcp ? null : cur))
      }
      if (submittedGit !== undefined && res.status === 'applied') {
        setGitIdentityDraft((cur) =>
          submittedGit === 'clear' || cur === submittedGit ? null : cur
        )
      }
      setNotice({ tone: 'ok', text: res.status === 'applied' ? t.applied : t.unchanged })
      if (res.status === 'applied') onChange()
    } catch (error) {
      if (generation.current !== id) return
      handlePreferenceFailure(error, () =>
        submittedTitle !== undefined && error instanceof Error && error.message === 'invalidRequest'
          ? { tone: 'error', text: t.titleInvalid }
          : submittedMcp !== undefined &&
              error instanceof Error &&
              error.message === 'invalidRequest'
            ? { tone: 'error', text: t.mcpInvalid }
            : submittedGit !== undefined &&
                error instanceof Error &&
                error.message === 'invalidRequest'
              ? { tone: 'error', text: t.gitIdentityInvalid }
              : toolError(error)
      )
    } finally {
      if (generation.current === id) setBusy(null)
    }
  }

  function onTabKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    if (!step && event.key !== 'Home' && event.key !== 'End') return
    event.preventDefault()
    const index = TABS.indexOf(tab)
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? TABS.length - 1
          : (index + step + TABS.length) % TABS.length
    const nextTab = TABS[next]
    if (!nextTab) return
    setTab(nextTab)
    event.currentTarget
      .querySelector<HTMLButtonElement>(`[data-testid="next-pref-tab-${nextTab}"]`)
      ?.focus()
  }

  const byKey = new Map(entries.map((entry) => [entry.key, entry]))
  const searchEntry = byKey.get('conversationSearch.enabled')
  const gitIdentityEntry = byKey.get('workspace.gitIdentity')
  const machineMcpEntry = byKey.get('machine.defaultMcpServerIds')
  const projectMcpEntry = byKey.get('project.defaultMcpServerIds')
  const titleEntry = byKey.get('session.title')
  const pinEntry = byKey.get('session.isPinned')
  const titleSourceEntry = byKey.get('session.titleSource')
  const archivedEntry = byKey.get('session.isArchived')
  const currentGitIdentity = parseGitIdentityValue(gitIdentityEntry?.effective)
  const gitIdentityValue: GitIdentityDraft = gitIdentityDraft ?? {
    mode: currentGitIdentity.mode,
    overrideMyMachine: currentGitIdentity.overrideMyMachine,
    customName: currentGitIdentity.customName ?? '',
    customEmail: currentGitIdentity.customEmail ?? ''
  }
  const activeMcpEntry =
    tab === 'machine' ? machineMcpEntry : tab === 'project' ? projectMcpEntry : undefined
  const activeMcpIds = Array.isArray(activeMcpEntry?.effective)
    ? activeMcpEntry.effective.filter((x): x is string => typeof x === 'string')
    : []
  const mcpValue = mcpDraft ?? activeMcpIds.join('\n')
  const parsedMcpCount = (() => {
    const trimmed = mcpValue.trim()
    return trimmed ? trimmed.split(/[\s,]+/).filter(Boolean).length : 0
  })()
  const titleValue =
    titleDraft ?? (typeof titleEntry?.effective === 'string' ? titleEntry.effective : '')
  const trimmedTitle = titleValue.trim()
  const scope = currentScope(tab)
  const canRefresh = Boolean(scope) && busy === null && !accessLost && !client.revoked.aborted

  return (
    <ToolPanel
      tool="preferences"
      onClose={onClose}
      notice={notice}
      refresh={canRefresh ? () => void loadScope(tab) : null}
    >
      <div className="nx-pref-tabs" role="tablist" aria-label={tab} onKeyDown={onTabKeyDown}>
        {TABS.map((item) => (
          <button
            key={item}
            type="button"
            role="tab"
            aria-selected={tab === item}
            tabIndex={tab === item ? 0 : -1}
            data-testid={`next-pref-tab-${item}`}
            className="nx-pref-tab nx-focusable"
            onClick={() => setTab(item)}
          >
            {t[item]}
          </button>
        ))}
      </div>

      <div className="nx-pref-body" role="tabpanel" aria-busy={busy !== null}>
        {tab === 'project' && (
          <ProjectPicker
            client={client}
            value={projectQueryId}
            disabled={busy !== null}
            testIdPrefix="next-pref-project"
            onSelect={(picked) => {
              setEntries([])
              setGaps([])
              setNextCursor(null)
              setMcpDraft(null)
              setNotice(null)
              if (!picked) {
                setProjectQueryId(null)
                return
              }
              try {
                const valid = validatePrefId(picked)
                setProjectQueryId(valid)
              } catch {
                setProjectQueryId(null)
                setNotice({ tone: 'error', text: t.projectEmpty })
              }
            }}
          />
        )}

        {tab === 'session' && !sessionId ? (
          <p className="nx-pref-empty">{t.noSession}</p>
        ) : tab === 'project' && !projectQueryId ? (
          <p className="nx-pref-empty">{t.projectEmpty}</p>
        ) : busy === 'list' && !loadedRef.current ? (
          <p className="nx-pref-empty" role="status">
            {t.loading}
          </p>
        ) : (
          <>
            {searchEntry && (
              <div className="nx-pref-card">
                <div className="nx-pref-row">
                  <strong>{t.searchTitle}</strong>
                  <span data-testid="next-pref-search-state" className="nx-pref-meta">
                    {searchEntry.effective === true ? t.enabled : t.disabled}
                  </span>
                </div>
                <p className="nx-pref-meta">{t.noCasNote}</p>
                <div className="nx-pref-actions">
                  <button
                    type="button"
                    className="nx-btn-ghost nx-focusable"
                    data-testid="next-pref-search-toggle"
                    disabled={busy !== null}
                    onClick={() =>
                      void apply({ kind: 'host' }, [
                        buildHostSearchSet(searchEntry.effective !== true)
                      ])
                    }
                  >
                    {searchEntry.effective === true ? t.searchDisable : t.searchEnable}
                  </button>
                  <button
                    type="button"
                    className="nx-btn-ghost nx-focusable"
                    data-testid="next-pref-search-reset"
                    disabled={busy !== null}
                    onClick={() => void apply({ kind: 'host' }, [buildHostSearchClear()])}
                  >
                    {t.searchReset}
                  </button>
                </div>
              </div>
            )}

            {gitIdentityEntry && tab === 'workspace' && (
              <div className="nx-pref-card" data-testid="next-pref-git-identity">
                <div className="nx-pref-row">
                  <strong>{t.gitIdentityTitle}</strong>
                  <span className="nx-pref-meta" data-testid="next-pref-git-identity-source">
                    {gitIdentityEntry.source === 'explicit'
                      ? t.mcpExplicitSource
                      : t.gitIdentityDefault}
                  </span>
                </div>
                <p className="nx-pref-meta">{t.gitIdentityNote}</p>
                <div className="nx-pref-field">
                  <label htmlFor={gitModeId} className="nx-pref-label">
                    {t.gitIdentityModeLabel}
                  </label>
                  <select
                    id={gitModeId}
                    className="nx-pref-select nx-focusable"
                    data-testid="next-pref-git-identity-mode"
                    value={gitIdentityValue.mode}
                    disabled={busy !== null || !gitIdentityEntry.version}
                    onChange={(event) => {
                      const mode = event.target.value as GitIdentityMode
                      setGitIdentityDraft({ ...gitIdentityValue, mode })
                    }}
                  >
                    {(['auto', 'account', 'github_noreply', 'custom'] as const).map((mode) => (
                      <option key={mode} value={mode}>
                        {t.gitIdentityModes[mode]}
                      </option>
                    ))}
                  </select>
                </div>
                <label className="nx-pref-checkbox">
                  <input
                    type="checkbox"
                    className="nx-focusable"
                    data-testid="next-pref-git-identity-override"
                    checked={gitIdentityValue.overrideMyMachine}
                    disabled={busy !== null || !gitIdentityEntry.version}
                    onChange={(event) =>
                      setGitIdentityDraft({
                        ...gitIdentityValue,
                        overrideMyMachine: event.target.checked
                      })
                    }
                  />
                  <span>{t.gitIdentityOverride}</span>
                </label>
                {gitIdentityValue.mode === 'custom' && (
                  <div className="nx-pref-grid">
                    <div className="nx-pref-field">
                      <label htmlFor={gitNameId} className="nx-pref-label">
                        {t.gitIdentityName} · {utf8Bytes(gitIdentityValue.customName.trim())}/
                        {MAX_GIT_IDENTITY_FIELD_BYTES}B
                      </label>
                      <input
                        id={gitNameId}
                        className="nx-pref-input nx-focusable"
                        data-testid="next-pref-git-identity-name"
                        value={gitIdentityValue.customName}
                        placeholder={t.gitIdentityName}
                        disabled={busy !== null || !gitIdentityEntry.version}
                        onChange={(event) =>
                          setGitIdentityDraft({
                            ...gitIdentityValue,
                            customName: event.target.value
                          })
                        }
                      />
                    </div>
                    <div className="nx-pref-field">
                      <label htmlFor={gitEmailId} className="nx-pref-label">
                        {t.gitIdentityEmail} · {utf8Bytes(gitIdentityValue.customEmail.trim())}/
                        {MAX_GIT_IDENTITY_FIELD_BYTES}B
                      </label>
                      <input
                        id={gitEmailId}
                        type="email"
                        className="nx-pref-input nx-focusable"
                        data-testid="next-pref-git-identity-email"
                        value={gitIdentityValue.customEmail}
                        placeholder="name@example.com"
                        disabled={busy !== null || !gitIdentityEntry.version}
                        onChange={(event) =>
                          setGitIdentityDraft({
                            ...gitIdentityValue,
                            customEmail: event.target.value
                          })
                        }
                      />
                    </div>
                  </div>
                )}
                <div className="nx-pref-actions">
                  <button
                    type="button"
                    className="nx-btn-ghost nx-focusable"
                    data-testid="next-pref-git-identity-save"
                    disabled={busy !== null || !gitIdentityEntry.version}
                    onClick={() => {
                      if (!gitIdentityEntry.version) return
                      const submitted = gitIdentityValue
                      try {
                        const input =
                          submitted.mode === 'custom'
                            ? {
                                mode: 'custom' as const,
                                overrideMyMachine: submitted.overrideMyMachine,
                                customName: submitted.customName,
                                customEmail: submitted.customEmail
                              }
                            : {
                                mode: submitted.mode,
                                overrideMyMachine: submitted.overrideMyMachine
                              }
                        const change = buildWorkspaceGitIdentityChange(
                          input,
                          gitIdentityEntry.version
                        )
                        void apply({ kind: 'workspace' }, [change], undefined, undefined, submitted)
                      } catch {
                        setNotice({ tone: 'error', text: t.gitIdentityInvalid })
                      }
                    }}
                  >
                    {t.gitIdentitySave}
                  </button>
                  <button
                    type="button"
                    className="nx-btn-ghost nx-focusable"
                    data-testid="next-pref-git-identity-clear"
                    disabled={busy !== null || !gitIdentityEntry.version}
                    onClick={() => {
                      if (!gitIdentityEntry.version) return
                      const change = buildWorkspaceGitIdentityChange(
                        'clear',
                        gitIdentityEntry.version
                      )
                      void apply({ kind: 'workspace' }, [change], undefined, undefined, 'clear')
                    }}
                  >
                    {t.clear}
                  </button>
                  {gitIdentityDraft !== null && (
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      data-testid="next-pref-git-identity-restore"
                      disabled={busy !== null}
                      onClick={() => setGitIdentityDraft(null)}
                    >
                      {t.titleRestore}
                    </button>
                  )}
                </div>
              </div>
            )}

            {activeMcpEntry && scope && (scope.kind === 'machine' || scope.kind === 'project') && (
              <div className="nx-pref-card" data-testid={`next-pref-mcp-${scope.kind}`}>
                <div className="nx-pref-row">
                  <strong>{t.mcpDefaultTitle}</strong>
                  <span className="nx-pref-meta">
                    {activeMcpEntry.source === 'machine'
                      ? t.mcpMachineSource
                      : activeMcpEntry.source === 'explicit'
                        ? t.mcpExplicitSource
                        : t.mcpDefaultSource}{' '}
                    · {parsedMcpCount}/{MAX_MCP_DEFAULT_IDS}
                  </span>
                </div>
                <p className="nx-pref-meta">{t.mcpNextTurn}</p>
                <textarea
                  className="nx-pref-textarea nx-focusable"
                  data-testid={`next-pref-mcp-input-${scope.kind}`}
                  rows={3}
                  value={mcpValue}
                  placeholder={t.mcpPlaceholder}
                  disabled={busy !== null || !activeMcpEntry.version}
                  onChange={(event) => setMcpDraft(event.target.value)}
                />
                <div className="nx-pref-actions">
                  <button
                    type="button"
                    className="nx-btn-ghost nx-focusable"
                    data-testid={`next-pref-mcp-save-${scope.kind}`}
                    disabled={busy !== null || !activeMcpEntry.version}
                    onClick={() => {
                      if (!activeMcpEntry.version) return
                      try {
                        const ids = parseMcpServerIdListInput(mcpValue)
                        const change =
                          scope.kind === 'machine'
                            ? buildMachineDefaultMcpChange(ids, activeMcpEntry.version)
                            : buildProjectDefaultMcpChange(ids, activeMcpEntry.version)
                        void apply(scope, [change], undefined, mcpValue)
                      } catch {
                        setNotice({ tone: 'error', text: t.mcpInvalid })
                      }
                    }}
                  >
                    {t.mcpSave}
                  </button>
                  <button
                    type="button"
                    className="nx-btn-ghost nx-focusable"
                    data-testid={`next-pref-mcp-clear-${scope.kind}`}
                    disabled={busy !== null || !activeMcpEntry.version}
                    onClick={() => {
                      if (!activeMcpEntry.version) return
                      const change =
                        scope.kind === 'machine'
                          ? buildMachineDefaultMcpChange('clear', activeMcpEntry.version)
                          : buildProjectDefaultMcpChange('clear', activeMcpEntry.version)
                      void apply(scope, [change], undefined, mcpValue)
                    }}
                  >
                    {t.clear}
                  </button>
                  {mcpDraft !== null && (
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      disabled={busy !== null}
                      onClick={() => setMcpDraft(null)}
                    >
                      {t.titleRestore}
                    </button>
                  )}
                </div>
              </div>
            )}

            {titleEntry && sessionId && (
              <div className="nx-pref-card">
                <div className="nx-pref-row">
                  <label htmlFor={titleId}>
                    <strong>{t.titleLabel}</strong>
                  </label>
                  <span className="nx-pref-meta">
                    {Array.from(trimmedTitle).length}/{MAX_PREF_TITLE_CHARS} ·{' '}
                    {utf8Bytes(trimmedTitle)}/{MAX_PREF_TITLE_BYTES}B
                  </span>
                </div>
                <div className="nx-pref-meta" data-testid="next-pref-title-value">
                  {typeof titleEntry.effective === 'string' ? titleEntry.effective : t.unset}
                </div>
                <input
                  id={titleId}
                  className="nx-pref-input nx-focusable"
                  data-testid="next-pref-title-input"
                  value={titleValue}
                  disabled={busy !== null || !titleEntry.version}
                  onChange={(event) => setTitleDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (
                      event.key === 'Enter' &&
                      !event.nativeEvent.isComposing &&
                      titleEntry.version
                    ) {
                      event.preventDefault()
                      try {
                        const change = buildSessionTitleSet(titleValue, titleEntry.version)
                        void apply({ kind: 'session', sessionId }, [change], titleValue)
                      } catch {
                        setNotice({ tone: 'error', text: t.titleInvalid })
                      }
                    }
                  }}
                />
                <div className="nx-pref-actions">
                  <button
                    type="button"
                    className="nx-btn-ghost nx-focusable"
                    data-testid="next-pref-title-save"
                    disabled={busy !== null || !titleEntry.version || !trimmedTitle}
                    onClick={() => {
                      if (!titleEntry.version) return
                      try {
                        validateSessionTitle(titleValue)
                        const change = buildSessionTitleSet(titleValue, titleEntry.version)
                        void apply({ kind: 'session', sessionId }, [change], titleValue)
                      } catch {
                        setNotice({ tone: 'error', text: t.titleInvalid })
                      }
                    }}
                  >
                    {t.titleSave}
                  </button>
                  {titleDraft !== null && (
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      data-testid="next-pref-title-restore"
                      disabled={busy !== null}
                      onClick={() => setTitleDraft(null)}
                    >
                      {t.titleRestore}
                    </button>
                  )}
                </div>
              </div>
            )}

            {pinEntry && sessionId && (
              <div className="nx-pref-card">
                <div className="nx-pref-row">
                  <strong>{t.pinLabel}</strong>
                  <span data-testid="next-pref-pin-state" className="nx-pref-meta">
                    {pinEntry.effective === true ? t.yes : t.no}
                  </span>
                </div>
                <div className="nx-pref-actions">
                  <button
                    type="button"
                    className="nx-btn-ghost nx-focusable"
                    data-testid="next-pref-pin-toggle"
                    disabled={busy !== null || !pinEntry.version}
                    onClick={() =>
                      pinEntry.version &&
                      void apply({ kind: 'session', sessionId }, [
                        buildSessionPinChange(pinEntry.effective !== true, pinEntry.version)
                      ])
                    }
                  >
                    {pinEntry.effective === true ? t.unpin : t.pin}
                  </button>
                  <button
                    type="button"
                    className="nx-btn-ghost nx-focusable"
                    data-testid="next-pref-pin-clear"
                    disabled={busy !== null || !pinEntry.version}
                    onClick={() =>
                      pinEntry.version &&
                      void apply({ kind: 'session', sessionId }, [
                        buildSessionPinChange('clear', pinEntry.version)
                      ])
                    }
                  >
                    {t.clear}
                  </button>
                </div>
              </div>
            )}

            {[titleSourceEntry, archivedEntry].map((entry) =>
              entry ? (
                <div
                  key={entry.key}
                  className="nx-pref-card nx-pref-row"
                  data-testid={`next-pref-readonly-${entry.key}`}
                >
                  <div>
                    <strong>
                      {entry.key === 'session.titleSource' ? t.titleSourceLabel : t.archivedLabel}
                    </strong>
                    <span className="nx-pref-meta"> · {t.readOnly}</span>
                    {entry.key === 'session.isArchived' && (
                      <div className="nx-pref-meta">{t.archiveHint}</div>
                    )}
                  </div>
                  <span className="nx-pref-meta">
                    {entry.key === 'session.isArchived'
                      ? entry.effective === true
                        ? t.yes
                        : t.no
                      : typeof entry.effective === 'string'
                        ? entry.effective
                        : t.unset}
                  </span>
                </div>
              ) : null
            )}

            {gaps.length > 0 && (
              <div className="nx-pref-card" data-testid="next-pref-gaps">
                {gaps.map((gap) => (
                  <div key={gap.scope} data-testid={`next-pref-gap-${gap.scope}`}>
                    <strong>{gap.reason}</strong>
                    <p className="nx-pref-meta">{gap.detail}</p>
                  </div>
                ))}
              </div>
            )}

            {entries.length === 0 && gaps.length === 0 && loadedRef.current && (
              <p className="nx-pref-empty">{t.empty}</p>
            )}

            {nextCursor && (
              <button
                type="button"
                className="nx-btn-ghost nx-focusable"
                data-testid="next-pref-more"
                disabled={busy !== null}
                onClick={() => void loadScope(tab, nextCursor)}
              >
                {t.more}
              </button>
            )}
          </>
        )}
      </div>
    </ToolPanel>
  )
}
