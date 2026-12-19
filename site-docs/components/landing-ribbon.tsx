import { useEffect, useRef } from 'react';
import { scheduleAfterLoadIdle } from '@site/lib/after-first-paint';
import { canAnimateWater } from '@site/lib/site-effects';

// Subpages keep the water still. Only the translucent light moves.
function animateGlint(host: HTMLElement) {
  const light = host.querySelector<HTMLElement>('.site-water-glint');
  if (!light?.animate) return;
  const { connection, deviceMemory } = navigator as Navigator & {
    connection?: { saveData?: boolean; effectiveType?: string };
    deviceMemory?: number;
  };
  if (
    connection?.saveData ||
    connection?.effectiveType?.includes('2g') ||
    (deviceMemory && deviceMemory <= 4) ||
    navigator.hardwareConcurrency <= 4
  )
    return;

  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const touch = matchMedia('(any-pointer: coarse), (hover: none)').matches;
  let visible = false;
  let animation: Animation | undefined;
  const sync = () => {
    if (!visible || document.hidden || motion.matches) {
      animation?.pause();
      return;
    }
    if (animation) {
      if (animation.playState === 'paused') animation.play();
      return;
    }
    animation = light.animate(
      [
        { transform: 'translateX(0%)', opacity: 0.12 },
        { transform: 'translateX(8%)', opacity: 0.65 },
        { transform: 'translateX(0%)', opacity: 0.12 },
      ],
      { duration: touch ? 6200 : 11000, iterations: touch ? 1 : Infinity, easing: 'ease-in-out' }
    );
  };
  const observer = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    sync();
  });
  observer.observe(host);
  document.addEventListener('visibilitychange', sync);
  motion.addEventListener('change', sync);
  return () => {
    animation?.cancel();
    observer.disconnect();
    document.removeEventListener('visibilitychange', sync);
    motion.removeEventListener('change', sync);
  };
}

export function LightRibbon({ hero = false }: { hero?: boolean }) {
  const ribbon = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const host = ribbon.current;
    if (!host) return;
    if (!hero) return animateGlint(host);
    if (!canAnimateWater()) return;

    let cancelled = false;
    let dispose: (() => void) | undefined;
    const cancel = scheduleAfterLoadIdle(() => {
      void import('./landing-light')
        .then(({ mountLight }) => {
          if (!cancelled) dispose = mountLight(host);
        })
        .catch(() => {
          // The CSS light remains if the renderer cannot load or start.
        });
    });
    return () => {
      cancelled = true;
      cancel();
      dispose?.();
    };
  }, [hero]);

  return (
    <span ref={ribbon} className="landing-ribbon" aria-hidden="true">
      {!hero && (
        <>
          <picture>
            <source type="image/avif" srcSet="/landing/current.avif" />
            <img
              src="/landing/current.webp"
              alt=""
              width={1920}
              height={880}
              loading="eager"
              fetchPriority="high"
              decoding="async"
            />
          </picture>
          <span className="site-water-glint" />
        </>
      )}
    </span>
  );
}
