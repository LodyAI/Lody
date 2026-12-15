'use client';

import { Check, Copy, ChevronLeft, ChevronRight, Maximize2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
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
  'inbox',
  'genui',
  'automation',
  'mobile',
  'schedule',
  'today',
  'repositories',
  'mcp',
  'switching',
  'usage',
] as const;

export function FeatureRail({
  copy,
  language,
}: {
  language: string;
  copy: LandingCopy['workflow'];
}) {
  const { title, previous, next } = copy;
  const dialog = useRef<HTMLDialogElement>(null);
  const [index, setIndex] = useState<number | null>(null);
  const active = index === null ? null : tools[index];
  const { resolvedTheme } = useTheme();
  const light = useHydrated() && resolvedTheme === 'light';
  const base = (key: (typeof tools)[number]) =>
    `/landing/${key === 'today' ? '' : 'workflow/'}${key}-${language}`;
  const src = (key: (typeof tools)[number]) => `${base(key)}${light ? '-light' : ''}.webp`;

  useEffect(() => {
    if (active && !dialog.current?.open) dialog.current?.showModal();
  }, [active]);

  function step(direction: number) {
    setIndex((current) =>
      current === null ? null : (current + direction + tools.length) % tools.length
    );
  }

  const list = useRef<HTMLUListElement>(null);
  const [edges, setEdges] = useState({ start: true, end: true });
  useEffect(() => {
    const el = list.current!;
    function sync() {
      const start = el.scrollLeft <= 1;
      const end = el.scrollLeft + el.clientWidth >= el.scrollWidth - 1;
      setEdges((old) => (old.start === start && old.end === end ? old : { start, end }));
    }
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    el.addEventListener('scroll', sync, { passive: true });
    return () => {
      el.removeEventListener('scroll', sync);
      observer.disconnect();
    };
  }, []);
  function move(direction: number) {
    const el = list.current!;
    const [first, second] = el.children;
    if (!second) return;
    const step = second.getBoundingClientRect().left - first.getBoundingClientRect().left;
    if (step <= 0) return;
    const current = Math.round(el.scrollLeft / step);
    const count = Math.max(1, Math.round(el.clientWidth / step));
    el.scrollTo({ left: (current + direction * count) * step });
  }
  return (
    <section className="landing-tools" id="workflow" aria-labelledby="workflow-title">
      <header>
        <h2 id="workflow-title">{title}</h2>
        <div hidden={edges.start && edges.end}>
          <button
            type="button"
            aria-label={previous}
            aria-controls="workflow-list"
            disabled={edges.start}
            onClick={() => move(-1)}
          >
            <ChevronLeft size={20} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label={next}
            aria-controls="workflow-list"
            disabled={edges.end}
            onClick={() => move(1)}
          >
            <ChevronRight size={20} aria-hidden="true" />
          </button>
        </div>
      </header>
      <ul ref={list} id="workflow-list" tabIndex={0} aria-labelledby="workflow-title">
        {tools.map((key, i) => {
          const [heading, body] = copy[key];
          return (
            <li key={key}>
              <a
                href={src(key)}
                aria-haspopup="dialog"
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
                  setIndex(i);
                }}
              >
                <div className="tool-shot" data-feature={key}>
                  <ThemedCapture base={base(key)} />
                </div>
                <h3>
                  <span>
                    {heading}
                    <span className="sr-only"> — {copy.inspect}</span>
                  </span>
                  <Maximize2 size={16} aria-hidden="true" />
                </h3>
                <p>{body}</p>
              </a>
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
              <img key={active} src={src(active)} alt={copy[active][0]} />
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
