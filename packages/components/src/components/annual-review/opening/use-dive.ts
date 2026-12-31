import { startTransition, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Dive, type JellyfishPlace, type Point } from './dive';
import type { WayIn } from './way-in';
import { canDive, releaseWater, takeWater } from './water';

/** `none`: open and close like any dialog. `unlit`: the sheet waits, unseen, to be taken over. */
export type DiveStage = 'none' | 'unlit' | 'held';

function filmJellyfish(sheet: HTMLElement | null): JellyfishPlace | null {
  const swimmer = sheet?.querySelector<HTMLElement>('[data-part="jellyfish"]');
  const water = swimmer?.offsetParent?.getBoundingClientRect();
  if (!sheet || !swimmer || !water || swimmer.style.visibility !== 'visible') return null;
  const matrix = new DOMMatrixReadOnly(swimmer.style.transform);
  const half = swimmer.offsetWidth / 2;
  const middle = matrix.transformPoint({ x: half, y: half });
  const place = { x: water.x + middle.x, y: water.y + middle.y };
  /* Further down the page the film has been scrolled away. */
  const view = sheet.getBoundingClientRect();
  if (place.y < view.top || place.y > view.bottom) return null;
  return {
    ...place,
    size: half * 2 * Math.hypot(matrix.a, matrix.b),
    turn: Math.atan2(matrix.b, matrix.a),
  };
}

/**
 * Plays the dive over a sheet that opens and closes by itself. Where the water
 * cannot be drawn, the stage stays `none` and the dialog keeps its own motion.
 */
export function useDive({
  open,
  origin,
  dark,
  sheetRef,
  dimRef,
}: {
  readonly open: boolean;
  readonly origin: Point | null;
  readonly dark: boolean;
  readonly sheetRef: RefObject<HTMLElement | null>;
  /** What darkens the workspace behind the sheet, while there is a dive. */
  readonly dimRef: RefObject<HTMLElement | null>;
}): { readonly stage: DiveStage; readonly wayIn: WayIn } {
  /* Nothing may show before the water does. */
  const [stage, setStage] = useState<DiveStage>(() => (canDive() ? 'unlit' : 'none'));
  /* Setting up the story takes long enough to be seen, so it waits until it is under water. */
  const [sunk, setSunk] = useState(false);
  const [over, setOver] = useState(false);
  const from = useRef({ origin, dark });
  from.current = { origin, dark };
  const dive = useRef<Dive | null>(null);
  const wasOpen = useRef(false);

  useLayoutEffect(() => {
    if (open === wasOpen.current) return;
    wasOpen.current = open;
    if (dive.current) {
      if (open) dive.current.comeBack();
      else dive.current.leave();
      return;
    }
    if (!canDive()) {
      setStage('none');
      return;
    }
    if (open) setStage('unlit');
    try {
      const next: Dive = new Dive(
        {
          ...from.current,
          sheet: () => sheetRef.current,
          dim: () => dimRef.current,
          filmJellyfish: () => filmJellyfish(sheetRef.current),
          onHold: () => setStage('held'),
          onSunk: () => startTransition(() => setSunk(true)),
          onEnd: () => {
            dive.current = null;
            if (wasOpen.current) {
              setOver(true);
              return;
            }
            releaseWater();
            /* The next visit starts dry; by then the sheet of this one is gone. */
            requestAnimationFrame(() => {
              if (wasOpen.current) return;
              setSunk(false);
              setOver(false);
              setStage('unlit');
            });
          },
        },
        takeWater(),
        !open
      );
      dive.current = next;
    } catch {
      setStage('none');
    }
  }, [dimRef, open, sheetRef]);

  useLayoutEffect(
    () => () => {
      dive.current?.dispose();
      dive.current = null;
      wasOpen.current = false;
      releaseWater();
    },
    []
  );
  const through = stage === 'none' || over;
  return { stage, wayIn: through ? 'over' : sunk ? 'sunk' : 'sinking' };
}
