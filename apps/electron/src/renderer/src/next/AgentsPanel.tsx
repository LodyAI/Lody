import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import {
  agentOnPage,
  sessionModelChange,
  type StagedPick,
  type StagedSelection
} from './agents-api'
import type {
  AgentBinaryStatusResult,
  AgentCapabilitiesResult,
  AgentCapabilityKind,
  AgentChoiceItem,
  AgentConfigItem,
  AgentConfigOptionItem,
  AgentListResult,
  AgentsApi
} from './agents-api'
import type { Client } from './client'
import type { Copy } from './i18n'
import './agents.css'

const PAGE_SIZE = 20

const LazyProviderSetup = lazy(() =>
  import('./ProviderSetup').then((mod) => ({ default: mod.ProviderSetup }))
)

export interface AgentsPanelProps {
  client: Client & { agents: AgentsApi }
  copy: Copy
  sessionId: string | null
  onClose: () => void
  onChange: () => void
}

type NoticeState = { tone: 'ok' | 'warn' | 'error'; text: string } | null

type TextPack = {
  title: string
  refresh: string
  close: string
  addAgent: string
  hideAdd: string
  firstPage: string
  nextPage: string
  retry: string
  emptyAgents: string
  loading: string
  disabled: string
  review: string
  custom: string
  models: string
  modes: string
  options: string
  unprobed: string
  emptyCap: string
  probe: string
  probing: string
  binary: string
  install: string
  installing: string
  rateLimits: string
  delete: string
  confirmDelete: (name: string) => string
  confirm: string
  cancel: string
  rename: string
  renameSave: string
  renaming: string
  renamePlaceholder: string
  renamed: string
  renameFailed: string
  apply: string
  applying: string
  clearModel: string
  clearMode: string
  noSession: string
  needVerified: string
  applied: string
  unverifiedWarning: string
  rateUpdated: string
  rateUnchanged: string
  probeOk: (models: number, modes: number, options: number) => string
  probeAuthRequired: string
  probeFailed: string
  installOk: string
  installFailed: string
  deleted: string
  deleteFailed: string
  envCount: (n: number) => string
  preparing: (n: number) => string
  pendingReview: (n: number) => string
  defaultOption: string
  on: string
  off: string
  selectedBadge: (label: string) => string
}

const EN_TEXT: TextPack = {
  title: 'Agents & Models',
  refresh: 'Refresh',
  close: 'Close',
  addAgent: 'Add',
  hideAdd: 'Hide add',
  firstPage: 'First page',
  nextPage: 'Next',
  retry: 'Retry',
  emptyAgents: 'No configured agents',
  loading: 'Loading…',
  disabled: 'Disabled',
  review: 'Needs review',
  custom: 'Custom',
  models: 'Models',
  modes: 'Modes',
  options: 'Options',
  unprobed: 'Not probed yet',
  emptyCap: 'None reported',
  probe: 'Probe',
  probing: 'Probing…',
  binary: 'Runtime',
  install: 'Install',
  installing: 'Installing…',
  rateLimits: 'Quota',
  delete: 'Delete',
  confirmDelete: (name) => `Delete "${name}"?`,
  confirm: 'Confirm delete',
  cancel: 'Cancel',
  rename: 'Rename',
  renameSave: 'Save',
  renaming: 'Saving…',
  renamePlaceholder: 'Agent name',
  renamed: 'Agent renamed.',
  renameFailed: 'Rename failed.',
  apply: 'Apply to session',
  applying: 'Applying…',
  clearModel: 'Clear model',
  clearMode: 'Clear mode',
  noSession: 'Select a session to apply changes',
  needVerified: 'Probe capabilities before changing session settings',
  applied: 'Session updated.',
  unverifiedWarning: 'Server could not verify this selection against cached capabilities.',
  rateUpdated: 'Quota refreshed.',
  rateUnchanged: 'No quota update.',
  probeOk: (models, modes, options) =>
    `Probed: ${models} models, ${modes} modes, ${options} options`,
  probeAuthRequired: 'Authentication required on host.',
  probeFailed: 'Probe failed.',
  installOk: 'Runtime installed.',
  installFailed: 'Install failed.',
  deleted: 'Agent deleted.',
  deleteFailed: 'Delete failed.',
  envCount: (n) => `${n} env`,
  preparing: (n) => `${n} preparing`,
  pendingReview: (n) => `${n} review`,
  defaultOption: 'Unchanged',
  on: 'On',
  off: 'Off',
  selectedBadge: (label) => `Pending: ${label}`
}

const ZH_TEXT: TextPack = {
  title: 'Agent 与模型',
  refresh: '刷新',
  close: '关闭',
  addAgent: '添加',
  hideAdd: '收起',
  firstPage: '第一页',
  nextPage: '下一页',
  retry: '重试',
  emptyAgents: '暂无已配置 Agent',
  loading: '加载中…',
  disabled: '已停用',
  review: '待审阅',
  custom: '自定义',
  models: '模型',
  modes: '模式',
  options: '选项',
  unprobed: '尚未探测能力',
  emptyCap: '暂无可用项',
  probe: '探测',
  probing: '探测中…',
  binary: '运行时',
  install: '安装',
  installing: '安装中…',
  rateLimits: '刷新配额',
  delete: '删除',
  confirmDelete: (name) => `确认删除「${name}」？`,
  confirm: '确认删除',
  cancel: '取消',
  rename: '重命名',
  renameSave: '保存',
  renaming: '保存中…',
  renamePlaceholder: 'Agent 名称',
  renamed: '已重命名 Agent。',
  renameFailed: '重命名失败。',
  apply: '应用到当前会话',
  applying: '应用中…',
  clearModel: '清除模型',
  clearMode: '清除模式',
  noSession: '请选择会话后再切换模型',
  needVerified: '请先探测能力后再写入会话设置',
  applied: '已更新当前会话。',
  unverifiedWarning: '服务端未按已探测能力完成校验。',
  rateUpdated: '已刷新配额。',
  rateUnchanged: '配额无变化。',
  probeOk: (models, modes, options) => `已探测：${models} 模型，${modes} 模式，${options} 选项`,
  probeAuthRequired: '需要在本机完成认证。',
  probeFailed: '探测失败。',
  installOk: '运行时已安装。',
  installFailed: '安装失败。',
  deleted: '已删除 Agent。',
  deleteFailed: '删除失败。',
  envCount: (n) => `${n} 环境变量`,
  preparing: (n) => `${n} 准备中`,
  pendingReview: (n) => `${n} 待审阅`,
  defaultOption: '不变',
  on: '开',
  off: '关',
  selectedBadge: (label) => `待应用：${label}`
}

function errorText(reason: unknown, zh: boolean): string {
  const code = reason instanceof Error ? reason.message : String(reason)
  const lower = code.toLowerCase()
  if (zh) {
    if (lower.includes('unauthorized')) return '无权限执行此操作。'
    if (lower.includes('busy')) return '服务忙，请稍后重试。'
    if (lower.includes('stale')) return '会话或配置已变更，请刷新后重新选择。'
    if (lower.includes('unsupported')) return '当前环境不支持此能力。'
    if (lower.includes('closed')) return '连接已关闭。'
    if (lower.includes('unconfirmed')) return '结果未确认，请先刷新状态。'
    if (lower.includes('invalid')) return '请求无效。'
    return '操作失败。'
  }
  if (lower.includes('unauthorized')) return 'Not authorized for this action.'
  if (lower.includes('busy')) return 'Service busy. Try again.'
  if (lower.includes('stale')) return 'Session or settings changed. Refresh and choose again.'
  if (lower.includes('unsupported')) return 'Unsupported in this environment.'
  if (lower.includes('closed')) return 'Connection closed.'
  if (lower.includes('unconfirmed')) return 'Outcome unconfirmed. Refresh to verify.'
  if (lower.includes('invalid')) return 'Invalid request.'
  return 'Request failed.'
}

function newOperationId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

type RenameDraftState = {
  configId: string
  revision: number
  value: string
  operationId: string | null
  fingerprint: string | null
  error: string | null
  conflict: boolean
}

export function AgentsPanel({ client, copy, sessionId, onClose, onChange }: AgentsPanelProps) {
  const zh = copy.send === '发送'
  const t = zh ? ZH_TEXT : EN_TEXT

  const clientGenRef = useRef(0)
  const mountedRef = useRef(true)
  const activeClientRef = useRef(client)
  activeClientRef.current = client
  const listGenRef = useRef(0)
  const capGenRef = useRef(0)
  const binGenRef = useRef(0)
  const sessionGenRef = useRef(0)
  const configGenRef = useRef(0)
  const pendingSelectIdRef = useRef<string | null>(null)

  const [addingOpen, setAddingOpen] = useState(false)
  const [list, setList] = useState<AgentListResult | null>(null)
  const [listAfter, setListAfter] = useState<string | undefined>(undefined)
  const [listFailedAfter, setListFailedAfter] = useState<string | undefined>(undefined)
  const [listLoading, setListLoading] = useState(false)
  const [listError, setListError] = useState<string | null>(null)

  const [selected, setSelected] = useState<AgentConfigItem | null>(null)
  const [capKind, setCapKind] = useState<AgentCapabilityKind>('models')
  const [cap, setCap] = useState<AgentCapabilitiesResult | null>(null)
  const [capAfter, setCapAfter] = useState<string | undefined>(undefined)
  const [capFailedAfter, setCapFailedAfter] = useState<string | undefined>(undefined)
  const [capLoading, setCapLoading] = useState(false)
  const [capError, setCapError] = useState<string | null>(null)

  const [binary, setBinary] = useState<AgentBinaryStatusResult | null>(null)
  const [binaryUnsupported, setBinaryUnsupported] = useState(false)
  const [binaryLoading, setBinaryLoading] = useState(false)

  const [busyAction, setBusyAction] = useState<
    'probe' | 'install' | 'rate' | 'delete' | 'apply' | 'rename' | null
  >(null)
  const [notice, setNotice] = useState<NoticeState>(null)
  const renameBusyRef = useRef(false)
  const renameOpRef = useRef(0)
  const [renameDraft, setRenameDraft] = useState<RenameDraftState | null>(null)

  const [staged, setStaged] = useState<StagedSelection | null>(null)
  const selection =
    cap?.configId === selected?.id && cap?.selection?.sessionId === sessionId
      ? cap?.selection
      : undefined
  const pending = staged && staged.token === selection?.token ? staged : null
  const stagedModel = pending?.model ?? null
  const stagedMode = pending?.mode ?? null
  const stagedOptions: StagedSelection['options'] = pending?.options ?? {}

  const [deleteConfirm, setDeleteConfirm] = useState<{
    configId: string
    revision: number
    operationId: string
  } | null>(null)

  const clearStagedSession = () => setStaged(null)
  const stage = (change: Partial<Omit<StagedSelection, 'token'>>) => {
    if (!selection) return
    setStaged({
      token: selection.token,
      model: stagedModel,
      mode: stagedMode,
      options: stagedOptions,
      ...change
    })
  }

  const loadList = async (after?: string, initial = false) => {
    const cGen = clientGenRef.current
    const lGen = ++listGenRef.current
    setListLoading(true)
    setListError(null)
    setListFailedAfter(undefined)
    try {
      const res = await client.agents.list(after, PAGE_SIZE, sessionId ?? undefined)
      if (clientGenRef.current !== cGen || listGenRef.current !== lGen) return
      setList(res)
      setListAfter(after)
      const preferred = pendingSelectIdRef.current
      pendingSelectIdRef.current = null
      setSelected((prev) => {
        const id =
          preferred ?? (initial ? (sessionId ? res.currentAgentId : res.items[0]?.id) : prev?.id)
        return agentOnPage(res, id)
      })
      setRenameDraft((prev) => {
        if (!prev || renameBusyRef.current) return prev
        const latest = agentOnPage(res, prev.configId)
        if (!latest) return null
        if (latest.revision <= prev.revision) return prev
        // After reloading a conflicted rename, keep typed input and re-anchor revision & opId.
        return {
          ...prev,
          revision: latest.revision,
          operationId: null,
          fingerprint: null,
          conflict: false,
          error: null
        }
      })
    } catch (err) {
      if (clientGenRef.current !== cGen || listGenRef.current !== lGen) return
      setSelected(null)
      setList(null)
      setListFailedAfter(after)
      setListError(errorText(err, zh))
    } finally {
      if (clientGenRef.current === cGen && listGenRef.current === lGen) {
        setListLoading(false)
      }
    }
  }

  const loadCapabilities = async (
    configId: string,
    kind: AgentCapabilityKind,
    after?: string,
    applied = false
  ) => {
    const cGen = clientGenRef.current
    const cfgGen = configGenRef.current
    const kGen = ++capGenRef.current
    setCapLoading(true)
    setCapError(null)
    setCapFailedAfter(undefined)
    try {
      const res = await client.agents.capabilities(
        configId,
        kind,
        after,
        PAGE_SIZE,
        sessionId ?? undefined
      )
      if (
        clientGenRef.current !== cGen ||
        configGenRef.current !== cfgGen ||
        capGenRef.current !== kGen
      ) {
        return
      }
      if (
        res.configId !== configId ||
        res.kind !== kind ||
        (sessionId && res.selection?.sessionId !== sessionId)
      ) {
        throw new Error('stale')
      }
      if (!applied && staged && staged.token !== res.selection?.token) {
        clearStagedSession()
        setNotice({ tone: 'warn', text: errorText('stale', zh) })
      }
      setCap(res)
      setCapAfter(after)
    } catch (err) {
      if (
        clientGenRef.current !== cGen ||
        configGenRef.current !== cfgGen ||
        capGenRef.current !== kGen
      ) {
        return
      }
      setCapFailedAfter(after)
      setCapError(errorText(err, zh))
    } finally {
      if (
        clientGenRef.current === cGen &&
        configGenRef.current === cfgGen &&
        capGenRef.current === kGen
      ) {
        setCapLoading(false)
      }
    }
  }

  const loadBinary = async (agentType: string, cliType: string) => {
    const cGen = clientGenRef.current
    const cfgGen = configGenRef.current
    const bGen = ++binGenRef.current
    setBinary(null)
    setBinaryUnsupported(false)
    if (cliType !== 'builtin') {
      setBinaryLoading(false)
      return
    }
    setBinaryLoading(true)
    try {
      const res = await client.agents.binaryStatus(agentType)
      if (
        clientGenRef.current !== cGen ||
        configGenRef.current !== cfgGen ||
        binGenRef.current !== bGen
      ) {
        return
      }
      setBinary(res)
    } catch (err) {
      if (
        clientGenRef.current !== cGen ||
        configGenRef.current !== cfgGen ||
        binGenRef.current !== bGen
      ) {
        return
      }
      const msg = err instanceof Error ? err.message.toLowerCase() : ''
      if (msg.includes('invalid') || msg.includes('unsupported')) {
        setBinaryUnsupported(true)
      }
    } finally {
      if (
        clientGenRef.current === cGen &&
        configGenRef.current === cfgGen &&
        binGenRef.current === bGen
      ) {
        setBinaryLoading(false)
      }
    }
  }

  useEffect(() => {
    mountedRef.current = true
    clientGenRef.current += 1
    listGenRef.current += 1
    capGenRef.current += 1
    binGenRef.current += 1
    configGenRef.current += 1
    sessionGenRef.current += 1
    pendingSelectIdRef.current = null
    setAddingOpen(false)
    setList(null)
    setListAfter(undefined)
    setListError(null)
    setSelected(null)
    setCap(null)
    setCapAfter(undefined)
    setCapError(null)
    setBinary(null)
    setBinaryUnsupported(false)
    setDeleteConfirm(null)
    setRenameDraft(null)
    renameBusyRef.current = false
    renameOpRef.current += 1
    setBusyAction(null)
    setNotice(null)
    clearStagedSession()
    void loadList(undefined, true)
    return () => {
      mountedRef.current = false
      clientGenRef.current += 1
      listGenRef.current += 1
      capGenRef.current += 1
      binGenRef.current += 1
      configGenRef.current += 1
      sessionGenRef.current += 1
      renameOpRef.current += 1
      renameBusyRef.current = false
    }
  }, [client, sessionId])

  const selectedId = selected?.id ?? null
  const selectedAgentType = selected?.agentType ?? null
  const selectedCliType = selected?.cliType ?? null

  useEffect(() => {
    configGenRef.current += 1
    capGenRef.current += 1
    binGenRef.current += 1
    setCap(null)
    setCapAfter(undefined)
    setCapError(null)
    setCapFailedAfter(undefined)
    setDeleteConfirm(null)
    setRenameDraft((prev) => (prev && prev.configId === selectedId ? prev : null))
    setBusyAction(null)
    clearStagedSession()
    if (!selectedId || !selectedAgentType || !selectedCliType) {
      setBinary(null)
      setBinaryUnsupported(false)
      return
    }
    void loadCapabilities(selectedId, capKind)
    void loadBinary(selectedAgentType, selectedCliType)
  }, [selectedId, selectedAgentType, selectedCliType, selected?.revision])

  useEffect(() => {
    if (!selectedId) return
    setCap(null)
    setCapAfter(undefined)
    setCapError(null)
    setCapFailedAfter(undefined)
    void loadCapabilities(selectedId, capKind)
  }, [capKind])

  const handleProbe = async () => {
    if (!selected || busyAction) return
    const cGen = clientGenRef.current
    const cfgGen = configGenRef.current
    const targetId = selected.id
    setBusyAction('probe')
    setNotice(null)
    try {
      const res = await client.agents.probe(targetId, { force: false, readModelOptions: true })
      if (clientGenRef.current !== cGen || configGenRef.current !== cfgGen) return
      if (res.authRequired) {
        setNotice({ tone: 'warn', text: t.probeAuthRequired })
      } else if (res.success) {
        setNotice({ tone: 'ok', text: t.probeOk(res.modelCount, res.modeCount, res.optionCount) })
      } else {
        setNotice({
          tone: 'error',
          text: res.error ? `${t.probeFailed} ${res.error}` : t.probeFailed
        })
      }
      await loadCapabilities(targetId, capKind)
      void loadList(listAfter)
    } catch (err) {
      if (clientGenRef.current !== cGen || configGenRef.current !== cfgGen) return
      setNotice({ tone: 'error', text: errorText(err, zh) })
    } finally {
      if (clientGenRef.current === cGen && configGenRef.current === cfgGen) setBusyAction(null)
    }
  }

  const handleInstall = async () => {
    if (!selected || busyAction) return
    const cGen = clientGenRef.current
    const cfgGen = configGenRef.current
    const agentType = selected.agentType
    const cliType = selected.cliType
    setBusyAction('install')
    setNotice(null)
    try {
      const res = await client.agents.installBinary(agentType)
      if (clientGenRef.current !== cGen || configGenRef.current !== cfgGen) return
      if (res.success) {
        setNotice({ tone: 'ok', text: t.installOk })
        await loadBinary(agentType, cliType)
      } else {
        setNotice({
          tone: 'error',
          text: res.error ? `${t.installFailed} ${res.error}` : t.installFailed
        })
      }
    } catch (err) {
      if (clientGenRef.current !== cGen || configGenRef.current !== cfgGen) return
      setNotice({ tone: 'error', text: errorText(err, zh) })
    } finally {
      if (clientGenRef.current === cGen && configGenRef.current === cfgGen) setBusyAction(null)
    }
  }

  const handleRateLimits = async () => {
    if (!selected || busyAction) return
    const cGen = clientGenRef.current
    const cfgGen = configGenRef.current
    setBusyAction('rate')
    setNotice(null)
    try {
      const res = await client.agents.rateLimits(selected.id)
      if (clientGenRef.current !== cGen || configGenRef.current !== cfgGen) return
      setNotice({ tone: 'ok', text: res.updated ? t.rateUpdated : t.rateUnchanged })
    } catch (err) {
      if (clientGenRef.current !== cGen || configGenRef.current !== cfgGen) return
      setNotice({ tone: 'error', text: errorText(err, zh) })
    } finally {
      if (clientGenRef.current === cGen && configGenRef.current === cfgGen) setBusyAction(null)
    }
  }

  const handleDeleteConfirm = async () => {
    if (!selected || !deleteConfirm || busyAction) return
    if (deleteConfirm.configId !== selected.id || deleteConfirm.revision !== selected.revision) {
      setDeleteConfirm(null)
      return
    }
    const cGen = clientGenRef.current
    const cfgGen = configGenRef.current
    const op = deleteConfirm
    setBusyAction('delete')
    setNotice(null)
    try {
      const res = await client.agents.delete(op.operationId, op.configId, op.revision)
      if (clientGenRef.current !== cGen || configGenRef.current !== cfgGen) return
      if (!res.ok) {
        setNotice({
          tone: 'error',
          text: res.error ? `${t.deleteFailed} ${res.error}` : t.deleteFailed
        })
        return
      }
      setDeleteConfirm(null)
      setSelected(null)
      setNotice({ tone: 'ok', text: t.deleted })
      onChange()
      await loadList(listAfter)
    } catch (err) {
      if (clientGenRef.current !== cGen || configGenRef.current !== cfgGen) return
      setNotice({ tone: 'error', text: errorText(err, zh) })
    } finally {
      if (clientGenRef.current === cGen && configGenRef.current === cfgGen) setBusyAction(null)
    }
  }

  const handleRenameOpen = () => {
    if (!selected || busyAction !== null || renameBusyRef.current) return
    setDeleteConfirm(null)
    setNotice(null)
    setRenameDraft({
      configId: selected.id,
      revision: selected.revision,
      value: selected.name,
      operationId: null,
      fingerprint: null,
      error: null,
      conflict: false
    })
  }

  const handleRenameSave = async () => {
    if (
      !selected ||
      !renameDraft ||
      renameDraft.conflict ||
      busyAction !== null ||
      renameBusyRef.current
    ) {
      return
    }
    if (renameDraft.configId !== selected.id) {
      setRenameDraft(null)
      return
    }
    const targetId = renameDraft.configId
    const expectedRevision = renameDraft.revision
    const nextName = renameDraft.value.trim()
    const fingerprint = `${targetId}:${expectedRevision}:${nextName}`
    const operationId =
      renameDraft.operationId && renameDraft.fingerprint === fingerprint
        ? renameDraft.operationId
        : newOperationId()
    const cGen = clientGenRef.current
    const cfgGen = configGenRef.current
    const opToken = ++renameOpRef.current
    const isCurrent = () =>
      mountedRef.current &&
      activeClientRef.current === client &&
      clientGenRef.current === cGen &&
      configGenRef.current === cfgGen &&
      renameOpRef.current === opToken

    // Invalidate any earlier in-flight loadList so a stale snapshot cannot overwrite this rename.
    listGenRef.current += 1
    setListLoading(false)
    renameBusyRef.current = true
    setBusyAction('rename')
    setNotice(null)
    setRenameDraft((prev) =>
      prev && prev.configId === targetId
        ? { ...prev, value: nextName, operationId, fingerprint, error: null, conflict: false }
        : prev
    )
    try {
      // Validation (UUID, positive revision, 1..128 UTF-8 bytes, no C0/C1 controls) lives in agents-api.ts.
      const res = await client.agents.rename(operationId, targetId, expectedRevision, nextName)
      if (!isCurrent()) return
      if (!res.ok) {
        const rawCode = `${res.code ?? ''} ${res.error ?? ''}`.toLowerCase()
        const isConflict = rawCode.includes('stale') || rawCode.includes('conflict')
        const msg = isConflict
          ? errorText('stale', zh)
          : res.error
            ? `${t.renameFailed} ${res.error}`
            : res.code
              ? errorText(res.code, zh)
              : t.renameFailed
        if (isConflict) {
          listGenRef.current += 1
          setListLoading(false)
        }
        setRenameDraft((prev) =>
          prev && prev.configId === targetId ? { ...prev, error: msg, conflict: isConflict } : prev
        )
        setNotice({ tone: 'error', text: msg })
        return
      }
      const nextRevision =
        typeof res.revision === 'number' && Number.isSafeInteger(res.revision) && res.revision >= 1
          ? res.revision
          : expectedRevision
      setRenameDraft(null)
      setList((prev) =>
        prev
          ? {
              ...prev,
              items: prev.items.map((item) =>
                item.id === targetId ? { ...item, name: nextName, revision: nextRevision } : item
              )
            }
          : prev
      )
      setSelected((prev) =>
        prev && prev.id === targetId ? { ...prev, name: nextName, revision: nextRevision } : prev
      )
      setNotice({ tone: 'ok', text: t.renamed })
      onChange()
      void loadList(listAfter)
    } catch (err) {
      if (!isCurrent()) return
      const msg = errorText(err, zh)
      const lower = (err instanceof Error ? err.message : String(err)).toLowerCase()
      const isConflict = lower.includes('stale') || lower.includes('conflict')
      if (isConflict) {
        listGenRef.current += 1
        setListLoading(false)
      }
      setRenameDraft((prev) =>
        prev && prev.configId === targetId ? { ...prev, error: msg, conflict: isConflict } : prev
      )
      setNotice({ tone: 'error', text: msg })
    } finally {
      if (renameOpRef.current === opToken) renameBusyRef.current = false
      if (clientGenRef.current === cGen && configGenRef.current === cfgGen) setBusyAction(null)
    }
  }

  const capVerifiedReady = Boolean(
    cap &&
    cap.configId === selected?.id &&
    cap.kind === capKind &&
    cap.available &&
    !capLoading &&
    !listLoading &&
    !capError &&
    !listError
  )
  const canEdit = Boolean(
    capVerifiedReady &&
    selection &&
    !selection.requiresNewSession &&
    !selection.archived &&
    selected?.enabled &&
    !selected.needsReview &&
    !busyAction
  )
  const payload = sessionModelChange(sessionId, selected, cap, staged)
  const canApply = canEdit && payload !== null

  const handleApply = async () => {
    if (!canApply || !sessionId || !selected || !payload) return
    const cGen = clientGenRef.current
    const sGen = sessionGenRef.current
    const cfgGen = configGenRef.current
    setBusyAction('apply')
    setNotice(null)
    try {
      const res = await client.agents.selectSessionModel(payload)
      if (
        clientGenRef.current !== cGen ||
        sessionGenRef.current !== sGen ||
        configGenRef.current !== cfgGen
      ) {
        return
      }
      if (!res.capabilityVerified) {
        setNotice({ tone: 'warn', text: t.unverifiedWarning })
        return
      }
      clearStagedSession()
      setNotice({ tone: 'ok', text: t.applied })
      onChange()
      await loadCapabilities(selected.id, capKind, capAfter, true)
    } catch (err) {
      if (
        clientGenRef.current !== cGen ||
        sessionGenRef.current !== sGen ||
        configGenRef.current !== cfgGen
      ) {
        return
      }
      if (err instanceof Error && err.message.toLowerCase().includes('stale')) {
        clearStagedSession()
        setSelected(null)
        setCap(null)
        void loadList(listAfter)
      }
      setNotice({ tone: 'error', text: errorText(err, zh) })
    } finally {
      if (
        clientGenRef.current === cGen &&
        sessionGenRef.current === sGen &&
        configGenRef.current === cfgGen
      ) {
        setBusyAction(null)
      }
    }
  }

  const renderCapItems = () => {
    if (!selected) return null
    if (capLoading && !cap) return <div className="nx-ag-empty">{t.loading}</div>
    if (capError) {
      return (
        <div className="nx-ag-row">
          <span className="nx-ag-notice" data-tone="error">
            {capError}
          </span>
          <button
            type="button"
            className="nx-ag-btn nx-ag-focus"
            disabled={capLoading}
            onClick={() => void loadCapabilities(selected.id, capKind, capFailedAfter)}
          >
            {t.retry}
          </button>
        </div>
      )
    }
    if (!cap || cap.configId !== selected.id || cap.kind !== capKind) {
      return capLoading ? <div className="nx-ag-empty">{t.loading}</div> : null
    }
    if (!cap.available) return <div className="nx-ag-empty">{t.unprobed}</div>
    if (cap.items.length === 0) return <div className="nx-ag-empty">{t.emptyCap}</div>

    if (capKind === 'options') {
      const items = cap.items as AgentConfigOptionItem[]
      return (
        <div className="nx-ag-list">
          {items.map((opt) => {
            const staged = stagedOptions[opt.id]
            const current = selection?.configOptionValues?.[opt.id]
            const selectValue =
              staged === undefined ? '' : typeof staged === 'boolean' ? String(staged) : staged
            return (
              <div key={opt.id} className="nx-ag-option">
                <span className="nx-ag-option-label" title={opt.name}>
                  {opt.name}
                </span>
                <select
                  className="nx-ag-select nx-ag-focus"
                  aria-label={opt.name}
                  value={selectValue}
                  disabled={!canEdit || (opt.type === 'select' && (opt.choices?.length ?? 0) === 0)}
                  onChange={(event) => {
                    const v = event.target.value
                    const options = { ...stagedOptions }
                    if (v === '') delete options[opt.id]
                    else options[opt.id] = opt.type === 'boolean' ? v === 'true' : v
                    stage({
                      options,
                      ...(opt.id === 'model'
                        ? { model: null }
                        : opt.id === 'mode'
                          ? { mode: null }
                          : {})
                    })
                  }}
                >
                  <option value="">
                    {current !== undefined
                      ? `${t.defaultOption} (${String(current)})`
                      : t.defaultOption}
                  </option>
                  {opt.type === 'boolean' ? (
                    <>
                      <option value="true">{t.on}</option>
                      <option value="false">{t.off}</option>
                    </>
                  ) : (
                    (opt.choices ?? []).map((choice) => (
                      <option key={choice.value} value={choice.value}>
                        {choice.name}
                      </option>
                    ))
                  )}
                </select>
              </div>
            )
          })}
        </div>
      )
    }

    const items = cap.items as AgentChoiceItem[]
    const activePick = capKind === 'models' ? stagedModel : stagedMode
    const setPick = (pick: StagedPick) =>
      stage(capKind === 'models' ? { model: pick } : { mode: pick })
    return (
      <div className="nx-ag-list">
        {items.map((item) => {
          const picked = activePick?.kind === 'set' && activePick.id === item.id
          return (
            <button
              key={item.id}
              type="button"
              className="nx-ag-item nx-ag-focus"
              aria-selected={picked}
              disabled={!canEdit}
              onClick={() => setPick(picked ? null : { kind: 'set', id: item.id, name: item.name })}
            >
              <span className="nx-ag-item-name" title={item.description ?? item.id}>
                {item.name}
              </span>
            </button>
          )
        })}
      </div>
    )
  }

  const handleProviderReady = (sourceClient: Client, choice: { id: string; name: string }) => {
    if (!mountedRef.current || activeClientRef.current !== sourceClient) return
    pendingSelectIdRef.current = choice.id
    setAddingOpen(false)
    onChange()
    void loadList()
  }

  const showProviderSetup = addingOpen || Boolean(list && !listError && list.items.length === 0)

  return (
    <section
      className="nx-ag-panel nx-scroll nx-no-drag"
      data-testid="nx-agents-panel"
      aria-label={t.title}
    >
      <div className="nx-ag-head">
        <span className="nx-ag-title">{t.title}</span>
        <div className="nx-ag-head-actions">
          <button
            type="button"
            className="nx-ag-btn nx-ag-focus"
            data-testid="nx-ag-add-toggle"
            disabled={busyAction !== null}
            onClick={() => setAddingOpen((open) => !open)}
          >
            {addingOpen ? t.hideAdd : t.addAgent}
          </button>
          <button
            type="button"
            className="nx-ag-btn nx-ag-focus"
            disabled={listLoading || busyAction !== null}
            onClick={() => {
              void loadList(listAfter)
              if (selected) void loadCapabilities(selected.id, capKind)
            }}
          >
            {t.refresh}
          </button>
          <button type="button" className="nx-ag-btn nx-ag-focus" onClick={onClose}>
            {t.close}
          </button>
        </div>
      </div>

      {list && (list.preparingCount > 0 || list.pendingReviewCount > 0) ? (
        <div className="nx-ag-badges">
          {list.preparingCount > 0 ? (
            <span className="nx-ag-badge" data-tone="warn">
              {t.preparing(list.preparingCount)}
            </span>
          ) : null}
          {list.pendingReviewCount > 0 ? (
            <span className="nx-ag-badge" data-tone="warn">
              {t.pendingReview(list.pendingReviewCount)}
            </span>
          ) : null}
        </div>
      ) : null}

      {listError ? (
        <div className="nx-ag-row">
          <span className="nx-ag-notice" data-tone="error">
            {listError}
          </span>
          <button
            type="button"
            className="nx-ag-btn nx-ag-focus"
            disabled={listLoading}
            onClick={() => void loadList(listFailedAfter)}
          >
            {t.retry}
          </button>
        </div>
      ) : null}

      {showProviderSetup ? (
        <Suspense fallback={null}>
          <LazyProviderSetup
            client={client}
            copy={copy}
            onReady={(choice) => handleProviderReady(client, choice)}
          />
        </Suspense>
      ) : null}

      {listLoading && !list ? (
        <div className="nx-ag-empty">{t.loading}</div>
      ) : list && list.items.length === 0 ? (
        <div className="nx-ag-empty">{t.emptyAgents}</div>
      ) : list ? (
        <div className="nx-ag-list" role="listbox" aria-label={t.title}>
          {list.items.map((item) => (
            <button
              key={item.id}
              type="button"
              role="option"
              className="nx-ag-item nx-ag-focus"
              aria-selected={selected?.id === item.id}
              data-testid={`nx-ag-item-${item.id}`}
              disabled={listLoading || busyAction !== null}
              onClick={() => setSelected(item)}
            >
              <span className="nx-ag-item-name" title={item.id}>
                {item.name}
              </span>
              <div className="nx-ag-badges">
                <span className="nx-ag-badge">{item.agentType}</span>
                {item.hasCustomLaunch ? <span className="nx-ag-badge">{t.custom}</span> : null}
                {item.envKeyCount > 0 ? (
                  <span className="nx-ag-badge">{t.envCount(item.envKeyCount)}</span>
                ) : null}
                {!item.enabled ? (
                  <span className="nx-ag-badge" data-tone="danger">
                    {t.disabled}
                  </span>
                ) : null}
                {item.needsReview ? (
                  <span className="nx-ag-badge" data-tone="warn">
                    {t.review}
                  </span>
                ) : null}
                {typeof item.modelCount === 'number' ? (
                  <span className="nx-ag-badge" data-tone="ok">
                    {item.modelCount}
                  </span>
                ) : null}
              </div>
            </button>
          ))}
        </div>
      ) : null}

      {list && (listAfter !== undefined || list.next !== null) ? (
        <div className="nx-ag-row">
          <span className="nx-ag-meta">{list.total}</span>
          <div className="nx-ag-row-wrap">
            {listAfter !== undefined ? (
              <button
                type="button"
                className="nx-ag-btn nx-ag-focus"
                disabled={listLoading || busyAction !== null}
                onClick={() => void loadList()}
              >
                {t.firstPage}
              </button>
            ) : null}
            {list.next !== null ? (
              <button
                type="button"
                className="nx-ag-btn nx-ag-focus"
                disabled={listLoading || busyAction !== null}
                onClick={() => {
                  if (list.next !== null) void loadList(list.next)
                }}
              >
                {t.nextPage}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {selected ? (
        <div className="nx-ag-section">
          <div className="nx-ag-row">
            <span className="nx-ag-item-name">{selected.name}</span>
            <span className="nx-ag-meta">r{selected.revision}</span>
          </div>

          <div className="nx-ag-row-wrap">
            <button
              type="button"
              className="nx-ag-btn nx-ag-focus"
              data-testid="nx-ag-probe"
              disabled={busyAction !== null}
              onClick={() => void handleProbe()}
            >
              {busyAction === 'probe' ? t.probing : t.probe}
            </button>
            <button
              type="button"
              className="nx-ag-btn nx-ag-focus"
              data-testid="next-agent-rename"
              disabled={busyAction !== null}
              onClick={handleRenameOpen}
            >
              {t.rename}
            </button>
            <button
              type="button"
              className="nx-ag-btn nx-ag-focus"
              disabled={busyAction !== null}
              onClick={() => void handleRateLimits()}
            >
              {t.rateLimits}
            </button>
            <button
              type="button"
              className="nx-ag-btn nx-ag-focus"
              data-tone="danger"
              data-testid="nx-ag-delete"
              disabled={busyAction !== null}
              onClick={() => {
                setRenameDraft(null)
                setDeleteConfirm({
                  configId: selected.id,
                  revision: selected.revision,
                  operationId: newOperationId()
                })
              }}
            >
              {t.delete}
            </button>
          </div>

          {renameDraft && renameDraft.configId === selected.id ? (
            <form
              className="nx-ag-rename"
              onSubmit={(event) => {
                event.preventDefault()
                void handleRenameSave()
              }}
            >
              <input
                type="text"
                className="nx-ag-input nx-ag-focus"
                data-testid="next-agent-name-input"
                aria-label={t.renamePlaceholder}
                placeholder={t.renamePlaceholder}
                value={renameDraft.value}
                disabled={busyAction === 'rename'}
                autoFocus
                onChange={(event) => {
                  const value = event.target.value
                  setRenameDraft((prev) =>
                    prev && prev.configId === selected.id ? { ...prev, value, error: null } : prev
                  )
                }}
                onKeyDown={(event) => {
                  const composing =
                    event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229
                  if (composing && event.key === 'Enter') {
                    event.preventDefault()
                    return
                  }
                  if (event.key === 'Escape' && !composing) {
                    event.preventDefault()
                    setRenameDraft(null)
                  }
                }}
              />
              <div className="nx-ag-row-wrap">
                <button
                  type="submit"
                  className="nx-ag-btn nx-ag-focus"
                  data-tone="accent"
                  data-testid="next-agent-rename-save"
                  disabled={busyAction !== null || renameDraft.conflict}
                >
                  {busyAction === 'rename' ? t.renaming : t.renameSave}
                </button>
                {renameDraft.conflict ? (
                  <button
                    type="button"
                    className="nx-ag-btn nx-ag-focus"
                    disabled={listLoading || busyAction !== null}
                    onClick={() => void loadList(listAfter)}
                  >
                    {t.refresh}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="nx-ag-btn nx-ag-focus"
                  disabled={busyAction === 'rename'}
                  onClick={() => setRenameDraft(null)}
                >
                  {t.cancel}
                </button>
              </div>
              {renameDraft.error ? (
                <div className="nx-ag-notice" data-tone="error" role="alert">
                  {renameDraft.error}
                </div>
              ) : null}
            </form>
          ) : null}

          {selected.cliType === 'builtin' && !binaryUnsupported ? (
            <div className="nx-ag-row">
              <span className="nx-ag-meta">
                {t.binary}: {binaryLoading ? t.loading : (binary?.status ?? '—')}
                {binary?.version ? ` ${binary.version}` : ''}
              </span>
              {binary && (binary.status === 'not-installed' || binary.status === 'outdated') ? (
                <button
                  type="button"
                  className="nx-ag-btn nx-ag-focus"
                  disabled={busyAction !== null}
                  onClick={() => void handleInstall()}
                >
                  {busyAction === 'install' ? t.installing : t.install}
                </button>
              ) : null}
            </div>
          ) : null}

          {deleteConfirm ? (
            <div className="nx-ag-confirm" data-testid="nx-ag-delete-confirm">
              <span>{t.confirmDelete(selected.name)}</span>
              <div className="nx-ag-row-wrap">
                <button
                  type="button"
                  className="nx-ag-btn nx-ag-focus"
                  data-tone="danger"
                  data-testid="nx-ag-delete-yes"
                  disabled={busyAction !== null}
                  onClick={() => void handleDeleteConfirm()}
                >
                  {t.confirm}
                </button>
                <button
                  type="button"
                  className="nx-ag-btn nx-ag-focus"
                  disabled={busyAction !== null}
                  onClick={() => setDeleteConfirm(null)}
                >
                  {t.cancel}
                </button>
              </div>
            </div>
          ) : null}

          <div className="nx-ag-tabs" role="tablist">
            {(['models', 'modes', 'options'] as const).map((kind) => (
              <button
                key={kind}
                type="button"
                role="tab"
                aria-selected={capKind === kind}
                className="nx-ag-tab nx-ag-focus"
                data-testid={`nx-ag-tab-${kind}`}
                disabled={busyAction !== null}
                onClick={() => {
                  if (kind !== capKind) {
                    setCap(null)
                    setCapAfter(undefined)
                    setCapError(null)
                    setCapKind(kind)
                  }
                }}
              >
                {t[kind]}
              </button>
            ))}
          </div>

          {renderCapItems()}

          {cap && cap.available && (capAfter !== undefined || cap.next !== null) ? (
            <div className="nx-ag-row">
              <span className="nx-ag-meta">{cap.total}</span>
              <div className="nx-ag-row-wrap">
                {capAfter !== undefined ? (
                  <button
                    type="button"
                    className="nx-ag-btn nx-ag-focus"
                    disabled={capLoading}
                    onClick={() => void loadCapabilities(selected.id, capKind)}
                  >
                    {t.firstPage}
                  </button>
                ) : null}
                {cap.next !== null ? (
                  <button
                    type="button"
                    className="nx-ag-btn nx-ag-focus"
                    disabled={capLoading}
                    onClick={() => {
                      if (cap.next !== null) void loadCapabilities(selected.id, capKind, cap.next)
                    }}
                  >
                    {t.nextPage}
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {stagedModel || stagedMode ? (
            <div className="nx-ag-badges">
              {stagedModel ? (
                <span className="nx-ag-badge" data-tone="ok">
                  {t.selectedBadge(stagedModel.kind === 'clear' ? t.clearModel : stagedModel.name)}
                </span>
              ) : null}
              {stagedMode ? (
                <span className="nx-ag-badge" data-tone="ok">
                  {t.selectedBadge(stagedMode.kind === 'clear' ? t.clearMode : stagedMode.name)}
                </span>
              ) : null}
            </div>
          ) : null}

          <div className="nx-ag-row-wrap">
            <button
              type="button"
              className="nx-ag-btn nx-ag-focus"
              data-tone="accent"
              data-testid="nx-ag-apply"
              disabled={!canApply}
              onClick={() => void handleApply()}
            >
              {busyAction === 'apply' ? t.applying : t.apply}
            </button>
            {capKind === 'models' && capVerifiedReady && sessionId ? (
              <button
                type="button"
                className="nx-ag-btn nx-ag-focus"
                disabled={!canEdit}
                onClick={() => stage({ model: { kind: 'clear' } })}
              >
                {t.clearModel}
              </button>
            ) : null}
            {capKind === 'modes' && capVerifiedReady && sessionId ? (
              <button
                type="button"
                className="nx-ag-btn nx-ag-focus"
                disabled={!canEdit}
                onClick={() => stage({ mode: { kind: 'clear' } })}
              >
                {t.clearMode}
              </button>
            ) : null}
          </div>

          {!sessionId ? (
            <span className="nx-ag-meta">{t.noSession}</span>
          ) : selection?.requiresNewSession ? (
            <span className="nx-ag-meta">
              {zh
                ? '此会话已连接其他 Agent，请新建会话。'
                : 'Start a new session to use a different Agent.'}
            </span>
          ) : selection?.archived ? (
            <span className="nx-ag-meta">
              {zh ? '请先取消归档。' : 'Restore this session to edit its settings.'}
            </span>
          ) : !capVerifiedReady ? (
            <span className="nx-ag-meta">{t.needVerified}</span>
          ) : null}
        </div>
      ) : null}

      {notice ? (
        <div className="nx-ag-notice" data-tone={notice.tone} role="status">
          {notice.text}
        </div>
      ) : null}
    </section>
  )
}
