import { useLayoutEffect, useRef, useState } from 'react'
import { LANGUAGE_STORAGE_KEY, detectSystemLocale, parseStoredLocale, type Locale } from './i18n'

// Match the device-scoped atomWithStorage keys in packages/components/src/atoms/settings.ts.
// Each key is its own save unit. A reset removes just that override.
export const FONT_SIZES = [12, 13, 14, 15, 16] as const
export const TERMINAL_FONT_SIZES = [
  9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24
] as const
const DEFAULT_SIZE = 14
const DEFAULT_TERMINAL_SIZE = 13
const SIZE = 'lody-conversation-font-size'
const WIDE = 'lody-conversation-wide-mode'
const TERMINAL_SIZE = 'lody-terminal-font-size'

const keyListeners = new Map<string, Set<() => void>>()

function subscribeKey(key: string, listener: () => void): () => void {
  let set = keyListeners.get(key)
  if (!set) {
    set = new Set()
    keyListeners.set(key, set)
  }
  set.add(listener)
  return () => {
    set?.delete(listener)
    if (set && set.size === 0) keyListeners.delete(key)
  }
}

function notifyKey(key: string): void {
  const set = keyListeners.get(key)
  if (!set) return
  for (const listener of set) listener()
}

function fontSize(value: unknown) {
  if (value === 'small') return 12
  if (value === 'large') return 16
  if (value === 'default') return DEFAULT_SIZE
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  // Older builds stored free-form numbers. Keep the closest tier, rounding ties up.
  return Math.min(16, Math.max(12, Math.round(value)))
}

function terminalFontSize(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.min(24, Math.max(9, Math.round(value)))
}

function isOtherLanguageString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0 && parseStoredLocale(value) === null
}

// null means inherited. undefined means storage could not be read, never an empty key.
function read(key: string): string | null | undefined {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return undefined
  }
}

function decode<T>(raw: string | null | undefined, parse: (input: unknown) => T | null) {
  if (raw == null) return null
  try {
    return parse(JSON.parse(raw))
  } catch {
    return null
  }
}

function isPreservedRaw(raw: string | null | undefined, check?: (input: unknown) => boolean) {
  if (raw == null || !check) return false
  try {
    return check(JSON.parse(raw))
  } catch {
    return false
  }
}

type Failure = 'conflict' | 'busy' | 'failed'
type Edit<T> = { value: T | null; state: 'saving' | Failure }

function usePreference<T extends number | boolean | string>(
  key: string,
  fallback: T,
  parse: (input: unknown) => T | null,
  preserveUnknown?: (input: unknown) => boolean
) {
  const [raw, setRaw] = useState(() => read(key))
  const [edit, setEdit] = useState<Edit<T> | null>(null)
  const generation = useRef(0)
  useLayoutEffect(() => {
    // Read the current value on each hint. Delayed events can carry an older value.
    const refresh = () => setRaw(read(key))
    const changed = (event: StorageEvent) => {
      if (event.key === key || event.key === null) refresh()
    }
    const unsubscribeLocal = subscribeKey(key, refresh)
    window.addEventListener('storage', changed)
    window.addEventListener('pageshow', refresh)
    window.addEventListener('focus', refresh)
    refresh()
    return () => {
      generation.current++
      unsubscribeLocal()
      window.removeEventListener('storage', changed)
      window.removeEventListener('pageshow', refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [key])

  async function change(value: T | null) {
    const id = ++generation.current
    setEdit({ value, state: 'saving' })
    let result: Failure | 'saved'
    try {
      // A non-waiting Web Lock serializes participating windows. Compare
      // the exact observed value, including absence, before touching this key.
      result = await navigator.locks.request(
        key,
        { ifAvailable: true },
        (lock): Failure | 'saved' => {
          if (!lock || id !== generation.current) return 'busy'
          if (raw === undefined || (value !== null && parse(value) !== value)) return 'failed'
          const storage = window.localStorage
          if (storage.getItem(key) !== raw) return 'conflict'
          if (value === null) storage.removeItem(key)
          else storage.setItem(key, JSON.stringify(value))
          return 'saved'
        }
      )
    } catch {
      result = 'failed'
    }
    if (result === 'saved') notifyKey(key)
    if (id !== generation.current) return
    setRaw(read(key))
    setEdit(result === 'saved' ? null : { value, state: result })
  }

  const explicit = decode(raw, parse)
  const preserved = raw !== null && explicit === null && isPreservedRaw(raw, preserveUnknown)
  const saving = edit?.state === 'saving'
  const unavailable = raw === undefined
  let issue: Failure | 'unavailable' | 'invalid' | null = null
  if (unavailable) issue = 'unavailable'
  else if (edit && edit.state !== 'saving') issue = edit.state
  else if (raw !== null && explicit === null && !preserved && !saving) issue = 'invalid'
  return {
    value: (saving ? edit.value : explicit) ?? fallback,
    inherited: saving ? edit.value === null : raw === null,
    preserved: !saving && preserved,
    disabled: saving || unavailable,
    saving,
    issue,
    draft: !unavailable && !saving ? edit?.value : undefined,
    change: (value: T | null) => void change(value),
    retry: unavailable
      ? () => setRaw(read(key))
      : edit && !saving
        ? () => void change(edit.value)
        : null,
    dismiss: () => setEdit(null)
  }
}

/** Reactive device-scoped UI locale override (falls back to system locale; never overwrites other languages). */
export function useLocalePreference(): Locale {
  return usePreference<Locale>(
    LANGUAGE_STORAGE_KEY,
    detectSystemLocale(),
    parseStoredLocale,
    isOtherLanguageString
  ).value
}

/** Reactive device-scoped terminal font size (`9..24`, default `13`). */
export function useTerminalFontSize(): number {
  return usePreference<number>(TERMINAL_SIZE, DEFAULT_TERMINAL_SIZE, terminalFontSize).value
}

/** All preferences belong to this display device and work without the workspace bridge. */
export function useSettings() {
  const language = usePreference<Locale>(
    LANGUAGE_STORAGE_KEY,
    detectSystemLocale(),
    parseStoredLocale,
    isOtherLanguageString
  )
  const size = usePreference<number>(SIZE, DEFAULT_SIZE, fontSize)
  const wide = usePreference<boolean>(WIDE, false, (v) => (typeof v === 'boolean' ? v : null))
  const terminalSize = usePreference<number>(TERMINAL_SIZE, DEFAULT_TERMINAL_SIZE, terminalFontSize)

  useLayoutEffect(() => {
    const root = document.documentElement
    root.lang = language.value
    root.style.setProperty('--ui-font-size', `${size.value}px`)
    root.toggleAttribute('data-nx-wide', wide.value)
    return () => {
      root.style.removeProperty('--ui-font-size')
      root.removeAttribute('data-nx-wide')
    }
  }, [language.value, size.value, wide.value])

  return { language, size, wide, terminalSize }
}
