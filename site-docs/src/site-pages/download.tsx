import { DownloadPage } from '@site/components/download-page';
import { articleBreadcrumbs } from '@site/lib/json-ld';
import { pageHead } from '@site/lib/metadata';
import type { SiteHead } from '@site/lib/metadata';
import { absolutePageUrl, absoluteSiteUrl } from '@site/lib/site-url.mjs';
import { buildLocaleAlternates, localeCode, localizeSitePath, type SiteLocale } from './shared';

const downloadCopy: Record<
  SiteLocale,
  {
    title: string;
    description: string;
    nightlyTitle: string;
    nightlyDescription: string;
  }
> = {
  en: {
    title: 'Download Lody for macOS, Windows, Linux, iOS & Android',
    description:
      'Download Lody for macOS (Apple Silicon or Intel), Windows or Linux. Run Codex and Claude Code on your computer and review changes on iOS or Android.',
    nightlyTitle: 'Download Lody Nightly — Early Access Builds',
    nightlyDescription:
      'Download Lody Nightly to try upcoming desktop and Android features early with your existing account and live cloud data.',
  },
  zh: {
    title: '下载 Lody — macOS / Windows / Linux / iOS / Android 客户端',
    description:
      '下载适用于 macOS（Apple 芯片或 Intel）、Windows 和 Linux 的 Lody 桌面端。在电脑上运行 Codex 和 Claude Code，用 iPhone 或安卓手机查看改动、审批请求。',
    nightlyTitle: '下载 Lody Nightly — 桌面端与 Android 早期预览版',
    nightlyDescription:
      '下载 Lody Nightly 早期预览版，沿用现有账号与云端数据提前体验最新桌面端与 Android 功能。',
  },
  'zh-hant': {
    title: '下載 Lody — macOS、Windows、Linux、iOS 與 Android 用戶端',
    description:
      '下載 macOS（Apple 晶片或 Intel）、Windows 和 Linux 版 Lody。在電腦上執行 Codex 和 Claude Code，用 iPhone 或 Android 手機檢視變更、核准請求。',
    nightlyTitle: '下載 Lody Nightly — 搶先體驗桌面端與 Android 版本',
    nightlyDescription:
      '下載 Lody Nightly 搶先體驗版，沿用現有帳號與雲端資料，搶先試用最新桌面端與 Android 功能。',
  },
  ja: {
    title: 'Lody ダウンロード — macOS・Windows・Linux・iOS・Android 対応',
    description:
      'macOS（Apple Silicon・Intel）、Windows、Linux 版の Lody をダウンロード。パソコンで Codex や Claude Code を実行し、iOS・Android で変更を確認できます。',
    nightlyTitle: 'Lody Nightly ダウンロード — 先行体験ビルド',
    nightlyDescription:
      'Lody Nightly をダウンロードして、既存アカウントとクラウドデータのまま最新のデスクトップ・Android 機能をいち早くお試しいただけます。',
  },
  ko: {
    title: 'Lody 다운로드 — macOS·Windows·Linux·iOS·Android 앱',
    description:
      'macOS(Apple Silicon 및 Intel), Windows, Linux용 Lody를 다운로드하세요. 컴퓨터에서 Codex와 Claude Code를 실행하고 iOS와 Android에서 변경 사항을 확인하세요.',
    nightlyTitle: 'Lody Nightly 다운로드 — 얼리 액세스 빌드',
    nightlyDescription:
      'Lody Nightly를 다운로드하여 기존 계정과 실시간 클라우드 데이터로 최신 데스크톱 및 Android 기능을 먼저 체험해 보세요.',
  },
  es: {
    title: 'Descargar Lody — App para macOS, Windows, Linux, iOS y Android',
    description:
      'Descarga Lody para macOS (Apple Silicon o Intel), Windows o Linux. Ejecuta Codex y Claude Code en tu ordenador y revisa los cambios en iOS o Android.',
    nightlyTitle: 'Descargar Lody Nightly — Compilaciones de acceso anticipado',
    nightlyDescription:
      'Descarga Lody Nightly para probar antes las nuevas funciones de escritorio y Android con tu cuenta actual y tus datos reales en la nube.',
  },
  fr: {
    title: 'Télécharger Lody — macOS, Windows, Linux, iOS et Android',
    description:
      'Téléchargez Lody pour macOS (Apple Silicon ou Intel), Windows ou Linux. Lancez Codex et Claude Code sur ordinateur et vérifiez les changements sur iOS ou Android.',
    nightlyTitle: 'Télécharger Lody Nightly — Versions en accès anticipé',
    nightlyDescription:
      'Téléchargez Lody Nightly pour tester en avant-première les nouveautés ordinateur et Android avec votre compte existant et vos données cloud.',
  },
  ru: {
    title: 'Скачать Lody — macOS, Windows, Linux, iOS и Android',
    description:
      'Скачайте Lody для macOS (Apple Silicon или Intel), Windows и Linux. Запускайте Codex и Claude Code на компьютере и проверяйте изменения на iOS или Android.',
    nightlyTitle: 'Скачать Lody Nightly — Сборки раннего доступа',
    nightlyDescription:
      'Скачайте Lody Nightly, чтобы первыми тестировать новые функции для компьютера и Android со своей учётной записью и облачными данными.',
  },
};

const downloadAlternates = buildLocaleAlternates('/download');

const downloadBreadcrumbLabels: Record<SiteLocale, string> = {
  en: 'Download',
  zh: '下载',
  'zh-hant': '下載',
  ja: 'ダウンロード',
  ko: '다운로드',
  es: 'Descargar',
  fr: 'Télécharger',
  ru: 'Скачать',
};

export function downloadHead(locale: SiteLocale): SiteHead {
  const copy = downloadCopy[locale];
  const downloadPath = localizeSitePath('/download', locale);
  const homeUrl = absolutePageUrl('/');
  const downloadUrl = absolutePageUrl(downloadPath);
  const priceUrl = absolutePageUrl(localizeSitePath('/price', locale));
  return pageHead({
    title: copy.title,
    description: copy.description,
    path: downloadPath,
    locale: localeCode(locale),
    alternates: downloadAlternates,
    jsonLd: [
      articleBreadcrumbs(
        'Lody',
        localizeSitePath('/', locale),
        downloadBreadcrumbLabels[locale],
        downloadPath
      ),
      {
        '@context': 'https://schema.org',
        '@type': 'SoftwareApplication',
        '@id': `${homeUrl}#software`,
        name: 'Lody',
        applicationCategory: 'DeveloperApplication',
        operatingSystem: 'macOS, Windows, Linux, iOS, Android, Web',
        inLanguage: localeCode(locale),
        url: downloadUrl,
        downloadUrl,
        installUrl: downloadUrl,
        image: absoluteSiteUrl('/_docs-assets/logo-180.png'),
        description: copy.description,
        offers: {
          '@type': 'Offer',
          url: priceUrl,
          price: '0',
          priceCurrency: 'USD',
        },
      },
      {
        '@context': 'https://schema.org',
        '@type': 'MobileApplication',
        '@id': `${homeUrl}#mobile-app`,
        name: 'Lody Mobile',
        applicationCategory: 'DeveloperApplication',
        operatingSystem: 'iOS, Android',
        inLanguage: localeCode(locale),
        url: downloadUrl,
        downloadUrl:
          locale === 'zh'
            ? 'https://apps.apple.com/cn/app/lody-%E9%9A%8F%E6%97%B6%E9%9A%8F%E5%9C%B0%E8%BF%90%E8%A1%8C-code-agent/id6761373528'
            : 'https://apps.apple.com/us/app/lody-run-code-agent-anywhere/id6761373528',
        image: absoluteSiteUrl('/_docs-assets/logo-180.png'),
        description: copy.description,
        offers: {
          '@type': 'Offer',
          url: priceUrl,
          price: '0',
          priceCurrency: 'USD',
        },
      },
    ],
  });
}

export function DownloadRoutePage({ locale }: { locale: SiteLocale }) {
  return <DownloadPage locale={locale} />;
}

export function nightlyDownloadHead(locale: SiteLocale): SiteHead {
  const copy = downloadCopy[locale];
  return pageHead({
    title: copy.nightlyTitle,
    description: copy.nightlyDescription,
    path: localizeSitePath('/download/nightly', locale),
    locale: localeCode(locale),
    canonical: false,
    robots: { index: false, follow: true },
  });
}
