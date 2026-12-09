import type { ShowcaseLocale, ShowcaseTheme } from './landing-showcase';

export const MOBILE_SHOWCASE_SCREENS = ['island', 'activity', 'chats', 'chat', 'today'] as const;
export type MobileShowcaseScreen = (typeof MOBILE_SHOWCASE_SCREENS)[number];
export const MOBILE_SHOWCASE_THEMES: readonly ShowcaseTheme[] = ['light', 'dark'];

/** iPhone 17 Pro capture aspect ratio (1206 × 2622 scaled to 560w). */
export const MOBILE_SHOWCASE_ASPECT = { width: 560, height: 1218 } as const;

export function mobileShowcaseSrc(
  locale: ShowcaseLocale,
  theme: ShowcaseTheme,
  screen: MobileShowcaseScreen,
  format: 'avif' | 'webp'
): string {
  return `/landing/mobile-showcase/${locale}-${theme}-${screen}.${format}`;
}
