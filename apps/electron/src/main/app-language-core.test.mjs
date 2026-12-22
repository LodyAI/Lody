import assert from 'node:assert/strict'
import test from 'node:test'
import { createAppTranslator, resolveStartupLanguage } from './app-language-core.ts'

void test('startup dialogs speak the persisted choice, else the first supported OS language', () => {
  // The renderer's last explicit choice wins over the OS.
  assert.equal(
    resolveStartupLanguage({ stored: 'ja', preferredSystemLanguages: ['zh-Hant-TW'] }),
    'ja'
  )
  // First run: the OS list in order, skipping languages Lody does not ship.
  assert.equal(
    resolveStartupLanguage({ stored: null, preferredSystemLanguages: ['nl-NL', 'zh-Hant-HK'] }),
    'zh_Hant'
  )
  assert.equal(
    resolveStartupLanguage({ stored: 'klingon', preferredSystemLanguages: ['zh-CN'] }),
    'zh_CN'
  )
  // Nothing usable: Chromium's locale, then English.
  assert.equal(
    resolveStartupLanguage({ stored: null, preferredSystemLanguages: [], systemLocale: 'fr-CA' }),
    'fr'
  )
  assert.equal(resolveStartupLanguage({ stored: null, preferredSystemLanguages: ['nl'] }), 'en')
})

function deferred() {
  let resolve
  const promise = new Promise((done) => {
    resolve = done
  })
  return { promise, resolve }
}

void test('main text is English until a language loads, then redraws in it', async () => {
  const zh = deferred()
  const translator = createAppTranslator({
    en: { 'desktop.tray.open': 'Open {{appName}}', 'desktop.tray.quit': 'Quit' },
    loaders: {
      zh_CN: () => zh.promise,
      zh_Hant: async () => ({ default: {} }),
      ja: async () => ({ default: {} }),
      ko: async () => ({ default: {} }),
      es: async () => ({ default: {} }),
      fr: async () => ({ default: {} }),
      ru: async () => ({ default: {} })
    }
  })
  const heard = []
  translator.subscribe((language) => heard.push([language, translator.t('desktop.tray.quit')]))

  const switched = translator.setLanguage('zh_CN')
  // Not loaded yet: English rather than a raw key, and drawn surfaces hear the switch.
  assert.equal(translator.t('desktop.tray.open', { appName: 'Lody' }), 'Open Lody')
  zh.resolve({ default: { 'desktop.tray.open': '打开 {{appName}}' } })
  await switched
  assert.equal(translator.t('desktop.tray.open', { appName: 'Lody' }), '打开 Lody')
  // A key the locale lacks falls back to English, then to the stated fallback.
  assert.equal(translator.t('desktop.tray.quit'), 'Quit')
  assert.equal(translator.translate('desktop.missing', 'Fallback'), 'Fallback')
  assert.deepEqual(heard, [
    ['zh_CN', 'Quit'],
    ['zh_CN', 'Quit']
  ])
})

void test('a superseded language load does not redraw over the newer choice', async () => {
  const ja = deferred()
  const translator = createAppTranslator({
    en: { greeting: 'Hello' },
    loaders: {
      zh_CN: async () => ({ default: {} }),
      zh_Hant: async () => ({ default: {} }),
      ja: () => ja.promise,
      ko: async () => ({ default: {} }),
      es: async () => ({ default: {} }),
      fr: async () => ({ default: { greeting: 'Bonjour' } }),
      ru: async () => ({ default: {} })
    }
  })
  const heard = []
  translator.subscribe((language) => heard.push(language))
  const first = translator.setLanguage('ja')
  await translator.setLanguage('fr')
  ja.resolve({ default: { greeting: 'こんにちは' } })
  await first
  assert.equal(translator.getLanguage(), 'fr')
  assert.equal(translator.t('greeting'), 'Bonjour')
  assert.deepEqual(heard, ['ja', 'fr', 'fr'])
})
