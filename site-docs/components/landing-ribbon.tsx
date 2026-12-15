import { useEffect, useRef } from 'react';
import { scheduleAfterLoadIdle } from '@site/lib/after-first-paint';

export function LightRibbon({ hero = false }: { hero?: boolean }) {
  const ribbon = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const host = ribbon.current;
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean } })
      .connection;
    if (
      !hero ||
      !host ||
      connection?.saveData ||
      !window.WebGL2RenderingContext ||
      matchMedia('(prefers-reduced-motion: reduce)').matches
    )
      return;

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
          loading={hero ? 'eager' : 'lazy'}
          fetchPriority={hero ? 'high' : 'low'}
          decoding="async"
        />
      </picture>
    </span>
  );
}
