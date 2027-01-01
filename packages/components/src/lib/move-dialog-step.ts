import { enterStep } from './enter-step';
import { fadeOutCopy } from './fade-out-copy';
import { prefersStillness } from './prefers-stillness';

/** Set by `smoothPanelHeight`, so a dialog that is just opening brings its first step along. */
const OPEN = '[data-step-motion]';

/** The ref for one step of an open dialog: it moves in while the step before it fades out. */
export function moveDialogStep(node: HTMLElement | null) {
  if (!node) return undefined;
  if (node.closest(OPEN)) enterStep(node, { y: 6 });
  return () => {
    const panel = node.closest<HTMLElement>(OPEN);
    if (!panel || prefersStillness()) return;
    // The panel's own box at its present height, so the copy keeps the layout it had.
    const { padding, gap } = getComputedStyle(panel);
    const copy = document.createElement('div');
    Object.assign(copy.style, {
      position: 'absolute',
      insetInline: '0',
      top: `${panel.scrollTop}px`,
      height: `${panel.offsetHeight}px`,
      boxSizing: 'border-box',
      display: 'flex',
      flexDirection: 'column',
      padding,
      gap,
    });
    copy.append(node.cloneNode(true));
    fadeOutCopy(node, copy, panel);
  };
}
