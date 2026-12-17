'use client';

import {
  Boxes,
  GitFork,
  ChartColumn,
  GitBranch,
  AtSign,
  ListChecks,
  Rocket,
  Smartphone,
  Tablet,
  BellRing,
  Clock,
  Notebook,
  Repeat,
  SlidersHorizontal,
  Check,
  Copy,
  ChevronLeft,
  ChevronRight,
  X,
} from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useHydrated } from '@tanstack/react-router';
import { useTheme } from 'fumadocs-ui/provider/base';
import type { LandingCopy } from './landing-copy';

/** Use the theme selected before hydration. Hidden lazy images stay unloaded. */
export function ThemedCapture({
  base,
  alt = '',
  width,
  height,
  className,
}: {
  base: string;
  alt?: string;
  width?: number;
  height?: number;
  className?: string;
}) {
  const props = {
    className,
    width,
    height,
    alt,
    loading: 'lazy',
    fetchPriority: 'low',
    decoding: 'async',
  } as const;
  return (
    <>
      <img {...props} data-theme="dark" src={`${base}.webp`} />
      <picture className="landing-capture-light">
        {/* Without scripts the site stays dark and browsers ignore loading="lazy". */}
        <source media="(scripting: none)" srcSet={`${base}.webp`} />
        <img {...props} data-theme="light" src={`${base}-light.webp`} />
      </picture>
    </>
  );
}

const tools = [
  'mcp',
  'repositories',
  'usage',
  'worktrees',
  'roles',
  'checks',
  'automation',
  'mobile',
  'split',
  'progress',
  'schedule',
  'today',
  'switching',
  'genui',
] as const;

const icons = {
  mcp: Boxes,
  repositories: GitFork,
  usage: ChartColumn,
  worktrees: GitBranch,
  roles: AtSign,
  checks: ListChecks,
  automation: Rocket,
  mobile: Smartphone,
  split: Tablet,
  progress: BellRing,
  schedule: Clock,
  today: Notebook,
  switching: Repeat,
  genui: SlidersHorizontal,
};
type Tool = (typeof tools)[number];
function hasDemo(key: Tool) {
  return key === 'usage' || key === 'genui';
}

function InlineDemo({ src, poster }: { src: string; poster: string }) {
  const player = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = player.current;
    const { connection } = navigator as Navigator & { connection?: { saveData?: boolean } };
    if (!video || !window.IntersectionObserver || connection?.saveData) return;

    let visible = false;
    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => {
      if (!visible || document.hidden || motion.matches) {
        video.pause();
        return;
      }
      // Keep the poster and the link to the full player if autoplay is blocked.
      void video.play().catch(() => {});
    };
    const observer = new IntersectionObserver(
      ([entry]) => {
        visible = entry.intersectionRatio >= 0.25;
        sync();
      },
      { threshold: 0.25 }
    );
    observer.observe(video);
    motion.addEventListener('change', sync);
    document.addEventListener('visibilitychange', sync);
    return () => {
      observer.disconnect();
      motion.removeEventListener('change', sync);
      document.removeEventListener('visibilitychange', sync);
      video.pause();
    };
  }, [src]);

  return (
    <video
      ref={player}
      muted
      playsInline
      loop
      preload="none"
      src={src}
      poster={poster}
      aria-hidden="true"
    />
  );
}

export function FeatureExplorer({
  diagrams,
  copy,
  language,
}: {
  diagrams: Record<'roles' | 'checks' | 'worktrees', ReactNode>;
  language: string;
  copy: LandingCopy['workflow'];
}) {
  const { title, previous, next } = copy;
  const list = useRef<HTMLUListElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [accordion, setAccordion] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [selected, setSelected] = useState<Tool>(tools[0]);
  const [index, setIndex] = useState<number | null>(null);
  const active = index === null ? null : tools[index];
  const { resolvedTheme } = useTheme();
  const light = useHydrated() && resolvedTheme === 'light';
  const base = (key: Tool) => `/landing/${key === 'today' ? '' : 'workflow/'}${key}-${language}`;
  const src = (key: Tool, extension = 'webp') =>
    `${base(key)}${light ? '-light' : ''}.${extension}`;

  useEffect(() => {
    const narrow = matchMedia('(max-width: 768px)');
    const sync = () => setAccordion(narrow.matches);
    sync();
    narrow.addEventListener('change', sync);
    return () => narrow.removeEventListener('change', sync);
  }, []);

  // Hidden lazy images otherwise start fetching only when their row opens.
  useEffect(() => {
    const { connection } = navigator as Navigator & {
      connection?: { saveData?: boolean; effectiveType?: string };
    };
    if (
      !accordion ||
      !list.current ||
      !window.IntersectionObserver ||
      connection?.saveData ||
      connection?.effectiveType?.includes('2g')
    )
      return;
    const theme = light ? 'light' : 'dark';
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const poster = entry.target.querySelector<HTMLImageElement>(`img[data-theme="${theme}"]`);
          if (poster) poster.loading = 'eager';
          observer.unobserve(entry.target);
        }
      },
      { rootMargin: '300px 0px' }
    );
    for (const row of list.current.children) observer.observe(row);
    return () => observer.disconnect();
  }, [accordion, light, language]);

  useEffect(() => {
    if (active && !dialog.current?.open) dialog.current?.showModal();
  }, [active]);

  function step(direction: number) {
    setIndex((current) =>
      current === null ? null : (current + direction + tools.length) % tools.length
    );
  }

  function preview(key: Tool, enlarged = false) {
    if (key === 'roles' || key === 'checks' || key === 'worktrees') {
      return (
        <div className="flow-diagram" aria-hidden="true">
          {diagrams[key]}
        </div>
      );
    }
    if (enlarged) {
      return hasDemo(key) ? (
        <video
          controls
          playsInline
          muted
          autoPlay
          loop
          src={src(key, 'mp4')}
          poster={src(key)}
          aria-label={copy[key][0]}
        />
      ) : (
        <img key={key} src={src(key)} alt={copy[key][0]} />
      );
    }
    return (
      <a
        href={hasDemo(key) ? src(key, 'mp4') : src(key)}
        aria-haspopup="dialog"
        aria-label={hasDemo(key) ? copy[key][0] : copy[key][0] + ' — ' + copy.inspect}
        onClick={(event) => {
          if (
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey ||
            !dialog.current?.showModal
          )
            return;
          event.preventDefault();
          setIndex(tools.indexOf(key));
        }}
      >
        {selected === key && (!accordion || !collapsed) && hasDemo(key) && !active ? (
          <InlineDemo src={src(key, 'mp4')} poster={src(key)} />
        ) : (
          <ThemedCapture base={base(key)} />
        )}
      </a>
    );
  }
  return (
    <section className="landing-tools" id="workflow" aria-labelledby="workflow-title">
      <h2 id="workflow-title">{title}</h2>
      <ul
        ref={list}
        id="workflow-list"
        aria-labelledby="workflow-title"
        style={{ gridTemplateRows: 'repeat(' + tools.length + ',auto)' }}
      >
        {tools.map((key, i) => {
          const Icon = icons[key];
          const [heading, body] = copy[key];
          const expanded = selected === key && !collapsed;
          const label = (
            <>
              <Icon size={18} aria-hidden="true" />
              {heading}
            </>
          );
          return (
            <li key={key}>
              {accordion ? (
                <button
                  type="button"
                  className="tool-trigger"
                  aria-expanded={expanded}
                  aria-controls={'stage-' + key}
                  onClick={(event) => {
                    const button = event.currentTarget;
                    setCollapsed(expanded);
                    setSelected(key);
                    if (!expanded)
                      requestAnimationFrame(() => {
                        const rect = button.parentElement?.getBoundingClientRect();
                        if (rect && (rect.top < 84 || rect.bottom > window.innerHeight))
                          button.scrollIntoView({ block: 'start' });
                      });
                  }}
                >
                  {label}
                </button>
              ) : (
                <>
                  <input
                    className="sr-only"
                    id={'tool-' + key}
                    name="landing-tool"
                    type="radio"
                    defaultChecked={selected === key}
                    onChange={() => {
                      setSelected(key);
                      setCollapsed(false);
                    }}
                  />
                  <label className="tool-trigger" htmlFor={'tool-' + key}>
                    {label}
                  </label>
                </>
              )}
              <div className="tool-stage" id={'stage-' + key}>
                <div className="tool-shot" data-feature={key}>
                  {preview(key)}
                </div>
                <h3>{heading}</h3>
                <p>{body}</p>
              </div>
            </li>
          );
        })}
      </ul>
      <dialog
        ref={dialog}
        className="tool-dialog"
        aria-labelledby="tool-title"
        onClose={() => setIndex(null)}
        onClick={(event) => {
          if (event.target === event.currentTarget) dialog.current?.close();
        }}
        onKeyDown={(event) => {
          if (event.target instanceof HTMLVideoElement) return;
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault();
            step(event.key === 'ArrowLeft' ? -1 : 1);
          }
        }}
      >
        {active && index !== null && (
          <div>
            <div className="tool-toolbar">
              <button
                type="button"
                aria-label={copy.dismiss}
                onClick={() => dialog.current?.close()}
              >
                <X size={19} />
              </button>
              <span>
                {index + 1} / {tools.length}
              </span>
              <button type="button" aria-label={previous} onClick={() => step(-1)}>
                <ChevronLeft size={20} />
              </button>
              <button type="button" aria-label={next} onClick={() => step(1)}>
                <ChevronRight size={20} />
              </button>
            </div>
            <div className="tool-detail" aria-live="polite" aria-atomic="true">
              {preview(active, true)}
              <h3 id="tool-title">{copy[active][0]}</h3>
              <p>{copy[active][1]}</p>
            </div>
          </div>
        )}
      </dialog>
    </section>
  );
}

export function CopyCommand(props: { command: string; label: string; confirmation: string }) {
  const [copied, setCopied] = useState(false);
  const commandRef = useRef<HTMLElement>(null);
  const resetTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== undefined) window.clearTimeout(resetTimerRef.current);
    };
  }, []);

  async function copy() {
    if (!props.command) return;

    try {
      await navigator.clipboard.writeText(props.command);
    } catch {
      // Leave the command selected for manual copying if the browser denies both APIs.
      const selection = window.getSelection();
      if (!selection || !commandRef.current) return;
      selection.selectAllChildren(commandRef.current);
      try {
        if (!document.execCommand('copy')) return;
      } catch {
        return;
      }
      selection.removeAllRanges();
    }

    setCopied(true);
    if (resetTimerRef.current !== undefined) window.clearTimeout(resetTimerRef.current);
    resetTimerRef.current = window.setTimeout(() => setCopied(false), 5000);
  }

  return (
    <>
      <button
        type="button"
        className="landing-terminal__command"
        data-copied={copied}
        onClick={() => void copy()}
        aria-label={props.label + ' ' + props.command}
      >
        <span aria-hidden="true">$</span>
        <code ref={commandRef}>{props.command}</code>
        {copied ? <Check aria-hidden="true" size={20} /> : <Copy aria-hidden="true" size={18} />}
      </button>
      <span role="status" className="sr-only">
        {copied ? props.confirmation : ''}
      </span>
    </>
  );
}
