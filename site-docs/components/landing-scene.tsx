'use client';

/**
 * A landing section as a scene: one title over one visual, with scroll position
 * exposed to CSS so each scene can scale, spread or widen as it arrives.
 *
 * `useScrollScenes` writes two custom properties on every on-screen
 * `[data-scene]` element: `--enter` runs 0 → 1 from the moment the scene's top
 * reaches the bottom of the screen until its visual is centred, and `--pass`
 * runs -1 → 1 as the scene crosses the screen. The stylesheet's defaults are the
 * arrived state (`--enter: 1`, `--pass: 0`), which is what no-script visitors,
 * small screens and reduced motion get. Scenes animate transforms, opacity and
 * clip paths only.
 */

import { useEffect, type ReactNode, type RefObject } from 'react';
import { LandingSectionHead } from './landing-section-head';

const SCENE_QUERY = '(min-width: 761px) and (prefers-reduced-motion: no-preference)';

export function useScrollScenes(rootRef: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof IntersectionObserver === 'undefined') return undefined;
    const query = window.matchMedia(SCENE_QUERY);
    const scenes = Array.from(root.querySelectorAll<HTMLElement>('[data-scene]'));
    const onScreen = new Set<HTMLElement>();
    let frame = 0;

    const apply = () => {
      frame = 0;
      if (!query.matches) return;
      const viewport = window.innerHeight;
      for (const scene of onScreen) {
        const rect = scene.getBoundingClientRect();
        const anchor = scene.querySelector<HTMLElement>('[data-scene-anchor]') ?? scene;
        const anchorRect = anchor === scene ? rect : anchor.getBoundingClientRect();
        const centre = anchorRect.top + anchorRect.height / 2;
        // Arrived once the visual's centre has risen to 60% of the screen height.
        const distance = viewport * 0.4 + (centre - rect.top);
        const enter = Math.min(1, Math.max(0, (viewport - rect.top) / distance));
        const pass = Math.min(1, Math.max(-1, (viewport / 2 - centre) / viewport));
        scene.style.setProperty('--enter', enter.toFixed(4));
        scene.style.setProperty('--pass', pass.toFixed(4));
      }
    };

    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(apply);
    };

    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const scene = entry.target as HTMLElement;
        if (entry.isIntersecting) onScreen.add(scene);
        else onScreen.delete(scene);
      }
      schedule();
    });

    const sync = () => {
      if (query.matches) {
        schedule();
        return;
      }
      for (const scene of scenes) {
        scene.style.removeProperty('--enter');
        scene.style.removeProperty('--pass');
      }
    };

    for (const scene of scenes) observer.observe(scene);
    query.addEventListener('change', sync);
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
      query.removeEventListener('change', sync);
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      sync();
    };
  }, [rootRef]);
}

export function LandingScene({
  name,
  className,
  title,
  titleId,
  docsLink,
  plate = 'none',
  children,
  after,
}: {
  /** Names the scene's modifier class, `home-scene--<name>`. */
  name: string;
  className?: string;
  title: string;
  titleId: string;
  docsLink?: { href: string; label: string };
  /** The surface behind the visual: none, a rounded panel, or a band that widens to the screen. */
  plate?: 'none' | 'panel' | 'bleed';
  children: ReactNode;
  /** Content below the visual that takes no part in the scene's motion. */
  after?: ReactNode;
}) {
  return (
    <section
      className={`home-section home-scene home-scene--${name}${className ? ` ${className}` : ''}`}
      aria-labelledby={titleId}
      data-scene=""
    >
      <div className="home-shell">
        <LandingSectionHead title={title} titleId={titleId} docsLink={docsLink} />
        <div className="home-scene__stage" data-scene-anchor="">
          {plate === 'none' ? null : (
            <div className={`home-scene__plate home-scene__plate--${plate}`} aria-hidden="true" />
          )}
          <div className="home-scene__visual">{children}</div>
        </div>
        {after}
      </div>
    </section>
  );
}
