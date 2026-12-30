import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { Row } from './client'
import type { Copy } from './i18n'
import {
  canInspectProposalTurn,
  classifyProposalError,
  proposalsApi,
  type ProposalErrorCode,
  type ProposalInspectResult,
  type ProposalNotice,
  type ProposalNoticeKind,
  type ProposalPlan,
  type ProposalsCall
} from './proposal-api'
import './proposal.css'

export interface MessageProposalProps {
  client: { proposals: ProposalsCall }
  sessionId: string
  row: Row
  copy: Copy
}

interface ProposalViewState {
  rowKey: string
  expanded: boolean
  loading: boolean
  data: ProposalInspectResult | null
  error: string | null
  stale: boolean
}

function emptyState(rowKey: string): ProposalViewState {
  return {
    rowKey,
    expanded: false,
    loading: false,
    data: null,
    error: null,
    stale: false
  }
}

interface ProposalLabels {
  expand: string
  collapse: string
  loading: string
  refresh: string
  retry: string
  empty: string
  plansHeading: string
  proposalsHeading: string
  latest: string
  truncated: string
  plansTruncated: string
  proposalsTruncated: string
  loadMore: string
  loadingMore: string
  skippedMalformed: (count: number) => string
  readOnlyHint: string
  patchFields: string
  fieldTitle: string
  fieldPrompt: string
  fieldRule: string
  triggerLabel: string
  outcomeLabel: string
  requesterSelf: string
  requesterOther: string
  fingerprintLabel: string
  kindLabel: (kind: ProposalNoticeKind) => string
  planStatusLabel: (status: ProposalPlan['status']) => string
  errorLabel: (code: ProposalErrorCode) => string
}

function getLabels(copy: Copy): ProposalLabels {
  const isZh = copy.roleUser === '你'
  if (isZh) {
    return {
      expand: '计划与提案',
      collapse: '收起计划与提案',
      loading: '正在读取计划与提案…',
      refresh: '刷新',
      retry: '重试',
      empty: '此轮次无计划或提案记录',
      plansHeading: '计划',
      proposalsHeading: '提案',
      latest: '最新',
      truncated: '已截断',
      plansTruncated: '部分计划未显示',
      proposalsTruncated: '部分提案未显示',
      loadMore: '加载更多',
      loadingMore: '加载中…',
      skippedMalformed: (count) => `有 ${count} 条异常条目无法显示`,
      readOnlyHint: '只读预览：当前版本暂不支持在此采纳或忽略提案',
      patchFields: '变更项',
      fieldTitle: '标题',
      fieldPrompt: '提示词',
      fieldRule: '规则',
      triggerLabel: '触发',
      outcomeLabel: '状态',
      requesterSelf: '本人发起',
      requesterOther: '他人发起',
      fingerprintLabel: '指纹',
      kindLabel: (kind) => {
        if (kind === 'agent_role_proposal') return 'Agent 角色提案'
        if (kind === 'schedule_edit_proposal') return '日程修改提案'
        return '日程提案'
      },
      planStatusLabel: (status) => {
        if (status === 'completed') return '已完成'
        if (status === 'cleared') return '已清除'
        return '更新中'
      },
      errorLabel: (code) => {
        switch (code) {
          case 'unauthorized':
            return '无权查看此轮次的计划与提案。'
          case 'stale':
            return '轮次信息已变化，请刷新后重试。'
          case 'unsupported':
            return '当前服务端暂不支持此操作。'
          case 'closed':
            return '连接已断开。'
          case 'busy':
            return '服务忙，请稍后重试。'
          case 'unconfirmed':
            return '读取未确认，请重试。'
          case 'budgetTooSmall':
            return '响应超出读取预算。'
          case 'invalidRequest':
            return '无效的轮次参数。'
          default:
            return '无法读取计划与提案。'
        }
      }
    }
  }
  return {
    expand: 'Plans & proposals',
    collapse: 'Hide plans & proposals',
    loading: 'Loading plans & proposals…',
    refresh: 'Refresh',
    retry: 'Retry',
    empty: 'No plans or proposals in this turn',
    plansHeading: 'Plans',
    proposalsHeading: 'Proposals',
    latest: 'Latest',
    truncated: 'Truncated',
    plansTruncated: 'Some plans were omitted',
    proposalsTruncated: 'Some proposals were omitted',
    loadMore: 'Load more',
    loadingMore: 'Loading…',
    skippedMalformed: (count) => `${count} malformed item(s) could not be displayed`,
    readOnlyHint: 'Read-only: accepting or dismissing proposals is not yet available here',
    patchFields: 'Changes',
    fieldTitle: 'title',
    fieldPrompt: 'prompt',
    fieldRule: 'rule',
    triggerLabel: 'Trigger',
    outcomeLabel: 'Outcome',
    requesterSelf: 'Requested by you',
    requesterOther: 'Requested by another user',
    fingerprintLabel: 'Fingerprint',
    kindLabel: (kind) => {
      if (kind === 'agent_role_proposal') return 'Agent role proposal'
      if (kind === 'schedule_edit_proposal') return 'Schedule edit proposal'
      return 'Schedule proposal'
    },
    planStatusLabel: (status) => {
      if (status === 'completed') return 'Completed'
      if (status === 'cleared') return 'Cleared'
      return 'In progress'
    },
    errorLabel: (code) => {
      switch (code) {
        case 'unauthorized':
          return 'Not authorized to view plans or proposals for this turn.'
        case 'stale':
          return 'This turn changed. Refresh and try again.'
        case 'unsupported':
          return 'This operation is not supported by the server.'
        case 'closed':
          return 'Connection closed.'
        case 'busy':
          return 'Service is busy. Try again shortly.'
        case 'unconfirmed':
          return 'Read was unconfirmed. Try again.'
        case 'budgetTooSmall':
          return 'Response exceeded the read budget.'
        case 'invalidRequest':
          return 'Invalid turn reference.'
        default:
          return 'Could not load plans or proposals.'
      }
    }
  }
}

function planStatusTone(status: ProposalPlan['status']): 'ok' | 'warn' | 'muted' {
  if (status === 'completed') return 'ok'
  if (status === 'delta') return 'warn'
  return 'muted'
}

function outcomeTone(outcome: string | null): 'ok' | 'warn' | 'error' | 'muted' {
  if (!outcome) return 'muted'
  switch (outcome.toLowerCase()) {
    case 'accepted':
    case 'applied':
    case 'completed':
      return 'ok'
    case 'dismissed':
    case 'rejected':
    case 'denied':
    case 'failed':
      return 'error'
    case 'pending':
      return 'warn'
    default:
      return 'muted'
  }
}

function renderProposalCard(item: ProposalNotice, labels: ProposalLabels) {
  const displayTitle = item.title ?? item.patchSummary?.title ?? null
  const changedFields = item.patchSummary
    ? [
        item.patchSummary.hasTitle ? labels.fieldTitle : null,
        item.patchSummary.hasPrompt ? labels.fieldPrompt : null,
        item.patchSummary.hasRule ? labels.fieldRule : null
      ].filter((value): value is string => value !== null)
    : []

  return (
    <div
      key={item.itemId}
      className="nx-prop-card"
      data-testid="next-proposal-item"
      data-kind={item.kind}
    >
      <div className="nx-prop-card-head">
        <span className="nx-prop-badge">{labels.kindLabel(item.kind)}</span>
        {item.outcome ? (
          <span className="nx-prop-badge" data-tone={outcomeTone(item.outcome)}>
            {labels.outcomeLabel}: {item.outcome}
          </span>
        ) : null}
        {item.requesterMatchesCaller !== null ? (
          <span className="nx-prop-badge">
            {item.requesterMatchesCaller ? labels.requesterSelf : labels.requesterOther}
          </span>
        ) : null}
      </div>
      {displayTitle ? <div className="nx-prop-title">{displayTitle}</div> : null}
      <div className="nx-prop-meta">
        {item.triggerKind ? (
          <span>
            {labels.triggerLabel}: {item.triggerKind}
          </span>
        ) : null}
        {changedFields.length > 0 ? (
          <span>
            {labels.patchFields}: {changedFields.join(', ')}
          </span>
        ) : null}
        {item.proposalId ? <span className="nx-prop-mono">{item.proposalId}</span> : null}
        {item.scheduleId ? <span className="nx-prop-mono">{item.scheduleId}</span> : null}
        <span className="nx-prop-mono" title={item.fingerprint}>
          {labels.fingerprintLabel}: {item.fingerprint.slice(0, 12)}…
        </span>
      </div>
    </div>
  )
}

/**
 * Click-to-inspect, read-only viewer for plans and proposal notices belonging
 * to a single authorized turn. Mount inside the existing `MessageBlocks` detail
 * panel only: never fetches on mount or per message, and inspects only the selected message ID.
 */
export function MessageProposal({ client, sessionId, row, copy }: MessageProposalProps) {
  const panelId = useId()
  // Inspect the rendered assistant primary. detail.turnId points to the parent user message.
  const turnId = row.id
  const labels = useMemo(() => getLabels(copy), [copy])
  const api = useMemo(() => proposalsApi(client.proposals), [client.proposals])
  const allowed = canInspectProposalTurn(sessionId, turnId)
  const rowKey = `${sessionId}\0${row.id}\0${row.version}\0${turnId ?? ''}`

  const [rawState, setState] = useState<ProposalViewState>(() => emptyState(rowKey))
  const state = rawState.rowKey === rowKey ? rawState : emptyState(rowKey)
  const mountedRef = useRef(true)
  const activeKeyRef = useRef(rowKey)
  const epochRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      epochRef.current += 1
    }
  }, [])

  useEffect(() => {
    if (activeKeyRef.current !== rowKey) {
      activeKeyRef.current = rowKey
      epochRef.current += 1
      setState(emptyState(rowKey))
    }
  }, [rowKey])

  if (!allowed || typeof turnId !== 'string') return null

  const loadInspect = async (cursor?: string) => {
    const reqEpoch = ++epochRef.current
    const reqKey = rowKey
    setState((prev) => ({
      ...(prev.rowKey === reqKey ? prev : emptyState(reqKey)),
      expanded: true,
      loading: true,
      error: null,
      stale: false
    }))
    try {
      const result = await api.inspect(sessionId, turnId, cursor)
      if (result.version !== row.version) throw new Error('stale')
      if (!mountedRef.current || epochRef.current !== reqEpoch || activeKeyRef.current !== reqKey) {
        return
      }
      setState((prev) => {
        const base = prev.rowKey === reqKey ? prev : emptyState(reqKey)
        if (!cursor || !base.data) {
          return {
            rowKey: reqKey,
            expanded: true,
            loading: false,
            data: result,
            error: null,
            stale: false
          }
        }
        if (base.data.version !== result.version) {
          return {
            ...base,
            expanded: true,
            loading: false,
            data: null,
            error: labels.errorLabel('stale'),
            stale: true
          }
        }
        const seenIds = new Set(base.data.proposals.map((p) => p.itemId))
        const mergedProps = [
          ...base.data.proposals,
          ...result.proposals.filter((p) => !seenIds.has(p.itemId))
        ].slice(0, 64)
        const mergedPlans = [...base.data.plans, ...result.plans].slice(0, 64)
        const plansCapped =
          base.data.plans.length + result.plans.length > 64 || result.plansTruncated
        const propsCapped =
          base.data.proposals.length + result.proposals.length > 64 || result.proposalsTruncated
        const nextPhase = result.nextCursor?.split(':')[2]
        const cursorBlockedByCap =
          (nextPhase === '0' && mergedPlans.length >= 64) ||
          (nextPhase === '1' && mergedProps.length >= 64)
        return {
          rowKey: reqKey,
          expanded: true,
          loading: false,
          data: {
            ...result,
            plans: mergedPlans,
            proposals: mergedProps,
            plansTruncated: plansCapped,
            proposalsTruncated: propsCapped,
            nextCursor: cursorBlockedByCap ? null : result.nextCursor,
            skippedMalformed: base.data.skippedMalformed + result.skippedMalformed
          },
          error: null,
          stale: false
        }
      })
    } catch (reason) {
      if (!mountedRef.current || epochRef.current !== reqEpoch || activeKeyRef.current !== reqKey) {
        return
      }
      const code = classifyProposalError(reason)
      setState((prev) => {
        const base = prev.rowKey === reqKey ? prev : emptyState(reqKey)
        return {
          ...base,
          expanded: true,
          loading: false,
          data: code === 'stale' ? null : base.data,
          error: labels.errorLabel(code),
          stale: code === 'stale'
        }
      })
    }
  }

  const handleToggle = () => {
    if (state.expanded) {
      epochRef.current += 1
      setState(emptyState(rowKey))
      return
    }
    void loadInspect()
  }

  const data = state.data
  const hasPlans = Boolean(data && data.plans.length > 0)
  const hasProposals = Boolean(data && data.proposals.length > 0)
  const isEmpty = Boolean(data && !hasPlans && !hasProposals)

  return (
    <div className="nx-prop-root" data-testid="next-proposal-root">
      <button
        type="button"
        className="nx-prop-toggle nx-focusable"
        data-testid="next-proposal-toggle"
        aria-expanded={state.expanded}
        aria-controls={state.expanded ? panelId : undefined}
        onClick={handleToggle}
      >
        {state.expanded ? labels.collapse : labels.expand}
      </button>

      {state.expanded ? (
        <section
          id={panelId}
          className="nx-prop-panel"
          data-testid="next-proposal-panel"
          aria-live="polite"
        >
          <div className="nx-prop-header">
            <span className="nx-prop-readonly" data-testid="next-proposal-readonly">
              {labels.readOnlyHint}
            </span>
            {data ? (
              <button
                type="button"
                className="nx-btn-ghost nx-focusable"
                disabled={state.loading}
                onClick={() => void loadInspect()}
              >
                {labels.refresh}
              </button>
            ) : null}
          </div>

          {state.error ? (
            <div className="nx-prop-error" data-testid="next-proposal-error">
              <span>{state.error}</span>
              <button
                type="button"
                className="nx-btn-ghost nx-focusable"
                data-testid="next-proposal-retry"
                disabled={state.loading}
                onClick={() => void loadInspect()}
              >
                {state.stale ? labels.refresh : labels.retry}
              </button>
            </div>
          ) : null}

          {state.loading && !data ? (
            <div className="nx-prop-empty" data-testid="next-proposal-loading">
              {labels.loading}
            </div>
          ) : null}

          {isEmpty ? (
            <div className="nx-prop-empty" data-testid="next-proposal-empty">
              {labels.empty}
            </div>
          ) : null}

          {hasPlans && data ? (
            <div className="nx-prop-list">
              <div className="nx-prop-heading">{labels.plansHeading}</div>
              {data.plans.map((plan, index) => (
                <div
                  key={`${plan.turnId}-${index}`}
                  className="nx-prop-card"
                  data-testid="next-proposal-plan"
                >
                  <div className="nx-prop-card-head">
                    <span className="nx-prop-badge" data-tone={planStatusTone(plan.status)}>
                      {labels.planStatusLabel(plan.status)}
                    </span>
                    {plan.isLatest ? <span className="nx-prop-badge">{labels.latest}</span> : null}
                    {plan.truncated ? (
                      <span className="nx-prop-badge" data-tone="warn">
                        {labels.truncated}
                      </span>
                    ) : null}
                  </div>
                  {plan.markdown ? <pre className="nx-prop-markdown">{plan.markdown}</pre> : null}
                </div>
              ))}
              {data.plansTruncated ? (
                <div className="nx-prop-truncated" data-testid="next-proposal-truncated">
                  {labels.plansTruncated}
                </div>
              ) : null}
            </div>
          ) : null}

          {hasProposals && data ? (
            <div className="nx-prop-list">
              <div className="nx-prop-heading">{labels.proposalsHeading}</div>
              {data.proposals.map((item) => renderProposalCard(item, labels))}
              {data.proposalsTruncated ? (
                <div className="nx-prop-truncated" data-testid="next-proposal-truncated">
                  {labels.proposalsTruncated}
                </div>
              ) : null}
            </div>
          ) : null}

          {data && data.skippedMalformed > 0 ? (
            <div className="nx-prop-truncated" data-testid="next-proposal-skipped">
              {labels.skippedMalformed(data.skippedMalformed)}
            </div>
          ) : null}

          {data?.nextCursor ? (
            <div className="nx-prop-header">
              <button
                type="button"
                className="nx-btn-ghost nx-focusable"
                data-testid="next-proposal-more"
                disabled={state.loading}
                onClick={() => void loadInspect(data.nextCursor ?? undefined)}
              >
                {state.loading ? labels.loadingMore : labels.loadMore}
              </button>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  )
}
