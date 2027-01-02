import { EASE_STANDARD } from './ease-standard';
import { prefersStillness } from './prefers-stillness';

/** Brings in what replaced the step before. */
export function enterStep(node: HTMLElement) {
  // Test DOMs have no animations.
  if (!node.animate) return;
  const still = prefersStillness();
  // A `display: contents` box paints nothing, so its children move instead.
  const parts = getComputedStyle(node).display === 'contents' ? [...node.children] : [node];
  for (const part of parts)
    part.animate(
      [
        { opacity: 0, transform: still ? 'none' : 'translateY(6px)' },
        { opacity: 1, transform: 'none' },
      ],
      // Starts once what it replaces is mostly gone, so two titles are never read at once.
      { duration: 240, delay: 50, easing: EASE_STANDARD, fill: 'backwards' }
    );
}
