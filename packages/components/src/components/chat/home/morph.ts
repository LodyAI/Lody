import { flushSync } from 'react-dom';
import { prefersReducedMotion } from './tiles';

/*
 * One typed View Transition for the board switch. The design and the turned-down alternatives
 * live in `.agents/notes/implemented/feature/2026-10-16-home-week-tiles.md`: the full page does
 * not cross-fade (it read as a flash), the board carries the direction of the switch, and on
 * unfold/fold it rides with the re-centring line on one curve — the line's measured travel is
 * handed to the CSS as `--home-line-travel`, since the board's snapshot has no other side to
 * glide from. Without typed transitions, or under reduced motion, it simply changes.
 */
export type MorphKind = 'next' | 'previous' | 'unfold' | 'fold';

export function morph(kind: MorphKind, update: () => void, anchor?: HTMLElement | null) {
  if (
    typeof document === 'undefined' ||
    typeof document.startViewTransition !== 'function' ||
    typeof ViewTransition === 'undefined' ||
    !('types' in ViewTransition.prototype) ||
    prefersReducedMotion()
  ) {
    update();
    return;
  }
  const root = document.documentElement;
  const before = anchor?.getBoundingClientRect().top ?? 0;
  let travel = '0px';
  const transition = document.startViewTransition({
    update: () => {
      flushSync(update);
      travel = `${(anchor?.getBoundingClientRect().top ?? before) - before}px`;
      root.style.setProperty('--home-line-travel', travel);
    },
    types: ['home-board', `home-board-${kind}`],
  });
  // A transition cut short by the next one leaves the next one's travel in place.
  void transition.finished.finally(() => {
    if (root.style.getPropertyValue('--home-line-travel') === travel) {
      root.style.removeProperty('--home-line-travel');
    }
  });
}
