import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { AgentConfigItem } from './agents-api'
import {
  CATALOG_DEFAULT_LIMIT,
  CATALOG_MAX_DESC_CHARS,
  CATALOG_MAX_EMOJI_CHARS,
  CATALOG_MAX_ID_BYTES,
  CATALOG_MAX_NAME_CHARS,
  CATALOG_MAX_PROMPT_BYTES,
  buildMcpUpdateFields,
  buildRoleUpdateFields,
  buildShortcutUpdateFields,
  catalogApi,
  mcpDraftFromItem,
  normalizeCatalogError,
  roleDraftFromItem,
  shortcutDraftFromItem,
  type CatalogCapabilities,
  type CatalogItem,
  type CatalogKind,
  type CatalogVisibility,
  type McpCatalogItem,
  type McpDraft,
  type RoleCatalogItem,
  type RoleDraft,
  type ShortcutCatalogItem,
  type ShortcutDraft
} from './catalog-api'
import { detectLocale } from './i18n'
import {
  ToolPanel,
  toolError,
  useToolGeneration,
  type PanelProps,
  type ToolNotice
} from './WorkspaceTools'
import './catalog.css'

const KINDS: readonly CatalogKind[] = ['mcp', 'role', 'shortcut']

const labels = {
  en: {
    title: 'Catalog',
    tabs: { mcp: 'MCP', role: 'Roles', shortcut: 'Shortcuts' },
    empty: {
      mcp: 'No MCP servers configured in this workspace.',
      role: 'No roles configured in this workspace.',
      shortcut: 'No prompt shortcuts configured in this workspace.'
    },
    loading: 'Loading…',
    loadingDetail: 'Loading details…',
    firstPage: 'First page',
    nextPage: 'Next page',
    total: (n: number) => `${n} total`,
    newRole: 'New role',
    cancel: 'Cancel',
    create: 'Create',
    save: 'Save',
    saving: 'Saving…',
    delete: 'Delete',
    confirmDelete: 'Confirm delete',
    details: 'Details',
    readOnly: 'Read-only',
    legacyReadOnly: 'Legacy format · read-only',
    bodyReadOnly: 'Body read-only',
    enabledDefault: 'Enabled by default',
    name: 'Name',
    id: 'ID',
    description: 'Description',
    emoji: 'Emoji',
    visibility: 'Visibility',
    scope: 'Scope',
    promptPrefix: 'Prompt prefix',
    private: 'Private',
    workspace: 'Workspace',
    agent: 'Local agent',
    selectAgent: 'Select an agent',
    loadMoreAgents: 'More agents',
    noAgents: 'No enabled local agent is ready to bind a new role.',
    targets: 'Targets',
    revision: 'Revision',
    slug: 'Slug',
    bodyDocId: 'Body doc',
    owner: 'Owner',
    createdBy: 'Created by',
    updatedAt: 'Updated',
    flags: {
      hasCommand: 'Command configured',
      hasUrl: 'URL configured',
      hasEnv: 'Env configured',
      hasHeaders: 'Headers configured',
      hasBearerToken: 'Bearer token configured'
    },
    noneConfigured: 'No connection details recorded',
    deleteWarn: 'Delete this item from the workspace?',
    shortcutDeleteWarn: 'This writes a deletion tombstone to the shortcut index.',
    staleTitle: 'Item changed remotely. Your draft is preserved.',
    checkLatest: 'Check latest',
    useLatest: 'Discard draft',
    rebase: 'Keep draft with latest version',
    latestName: 'Latest name',
    saved: 'Saved.',
    created: 'Role created.',
    deleted: 'Deleted.',
    invalid: 'Check the highlighted constraints and try again.',
    closed: 'Connection closed.',
    noChanges: 'No changes to save.'
  },
  zh: {
    title: '扩展目录',
    tabs: { mcp: 'MCP', role: '角色', shortcut: '快捷指令' },
    empty: {
      mcp: '当前工作区暂无 MCP 服务。',
      role: '当前工作区暂无角色。',
      shortcut: '当前工作区暂无快捷指令。'
    },
    loading: '加载中…',
    loadingDetail: '正在加载详情…',
    firstPage: '首页',
    nextPage: '下一页',
    total: (n: number) => `共 ${n} 项`,
    newRole: '新建角色',
    cancel: '取消',
    create: '创建',
    save: '保存',
    saving: '保存中…',
    delete: '删除',
    confirmDelete: '确认删除',
    details: '详情',
    readOnly: '只读',
    legacyReadOnly: '旧格式 · 只读',
    bodyReadOnly: '正文只读',
    enabledDefault: '默认启用',
    name: '名称',
    id: 'ID',
    description: '描述',
    emoji: '表情符号',
    visibility: '可见性',
    scope: '范围',
    promptPrefix: '提示词前缀',
    private: '私有',
    workspace: '工作区',
    agent: '本机 Agent',
    selectAgent: '选择 Agent',
    loadMoreAgents: '更多 Agent',
    noAgents: '暂无可用于绑定新角色的已启用本机 Agent。',
    targets: '绑定目标',
    revision: '修订',
    slug: '标识',
    bodyDocId: '正文文档',
    owner: '所有者',
    createdBy: '创建者',
    updatedAt: '更新时间',
    flags: {
      hasCommand: '已配置命令',
      hasUrl: '已配置地址',
      hasEnv: '已配置环境变量',
      hasHeaders: '已配置请求头',
      hasBearerToken: '已配置令牌'
    },
    noneConfigured: '未记录连接信息',
    deleteWarn: '确定从工作区删除此项？',
    shortcutDeleteWarn: '将在快捷指令索引中写入删除墓碑。',
    staleTitle: '远端版本已变更，已保留你的草稿。',
    checkLatest: '查看最新',
    useLatest: '放弃草稿',
    rebase: '用最新版本继续编辑',
    latestName: '最新名称',
    saved: '已保存。',
    created: '角色已创建。',
    deleted: '已删除。',
    invalid: '请检查字段格式与长度限制后重试。',
    closed: '连接已关闭。',
    noChanges: '没有可保存的变更。'
  }
}

type ConflictState = {
  kind: CatalogKind
  id: string
  latest: CatalogItem | null
  checking: boolean
}

type AgentPageState = {
  items: AgentConfigItem[]
  next: string | null
  selected: AgentConfigItem | null
  loading: boolean
  loaded: boolean
  error: boolean
}

const emptyAgentPage: AgentPageState = {
  items: [],
  next: null,
  selected: null,
  loading: false,
  loaded: false,
  error: false
}

function noticeFromError(error: unknown, t: (typeof labels)['en']): NonNullable<ToolNotice> {
  const code = normalizeCatalogError(error)
  if (code === 'invalidRequest') return { tone: 'error', text: t.invalid }
  if (code === 'closed') return { tone: 'error', text: t.closed }
  return toolError(code ? new Error(code) : error)
}

function formatTimestamp(ms: number | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null
  try {
    return new Date(ms).toLocaleString()
  } catch {
    return null
  }
}

export function CatalogPanel({ client, sessionId, onClose, onChange }: PanelProps) {
  const t = labels[detectLocale()]
  const generation = useToolGeneration()
  const detailGen = useRef(0)
  const agentGen = useRef(0)
  const api = useMemo(() => catalogApi(client.catalog), [client.catalog])

  const [kind, setKind] = useState<CatalogKind>('mcp')
  const [items, setItems] = useState<CatalogItem[]>([])
  const [total, setTotal] = useState(0)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [capabilities, setCapabilities] = useState<CatalogCapabilities | null>(null)
  const [listBusy, setListBusy] = useState(false)
  const [listLoaded, setListLoaded] = useState(false)
  const [listError, setListError] = useState(false)
  const [notice, setNotice] = useState<ToolNotice>(null)

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [detail, setDetail] = useState<CatalogItem | null>(null)
  const [detailBusy, setDetailBusy] = useState(false)
  const [mcpDraft, setMcpDraft] = useState<McpDraft | null>(null)
  const [roleDraft, setRoleDraft] = useState<RoleDraft | null>(null)
  const [shortcutDraft, setShortcutDraft] = useState<ShortcutDraft | null>(null)
  const [mutating, setMutating] = useState<'save' | 'delete' | 'create' | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [conflict, setConflict] = useState<ConflictState | null>(null)

  const [creating, setCreating] = useState(false)
  const [newId, setNewId] = useState('')
  const [newName, setNewName] = useState('')
  const [newDesc, setNewDesc] = useState('')
  const [newEmoji, setNewEmoji] = useState('')
  const [newVisibility, setNewVisibility] = useState<CatalogVisibility>('private')
  const [newPrompt, setNewPrompt] = useState('')
  const [agentPage, setAgentPage] = useState<AgentPageState>(emptyAgentPage)

  function clearSelection() {
    detailGen.current += 1
    setSelectedId(null)
    setDetail(null)
    setDetailBusy(false)
    setMcpDraft(null)
    setRoleDraft(null)
    setShortcutDraft(null)
    setConfirmDeleteId(null)
    setConflict(null)
  }

  function applyDraft(targetKind: CatalogKind, item: CatalogItem) {
    if (targetKind === 'mcp') setMcpDraft(mcpDraftFromItem(item as McpCatalogItem))
    else if (targetKind === 'role') setRoleDraft(roleDraftFromItem(item as RoleCatalogItem))
    else setShortcutDraft(shortcutDraftFromItem(item as ShortcutCatalogItem))
  }

  async function loadPage(targetKind: CatalogKind, after?: string) {
    const gen = ++generation.current
    setListBusy(true)
    setListError(false)
    try {
      const result = await api.list(targetKind, after, CATALOG_DEFAULT_LIMIT)
      if (generation.current !== gen) return
      setItems(result.items)
      setTotal(result.total)
      setNextCursor(result.next)
      setCapabilities(result.capabilities)
      setListLoaded(true)
    } catch (error) {
      if (generation.current !== gen) return
      setItems([])
      setTotal(0)
      setNextCursor(null)
      setListLoaded(false)
      setListError(true)
      setNotice(noticeFromError(error, t))
    } finally {
      if (generation.current === gen) setListBusy(false)
    }
  }

  useEffect(() => {
    clearSelection()
    setCreating(false)
    setMutating(null)
    setNotice(null)
    setItems([])
    setNextCursor(null)
    setTotal(0)
    setCapabilities(null)
    setListLoaded(false)
    void loadPage(kind)
    return () => {
      detailGen.current += 1
      agentGen.current += 1
    }
  }, [api, kind])

  async function openDetail(id: string) {
    const dGen = ++detailGen.current
    const pGen = generation.current
    setCreating(false)
    setSelectedId(id)
    setDetail(null)
    setDetailBusy(true)
    setConfirmDeleteId(null)
    setConflict(null)
    setNotice(null)
    try {
      const result = await api.detail(kind, id)
      if (generation.current !== pGen || detailGen.current !== dGen) return
      setDetail(result.item)
      applyDraft(kind, result.item)
    } catch (error) {
      if (generation.current !== pGen || detailGen.current !== dGen) return
      setDetail(null)
      setNotice(noticeFromError(error, t))
    } finally {
      if (generation.current === pGen && detailGen.current === dGen) setDetailBusy(false)
    }
  }

  async function loadAgents(after?: string) {
    const aGen = ++agentGen.current
    const pGen = generation.current
    setAgentPage((prev) => ({ ...prev, loading: true, error: false }))
    try {
      const result = await client.agents.list(after, CATALOG_DEFAULT_LIMIT, sessionId ?? undefined)
      if (generation.current !== pGen || agentGen.current !== aGen) return
      const eligible = result.items.filter((a) => a.enabled && !a.needsReview)
      setAgentPage((prev) => ({
        items: eligible,
        next: result.next,
        selected:
          prev.selected ??
          (after === undefined && eligible.length === 1 && !result.next ? eligible[0] : null),
        loading: false,
        loaded: true,
        error: false
      }))
    } catch (error) {
      if (generation.current !== pGen || agentGen.current !== aGen) return
      setAgentPage((prev) => ({ ...prev, loading: false, loaded: true, error: true }))
      setNotice(noticeFromError(error, t))
    }
  }

  function openCreate() {
    clearSelection()
    setNotice(null)
    setCreating(true)
    setNewId('')
    setNewName('')
    setNewDesc('')
    setNewEmoji('')
    setNewVisibility('private')
    setNewPrompt('')
    setAgentPage(emptyAgentPage)
    void loadAgents()
  }

  async function submitCreate() {
    if (mutating || !agentPage.selected) return
    const pGen = generation.current
    setMutating('create')
    setNotice(null)
    try {
      const result = await api.createRole({
        id: newId,
        name: newName,
        description: newDesc,
        promptPrefix: newPrompt,
        visibility: newVisibility,
        ...(newEmoji.trim() ? { emoji: newEmoji } : {}),
        machineId: client.machineId,
        agentConfigId: agentPage.selected.id
      })
      if (generation.current !== pGen) return
      setCreating(false)
      setSelectedId(result.item.id)
      setDetail(result.item)
      applyDraft('role', result.item)
      setNotice({ tone: 'ok', text: t.created })
      setMutating(null)
      onChange()
      void loadPage('role')
    } catch (error) {
      if (generation.current !== pGen) return
      setNotice(noticeFromError(error, t))
    } finally {
      if (generation.current === pGen) setMutating(null)
    }
  }

  function computeDirty(): boolean {
    if (!detail || !detail.editable) return false
    try {
      if (kind === 'mcp' && mcpDraft) {
        return buildMcpUpdateFields(detail as McpCatalogItem, mcpDraft) !== null
      }
      if (kind === 'role' && roleDraft) {
        return buildRoleUpdateFields(detail as RoleCatalogItem, roleDraft) !== null
      }
      if (kind === 'shortcut' && shortcutDraft) {
        return buildShortcutUpdateFields(detail as ShortcutCatalogItem, shortcutDraft) !== null
      }
    } catch {
      return true
    }
    return false
  }

  async function submitSave() {
    if (!detail || !detail.editable || mutating) return
    const pGen = generation.current
    const dGen = detailGen.current
    const targetId = detail.id
    const targetVersion = detail.version
    let run: (() => Promise<{ item: CatalogItem }>) | null = null
    try {
      if (kind === 'mcp' && mcpDraft) {
        const patch = buildMcpUpdateFields(detail as McpCatalogItem, mcpDraft)
        if (patch) run = () => api.update('mcp', targetId, targetVersion, patch)
      } else if (kind === 'role' && roleDraft) {
        const patch = buildRoleUpdateFields(detail as RoleCatalogItem, roleDraft)
        if (patch) run = () => api.update('role', targetId, targetVersion, patch)
      } else if (kind === 'shortcut' && shortcutDraft) {
        const patch = buildShortcutUpdateFields(detail as ShortcutCatalogItem, shortcutDraft)
        if (patch) run = () => api.update('shortcut', targetId, targetVersion, patch)
      }
    } catch (error) {
      setNotice(noticeFromError(error, t))
      return
    }
    if (!run) {
      setNotice({ tone: 'warn', text: t.noChanges })
      return
    }
    setMutating('save')
    setNotice(null)
    try {
      const result = await run()
      if (generation.current !== pGen || detailGen.current !== dGen) return
      setDetail(result.item)
      applyDraft(kind, result.item)
      setConflict(null)
      setNotice({ tone: 'ok', text: t.saved })
      onChange()
      setItems((prev) => prev.map((row) => (row.id === result.item.id ? result.item : row)))
    } catch (error) {
      if (generation.current !== pGen || detailGen.current !== dGen) return
      if (normalizeCatalogError(error) === 'stale') {
        setConflict({ kind, id: detail.id, latest: null, checking: false })
        setNotice({ tone: 'error', text: t.staleTitle })
      } else {
        setNotice(noticeFromError(error, t))
      }
    } finally {
      if (generation.current === pGen && detailGen.current === dGen) setMutating(null)
    }
  }

  async function submitDelete() {
    if (!detail || !detail.deletable || mutating) return
    const pGen = generation.current
    const dGen = detailGen.current
    setMutating('delete')
    setNotice(null)
    try {
      await api.delete(kind, detail.id, detail.version)
      if (generation.current !== pGen || detailGen.current !== dGen) return
      setMutating(null)
      clearSelection()
      setNotice({ tone: 'ok', text: t.deleted })
      onChange()
      void loadPage(kind)
    } catch (error) {
      if (generation.current !== pGen || detailGen.current !== dGen) return
      setConfirmDeleteId(null)
      if (normalizeCatalogError(error) === 'stale') {
        setConflict({ kind, id: detail.id, latest: null, checking: false })
        setNotice({ tone: 'error', text: t.staleTitle })
      } else {
        setNotice(noticeFromError(error, t))
      }
    } finally {
      if (generation.current === pGen && detailGen.current === dGen) setMutating(null)
    }
  }

  async function checkLatest() {
    if (!conflict || conflict.checking) return
    const pGen = generation.current
    const dGen = detailGen.current
    const target = conflict
    setConflict({ ...target, checking: true })
    try {
      const result = await api.detail(target.kind, target.id)
      if (generation.current !== pGen || detailGen.current !== dGen) return
      setConflict({ ...target, latest: result.item, checking: false })
    } catch (error) {
      if (generation.current !== pGen || detailGen.current !== dGen) return
      setConflict({ ...target, checking: false })
      setNotice(noticeFromError(error, t))
    }
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const idx = KINDS.indexOf(kind)
    let nextIdx = -1
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % KINDS.length
    else if (event.key === 'ArrowLeft') nextIdx = (idx + KINDS.length - 1) % KINDS.length
    else if (event.key === 'Home') nextIdx = 0
    else if (event.key === 'End') nextIdx = KINDS.length - 1
    if (nextIdx < 0) return
    event.preventDefault()
    const nextKind = KINDS[nextIdx]
    setKind(nextKind)
    event.currentTarget
      .querySelector<HTMLButtonElement>(`[data-testid="next-catalog-tab-${nextKind}"]`)
      ?.focus()
  }

  const dirty = computeDirty()
  const agentOptions =
    agentPage.selected && !agentPage.items.some((a) => a.id === agentPage.selected?.id)
      ? [agentPage.selected, ...agentPage.items]
      : agentPage.items

  return (
    <ToolPanel
      tool="catalog"
      title={t.title}
      onClose={onClose}
      notice={notice}
      refresh={
        listBusy || mutating !== null
          ? null
          : () => {
              setNotice(null)
              void loadPage(kind)
            }
      }
    >
      <div className="nxc-tabs" role="tablist" aria-label={t.title} onKeyDown={handleTabKeyDown}>
        {KINDS.map((itemKind) => (
          <button
            key={itemKind}
            type="button"
            role="tab"
            aria-selected={kind === itemKind}
            className="nxc-tab nx-focusable"
            data-testid={`next-catalog-tab-${itemKind}`}
            tabIndex={kind === itemKind ? 0 : -1}
            onClick={() => setKind(itemKind)}
          >
            {t.tabs[itemKind]}
          </button>
        ))}
      </div>

      <div className="nxc-toolbar">
        <span className="nx-tool-muted" data-testid="next-catalog-total">
          {listLoaded ? t.total(total) : listBusy ? t.loading : ''}
        </span>
        <div className="nxc-actions">
          {kind === 'role' && capabilities?.canCreate && (
            <button
              type="button"
              className="nx-btn-ghost nx-focusable"
              data-testid="next-catalog-new"
              disabled={mutating !== null}
              onClick={openCreate}
            >
              {t.newRole}
            </button>
          )}
          <button
            type="button"
            className="nx-btn-ghost nx-focusable"
            data-testid="next-catalog-first"
            disabled={listBusy}
            onClick={() => {
              setNotice(null)
              void loadPage(kind)
            }}
          >
            {t.firstPage}
          </button>
          {nextCursor && (
            <button
              type="button"
              className="nx-btn-ghost nx-focusable"
              data-testid="next-catalog-next"
              disabled={listBusy}
              onClick={() => {
                setNotice(null)
                void loadPage(kind, nextCursor)
              }}
            >
              {t.nextPage}
            </button>
          )}
        </div>
      </div>

      {creating && kind === 'role' && (
        <section className="nxc-card" data-testid="next-catalog-create-form">
          <div className="nxc-card-head">
            <h3>{t.newRole}</h3>
            <button
              type="button"
              className="nx-btn-ghost nx-focusable"
              onClick={() => setCreating(false)}
            >
              {t.cancel}
            </button>
          </div>
          <label className="nxc-field">
            <span className="nxc-field-label">{t.id}</span>
            <input
              className="nx-new-input nx-focusable nxc-mono"
              data-testid="next-catalog-create-id"
              maxLength={CATALOG_MAX_ID_BYTES}
              value={newId}
              onChange={(e) => setNewId(e.target.value)}
            />
          </label>
          <label className="nxc-field">
            <span className="nxc-field-label">{t.name}</span>
            <input
              className="nx-new-input nx-focusable"
              data-testid="next-catalog-create-name"
              maxLength={CATALOG_MAX_NAME_CHARS}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
          </label>
          <label className="nxc-field">
            <span className="nxc-field-label">{t.description}</span>
            <input
              className="nx-new-input nx-focusable"
              data-testid="next-catalog-create-description"
              maxLength={CATALOG_MAX_DESC_CHARS}
              value={newDesc}
              onChange={(e) => setNewDesc(e.target.value)}
            />
          </label>
          <div className="nx-tool-row">
            <label className="nxc-field">
              <span className="nxc-field-label">{t.emoji}</span>
              <input
                className="nx-new-input nx-focusable"
                maxLength={CATALOG_MAX_EMOJI_CHARS}
                value={newEmoji}
                onChange={(e) => setNewEmoji(e.target.value)}
              />
            </label>
            <label className="nxc-field">
              <span className="nxc-field-label">{t.visibility}</span>
              <select
                className="nx-new-input nx-focusable"
                data-testid="next-catalog-create-visibility"
                value={newVisibility}
                onChange={(e) => setNewVisibility(e.target.value as CatalogVisibility)}
              >
                <option value="private">{t.private}</option>
                <option value="workspace">{t.workspace}</option>
              </select>
            </label>
          </div>
          <label className="nxc-field">
            <span className="nxc-field-label">{t.promptPrefix}</span>
            <textarea
              className="nx-new-input nx-focusable"
              data-testid="next-catalog-create-prompt"
              rows={3}
              maxLength={CATALOG_MAX_PROMPT_BYTES}
              value={newPrompt}
              onChange={(e) => setNewPrompt(e.target.value)}
            />
          </label>
          <div className="nxc-field">
            <span className="nxc-field-label">{t.agent}</span>
            {agentPage.loading && !agentPage.loaded ? (
              <span className="nx-tool-muted">{t.loading}</span>
            ) : agentOptions.length === 0 ? (
              <div className="nxc-empty" data-testid="next-catalog-no-agents">
                {t.noAgents}
              </div>
            ) : (
              <div className="nx-tool-row">
                <select
                  className="nx-new-input nx-focusable"
                  data-testid="next-catalog-create-agent"
                  value={agentPage.selected?.id ?? ''}
                  onChange={(e) => {
                    const picked = agentOptions.find((a) => a.id === e.target.value) ?? null
                    setAgentPage((prev) => ({ ...prev, selected: picked }))
                  }}
                >
                  <option value="">{t.selectAgent}</option>
                  {agentOptions.map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.name}
                    </option>
                  ))}
                </select>
                {agentPage.next && (
                  <button
                    type="button"
                    className="nx-btn-ghost nx-focusable"
                    disabled={agentPage.loading}
                    onClick={() => void loadAgents(agentPage.next ?? undefined)}
                  >
                    {t.loadMoreAgents}
                  </button>
                )}
              </div>
            )}
          </div>
          <div className="nxc-actions">
            <button
              type="button"
              className="nx-send nx-focusable"
              data-testid="next-catalog-create-submit"
              disabled={
                mutating !== null || !agentPage.selected || !newId.trim() || !newName.trim()
              }
              onClick={() => void submitCreate()}
            >
              {mutating === 'create' ? t.saving : t.create}
            </button>
          </div>
        </section>
      )}

      {items.length === 0 && listLoaded && !listError ? (
        <div className="nxc-empty" data-testid="next-catalog-empty" data-kind={kind}>
          {t.empty[kind]}
        </div>
      ) : (
        <div className="nxc-list" data-testid="next-catalog-list">
          {items.map((item) => {
            const selected = selectedId === item.id
            return (
              <article
                key={item.id}
                className="nxc-row"
                data-testid="next-catalog-row"
                data-kind={kind}
                data-id={item.id}
                data-selected={selected ? 'true' : 'false'}
              >
                <div className="nxc-row-head">
                  <span className="nxc-row-title">{item.name}</span>
                  {kind === 'mcp' && (
                    <span className="nxc-badge">{(item as McpCatalogItem).transport}</span>
                  )}
                  {kind === 'role' && (
                    <span className="nxc-badge">{t[(item as RoleCatalogItem).visibility]}</span>
                  )}
                  {kind === 'shortcut' && (
                    <span className="nxc-badge">{t[(item as ShortcutCatalogItem).scope]}</span>
                  )}
                  {!item.editable && (
                    <span className="nxc-badge" data-tone="warn">
                      {kind === 'shortcut' ? t.legacyReadOnly : t.readOnly}
                    </span>
                  )}
                  <button
                    type="button"
                    className="nx-btn-ghost nx-focusable"
                    data-testid="next-catalog-details"
                    onClick={() => void openDetail(item.id)}
                  >
                    {t.details}
                  </button>
                </div>
                {item.description && <span className="nx-tool-muted">{item.description}</span>}
              </article>
            )
          })}
        </div>
      )}

      {(detailBusy || detail) && (
        <section className="nxc-card" data-testid="next-catalog-detail" data-kind={kind}>
          <div className="nxc-card-head">
            <h3>{detail ? detail.name : t.loadingDetail}</h3>
            <button type="button" className="nx-btn-ghost nx-focusable" onClick={clearSelection}>
              {t.cancel}
            </button>
          </div>

          {detail && conflict && (
            <div className="nxc-conflict" data-testid="next-catalog-conflict" data-state="stale">
              <span>{t.staleTitle}</span>
              {conflict.latest && (
                <div className="nx-tool-muted">
                  {t.latestName}:{' '}
                  <strong data-testid="next-catalog-latest-name">{conflict.latest.name}</strong>
                </div>
              )}
              <div className="nxc-actions">
                <button
                  type="button"
                  className="nx-btn-ghost nx-focusable"
                  data-testid="next-catalog-check-latest"
                  disabled={conflict.checking}
                  onClick={() => void checkLatest()}
                >
                  {t.checkLatest}
                </button>
                {conflict.latest && (
                  <>
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      data-testid="next-catalog-use-latest"
                      onClick={() => {
                        const latest = conflict.latest
                        if (!latest) return
                        setDetail(latest)
                        applyDraft(kind, latest)
                        setConflict(null)
                        setNotice(null)
                      }}
                    >
                      {t.useLatest}
                    </button>
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      data-testid="next-catalog-rebase"
                      onClick={() => {
                        const latest = conflict.latest
                        if (!latest) return
                        setDetail(latest)
                        setConflict(null)
                        setNotice(null)
                      }}
                    >
                      {t.rebase}
                    </button>
                  </>
                )}
              </div>
            </div>
          )}

          {detail &&
            kind === 'mcp' &&
            mcpDraft &&
            (() => {
              const mcp = detail as McpCatalogItem
              const flags = (
                ['hasCommand', 'hasUrl', 'hasEnv', 'hasHeaders', 'hasBearerToken'] as const
              ).filter((key) => mcp[key] === true)
              const updated = formatTimestamp(mcp.updatedAt)
              return (
                <>
                  <div className="nxc-meta">
                    <span className="nxc-mono">
                      {mcp.id} · {mcp.transport}
                    </span>
                    {mcp.createdBy && (
                      <span>
                        {t.createdBy}: {mcp.createdBy}
                      </span>
                    )}
                    {updated && (
                      <span>
                        {t.updatedAt}: {updated}
                      </span>
                    )}
                  </div>
                  <div className="nxc-flags" data-testid="next-catalog-mcp-flags">
                    {flags.length > 0 ? (
                      flags.map((key) => (
                        <span key={key} className="nxc-badge">
                          {t.flags[key]}
                        </span>
                      ))
                    ) : (
                      <span className="nx-tool-muted">{t.noneConfigured}</span>
                    )}
                  </div>
                  <label className="nxc-field">
                    <span className="nxc-field-label">{t.name}</span>
                    <input
                      className="nx-new-input nx-focusable"
                      data-testid="next-catalog-edit-name"
                      maxLength={CATALOG_MAX_NAME_CHARS}
                      disabled={!mcp.editable}
                      value={mcpDraft.name}
                      onChange={(e) => setMcpDraft({ ...mcpDraft, name: e.target.value })}
                    />
                  </label>
                  <label className="nxc-field">
                    <span className="nxc-field-label">{t.description}</span>
                    <input
                      className="nx-new-input nx-focusable"
                      data-testid="next-catalog-edit-description"
                      maxLength={CATALOG_MAX_DESC_CHARS}
                      disabled={!mcp.editable}
                      value={mcpDraft.description}
                      onChange={(e) => setMcpDraft({ ...mcpDraft, description: e.target.value })}
                    />
                  </label>
                  <label className="nxc-field-inline">
                    <input
                      type="checkbox"
                      data-testid="next-catalog-edit-enabled"
                      disabled={!mcp.editable}
                      checked={mcpDraft.enabledByDefault}
                      onChange={(e) =>
                        setMcpDraft({ ...mcpDraft, enabledByDefault: e.target.checked })
                      }
                    />
                    <span>{t.enabledDefault}</span>
                  </label>
                </>
              )
            })()}

          {detail &&
            kind === 'role' &&
            roleDraft &&
            (() => {
              const role = detail as RoleCatalogItem
              return (
                <>
                  <div className="nxc-meta">
                    <span className="nxc-mono">
                      {role.id} · {t.revision} {role.revision}
                    </span>
                    <span>
                      {t.owner}: {role.ownerUserId}
                    </span>
                  </div>
                  <label className="nxc-field">
                    <span className="nxc-field-label">{t.name}</span>
                    <input
                      className="nx-new-input nx-focusable"
                      data-testid="next-catalog-edit-name"
                      maxLength={CATALOG_MAX_NAME_CHARS}
                      disabled={!role.editable}
                      value={roleDraft.name}
                      onChange={(e) => setRoleDraft({ ...roleDraft, name: e.target.value })}
                    />
                  </label>
                  <label className="nxc-field">
                    <span className="nxc-field-label">{t.description}</span>
                    <input
                      className="nx-new-input nx-focusable"
                      data-testid="next-catalog-edit-description"
                      maxLength={CATALOG_MAX_DESC_CHARS}
                      disabled={!role.editable}
                      value={roleDraft.description}
                      onChange={(e) => setRoleDraft({ ...roleDraft, description: e.target.value })}
                    />
                  </label>
                  <div className="nx-tool-row">
                    <label className="nxc-field">
                      <span className="nxc-field-label">{t.emoji}</span>
                      <input
                        className="nx-new-input nx-focusable"
                        maxLength={CATALOG_MAX_EMOJI_CHARS}
                        disabled={!role.editable}
                        value={roleDraft.emoji}
                        onChange={(e) => setRoleDraft({ ...roleDraft, emoji: e.target.value })}
                      />
                    </label>
                    <label className="nxc-field">
                      <span className="nxc-field-label">{t.visibility}</span>
                      <select
                        className="nx-new-input nx-focusable"
                        disabled={!role.editable}
                        value={roleDraft.visibility}
                        onChange={(e) =>
                          setRoleDraft({
                            ...roleDraft,
                            visibility: e.target.value as CatalogVisibility
                          })
                        }
                      >
                        <option value="private">{t.private}</option>
                        <option value="workspace">{t.workspace}</option>
                      </select>
                    </label>
                  </div>
                  <label className="nxc-field">
                    <span className="nxc-field-label">{t.promptPrefix}</span>
                    <textarea
                      className="nx-new-input nx-focusable"
                      data-testid="next-catalog-edit-prompt"
                      rows={3}
                      maxLength={CATALOG_MAX_PROMPT_BYTES}
                      disabled={!role.editable}
                      value={roleDraft.promptPrefix}
                      onChange={(e) => setRoleDraft({ ...roleDraft, promptPrefix: e.target.value })}
                    />
                  </label>
                  {role.targets && role.targets.length > 0 && (
                    <div className="nxc-field">
                      <span className="nxc-field-label">{t.targets}</span>
                      <ul className="nxc-targets">
                        {role.targets.map((target, idx) => (
                          <li
                            key={`${target.machineId}-${target.agentConfigId}-${idx}`}
                            className="nxc-target nxc-mono"
                          >
                            <span>{target.machineId}</span>
                            <span>{target.agentConfigId}</span>
                            {target.runConfig?.modelId && <span>{target.runConfig.modelId}</span>}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </>
              )
            })()}

          {detail &&
            kind === 'shortcut' &&
            shortcutDraft &&
            (() => {
              const sc = detail as ShortcutCatalogItem
              return (
                <>
                  <div className="nxc-meta">
                    <span className="nxc-mono">
                      {sc.id} · {t.slug}: {sc.slug}
                    </span>
                    <span>
                      {t.revision}: {sc.revision} · {t.bodyDocId}:{' '}
                      <span className="nxc-mono">{sc.bodyDocId}</span>
                    </span>
                  </div>
                  <div className="nxc-flags">
                    <span
                      className="nxc-badge"
                      data-tone="warn"
                      data-testid="next-catalog-body-readonly"
                    >
                      {t.bodyReadOnly}
                    </span>
                    {!sc.editable && (
                      <span className="nxc-badge" data-tone="warn">
                        {t.legacyReadOnly}
                      </span>
                    )}
                  </div>
                  <label className="nxc-field">
                    <span className="nxc-field-label">{t.name}</span>
                    <input
                      className="nx-new-input nx-focusable"
                      data-testid="next-catalog-edit-name"
                      maxLength={CATALOG_MAX_NAME_CHARS}
                      disabled={!sc.editable}
                      value={shortcutDraft.name}
                      onChange={(e) => setShortcutDraft({ ...shortcutDraft, name: e.target.value })}
                    />
                  </label>
                  <label className="nxc-field">
                    <span className="nxc-field-label">{t.description}</span>
                    <input
                      className="nx-new-input nx-focusable"
                      data-testid="next-catalog-edit-description"
                      maxLength={CATALOG_MAX_DESC_CHARS}
                      disabled={!sc.editable}
                      value={shortcutDraft.description}
                      onChange={(e) =>
                        setShortcutDraft({ ...shortcutDraft, description: e.target.value })
                      }
                    />
                  </label>
                  <div className="nx-tool-row">
                    <label className="nxc-field">
                      <span className="nxc-field-label">{t.emoji}</span>
                      <input
                        className="nx-new-input nx-focusable"
                        maxLength={CATALOG_MAX_EMOJI_CHARS}
                        disabled={!sc.editable}
                        value={shortcutDraft.emoji}
                        onChange={(e) =>
                          setShortcutDraft({ ...shortcutDraft, emoji: e.target.value })
                        }
                      />
                    </label>
                    <label className="nxc-field">
                      <span className="nxc-field-label">{t.scope}</span>
                      <select
                        className="nx-new-input nx-focusable"
                        disabled={!sc.editable}
                        value={shortcutDraft.scope}
                        onChange={(e) =>
                          setShortcutDraft({
                            ...shortcutDraft,
                            scope: e.target.value as CatalogVisibility
                          })
                        }
                      >
                        <option value="private">{t.private}</option>
                        <option value="workspace">{t.workspace}</option>
                      </select>
                    </label>
                  </div>
                </>
              )
            })()}

          {detail && (
            <div className="nxc-actions">
              <button
                type="button"
                className="nx-send nx-focusable"
                data-testid="next-catalog-save"
                disabled={!detail.editable || !dirty || mutating !== null || conflict !== null}
                onClick={() => void submitSave()}
              >
                {mutating === 'save' ? t.saving : t.save}
              </button>
              <div className="nxc-actions nxc-actions-end">
                {confirmDeleteId === detail.id ? (
                  <>
                    <span className="nxc-danger">
                      {kind === 'shortcut' ? t.shortcutDeleteWarn : t.deleteWarn}
                    </span>
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable nxc-danger"
                      data-testid="next-catalog-confirm-delete"
                      disabled={mutating !== null}
                      onClick={() => void submitDelete()}
                    >
                      {t.confirmDelete}
                    </button>
                    <button
                      type="button"
                      className="nx-btn-ghost nx-focusable"
                      onClick={() => setConfirmDeleteId(null)}
                    >
                      {t.cancel}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="nx-btn-ghost nx-focusable nxc-danger"
                    data-testid="next-catalog-delete"
                    disabled={!detail.deletable || mutating !== null || conflict !== null}
                    onClick={() => setConfirmDeleteId(detail.id)}
                  >
                    {t.delete}
                  </button>
                )}
              </div>
            </div>
          )}
        </section>
      )}
    </ToolPanel>
  )
}
