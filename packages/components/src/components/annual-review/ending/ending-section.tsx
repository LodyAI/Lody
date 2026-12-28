import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import type { SinceYouCameStory, StoryWorkspace } from '@/lib/annual-review';
import { getImagePreviewExportBridge } from '@/lib/image-preview-export';
import { isNativeAppShell } from '@/lib/native-platform';
import { copyPngBlob, exportPngBlob, exportVideoBlob } from '@/lib/share-image-export';
import { after } from '../after-film-styles';
import { ExportButton, type RunExport } from '../export-button';
import { VIEW_HEIGHT, VIEW_WIDTH } from '../keepsake/keepsake';
import { paintBehind } from '../keepsake/behind-card';
import { clipEncoding, filmCard } from '../keepsake/keepsake-clip';
import {
  KeepsakeCard,
  type KeepsakeInHand,
  type KeepsakeInPicture,
} from '../keepsake/keepsake-card';
import { paper } from '../paper.stylex';
import { plainPhrase } from '../phrase';
import { Reveal } from '../reveal';
import type { StoryCopy } from '../story-copy';
import { drawWorkspaceTile } from '../workspace-tile';
import { paintEnding, thingsFor, type EndingPaint } from './ending-art';
import { layoutEnding, TYPE, type EndingLayout } from './ending-layout';
import {
  BACKDROP_OPACITY,
  createMeasure,
  drawCardPicture,
  drawEnding,
  lettersReady,
  PRINT_PAPER,
} from './ending-picture';

/** Below this the things lie under the card instead of beside it. */
const NARROW_BELOW = 960;
const NARROW = '@container (max-width: 959.98px)';
const REDUCED = '@media (prefers-reduced-motion: reduce)';
const SETTLE = 'cubic-bezier(.2,0,0,1)';
/** One unit of the layout: all 1180 by 700 of it fit the sheet above the buttons, or 390 across. */
const UNIT = 'calc(min(100cqw/1180,(max(100cqh,620px) - 92px)/700))';
const UNIT_NARROW = 'calc(min(100cqw,520px)/390)';

/** The share sheet of a phone offers to copy by itself. */
const canCopyPictures = () =>
  Boolean(getImagePreviewExportBridge()) ||
  (!isNativeAppShell() &&
    typeof ClipboardItem !== 'undefined' &&
    typeof navigator.clipboard?.write === 'function');

const bob = stylex.keyframes({
  from: { translate: '0 -3%', rotate: '-1.6deg' },
  to: { translate: '2% 4%', rotate: '2deg' },
});
const units = (value: number) => `calc(var(--u)*${value})`;
const inTurn = (group: number) => `${group * 110}ms`;
const lean = (turn: number, depth: number) =>
  `translate(calc(var(--look-x,0)*${depth * -7}px),calc(var(--look-y,0)*${depth * -5}px)) rotate(${turn}deg)`;

const styles = stylex.create({
  section: {
    '--u': { default: UNIT, [NARROW]: UNIT_NARROW },
    position: 'relative',
    boxSizing: 'border-box',
    display: 'grid',
    gridTemplateRows: 'minmax(max-content,1fr) auto',
    /* One screen, so the whole of it can be taken in, or caught in a screenshot. Only a second
       row of buttons, in a language with long words, makes it taller. */
    minHeight: { default: 'max(100cqh,620px)', [NARROW]: 'auto' },
    overflow: 'hidden',
    paddingBottom: { default: '26px', [NARROW]: '50px' },
  },
  backdrop: {
    position: 'absolute',
    inset: 0,
    pointerEvents: 'none',
    opacity: 0,
    transitionProperty: 'opacity',
    transitionDuration: { default: '1.4s', [REDUCED]: '0s' },
    maskImage: {
      default: 'radial-gradient(54% 60% at 50% 47%,#000 35%,transparent)',
      [NARROW]: 'radial-gradient(72% 105cqw at 50% calc(var(--u)*330),#000 35%,transparent)',
    },
  },
  painted: (opacity: number) => ({ opacity }),
  frame: { position: 'relative', placeSelf: 'center' },
  placed: { position: 'absolute' },
  box: (left: string, top: string, width: string, height: string) => ({
    left,
    top,
    width,
    height,
  }),
  /* Everything is laid down on the page in turn, once it is there to be seen. */
  laid: (delay: string) => ({
    position: 'absolute',
    transitionProperty: 'opacity,translate,scale',
    transitionDuration: { default: '.8s', [REDUCED]: '0s' },
    transitionTimingFunction: SETTLE,
    transitionDelay: { default: delay, [REDUCED]: '0s' },
  }),
  lifted: { opacity: 0, translate: '0 -10px', scale: '1.05' },
  unsaid: { opacity: 0, translate: '0 10px' },
  untouched: { pointerEvents: 'none' },
  /* They shift a little against each other as the reader looks around the card. */
  leaning: (transform: string) => ({
    width: '100%',
    height: '100%',
    transform,
    transitionProperty: 'transform',
    transitionDuration: '.6s',
    transitionTimingFunction: 'ease-out',
  }),
  image: { display: 'block', width: '100%', height: '100%' },
  cup: { filter: 'drop-shadow(0 calc(var(--u)*8) calc(var(--u)*9) rgb(20 18 16/.3))' },
  print: (color: string) => ({
    boxSizing: 'border-box',
    borderStyle: 'solid',
    borderWidth: 'calc(var(--u)*7)',
    borderColor: color,
    boxShadow: paper.card,
  }),
  boat: {
    animationName: { default: bob, [REDUCED]: 'none' },
    animationDuration: '4.6s',
    animationTimingFunction: 'ease-in-out',
    animationIterationCount: 'infinite',
    animationDirection: 'alternate',
  },
  text: { margin: 0, whiteSpace: 'nowrap' },
  at: (left: string, top: string) => ({ left, top }),
  centred: { transform: 'translateX(-50%)', textAlign: 'center' },
  type: (fontSize: string, lineHeight: string, fontWeight: number) => ({
    fontSize,
    lineHeight,
    fontWeight,
  }),
  soft: {
    color: paper.softInk,
    transitionProperty: 'color',
    transitionDuration: { default: '.14s', [REDUCED]: '0s' },
    transitionDelay: { default: '.17s', [REDUCED]: '0s' },
  },
  line: { display: 'block' },
  actions: {
    position: 'relative',
    justifyContent: 'center',
    marginTop: { default: 0, [NARROW]: '20px' },
    paddingInline: '20px',
  },
  hint: {
    flexBasis: { default: 'auto', [NARROW]: '100%' },
    marginInlineEnd: { default: '10px', [NARROW]: 0 },
    textAlign: 'center',
    color: paper.softInk,
    fontSize: '15px',
  },
});

const cardBox = ({ x, y, height }: EndingLayout['card']) => {
  const width = (height * VIEW_WIDTH) / VIEW_HEIGHT;
  return styles.box(units(x - width / 2), units(y - height / 2), units(width), units(height));
};

/** The last picture: the card, and around it the things met along the way. */
export function EndingSection({
  story,
  workspace,
  copy,
  card: cardCopy,
  still,
  hidden,
  onHiddenChange,
  runExport,
}: {
  readonly story: SinceYouCameStory;
  /** `null` when it may not be named. */
  readonly workspace: StoryWorkspace | null;
  readonly copy: StoryCopy['ending'];
  readonly card: StoryCopy['keepsake'];
  readonly still: boolean;
  readonly hidden: boolean;
  readonly onHiddenChange: (hidden: boolean) => void;
  readonly runExport: RunExport;
}) {
  const { t } = useTranslation();
  const sectionRef = useRef<HTMLElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const [card, setCard] = useState<KeepsakeInHand | null>(null);
  const [glare, setGlare] = useState(true);
  const [narrow, setNarrow] = useState<boolean | null>(null);
  const [seen, setSeen] = useState(() => typeof IntersectionObserver !== 'function');
  const [dabs, setDabs] = useState<ReadonlyMap<string, string> | null>(null);

  /* Getting this ready is felt, so it waits until the reader is on the way to it. */
  const [near, setNear] = useState(() => typeof IntersectionObserver !== 'function');
  useEffect(() => {
    if (near || !sectionRef.current) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      { root: sectionRef.current.closest('[data-part="scroller"]'), rootMargin: '0px 0px 250% 0px' }
    );
    observer.observe(sectionRef.current);
    return () => observer.disconnect();
  }, [near]);

  useLayoutEffect(() => {
    const section = sectionRef.current;
    if (!section || !near) return undefined;
    const fit = () => setNarrow(section.clientWidth < NARROW_BELOW);
    fit();
    if (typeof ResizeObserver !== 'function') return undefined;
    const observer = new ResizeObserver(fit);
    observer.observe(section);
    return () => observer.disconnect();
  }, [near]);

  const [measure, setMeasure] = useState(createMeasure);
  useEffect(() => {
    let gone = false;
    void lettersReady().then(() => gone || setMeasure(createMeasure));
    return () => {
      gone = true;
    };
  }, []);

  const things = useMemo(() => thingsFor(story), [story]);
  const layout = useMemo(
    () => (narrow === null ? null : layoutEnding(copy, things, narrow, measure)),
    [copy, measure, narrow, things]
  );

  const laidOut = layout !== null;
  useEffect(() => {
    if (seen || !laidOut || !frameRef.current) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
      },
      { rootMargin: '0px 0px -30% 0px' }
    );
    observer.observe(frameRef.current);
    return () => observer.disconnect();
  }, [laidOut, seen]);

  const [tile, setTile] = useState<string | null>(null);
  useEffect(() => {
    if (!workspace || !near) return undefined;
    let gone = false;
    void drawWorkspaceTile(workspace, 128).then(
      (canvas) => gone || setTile(canvas.toDataURL()),
      () => {}
    );
    return () => {
      gone = true;
    };
  }, [near, workspace]);

  /* Once the card stands, so the two never ask the graphics card for work at the same time. */
  const ready = card !== null;
  const latestCopy = useRef(copy);
  useLayoutEffect(() => {
    latestCopy.current = copy;
  });
  useEffect(() => {
    const place = backdropRef.current;
    if (!ready || narrow === null || !place) return undefined;
    let gone = false;
    let paint: EndingPaint | null = null;
    const scale = Math.min(1, 1600 / Math.max(1, place.clientWidth, place.clientHeight));
    const size = { width: place.clientWidth * scale, height: place.clientHeight * scale };
    void paintEnding(story, latestCopy.current, size, () => gone).then(
      (done) => {
        if (gone || !done) return;
        paint = done;
        Object.assign(paint.backdrop.style, { display: 'block', width: '100%', height: '100%' });
        place.replaceChildren(paint.backdrop);
        setDabs(new Map([...paint.dabs].map(([name, canvas]) => [name, canvas.toDataURL()])));
      },
      () => {}
    );
    return () => {
      gone = true;
      paint?.backdrop.remove();
      setDabs(null);
    };
  }, [narrow, ready, story]);

  const look = (event: PointerEvent<HTMLElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const frame = frameRef.current;
    if (still || !frame || event.pointerType !== 'mouse') return;
    const x = ((event.clientX - box.left) / box.width - 0.5) * 2;
    const y = ((event.clientY - box.top) / box.height - 0.5) * 2;
    frame.style.setProperty('--look-x', x.toFixed(3));
    frame.style.setProperty('--look-y', y.toFixed(3));
  };

  const title = plainPhrase(copy.title);
  const save = useCallback(
    async (draw: (card: KeepsakeInPicture) => Promise<Blob>, name: string) => {
      if (!card) return false;
      const result = await runExport(async (assertCurrent, admitOutput) => {
        const blob = await draw({ ...card, glare });
        assertCurrent();
        return exportPngBlob(blob, name, 'since-you-came', assertCurrent, admitOutput);
      });
      return result?.saved ?? false;
    },
    [card, glare, runExport]
  );
  const [canCopy] = useState(canCopyPictures);
  const copyCard = async () => {
    if (!card) return false;
    const done = await runExport(async (assertCurrent, admitOutput) => {
      await copyPngBlob(
        () => drawCardPicture(story, { ...card, glare }),
        assertCurrent,
        admitOutput
      );
      return true;
    });
    return done ?? false;
  };
  /* Only a card that can be lit can be filmed, and only where the device can write a film. */
  const lit = card?.fog ? card : null;
  const [encoding, setEncoding] = useState<Awaited<ReturnType<typeof clipEncoding>>>(null);
  useEffect(() => {
    if (!near) return undefined;
    let gone = false;
    void clipEncoding().then((found) => gone || setEncoding(found));
    return () => {
      gone = true;
    };
  }, [near]);
  const saveFilm = async (onProgress: (share: number) => void) => {
    const { layers, fog, hold } = lit ?? {};
    if (!layers || !fog || !hold || !encoding) return false;
    const letGo = hold();
    try {
      const result = await runExport(async (assertCurrent, admitOutput) => {
        const blob = await filmCard(
          { layers, fog, glare },
          (width, height) => paintBehind(story, width, height),
          encoding,
          onProgress,
          assertCurrent
        );
        assertCurrent();
        return exportVideoBlob(
          blob,
          cardCopy.print.name,
          'since-you-came',
          assertCurrent,
          admitOutput
        );
      });
      return result?.saved ?? false;
    } finally {
      letGo();
    }
  };
  const saveWhole = () =>
    save((inHand) => drawEnding(story, copy, workspace, inHand, narrow === true), title);

  return (
    <section
      ref={sectionRef}
      data-part="ending"
      onPointerMove={look}
      {...stylex.props(styles.section)}
    >
      <div
        ref={backdropRef}
        aria-hidden="true"
        {...stylex.props(styles.backdrop, dabs && styles.painted(BACKDROP_OPACITY))}
      />
      {layout ? (
        <div
          ref={frameRef}
          data-text-selectable
          {...stylex.props(
            styles.frame,
            styles.box('auto', 'auto', units(layout.width), units(layout.height))
          )}
        >
          {layout.sprites.map(({ kind, source, x, y, width, height, turn, depth, group }, i) => {
            const image = kind === 'dab' ? dabs?.get(source) : kind === 'tile' ? tile : source;
            return (
              <div
                key={i}
                aria-hidden="true"
                {...stylex.props(
                  styles.laid(inTurn(group)),
                  styles.untouched,
                  styles.box(units(x), units(y), units(width), units(height)),
                  !(seen && image) && styles.lifted
                )}
              >
                <div {...stylex.props(styles.leaning(lean(turn, depth)))}>
                  {image ? (
                    <img
                      src={image}
                      alt=""
                      draggable={false}
                      {...stylex.props(
                        styles.image,
                        kind === 'cup' && styles.cup,
                        kind === 'boat' && styles.boat,
                        kind === 'print' && styles.print(PRINT_PAPER)
                      )}
                    />
                  ) : null}
                </div>
              </div>
            );
          })}
          <div {...stylex.props(styles.placed, cardBox(layout.card))}>
            <KeepsakeCard
              story={story}
              copy={cardCopy}
              still={still}
              glare={glare}
              onReady={setCard}
            />
          </div>
          {layout.texts.map(({ role, lines, x, y, centred, group }, i) => {
            const Tag = role === 'title' || role === 'narrowTitle' ? 'h2' : 'p';
            const { size, leading, weight } = TYPE[role];
            return (
              <Tag
                key={i}
                {...stylex.props(
                  styles.laid(inTurn(group)),
                  styles.text,
                  styles.at(units(x), units(y)),
                  styles.type(units(size), units(leading), weight),
                  role === 'label' && styles.soft,
                  centred && styles.centred,
                  !seen && styles.unsaid
                )}
              >
                {lines.map((line, index) => (
                  <span key={index} {...stylex.props(styles.line)}>
                    {line}
                  </span>
                ))}
              </Tag>
            );
          })}
        </div>
      ) : null}
      <Reveal>
        <div {...stylex.props(after.actions, styles.actions)}>
          {card?.fog ? (
            <span {...stylex.props(styles.hint)}>
              {t('annualReview.keepsake.hint', 'The fog wipes off')}
            </span>
          ) : null}
          <ExportButton
            label={t('annualReview.ending.save', 'Save the whole picture')}
            doneLabel={t('annualReview.export.saved', 'Saved')}
            ready={card !== null}
            onExport={saveWhole}
          />
          <ExportButton
            label={t('annualReview.keepsake.save', 'Save the card')}
            doneLabel={t('annualReview.export.saved', 'Saved')}
            ready={card !== null}
            onExport={() => save((inHand) => drawCardPicture(story, inHand), cardCopy.print.name)}
          />
          {canCopy ? (
            <ExportButton
              label={t('annualReview.keepsake.copy', 'Copy the card')}
              doneLabel={t('annualReview.export.copied', 'Copied')}
              ready={card !== null}
              onExport={copyCard}
            />
          ) : null}
          {lit && encoding ? (
            <ExportButton
              label={t('annualReview.keepsake.film', 'Save as a short film')}
              doneLabel={t('annualReview.export.saved', 'Saved')}
              onExport={saveFilm}
            />
          ) : null}
          {lit ? (
            <Button variant="secondary" size="large" onClick={() => setGlare(!glare)}>
              {glare
                ? t('annualReview.keepsake.glareOff', 'Turn off the glare')
                : t('annualReview.keepsake.glareOn', 'Turn on the glare')}
            </Button>
          ) : null}
          <Button
            variant="secondary"
            size="large"
            aria-pressed={hidden}
            onClick={() => onHiddenChange(!hidden)}
          >
            {hidden
              ? t('annualReview.privacy.show', 'Show names and line counts')
              : t('annualReview.privacy.hide', 'Hide names and line counts')}
          </Button>
        </div>
      </Reveal>
    </section>
  );
}
