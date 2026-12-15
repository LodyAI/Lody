'use client';

import { GITHUB_REPO_URL } from '@site/lib/github';
import { GithubMark } from './github-mark';
import { SiteAnchor } from '@site/components/site-anchor';
import {
  localizeSitePath,
  SITE_LOCALE_META,
  SITE_LOCALES,
  switchSiteLocalePath,
  type SiteLocale,
} from '@site/src/site-pages/shared';

import { useLocation, useNavigate } from '@tanstack/react-router';
import { useTheme } from 'fumadocs-ui/provider/base';
import { canUseRichEffects } from '@site/lib/site-effects';
import { type MouseEvent, useCallback, useEffect, useId, useRef, useState } from 'react';

type SiteNavProps = {
  locale: SiteLocale;
  /** Optional backward-compatible override; language switcher links derive from current pathname. */
  languageHref?: string;
  localeFallbacks?: Partial<Record<SiteLocale, string>>;
};

type SiteNavCopy = {
  docs: string;
  blog: string;
  pricing: string;
  changelog: string;
  download: string;
  menu: string;
  language: string;
  toggleTheme: string;
  primaryNav: string;
  primaryMobileNav: string;
};

const copy: Record<SiteLocale, SiteNavCopy> = {
  en: {
    docs: 'Docs',
    blog: 'Blog',
    pricing: 'Pricing',
    changelog: 'Changelog',
    download: 'Download',
    menu: 'Menu',
    language: 'Language',
    toggleTheme: 'Toggle color theme',
    primaryNav: 'Primary',
    primaryMobileNav: 'Primary mobile',
  },
  zh: {
    docs: '文档',
    blog: '博客',
    pricing: '价格',
    changelog: '更新日志',
    download: '下载',
    menu: '菜单',
    language: '语言',
    toggleTheme: '切换配色主题',
    primaryNav: '主导航',
    primaryMobileNav: '移动端主导航',
  },
  'zh-hant': {
    docs: '文件',
    blog: '部落格',
    pricing: '定價',
    changelog: '更新日誌',
    download: '下載',
    menu: '選單',
    language: '語言',
    toggleTheme: '切換配色主題',
    primaryNav: '主導覽',
    primaryMobileNav: '行動版主導覽',
  },
  ja: {
    docs: 'ドキュメント',
    blog: 'ブログ',
    pricing: '料金',
    changelog: '更新履歴',
    download: 'ダウンロード',
    menu: 'メニュー',
    language: '言語',
    toggleTheme: 'カラーテーマを切り替え',
    primaryNav: 'メインナビゲーション',
    primaryMobileNav: 'モバイルナビゲーション',
  },
  ko: {
    docs: '문서',
    blog: '블로그',
    pricing: '요금',
    changelog: '변경 로그',
    download: '다운로드',
    menu: '메뉴',
    language: '언어',
    toggleTheme: '색상 테마 전환',
    primaryNav: '기본 탐색',
    primaryMobileNav: '모바일 탐색',
  },
  es: {
    docs: 'Documentación',
    blog: 'Blog',
    pricing: 'Precios',
    changelog: 'Novedades',
    download: 'Descargar',
    menu: 'Menú',
    language: 'Idioma',
    toggleTheme: 'Cambiar tema de color',
    primaryNav: 'Navegación principal',
    primaryMobileNav: 'Navegación móvil',
  },
  fr: {
    docs: 'Documentation',
    blog: 'Blog',
    pricing: 'Tarifs',
    changelog: 'Nouveautés',
    download: 'Télécharger',
    menu: 'Menu',
    language: 'Langue',
    toggleTheme: 'Changer le thème de couleur',
    primaryNav: 'Navigation principale',
    primaryMobileNav: 'Navigation mobile',
  },
  ru: {
    docs: 'Документация',
    blog: 'Блог',
    pricing: 'Тарифы',
    changelog: 'Обновления',
    download: 'Скачать',
    menu: 'Меню',
    language: 'Язык',
    toggleTheme: 'Переключить цветовую тему',
    primaryNav: 'Основная навигация',
    primaryMobileNav: 'Мобильная навигация',
  },
};

function MenuIcon() {
  return (
    <svg
      aria-hidden="true"
      fill="none"
      focusable="false"
      stroke="currentColor"
      strokeLinecap="round"
      strokeWidth="2"
      viewBox="0 0 24 24"
    >
      <path d="M4 7h16" />
      <path d="M4 12h16" />
      <path d="M4 17h16" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg
      aria-hidden="true"
      fill="none"
      focusable="false"
      stroke="currentColor"
      strokeLinecap="round"
      strokeWidth="2"
      viewBox="0 0 24 24"
    >
      <path d="m6 6 12 12" />
      <path d="m18 6-12 12" />
    </svg>
  );
}

function GlobeIcon() {
  return (
    <svg
      aria-hidden="true"
      className="site-nav__lang-icon"
      fill="none"
      focusable="false"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.8"
      viewBox="0 0 24 24"
    >
      <circle cx="12" cy="12" r="9.5" />
      <path d="M2.5 12h19" />
      <path d="M12 2.5a14.5 14.5 0 0 1 0 19 14.5 14.5 0 0 1 0-19Z" />
    </svg>
  );
}

function ChevronDownIcon() {
  return (
    <svg
      aria-hidden="true"
      className="site-nav__lang-chevron"
      fill="none"
      focusable="false"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2"
      viewBox="0 0 24 24"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg
      aria-hidden="true"
      className="site-nav__lang-check"
      fill="none"
      focusable="false"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2.2"
      viewBox="0 0 24 24"
    >
      <path d="m5 12.5 4.5 4.5L19 7.5" />
    </svg>
  );
}

function SunIcon() {
  return (
    <svg
      aria-hidden="true"
      className="site-nav__theme-icon"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2"
      viewBox="0 0 24 24"
    >
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
    </svg>
  );
}

function MoonIcon() {
  return (
    <svg
      aria-hidden="true"
      className="site-nav__theme-icon"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2"
      viewBox="0 0 24 24"
    >
      <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
    </svg>
  );
}

// Single-icon theme toggle. The two icons are stacked in a clipped window and
// the track slides vertically on click, so toggling scrolls the new icon in.
function ThemeToggle({ ariaLabel }: { ariaLabel: string }) {
  const { resolvedTheme, setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  // Before mount, assume the site default (dark) to avoid a hydration flash.
  const isDark = !mounted || resolvedTheme === 'dark';
  return (
    <button
      aria-label={ariaLabel}
      className="site-nav__theme-toggle"
      data-theme={isDark ? 'dark' : 'light'}
      onClick={() => setTheme(isDark ? 'light' : 'dark')}
      type="button"
    >
      <span className="site-nav__theme-window">
        <span className="site-nav__theme-track">
          <SunIcon />
          <MoonIcon />
        </span>
      </span>
    </button>
  );
}

/**
 * Navigate within the site without a full document reload.
 * The `href` stays on the anchor so middle-click, cmd-click, "copy link" and
 * crawlers all behave normally; only an unmodified primary click is intercepted.
 */
function useRouteLink() {
  const navigate = useNavigate();
  return useCallback(
    (href: string, onNavigate?: () => void) => (event: MouseEvent<HTMLAnchorElement>) => {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      onNavigate?.();
      // `as never` matches site-root-provider: these paths are real routes, but the
      // typed router cannot narrow a value computed from the locale table.
      void navigate({ to: href as never });
    },
    [navigate]
  );
}

export function docsLabel(locale: SiteLocale) {
  return copy[locale].docs;
}

export function SiteNav({ locale, localeFallbacks }: SiteNavProps) {
  const t = copy[locale];
  const location = useLocation();
  const menuId = useId();
  const langMenuId = useId();
  const [open, setOpen] = useState(false);
  const [glass, setGlass] = useState(false);
  const [langOpen, setLangOpen] = useState(false);
  const menuRef = useRef<HTMLDetailsElement>(null);
  const langRef = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    setGlass(canUseRichEffects());
    // Preserve native disclosures opened before hydration completed.
    setOpen(menuRef.current?.open ?? false);
    setLangOpen(langRef.current?.open ?? false);
  }, []);
  const routeLink = useRouteLink();

  const homeHref = localizeSitePath('/', locale);
  const navItems = [
    { label: t.docs, href: localizeSitePath('/docs', locale) },
    { label: t.blog, href: localizeSitePath('/blog', locale) },
    { label: t.pricing, href: localizeSitePath('/price', locale) },
    { label: t.changelog, href: localizeSitePath('/changelog', locale) },
    { label: t.download, href: localizeSitePath('/download', locale) },
  ];

  function currentSection(href: string) {
    const current = location.pathname.replace(/\/$/u, '');
    if (current === href) return 'page';
    return current.startsWith(`${href}/`) ? 'location' : undefined;
  }
  const languageItems = SITE_LOCALES.map((targetLocale) => ({
    locale: targetLocale,
    label: SITE_LOCALE_META[targetLocale].label,
    href: localeFallbacks?.[targetLocale] ?? switchSiteLocalePath(location.pathname, targetLocale),
  }));

  // Close the desktop language menu on outside click or Escape.
  useEffect(() => {
    if (!langOpen) return undefined;

    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setLangOpen(false);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (langRef.current && !langRef.current.contains(event.target as Node)) {
        setLangOpen(false);
      }
    };

    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [langOpen]);

  // Close the mobile menu on Escape, on a jump to desktop width, and lock body scroll
  // while it is open so the backdrop doesn't scroll the page behind it.
  useEffect(() => {
    if (!open) return undefined;

    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    const desktop = window.matchMedia('(min-width: 769px)');
    const onDesktop = () => {
      if (desktop.matches) setOpen(false);
    };

    document.addEventListener('keydown', onKey);
    desktop.addEventListener('change', onDesktop);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    return () => {
      document.removeEventListener('keydown', onKey);
      desktop.removeEventListener('change', onDesktop);
      document.body.style.overflow = previousOverflow;
    };
  }, [open]);

  return (
    <>
      <header className="site-nav" data-open={open} data-glass={glass || undefined}>
        <div className="site-nav__inner">
          <SiteAnchor className="site-nav__brand" href={homeHref} onClick={routeLink(homeHref)}>
            <img alt="" decoding="async" height={24} src="/landing/mark.webp" width={24} />
            <span>Lody</span>
          </SiteAnchor>
          <div className="site-nav__right">
            <nav aria-label={t.primaryNav} className="site-nav__links">
              {navItems.map((item) => (
                <SiteAnchor
                  aria-current={currentSection(item.href)}
                  className="site-nav__link"
                  href={item.href}
                  key={item.href}
                  onClick={routeLink(item.href)}
                >
                  {item.label}
                </SiteAnchor>
              ))}
            </nav>
            <div className="site-nav__actions">
              <ThemeToggle ariaLabel={t.toggleTheme} />
              <details
                className="site-nav__lang site-nav__desktop"
                ref={langRef}
                open={langOpen}
                onToggle={(event) => setLangOpen(event.currentTarget.open)}
              >
                <summary
                  aria-controls={langMenuId}
                  aria-label={t.language}
                  className="site-nav__lang-trigger"
                >
                  <GlobeIcon />
                  <span>{SITE_LOCALE_META[locale].label}</span>
                  <ChevronDownIcon />
                </summary>
                <div
                  aria-label={t.language}
                  className="site-nav__lang-menu"
                  id={langMenuId}
                  role="region"
                >
                  {languageItems.map((item) => {
                    const isCurrent = item.locale === locale;
                    return (
                      <SiteAnchor
                        aria-current={isCurrent ? 'true' : undefined}
                        className="site-nav__lang-option"
                        href={item.href}
                        hrefLang={SITE_LOCALE_META[item.locale].htmlLang}
                        key={item.locale}
                        lang={SITE_LOCALE_META[item.locale].htmlLang}
                        onClick={routeLink(item.href, () => setLangOpen(false))}
                      >
                        <span>{item.label}</span>
                        {isCurrent ? <CheckIcon /> : null}
                      </SiteAnchor>
                    );
                  })}
                </div>
              </details>
              <SiteAnchor
                aria-label="GitHub"
                className="site-nav__github"
                href={GITHUB_REPO_URL}
                rel="noreferrer"
                target="_blank"
              >
                <GithubMark />
              </SiteAnchor>
              <details
                className="site-nav__mobile"
                ref={menuRef}
                open={open}
                onToggle={(event) => setOpen(event.currentTarget.open)}
              >
                <summary aria-controls={menuId} aria-label={t.menu} className="site-nav__toggle">
                  {open ? <CloseIcon /> : <MenuIcon />}
                </summary>
                <div className="site-nav__menu" data-open={open} id={menuId}>
                  <nav aria-label={t.primaryMobileNav} className="site-nav__menu-links">
                    {navItems.map((item) => (
                      <SiteAnchor
                        aria-current={currentSection(item.href)}
                        className="site-nav__menu-link"
                        href={item.href}
                        key={item.href}
                        onClick={routeLink(item.href, () => setOpen(false))}
                      >
                        {item.label}
                      </SiteAnchor>
                    ))}
                  </nav>
                  <div className="site-nav__menu-footer">
                    <div className="site-nav__menu-langs">
                      <div className="site-nav__menu-langs-head">
                        <span className="site-nav__menu-langs-label">
                          <GlobeIcon />
                          <span>{t.language}</span>
                        </span>
                      </div>
                      <div className="site-nav__menu-lang-grid">
                        {languageItems.map((item) => {
                          const isCurrent = item.locale === locale;
                          return (
                            <SiteAnchor
                              aria-current={isCurrent ? 'true' : undefined}
                              className="site-nav__menu-lang-option"
                              href={item.href}
                              hrefLang={SITE_LOCALE_META[item.locale].htmlLang}
                              key={item.locale}
                              lang={SITE_LOCALE_META[item.locale].htmlLang}
                              onClick={routeLink(item.href, () => setOpen(false))}
                            >
                              <span>{item.label}</span>
                              {isCurrent ? <CheckIcon /> : null}
                            </SiteAnchor>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                </div>
              </details>
            </div>
          </div>
        </div>
      </header>

      {/* Outside the header so blur/scrim stacks cleanly under the sheet. */}
      <button
        aria-hidden="true"
        className="site-nav__backdrop"
        data-open={open}
        onClick={() => setOpen(false)}
        tabIndex={-1}
        type="button"
      />
    </>
  );
}
