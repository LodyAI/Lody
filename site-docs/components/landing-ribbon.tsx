import { useEffect, useRef } from 'react';
import { scheduleAfterLoadIdle } from '@site/lib/after-first-paint';
import { canUseRichEffects } from '@site/lib/site-effects';

// On touch screens only the homepage loops. Animate the poster without WebGL.
function moveWater(host: HTMLElement, hero = false) {
  const surface = host.querySelector('picture');
  const reflection = host.querySelector<HTMLElement>('.landing-hero__reflection');
  const controls = hero ? host.closest('.landing-hero') : null;
  const speed = controls?.querySelector<HTMLInputElement>('#water-speed');
  const light = host.querySelector<HTMLElement>('.site-water-glint');
  if (!surface || !host.animate) return;
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const { connection, deviceMemory } = navigator as Navigator & {
    connection?: { saveData?: boolean; effectiveType?: string };
    deviceMemory?: number;
  };
  const cores = navigator.hardwareConcurrency;
  const limit = hero ? 2 : 4;
  if (
    connection?.saveData ||
    connection?.effectiveType?.includes('2g') ||
    (deviceMemory && deviceMemory <= limit) ||
    cores <= limit
  )
    return;
  const touch = matchMedia('(any-pointer: coarse), (hover: none)').matches;
  if (hero && !touch) return;
  const once = touch && !hero;
  let visible = false;
  let played = false;
  let animations: Animation[] = [];
  function stop() {
    for (const animation of animations) animation.cancel();
    animations = [];
  }
  function updateSpeed() {
    if (speed) for (const animation of animations) animation.playbackRate = speed.valueAsNumber;
  }
  function sync() {
    if (!visible || document.hidden || motion.matches) {
      stop();
      return;
    }
    if (animations.length || (once && played)) return;
    played = true;
    const duration = hero ? 10800 : once ? 6200 : 16000;
    const options = { duration, iterations: once ? 1 : Infinity, easing: 'ease-in-out' };
    animations = [
      surface!.animate(
        hero
          ? [
              { transform: 'scale(1.06, 1.04)', easing: 'ease-in-out' },
              { transform: 'scale(1.15, 1.16) translate(-4%, -2%)', easing: 'ease-in-out' },
              { transform: 'scale(1.1, 1.09) translate(3%, -4%)', easing: 'ease-in-out' },
              { transform: 'scale(1.06, 1.04)', easing: 'ease-in-out' },
            ]
          : [
              { transform: 'scale(1)' },
              { transform: 'scale(1.085,1.12) translate(-1.6%,-1.1%)' },
              { transform: 'scale(1)' },
            ],
        hero ? { ...options, easing: 'linear' } : options
      ),
    ];
    if (reflection && cores > 4 && (!deviceMemory || deviceMemory > 4))
      animations.push(
        reflection.animate(
          [
            { transform: 'scale(1.12) translate(-4%, -4%)', opacity: 0.1 },
            { transform: 'scale(1.22, 1.09) translate(6%, 0)', opacity: 0.32 },
          ],
          { ...options, duration: 3800, direction: 'alternate' }
        )
      );
    updateSpeed();
    if (light)
      animations.push(
        light.animate(
          [
            { transform: 'translateX(0%)', opacity: 0.12 },
            { transform: 'translateX(8%)', opacity: 0.65 },
            { transform: 'translateX(0%)', opacity: 0.12 },
          ],
          { ...options, duration: touch ? duration : 11000 }
        )
      );
    if (!touch) for (const animation of animations) animation.startTime = 0;
  }
  const observer = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    sync();
  });
  observer.observe(host);
  controls?.addEventListener('waterchange', updateSpeed);
  document.addEventListener('visibilitychange', sync);
  motion.addEventListener('change', sync);
  return () => {
    stop();
    observer.disconnect();
    controls?.removeEventListener('waterchange', updateSpeed);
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
    if (!canUseRichEffects()) return moveWater(host, true);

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
        {hero && <source media="(max-width: 768px)" srcSet="/landing/ripples.webp" />}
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
      <span className={hero ? 'landing-hero__reflection' : 'site-water-glint'} />
    </span>
  );
}
