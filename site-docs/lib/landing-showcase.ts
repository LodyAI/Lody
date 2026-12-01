/**
 * The landing product screenshots: one per site locale and theme, captured from
 * the app Storybook by `scripts/capture-landing-showcase.mjs` into
 * `public/landing/showcase/`.
 */
export const SHOWCASE_LOCALES = {
  en: 'en',
  zh: 'zh_CN',
  'zh-hant': 'zh_Hant',
  ja: 'ja',
  ko: 'ko',
  es: 'es',
  fr: 'fr',
  ru: 'ru',
} as const satisfies Record<string, string>;

export type ShowcaseLocale = keyof typeof SHOWCASE_LOCALES;
export const SHOWCASE_THEMES = ['light', 'dark'] as const;
export type ShowcaseTheme = (typeof SHOWCASE_THEMES)[number];
/** The stage is at most 1200 CSS px wide; 2400 serves 2x screens. */
export const SHOWCASE_WIDTHS = [1200, 2400] as const;
/** Capture viewport, 1440 × 900. */
export const SHOWCASE_ASPECT = { width: 1440, height: 900 } as const;

export function showcaseSrcSet(
  locale: ShowcaseLocale,
  theme: ShowcaseTheme,
  format: 'avif' | 'webp'
): string {
  return SHOWCASE_WIDTHS.map(
    (width) => `/landing/showcase/${locale}-${theme}-${width}.${format} ${width}w`
  ).join(', ');
}
