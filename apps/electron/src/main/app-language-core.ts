import {
  bcp47ToSupportedLanguage,
  normalizeSupportedLanguage,
  type SupportedLanguage
} from '@lody/shared/language'

export type LocaleResources = Record<string, string>
export type LocaleLoaders = Record<
  Exclude<SupportedLanguage, 'en'>,
  () => Promise<{ default: LocaleResources }>
>

/**
 * The language main-process text speaks before any renderer has said which one
 * the person chose: the choice the last renderer persisted, else the first OS
 * preference Lody supports (the renderer's own first-run rule), else English.
 */
export function resolveStartupLanguage(input: {
  stored: unknown
  preferredSystemLanguages: readonly string[]
  systemLocale?: string | null
}): SupportedLanguage {
  const stored = normalizeSupportedLanguage(input.stored)
  if (stored) return stored
  for (const candidate of input.preferredSystemLanguages) {
    const matched = bcp47ToSupportedLanguage(candidate)
    if (matched) return matched
  }
  return bcp47ToSupportedLanguage(input.systemLocale) ?? 'en'
}

function interpolate(value: string, vars?: Record<string, string | number>): string {
  if (!vars) return value
  return value.replace(/\{\{\s*(\w+)\s*\}\}/g, (token, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : token
  )
}

export type AppTranslator = ReturnType<typeof createAppTranslator>

/**
 * Main-process translations over the shared `locales/*.json`. English is bundled
 * eagerly; other languages load on first use, and text asked for meanwhile is
 * English rather than a key. Listeners hear a change immediately and again once
 * that language's resources arrive, so drawn menus can redraw in it.
 */
export function createAppTranslator(options: {
  en: LocaleResources
  loaders: LocaleLoaders
  onLoadError?: (language: SupportedLanguage, error: unknown) => void
}) {
  const resources: Partial<Record<SupportedLanguage, LocaleResources>> = { en: options.en }
  const pending = new Map<SupportedLanguage, Promise<void>>()
  const listeners = new Set<(language: SupportedLanguage) => void>()
  let current: SupportedLanguage = 'en'
  let generation = 0

  function ensureLoaded(language: SupportedLanguage): Promise<void> {
    if (resources[language]) return Promise.resolve()
    let load = pending.get(language)
    if (!load) {
      const loader = language === 'en' ? undefined : options.loaders[language]
      load = loader
        ? loader().then((mod) => {
            resources[language] = mod.default
          })
        : Promise.resolve()
      pending.set(language, load)
      load.catch(() => pending.delete(language))
    }
    return load
  }

  function notify(): void {
    for (const listener of listeners) listener(current)
  }

  function lookup(key: string): string | undefined {
    return (resources[current] ?? resources.en)?.[key] ?? resources.en?.[key]
  }

  return {
    getLanguage: (): SupportedLanguage => current,
    /** Switches now (English until loaded) and resolves once the language's text is in. */
    setLanguage(language: SupportedLanguage): Promise<void> {
      const request = ++generation
      const changed = language !== current
      current = language
      if (changed) notify()
      if (resources[language]) return Promise.resolve()
      return ensureLoaded(language).then(
        () => {
          if (request === generation) notify()
        },
        (error: unknown) => {
          options.onLoadError?.(language, error)
        }
      )
    },
    /** Resolves once the current language's text is in (or failed to load). */
    loaded(): Promise<void> {
      return ensureLoaded(current).catch(() => {})
    },
    /** Text for `key` in the current language; English, then the key, when missing. */
    t(key: string, vars?: Record<string, string | number>): string {
      return interpolate(lookup(key) ?? key, vars)
    },
    /** As `t`, with an explicit fallback for keys a locale file may not carry. */
    translate(key: string, fallback: string, vars?: Record<string, string | number>): string {
      return interpolate(lookup(key) ?? fallback, vars)
    },
    subscribe(listener: (language: SupportedLanguage) => void): () => void {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
}
