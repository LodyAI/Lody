import { useEffect, useRef } from 'react';
import { ArrowUp, GitBranch, Plus, Sparkles, Terminal, Check, Ellipsis } from 'lucide-react';
import { WaterControls } from './landing-water';

export { default as styles } from '../app/landing-memphis.css?raw';
export type MemphisTheme = typeof import('./landing-memphis') | null;

// The illustration sheet has slightly unequal gutters. Keep each scene intact at every size.
const rows = [0, 275, 520, 769, 1024];
const columns = [
  [0, 389, 768, 1148, 1536],
  [0, 389, 768, 1147, 1536],
  [0, 389, 768, 1140, 1536],
  [0, 389, 768, 1131, 1536],
];
export function MemphisScene({ cell }: { cell: number }) {
  const row = Math.floor(cell / 4),
    col = cell % 4;
  const x = columns[row][col],
    y = rows[row];
  return (
    <svg
      aria-hidden="true"
      className="mem-scene"
      viewBox={`${x} ${y} ${columns[row][col + 1] - x} ${rows[row + 1] - y}`}
    >
      <image width="1536" height="1024" href="/landing/memphis-features.webp" />
    </svg>
  );
}

const chat = {
  en: [
    'Ocean motion',
    'Can you make the waves feel more playful?',
    'Try the slider to change the speed.',
    'Looks good. How about on mobile?',
    'The preview is ready on your phone.',
    'Message Lody…',
    'New chat',
  ],
  zh: [
    '水母与海浪',
    '能让海浪看起来更活泼一点吗？',
    '试试拖动滑杆，调整海浪速度。',
    '不错，手机上效果怎么样？',
    '手机预览已经准备好了。',
    '给 Lody 发消息…',
    '新对话',
  ],
  'zh-hant': [
    '水母與海浪',
    '能讓海浪看起來更活潑一點嗎？',
    '試試拖動滑桿，調整海浪速度。',
    '不錯，手機上效果怎麼樣？',
    '手機預覽已經準備好了。',
    '傳訊息給 Lody…',
    '新對話',
  ],
};
export function MemphisChat({
  language,
  phone = false,
}: {
  language: keyof typeof chat;
  phone?: boolean;
}) {
  const [title, prompt, reply, followup, answer, compose, create] = chat[language];
  return (
    <div className={phone ? 'mem-phone' : 'mem-workspace'}>
      <div className="mem-shell">
        <div className="mem-bar">
          <span>● ● ●</span>
          <strong>{title}</strong>
          <Ellipsis />
        </div>
        {!phone && (
          <div className="mem-side">
            <b>
              <Plus />
              {create}
            </b>
            <strong>
              <Terminal /> lody / web
            </strong>
            <span>{title}</span>
            <span>webgl.ts</span>
            <span>water.glsl</span>
            <strong>
              <GitBranch /> lody / ios
            </strong>
            <span>iOS / iPadOS</span>
            <img src="/landing/memphis-mark.svg" alt="" />
          </div>
        )}
        <div className="mem-thread">
          <div className="mem-prompt">{prompt}</div>
          <strong>
            <Sparkles /> Codex
          </strong>
          {phone ? (
            <img src="/landing/memphis-ocean.webp" alt="" />
          ) : (
            <>
              <p>{reply}</p>
              <WaterControls language={language} memphis />
            </>
          )}
          <div className="mem-prompt">{followup}</div>
          <strong>
            <Check /> {answer}
          </strong>
          <div className="mem-compose">
            <Plus />
            {compose}
            <ArrowUp />
          </div>
        </div>
      </div>
    </div>
  );
}

export function MemphisJelly({ onHit }: { onHit: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const el = ref.current;
    const section = el?.parentElement;
    if (!el || !section) return;
    let width = section.clientWidth,
      height = section.clientHeight;
    const size = new ResizeObserver(([entry]) => {
      width = entry.target.clientWidth;
      height = entry.target.clientHeight;
    });
    size.observe(section);
    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    const bell = el.querySelector('g')!;
    const ribbons = el.querySelectorAll('path[data-arm]');
    let frame = 0,
      last = 0,
      t = 0,
      visible = false;
    function draw(now: number) {
      if (!el?.isConnected) return;
      frame = requestAnimationFrame(draw);
      if (now - last < 1000 / 30 - 1) return;
      t += Math.min(now - last, 65) / 1000;
      last = now;
      const beat = t * 2.1;
      const trip = (t + 0.7 - Math.sin(beat) * 0.13) / 16;
      const u = trip % 1,
        dir = Math.floor(trip) % 2 ? -1 : 1;
      const x = dir === 1 ? u : 1 - u;
      const mobile = width < 760;
      const y =
        (mobile ? 27 : 38) - (mobile ? 10 : 15) * Math.sin(u * Math.PI) + 1.4 * Math.sin(t * 1.1);
      el.style.transform = `translate(${width * (x * 1.46 - 0.23)}px,${(height * y) / 100}px) translate(-50%,-50%) scaleX(${dir}) rotate(${53 - 14 * Math.cos(Math.PI * u) + 3 * Math.sin(beat)}deg)`;
      bell.setAttribute(
        'transform',
        `translate(120 92) scale(${1 + 0.075 * Math.cos(beat)} ${1 - 0.065 * Math.cos(beat)}) translate(-120 -92)`
      );
      ribbons.forEach((arm, i) => {
        const start = 82 + i * 38,
          sway = (offset: number) => Math.sin(beat * 0.78 + offset + i * 0.55);
        arm.setAttribute(
          'd',
          `M${start} 94 C${start + 12 * sway(0)} 128 ${start + 20 * sway(-1.6)} 144 ${start + 14 * sway(-2.6)} 168 S${start + 18 * sway(-4)} 207 ${start + 20 * sway(-5)} ${247 - Math.abs(i - 1) * 22}`
        );
      });
    }
    function sync() {
      cancelAnimationFrame(frame);
      if (motion.matches) el?.style.removeProperty('transform');
      else if (visible && !document.hidden) frame = requestAnimationFrame(draw);
    }
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      sync();
    });
    observer.observe(section);
    document.addEventListener('visibilitychange', sync);
    motion.addEventListener('change', sync);
    return () => {
      cancelAnimationFrame(frame);
      size.disconnect();
      observer.disconnect();
      document.removeEventListener('visibilitychange', sync);
      motion.removeEventListener('change', sync);
    };
  }, []);
  return (
    <button
      ref={ref}
      type="button"
      className="mem-swimmer"
      aria-label="Lody"
      onClick={(event) => {
        if (!matchMedia('(prefers-reduced-motion: reduce)').matches)
          event.currentTarget
            .querySelector('svg')
            ?.animate([{ filter: 'hue-rotate(0deg)' }, { filter: 'hue-rotate(360deg)' }], {
              duration: 660,
            });
        onHit();
      }}
    >
      <svg viewBox="0 0 240 265" fill="none" stroke="var(--ink)" strokeWidth="5">
        <defs>
          <pattern
            id="mem-dots"
            width="10"
            height="10"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(25)"
          >
            <circle cx="5" cy="5" r="2" stroke="none" fill="var(--ink)" />
          </pattern>
          <path id="mem-cap" d="M24 96a96 81 0 0 1 192 0C220 140 20 140 24 96Z" />
          <clipPath id="mem-clip">
            <use href="#mem-cap" />
          </clipPath>
        </defs>
        <g>
          <use href="#mem-cap" fill="var(--yellow)" />
          <g clipPath="url(#mem-clip)" stroke="none">
            <path fill="var(--blue)" d="M38 8h119L95 96Z" />
            <path fill="var(--pink)" d="M149 0h90v120H90Z" />
            <circle cx="164" cy="58" r="34" fill="url(#mem-dots)" />
            <path fill="var(--mint)" d="M98 99l125-36v62Z" />
          </g>
          <use href="#mem-cap" />
          <ellipse cx="120" cy="98" rx="85" ry="27" fill="var(--blue)" />
          <ellipse cx="120" cy="98" rx="85" ry="27" fill="url(#mem-dots)" />
        </g>
        {['pink', 'yellow', 'mint'].map((color, i) => (
          <g key={color} strokeWidth="24" strokeLinecap="round">
            <path
              id={'mem-arm-' + i}
              data-arm=""
              d={`M${82 + i * 38} 94v${146 - 22 * Math.abs(i - 1)}`}
            />
            <use href={'#mem-arm-' + i} strokeWidth="15" stroke={'var(--' + color + ')'} />
          </g>
        ))}
      </svg>
    </button>
  );
}
