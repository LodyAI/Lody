import { useLayoutEffect, useRef, useState } from 'react'
import {
  classifyAccountError,
  fetchAccountEntitlement,
  fetchAccountProfile,
  fetchAccountUsage,
  isAccountRevocationError,
  type CloudAccountCall,
  type CloudAccountEntitlement,
  type CloudAccountErrorCode,
  type CloudAccountProfile,
  type CloudAccountUsage,
  type CloudUsageRange
} from './cloud-account-api'
import type { Locale } from './i18n'

export interface CloudAccountDetailsProps {
  /** Active cloud workspace ID for entitlement and usage lookups. */
  workspaceId: string | null
  /** Narrow read-only `nextCloud` caller allowing only K6 ops. */
  call: CloudAccountCall
  locale: Locale
  /** Invoked when the host reports revocation or a changed login. */
  onRevoked: (code: 'unauthorized' | 'stale' | 'closed') => void
}

const COPY = {
  en: {
    toggle: 'Account',
    hide: 'Hide account',
    profile: 'Profile',
    entitlement: 'Plan',
    usage: 'Usage',
    loading: 'Loading…',
    verifiedEmail: 'Verified',
    unverifiedEmail: 'Unverified',
    planLabel: 'Plan',
    sourceLabel: 'Source',
    checkoutPending: 'Checkout pending',
    usageTotal: 'Workspace',
    usageMine: 'Mine',
    range: { day: 'Day', week: 'Week', month: 'Month', total: 'Total' },
    error: {
      unauthorized: 'Session expired — sign in again',
      unconfirmed: 'Could not load account details',
      invalidRequest: 'Invalid account request',
      unsupported: 'Account details unavailable',
      budgetTooSmall: 'Account response exceeded limit',
      busy: 'Account request busy',
      stale: 'Account state changed',
      closed: 'Account connection closed',
      unknown: 'Could not load account details'
    } satisfies Record<CloudAccountErrorCode, string>
  },
  zh: {
    toggle: '账号',
    hide: '收起账号',
    profile: '资料',
    entitlement: '套餐',
    usage: '用量',
    loading: '加载中…',
    verifiedEmail: '已验证',
    unverifiedEmail: '未验证',
    planLabel: '套餐',
    sourceLabel: '来源',
    checkoutPending: '结账处理中',
    usageTotal: '工作区',
    usageMine: '我的',
    range: { day: '日', week: '周', month: '月', total: '总计' },
    error: {
      unauthorized: '会话已过期，请重新登录',
      unconfirmed: '无法读取账号信息',
      invalidRequest: '账号请求无效',
      unsupported: '当前不支持读取账号信息',
      budgetTooSmall: '账号响应超出限制',
      busy: '账号请求繁忙',
      stale: '账号状态已变化',
      closed: '账号连接已关闭',
      unknown: '无法读取账号信息'
    } satisfies Record<CloudAccountErrorCode, string>
  }
} as const

/**
 * On-demand, read-only K6 account panel (masked profile, plan entitlement,
 * workspace/personal usage). Keeps no independent auth state and performs no
 * automatic polling or retries.
 */
export function CloudAccountDetails({
  workspaceId,
  call,
  locale,
  onRevoked
}: CloudAccountDetailsProps) {
  const text = COPY[locale]
  const generation = useRef(0)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<'profile' | 'entitlement' | 'usage' | null>(null)
  const [errorCode, setErrorCode] = useState<CloudAccountErrorCode | null>(null)
  const [profile, setProfile] = useState<CloudAccountProfile | null>(null)
  const [entitlement, setEntitlement] = useState<CloudAccountEntitlement | null>(null)
  const [usage, setUsage] = useState<CloudAccountUsage | null>(null)
  const [usageRange, setUsageRange] = useState<CloudUsageRange>('month')

  // CloudEntry keys this component by identity and workspace, so the previous
  // projection and any pending completion retire before the next paint.
  useLayoutEffect(() => {
    return () => {
      generation.current += 1
    }
  }, [])

  function close() {
    generation.current += 1
    setOpen(false)
    setProfile(null)
    setEntitlement(null)
    setUsage(null)
    setBusy(null)
    setErrorCode(null)
  }

  async function load(section: NonNullable<typeof busy>) {
    if (busy || (section !== 'profile' && !workspaceId)) return
    const current = ++generation.current
    setBusy(section)
    setErrorCode(null)
    try {
      if (section === 'profile') {
        setProfile(null)
        const value = await fetchAccountProfile(call)
        if (current === generation.current) setProfile(value)
      } else if (section === 'entitlement' && workspaceId) {
        setEntitlement(null)
        const value = await fetchAccountEntitlement(call, workspaceId)
        if (current === generation.current) setEntitlement(value)
      } else if (workspaceId) {
        setUsage(null)
        const value = await fetchAccountUsage(call, workspaceId, usageRange)
        if (current === generation.current) setUsage(value)
      }
    } catch (error) {
      if (current !== generation.current) return
      const code = classifyAccountError(error)
      if (isAccountRevocationError(code)) {
        close()
        onRevoked(code)
      } else {
        setErrorCode(code)
      }
    } finally {
      if (current === generation.current) setBusy(null)
    }
  }

  return (
    <div className="nxc-detail-actions" data-testid="next-cloud-account-details-root">
      <button
        type="button"
        className="nxc-btn"
        data-testid="next-cloud-account-details-toggle"
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
      >
        {open ? text.hide : text.toggle}
      </button>
      {open ? (
        <div
          className="nxc-detail-actions"
          data-testid="next-cloud-account-details"
          data-workspace-id={workspaceId ?? undefined}
        >
          <button
            type="button"
            className="nxc-btn"
            data-testid="next-cloud-account-load-profile"
            disabled={busy !== null}
            onClick={() => void load('profile')}
          >
            {busy === 'profile' ? text.loading : text.profile}
          </button>
          <button
            type="button"
            className="nxc-btn"
            data-testid="next-cloud-account-load-entitlement"
            disabled={busy !== null || !workspaceId}
            onClick={() => void load('entitlement')}
          >
            {busy === 'entitlement' ? text.loading : text.entitlement}
          </button>
          <select
            className="nxc-btn"
            data-testid="next-cloud-account-usage-range"
            aria-label={text.usage}
            value={usageRange}
            disabled={busy !== null}
            onChange={(event) => {
              setUsageRange(event.target.value as CloudUsageRange)
              setUsage(null)
            }}
          >
            <option value="day">{text.range.day}</option>
            <option value="week">{text.range.week}</option>
            <option value="month">{text.range.month}</option>
            <option value="total">{text.range.total}</option>
          </select>
          <button
            type="button"
            className="nxc-btn"
            data-testid="next-cloud-account-load-usage"
            disabled={busy !== null || !workspaceId}
            onClick={() => void load('usage')}
          >
            {busy === 'usage' ? text.loading : text.usage}
          </button>
          {errorCode ? (
            <span
              className="nxc-badge"
              data-tone="error"
              role="alert"
              data-testid="next-cloud-account-details-error"
              data-error={errorCode}
            >
              {text.error[errorCode]}
            </span>
          ) : null}
          {profile ? (
            <span className="nxc-status-note" data-testid="next-cloud-account-profile">
              {[profile.name, profile.email].filter(Boolean).join(' · ') || text.profile} (
              {profile.emailVerified ? text.verifiedEmail : text.unverifiedEmail})
            </span>
          ) : null}
          {entitlement ? (
            <span className="nxc-status-note" data-testid="next-cloud-account-entitlement">
              {text.planLabel}: {entitlement.effectivePlanTier} ({text.sourceLabel}:{' '}
              {entitlement.entitlementSource})
              {entitlement.checkoutPending ? ` · ${text.checkoutPending}` : ''}
            </span>
          ) : null}
          {usage ? (
            <span className="nxc-status-note" data-testid="next-cloud-account-usage">
              {text.usageTotal}: {usage.totals.tokens} / ${usage.totals.costUsd.toFixed(4)}
              {usage.mine
                ? ` · ${text.usageMine}: ${usage.mine.tokens} / $${usage.mine.costUsd.toFixed(4)}`
                : ''}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
