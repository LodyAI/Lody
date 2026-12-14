import { SiteAnchor } from '@site/components/site-anchor';
/**
 * Shared site footer — same structure as the homepage underwater footer:
 * copyright, support / terms / privacy / GitHub / X.
 * Product nav lives in SiteNav only.
 */

import { X_HANDLE, X_HREF, XIcon } from './x-mark';
import { GITHUB_REPO_URL } from '@site/lib/github';
import { localizeSitePath, type SiteLocale } from '@site/src/site-pages/shared';

export type SiteFooterLocale = SiteLocale;

type SiteFooterCopy = {
  rights: string;
  footerNav: string;
  support: string;
  terms: string;
  privacy: string;
};

const copy: Record<SiteLocale, SiteFooterCopy> = {
  en: {
    rights: '© 2026 Lody',
    footerNav: 'Footer',
    support: 'Support',
    terms: 'Terms',
    privacy: 'Privacy',
  },
  zh: {
    rights: '© 2026 Lody',
    footerNav: '页脚',
    support: '支持',
    terms: '条款',
    privacy: '隐私',
  },
  'zh-hant': {
    rights: '© 2026 Lody',
    footerNav: '頁尾',
    support: '支援',
    terms: '條款',
    privacy: '隱私',
  },
  ja: {
    rights: '© 2026 Lody',
    footerNav: 'フッター',
    support: 'サポート',
    terms: '利用規約',
    privacy: 'プライバシー',
  },
  ko: {
    rights: '© 2026 Lody',
    footerNav: '푸터',
    support: '지원',
    terms: '이용약관',
    privacy: '개인정보처리방침',
  },
  es: {
    rights: '© 2026 Lody',
    footerNav: 'Pie de página',
    support: 'Soporte',
    terms: 'Términos',
    privacy: 'Privacidad',
  },
  fr: {
    rights: '© 2026 Lody',
    footerNav: 'Pied de page',
    support: 'Assistance',
    terms: 'Conditions',
    privacy: 'Confidentialité',
  },
  ru: {
    rights: '© 2026 Lody',
    footerNav: 'Нижняя навигация',
    support: 'Поддержка',
    terms: 'Условия',
    privacy: 'Конфиденциальность',
  },
};

export function SiteFooter({ locale }: { locale: SiteFooterLocale }) {
  const t = copy[locale];

  return (
    <footer className="underwater-footer site-footer">
      <div className="underwater-footer__inner">
        <p className="underwater-footer__rights">{t.rights}</p>
        <nav className="underwater-footer__links" aria-label={t.footerNav}>
          <SiteAnchor href={localizeSitePath('/support', locale)}>{t.support}</SiteAnchor>
          <SiteAnchor href={localizeSitePath('/terms', locale)}>{t.terms}</SiteAnchor>
          <SiteAnchor href={localizeSitePath('/privacy', locale)}>{t.privacy}</SiteAnchor>
          <SiteAnchor href={GITHUB_REPO_URL} rel="noreferrer" target="_blank">
            GitHub
          </SiteAnchor>
          <SiteAnchor
            className="site-footer__x"
            href={X_HREF}
            aria-label={`X @${X_HANDLE}`}
            rel="noreferrer"
            target="_blank"
          >
            <XIcon />@{X_HANDLE}
          </SiteAnchor>
        </nav>
      </div>
    </footer>
  );
}

export default SiteFooter;
