import { useLayoutEffect, useState, type RefObject } from 'react';

const CORNER_INSET_PX = 16;
const COLLISION_GAP_PX = 16;

export type CornerSlotGeometry = {
  /** Pane rect the slot and composer live in. */
  pane: { top: number; right: number; bottom: number };
  /** Rendered composer box rect (`[data-lody-composer-box]`). */
  composer: { top: number; right: number };
  /** Rendered card size. Zero width means the CSS query already hid the slot. */
  card: { width: number; height: number };
};

export type CornerSlotPlacement =
  | { mode: 'bottom'; bottom: number }
  | { mode: 'lifted'; bottom: number }
  | { mode: 'hidden' };

/**
 * Pure placement rule behind {@link useLandingCornerSlotPlacement}.
 *
 * The card and the docked composer always overlap vertically at the bottom of
 * the pane, so any horizontal intrusion at the resting inset lands on composer
 * controls — the send button sits only ~30px from the composer's right edge.
 * Rather than hiding on laptops (where the sidebar never leaves collision-free
 * horizontal room), the card rides up into the empty vertical margin above the
 * composer; only a pane too short to hold it there falls back to hidden.
 */
export function resolveCornerSlotPlacement(geometry: CornerSlotGeometry): CornerSlotPlacement {
  if (geometry.card.width === 0) return { mode: 'hidden' };
  const restingLeft = geometry.pane.right - CORNER_INSET_PX - geometry.card.width;
  if (restingLeft >= geometry.composer.right) {
    return { mode: 'bottom', bottom: CORNER_INSET_PX };
  }
  const liftedBottom = geometry.pane.bottom - geometry.composer.top + COLLISION_GAP_PX;
  const liftedTop = geometry.pane.bottom - liftedBottom - geometry.card.height;
  if (liftedTop < geometry.pane.top + 8) return { mode: 'hidden' };
  return { mode: 'lifted', bottom: Math.round(liftedBottom) };
}
/**
 * Measures the corner card's collision-free placement against the real docked
 * composer box (`[data-lody-composer-box]`).
 *
 * The 296px card and the centered 48rem composer only fit side by side when the
 * pane is unusually wide — on laptops the sidebar rarely leaves that much room,
 * which is why a width threshold alone hid the card on exactly the machines it
 * targets. Instead of hiding, the card is allowed to ride up into the empty
 * vertical margin above the composer: there it never covers the send button or
 * any composer control regardless of pane width. When the pane is too short to
 * hold the card above the composer, the slot falls back to hidden.
 *
 * Returns the placement resolved from the actual rendered geometry.
 */
export function useLandingCornerSlotPlacement(
  screenRef: RefObject<HTMLElement | null>
): CornerSlotPlacement {
  const [placement, setPlacement] = useState<CornerSlotPlacement>({
    mode: 'bottom',
    bottom: CORNER_INSET_PX,
  });

  // Layout effect: the resting-inset measurement must land before paint, or
  // narrow panes flash the card over the composer footer for one frame.
  useLayoutEffect(() => {
    const screen = screenRef.current;
    if (!screen || typeof ResizeObserver === 'undefined') return undefined;

    let frameId = 0;
    const measure = () => {
      frameId = 0;
      const composer = screen.querySelector<HTMLElement>('[data-lody-composer-box]');
      const slot = screen.querySelector<HTMLElement>('[data-testid="chat-landing-corner-slot"]');
      if (!composer || !slot) {
        setPlacement((current) =>
          current.mode === 'bottom' ? current : { mode: 'bottom', bottom: CORNER_INSET_PX }
        );
        return;
      }
      const screenRect = screen.getBoundingClientRect();
      const composerRect = composer.getBoundingClientRect();
      const slotRect = slot.getBoundingClientRect();
      const next = resolveCornerSlotPlacement({
        pane: { top: screenRect.top, right: screenRect.right, bottom: screenRect.bottom },
        composer: { top: composerRect.top, right: composerRect.right },
        card: { width: slotRect.width, height: slotRect.height },
      });
      setPlacement((current) => {
        const sameBottom =
          current.mode !== 'hidden' &&
          next.mode !== 'hidden' &&
          current.bottom === (next as { bottom: number }).bottom;
        return current.mode === next.mode && (next.mode === 'hidden' || sameBottom)
          ? current
          : next;
      });
    };

    const scheduleMeasure = () => {
      if (frameId === 0) frameId = requestAnimationFrame(measure);
    };

    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(screen);
    const composer = screen.querySelector<HTMLElement>('[data-lody-composer-box]');
    if (composer) observer.observe(composer);
    /* The card arrives after its data does; measured while empty, it counts as hidden. */
    const slot = screen.querySelector<HTMLElement>('[data-testid="chat-landing-corner-slot"]');
    if (slot) observer.observe(slot);
    window.addEventListener('resize', scheduleMeasure);
    measure();

    return () => {
      if (frameId !== 0) cancelAnimationFrame(frameId);
      observer.disconnect();
      window.removeEventListener('resize', scheduleMeasure);
    };
  }, [screenRef]);

  return placement;
}
