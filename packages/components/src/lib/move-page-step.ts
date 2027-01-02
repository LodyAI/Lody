import { enterStep } from './enter-step';
import { fadeOutCopy } from './fade-out-copy';
import { prefersStillness } from './prefers-stillness';

/**
 * The ref for one step of a page: it moves in while the step before it fades out.
 */
export function movePageStep(node: HTMLElement | null) {
  if (!node) return undefined;
  enterStep(node);
  return () => {
    const page = node.parentElement;
    if (!page || prefersStillness()) return;
    const { left, top, width, height } = node.getBoundingClientRect();
    const copy = node.cloneNode(true) as HTMLElement; // A clone has the type of its source.
    Object.assign(copy.style, {
      position: 'fixed',
      left: `${left}px`,
      top: `${top}px`,
      width: `${width}px`,
      height: `${height}px`,
      margin: '0',
    });
    fadeOutCopy(node, copy, page);
  };
}
