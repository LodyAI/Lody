import { holdPrivateTelemetrySurface } from './posthog-privacy';

/**
 * Lets `node`, which React is removing, fade out: `copy` stands in for it inside `host`, where the
 * caller's styles place it, and is gone after a moment. Nobody can press, focus or hear it.
 */
export function fadeOutCopy(node: Element, copy: HTMLElement, host: HTMLElement, x = 0) {
  // A `display: contents` box has no opacity of its own. One still arriving leaves from there.
  const painted = getComputedStyle(node).display === 'contents' ? node.firstElementChild : node;
  const opacity = painted ? getComputedStyle(painted).opacity : 1;
  copy.inert = true;
  copy.ariaHidden = 'true';
  // Automation and labels must keep finding the real one.
  for (const part of [copy, ...copy.querySelectorAll<HTMLElement | SVGElement>('*')]) {
    for (const name of ['id', 'data-testid', 'data-step', 'autofocus']) part.removeAttribute(name);
    // A copied entrance would play again, from invisible.
    part.style.animation = 'none';
  }
  copy.style.pointerEvents = 'none';
  // It may show a pairing code, and the surface that kept recording away is already leaving.
  const release = holdPrivateTelemetrySurface();
  host.append(copy);
  const fade = copy.animate(
    [
      { opacity, transform: 'none' },
      { opacity: 0, transform: `translateX(${x}px)` },
    ],
    { duration: 100, easing: 'ease-out', fill: 'forwards' }
  );
  fade.onfinish = fade.oncancel = () => {
    copy.remove();
    release();
  };
}
