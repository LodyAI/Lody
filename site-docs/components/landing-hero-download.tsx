import { Download } from 'lucide-react';
import { PlatformIcon } from './platform-icon';
import { useEffect, useState } from 'react';
import { SiteAnchor } from '@site/components/site-anchor';
import { localizeSitePath, type SiteLocale } from '@site/src/site-pages/shared';
import { LANDING_COPY } from './landing-copy';
import {
  DOWNLOAD_BASE,
  detectPlatform,
  resolvePrimaryDownloadAction,
  type PlatformKey,
} from './landing-platform-download';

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
      <div className="landing-downloads__more">
        {primary.key !== 'browser' && (
          <SiteAnchor href={allPlatforms.href}>{t.otherPlatforms}</SiteAnchor>
        )}
        {primary.key === 'mac-arm' && (
          <>
            <span aria-hidden="true">·</span>
            <SiteAnchor href={`${DOWNLOAD_BASE}/Lody-latest-x64.dmg`} download>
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
