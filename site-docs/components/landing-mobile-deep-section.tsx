'use client';

import { LandingSectionHead } from './landing-section-head';

/**
 * Landing post-demo — mobile + Dynamic Island / Live Activities.
 * Real-device media only — do not simulate the island inside the product stage.
 * Keep copy short: title + one line, no bullet lists.
 */

export type MobileDeepSectionCopy = {
  /** Optional category label. Omit when the title already carries the meaning. */
  eyebrow?: string;
  title: string;
  body: string;
  /** Real-device still (or loop poster) under `/landing/…`. */
  mediaImage?: string;
  mediaAlt?: string;
  /** Fallback when `mediaImage` is missing. */
  mediaPlaceholder?: string;
  /** Optional caption under the media (omit once real asset is in). */
  mediaNote?: string;
};

/**
 * AVIF/WebP siblings are generated next to the PNG under `public/landing/`.
 * Returns the PNG itself for any src that is not one of ours, so a caller
 * passing an external or extension-less URL degrades to a plain <img>.
 */
function islandSource(src: string, ext: 'avif' | 'webp'): string | undefined {
  return src.endsWith('.png') ? `${src.slice(0, -4)}.${ext}` : undefined;
}

export function LandingMobileDeepSection({ copy }: { copy: MobileDeepSectionCopy }) {
  return (
    <section className="home-section home-mobile" aria-labelledby="home-mobile-title">
      <div className="home-shell home-split">
        <LandingSectionHead
          index="06"
          eyebrow={copy.eyebrow}
          title={copy.title}
          titleId="home-mobile-title"
          body={copy.body}
        />

        <div className="home-mobile__media" data-glow="">
          {copy.mediaImage ? (
            /* Intrinsic 1280x753. `width`/`height` give the box an aspect ratio
               before the bytes land, so this below-the-fold image cannot shift
               the section as it decodes. */
            <picture>
              <source srcSet={islandSource(copy.mediaImage, 'avif')} type="image/avif" />
              <source srcSet={islandSource(copy.mediaImage, 'webp')} type="image/webp" />
              <img
                src={copy.mediaImage}
                alt={copy.mediaAlt ?? ''}
                width={1280}
                height={753}
                sizes="(min-width: 40rem) 36rem, 100vw"
                loading="lazy"
                decoding="async"
              />
            </picture>
          ) : (
            <div className="home-mobile__placeholder">{copy.mediaPlaceholder}</div>
          )}
          {copy.mediaNote ? <p className="home-footnote">{copy.mediaNote}</p> : null}
        </div>
      </div>
    </section>
  );
}

export default LandingMobileDeepSection;
