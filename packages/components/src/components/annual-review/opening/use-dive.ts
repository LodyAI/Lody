import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { canDive, Dive, type JellyfishPlace, type Point } from './dive';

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
}: {
  readonly open: boolean;
  readonly origin: Point | null;
  readonly dark: boolean;
  readonly sheetRef: RefObject<HTMLElement | null>;
}): DiveStage {
  const [stage, setStage] = useState<DiveStage>('none');
  const from = useRef({ origin, dark });
  from.current = { origin, dark };
  const dive = useRef<Dive | null>(null);
  const wasOpen = useRef(false);

  useLayoutEffect(() => {
    if (open === wasOpen.current) return;
    wasOpen.current = open;
    if (!open && dive.current) {
      dive.current.leave();
      return;
    }
    dive.current?.dispose();
    dive.current = null;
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
          filmJellyfish: () => filmJellyfish(sheetRef.current),
          onHold: () => setStage('held'),
          onEnd: () => {
            dive.current = null;
          },
        },
        !open
      );
      dive.current = next;
    } catch {
      setStage('none');
    }
  }, [open, sheetRef]);

  useLayoutEffect(
    () => () => {
      dive.current?.dispose();
      dive.current = null;
      wasOpen.current = false;
    },
    []
  );
  return stage;
}
