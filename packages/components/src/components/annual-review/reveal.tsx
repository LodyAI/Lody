import { useEffect, useRef, useState, type ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { after } from './after-film-styles';

/** Brings its content in once, the first time it is scrolled to. */
export function Reveal({
  children,
  delayed = false,
  focus = false,
}: {
  readonly children: ReactNode;
  readonly delayed?: boolean;
  /** Come into focus instead of rising. */
  readonly focus?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState(() => typeof IntersectionObserver !== 'function');
  useEffect(() => {
    if (seen || !ref.current) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
      },
      { threshold: 0.1 }
    );
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [seen]);
  return (
    <div
      ref={ref}
      {...stylex.props(
        after.reveal,
        delayed && after.delayed,
        !seen && (focus ? after.outOfFocus : after.waiting)
      )}
    >
      {children}
    </div>
  );
}
