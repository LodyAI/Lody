'use client';

/**
 * The landing's first scene: the headline and download actions over one
 * screenshot of the app, with the ASCII jellyfish behind the window (its bell
 * above the top edge, tentacles out of both sides).
 *
 * On wide screens with motion allowed, scrolling is the camera. The window grows
 * from its resting size until it fills the screen while the jellyfish sinks
 * behind it, then the pinned window pans across three areas of the screenshot
 * and pulls back out. Only transforms, opacity and a clip path change, and only
 * while the stage is on screen. Without script, on small screens or under
 * reduced motion the stage is the resting layout in ordinary flow.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  SHOWCASE_ASPECT,
  SHOWCASE_THEMES,
  SHOWCASE_WIDTHS,
  showcaseSrcSet,
} from '@site/lib/landing-showcase';
import { AsciiJellyfish, AsciiJellyfishDots, type AsciiMarkPlacement } from './ascii-jellyfish';
import type { LandingLocale } from './landing';
import type { LandingCopy } from './landing-copy';
import { LandingHeroDownload } from './landing-hero-download';
import { OptionalEnhancement } from './optional-enhancement';

/** Grown, the window is nearly as wide as the screen; 2400 px serves it sharply. */
const SHOWCASE_SIZES = '(min-width: 900px) 96vw, 92vw';

const IMMERSIVE_QUERY =
  '(min-width: 900px) and (min-height: 560px) and (prefers-reduced-motion: no-preference)';

/** Three copies of the mark share the canvas: one bell above, two sets of tentacles aside. */
const SEA_MARKS: readonly AsciiMarkPlacement[] = [
  { x: 0.5, y: 0.6, height: 1.15, rotate: -20 },
  { x: 0.23, y: 0.6, height: 1, rotate: 64 },
  { x: 0.77, y: 0.66, height: 1, rotate: -58, flip: true },
];

/** Where the camera rests for each legend item: a point of the screenshot and a zoom. */
const CAMERA_STOPS = [
  { x: 0.105, y: 0.42, zoom: 1.9 },
  { x: 0.35, y: 0.3, zoom: 2 },
  { x: 0.745, y: 0.44, zoom: 1.5 },
] as const;

/** Share of each leg spent travelling; the rest of the leg holds on the stop. */
const TRAVEL_SHARE = 0.62;

type Camera = { x: number; y: number; zoom: number };
const WIDE: Camera = { x: 0.5, y: 0.5, zoom: 1 };
/** The first leg holds on the whole window before the camera moves in. */
const CAMERA_PATH: readonly Camera[] = [WIDE, WIDE, ...CAMERA_STOPS, WIDE];
const FIRST_STOP = 2;

function clamp01(value: number) {
  return Math.min(1, Math.max(0, value));
}

function ease(value: number) {
  const t = clamp01(value);
  return t * t * (3 - 2 * t);
}

/** Camera along the pinned track: 0 is the whole window, then each stop, then back out. */
function cameraAt(progress: number): Camera & { stop: number } {
  const legs = CAMERA_PATH.length - 1;
  const position = clamp01(progress) * legs;
  const leg = Math.min(legs - 1, Math.floor(position));
  const from = CAMERA_PATH[leg]!;
  const to = CAMERA_PATH[leg + 1]!;
  const t = ease((position - leg) / TRAVEL_SHARE);
  const nearest = t > 0.5 ? leg + 1 : leg;
  return {
    x: from.x + (to.x - from.x) * t,
    y: from.y + (to.y - from.y) * t,
    zoom: from.zoom + (to.zoom - from.zoom) * t,
    stop:
      nearest >= FIRST_STOP && nearest < FIRST_STOP + CAMERA_STOPS.length
        ? nearest - FIRST_STOP
        : -1,
  };
}

/** Scroll progress at which the camera has settled on a stop. */
function stopProgress(index: number) {
  return (
    (index + FIRST_STOP - 1 + TRAVEL_SHARE + (1 - TRAVEL_SHARE) / 2) / (CAMERA_PATH.length - 1)
  );
}

export function LandingHeroScene({
  locale,
  hero,
  stage,
}: {
  locale: LandingLocale;
  hero: LandingCopy['hero'];
  stage: LandingCopy['stage'];
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const [immersive, setImmersive] = useState(false);
  const [activeStop, setActiveStop] = useState(-1);

  useEffect(() => {
    const track = stageRef.current;
    if (!track) return undefined;
    const query = window.matchMedia(IMMERSIVE_QUERY);
    let frame = 0;
    let enabled = false;
    let lastStop = -1;

    const apply = () => {
      frame = 0;
      if (!enabled) return;
      const rect = track.getBoundingClientRect();
      const viewport = window.innerHeight;
      if (rect.bottom < 0 || rect.top > viewport * 2) return;
      // Rise: from the page top until the stage reaches the top of the screen.
      const restTop = rect.top + window.scrollY;
      const rise = ease(restTop > 0 ? 1 - rect.top / restTop : 1);
      const rest = Number.parseFloat(getComputedStyle(track).getPropertyValue('--stage-rest'));
      const scale = rest + (1 - rest) * rise;
      // Tour: the pinned distance after that.
      const travel = Math.max(1, rect.height - viewport);
      const camera = cameraAt(-rect.top / travel);
      const offsetX = Math.min(0, Math.max(1 - camera.zoom, 0.5 - camera.x * camera.zoom));
      const offsetY = Math.min(0, Math.max(1 - camera.zoom, 0.5 - camera.y * camera.zoom));

      const style = track.style;
      style.setProperty('--stage-rise', rise.toFixed(4));
      style.setProperty('--stage-plate', ease((rise - 0.2) / 0.8).toFixed(4));
      style.setProperty('--stage-scale', scale.toFixed(4));
      style.setProperty('--stage-cam-x', (offsetX * 100).toFixed(3));
      style.setProperty('--stage-cam-y', (offsetY * 100).toFixed(3));
      style.setProperty('--stage-cam-z', camera.zoom.toFixed(4));
      if (camera.stop !== lastStop) {
        lastStop = camera.stop;
        setActiveStop(camera.stop);
      }
    };

    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(apply);
    };

    const sync = () => {
      enabled = query.matches;
      setImmersive(enabled);
      if (enabled) {
        track.dataset.immersive = 'true';
        schedule();
        return;
      }
      delete track.dataset.immersive;
      for (const name of ['rise', 'plate', 'scale', 'cam-x', 'cam-y', 'cam-z']) {
        track.style.removeProperty(`--stage-${name}`);
      }
      lastStop = -1;
      setActiveStop(-1);
    };

    sync();
    query.addEventListener('change', sync);
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      query.removeEventListener('change', sync);
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
    };
  }, []);

  const goToStop = useCallback((index: number) => {
    const track = stageRef.current;
    if (!track) return;
    const rect = track.getBoundingClientRect();
    const travel = rect.height - window.innerHeight;
    window.scrollTo({
      top: rect.top + window.scrollY + travel * stopProgress(index),
      behavior: 'smooth',
    });
  }, []);

  return (
    <section className="home-hero" aria-labelledby="home-hero-title" data-ascii-pointer-root="">
      <div className="home-shell home-hero__copy">
        <h1 className="home-hero__title" id="home-hero-title">
          {hero.prefix}
          {hero.suffix ? (
            <>
              <br />
              <span className="home-hero__title-muted">{hero.suffix}</span>
            </>
          ) : null}
        </h1>
        <LandingHeroDownload
          copy={{
            secondary: hero.secondary,
            secondaryHref: hero.secondaryHref,
            secondaryExternal: hero.secondaryExternal,
            labels: hero.labels,
            otherDownloads: hero.otherDownloads,
            otherDownloadsHref: hero.otherDownloadsHref,
          }}
        />
      </div>

      <div className="home-stage" ref={stageRef}>
        <div className="home-stage__pin">
          <div className="home-stage__plate" aria-hidden="true" />
          <div className="home-stage__sea" data-inview="">
            <OptionalEnhancement
              fallback={
                <div className="ascii-jellyfish" aria-hidden="true">
                  <AsciiJellyfishDots placements={SEA_MARKS} />
                </div>
              }
            >
              <AsciiJellyfish placements={SEA_MARKS} />
            </OptionalEnhancement>
          </div>

          <div className="home-stage__window">
            <div className="home-stage__frame">
              <div className="home-stage__viewport">
                <div className="home-stage__camera">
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
                        alt={stage.alt}
                        loading="lazy"
                        decoding="async"
                      />
                    </picture>
                  ))}
                </div>
              </div>
            </div>
          </div>

          <ol className="home-stage__legend">
            {stage.legend.map((label, index) => (
              <li key={label}>
                {immersive ? (
                  <button
                    type="button"
                    className="home-stage__stop"
                    aria-current={activeStop === index ? 'true' : undefined}
                    onClick={() => goToStop(index)}
                  >
                    {label}
                  </button>
                ) : (
                  <span className="home-stage__stop">{label}</span>
                )}
              </li>
            ))}
          </ol>
        </div>
      </div>
    </section>
  );
}
