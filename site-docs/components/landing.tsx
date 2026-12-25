import {
  ArrowRight,
  Check,
  CircleCheck,
  CornerDownLeft,
  Download,
  GitBranch,
  GitPullRequest,
  MessagesSquare,
  MousePointer2,
  Plus,
  RotateCcw,
  SkipForward,
  TriangleAlert,
} from 'lucide-react';
import {
  useEffect,
  useCallback,
  useState,
  useRef,
  type CSSProperties,
  type ReactNode,
  type RefObject,
  type PointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { SiteAnchor } from '@site/components/site-anchor';
import { localizeSitePath, type SiteLocale } from '@site/src/site-pages/shared';
import { LANDING_AGENTS, type LandingAgent } from './landing-agents.generated';
import { LANDING_COPY, type FeatureCopy, type LandingCopy } from './landing-copy';
import { PlatformIcon } from './platform-icon';
import { APP_STORE_URL, APP_STORE_CN_URL, GOOGLE_PLAY_URL } from './landing-platform-download';
import { stableAndroidRelease } from '../lib/stable-downloads';
import { LandingDownloads } from './landing-hero-download';
import { CopyCommand, FeatureExplorer, ThemedCapture } from './landing-interactions';
import { scheduleAfterLoadIdle } from '@site/lib/after-first-paint';
import { canUseRichEffects, jellyfishQuality } from '@site/lib/site-effects';
import { WaterControls } from './landing-water';
import { useLandingEgg } from './landing-icon';
import type { MemphisTheme } from './landing-memphis';
import { LightRibbon } from './landing-ribbon';
import { OptionalEnhancement } from './optional-enhancement';
import { LandingPromoBanner } from './promo-banner';
import { SiteFooter } from './site-footer';
import { SiteNav } from './site-nav';

type ScreenshotLanguage = 'en' | 'zh' | 'zh-hant';

function ClosingJellyfish({
  onSwitch,
  memphis,
  footerMark,
}: {
  onSwitch: () => void;
  memphis: MemphisTheme;
  footerMark: RefObject<HTMLSpanElement | null>;
}) {
  const { icon, tap } = useLandingEgg(onSwitch);
  // Keep a single tap counter and glitch overlay as the mark moves on resize.
  const [markTarget, setMarkTarget] = useState<HTMLSpanElement | null>(null);
  useEffect(() => {
    const narrow = matchMedia('(max-width: 768px)');
    const placeMark = () => setMarkTarget(narrow.matches ? footerMark.current : null);
    placeMark();
    narrow.addEventListener('change', placeMark);
    return () => narrow.removeEventListener('change', placeMark);
  }, [footerMark]);

  const waterRef = useRef<HTMLCanvasElement>(null);
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const water = waterRef.current;
    if (!canvas || !water || !window.IntersectionObserver || !jellyfishQuality()) return;
    let cancelled = false;
    let dispose: (() => void) | undefined;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        observer.disconnect();
        void import('./landing-jellyfish')
          .then(({ mountJellyfish }) => {
            const quality = jellyfishQuality();
            if (!cancelled && quality)
              dispose = mountJellyfish(canvas, quality === 'compact', water, () =>
                tap('jellyfish')
              );
          })
          .catch(() => {
            // The closing glow is also the static fallback.
          });
      },
      { rootMargin: '240px' }
    );
    observer.observe(canvas);
    return () => {
      cancelled = true;
      observer.disconnect();
      dispose?.();
    };
  }, [tap, memphis]);
  if (memphis)
    return (
      <>
        <memphis.MemphisJelly onHit={() => tap('jellyfish')} />
        {icon}
      </>
    );
  return (
    <>
      <canvas className="landing-plankton" aria-hidden="true" ref={waterRef} />
      <canvas className="landing-jellyfish" aria-hidden="true" ref={ref} />
      {markTarget ? createPortal(icon, markTarget) : icon}
    </>
  );
}

function Workspace({ language, copy }: { language: ScreenshotLanguage; copy: LandingCopy }) {
  // Only the saved theme gets priority before hydration.
  const sizes =
    '(min-width: 1340px) 1116px, (min-width: 1024px) calc(85vw - 18px), calc(92vw - 18px)';
  return (
    <div className="landing-workspace">
      <div className="landing-window">
        <div className="landing-screen">
          {['dark', 'light'].map((theme) => {
            const key = theme === 'light' ? `${language}-light` : language;
            const desktop = `/landing/workspace-${key}`;
            return (
              <picture key={theme} data-theme={theme}>
                {theme === 'light' && (
                  <source
                    media="(scripting: none)"
                    srcSet="data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'/%3E"
                  />
                )}
                <source
                  media="(max-width: 620px)"
                  type="image/avif"
                  srcSet={`/landing/phone-sm-${key}.avif 688w, /landing/phone-${key}.avif 804w`}
                  sizes="(max-width: 444px) calc(85vw - 10px), 368px"
                  width={402}
                  height={874}
                />
                <source
                  media="(max-width: 620px)"
                  srcSet={`/landing/phone-${key}.webp`}
                  width={402}
                  height={874}
                />
                <img
                  src={`${desktop}.webp`}
                  srcSet={`${desktop}.webp 1260w, ${desktop}@2x.webp 2520w`}
                  sizes={sizes}
                  width={1260}
                  height={926}
                  loading="lazy"
                  fetchPriority="high"
                  alt={copy.workspace}
                />
              </picture>
            );
          })}
          <WaterControls language={language} />
        </div>
      </div>
      <span
        className="landing-handset"
        aria-hidden="true"
        style={
          {
            '--handset-screen': `url("/landing/handset-${language}.webp")`,
            '--handset-light': `url("/landing/handset-${language}-light.webp")`,
          } as CSSProperties
        }
      />
    </div>
  );
}

function AgentMark({ agent }: { agent: LandingAgent }) {
  // Only the bundled registry artwork from generate-landing-agents.mjs.
  return (
    <span
      className="landing-agent-mark"
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: agent.svg }}
    />
  );
}

// Illustrative launch times in seconds, from the previous release to this one.
const dispatchTargets = [
  { system: 'macOS', agent: LANDING_AGENTS[1], before: 0.9, after: 0.9 },
  { system: 'Linux', agent: LANDING_AGENTS[3], before: 1.1, after: 1.1 },
  { system: 'Windows', agent: LANDING_AGENTS[0], before: 1.2, after: 4.8 },
];

function Dispatch({ locale }: { locale: SiteLocale }) {
  const copy = LANDING_COPY[locale].delegation;
  // Node and WebKit disagree on narrow unit labels and spacing during hydration.
  const number = new Intl.NumberFormat(locale);
  const formatSeconds = (value: number) => number.format(value) + copy.secondsSuffix;
  return (
    <>
      <div className="dispatch-sessions">
        <div className="dispatch-parent">
          <div className="dispatch-heading">
            <span>
              <MessagesSquare />
              {copy.related}
            </span>
            <span className="dispatch-regression">
              <TriangleAlert aria-hidden="true" />
              {copy.regression}
            </span>
          </div>
          <div className="dispatch-title">
            <AgentMark agent={LANDING_AGENTS[0]} />
            <strong>{copy.task}</strong>
            <span className="dispatch-working" aria-hidden="true" />
          </div>
          <p className="dispatch-plan" aria-hidden="true">
            {copy.plan}
          </p>
          <div className="dispatch-summary">
            <strong>{copy.summary}</strong>
            <span>{copy.settled}</span>
          </div>
        </div>
        <ul aria-label={copy.task}>
          {dispatchTargets.map(({ system, agent, before, after }) => {
            const regression = after > before;
            const timing = (
              <>
                {formatSeconds(before)}
                <span>→</span>
                <b>{formatSeconds(after)}</b>
              </>
            );
            return (
              <li key={system} className="dispatch-child" data-regression={regression || undefined}>
                <div className="dispatch-line">
                  <AgentMark agent={agent} />
                  <strong>{agent.id === 'deepseek' ? 'DeepSeek' : agent.name}</strong>
                  <span className="dispatch-system">{system}</span>
                  <span className="dispatch-time">{timing}</span>
                  <span className="dispatch-status" aria-hidden="true">
                    <span className="dispatch-working" />
                    {regression ? <TriangleAlert /> : <CircleCheck />}
                  </span>
                </div>
                {regression && (
                  <div className="dispatch-output" aria-hidden="true">
                    <span>{copy.testing}</span>
                    <span>
                      {timing} <small>({after / before}×)</small>
                    </span>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </div>
      <button type="button" className="dispatch-replay">
        <span className="dispatch-skip" title={copy.skip}>
          <SkipForward aria-hidden="true" />
          <span className="sr-only">{copy.skip}</span>
        </span>
        <span className="dispatch-repeat" title={copy.replay}>
          <RotateCcw aria-hidden="true" />
          <span className="sr-only">{copy.replay}</span>
        </span>
      </button>
    </>
  );
}

// Measure the stationary hit area, so the tilt never feeds back into the pointer position.
function liftPanel(event: PointerEvent<HTMLDivElement>) {
  if (event.pointerType !== 'mouse') return;
  const panel = event.currentTarget;
  if (!panel.hasAttribute('data-lifted')) {
    if (!canUseRichEffects()) return;
    panel.dataset.lifted = '';
  }
  const rect = panel.getBoundingClientRect();
  panel.style.setProperty('--pointer-x', String((event.clientX - rect.left) / rect.width));
  panel.style.setProperty('--pointer-y', String((event.clientY - rect.top) / rect.height));
}

function lowerPanel(event: PointerEvent<HTMLDivElement>) {
  delete event.currentTarget.dataset.lifted;
}

function GlassPanel({ machine, children }: { machine: boolean; children: ReactNode }) {
  const stage = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = stage.current;
    if (!host || !window.IntersectionObserver || !canUseRichEffects()) return;

    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    let dispose: (() => void) | undefined;
    let cancelled = false;
    const update = () => {
      dispose?.();
      dispose = undefined;
      if (motion.matches) return;
      void import('./landing-dispatch')
        .then(({ mountDispatch, mountMachine }) => {
          if (!cancelled && !motion.matches && !dispose)
            dispose = machine ? mountMachine(host) : mountDispatch(host);
        })
        .catch(() => {
          // Both panels have a static CSS surface.
        });
    };
    const view = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      view.disconnect();
      motion.addEventListener('change', update);
      update();
    });
    view.observe(host);
    return () => {
      cancelled = true;
      view.disconnect();
      motion.removeEventListener('change', update);
      dispose?.();
    };
  }, [machine]);

  return (
    <div
      className="landing-panel"
      onPointerMove={liftPanel}
      onPointerLeave={lowerPanel}
      onPointerCancel={lowerPanel}
    >
      <div className={machine ? 'landing-machine' : 'landing-dispatch'} ref={stage}>
        {children}
      </div>
    </div>
  );
}

function Feature({
  memphis,
  copy,
  children,
  command,
}: {
  copy: FeatureCopy;
  children: ReactNode;
  command?: ReactNode;
  memphis?: MemphisTheme;
}) {
  return (
    <section id={command ? 'connect' : 'dispatch'} className="landing-feature">
      <div className="landing-feature__copy">
        <h2>{copy.title}</h2>
        <p>{copy.body}</p>
        {copy.example && <blockquote>{copy.example}</blockquote>}
        {command}
      </div>
      <div className="landing-feature__visual">
        {memphis ? (
          <memphis.MemphisScene cell={15} />
        ) : (
          <GlassPanel machine={!!command}>{children}</GlassPanel>
        )}
      </div>
    </section>
  );
}

function MobileApp({
  language,
  copy,
  memphis,
}: {
  language: ScreenshotLanguage;
  copy: LandingCopy;
  memphis: MemphisTheme;
}) {
  const t = copy.mobileApp;
  const [androidDownloadUrl, setAndroidDownloadUrl] = useState(stableAndroidRelease.read);
  useEffect(() => {
    let active = true;
    void stableAndroidRelease.refresh().then((next) => {
      if (active) setAndroidDownloadUrl(next);
    });
    return () => {
      active = false;
    };
  }, []);
  return (
    <section className="landing-feature" id="mobile">
      <div className="landing-feature__copy">
        <h2>{t.title}</h2>
        <p>{t.body}</p>
        <div className="landing-stores">
          <a
            className="landing-text-link"
            href={language === 'zh' ? APP_STORE_CN_URL : APP_STORE_URL}
          >
            <img
              src={language === 'zh' ? '/landing/app-store-cn.svg' : '/landing/app-store.svg'}
              alt=""
              width={135}
              height={135}
              loading="lazy"
            />
            <span>
              <PlatformIcon platform="ios" />
              App Store
            </span>
          </a>
          <a className="landing-text-link" href={GOOGLE_PLAY_URL}>
            <img src="/landing/google-play.svg" alt="" width={135} height={135} loading="lazy" />
            <span>
              <PlatformIcon platform="android" />
              Google Play
            </span>
          </a>
          <a className="landing-text-link landing-apk" href={androidDownloadUrl} download>
            <Download size={15} aria-hidden="true" />
            {copy.labels.android}
          </a>
        </div>
      </div>
      {memphis ? (
        <memphis.MemphisChat language={language} phone />
      ) : (
        <div className="landing-mobile-screen">
          <ThemedCapture
            className="landing-capture"
            base={'/landing/continuation-' + language}
            width={680}
            height={1479}
            alt={t.alt}
          />
        </div>
      )}
    </section>
  );
}

function BranchDiagram() {
  return (
    <>
      <svg className="flow-branches" viewBox="0 0 300 160" fill="none" strokeWidth="1.6">
        <path d="M0 80H300" stroke="currentColor" opacity=".36" />
        <path d="M74 80C120 80 96 30 142 30H300" stroke="var(--flow-blue)" />
        <path d="M96 80C142 80 118 130 164 130H300" stroke="var(--flow-teal)" />
        <g fill="hsl(var(--landing-surface-1))">
          <circle cx="108" cy="55" r="4" stroke="var(--flow-blue)" />
          <circle cx="130" cy="105" r="4" stroke="var(--flow-teal)" />
          <circle cx="178" cy="80" r="4" stroke="currentColor" />
          <circle cx="239" cy="80" r="4" stroke="currentColor" />
        </g>
      </svg>
      <span className="flow-label flow-main">
        <GitBranch />
        main
      </span>
      <span className="flow-label flow-fix">
        <GitBranch />
        fix/autosave
      </span>
      <span className="flow-label flow-test">
        <GitBranch />
        test/offline
      </span>
    </>
  );
}

function RoleDiagram() {
  return (
    <div className="flow-roles">
      <div>
        <AgentMark agent={LANDING_AGENTS[0]} />
        @reviewer
        <CornerDownLeft />
      </div>
      <div>
        <AgentMark agent={LANDING_AGENTS[1]} />
        @writer
      </div>
      <span>
        @<i />
      </span>
      <MousePointer2 fill="currentColor" />
    </div>
  );
}

function ChecksDiagram() {
  return (
    <div className="flow-checks">
      <div>
        <GitPullRequest />
        #128 <span>+74</span>
        <span>−4</span>
      </div>
      <div>
        <Check />
        pnpm lint
      </div>
      <div>
        <Check />
        pnpm test
      </div>
    </div>
  );
}

// Publish only attributed quotes with a link to the original post.
const communityQuotes: { locale: SiteLocale; author: string; quote: string; url: string }[] = [];
function Community({ locale }: { locale: SiteLocale }) {
  const quotes = communityQuotes.filter((item) => item.locale === locale);
  if (!quotes.length) return null;
  return (
    <section id="community" className="landing-community">
      <header>
        <h2>{LANDING_COPY[locale].community}</h2>
      </header>
      {quotes.map(({ author, quote, url }) => (
        <figure key={url}>
          <blockquote>{quote}</blockquote>
          <figcaption>
            <a className="landing-text-link" href={url}>
              {author}
              <ArrowRight size={16} />
            </a>
          </figcaption>
        </figure>
      ))}
    </section>
  );
}

export function LandingPage({ locale }: { locale: SiteLocale }) {
  const t = LANDING_COPY[locale];
  const language = locale === 'zh' || locale === 'zh-hant' ? locale : 'en';
  const home = useRef<HTMLDivElement>(null);
  const footerMark = useRef<HTMLSpanElement>(null);
  const [memphis, setMemphis] = useState<MemphisTheme>(null);
  const toggleMemphis = useCallback(() => {
    void import('./landing-memphis')
      .then((theme) => setMemphis((active) => (active ? null : theme)))
      .catch(() => {}); // A missing optional chunk leaves the standard homepage usable.
  }, []);
  useEffect(() => {
    const root = home.current;
    const { connection } = navigator as Navigator & {
      connection?: { saveData?: boolean; effectiveType?: string };
    };
    if (!root || connection?.saveData || connection?.effectiveType?.includes('2g')) return;

    // Warm hidden tabs well before the gallery, without competing with the hero on phones.
    const gallery = root.querySelector('#workflow');
    const warmGallery = () => {
      const light = document.documentElement.classList.contains('light');
      for (const theme of light ? ['light', 'dark'] : ['dark', 'light']) {
        for (const image of gallery?.querySelectorAll<HTMLImageElement>(
          `img[data-theme="${theme}"]`
        ) ?? []) {
          image.loading = 'eager';
        }
      }
    };
    const deferGallery =
      gallery && matchMedia('(max-width: 768px)').matches && window.IntersectionObserver;
    const observer = deferGallery
      ? new IntersectionObserver(
          ([entry], view) => {
            if (!entry.isIntersecting) return;
            view.disconnect();
            warmGallery();
          },
          { rootMargin: '2200px 0px' }
        )
      : null;
    if (gallery && observer) observer.observe(gallery);

    // Keep native picture selection so phones only warm the matching phone image.
    const cancel = scheduleAfterLoadIdle(() => {
      if (!observer) warmGallery();
      const light = document.documentElement.classList.contains('light');
      const other = light ? 'dark' : 'light';
      for (const image of root.querySelectorAll<HTMLImageElement>(
        `picture[data-theme="${other}"] > img, img[data-theme="${other}"]`
      )) {
        if (gallery?.contains(image)) continue;
        image.fetchPriority = 'low';
        image.loading = 'eager';
      }
      if (matchMedia('(min-width: 1024px)').matches) {
        const handset = new Image();
        handset.fetchPriority = 'low';
        handset.src = `/landing/handset-${language}${light ? '' : '-light'}.webp`;
      }
    });
    return () => {
      observer?.disconnect();
      cancel();
    };
  }, [language]);

  return (
    <div
      ref={home}
      className="site-frame landing-home"
      data-locale={locale}
      data-memphis={memphis ? true : undefined}
    >
      {memphis && <style>{memphis.styles}</style>}
      <SiteAnchor className="landing-skip" href="#main-content">
        {t.skipToContent}
      </SiteAnchor>
      <SiteNav locale={locale} />
      <OptionalEnhancement>
        <LandingPromoBanner locale={locale} />
      </OptionalEnhancement>
      <main id="main-content">
        <section className="landing-hero">
          <div className="landing-hero__backdrop" aria-hidden="true">
            <div className="landing-hero__water">{!memphis && <LightRibbon hero />}</div>
          </div>
          <div className="landing-hero__intro">
            <h1 className="landing-hero__title">
              {t.title[0]} <br />
              {t.title[1]}
            </h1>
            <p className="landing-hero__lead">
              {Array.isArray(t.lead)
                ? t.lead.map((phrase) => <span key={phrase}>{phrase}</span>)
                : t.lead}
            </p>
            <LandingDownloads locale={locale} hero />
          </div>
          {memphis ? (
            <memphis.MemphisChat language={language} />
          ) : (
            <Workspace language={language} copy={t} />
          )}
        </section>
        <div className="landing-story">
          <section className="landing-agents">
            <h2>{t.agents}</h2>
            <ul>
              {LANDING_AGENTS.map((agent) => (
                <li key={agent.id}>
                  <AgentMark agent={agent} />
                  {agent.name}
                </li>
              ))}
              <li>
                <SiteAnchor href={localizeSitePath('/docs/ai-providers', locale)}>
                  <Plus aria-hidden="true" className="landing-agent-mark" />
                  {t.acp}
                </SiteAnchor>
              </li>
            </ul>
          </section>
          <Feature
            memphis={memphis}
            copy={t.devices}
            command={
              <div className="landing-terminal">
                <CopyCommand
                  label={t.copyCommand}
                  confirmation={t.copied}
                  command={`curl -fsSL ${import.meta.env.LODY_INSTALL_URL} | sh`}
                />
              </div>
            }
          >
            <ThemedCapture
              className="landing-capture"
              base={`/landing/workflow/machines-${language}`}
              width={309}
              height={273}
              alt={t.devices.alt}
            />
          </Feature>
          <Feature copy={t.delegation}>
            <Dispatch locale={locale} />
          </Feature>
          <MobileApp memphis={memphis} copy={t} language={language} />
          <FeatureExplorer
            memphis={memphis}
            copy={t.workflow}
            language={language}
            diagrams={{
              worktrees: <BranchDiagram />,
              roles: <RoleDiagram />,
              checks: <ChecksDiagram />,
            }}
          />
          <Community locale={locale} />
        </div>
        <section className="landing-close" id="get-started">
          <ClosingJellyfish memphis={memphis} onSwitch={toggleMemphis} footerMark={footerMark} />
          <h2>{t.close}</h2>
          <LandingDownloads locale={locale} />
        </section>
      </main>
      <SiteFooter locale={locale} markRef={footerMark} />
    </div>
  );
}
