import { useLocation, useNavigate, useRouter } from '@tanstack/react-router';
import { RootProvider } from 'fumadocs-ui/provider/tanstack';
import { lazy, useEffect, type ReactNode } from 'react';
import { installSiteAnalyticsListeners } from '@site/lib/site-analytics';
import {
  detectSiteLocaleFromPath,
  localizeSitePath,
  SITE_LOCALE_META,
  SITE_LOCALES,
  switchSiteLocalePath,
  type SiteLocale,
} from '@site/src/site-pages/shared';

import { SiteAnchor } from './site-anchor';
import { scheduleAfterLoadIdle } from '@site/lib/after-first-paint';
export { APP_OWNED_PATHS } from '../lib/site-url.mjs';
import { CookieConsentBanner } from './cookie-consent-banner';

const DocsSearchDialog = lazy(() =>
  import('./docs-search-dialog').then(({ DocsSearchDialog }) => ({ default: DocsSearchDialog }))
);

const locales = SITE_LOCALES.map((locale) => ({
  locale,
  name: SITE_LOCALE_META[locale].label,
}));

const translationsByLocale: Record<
  SiteLocale,
  {
    chooseLanguage: string;
    search: string;
    searchNoResult: string;
    toc: string;
    tocNoHeadings: string;
    lastUpdate: string;
    nextPage: string;
    previousPage: string;
    chooseTheme: string;
  }
> = {
  en: {
    chooseLanguage: 'Choose language',
    search: 'Search',
    searchNoResult: 'No results found',
    toc: 'On this page',
    tocNoHeadings: 'No headings',
    lastUpdate: 'Last updated on',
    nextPage: 'Next',
    previousPage: 'Previous',
    chooseTheme: 'Theme',
  },
  zh: {
    chooseLanguage: '选择语言',
    search: '搜索文档',
    searchNoResult: '没有找到相关内容',
    toc: '本页目录',
    tocNoHeadings: '无标题',
    lastUpdate: '最后更新于',
    nextPage: '下一页',
    previousPage: '上一页',
    chooseTheme: '主题',
  },
  'zh-hant': {
    chooseLanguage: '選擇語言',
    search: '搜尋文件',
    searchNoResult: '找不到相關內容',
    toc: '本頁目錄',
    tocNoHeadings: '沒有標題',
    lastUpdate: '最後更新於',
    nextPage: '下一頁',
    previousPage: '上一頁',
    chooseTheme: '佈景主題',
  },
  ja: {
    chooseLanguage: '言語を選択',
    search: 'ドキュメントを検索',
    searchNoResult: '一致する結果が見つかりません',
    toc: '目次',
    tocNoHeadings: '見出しはありません',
    lastUpdate: '最終更新日',
    nextPage: '次のページ',
    previousPage: '前のページ',
    chooseTheme: 'テーマ',
  },
  ko: {
    chooseLanguage: '언어 선택',
    search: '문서 검색',
    searchNoResult: '검색 결과가 없습니다',
    toc: '이 페이지의 목차',
    tocNoHeadings: '제목 없음',
    lastUpdate: '마지막 업데이트',
    nextPage: '다음 페이지',
    previousPage: '이전 페이지',
    chooseTheme: '테마',
  },
  es: {
    chooseLanguage: 'Elegir idioma',
    search: 'Buscar en la documentación',
    searchNoResult: 'No se encontraron resultados',
    toc: 'En esta página',
    tocNoHeadings: 'Sin encabezados',
    lastUpdate: 'Última actualización el',
    nextPage: 'Siguiente',
    previousPage: 'Anterior',
    chooseTheme: 'Tema',
  },
  fr: {
    chooseLanguage: 'Choisir la langue',
    search: 'Rechercher dans la documentation',
    searchNoResult: 'Aucun résultat trouvé',
    toc: 'Sur cette page',
    tocNoHeadings: 'Aucun titre',
    lastUpdate: 'Dernière mise à jour le',
    nextPage: 'Suivant',
    previousPage: 'Précédent',
    chooseTheme: 'Thème',
  },
  ru: {
    chooseLanguage: 'Выбрать язык',
    search: 'Поиск по документации',
    searchNoResult: 'Ничего не найдено',
    toc: 'На этой странице',
    tocNoHeadings: 'Нет заголовков',
    lastUpdate: 'Последнее обновление',
    nextPage: 'Далее',
    previousPage: 'Назад',
    chooseTheme: 'Тема',
  },
};

const frameworkComponents = { Link: SiteAnchor };

// Warm just the five navigation destinations for the current language. Leave articles,
// other locales and bandwidth-constrained visitors on demand.
function usePrimaryRoutes(locale: SiteLocale) {
  const router = useRouter();
  useEffect(() => {
    const { connection, deviceMemory } = navigator as Navigator & {
      connection?: { saveData?: boolean; effectiveType?: string };
      deviceMemory?: number;
    };
    if (
      matchMedia('(hover: none), (pointer: coarse)').matches ||
      connection?.saveData ||
      /2g|3g/.test(connection?.effectiveType ?? '') ||
      (deviceMemory && deviceMemory <= 4) ||
      navigator.hardwareConcurrency <= 4
    )
      return;
    return scheduleAfterLoadIdle(() => {
      if (document.hidden) return;
      for (const path of ['/docs', '/changelog', '/blog', '/price', '/download']) {
        const to = localizeSitePath(path, locale);
        if (router.state.location.pathname.replace(/\/$/u, '') === to) continue;
        // When a reader switches tabs, the router discards loader-free matches
        // even if their chunks are still loading. Warm just the code in that case.
        const route = router.routesByPath[to as keyof typeof router.routesByPath];
        if (route && !route.options.loader) {
          void router.loadRouteChunk(route)?.catch(() => undefined);
        } else {
          void router.preloadRoute({ to: to as never }).catch(() => undefined);
        }
      }
    });
  }, [locale, router]);
}

export function SiteRootProvider({ children }: { children: ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  const pathname = location.pathname;
  const locale = detectSiteLocaleFromPath(pathname);
  usePrimaryRoutes(locale);

  useEffect(
    () =>
      installSiteAnalyticsListeners({
        nightlyBaseUrl: import.meta.env.VITE_NIGHTLY_UPDATE_URL,
      }),
    []
  );

  return (
    <RootProvider
      components={frameworkComponents}
      theme={{ defaultTheme: 'dark', disableTransitionOnChange: false }}
      search={{ SearchDialog: DocsSearchDialog, preload: false }}
      i18n={{
        locale,
        locales,
        translations: translationsByLocale[locale],
        onLocaleChange: (targetLocale) => {
          void navigate({
            to: switchSiteLocalePath(pathname, targetLocale as SiteLocale) as never,
          });
        },
      }}
    >
      {children}
      {pathname.replace(/\/$/u, '') !== localizeSitePath('/privacy', locale) && (
        <CookieConsentBanner locale={locale} />
      )}
    </RootProvider>
  );
}
