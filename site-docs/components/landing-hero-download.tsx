'use client';

import { SiteAnchor } from '@site/components/site-anchor';

/**
 * Hero primary CTA: same platform-aware download as the closing CTA.
 */

import { useEffect, useMemo, useState } from 'react';
import { GithubMark } from './github-mark';
import {
  DOWNLOAD_BASE,
  detectPlatform,
  resolvePrimaryDownloadAction,
  type PlatformDownloadLabels,
  type PlatformKey,
} from './landing-platform-download';

export type LandingHeroDownloadCopy = {
  /**
   * Ghost secondary. It is the source-repository link by contract, so the
   * button always carries the GitHub mark.
   */
  secondary: string;
  secondaryHref: string;
  /** Set when `secondaryHref` leaves the site (source repository). */
  secondaryExternal?: boolean;
  webAppHref: string;
  labels: PlatformDownloadLabels;
  /** Link to the full multi-platform download page. */
  otherDownloads: string;
  otherDownloadsHref: string;
  /** Optional Intel Mac link when primary is Apple Silicon. */
  showIntelMac?: boolean;
};

export function LandingHeroDownload({ copy }: { copy: LandingHeroDownloadCopy }) {
  const [platform, setPlatform] = useState<PlatformKey | null>(null);

  useEffect(() => {
    setPlatform(detectPlatform(window.navigator.userAgent, window.navigator.platform));
  }, []);

  const primary = useMemo(
    () =>
      resolvePrimaryDownloadAction({
        platform,
        labels: copy.labels,
        allPlatforms: { label: copy.otherDownloads, href: copy.otherDownloadsHref },
      }),
    [copy.labels, copy.otherDownloads, copy.otherDownloadsHref, platform]
  );

  return (
    <div className="home-hero__cta">
      <div className="home-actions">
        <SiteAnchor
          className="home-btn home-btn--primary"
          href={primary.href}
          {...(primary.external
            ? { target: '_blank', rel: 'noreferrer' }
            : primary.download
              ? { download: true }
              : {})}
        >
          {primary.label}
        </SiteAnchor>
        <SiteAnchor className="home-btn" href={copy.webAppHref}>
          {copy.labels.browser}
        </SiteAnchor>
        <SiteAnchor
          className="home-btn"
          href={copy.secondaryHref}
          {...(copy.secondaryExternal ? { target: '_blank', rel: 'noreferrer' } : {})}
        >
          <GithubMark className="home-btn__icon" />
          {copy.secondary}
        </SiteAnchor>
      </div>
      <div className="home-links">
        {primary.key !== 'browser' ? (
          <SiteAnchor href={copy.otherDownloadsHref}>{copy.otherDownloads}</SiteAnchor>
        ) : null}
        {copy.showIntelMac !== false && platform === 'mac-arm' ? (
          <SiteAnchor href={`${DOWNLOAD_BASE}/Lody-latest-x64.dmg`} download>
            {copy.labels.macIntel}
          </SiteAnchor>
        ) : null}
      </div>
    </div>
  );
}

export default LandingHeroDownload;
