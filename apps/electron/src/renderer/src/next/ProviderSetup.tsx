import { useEffect, useRef, useState } from 'react'
import type { Client } from './client'
import { getCopy, type Copy } from './i18n'
import { initialSetup, providerFlow, type AgentChoice, type SetupState } from './provider-api'
import './provider-setup.css'

interface ProviderSetupProps {
  client: Client | null
  copy: Copy
  onReady: (choice: AgentChoice) => void
}

const button = 'nx-btn-ghost nx-focusable'

function statusText({ busy, login, current }: SetupState, zh: boolean) {
  if (busy === 'list') return zh ? '正在读取…' : 'Loading…'
  if (busy === 'add') return zh ? '正在添加…' : 'Adding…'
  if (busy === 'retry') return zh ? '正在重试…' : 'Retrying…'
  if (busy === 'cancelSignIn' || busy === 'cancelSetup') return zh ? '正在取消…' : 'Cancelling…'
  if (busy === 'signIn' || login?.status === 'starting')
    return zh ? '正在启动登录…' : 'Starting sign-in…'
  if (login?.status === 'installing') {
    const label = zh ? '正在安装…' : 'Installing…'
    return login.percent === null ? label : label + ' ' + login.percent + '%'
  }
  if (login?.status === 'checking') return zh ? '正在验证…' : 'Checking sign-in…'
  if (login?.status === 'authorize')
    return zh ? '请在浏览器中完成登录' : 'Finish sign-in in your browser'
  switch (current?.status) {
    case 'available':
      return current.detected ? (zh ? '检测到本机配置' : 'Local settings found') : null
    case 'preparing':
      return zh ? '正在检查配置…' : 'Checking setup…'
    case 'added':
      return zh ? '已添加' : 'Added'
    case 'awaitingAuth':
      return zh ? '请登录' : 'Sign-in required'
    case 'failed':
      return zh ? '配置检查失败' : 'Setup check failed'
    default:
      return zh ? '当前配置不支持快速设置' : 'Quick setup unavailable'
  }
}

export function ProviderSetup({ client, copy, onReady }: ProviderSetupProps) {
  const zh = copy === getCopy('zh')
  const onChoice = useRef(onReady)
  onChoice.current = onReady
  const flow = useRef<ReturnType<typeof providerFlow> | null>(null)
  const [state, setState] = useState(initialSetup)
  const [openFailed, setOpenFailed] = useState(false)

  useEffect(() => {
    setState(initialSetup)
    setOpenFailed(false)
    if (!client) return
    const active = providerFlow(client.provider, setState, (choice) => onChoice.current(choice))
    flow.current = active
    void active.load()
    return () => {
      active.close()
      flow.current = null
    }
  }, [client])

  useEffect(() => {
    const active = flow.current
    if (
      !active ||
      state.busy ||
      state.error ||
      (!state.login && state.current?.status !== 'preparing')
    )
      return
    // Re-arm only after a response, never queue overlapping requests.
    const timer = setTimeout(() => {
      void active.poll()
    }, 900)
    return () => clearTimeout(timer)
  }, [state])

  const { current, busy, login, error } = state
  const locked = !client || !!busy || !!login
  const status = statusText(state, zh)
  const pending = current?.status === 'awaitingAuth' || current?.status === 'failed'
  const device = login?.status === 'authorize' ? login : null

  async function openDevice() {
    const active = flow.current
    if (!active || !device) return
    setOpenFailed(false)
    try {
      const url = new URL(device.url)
      if (url.protocol === 'https:' && !url.username && !url.password) {
        const result = await window.ipc?.invoke('app.openExternalUrl', url.href)
        if (result && typeof result === 'object' && 'opened' in result && result.opened === true)
          return
      }
    } catch {
      // Do not display native errors or the transient authorization URL.
    }
    if (active === flow.current) setOpenFailed(true)
  }

  if (!client) return null
  return (
    <section
      className="nx-provider"
      aria-label={zh ? '添加 Agent' : 'Add Agent'}
      data-testid="next-provider"
    >
      {state.items.length > 0 && (
        <select
          className="nx-select nx-focusable"
          data-testid="next-provider-kind"
          aria-label={zh ? '内置 Agent' : 'Built-in Agent'}
          value={current?.agentType ?? ''}
          onChange={(event) => flow.current?.pick(event.currentTarget.value)}
          disabled={locked}
        >
          {state.items.map((item) => (
            <option key={item.agentType} value={item.agentType}>
              {item.name}
            </option>
          ))}
        </select>
      )}
      {status && !error && (
        <span role="status" data-testid="next-provider-status">
          {status}
        </span>
      )}
      {error && (
        <span role="alert" className="nx-new-error">
          {error === 'signIn'
            ? zh
              ? '未能验证登录，请重新登录。'
              : 'Sign-in could not be verified. Sign in again.'
            : zh
              ? '未能确认设置状态。'
              : 'Setup status could not be confirmed.'}
        </span>
      )}
      {device && (
        <>
          {device.userCode && <code className="nx-provider-code">{device.userCode}</code>}
          <button
            type="button"
            className={button}
            data-testid="next-provider-open"
            onClick={() => void openDevice()}
          >
            {zh ? '在浏览器中打开' : 'Open browser'}
          </button>
          {openFailed && (
            <span role="alert" className="nx-new-error">
              {zh ? '打开浏览器失败。' : 'Could not open browser.'}
            </span>
          )}
        </>
      )}
      {error === 'request' && (
        <button
          type="button"
          className={button}
          disabled={!!busy}
          onClick={() => void (login ? flow.current?.poll() : flow.current?.load())}
        >
          {copy.retry}
        </button>
      )}
      {!login && error !== 'request' && current?.status === 'available' && (
        <button
          type="button"
          className={button}
          disabled={locked}
          data-testid="next-provider-add"
          onClick={() => void flow.current?.load('add')}
        >
          {zh ? '添加 Agent' : 'Add Agent'}
        </button>
      )}
      {!login && error !== 'request' && (pending || current?.status === 'added') && (
        <button
          type="button"
          className={button}
          disabled={locked}
          data-testid="next-provider-login"
          onClick={() => {
            setOpenFailed(false)
            void flow.current?.signIn()
          }}
        >
          {zh ? '登录本机账号' : 'Sign in to local CLI'}
        </button>
      )}
      {!login && error !== 'request' && current?.status === 'added' && (
        <button
          type="button"
          className={button}
          disabled={locked}
          data-testid="next-provider-use"
          onClick={() => flow.current?.use()}
        >
          {zh ? '选用' : 'Use'}
        </button>
      )}
      {!login && error !== 'request' && pending && (
        <button
          type="button"
          disabled={locked}
          className={button}
          data-testid="next-provider-retry"
          onClick={() => void flow.current?.load('retry')}
        >
          {copy.retry}
        </button>
      )}
      {(login || (error !== 'request' && (pending || current?.status === 'preparing'))) && (
        <button
          type="button"
          className={button}
          data-testid="next-provider-cancel"
          disabled={!!busy}
          onClick={() => void (login ? flow.current?.cancel() : flow.current?.load('cancelSetup'))}
        >
          {login ? (zh ? '取消登录' : 'Cancel sign-in') : zh ? '取消添加' : 'Cancel setup'}
        </button>
      )}
    </section>
  )
}
