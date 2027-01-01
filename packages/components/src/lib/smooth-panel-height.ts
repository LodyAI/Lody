import { EASE_STANDARD } from './ease-standard';
import { prefersStillness } from './prefers-stillness';

const viewport = () => `${window.innerWidth}x${window.innerHeight}`;

/** The height the content asks for, also while an animation holds another one. */
function naturalHeight(panel: HTMLElement) {
  // Only an important declaration outranks a running animation.
  panel.style.setProperty('height', 'auto', 'important');
  const height = panel.offsetHeight;
  panel.style.removeProperty('height');
  return height;
}

/**
 * Moves a dialog whose steps replace each other from one step's height to the next. The observer
 * reports a new height before it is painted, so nothing jumps first.
 * `data-step-motion` tells a step that the dialog was already open when it arrived.
 */
export function smoothPanelHeight(panel: HTMLElement) {
  if (!panel.animate || typeof ResizeObserver === 'undefined') return undefined;
  panel.dataset.stepMotion = '';
  let height = panel.offsetHeight;
  let seenViewport = viewport();
  let moving: Animation | undefined;
  const move = (from: number) => {
    // Its own frames are not news, but a step that arrives meanwhile turns the motion around.
    resized.disconnect();
    replaced.observe(panel, { childList: true, subtree: true });
    moving = panel.animate(
      [
        { height: `${from}px`, overflow: 'hidden' },
        { height: `${height}px`, overflow: 'hidden' },
      ],
      { duration: 280, easing: EASE_STANDARD }
    );
    moving.onfinish = () => {
      replaced.disconnect();
      resized.observe(panel);
    };
  };
  const resized = new ResizeObserver(() => {
    const from = height;
    height = panel.offsetHeight;
    const now = viewport();
    // A window or a keyboard that resizes the panel is followed at once.
    const followed = now !== seenViewport;
    seenViewport = now;
    if (!followed && from !== height && !prefersStillness()) move(from);
  });
  const replaced = new MutationObserver(() => {
    const next = naturalHeight(panel);
    if (next === height) return;
    const from = panel.offsetHeight;
    height = next;
    if (moving) moving.onfinish = null;
    moving?.cancel();
    move(from);
  });
  resized.observe(panel);
  return () => {
    if (moving) moving.onfinish = null;
    resized.disconnect();
    replaced.disconnect();
  };
}
