import { memo, useId, type ReactNode } from 'react'
import { detectLocale } from './i18n'
import { FONT_SIZES, useSettings } from './useSettings'
import './settings.css'

const labels = {
  en: {
    title: 'Display settings',
    size: 'Conversation text size',
    wide: 'Full-width conversation',
    reset: 'Reset',
    inherited: 'Default',
    on: 'On',
    off: 'Off',
    retry: 'Retry',
    dismiss: 'Dismiss',
    conflict: 'Changed in another window. The latest value is shown.',
    busy: 'Another window is saving this setting.',
    failed: 'Could not save this setting.',
    unavailable: 'Local settings are unavailable.',
    invalid: 'Saved value is unreadable. Using the default.'
  },
  zh: {
    title: '显示设置',
    size: '对话字号',
    wide: '对话铺满窗口',
    reset: '重置',
    inherited: '默认',
    on: '开启',
    off: '关闭',
    retry: '重试',
    dismiss: '忽略',
    conflict: '其他窗口已修改该设置，当前显示最新值。',
    busy: '其他窗口正在保存此设置。',
    failed: '未能保存此设置。',
    unavailable: '暂时无法读取本机设置。',
    invalid: '无法读取已保存的值，暂用默认值。'
  }
}

type Settings = ReturnType<typeof useSettings>

function PreferenceRow({
  name,
  field,
  controlId,
  text,
  children
}: {
  name: keyof Settings
  field: Settings[keyof Settings]
  controlId: string
  text: (typeof labels)['en']
  children: ReactNode
}) {
  let retry = text.retry
  if (field.draft === null) retry += ` ${text.reset}`
  else if (typeof field.draft === 'number') retry += ` ${field.draft} px`
  else if (typeof field.draft === 'boolean') retry += ` ${field.draft ? text.on : text.off}`
  return (
    <div className="nx-preference" aria-busy={field.saving}>
      <div className="nx-preference-line">
        <label htmlFor={controlId}>{text[name]}</label>
        {children}
        <button
          type="button"
          data-testid={`next-settings-reset-${name}`}
          className="nx-btn-ghost nx-focusable"
          disabled={field.disabled || field.inherited}
          aria-label={`${text.reset} ${text[name]}`}
          onClick={() => field.change(null)}
        >
          {field.inherited ? text.inherited : text.reset}
        </button>
      </div>
      {field.issue && (
        <div
          role="status"
          data-testid={`next-settings-issue-${name}`}
          className="nx-preference-note"
        >
          <span>{text[field.issue]}</span>
          {field.retry && (
            <button
              type="button"
              data-testid={`next-settings-retry-${name}`}
              className="nx-btn-ghost nx-focusable"
              onClick={field.retry}
            >
              {retry}
            </button>
          )}
          {field.retry && field.issue !== 'unavailable' && (
            <button type="button" className="nx-btn-ghost nx-focusable" onClick={field.dismiss}>
              {text.dismiss}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

export const SettingsPanel = memo(function SettingsPanel() {
  const id = useId()
  const text = labels[detectLocale()]
  const { size, wide } = useSettings()
  return (
    <>
      <button
        type="button"
        data-testid="next-settings-toggle"
        className="nx-display-toggle nx-focusable"
        title={text.title}
        aria-label={text.title}
        popoverTarget={id}
      >
        <svg
          aria-hidden="true"
          width="16"
          height="16"
          viewBox="0 0 20 20"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        >
          <path d="M2 5.5h3m5 0h8M2 14.5h8m5 0h3" />
          <circle cx="7.5" cy="5.5" r="2.5" />
          <circle cx="12.5" cy="14.5" r="2.5" />
        </svg>
      </button>
      <div
        id={id}
        role="dialog"
        popover="auto"
        data-testid="next-settings-panel"
        aria-label={text.title}
        className="nx-display-panel nx-no-drag nx-scroll"
      >
        <strong>{text.title}</strong>
        <PreferenceRow name="size" field={size} controlId={`${id}-size`} text={text}>
          <select
            id={`${id}-size`}
            data-testid="next-settings-size"
            className="nx-focusable"
            value={size.value}
            disabled={size.disabled}
            onChange={(event) => {
              const value = FONT_SIZES.find((n) => String(n) === event.currentTarget.value)
              if (value !== undefined) size.change(value)
            }}
          >
            {FONT_SIZES.map((value) => (
              <option key={value} value={value}>
                {value} px
              </option>
            ))}
          </select>
        </PreferenceRow>
        <PreferenceRow name="wide" field={wide} controlId={`${id}-wide`} text={text}>
          <input
            id={`${id}-wide`}
            type="checkbox"
            role="switch"
            data-testid="next-settings-wide"
            className="nx-focusable"
            checked={wide.value}
            disabled={wide.disabled}
            onChange={(event) => wide.change(event.currentTarget.checked)}
          />
        </PreferenceRow>
      </div>
    </>
  )
})
