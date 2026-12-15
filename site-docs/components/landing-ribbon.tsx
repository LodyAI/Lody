import { useEffect, useRef } from 'react';
import { scheduleAfterLoadIdle } from '@site/lib/after-first-paint';
import { canUseRichEffects } from '@site/lib/site-effects';

export function LightRibbon({ hero = false, eager = hero }: { hero?: boolean; eager?: boolean }) {
  const ribbon = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const host = ribbon.current;
    if (!hero || !host || !canUseRichEffects()) return;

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
          loading={eager ? 'eager' : 'lazy'}
          fetchPriority={eager ? 'high' : 'auto'}
          decoding="async"
        />
      </picture>
    </span>
  );
}
