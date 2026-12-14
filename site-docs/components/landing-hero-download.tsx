import { ArrowUpRight, Download, Star, Terminal } from 'lucide-react';
import { useEffect, useState } from 'react';
import { GITHUB_REPO_URL } from '@site/lib/github';
import { SiteAnchor } from '@site/components/site-anchor';
import { localizeSitePath, type SiteLocale } from '@site/src/site-pages/shared';
import { GithubMark } from './github-mark';
import { LANDING_COPY } from './landing-copy';
import {
  DOWNLOAD_BASE,
  detectPlatform,
  resolvePrimaryDownloadAction,
  type PlatformKey,
} from './landing-platform-download';

function PlatformIcon({ platform }: { platform: PlatformKey }) {
  if (platform === 'mac-arm' || platform === 'mac-intel' || platform === 'ios') {
    return (
      <svg aria-hidden="true" fill="currentColor" viewBox="0 0 24 24" width="20" height="20">
        <path
          d="M17.1 1c.1 1.27-.44 2.65-1.25 3.59-.85.98-2.24 1.73-3.57 1.62-.17-1.27.49-2.73 1.26-3.58A5.7 5.7 0 0 1 17.1 1ZM20.79 8.64c-.21.13-2.9 1.66-2.87 4.8.03 3.76 3.27 5 3.31 5.02-.03.09-.5 1.76-1.68 3.36-.99 1.36-1.93 2.17-3.35 2.14-1.34-.03-1.84-.85-3.55-.85-1.7 0-2.25.85-3.52.88-1.38.05-2.46-1.03-3.46-2.38-2.05-2.8-3.65-7.96-1.58-11.6A5.63 5.63 0 0 1 8.85 7.1c1.3-.02 2.61.91 3.47.91.84 0 2.48-1.12 4.17-1.01.71.03 2.73.28 4.3 1.64Z"
          transform="translate(0 -1)"
        />
      </svg>
    );
  }
  if (platform === 'win') {
    return (
      <svg aria-hidden="true" fill="currentColor" viewBox="0 0 20 20" width="18" height="18">
        <path d="M0 0h9.42v9.42H0zM10.58 0H20v9.42h-9.42zM0 10.58h9.42V20H0zM10.58 10.58H20V20h-9.42z" />
      </svg>
    );
  }
  return <Download aria-hidden="true" size={18} />;
}

export function LandingDownloads({ locale, hero = false }: { locale: SiteLocale; hero?: boolean }) {
  const t = LANDING_COPY[locale];
  const [platform, setPlatform] = useState<PlatformKey | null>(null);
  useEffect(() => {
    setPlatform(detectPlatform(navigator.userAgent, navigator.platform));
  }, []);

  // The prerendered CTA works even if platform detection never runs.
  const allPlatforms = { label: t.download, href: localizeSitePath('/download', locale) };
  const primary = resolvePrimaryDownloadAction({ platform, labels: t.labels, allPlatforms });

  return (
    <div className="landing-downloads">
      <div className="landing-downloads__buttons">
        <SiteAnchor
          className="landing-button landing-button--primary"
          href={primary.href}
          title={hero ? undefined : primary.label}
          download={primary.download}
          {...(primary.external ? { target: '_blank', rel: 'noreferrer' } : {})}
        >
          <PlatformIcon platform={primary.key} />
          {hero ? primary.label : t.download}
        </SiteAnchor>
        <SiteAnchor className="landing-button landing-button--web" href="/login">
          {t.labels.browser}
          <ArrowUpRight aria-hidden="true" size={17} />
        </SiteAnchor>
      </div>
      <div className="landing-downloads__more">
        {primary.key !== 'browser' && (
          <SiteAnchor href={allPlatforms.href}>{t.allPlatforms}</SiteAnchor>
        )}
        {!hero && primary.key === 'mac-arm' && (
          <>
            <span aria-hidden="true">·</span>
            <SiteAnchor href={`${DOWNLOAD_BASE}/Lody-latest-x64.dmg`} download>
              {t.labels.macIntel}
            </SiteAnchor>
          </>
        )}
        {primary.key !== 'browser' && <span aria-hidden="true">·</span>}
        {hero ? (
          <>
            <a href="#connect">
              <Terminal aria-hidden="true" size={14} />
              {t.connect}
            </a>
            <SiteAnchor
              className="landing-source"
              href={GITHUB_REPO_URL}
              aria-label={t.star}
              title={t.source}
              target="_blank"
              rel="noreferrer"
            >
              <GithubMark />
              <span>{t.star}</span>
              <span>GitHub</span>
              <Star aria-hidden="true" size={14} />
            </SiteAnchor>
          </>
        ) : (
          <SiteAnchor href={localizeSitePath('/price', locale)}>{t.pricing}</SiteAnchor>
        )}
      </div>
    </div>
  );
}
