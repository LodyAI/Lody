'use client';

import { SiteAnchor } from '@site/components/site-anchor';
import { localizeSitePath, SITE_LOCALE_META, type SiteLocale } from '@site/src/site-pages/shared';

import { ArrowRight, Download, ExternalLink, FlaskConical } from 'lucide-react';
import { GOOGLE_PLAY_URL } from './landing-platform-download';
import { PlatformIcon } from './platform-icon';
import { useEffect, useMemo, useState } from 'react';

import { SiteHeading, SitePage } from './site-page';

type DownloadLocale = SiteLocale;
type PlatformKey = 'mac' | 'win' | 'linux' | 'ios' | 'android' | 'browser';

type DownloadItem = {
  label: string;
  file?: string;
  href?: string;
  action?: 'download' | 'open';
  target?: '_self' | '_blank';
};

type Platform = {
  key: PlatformKey;
  name: string;
  description: string;
  downloads: DownloadItem[];
};

type VersionMetadata = {
  version?: string;
  releaseDate?: string;
  // Maps each stable "Lody-latest-*" filename to its version-pinned counterpart
  // (e.g. "Lody-latest-arm64.dmg" -> "Lody-0.62.0-arm64.dmg").
  downloads?: Record<string, string>;
};

type AndroidReleaseMetadata = {
  downloadUrl?: string;
  versionDownloadUrl?: string;
};

const DOWNLOAD_BASE = 'https://updates.lody.ai/production';
const MOBILE_ANDROID_DOWNLOAD_BASE = 'https://updates.lody.ai/mobile/production';
const MOBILE_ANDROID_FALLBACK_DOWNLOAD_URL = `${MOBILE_ANDROID_DOWNLOAD_BASE}/lody-android-latest.apk`;

/** App Store product page — CN vs US storefront (main branch DownloadPage.vue). */
const APP_STORE_HREF_EN = 'https://apps.apple.com/us/app/lody-run-code-agent-anywhere/id6761373528';
const APP_STORE_HREF_ZH =
  'https://apps.apple.com/cn/app/lody-%E9%9A%8F%E6%97%B6%E9%9A%8F%E5%9C%B0%E8%BF%90%E8%A1%8C-code-agent/id6761373528';
const IOS_NATIVE_TESTFLIGHT_HREF = 'https://testflight.apple.com/join/unptfXM3';

type DownloadCopy = {
  title: string;
  subtitle: string;
  desktop: string;
  mobile: string;
  detected: string;
  versionPrefix: string;
  datePrefix: string;
  browserName: string;
  openApp: string;
  appStoreHref: string;
  iosNativeLabel: string;
  nightly: {
    eyebrow: string;
    title: string;
    description: string;
    cta: string;
  };
  platforms: {
    mac: string;
    win: string;
    linux: string;
    ios: string;
    android: string;
    browser: string;
  };
};

const copy: Record<DownloadLocale, DownloadCopy> = {
  en: {
    title: 'Download Lody',
    subtitle: 'Start on your computer and pick up the same session on your phone',
    desktop: 'Desktop',
    mobile: 'Mobile and browser',
    detected: 'Detected platform',
    versionPrefix: 'Latest',
    datePrefix: 'Released',
    browserName: 'Browser',
    openApp: 'Open app',
    appStoreHref: APP_STORE_HREF_EN,
    iosNativeLabel: 'TestFlight · Native',
    nightly: {
      eyebrow: 'Early access',
      title: 'Lody Nightly',
      description:
        'Try upcoming desktop and Android features early with your existing account and live cloud data.',
      cta: 'Download Nightly',
    },
    platforms: {
      mac: 'Universal desktop app for macOS with Apple Silicon and Intel builds.',
      win: 'Signed Windows installer for x64 machines.',
      linux: 'Linux builds for AppImage and Debian/Ubuntu environments.',
      ios: 'Get Lody on the App Store.',
      android: 'Install from Google Play, or download the signed APK.',
      browser: 'Open the hosted web app in your browser.',
    },
  },
  zh: {
    title: '下载 Lody',
    subtitle: '在电脑上开始，手机上也能接着用',
    desktop: '桌面端',
    mobile: '移动端和浏览器',
    detected: '检测到的平台',
    versionPrefix: '最新版本',
    datePrefix: '发布日期',
    browserName: '浏览器',
    openApp: '打开应用',
    appStoreHref: APP_STORE_HREF_ZH,
    iosNativeLabel: 'TestFlight · 原生版',
    nightly: {
      eyebrow: '早期预览版',
      title: 'Lody Nightly',
      description: '沿用现有账号和真实云端数据，提前体验最新桌面端与 Android 功能。',
      cta: '前往 Nightly 下载',
    },
    platforms: {
      mac: '适用于 macOS 的桌面应用，提供 Apple Silicon 和 Intel 构建。',
      win: '适用于 x64 Windows 机器的签名安装包。',
      linux: '适用于 AppImage 与 Debian/Ubuntu 环境的 Linux 构建。',
      ios: '在 App Store 安装 Lody。',
      android: '从 Google Play 安装，或下载签名 APK。',
      browser: '在浏览器中打开托管版 Web 应用。',
    },
  },
  'zh-hant': {
    title: '下載 Lody',
    subtitle: '在電腦上開始，手機上也能接手同一個工作階段',
    desktop: '桌面端',
    mobile: '行動裝置與瀏覽器',
    detected: '偵測到的平台',
    versionPrefix: '最新版本',
    datePrefix: '發佈日期',
    browserName: '瀏覽器',
    openApp: '開啟應用程式',
    appStoreHref: APP_STORE_HREF_EN,
    iosNativeLabel: 'TestFlight · 原生版',
    nightly: {
      eyebrow: '搶先體驗版',
      title: 'Lody Nightly',
      description: '沿用現有帳號與真實雲端資料，搶先試用最新桌面端與 Android 功能。',
      cta: '前往 Nightly 下載',
    },
    platforms: {
      mac: '適用於 macOS 的桌面應用程式，提供 Apple Silicon 與 Intel 版本。',
      win: '適用於 x64 Windows 電腦的已簽署安裝程式。',
      linux: '適用於 AppImage 與 Debian/Ubuntu 環境的 Linux 版本。',
      ios: '在 App Store 取得 Lody。',
      android: '透過 Google Play 安裝，或下載已簽署的 APK。',
      browser: '在瀏覽器中開啟託管版 Web 應用程式。',
    },
  },
  ja: {
    title: 'Lody をダウンロード',
    subtitle: 'パソコンで始めたセッションを、スマホでそのまま続けられます',
    desktop: 'デスクトップ',
    mobile: 'モバイル・ブラウザー',
    detected: '検出されたプラットフォーム',
    versionPrefix: '最新',
    datePrefix: 'リリース日',
    browserName: 'ブラウザー',
    openApp: 'アプリを開く',
    appStoreHref: APP_STORE_HREF_EN,
    iosNativeLabel: 'TestFlight · ネイティブ版',
    nightly: {
      eyebrow: 'アーリーアクセス',
      title: 'Lody Nightly',
      description:
        '既存のアカウントと本番クラウドデータで、最新のデスクトップ・Android 機能をいち早く試せます。',
      cta: 'Nightly ダウンロードへ',
    },
    platforms: {
      mac: 'Apple Silicon と Intel 向けビルドを備えた macOS 用デスクトップアプリ。',
      win: 'x64 環境向けの署名済み Windows インストーラー。',
      linux: 'AppImage および Debian/Ubuntu 環境向けの Linux ビルド。',
      ios: 'App Store から Lody をインストール。',
      android: 'Google Play からインストールするか、署名済み APK をダウンロード。',
      browser: 'ブラウザーでホスト版 Web アプリを開く。',
    },
  },
  ko: {
    title: 'Lody 다운로드',
    subtitle: '컴퓨터에서 시작한 세션을 휴대폰에서 이어가세요',
    desktop: '데스크톱',
    mobile: '모바일 및 브라우저',
    detected: '감지된 플랫폼',
    versionPrefix: '최신',
    datePrefix: '출시일',
    browserName: '브라우저',
    openApp: '앱 열기',
    appStoreHref: APP_STORE_HREF_EN,
    iosNativeLabel: 'TestFlight · 네이티브 버전',
    nightly: {
      eyebrow: '얼리 액세스',
      title: 'Lody Nightly',
      description:
        '기존 계정과 실제 클라우드 데이터로 최신 데스크톱 및 Android 기능을 먼저 체험해 보세요.',
      cta: 'Nightly 다운로드로 이동',
    },
    platforms: {
      mac: 'Apple Silicon 및 Intel 빌드를 지원하는 macOS용 데스크톱 앱.',
      win: 'x64 Windows PC용 서명된 설치 파일.',
      linux: 'AppImage 및 Debian/Ubuntu 환경용 Linux 빌드.',
      ios: 'App Store에서 Lody를 설치하세요.',
      android: 'Google Play에서 설치하거나 서명된 APK를 다운로드하세요.',
      browser: '브라우저에서 호스팅 웹 앱을 바로 여세요.',
    },
  },
  es: {
    title: 'Descargar Lody',
    subtitle: 'Empieza en tu ordenador y continúa la misma sesión en tu móvil',
    desktop: 'Escritorio',
    mobile: 'Móvil y navegador',
    detected: 'Plataforma detectada',
    versionPrefix: 'Última',
    datePrefix: 'Publicado',
    browserName: 'Navegador',
    openApp: 'Abrir aplicación',
    appStoreHref: APP_STORE_HREF_EN,
    iosNativeLabel: 'TestFlight · Versión nativa',
    nightly: {
      eyebrow: 'Acceso anticipado',
      title: 'Lody Nightly',
      description:
        'Prueba antes las nuevas funciones de escritorio y Android con tu cuenta actual y tus datos reales en la nube.',
      cta: 'Descargar Nightly',
    },
    platforms: {
      mac: 'Aplicación de escritorio universal para macOS con compilaciones para Apple Silicon e Intel.',
      win: 'Instalador firmado de Windows para equipos x64.',
      linux: 'Compilaciones de Linux para AppImage y entornos Debian/Ubuntu.',
      ios: 'Descarga Lody en el App Store.',
      android: 'Instala desde Google Play o descarga el APK firmado.',
      browser: 'Abre la aplicación web alojada en tu navegador.',
    },
  },
  fr: {
    title: 'Télécharger Lody',
    subtitle: 'Commencez sur votre ordinateur et reprenez la même session sur votre téléphone',
    desktop: 'Ordinateur',
    mobile: 'Mobile et navigateur',
    detected: 'Plateforme détectée',
    versionPrefix: 'Dernière',
    datePrefix: 'Publiée le',
    browserName: 'Navigateur',
    openApp: "Ouvrir l'application",
    appStoreHref: APP_STORE_HREF_EN,
    iosNativeLabel: 'TestFlight · Version native',
    nightly: {
      eyebrow: 'Accès anticipé',
      title: 'Lody Nightly',
      description:
        'Testez en avant-première les nouveautés ordinateur et Android avec votre compte existant et vos données cloud réelles.',
      cta: 'Télécharger Nightly',
    },
    platforms: {
      mac: 'Application de bureau universelle pour macOS avec versions Apple Silicon et Intel.',
      win: 'Installateur Windows signé pour machines x64.',
      linux: 'Versions Linux pour AppImage et environnements Debian/Ubuntu.',
      ios: "Téléchargez Lody sur l'App Store.",
      android: "Installez depuis Google Play ou téléchargez l'APK signé.",
      browser: "Ouvrez l'application web hébergée dans votre navigateur.",
    },
  },
  ru: {
    title: 'Скачать Lody',
    subtitle: 'Начните сеанс на компьютере и продолжите его на телефоне',
    desktop: 'Компьютер',
    mobile: 'Мобильные устройства и браузер',
    detected: 'Определённая платформа',
    versionPrefix: 'Актуальная',
    datePrefix: 'Выпущено',
    browserName: 'Браузер',
    openApp: 'Открыть приложение',
    appStoreHref: APP_STORE_HREF_EN,
    iosNativeLabel: 'TestFlight · Нативная версия',
    nightly: {
      eyebrow: 'Ранний доступ',
      title: 'Lody Nightly',
      description:
        'Опробуйте новые функции для компьютера и Android заранее со своей учётной записью и облачными данными.',
      cta: 'Перейти к загрузке Nightly',
    },
    platforms: {
      mac: 'Настольное приложение для macOS со сборками для Apple Silicon и Intel.',
      win: 'Подписанный установщик Windows для систем x64.',
      linux: 'Сборки Linux для AppImage и систем Debian/Ubuntu.',
      ios: 'Установите Lody из App Store.',
      android: 'Установите из Google Play или скачайте подписанный APK.',
      browser: 'Откройте веб-приложение прямо в браузере.',
    },
  },
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseDownloadsMap(value: unknown): Record<string, string> {
  if (!isObject(value)) return {};
  const map: Record<string, string> = {};
  for (const [key, mapped] of Object.entries(value)) {
    if (typeof mapped === 'string' && mapped.length > 0) map[key] = mapped;
  }
  return map;
}

function parseVersionMetadata(value: unknown): VersionMetadata {
  if (!isObject(value)) return {};
  return {
    version: typeof value.version === 'string' ? value.version : undefined,
    releaseDate: typeof value.releaseDate === 'string' ? value.releaseDate : undefined,
    downloads: parseDownloadsMap(value.downloads),
  };
}

function parseAndroidReleaseMetadata(value: unknown): AndroidReleaseMetadata {
  if (!isObject(value)) return {};
  return {
    downloadUrl: typeof value.downloadUrl === 'string' ? value.downloadUrl : undefined,
    versionDownloadUrl:
      typeof value.versionDownloadUrl === 'string' ? value.versionDownloadUrl : undefined,
  };
}

// Prefer the version-pinned asset so the URL reflects the exact release; fall back to the
// stable "latest" filename when the metadata hasn't loaded or lacks a mapping.
function getDownloadUrl(item: DownloadItem, downloads: Record<string, string>) {
  if (item.href) return item.href;
  if (!item.file) return '#';
  return `${DOWNLOAD_BASE}/${downloads[item.file] ?? item.file}`;
}

function getItemKey(item: DownloadItem) {
  return item.file ?? item.href ?? item.label;
}

function detectPlatform(userAgent: string): PlatformKey {
  if (/Android/u.test(userAgent)) return 'android';
  if (/iPhone|iPad|iPod/u.test(userAgent)) return 'ios';
  if (/Windows/u.test(userAgent)) return 'win';
  if (/Linux/u.test(userAgent)) return 'linux';
  return 'mac';
}

function formatDate(value: string, locale: DownloadLocale) {
  try {
    return new Date(value).toLocaleDateString(SITE_LOCALE_META[locale].bcp47, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    });
  } catch {
    return '';
  }
}

// Reuse in-flight reads and recent results across route changes. A failed refresh
// keeps the last usable version and retries on the next visit.
function manifest<T>(url: string, parse: (value: unknown) => T, initial: T) {
  let current = initial;
  let updated = 0;
  let pending: Promise<T> | undefined;
  return {
    read: () => current,
    refresh() {
      if (Date.now() - updated < 60_000) return Promise.resolve(current);
      pending ??= fetch(url)
        .then(async (response) => {
          if (!response.ok) return current;
          const next = parse(await response.json());
          current = next;
          updated = Date.now();
          return current;
        })
        .catch(() => current)
        .finally(() => {
          pending = undefined;
        });
      return pending;
    },
  };
}
const desktopRelease = manifest<VersionMetadata>(
  `${DOWNLOAD_BASE}/version.json`,
  (value) => {
    const data = parseVersionMetadata(value);
    if (!data.version || !data.releaseDate) throw new Error('Missing release information');
    return data;
  },
  parseVersionMetadata(import.meta.env.LODY_STABLE_RELEASE)
);
const androidRelease = manifest(
  `${MOBILE_ANDROID_DOWNLOAD_BASE}/version.json`,
  (value) => {
    const data = parseAndroidReleaseMetadata(value);
    return (
      data.versionDownloadUrl?.trim() ||
      data.downloadUrl?.trim() ||
      MOBILE_ANDROID_FALLBACK_DOWNLOAD_URL
    );
  },
  MOBILE_ANDROID_FALLBACK_DOWNLOAD_URL
);
const emptyDownloads: Record<string, string> = {};

export function DownloadPage({ locale }: { locale: DownloadLocale }) {
  const t = copy[locale];
  const [{ version, releaseDate, downloads = emptyDownloads }, setDesktop] = useState(
    desktopRelease.read
  );
  const [detected, setDetected] = useState<PlatformKey | ''>('');
  const [androidDownloadUrl, setAndroidDownloadUrl] = useState(androidRelease.read);
  useEffect(() => {
    setDetected(detectPlatform(window.navigator.userAgent));
    void desktopRelease.refresh().then(setDesktop);
    void androidRelease.refresh().then(setAndroidDownloadUrl);
  }, []);

  const platformGroups = useMemo<Platform[][]>(() => {
    const desktop: Platform[] = [
      {
        key: 'mac',
        name: 'macOS',
        description: t.platforms.mac,
        downloads: [
          { label: 'Apple Silicon', file: 'Lody-latest-arm64.dmg' },
          { label: 'Intel', file: 'Lody-latest-x64.dmg' },
        ],
      },
      {
        key: 'win',
        name: 'Windows',
        description: t.platforms.win,
        downloads: [{ label: 'Windows x64', file: 'Lody-latest-x64-setup.exe' }],
      },
      {
        key: 'linux',
        name: 'Linux',
        description: t.platforms.linux,
        downloads: [
          {
            label: 'AppImage · x86-64',
            file: downloads['Lody-latest-x64.AppImage']
              ? 'Lody-latest-x64.AppImage'
              : 'Lody-latest-x86_64.AppImage',
          },
          {
            label: 'Debian / Ubuntu · x86-64',
            file: downloads['Lody-latest-x64.deb']
              ? 'Lody-latest-x64.deb'
              : 'Lody-latest-amd64.deb',
          },
          ...[
            { label: 'AppImage · ARM64', file: 'Lody-latest-arm64.AppImage' },
            { label: 'Debian / Ubuntu · ARM64', file: 'Lody-latest-arm64.deb' },
          ].filter((item) => Boolean(downloads[item.file])),
        ],
      },
    ];

    const mobile: Platform[] = [
      {
        key: 'ios',
        name: 'iOS',
        description: t.platforms.ios,
        downloads: [
          {
            label: 'App Store',
            href: t.appStoreHref,
            action: 'open',
            target: '_blank',
          },
          {
            label: t.iosNativeLabel,
            href: IOS_NATIVE_TESTFLIGHT_HREF,
            action: 'open',
            target: '_blank',
          },
        ],
      },
      {
        key: 'android',
        name: 'Android',
        description: t.platforms.android,
        downloads: [
          {
            label: 'Google Play',
            href: GOOGLE_PLAY_URL,
            action: 'open',
            target: '_blank',
          },
          {
            label: 'Android APK',
            href: androidDownloadUrl,
          },
        ],
      },
      {
        key: 'browser',
        name: t.browserName,
        description: t.platforms.browser,
        downloads: [
          {
            label: t.openApp,
            href: '/login',
            action: 'open',
            target: '_self',
          },
        ],
      },
    ];

    return [desktop, mobile];
  }, [
    androidDownloadUrl,
    downloads,
    t.appStoreHref,
    t.browserName,
    t.iosNativeLabel,
    t.openApp,
    t.platforms,
  ]);

  const sectionTitles = [t.desktop, t.mobile];

  return (
    <SitePage locale={locale}>
      <main className="download-page">
        <SiteHeading title={t.title} lead={t.subtitle}>
          <div className="download-meta">
            {version ? (
              <span className="download-meta__version">
                <b>v{version}</b>
                <span className="download-meta__label">{t.versionPrefix}</span>
              </span>
            ) : null}
            {version && releaseDate ? (
              <span className="download-meta__dot" aria-hidden="true" />
            ) : null}
            {releaseDate ? (
              <span className="download-meta__date">
                {t.datePrefix} {formatDate(releaseDate, locale)}
              </span>
            ) : null}
          </div>
        </SiteHeading>
        <section className="download-content">
          {platformGroups.map((group, index) => (
            <div className="download-group" key={sectionTitles[index]}>
              <h2>{sectionTitles[index]}</h2>
              <div className="download-grid">
                {group.map((platform) => (
                  <article
                    className="download-card"
                    data-active={detected === platform.key}
                    key={platform.key}
                  >
                    {detected === platform.key ? (
                      <span className="download-card__badge">{t.detected}</span>
                    ) : null}
                    <div className="download-card__header">
                      <PlatformIcon platform={platform.key} />
                      <div>
                        <h3>{platform.name}</h3>
                        <p>{platform.description}</p>
                      </div>
                    </div>
                    <div className="download-card__actions" data-platform={platform.key}>
                      {platform.downloads.map((item) => {
                        const isOpen = item.action === 'open';
                        const target = item.target ?? (isOpen ? '_blank' : undefined);
                        return (
                          <SiteAnchor
                            className="download-card__action"
                            href={getDownloadUrl(item, downloads)}
                            key={getItemKey(item)}
                            rel={target === '_blank' ? 'noreferrer' : undefined}
                            target={target}
                          >
                            <span>{item.label}</span>
                            {isOpen ? (
                              <ExternalLink aria-hidden="true" />
                            ) : (
                              <Download aria-hidden="true" />
                            )}
                          </SiteAnchor>
                        );
                      })}
                    </div>
                  </article>
                ))}
              </div>
            </div>
          ))}
          <aside className="download-card download-nightly-callout">
            <div className="download-nightly-callout__body">
              <FlaskConical aria-hidden="true" />
              <div>
                <div className="download-nightly-callout__heading">
                  <h2>{t.nightly.title}</h2>
                  <span className="download-nightly-callout__eyebrow">{t.nightly.eyebrow}</span>
                </div>
                <p className="download-nightly-callout__description">{t.nightly.description}</p>
              </div>
            </div>
            <SiteAnchor
              className="download-card__action download-nightly-callout__action"
              href={localizeSitePath('/download/nightly', locale)}
            >
              <span>{t.nightly.cta}</span>
              <ArrowRight aria-hidden="true" />
            </SiteAnchor>
          </aside>
        </section>
      </main>
    </SitePage>
  );
}
