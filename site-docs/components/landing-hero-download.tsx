import { GITHUB_REPO_URL } from '@site/lib/github';
import { GithubMark } from './github-mark';
import { Download } from 'lucide-react';
import { PlatformIcon } from './platform-icon';
import { useEffect, useState } from 'react';
import { SiteAnchor } from '@site/components/site-anchor';
import { localizeSitePath, type SiteLocale } from '@site/src/site-pages/shared';
import { LANDING_COPY } from './landing-copy';
import {
  detectPlatform,
  resolvePrimaryDownloadAction,
  resolveSecondaryMacIntelHref,
  type PlatformKey,
} from './landing-platform-download';
import { stableAndroidRelease, stableDesktopRelease } from '../lib/stable-downloads';

export function LandingDownloads({ locale, hero = false }: { locale: SiteLocale; hero?: boolean }) {
  const t = LANDING_COPY[locale];
  const [platform, setPlatform] = useState<PlatformKey | null>(null);
  const [desktop, setDesktop] = useState(stableDesktopRelease.read);
  const [androidDownloadUrl, setAndroidDownloadUrl] = useState(stableAndroidRelease.read);

  useEffect(() => {
    let active = true;
    const detected = detectPlatform(navigator.userAgent, navigator.platform);
    setPlatform(detected);
    if (detected === 'android') {
      void stableAndroidRelease.refresh().then((next) => {
        if (active) setAndroidDownloadUrl(next);
      });
    } else if (
      detected === 'mac-arm' ||
      detected === 'mac-intel' ||
      detected === 'win' ||
      detected === 'linux'
    ) {
      void stableDesktopRelease.refresh().then((next) => {
        if (active) setDesktop(next);
      });
    }
    return () => {
      active = false;
    };
  }, []);

  // The prerendered CTA works even if platform detection never runs.
  const allPlatforms = { label: t.download, href: localizeSitePath('/download', locale) };
  const primary = resolvePrimaryDownloadAction({
    platform,
    labels: t.labels,
    allPlatforms,
    desktopDownloads: desktop.downloads,
    androidDownloadUrl,
  });

  return (
    <div className="landing-downloads">
      <div className="landing-downloads__actions">
        <SiteAnchor
          className="landing-button"
          href={primary.href}
          title={hero ? undefined : primary.label}
          download={primary.download}
          {...(primary.external ? { target: '_blank', rel: 'noreferrer' } : {})}
        >
          {primary.key === 'browser' ? (
            <Download aria-hidden="true" size={18} />
          ) : (
            <PlatformIcon platform={primary.key} />
          )}
          {hero ? primary.label : t.download}
        </SiteAnchor>
        {hero && (
          <a
            className="landing-button landing-source"
            href={GITHUB_REPO_URL}
            target="_blank"
            rel="noreferrer"
            aria-label={t.github}
          >
            <GithubMark />
            GitHub
          </a>
        )}
      </div>
      <div className="landing-downloads__more">
        {primary.key !== 'browser' && (
          <SiteAnchor href={allPlatforms.href}>{t.otherPlatforms}</SiteAnchor>
        )}
        {primary.key === 'mac-arm' && (
          <>
            <span aria-hidden="true">·</span>
            <SiteAnchor href={resolveSecondaryMacIntelHref(desktop.downloads)} download>
              {t.labels.macIntel}
            </SiteAnchor>
          </>
        )}
        {!hero && (
          <>
            {primary.key !== 'browser' && <span aria-hidden="true">·</span>}
            <SiteAnchor href={localizeSitePath('/price', locale)}>{t.pricing}</SiteAnchor>
          </>
        )}
      </div>
    </div>
  );
}
