import { useEffect, useLayoutEffect, useRef } from 'react';
import { canUseRichEffects } from '@site/lib/site-effects';
import { bindWaterControls } from '@site/lib/water-controls';
import grid from './landing-working-grid.json';

// The positions and two layer timings come from the same Storybook render as the workspace.
function RunningSessions() {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = host.current;
    if (!root || !canUseRichEffects() || !Element.prototype.animate) return;
    const visible = new Set<Element>();
    const active = new Map<Element, Animation[]>();
    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    function stop(mark: Element) {
      active.get(mark)?.forEach((animation) => animation.cancel());
      active.delete(mark);
    }
    function refresh(mark: Element) {
      stop(mark);
      if (document.hidden || motion.matches || !visible.has(mark)) return;
      const { loops } = document.documentElement.classList.contains('light')
        ? grid.light
        : grid.dark;
      const { delays } = grid.marks[Number(mark.getAttribute('data-row'))];
      const animations: Animation[] = [];
      Array.from(mark.children).forEach((tile, i) => {
        [tile, tile.firstElementChild!].forEach((layer, index) => {
          const { frames, duration } = loops[index];
          const animation = layer.animate(frames, {
            duration,
            delay: delays[i][index],
            iterations: Infinity,
          });
          animation.startTime = 0;
          animations.push(animation);
        });
      });
      active.set(mark, animations);
    }
    const sync = () => visible.forEach(refresh);
    const view = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) visible.add(entry.target);
        else visible.delete(entry.target);
        refresh(entry.target);
      }
    });
    for (const mark of root.children) view.observe(mark);
    const theme = new MutationObserver(sync);
    theme.observe(document.documentElement, { attributeFilter: ['class'] });
    motion.addEventListener('change', sync);
    document.addEventListener('visibilitychange', sync);
    return () => {
      view.disconnect();
      theme.disconnect();
      motion.removeEventListener('change', sync);
      document.removeEventListener('visibilitychange', sync);
      visible.forEach(stop);
    };
  }, []);
  return (
    <div className="landing-running" aria-hidden="true" ref={host}>
      {grid.marks.map(({ x, y, w, delays }, row) => (
        <span
          key={y}
          data-row={row}
          style={{ left: x / 13.6 + '%', top: y / 10 + '%', width: w / 13.6 + '%' }}
        >
          {delays.map((_, i) => (
            <span key={i}>
              <span />
            </span>
          ))}
        </span>
      ))}
    </div>
  );
}

export function WaterControls({
  language,
  memphis = false,
}: {
  memphis?: boolean;
  language: 'en' | 'zh' | 'zh-hant';
}) {
  const en = language === 'en';
  const label = en ? 'Ripple speed' : language === 'zh' ? '波纹速度' : '波紋速度';
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    bindWaterControls(root);
    return () => {
      root.oninput = null;
    };
  }, [memphis]);
  return (
    <>
      {!memphis && <RunningSessions />}
      <div className="landing-water" ref={ref}>
        <div className="landing-water__scene" aria-hidden="true">
          {memphis ? <div className="mem-waves" /> : <canvas width="940" height="236" />}
        </div>
        <div className="landing-water__controls">
          <label htmlFor="water-speed">
            {en ? (
              <>
                <span>Ripple </span>speed
              </>
            ) : (
              label
            )}
          </label>
          <input
            id="water-speed"
            type="range"
            min="0"
            max="2"
            step=".05"
            defaultValue={1}
            aria-label={label}
            data-paused={en ? 'Paused' : language === 'zh' ? '暂停' : '暫停'}
            suppressHydrationWarning
          />
          <output htmlFor="water-speed" suppressHydrationWarning>
            1.0×
          </output>
          <label className="landing-water__toggle">
            <input id="water-rays" type="checkbox" role="switch" defaultChecked />
            {en ? 'Light rays' : '光束'}
          </label>
        </div>
      </div>
    </>
  );
}
