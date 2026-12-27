import { createContext, useContext, useEffect, useState, type RefObject } from 'react';
import { useAtomValue } from 'jotai';
import { settingsSearchTargetAtom } from '@/atoms';
import type { SettingsTabId } from './settings-tab-ids';

const HIGHLIGHT_DURATION_MS = 1_800;
const TARGET_LOOKUP_TIMEOUT_MS = 1_500;

const SettingsSearchHighlightContext = createContext<string | null>(null);

export const SettingsSearchHighlightProvider = SettingsSearchHighlightContext.Provider;

export function useIsSettingsSearchHighlighted(searchId: string | undefined): boolean {
  const activeAnchorId = useContext(SettingsSearchHighlightContext);
  return Boolean(searchId && activeAnchorId === searchId);
}

function findAnchorElement(root: ParentNode, anchorId: string): HTMLElement | null {
  const escaped =
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(anchorId)
      : anchorId.replace(/["\\]/g, '\\$&');
  return (
    root.querySelector<HTMLElement>(`[data-settings-search-id="${escaped}"]`) ??
    root.querySelector<HTMLElement>(`#${escaped}`)
  );
}

/**
 * Watches `settingsSearchTargetAtom` and scrolls/highlights the matching anchor
 * inside `containerRef` once its tab (and any collapsed section like Advanced)
 * finishes mounting.
 */
export function useSettingsSearchHighlight(
  containerRef: RefObject<HTMLElement | null>,
  activeTab?: SettingsTabId
): string | null {
  const target = useAtomValue(settingsSearchTargetAtom);
  const [highlightedAnchorId, setHighlightedAnchorId] = useState<string | null>(null);

  useEffect(() => {
    const anchorId = target?.anchorId;
    if (!anchorId) {
      setHighlightedAnchorId(null);
      return undefined;
    }

    let cancelled = false;
    let clearTimer: number | undefined;
    let timeoutId: number | undefined;
    let observer: MutationObserver | undefined;
    let frameId: number | undefined;

    const locateAndHighlight = (): boolean => {
      if (cancelled) return true;
      const root = containerRef.current ?? document;
      const element = findAnchorElement(root, anchorId);
      if (!element) return false;

      const reducedMotion =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;

      if (typeof element.scrollIntoView === 'function') {
        element.scrollIntoView({
          behavior: reducedMotion ? 'auto' : 'smooth',
          block: 'center',
          inline: 'nearest',
        });
      }

      setHighlightedAnchorId(anchorId);
      if (clearTimer !== undefined) window.clearTimeout(clearTimer);
      clearTimer = window.setTimeout(() => {
        if (!cancelled) setHighlightedAnchorId(null);
      }, HIGHLIGHT_DURATION_MS);
      return true;
    };

    const scheduleLookup = () => {
      frameId = window.requestAnimationFrame(() => {
        if (locateAndHighlight()) {
          observer?.disconnect();
          if (timeoutId !== undefined) window.clearTimeout(timeoutId);
        }
      });
    };

    scheduleLookup();

    const observeTarget = containerRef.current ?? document.body;
    if (typeof MutationObserver !== 'undefined' && observeTarget) {
      observer = new MutationObserver(() => {
        if (locateAndHighlight()) {
          observer?.disconnect();
          if (timeoutId !== undefined) window.clearTimeout(timeoutId);
        }
      });
      observer.observe(observeTarget, { childList: true, subtree: true });
    }

    timeoutId = window.setTimeout(() => {
      observer?.disconnect();
    }, TARGET_LOOKUP_TIMEOUT_MS);

    return () => {
      cancelled = true;
      if (frameId !== undefined) window.cancelAnimationFrame(frameId);
      if (clearTimer !== undefined) window.clearTimeout(clearTimer);
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
      observer?.disconnect();
    };
  }, [activeTab, containerRef, target]);

  return highlightedAnchorId;
}
