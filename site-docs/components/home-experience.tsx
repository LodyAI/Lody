'use client';

/**
 * The landing body: hero → interactive product stage → feature sections → CTA.
 *
 * Ordinary document flow with free scroll. Visual effects are CSS (dot grids,
 * pre-baked radial glows) plus one small Canvas2D ASCII mark in the hero; there
 * is no WebGL, no backdrop blur and no scripted demo. The product stage is the
 * display-only replica made directly interactive.
 */

import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { scheduleAfterLoadIdle } from '@site/lib/after-first-paint';
import { AsciiJellyfish } from './ascii-jellyfish';
import type { LandingLocale } from './landing';
import { LandingCliSection, type CliSectionCopy } from './landing-cli-section';
import { LandingCtaSection, type LandingCtaCopy } from './landing-cta-section';
import { LandingHeroDownload } from './landing-hero-download';
import {
  LandingMobileDeepSection,
  type MobileDeepSectionCopy,
} from './landing-mobile-deep-section';
import {
  LandingOrchestrationSection,
  type OrchestrationSectionCopy,
} from './landing-orchestration-section';
import type { PlatformDownloadLabels } from './landing-platform-download';
import { LandingPowerSection, type PowerSectionCopy } from './landing-power-section';
import {
  LandingSubscriptionsSection,
  type SubscriptionsSectionCopy,
} from './landing-subscriptions-section';
import { OptionalEnhancement } from './optional-enhancement';

// The product replica and its diff highlighter are below the hero. Arm the lazy
// chunk when the stage approaches (or after a long post-load idle) so it never
// competes with the hero H1 for first paint.
const LandingAppPreview = lazy(() =>
  import('./landing-app-preview').then((m) => ({ default: m.LandingAppPreview }))
);
const PREVIEW_ARM_IDLE_TIMEOUT_MS = 8_000;

export type HeroCopy = {
  eyebrow: string;
  prefix: string;
  suffix: string;
  lead: string;
  secondary: string;
  secondaryHref: string;
  secondaryExternal?: boolean;
  webAppHref: string;
  labels: PlatformDownloadLabels;
  otherDownloads: string;
  otherDownloadsHref: string;
};

export type StageMode = 'desktop' | 'mobile';

const STAGE_COPY: Record<
  LandingLocale,
  { productDemo: string; desktop: string; mobile: string; hint: string; view: string }
> = {
  en: {
    productDemo: 'Product demo',
    desktop: 'Desktop',
    mobile: 'Mobile',
    hint: 'Interactive preview. Click, type and explore.',
    view: 'Preview device',
  },
  zh: {
    productDemo: '产品演示',
    desktop: '桌面端',
    mobile: '移动端',
    hint: '可交互预览：点一点，输入试试。',
    view: '预览设备',
  },
  'zh-hant': {
    productDemo: '產品示範',
    desktop: '桌面版',
    mobile: '行動版',
    hint: '可互動預覽：點一點、輸入試試。',
    view: '預覽裝置',
  },
  ja: {
    productDemo: '製品デモ',
    desktop: 'デスクトップ',
    mobile: 'モバイル',
    hint: '操作できるプレビューです。クリックや入力を試してください。',
    view: 'プレビューするデバイス',
  },
  ko: {
    productDemo: '제품 데모',
    desktop: '데스크톱',
    mobile: '모바일',
    hint: '직접 조작할 수 있는 미리보기입니다. 클릭하고 입력해 보세요.',
    view: '미리보기 기기',
  },
  es: {
    productDemo: 'Demostración del producto',
    desktop: 'Escritorio',
    mobile: 'Móvil',
    hint: 'Vista previa interactiva. Haz clic, escribe y explora.',
    view: 'Dispositivo de la vista previa',
  },
  fr: {
    productDemo: 'Démonstration produit',
    desktop: 'Bureau',
    mobile: 'Mobile',
    hint: 'Aperçu interactif. Cliquez, tapez, explorez.',
    view: "Appareil de l'aperçu",
  },
  ru: {
    productDemo: 'Демонстрация продукта',
    desktop: 'Десктоп',
    mobile: 'Мобильный',
    hint: 'Интерактивное превью: нажимайте, печатайте, изучайте.',
    view: 'Устройство превью',
  },
};

/** Narrow viewports open the stage on the phone; the desktop shell would be too small to use. */
const MOBILE_STAGE_QUERY = '(max-width: 720px)';

/**
 * One delegated, rAF-throttled pointer listener feeds `--glow-x/--glow-y` to the
 * `[data-glow]` element under the pointer. CSS paints a pre-baked radial
 * gradient there, so hover glow never runs a blur.
 */
function useHoverGlow(rootRef: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    const root = rootRef.current;
    if (!root || !window.matchMedia('(hover: hover)').matches) return undefined;
    let frame = 0;
    let pending: { el: HTMLElement; x: number; y: number } | null = null;
    const flush = () => {
      frame = 0;
      if (!pending) return;
      const { el, x, y } = pending;
      const rect = el.getBoundingClientRect();
      el.style.setProperty('--glow-x', `${x - rect.left}px`);
      el.style.setProperty('--glow-y', `${y - rect.top}px`);
    };
    const onMove = (event: PointerEvent) => {
      const el = (event.target as Element | null)?.closest<HTMLElement>('[data-glow]');
      if (!el) return;
      pending = { el, x: event.clientX, y: event.clientY };
      if (!frame) frame = requestAnimationFrame(flush);
    };
    root.addEventListener('pointermove', onMove, { passive: true });
    return () => {
      root.removeEventListener('pointermove', onMove);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [rootRef]);
}

/** Marks `[data-inview]` elements while on screen so CSS motion runs only there. */
function useInViewMarks(rootRef: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof IntersectionObserver === 'undefined') return undefined;
    const io = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        (entry.target as HTMLElement).dataset.inview = entry.isIntersecting ? 'true' : 'false';
      }
    });
    root.querySelectorAll('[data-inview]').forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, [rootRef]);
}

function ProductStage({ locale }: { locale: LandingLocale }) {
  const copy = STAGE_COPY[locale];
  const stageRef = useRef<HTMLElement | null>(null);
  const [mode, setMode] = useState<StageMode>('desktop');
  const [armed, setArmed] = useState(false);

  useEffect(() => {
    if (window.matchMedia(MOBILE_STAGE_QUERY).matches) setMode('mobile');
  }, []);

  useEffect(() => {
    const el = stageRef.current;
    const arm = () => setArmed(true);
    const cancelIdle = scheduleAfterLoadIdle(arm, { timeoutMs: PREVIEW_ARM_IDLE_TIMEOUT_MS });
    if (!el || typeof IntersectionObserver === 'undefined') return cancelIdle;
    const io = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) arm();
      },
      { rootMargin: '0px 0px 25% 0px' }
    );
    io.observe(el);
    return () => {
      io.disconnect();
      cancelIdle();
    };
  }, []);

  return (
    <section ref={stageRef} className="home-stage" aria-labelledby="home-stage-title">
      <div className="home-shell">
        <div className="home-stage__bar">
          <p className="home-label">
            <span className="home-label__index">01</span>
            <span id="home-stage-title">{copy.productDemo}</span>
          </p>
          <p className="home-stage__hint">{copy.hint}</p>
          <div className="home-segment" role="group" aria-label={copy.view}>
            {(['desktop', 'mobile'] as const).map((value) => (
              <button
                key={value}
                type="button"
                className="home-segment__item"
                aria-pressed={mode === value}
                onClick={() => setMode(value)}
              >
                {value === 'desktop' ? copy.desktop : copy.mobile}
              </button>
            ))}
          </div>
        </div>
        <div className="home-stage__frame" data-mode={mode}>
          <div className="home-stage__viewport">
            {armed ? (
              <OptionalEnhancement>
                <Suspense fallback={null}>
                  <LandingAppPreview locale={locale} mode={mode} />
                </Suspense>
              </OptionalEnhancement>
            ) : null}
          </div>
        </div>
      </div>
    </section>
  );
}

export function HomeExperience({
  locale,
  hero,
  subscriptions,
  orchestration,
  cli,
  power,
  mobileDeep,
  cta,
}: {
  locale: LandingLocale;
  hero: HeroCopy;
  subscriptions: SubscriptionsSectionCopy;
  orchestration: OrchestrationSectionCopy;
  cli: CliSectionCopy;
  power: PowerSectionCopy;
  mobileDeep: MobileDeepSectionCopy;
  cta: LandingCtaCopy;
}) {
  const mainRef = useRef<HTMLElement | null>(null);
  useHoverGlow(mainRef);
  useInViewMarks(mainRef);

  return (
    <main id="main-content" ref={mainRef} className="home-main">
      <section className="home-hero" aria-labelledby="home-hero-title">
        <div className="home-hero__field" aria-hidden="true" />
        <div className="home-shell home-hero__inner">
          <div className="home-hero__copy">
            <p className="home-hero__eyebrow">{hero.eyebrow}</p>
            <h1 className="home-hero__title" id="home-hero-title">
              {hero.prefix}
              {hero.suffix ? (
                <>
                  <br />
                  <span className="home-hero__title-muted">{hero.suffix}</span>
                </>
              ) : null}
            </h1>
            <p className="home-hero__lead">{hero.lead}</p>
            <LandingHeroDownload
              copy={{
                secondary: hero.secondary,
                secondaryHref: hero.secondaryHref,
                secondaryExternal: hero.secondaryExternal,
                webAppHref: hero.webAppHref,
                labels: hero.labels,
                otherDownloads: hero.otherDownloads,
                otherDownloadsHref: hero.otherDownloadsHref,
              }}
            />
          </div>
          <div className="home-hero__art" data-inview="">
            <OptionalEnhancement fallback={<span className="ascii-jellyfish__dots" />}>
              <AsciiJellyfish />
            </OptionalEnhancement>
          </div>
        </div>
      </section>

      <ProductStage locale={locale} />

      <LandingSubscriptionsSection copy={subscriptions} />
      <LandingOrchestrationSection copy={orchestration} />
      <LandingCliSection copy={cli} />
      <LandingPowerSection copy={power} locale={locale} />
      <LandingMobileDeepSection copy={mobileDeep} />
      <LandingCtaSection copy={cta} />
    </main>
  );
}

export default HomeExperience;
