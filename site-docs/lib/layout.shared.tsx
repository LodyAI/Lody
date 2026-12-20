import { localizeSitePath, type SiteLocale } from '@site/src/site-pages/shared';
import type { BaseLayoutProps } from 'fumadocs-ui/layouts/shared';

import { BookOpen } from 'lucide-react';

export function baseOptions(locale: SiteLocale, label: string): BaseLayoutProps {
  return {
    nav: {
      title: (
        <>
          <BookOpen size={17} aria-hidden="true" />
          {label}
        </>
      ),
      url: localizeSitePath('/docs', locale),
    },
    // Locale, theme and social links live in the shared header and footer.
    links: [],
    searchToggle: { enabled: true },
    themeSwitch: {
      enabled: false,
    },
    slots: {
      languageSelect: false,
    },
    i18n: true,
  };
}
