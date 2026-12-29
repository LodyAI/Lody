import type { SupportedLanguage } from '@lody/shared/language'

/**
 * The recovery page runs without i18next (the product bundle is what failed),
 * so its own few words carry a table, like `@lody/components/lib/boot-failure`.
 */
export const RECOVERY_PAGE_COPY: Record<
  SupportedLanguage,
  { documentTitle: string; fallbackMessage: string }
> = {
  en: {
    documentTitle: 'Lody — Recovery',
    fallbackMessage: 'Lody could not load the main window.'
  },
  zh_CN: { documentTitle: 'Lody — 恢复', fallbackMessage: 'Lody 无法加载主窗口。' },
  zh_Hant: { documentTitle: 'Lody — 復原', fallbackMessage: 'Lody 無法載入主視窗。' },
  ja: {
    documentTitle: 'Lody — 復旧',
    fallbackMessage: 'Lody のメインウィンドウを読み込めませんでした。'
  },
  ko: { documentTitle: 'Lody — 복구', fallbackMessage: 'Lody 기본 창을 불러오지 못했습니다.' },
  es: {
    documentTitle: 'Lody — Recuperación',
    fallbackMessage: 'Lody no pudo cargar la ventana principal.'
  },
  fr: {
    documentTitle: 'Lody — Récupération',
    fallbackMessage: 'Lody n’a pas pu charger la fenêtre principale.'
  },
  ru: {
    documentTitle: 'Lody — Восстановление',
    fallbackMessage: 'Lody не удалось загрузить главное окно.'
  }
}
