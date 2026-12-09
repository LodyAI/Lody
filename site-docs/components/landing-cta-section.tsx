'use client';

import { SiteAnchor } from '@site/components/site-anchor';

/**
 * Closing slogan + platform-aware primary download CTA.
 * Detection shared with hero via `landing-platform-download.ts`.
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

export type LandingCtaCopy = {
  slogan: string;
  /** Shown under the slogan, one short line. */
  lead: string;
  allPlatforms: string;
  allPlatformsHref: string;
  github: string;
  githubHref: string;
  /** Low-key "book a call with the founder" link in the secondary row. */
  bookCall: string;
  bookCallHref: string;
  labels: PlatformDownloadLabels;
};

export function LandingCtaSection({ copy }: { copy: LandingCtaCopy }) {
  const [platform, setPlatform] = useState<PlatformKey | null>(null);

  useEffect(() => {
    setPlatform(detectPlatform(window.navigator.userAgent, window.navigator.platform));
  }, []);

  const primary = useMemo(
    () =>
      resolvePrimaryDownloadAction({
        platform,
        labels: copy.labels,
        allPlatforms: { label: copy.allPlatforms, href: copy.allPlatformsHref },
      }),
    [copy.allPlatforms, copy.allPlatformsHref, copy.labels, platform]
  );

  return (
    <section className="home-cta" aria-labelledby="home-cta-slogan">
      <div className="home-shell home-cta__inner">
        <span className="home-cta__app-icon" aria-hidden="true">
          <img src="/icon-mac.png" width={72} height={72} alt="" decoding="async" />
        </span>
        <h2 className="home-cta__slogan" id="home-cta-slogan">
          {copy.slogan}
        </h2>
        <p className="home-body home-cta__lead">{copy.lead}</p>

        <div className="home-actions home-cta__actions">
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
          <SiteAnchor
            className="home-btn home-btn--github"
            href={copy.githubHref}
            rel="noreferrer"
            target="_blank"
          >
            <GithubMark className="home-btn__icon" />
            <span>{copy.github}</span>
            <span className="home-btn__star" aria-hidden="true">
              <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor">
                <path d="M8 1.25 10.02 5.34l4.52.66-3.27 3.19.77 4.5L8 11.56 3.96 13.69l.77-4.5L1.46 6l4.52-.66L8 1.25Z" />
              </svg>
            </span>
          </SiteAnchor>
          <SiteAnchor
            className="home-btn"
            href={copy.bookCallHref}
            rel="noreferrer"
            target="_blank"
          >
            {copy.bookCall}
          </SiteAnchor>
        </div>
        <div className="home-links">
          {primary.key !== 'browser' ? (
            <SiteAnchor href={copy.allPlatformsHref}>{copy.allPlatforms}</SiteAnchor>
          ) : null}
          {platform === 'mac-arm' ? (
            <SiteAnchor href={`${DOWNLOAD_BASE}/Lody-latest-x64.dmg`} download>
              {copy.labels.macIntel}
            </SiteAnchor>
          ) : null}
        </div>
      </div>
    </section>
  );
}

export default LandingCtaSection;
