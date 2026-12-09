'use client';

import { useState, type CSSProperties } from 'react';
import { SiteAnchor } from '@site/components/site-anchor';
import {
  MOBILE_SHOWCASE_ASPECT,
  MOBILE_SHOWCASE_SCREENS,
  MOBILE_SHOWCASE_THEMES,
  mobileShowcaseSrc,
  type MobileShowcaseScreen,
} from '@site/lib/landing-mobile-showcase';
import type { ShowcaseLocale } from '@site/lib/landing-showcase';
import { LandingSectionHead } from './landing-section-head';

const APP_STORE_URL = 'https://apps.apple.com/app/id6761373528';
const GOOGLE_PLAY_URL = 'https://play.google.com/store/apps/details?id=ai.lody.android';

export type MobileShowcaseSlideCopy = {
  id: MobileShowcaseScreen;
  label: string;
  alt: string;
};

export type MobileSectionCopy = {
  eyebrow: string;
  title: string;
  body: string;
  docsLink: { href: string; label: string };
  downloadLink: { href: string; label: string };
  banner: {
    ariaLabel: string;
    pauseLabel: string;
    playLabel: string;
    slides: readonly [
      MobileShowcaseSlideCopy,
      MobileShowcaseSlideCopy,
      MobileShowcaseSlideCopy,
      MobileShowcaseSlideCopy,
      MobileShowcaseSlideCopy,
    ];
  };
  qr: {
    iosTab: string;
    androidTab: string;
    iosHint: string;
    androidHint: string;
    iosQrAlt: string;
    androidQrAlt: string;
    appStoreLabel: string;
    googlePlayLabel: string;
  };
  pillars: readonly [
    { title: string; body: string },
    { title: string; body: string },
    { title: string; body: string },
  ];
};

function AppleGlyph() {
  return (
    <svg
      className="home-mobile__glyph"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M16.365 1.43c0 1.14-.493 2.27-1.177 3.08-.744.9-1.99 1.57-2.987 1.57-.12 0-.23-.02-.3-.03-.01-.06-.04-.22-.04-.39 0-1.15.572-2.27 1.206-2.98.804-.94 2.142-1.64 3.248-1.68.03.13.05.28.05.43zm4.565 15.71c-.03.07-.463 1.58-1.518 3.12-.945 1.34-1.94 2.71-3.43 2.71-1.517 0-1.9-.88-3.63-.88-1.698 0-2.302.91-3.67.91-1.377 0-2.332-1.26-3.428-2.8-1.287-1.82-2.323-4.63-2.323-7.28 0-4.28 2.797-6.55 5.552-6.55 1.448 0 2.675.95 3.6.95.865 0 2.222-1.01 3.902-1.01.613 0 2.886.06 4.374 2.19-.13.09-2.383 1.37-2.383 4.19 0 3.26 2.854 4.42 2.955 4.45z" />
    </svg>
  );
}

function AndroidGlyph() {
  return (
    <svg
      className="home-mobile__glyph"
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M17.523 15.341a.97.97 0 0 1-.97-.97c0-.535.435-.97.97-.97s.97.435.97.97a.97.97 0 0 1-.97.97m-11.046 0a.97.97 0 0 1-.97-.97c0-.535.435-.97.97-.97s.97.435.97.97a.97.97 0 0 1-.97.97m11.405-6.02 1.997-3.46a.416.416 0 0 0-.152-.567.416.416 0 0 0-.568.152L17.137 8.95C15.614 8.257 13.868 7.87 12 7.87s-3.614.387-5.137 1.08L4.841 5.446a.416.416 0 0 0-.568-.152.416.416 0 0 0-.152.567l1.997 3.46C2.688 11.186.343 14.658 0 18.761h24c-.344-4.103-2.688-7.575-6.118-9.44" />
    </svg>
  );
}

function MobileQrDock({
  qr,
  downloadLink,
}: {
  qr: MobileSectionCopy['qr'];
  downloadLink: MobileSectionCopy['downloadLink'];
}) {
  const [platform, setPlatform] = useState<'ios' | 'android'>('ios');
  const isIos = platform === 'ios';

  return (
    <div className="home-mobile__qr" data-glow="">
      <div className="home-mobile__qr-plate">
        <img
          key={platform}
          className="home-mobile__qr-img"
          src={isIos ? '/landing/qr-ios.svg' : '/landing/qr-android.svg'}
          width={80}
          height={80}
          alt={isIos ? qr.iosQrAlt : qr.androidQrAlt}
          decoding="async"
        />
      </div>

      <div className="home-mobile__qr-body">
        <div className="home-mobile__qr-tabs" role="group" aria-label={downloadLink.label}>
          <button
            type="button"
            className="home-mobile__qr-tab"
            aria-pressed={isIos}
            onClick={() => setPlatform('ios')}
          >
            {qr.iosTab}
          </button>
          <button
            type="button"
            className="home-mobile__qr-tab"
            aria-pressed={!isIos}
            onClick={() => setPlatform('android')}
          >
            {qr.androidTab}
          </button>
        </div>

        <span className="home-mobile__qr-hint">{isIos ? qr.iosHint : qr.androidHint}</span>

        <div className="home-mobile__qr-links">
          <a
            className="home-mobile__qr-link"
            href={isIos ? APP_STORE_URL : GOOGLE_PLAY_URL}
            target="_blank"
            rel="noopener noreferrer"
          >
            <span>{isIos ? qr.appStoreLabel : qr.googlePlayLabel}</span>
            <span aria-hidden="true">↗</span>
          </a>
          <SiteAnchor className="home-mobile__qr-link" href={downloadLink.href}>
            <span>{downloadLink.label}</span>
            <span aria-hidden="true">→</span>
          </SiteAnchor>
        </div>
      </div>
    </div>
  );
}

function PhoneSlide({
  locale,
  slide,
  focused,
  dimmed,
  decorative,
  onSelect,
}: {
  locale: ShowcaseLocale;
  slide: MobileShowcaseSlideCopy;
  focused: boolean;
  dimmed: boolean;
  decorative?: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      className="home-mobile__slide"
      data-focused={focused ? 'true' : 'false'}
      data-dimmed={dimmed ? 'true' : 'false'}
      aria-hidden={decorative || undefined}
      tabIndex={decorative ? -1 : 0}
      aria-label={decorative ? undefined : slide.label}
      onClick={onSelect}
    >
      <span className="home-mobile__device">
        <span className="home-mobile__screen">
          {MOBILE_SHOWCASE_THEMES.map((theme) => (
            <picture key={theme} className={`home-mobile__shot home-mobile__shot--${theme}`}>
              <source
                type="image/avif"
                srcSet={mobileShowcaseSrc(locale, theme, slide.id, 'avif')}
              />
              <img
                src={mobileShowcaseSrc(locale, theme, slide.id, 'webp')}
                width={MOBILE_SHOWCASE_ASPECT.width}
                height={MOBILE_SHOWCASE_ASPECT.height}
                alt={decorative ? '' : slide.alt}
                loading="lazy"
                decoding="async"
              />
            </picture>
          ))}
        </span>
        <img
          className="home-mobile__bezel"
          src="/landing/iphone-17-pro-silver.webp"
          width={1350}
          height={2760}
          alt=""
          aria-hidden="true"
          loading="lazy"
          decoding="async"
        />
      </span>
      <span className="home-mobile__slide-label">{slide.label}</span>
    </button>
  );
}

function MobileShowcaseBanner({
  locale,
  copy,
}: {
  locale: ShowcaseLocale;
  copy: MobileSectionCopy;
}) {
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  const isMarquee = focusedIndex === null;

  const toggleSlide = (index: number) => {
    setFocusedIndex((prev) => (prev === index ? null : index));
  };

  const trackStyle =
    focusedIndex !== null
      ? ({ '--focus-index': String(focusedIndex) } as CSSProperties)
      : undefined;

  return (
    <div className="home-mobile__media">
      <div
        className="home-showcase-surface home-mobile__banner"
        data-glow=""
        data-inview=""
        data-mode={isMarquee ? 'marquee' : 'focus'}
        role="region"
        aria-label={copy.banner.ariaLabel}
      >
        <div className="home-mobile__banner-bar">
          <div
            className="home-mobile__banner-pills"
            role="group"
            aria-label={copy.banner.ariaLabel}
          >
            {copy.banner.slides.map((slide, index) => (
              <button
                key={slide.id}
                type="button"
                className="home-mobile__banner-pill"
                aria-pressed={focusedIndex === index}
                onClick={() => toggleSlide(index)}
              >
                {slide.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            className="home-mobile__banner-toggle"
            aria-pressed={isMarquee}
            aria-label={isMarquee ? copy.banner.pauseLabel : copy.banner.playLabel}
            title={isMarquee ? copy.banner.pauseLabel : copy.banner.playLabel}
            onClick={() => setFocusedIndex(isMarquee ? 0 : null)}
          >
            {isMarquee ? (
              <svg
                width="12"
                height="12"
                viewBox="0 0 12 12"
                fill="currentColor"
                aria-hidden="true"
              >
                <rect x="2.2" y="1.8" width="2.5" height="8.4" rx="0.8" />
                <rect x="7.3" y="1.8" width="2.5" height="8.4" rx="0.8" />
              </svg>
            ) : (
              <svg
                width="12"
                height="12"
                viewBox="0 0 12 12"
                fill="currentColor"
                aria-hidden="true"
              >
                <path d="M3.1 1.9a.7.7 0 0 1 1.05-.6l6.1 3.7a.7.7 0 0 1 0 1.2l-6.1 3.7A.7.7 0 0 1 3.1 9.3V1.9Z" />
              </svg>
            )}
          </button>
        </div>

        <div className="home-mobile__viewport">
          <div className="home-mobile__track" style={trackStyle}>
            <div className="home-mobile__group">
              {copy.banner.slides.map((slide, index) => (
                <PhoneSlide
                  key={slide.id}
                  locale={locale}
                  slide={slide}
                  focused={focusedIndex === index}
                  dimmed={focusedIndex !== null && focusedIndex !== index}
                  onSelect={() => toggleSlide(index)}
                />
              ))}
            </div>

            <div className="home-mobile__group home-mobile__group--dup" aria-hidden="true">
              {copy.banner.slides.map((slide, index) => (
                <PhoneSlide
                  key={`${slide.id}-dup`}
                  locale={locale}
                  slide={slide}
                  focused={false}
                  dimmed={false}
                  decorative
                  onSelect={() => toggleSlide(index)}
                />
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function LandingMobileSection({
  locale,
  copy,
}: {
  locale: ShowcaseLocale;
  copy: MobileSectionCopy;
}) {
  // Keep screen order statically asserted against the generator contract.
  void MOBILE_SHOWCASE_SCREENS;

  return (
    <section className="home-section home-mobile" aria-labelledby="home-mobile-title">
      <div className="home-shell">
        <div className="home-split">
          <div className="home-mobile__copy">
            <LandingSectionHead
              eyebrow={copy.eyebrow}
              title={copy.title}
              titleId="home-mobile-title"
              body={copy.body}
              docsLink={copy.docsLink}
            />
            <MobileQrDock qr={copy.qr} downloadLink={copy.downloadLink} />
            <ul className="home-list">
              {copy.pillars.map((pillar) => (
                <li className="home-list__item" key={pillar.title}>
                  <span className="home-list__title">{pillar.title}</span>
                  <span className="home-list__body">{pillar.body}</span>
                </li>
              ))}
            </ul>
          </div>

          <MobileShowcaseBanner locale={locale} copy={copy} />
        </div>
      </div>
    </section>
  );
}

export default LandingMobileSection;
