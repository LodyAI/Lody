import * as stylex from '@stylexjs/stylex';
import { createInstance, type i18n as I18nInstance } from 'i18next';
import { useTheme } from 'next-themes';
import { useEffect, useState, type ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import { SpinnerLabelContext } from '@lody/ui/spinner';
import { componentPaletteThemes, ThemeRoot } from '@lody/ui/theme';
import {
  darkShadowTheme,
  darkSheenTheme,
  lightShadowTheme,
  lightSheenTheme,
} from '@lody/ui/tokens/colors.stylex';
import { scopedConversationTheme } from '@lody/views/conversation/tokens.stylex';
import { cn } from '@lody/views/lib/cn';
import { productDarkPalette, productLightPalette } from '@lody/views/tokens/lody-ui-palette.stylex';
import { scopedThemeColors } from '@lody/views/tokens/theme-colors.stylex';
import { scopedThemeSpace } from '@lody/views/tokens/theme-scale.stylex';
import { VIEWS_I18N_RESOURCES } from '@site/lib/views-i18n.generated';
import type { SiteLocale } from '@site/src/site-pages/shared';

const i18nInstances = new Map<SiteLocale, I18nInstance>();

function getSiteViewsI18n(locale: SiteLocale): I18nInstance {
  const existing = i18nInstances.get(locale);
  if (existing) return existing;

  const instance = createInstance();
  void instance.init({
    lng: locale,
    fallbackLng: 'en',
    initImmediate: false,
    showSupportNotice: false,
    resources: {
      en: { translation: VIEWS_I18N_RESOURCES.en },
      [locale]: { translation: VIEWS_I18N_RESOURCES[locale] },
    },
    interpolation: { escapeValue: false },
  });
  i18nInstances.set(locale, instance);
  return instance;
}

export function SiteViewsPreviewScope({
  locale = 'en',
  className,
  children,
}: {
  locale?: SiteLocale;
  className?: string;
  children: ReactNode;
}) {
  const { resolvedTheme } = useTheme();
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  const isDark = mounted && resolvedTheme === 'dark';
  const i18n = getSiteViewsI18n(locale);
  const loadingLabel = VIEWS_I18N_RESOURCES[locale]?.['common.loading'] ?? 'Loading';

  const paletteProps = stylex.props(
    isDark ? productDarkPalette : productLightPalette,
    isDark ? darkShadowTheme : lightShadowTheme,
    isDark ? darkSheenTheme : lightSheenTheme,
    ...componentPaletteThemes,
    scopedThemeColors,
    scopedThemeSpace,
    scopedConversationTheme
  );

  return (
    <I18nextProvider i18n={i18n}>
      <SpinnerLabelContext value={loadingLabel}>
        <ThemeRoot mode={isDark ? 'dark' : 'light'}>
          <div
            className={cn('lody-app-preview not-prose', paletteProps.className, className)}
            style={paletteProps.style}
          >
            {children}
          </div>
        </ThemeRoot>
      </SpinnerLabelContext>
    </I18nextProvider>
  );
}
