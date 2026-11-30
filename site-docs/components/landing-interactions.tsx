'use client';

import { useEffect } from 'react';

/** Pricing page effects: marketing palette on <html> plus `.scroll-reveal` entrances. */

export function LandingEffects() {
  useEffect(() => {
    const root = document.documentElement;
    root.classList.add('lody-landing');

    const cleanupScrollReveal = installLandingScrollRevealEffect();

    return () => {
      cleanupScrollReveal();
      root.classList.remove('lody-landing');
    };
  }, []);

  return null;
}

function installLandingScrollRevealEffect() {
  const targets = Array.from(document.querySelectorAll<HTMLElement>('.landing .scroll-reveal'));
  if (targets.length === 0) return () => undefined;

  document.documentElement.classList.add('lody-scroll-reveal');
  for (const target of targets) target.classList.remove('is-inview');

  const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  if (prefersReducedMotion.matches) {
    for (const target of targets) target.classList.add('is-inview');
    return () => {
      document.documentElement.classList.remove('lody-scroll-reveal');
    };
  }

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const target = entry.target;
        if (!(target instanceof HTMLElement)) continue;

        const isVisibleEnough = entry.isIntersecting && entry.intersectionRatio >= 0.25;
        const isGoneEnough = !entry.isIntersecting || entry.intersectionRatio <= 0.1;

        window.requestAnimationFrame(() => {
          if (isVisibleEnough) {
            target.classList.add('is-inview');
            return;
          }

          if (isGoneEnough) target.classList.remove('is-inview');
        });
      }
    },
    {
      rootMargin: '0px 0px -10% 0px',
      threshold: [0, 0.1, 0.25],
    }
  );

  const rafId = window.requestAnimationFrame(() => {
    for (const target of targets) observer.observe(target);
  });

  return () => {
    window.cancelAnimationFrame(rafId);
    observer.disconnect();
    document.documentElement.classList.remove('lody-scroll-reveal');
  };
}
