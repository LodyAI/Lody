import { useEffect, useRef } from 'react';
import { scheduleAfterLoadIdle } from '@site/lib/after-first-paint';
import { canAnimateWebGL, isDataSaverEnabled } from '@site/lib/site-effects';

// Subpages use only a translucent CSS light.
function animateGlint(host: HTMLElement) {
  const light = host.querySelector<HTMLElement>('.site-water-glint');
  if (!light?.animate || isDataSaverEnabled()) return;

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
    let cancelled = false;
    let dispose: (() => void) | undefined;
    const cancel = scheduleAfterLoadIdle(() => {
      if (!canAnimateWebGL()) return;
      void import('./landing-light')
        .then(({ mountLight }) => {
          if (!cancelled && canAnimateWebGL()) dispose = mountLight(host);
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
      {!hero && <span className="site-water-glint" />}
    </span>
  );
}
