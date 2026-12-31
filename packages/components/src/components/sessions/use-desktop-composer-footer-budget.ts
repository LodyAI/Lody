import { useLayoutEffect, useRef, useState } from 'react';
import { DESKTOP_STRIP_ROW_GAP_PX, type DesktopComposerFooterBudget } from '@/lib/session-usage';
import {
  isSidebarLayoutTransitioning,
  subscribeSidebarLayoutTransition,
} from '@/lib/sidebar-layout-transition';

const INITIAL_BUDGET: DesktopComposerFooterBudget = {
  containerWidth: 0,
  leftNaturalWidth: 0,
  leftUnshrinkableWidth: 0,
  hasTruncatingLeftLabel: false,
};

function parseGapPx(element: HTMLElement): number {
  const style = getComputedStyle(element);
  const raw = style.columnGap || style.gap;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DESKTOP_STRIP_ROW_GAP_PX;
}

function isHiddenElement(element: HTMLElement): boolean {
  const style = getComputedStyle(element);
  return style.display === 'none' || style.visibility === 'hidden';
}

function getTruncatedLabelMetrics(label: HTMLElement): {
  renderedWidth: number;
  naturalWidth: number;
} {
  const renderedWidth = label.getBoundingClientRect().width;
  const clientWidth = label.clientWidth;
  const scrollWidth = label.scrollWidth;
  let naturalWidth =
    scrollWidth > clientWidth ? renderedWidth + (scrollWidth - clientWidth) : renderedWidth;
  const rawMaxWidth = getComputedStyle(label).maxWidth;
  if (rawMaxWidth && rawMaxWidth !== 'none') {
    const maxWidth = Number.parseFloat(rawMaxWidth);
    if (Number.isFinite(maxWidth) && maxWidth >= 0 && scrollWidth > clientWidth) {
      naturalWidth = Math.min(naturalWidth, maxWidth);
    }
  }
  return { renderedWidth, naturalWidth };
}

/**
 * Measures the natural and unshrinkable widths of the left-side run-config controls
 * independently of `SessionUsagePopover`'s own width so visibility changes never oscillate.
 */
export function measureDesktopComposerFooterControls(controlsEl: HTMLElement): {
  leftNaturalWidth: number;
  leftUnshrinkableWidth: number;
  hasTruncatingLeftLabel: boolean;
} {
  const gap = parseGapPx(controlsEl);
  let visibleCount = 0;
  let leftNaturalWidth = 0;
  let leftUnshrinkableWidth = 0;
  let hasTruncatingLeftLabel = false;

  for (const node of Array.from(controlsEl.children)) {
    if (!(node instanceof HTMLElement)) continue;
    const rect = node.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0 && node.scrollWidth === 0) continue;
    if (isHiddenElement(node)) continue;

    const laidOutWidth = rect.width + Math.max(0, node.scrollWidth - node.clientWidth);
    let childNatural = laidOutWidth;
    let childTruncatableWidth = 0;
    const truncateLabels = node.querySelectorAll<HTMLElement>('[data-run-config-truncate]');
    for (const label of Array.from(truncateLabels)) {
      if (isHiddenElement(label)) continue;
      const labelRect = label.getBoundingClientRect();
      if (labelRect.width === 0 && labelRect.height === 0 && label.scrollWidth === 0) continue;
      const { renderedWidth, naturalWidth } = getTruncatedLabelMetrics(label);
      childNatural += Math.max(0, naturalWidth - renderedWidth);
      childTruncatableWidth += renderedWidth;
      if (naturalWidth > 0) {
        hasTruncatingLeftLabel = true;
      }
    }

    const childUnshrinkable = Math.max(0, laidOutWidth - childTruncatableWidth);
    leftNaturalWidth += childNatural;
    leftUnshrinkableWidth += childUnshrinkable;
    visibleCount += 1;
  }

  if (visibleCount > 1) {
    const gapsWidth = gap * (visibleCount - 1);
    leftNaturalWidth += gapsWidth;
    leftUnshrinkableWidth += gapsWidth;
  }

  return {
    leftNaturalWidth,
    leftUnshrinkableWidth,
    hasTruncatingLeftLabel,
  };
}

function budgetsEqual(
  left: DesktopComposerFooterBudget,
  right: DesktopComposerFooterBudget
): boolean {
  return (
    left.containerWidth === right.containerWidth &&
    left.leftNaturalWidth === right.leftNaturalWidth &&
    left.leftUnshrinkableWidth === right.leftUnshrinkableWidth &&
    left.hasTruncatingLeftLabel === right.hasTruncatingLeftLabel
  );
}

export function useDesktopComposerFooterBudget(enabled = true) {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const controlsRef = useRef<HTMLDivElement | null>(null);
  const [budget, setBudget] = useState<DesktopComposerFooterBudget>(INITIAL_BUDGET);

  useLayoutEffect(() => {
    if (!enabled) return undefined;
    const rowEl = rowRef.current;
    const controlsEl = controlsRef.current;
    if (!rowEl || !controlsEl) return undefined;

    let rafId: number | null = null;
    let active = true;
    let hasMeasured = false;
    let pendingAfterTransition = false;

    const commitMeasurement = (measuredContainerWidth?: number) => {
      if (!active) return;
      hasMeasured = true;
      const containerWidth = measuredContainerWidth ?? rowEl.getBoundingClientRect().width;
      const controls = measureDesktopComposerFooterControls(controlsEl);
      const next: DesktopComposerFooterBudget = {
        containerWidth,
        leftNaturalWidth: controls.leftNaturalWidth,
        leftUnshrinkableWidth: controls.leftUnshrinkableWidth,
        hasTruncatingLeftLabel: controls.hasTruncatingLeftLabel,
      };
      setBudget((current) => (budgetsEqual(current, next) ? current : next));
    };

    const scheduleMeasurement = () => {
      if (isSidebarLayoutTransitioning()) {
        pendingAfterTransition = true;
        return;
      }
      if (typeof requestAnimationFrame === 'undefined') {
        commitMeasurement();
        return;
      }
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (isSidebarLayoutTransitioning()) {
          pendingAfterTransition = true;
          return;
        }
        commitMeasurement();
      });
    };

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      // Avoid synchronous layout reads here when ResizeObserver is available;
      // ResizeObserver delivers the initial size before the first paint.
      resizeObserver = new ResizeObserver((entries) => {
        if (isSidebarLayoutTransitioning()) {
          pendingAfterTransition = true;
          return;
        }
        const entryWidth = entries[0]?.contentRect.width;
        if (!hasMeasured) {
          commitMeasurement(entryWidth);
        } else {
          scheduleMeasurement();
        }
      });
      resizeObserver.observe(rowEl);
    } else {
      commitMeasurement();
    }

    const unsubscribeTransition = subscribeSidebarLayoutTransition((transitioning) => {
      if (!transitioning && pendingAfterTransition) {
        pendingAfterTransition = false;
        commitMeasurement();
      }
    });

    let mutationObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined') {
      mutationObserver = new MutationObserver(() => {
        scheduleMeasurement();
      });
      mutationObserver.observe(controlsEl, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }

    return () => {
      active = false;
      unsubscribeTransition();
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      if (rafId !== null && typeof cancelAnimationFrame !== 'undefined') {
        cancelAnimationFrame(rafId);
      }
    };
  }, [enabled]);

  return { rowRef, controlsRef, budget };
}
