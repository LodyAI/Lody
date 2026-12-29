import { app } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { normalizeSupportedLanguage, type SupportedLanguage } from '@lody/shared/language'
import en from '../../../../locales/en.json'
import {
  createAppTranslator,
  resolveStartupLanguage,
  type LocaleLoaders,
  type LocaleResources
} from './app-language-core'

// Kept free of stores and windows: `index.ts` reads it for startup dialogs
// before the application module (and its credential stores) loads.

const loaders: LocaleLoaders = {
  zh_CN: () => import('../../../../locales/zh_CN.json') as Promise<{ default: LocaleResources }>,
  zh_Hant: () =>
    import('../../../../locales/zh_Hant.json') as Promise<{ default: LocaleResources }>,
  ja: () => import('../../../../locales/ja.json') as Promise<{ default: LocaleResources }>,
  ko: () => import('../../../../locales/ko.json') as Promise<{ default: LocaleResources }>,
  es: () => import('../../../../locales/es.json') as Promise<{ default: LocaleResources }>,
  fr: () => import('../../../../locales/fr.json') as Promise<{ default: LocaleResources }>,
  ru: () => import('../../../../locales/ru.json') as Promise<{ default: LocaleResources }>
}

const translator = createAppTranslator({
  en: en as LocaleResources,
  loaders,
  onLoadError: (language, error) => {
    console.warn(`[i18n] Failed to load locale ${language}:`, error)
  }
})

/** The renderer's last explicit choice, so the next launch's early dialogs speak it. */
const LANGUAGE_FILE = 'app-language.json'
let initialized = false
/** What the file holds, once read: writes are skipped when the choice is unchanged. */
let persisted: SupportedLanguage | null | undefined

function languageFilePath(): string {
  return join(app.getPath('userData'), LANGUAGE_FILE)
}

function readStoredLanguage(): SupportedLanguage | null {
  if (persisted !== undefined) return persisted
  try {
    const parsed: unknown = JSON.parse(readFileSync(languageFilePath(), 'utf8'))
    persisted = normalizeSupportedLanguage(
      parsed && typeof parsed === 'object' ? (parsed as { language?: unknown }).language : null
    )
  } catch {
    persisted = null
  }
  return persisted
}

/** Language lookups must never block startup: any failure falls back to English. */
function readSystemLanguages(): { preferred: string[]; locale: string | null } {
  try {
    return {
      preferred: app.getPreferredSystemLanguages?.() ?? [],
      locale: appIsReady() ? (app.getLocale?.() ?? null) : null
    }
  } catch {
    return { preferred: [], locale: null }
  }
}

function appIsReady(): boolean {
  try {
    return app.isReady?.() ?? false
  } catch {
    return false
  }
}

function initialize(): Promise<void> {
  if (initialized) return Promise.resolve()
  initialized = true
  const system = readSystemLanguages()
  const language = resolveStartupLanguage({
    stored: readStoredLanguage(),
    preferredSystemLanguages: system.preferred,
    systemLocale: system.locale
  })
  return translator.setLanguage(language)
}

/**
 * Settles the language before main shows text of its own. Startup dialogs await
 * this after `app.whenReady()`; a renderer's explicit choice later replaces it.
 */
export async function prepareAppLanguage(): Promise<void> {
  try {
    await initialize()
    await translator.loaded()
  } catch (error) {
    console.warn('[i18n] Failed to prepare the app language; using English:', error)
  }
}

/** The renderer's chosen product language; persisted for the next launch. */
export function setAppLanguage(locale: string): SupportedLanguage {
  const language = normalizeSupportedLanguage(locale) ?? 'en'
  initialized = true
  void translator.setLanguage(language)
  if (readStoredLanguage() === language) return language
  try {
    writeFileSync(languageFilePath(), JSON.stringify({ language }))
    persisted = language
  } catch (error) {
    console.warn('[i18n] Failed to persist the app language:', error)
  }
  return language
}

export function getAppLanguage(): SupportedLanguage {
  if (!initialized && appIsReady()) void initialize().catch(() => {})
  return translator.getLanguage()
}

/** Text for `key` in the product language; English (then the key) when missing. */
export function translateAppText(key: string, vars?: Record<string, string | number>): string {
  getAppLanguage()
  return translator.t(key, vars)
}

/** As `translateAppText`, with an explicit fallback for keys a locale may not carry. */
export function translateMenu(
  key: string,
  fallback: string,
  vars?: Record<string, string | number>
): string {
  getAppLanguage()
  return translator.translate(key, fallback, vars)
}

/** Hears every language change, and again once that language's text has loaded. */
export function onAppLanguageChange(listener: (language: SupportedLanguage) => void): () => void {
  return translator.subscribe(listener)
}
