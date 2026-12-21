import { useEffect, useState } from 'react';
import {
  COOKIE_CONSENT_REGION_COOKIE,
  requiresRegionalCookieConsentFromEnv,
} from '@site/lib/site-analytics';
import { localizeSitePath, type SiteLocale } from '@site/src/site-pages/shared';
import { SiteAnchor } from './site-anchor';

export const COOKIE_CONSENT_STORAGE_KEY = 'lody:cookie-consent';
export { COOKIE_CONSENT_REGION_COOKIE };

export function requiresRegionalCookieConsent(): boolean {
  if (typeof document === 'undefined') return false;
  let timeZone: string | undefined;
  try {
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    timeZone = undefined;
  }
  return requiresRegionalCookieConsentFromEnv({
    cookieHeader: document.cookie,
    timeZone,
  });
}

export type CookieConsentDecision = 'granted' | 'denied';

type GtagWindow = Window & {
  gtag?: (...args: unknown[]) => void;
};

export function readCookieConsent(): CookieConsentDecision | null {
  if (typeof window === 'undefined') return null;
  try {
    const value = window.localStorage.getItem(COOKIE_CONSENT_STORAGE_KEY);
    return value === 'granted' || value === 'denied' ? value : null;
  } catch {
    return null;
  }
}

export function applyGoogleConsent(decision: CookieConsentDecision): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(COOKIE_CONSENT_STORAGE_KEY, decision);
  } catch {
    // Storage may be unavailable in restricted browsing modes; still update gtag for this page load.
  }
  const gtag = (window as GtagWindow).gtag;
  if (typeof gtag === 'function') {
    gtag('consent', 'update', {
      ad_storage: 'denied',
      ad_user_data: 'denied',
      ad_personalization: 'denied',
      analytics_storage: decision,
    });
  }
}

type CookieConsentCopy = {
  ariaLabel: string;
  title: string;
  description: string;
  settingsHint: string;
  privacy: string;
  reject: string;
  accept: string;
};

const copy: Record<SiteLocale, CookieConsentCopy> = {
  en: {
    ariaLabel: 'Cookie preferences',
    title: 'Cookie preferences',
    settingsHint:
      'Until you choose, analytics cookies are off in the EEA, UK and Switzerland and on elsewhere. Your choice applies to this browser.',
    description:
      'We use essential storage for site functionality and optional analytics cookies to understand site traffic. Analytics cookies remain off unless you accept.',
    privacy: 'Privacy Policy',
    reject: 'Reject optional cookies',
    accept: 'Accept analytics cookies',
  },
  zh: {
    ariaLabel: 'Cookie 偏好设置',
    title: 'Cookie 偏好设置',
    settingsHint:
      '分析 Cookie 在欧洲经济区、英国和瑞士默认关闭，其他地区默认开启。你的选择适用于当前浏览器。',
    description:
      '我们使用必要存储以保障网站运行，并在你同意后使用可选的网站分析 Cookie 统计访问情况。未经同意，分析类 Cookie 保持关闭。',
    privacy: '隐私政策',
    reject: '仅使用必要 Cookie',
    accept: '接受分析 Cookie',
  },
  'zh-hant': {
    ariaLabel: 'Cookie 偏好設定',
    title: 'Cookie 偏好設定',
    settingsHint:
      '分析 Cookie 在歐洲經濟區、英國和瑞士預設關閉，其他地區預設開啟。您的選擇適用於目前的瀏覽器。',
    description:
      '我們使用必要儲存空間以維持網站運作，並在您同意後使用選用的分析 Cookie 來了解網站流量。未經同意前，分析 Cookie 會保持關閉。',
    privacy: '隱私權政策',
    reject: '僅使用必要 Cookie',
    accept: '接受分析 Cookie',
  },
  ja: {
    ariaLabel: 'Cookie 設定',
    title: 'Cookie 設定',
    settingsHint:
      '分析用 Cookie は、欧州経済領域、英国、スイスでは初期設定で無効、その他の地域では有効です。選択はこのブラウザーに適用されます。',
    description:
      'サイトの機能維持に必要なストレージと、トラフィック把握のための任意のアナリティクス Cookie を使用しています。同意いただくまでアナリティクス Cookie は無効のままです。',
    privacy: 'プライバシーポリシー',
    reject: '任意の Cookie を拒否',
    accept: 'アナリティクス Cookie を許可',
  },
  ko: {
    ariaLabel: '쿠키 환경설정',
    title: '쿠키 환경설정',
    settingsHint:
      '분석 쿠키는 유럽 경제 지역, 영국, 스위스에서는 기본적으로 꺼져 있고 다른 지역에서는 켜져 있습니다. 선택 사항은 이 브라우저에 적용됩니다.',
    description:
      '사이트 기능을 위한 필수 저장소와 트래픽 분석을 위한 선택적 분석 쿠키를 사용합니다. 동의하기 전까지 분석 쿠키는 비활성 상태로 유지됩니다.',
    privacy: '개인정보처리방침',
    reject: '선택 쿠키 거부',
    accept: '분석 쿠키 허용',
  },
  es: {
    ariaLabel: 'Preferencias de cookies',
    title: 'Preferencias de cookies',
    settingsHint:
      'Las cookies de analítica están desactivadas por defecto en el EEE, el Reino Unido y Suiza y activadas en otros lugares. Tu elección se aplica a este navegador.',
    description:
      'Usamos almacenamiento esencial para el funcionamiento del sitio y cookies de analítica opcionales para comprender el tráfico. Las cookies de analítica permanecen desactivadas salvo que las aceptes.',
    privacy: 'Política de privacidad',
    reject: 'Rechazar cookies opcionales',
    accept: 'Aceptar cookies de analítica',
  },
  fr: {
    ariaLabel: 'Préférences de cookies',
    title: 'Préférences de cookies',
    settingsHint:
      'Par défaut, les cookies d’analyse sont désactivés dans l’EEE, au Royaume-Uni et en Suisse et activés ailleurs. Votre choix vaut pour ce navigateur.',
    description:
      "Nous utilisons un stockage essentiel au fonctionnement du site ainsi que des cookies d'analyse facultatifs pour comprendre le trafic. Les cookies d'analyse restent désactivés sauf acceptation de votre part.",
    privacy: 'Politique de confidentialité',
    reject: 'Refuser les cookies facultatifs',
    accept: "Accepter les cookies d'analyse",
  },
  ru: {
    ariaLabel: 'Настройки cookie',
    title: 'Настройки cookie',
    settingsHint:
      'По умолчанию аналитические cookie отключены в ЕЭЗ, Великобритании и Швейцарии и включены в остальных регионах. Выбор действует в этом браузере.',
    description:
      'Мы используем обязательное хранилище для работы сайта и необязательные аналитические cookie для оценки посещаемости. Аналитические cookie отключены, пока вы их не примете.',
    privacy: 'Политика конфиденциальности',
    reject: 'Отклонить необязательные cookie',
    accept: 'Принять аналитические cookie',
  },
};

export function cookiePreferencesLabel(locale: SiteLocale) {
  return copy[locale].title;
}

export function CookiePreferences({ id, locale }: { id: string; locale: SiteLocale }) {
  const [decision, setDecision] = useState<CookieConsentDecision | null>();
  const t = copy[locale];

  useEffect(() => {
    setDecision(readCookieConsent());
  }, []);

  return (
    <fieldset id={id} disabled={decision === undefined} className="mb-6 min-w-0">
      <legend className="font-medium">{t.title}</legend>
      <p className="mt-1 text-sm text-fd-muted-foreground">{t.settingsHint}</p>
      <div className="mt-2 flex flex-wrap gap-x-6 gap-y-1">
        {(['denied', 'granted'] as const).map((option) => (
          <label key={option} className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
            <input
              type="radio"
              name="analytics-cookies"
              value={option}
              checked={decision === option}
              onChange={() => {
                applyGoogleConsent(option);
                setDecision(option);
              }}
            />
            {option === 'granted' ? t.accept : t.reject}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export function CookieConsentBanner({ locale }: { locale: SiteLocale }) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    setVisible(readCookieConsent() === null && requiresRegionalCookieConsent());
  }, []);

  if (!visible) return null;
  const t = copy[locale];
  const privacyHref = localizeSitePath('/privacy', locale);

  const decide = (decision: CookieConsentDecision) => {
    applyGoogleConsent(decision);
    setVisible(false);
  };

  return (
    <aside
      aria-label={t.ariaLabel}
      role="region"
      className="fixed right-4 bottom-4 left-4 z-50 rounded-xl border border-fd-border bg-fd-popover/95 p-4 text-fd-popover-foreground shadow-lg backdrop-blur sm:left-auto sm:w-full sm:max-w-[420px]"
    >
      <div className="flex flex-col gap-3">
        <div className="space-y-1 text-sm">
          <p className="font-medium text-fd-foreground">{t.title}</p>
          <p className="text-xs leading-relaxed text-fd-muted-foreground">
            {t.description}{' '}
            <SiteAnchor href={privacyHref} className="underline underline-offset-2">
              {t.privacy}
            </SiteAnchor>
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => decide('denied')}
            className="rounded-lg border border-fd-border bg-fd-secondary px-3 py-1.5 text-xs font-medium text-fd-secondary-foreground transition hover:opacity-90"
          >
            {t.reject}
          </button>
          <button
            type="button"
            onClick={() => decide('granted')}
            className="rounded-lg bg-fd-primary px-3 py-1.5 text-xs font-medium text-fd-primary-foreground transition hover:opacity-90"
          >
            {t.accept}
          </button>
        </div>
      </div>
    </aside>
  );
}
