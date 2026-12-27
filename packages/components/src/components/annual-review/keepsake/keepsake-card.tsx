import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import * as stylex from '@stylexjs/stylex';
import type { SinceYouCameStory } from '@/lib/annual-review';
import type { StoryCopy } from '../story-copy';
import type { Fog } from './fog';
import { LivingKeepsake } from './keepsake';
import { pressFlat, printLayers, type KeepsakeLayers, type KeepsakeText } from './keepsake-layers';

const styles = stylex.create({
  card: {
    width: '100%',
    height: '100%',
    /* A finger wipes here; the paper around the card still scrolls. */
    touchAction: 'none',
    userSelect: 'none',
    opacity: 0,
    transitionProperty: 'opacity',
    transitionDuration: '.5s',
  },
  shown: { opacity: 1 },
  flat: {
    position: 'absolute',
    inset: '10.1% 13.2%',
    width: '73.6%',
    height: '79.8%',
    filter: 'drop-shadow(0 22px 28px rgb(20 24 40/.4))',
  },
});

/** The card as it stands now, for a picture of it. `fog` is `null` where nothing can be lit. */
export type KeepsakeInHand = {
  readonly layers: KeepsakeLayers;
  readonly fog: Fog | null;
  /** Stops the card until the returned function is called. */
  readonly hold: () => () => void;
};

/** The card as it is to be pictured. */
export type KeepsakeInPicture = KeepsakeInHand & {
  /** Whether the window and the lamp are reflected in it. */
  readonly glare: boolean;
};

type State =
  | { readonly kind: 'waiting' }
  | { readonly kind: 'living'; readonly card: LivingKeepsake; readonly printed: Printed }
  | { readonly kind: 'flat'; readonly image: string; readonly printed: Printed };
type Printed = { readonly text: KeepsakeText; readonly layers: KeepsakeLayers };

/** Their days as a card cast from clear sheets: it leans after the hand and fogs over. Fills its parent. */
export function KeepsakeCard({
  story,
  copy,
  still,
  glare,
  onReady,
}: {
  readonly story: SinceYouCameStory;
  readonly copy: StoryCopy['keepsake'];
  readonly still: boolean;
  /** Whether the window and the lamp are reflected in it. */
  readonly glare: boolean;
  /** Must keep its identity. `null` once the card is gone. */
  readonly onReady: (card: KeepsakeInHand | null) => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<State>({ kind: 'waiting' });
  /* The copy is rebuilt more often than what the card says changes. */
  const words = JSON.stringify(copy.print);
  const print = useMemo(() => JSON.parse(words) as KeepsakeText, [words]);
  const latestPrint = useRef(print);
  useLayoutEffect(() => {
    latestPrint.current = print;
  });

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof IntersectionObserver !== 'function') return undefined;
    /* A canvas whose context was given back cannot be lit again, so each card brings its own. */
    const canvas = document.createElement('canvas');
    Object.assign(canvas.style, { display: 'block', width: '100%', height: '100%' });
    stage.append(canvas);
    let gone = false;
    let card: LivingKeepsake | null = null;
    let onScreen = false;
    let asked = false;
    const prepare = async () => {
      const text = latestPrint.current;
      const layers = await printLayers(story, text);
      if (gone) return;
      const printed = { text, layers };
      try {
        card = new LivingKeepsake(canvas, layers, story.seed, still);
        setState({ kind: 'living', card, printed });
        const lit = card;
        onReady({ layers, fog: lit.fog, hold: () => lit.hold() });
        if (onScreen) card.play();
      } catch {
        setState({ kind: 'flat', image: pressFlat(layers).toDataURL(), printed });
        onReady({ layers, fog: null, hold: () => () => {} });
      }
    };
    /* Printed a little ahead, so the film before it keeps the graphics card to itself. */
    const near = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting || asked) return;
        asked = true;
        void prepare().catch(() => {});
      },
      { rootMargin: '80%' }
    );
    const visible = new IntersectionObserver(
      ([entry]) => {
        onScreen = entry?.isIntersecting ?? false;
        if (onScreen) card?.play();
        else card?.pause();
      },
      { threshold: 0.15 }
    );
    near.observe(stage);
    visible.observe(stage);
    return () => {
      gone = true;
      near.disconnect();
      visible.disconnect();
      card?.dispose();
      canvas.remove();
      setState({ kind: 'waiting' });
      onReady(null);
    };
  }, [onReady, still, story]);

  /* Other words go onto the same card: it does not leave, and nobody has to wipe it again. */
  useEffect(() => {
    if (state.kind === 'waiting' || state.printed.text === print) return undefined;
    let gone = false;
    const reprint = async () => {
      const layers = await printLayers(story, print, state.printed.layers);
      if (gone) return;
      const printed = { text: print, layers };
      if (state.kind === 'flat') {
        setState({ kind: 'flat', image: pressFlat(layers).toDataURL(), printed });
        onReady({ layers, fog: null, hold: () => () => {} });
        return;
      }
      const { card } = state;
      card.print(layers);
      setState({ kind: 'living', card, printed });
      onReady({ layers, fog: card.fog, hold: () => card.hold() });
    };
    void reprint().catch(() => {});
    return () => {
      gone = true;
    };
  }, [onReady, print, state, story]);

  const living = state.kind === 'living' ? state.card : null;
  useEffect(() => living?.setGlare(glare), [glare, living]);
  const touch = (event: PointerEvent<HTMLElement>) => {
    if (!living) return;
    const box = event.currentTarget.getBoundingClientRect();
    /* A quick hand moves far between frames; its whole path is wiped. */
    const moves = event.nativeEvent.getCoalescedEvents?.() ?? [];
    for (const { clientX, clientY } of moves.length > 0 ? moves : [event]) {
      living.touch((clientX - box.left) / box.width, (clientY - box.top) / box.height);
    }
  };
  const release = () => living?.release();

  return (
    <>
      <div
        ref={stageRef}
        role="img"
        aria-label={copy.label}
        data-part="keepsake"
        onPointerDown={(event) => {
          /* The finger may slide off the card and come back. */
          event.currentTarget.setPointerCapture?.(event.pointerId);
          touch(event);
        }}
        onPointerMove={touch}
        onPointerUp={(event) => {
          if (event.pointerType !== 'mouse') release();
        }}
        onPointerCancel={release}
        onPointerLeave={release}
        {...stylex.props(styles.card, state.kind === 'living' && styles.shown)}
      />
      {state.kind === 'flat' ? (
        <img src={state.image} alt="" draggable={false} {...stylex.props(styles.flat)} />
      ) : null}
    </>
  );
}
