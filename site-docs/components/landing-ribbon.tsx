import { useEffect, useRef } from 'react';
import { scheduleAfterLoadIdle } from '@site/lib/after-first-paint';
import { canUseRichEffects } from '@site/lib/site-effects';

// Lightweight motion for subpage headers.
function moveWater(host: HTMLElement) {
  const surface = host.querySelector('picture');
  const light = host.querySelector<HTMLElement>('.site-water-glint');
  if (!surface || !light || !host.animate) return;
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const { connection, deviceMemory } = navigator as Navigator & {
    connection?: { saveData?: boolean };
    deviceMemory?: number;
  };
  if (
    connection?.saveData ||
    (deviceMemory && deviceMemory <= 4) ||
    navigator.hardwareConcurrency <= 4
  )
    return;
  const touch = matchMedia('(any-pointer: coarse), (hover: none)').matches;
  let visible = false;
  let played = false;
  let animations: Animation[] = [];
  function stop() {
    for (const animation of animations) animation.cancel();
    animations = [];
  }
  function sync() {
    if (!visible || document.hidden || motion.matches) {
      stop();
      return;
    }
    if (animations.length || (touch && played)) return;
    played = true;
    const duration = touch ? 6200 : 16000;
    const options = { duration, iterations: touch ? 1 : Infinity, easing: 'ease-in-out' };
    animations = [
      surface!.animate(
        [
          { transform: 'scale(1)' },
          { transform: 'scale(1.085,1.12) translate(-1.6%,-1.1%)' },
          { transform: 'scale(1)' },
        ],
        options
      ),
      light!.animate(
        [
          { transform: 'translateX(0%)', opacity: 0.12 },
          { transform: 'translateX(8%)', opacity: 0.65 },
          { transform: 'translateX(0%)', opacity: 0.12 },
        ],
        { ...options, duration: touch ? duration : 11000 }
      ),
    ];
    if (!touch) for (const animation of animations) animation.startTime = 0;
  }
  const observer = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    sync();
  });
  observer.observe(host);
  document.addEventListener('visibilitychange', sync);
  motion.addEventListener('change', sync);
  return () => {
    stop();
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
    if (!hero) return moveWater(host);
    if (!canUseRichEffects()) return;

    let cancelled = false;
    let dispose: (() => void) | undefined;
    const cancel = scheduleAfterLoadIdle(() => {
      void import('./landing-light')
        .then(({ mountLight }) => {
          if (!cancelled) dispose = mountLight(host);
        })
        .catch(() => {
          // The poster also covers a failed chunk load or blocked graphics context.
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
      {!hero && <span className="site-water-glint" />}
    </span>
  );
}
