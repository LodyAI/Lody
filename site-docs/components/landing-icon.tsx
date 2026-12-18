import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

const variants = ['01', '02', '03', '04'].map((id) => '/landing/acid-' + id + '.png');

function SignalBreak() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const w = (canvas.width = window.innerWidth);
    const h = (canvas.height = window.innerHeight);
    const glyphs = '01#%/<>{}?!Δ░▒▓█アヲテロ';
    const colors = ['#52fff1', '#ff49c9', '#c4ff47', '#958aff'];
    function draw() {
      if (!ctx) return;
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = '#06051d44';
      ctx.fillRect(0, 0, w, h);
      for (let y = 0; y < h; y += 4) ctx.fillRect(0, y, w, 1);
      for (let i = 0; i < 14; i++) {
        const y = Math.floor(Math.random() * h);
        const x = Math.random() * w - w * 0.12;
        const color = colors[i % colors.length];
        ctx.fillStyle = color + '38';
        ctx.fillRect(0, y, w, Math.random() ** 3 * 38);
        ctx.fillStyle = color;
        ctx.fillRect(x, y, w * Math.random() * 0.45, 1);
        if (i % 2) continue;
        const code = Array.from(
          { length: 24 },
          () => glyphs[Math.floor(Math.random() * glyphs.length)]
        ).join('');
        ctx.font = (i % 4 ? 13 : 18) + 'px monospace';
        ctx.fillText(code, x - 3, y - 2);
        ctx.fillStyle = '#ffffffbb';
        ctx.fillText(code, x, y - 3);
      }
    }
    draw();
    const timer = window.setInterval(draw, 72);
    return () => clearInterval(timer);
  }, []);
  return createPortal(
    <canvas ref={ref} className="signal-break" aria-hidden="true" />,
    document.body
  );
}

export function useLandingEgg(onSwitch: () => void) {
  const trigger = useRef<'icon' | 'jellyfish' | null>(null);
  const taps = useRef({
    icon: { count: 0, last: 0 },
    jellyfish: { count: 0, last: 0 },
  });
  const [sheen, setSheen] = useState(0);
  const [ready, setReady] = useState(false);
  const [phase, setPhase] = useState<'idle' | number>('idle');

  const tap = useCallback((target: 'icon' | 'jellyfish') => {
    if (target === 'icon' && !taps.current.icon.count && !trigger.current) {
      // Start loading the optional theme on the first tap, before the switch.
      void import('./landing-memphis').catch(() => {});
    }
    if (target === 'icon') setSheen((id) => id + 1);
    setReady(true);
    // Ignore extra taps during the transition, including ones on the other jellyfish.
    if (trigger.current) return;
    const now = performance.now();
    const streak = taps.current[target];
    streak.count = now - streak.last <= 1200 ? streak.count + 1 : 1;
    streak.last = now;
    if (streak.count < 3) return;
    taps.current.icon.count = taps.current.jellyfish.count = 0;
    trigger.current = target;
    setPhase(0);
  }, []);

  useEffect(() => {
    if (phase === 'idle') return;
    const timer = window.setTimeout(
      () => {
        if (phase + 1 < variants.length) {
          setPhase(phase + 1);
          return;
        }
        if (trigger.current === 'icon') onSwitch();
        trigger.current = null;
        setPhase('idle');
      },
      trigger.current === 'icon' ? 120 : 210
    );
    return () => clearTimeout(timer);
  }, [phase, onSwitch]);

  const icon = (
    <button
      type="button"
      className="landing-icon"
      aria-label="Lody"
      onClick={(event) => {
        tap('icon');
        if (phase !== 'idle' || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        // Animate only the artwork so repeated taps always hit the same button.
        const mark = event.currentTarget.querySelector('img');
        mark?.getAnimations().forEach((animation) => animation.cancel());
        mark?.animate(
          [
            {
              transform: 'translate(-4px, 1px) skewX(-10deg) scale(.94)',
              filter: 'drop-shadow(7px 0 cyan)',
            },
            {
              transform: 'translate(4px, -2px) skewX(8deg)',
              filter: 'drop-shadow(-6px 0 #ff22ac)',
            },
            { transform: 'translateX(-2px) scale(1.08)', filter: 'drop-shadow(3px 0 #befc36)' },
            { transform: 'translateX(1px)', filter: 'none' },
            { transform: 'none', filter: 'none' },
          ],
          { duration: 190, easing: 'steps(5, end)' }
        );
      }}
      data-phase={phase}
    >
      <img
        src="/landing/icon-transparent.png"
        alt=""
        width={76}
        height={76}
        loading="lazy"
        fetchPriority="low"
        hidden={typeof phase === 'number'}
      />
      {ready && variants.map((src, i) => <img key={src} src={src} alt="" hidden={phase !== i} />)}
      {sheen > 0 && (
        <span
          key={sheen}
          className="landing-icon-sheen"
          aria-hidden="true"
          onAnimationEnd={() => setSheen(0)}
        />
      )}
      {phase !== 'idle' && !matchMedia('(prefers-reduced-motion: reduce)').matches && (
        <SignalBreak />
      )}
    </button>
  );
  return { icon, tap };
}
