'use client';

/**
 * The landing body: hero → product screenshot → feature sections → CTA.
 *
 * Ordinary document flow with free scroll. Visual effects are CSS (dot grids,
 * pre-baked radial glows) plus one small Canvas2D ASCII mark in the hero; there
 * is no WebGL, no backdrop blur and no scripted demo. The product stage is a
 * localized screenshot of the app's own components (Storybook capture).
 */

import { useEffect, useRef } from 'react';
import {
  SHOWCASE_ASPECT,
  SHOWCASE_THEMES,
  SHOWCASE_WIDTHS,
  showcaseSrcSet,
} from '@site/lib/landing-showcase';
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

/** The stage spans the content column, at most 1200 CSS px. */
const SHOWCASE_SIZES = '(min-width: 1305px) 1200px, 92vw';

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

const STAGE_COPY: Record<LandingLocale, { productDemo: string; alt: string }> = {
  en: {
    productDemo: 'Product demo',
    alt: 'Lody desktop: the Status sidebar with a parent conversation and its child sessions, Today notes with teammate and conversation mentions, and a conversation that hands work to Engineer and Reviewer Agent Roles.',
  },
  zh: {
    productDemo: '产品演示',
    alt: 'Lody 桌面端：状态视图侧边栏里的父对话和子对话，带成员和对话提及的每日笔记，以及把任务交给工程师和审查员两个 Agent Role 的对话。',
  },
  'zh-hant': {
    productDemo: '產品示範',
    alt: 'Lody 桌面端：狀態檢視側邊欄裡的父對話和子對話，帶成員和對話提及的每日筆記，以及把任務交給工程師和審查員兩個 Agent Role 的對話。',
  },
  ja: {
    productDemo: '製品デモ',
    alt: 'Lody デスクトップ：親会話と子会話が並ぶステータス表示のサイドバー、メンバーと会話をメンションした今日のノート、エンジニアとレビュアーの Agent Role に作業を任せる会話。',
  },
  ko: {
    productDemo: '제품 데모',
    alt: 'Lody 데스크톱: 상위 대화와 하위 대화가 보이는 상태 보기 사이드바, 팀원과 대화를 멘션한 오늘 노트, 엔지니어와 리뷰어 Agent Role에게 작업을 맡기는 대화.',
  },
  es: {
    productDemo: 'Demostración del producto',
    alt: 'Lody para escritorio: la barra lateral de estado con una conversación principal y sus conversaciones hijas, las notas de Hoy con menciones a compañeros y conversaciones, y una conversación que reparte el trabajo entre los Agent Roles Ingeniero y Revisor.',
  },
  fr: {
    productDemo: 'Démonstration produit',
    alt: "Lody sur ordinateur : la barre latérale par statut avec une conversation parente et ses conversations enfants, les notes du jour avec des mentions de coéquipiers et de conversations, et une conversation qui confie le travail aux Agent Roles Ingénieur et Relecteur.",
  },
  ru: {
    productDemo: 'Демонстрация продукта',
    alt: 'Lody для компьютера: боковая панель по статусам с родительским разговором и дочерними, заметки на сегодня с упоминаниями коллег и разговоров, и разговор, который передаёт работу Agent Role «Инженер» и «Ревьюер».',
  },
};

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

/** The current locale's screenshot only; the other theme's copy stays hidden and unfetched. */
function ProductStage({ locale }: { locale: LandingLocale }) {
  const copy = STAGE_COPY[locale];
  return (
    <section className="home-stage" aria-labelledby="home-stage-title">
      <div className="home-shell">
        <div className="home-stage__bar">
          <p className="home-label">
            <span className="home-label__index">01</span>
            <span id="home-stage-title">{copy.productDemo}</span>
          </p>
        </div>
        <div className="home-stage__frame">
          <div className="home-stage__viewport">
            {SHOWCASE_THEMES.map((theme) => (
              <picture key={theme} className={`home-stage__shot home-stage__shot--${theme}`}>
                <source
                  type="image/avif"
                  srcSet={showcaseSrcSet(locale, theme, 'avif')}
                  sizes={SHOWCASE_SIZES}
                />
                <img
                  src={`/landing/showcase/${locale}-${theme}-${SHOWCASE_WIDTHS[0]}.webp`}
                  srcSet={showcaseSrcSet(locale, theme, 'webp')}
                  sizes={SHOWCASE_SIZES}
                  width={SHOWCASE_ASPECT.width}
                  height={SHOWCASE_ASPECT.height}
                  alt={copy.alt}
                  loading="lazy"
                  decoding="async"
                />
              </picture>
            ))}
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
