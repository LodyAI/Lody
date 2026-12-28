import {
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import type { AgentConfigCliType } from '@lody/shared';
import type { SinceYouCameStory } from '@/lib/annual-review';
import { parseDateKey } from '@/lib/annual-review';
import { AgentIcon } from '@/components/icons/agent-icon';
import {
  BOATS,
  CUP_OF_YOURS,
  cupsFor,
  deepWater,
  deskWood,
  FILM_ART,
  letter as letterArt,
} from '../art';
import { WayInContext } from '../opening/way-in';
import { Phrase, splitWords, WithLody, WithWorkspace } from '../phrase';
import type { StoryCopy } from '../story-copy';
import type { CalendarGrid } from './calendar-grid';
import type { DayFrame } from './day-frames';
import { Film } from './film';
import { film as styles } from './film-styles';
import { SCROLL_PER_UNIT } from './timeline';

const MOST_BOATS = 42;
const CUP_SLICES = 30;
/** Past this many characters a clock no longer fits in the large size. */
/** In narrow letters; an East Asian one is twice as wide. */
const SHORT_CLOCK = 6;
const widthOf = (label: string) => label.replace(/[\u2e80-\uffdc]/g, 'xx').length;
/** Moments above this depth lie in pale water, where light text would vanish. */
const SHALLOWS = 0.3;

const url = (source: string) => `url(${JSON.stringify(source)})`;

export type FilmHandle = { readonly replay: () => void; readonly prepareRest: () => void };

export type FilmViewProps = {
  readonly scrollerRef: RefObject<HTMLElement | null>;
  readonly handleRef: RefObject<FilmHandle | null>;
  readonly story: SinceYouCameStory;
  readonly copy: StoryCopy;
  readonly grid: CalendarGrid;
  readonly frames: readonly DayFrame[];
  readonly formatMonth: (date: Date) => string;
  readonly dark: boolean;
  readonly still: boolean;
  readonly onReplay: (days: { readonly from: number; readonly to: number } | null) => void;
  readonly onPlain: () => void;
};

export function FilmView(props: FilmViewProps) {
  const { scrollerRef, handleRef, story, copy, grid, frames, dark, still } = props;
  const { t } = useTranslation();
  const rootRef = useRef<HTMLElement>(null);

  /* New words must not restart the film, so it always asks for the latest. */
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });

  useEffect(() => {
    const root = rootRef.current;
    const scroller = scrollerRef.current;
    if (!root || !scroller) return undefined;
    const film = new Film({
      root,
      scroller,
      story,
      grid,
      frames,
      dark,
      still,
      art: FILM_ART,
      describe: (from, to) => latest.current.copy.describe(from, to),
      onReplay: (days) => latest.current.onReplay(days),
      onPlain: () => latest.current.onPlain(),
    });
    handleRef.current = film;
    return () => {
      handleRef.current = null;
      film.dispose();
    };
  }, [dark, frames, grid, handleRef, scrollerRef, still, story]);

  const wayInIsOver = useContext(WayInContext) === 'over';
  useEffect(() => {
    if (wayInIsOver) handleRef.current?.prepareRest();
  }, [dark, frames, grid, handleRef, scrollerRef, still, story, wayInIsOver]);

  return (
    <section ref={rootRef} data-part="film" {...stylex.props(styles.film)}>
      <div data-part="stage" {...stylex.props(styles.stage)}>
        <div data-part="pool" {...stylex.props(styles.pool)}>
          <div data-part="paper" {...stylex.props(styles.paper)}>
            <canvas
              data-part="painting"
              tabIndex={0}
              role="img"
              aria-label={t(
                'annualReview.painting.label',
                'A watercolor painted from every day you came. Use the left and right arrow keys to look at it stroke by stroke.'
              )}
              {...stylex.props(styles.canvas, styles.painting)}
            />
            <canvas
              data-part="veil"
              aria-hidden="true"
              {...stylex.props(styles.canvas, styles.veil)}
            />
            <div data-part="painting-tip" role="status" {...stylex.props(styles.tip)} />
          </div>
        </div>
        <canvas data-part="flood" aria-hidden="true" {...stylex.props(styles.flood)} />
        <FleetLayer count={story.mergedPrs} />
        <CalendarLayer
          story={story}
          copy={copy.calendar}
          grid={grid}
          formatMonth={props.formatMonth}
        />
        <SeaLayer copy={copy.peak} highlight={story.peak.highlight} dark={dark} />
        <canvas data-part="coral" aria-hidden="true" {...stylex.props(styles.coral)} />
        <WindowLayer />
        <DeskLayer story={story} copy={copy.cups} />
        <LetterLayer copy={copy.letter} />
        <div data-part="water" aria-hidden="true" {...stylex.props(styles.water)}>
          <div data-part="jellyfish" {...stylex.props(styles.jellyfish)}>
            <canvas data-part="jellyfish-canvas" {...stylex.props(styles.jellyfishCanvas)} />
          </div>
          {[0, 1, 2, 3, 4].map((index) => (
            <canvas
              key={index}
              data-part="young"
              width={150}
              height={150}
              {...stylex.props(styles.young)}
            />
          ))}
        </div>
        <Words copy={copy} />
        <div data-part="onward" data-on="false" {...stylex.props(styles.onward)}>
          <Button
            variant="ghost"
            size="small"
            shape="pill"
            onClick={() => {
              const scroller = scrollerRef.current;
              /* As far as the calendar. */
              const top = (scroller?.clientHeight ?? 0) * SCROLL_PER_UNIT;
              scroller?.scrollBy({ top, behavior: still ? 'instant' : 'smooth' });
            }}
          >
            {t('annualReview.onward', 'Scroll down')}
            <span aria-hidden="true" {...stylex.props(styles.onwardArrow)}>
              <ArrowDown size={14} strokeWidth={2} />
            </span>
          </Button>
        </div>
      </div>
    </section>
  );
}

const FleetLayer = memo(function FleetLayer({ count }: { readonly count: number }) {
  /* A small fleet shows a different boat each time; a large one repeats them unevenly. */
  const order = count < 6 ? [0, 2, 4, 1, 3] : [0, 3, 1, 5, 2, 4, 1, 4, 0, 2, 5, 3];
  return (
    <div aria-hidden="true" {...stylex.props(styles.overlay)}>
      <div data-part="fleet" {...stylex.props(styles.fleet)}>
        {Array.from({ length: Math.min(count, MOST_BOATS) }, (_, index) => (
          <span key={index} data-part="fleet-boat" {...stylex.props(styles.boat)}>
            <i {...stylex.props(styles.wake)} />
            <img
              src={BOATS[order[index % order.length]!]}
              alt=""
              draggable={false}
              {...stylex.props(styles.boatImage, styles.bobbing, styles.phase(index * -0.73))}
            />
          </span>
        ))}
      </div>
    </div>
  );
});

const CalendarLayer = memo(function CalendarLayer({
  story,
  copy,
  grid,
  formatMonth,
}: {
  readonly story: SinceYouCameStory;
  readonly copy: StoryCopy['calendar'];
  readonly grid: CalendarGrid;
  readonly formatMonth: (date: Date) => string;
}) {
  const few = grid.layout === 'few';
  const count = story.dayDates.length;
  const narrowColumns = count > 25 ? 7 : 5;
  /* Width per height that lets the whole calendar fit on the stage. */
  const fit = few
    ? ([
        8 / Math.max(3, Math.ceil(count / 8) * 1.12),
        narrowColumns / Math.max(3, Math.ceil(count / narrowColumns) * 1.18),
      ] as const)
    : ([31 / Math.max(6, grid.months.length + 0.4), 16 / (grid.months.length * 2.2)] as const);
  return (
    <div data-part="calendar" aria-hidden="true" {...stylex.props(styles.calendar)}>
      <div data-part="calendar-inner" {...stylex.props(styles.calendarInner(...fit))}>
        <div {...stylex.props(styles.calendarHead, styles.arriving)}>
          <h2 {...stylex.props(styles.heading, styles.sectionTitle)}>
            <Phrase text={copy.title} />
          </h2>
          <p {...stylex.props(styles.calendarBody)}>{copy.body}</p>
        </div>
        <div
          data-part="cells"
          {...stylex.props(styles.cells, few ? styles.cellsFew(narrowColumns) : styles.cellsMonths)}
        >
          <canvas data-part="dabs" {...stylex.props(styles.dabs)} />
          {few
            ? story.dayDates.map((date, index) => (
                <span key={date} data-part="cell" data-day={index} {...stylex.props(styles.cell)}>
                  <span
                    {...stylex.props(
                      styles.cellNumber,
                      styles.arriving,
                      !story.days[index] && styles.restNumber
                    )}
                  >
                    {parseDateKey(date).getDate()}
                  </span>
                </span>
              ))
            : grid.months.flatMap((month) => [
                <span key={month.key} {...stylex.props(styles.month, styles.arriving)}>
                  {formatMonth(month.date)}
                </span>,
                ...month.cells.map((index, day) => (
                  <span
                    key={`${month.key}-${day}`}
                    {...(index === null ? {} : { 'data-part': 'cell', 'data-day': index })}
                    {...stylex.props(styles.cell, day === 16 && styles.secondHalf)}
                  >
                    {index !== null && !story.days[index] ? (
                      <i {...stylex.props(styles.restDot)} />
                    ) : null}
                  </span>
                )),
              ])}
          <div data-part="calendar-tip" {...stylex.props(styles.tip)} />
        </div>
        <div {...stylex.props(styles.legend, styles.arriving)}>
          {copy.legend.map((name, index) => (
            <span key={index} {...stylex.props(styles.legendItem)}>
              <canvas
                data-part="legend-dab"
                data-pigment={index < story.pigments.names.length ? index : 3}
                width={66}
                height={66}
                {...stylex.props(styles.legendDab)}
              />
              {name}
            </span>
          ))}
          <span {...stylex.props(styles.legendHint)}>{copy.hint}</span>
        </div>
      </div>
    </div>
  );
});

const SeaLayer = memo(function SeaLayer({
  copy,
  highlight,
  dark,
}: {
  readonly copy: StoryCopy['peak'];
  readonly highlight: number;
  readonly dark: boolean;
}) {
  const last = Math.max(1, copy.moments.length - 1);
  return (
    <div data-part="sea" aria-hidden="true" {...stylex.props(styles.sea)}>
      <div
        {...stylex.props(
          styles.seaWater,
          dark && styles.seaWaterNight,
          styles.backdrop(url(deepWater))
        )}
      />
      <div {...stylex.props(styles.seaHead)}>
        <h2 {...stylex.props(styles.heading, styles.seaTitle)}>
          <Phrase text={copy.date} />
        </h2>
        <p {...stylex.props(styles.seaBody)}>
          <Phrase text={copy.body} />
        </p>
      </div>
      {copy.moments.map((moment, index) => (
        <p
          key={index}
          {...stylex.props(
            styles.momentRow,
            !dark && index / last < SHALLOWS && styles.momentInShallows,
            index === highlight && styles.momentHighlight,
            styles.moment(index, index / last)
          )}
        >
          <span
            {...stylex.props(styles.momentTime, index === highlight && styles.momentTimeHighlight)}
          >
            {moment.time}
          </span>
          <span>{moment.words}</span>
        </p>
      ))}
      <div {...stylex.props(styles.seabed)}>
        <h2 {...stylex.props(styles.heading, styles.seabedTime)}>{copy.stoppedAt}</h2>
        <p {...stylex.props(styles.seaBody)}>{copy.stopped}</p>
      </div>
    </div>
  );
});

const WindowLayer = memo(function WindowLayer() {
  return (
    <div data-part="world" aria-hidden="true" {...stylex.props(styles.world)}>
      {FILM_ART.skies.map((sky) => (
        <img
          key={sky}
          data-part="sky"
          src={sky}
          alt=""
          draggable={false}
          {...stylex.props(styles.worldLayer, styles.sky)}
        />
      ))}
      <canvas data-part="window" {...stylex.props(styles.worldLayer)} />
      <div {...stylex.props(styles.worldLayer, styles.worldShade)} />
    </div>
  );
});

const DeskLayer = memo(function DeskLayer({
  story,
  copy,
}: {
  readonly story: SinceYouCameStory;
  readonly copy: StoryCopy['cups'];
}) {
  const cups = useMemo(() => cupsFor(story.companions), [story.companions]);
  return (
    <>
      <div data-part="desk" aria-hidden="true" {...stylex.props(styles.desk)} />
      <div data-part="desktop" aria-hidden="true" {...stylex.props(styles.desktop)}>
        <div data-part="wood" {...stylex.props(styles.wood, styles.backdrop(url(deskWood)))} />
        <div data-part="cup" {...stylex.props(styles.cup)}>
          <div data-part="cup-body" {...stylex.props(styles.cupBody)}>
            {Array.from({ length: CUP_SLICES }, (_, index) => (
              <b
                key={index}
                {...stylex.props(styles.cupSlice((CUP_SLICES - 1 - index) / (CUP_SLICES - 1)))}
              />
            ))}
          </div>
          <img src={CUP_OF_YOURS} alt="" draggable={false} {...stylex.props(styles.cupImage)} />
          <div {...stylex.props(styles.tea)}>
            <canvas
              data-part="tea"
              width={360}
              height={360}
              {...stylex.props(styles.teaJellyfish)}
            />
            <i {...stylex.props(styles.steam, styles.phase(-5))} />
          </div>
          <p data-part="cup-label" {...stylex.props(styles.cupLabel)}>
            <strong {...stylex.props(styles.cupName)}>{copy.you}</strong>
            {copy.owner}
          </p>
        </div>
        {story.companions.map((companion, index) => (
          <div key={companion.label} data-part="cup" {...stylex.props(styles.cup)}>
            <img src={cups[index]} alt="" draggable={false} {...stylex.props(styles.cupImage)} />
            <div {...stylex.props(styles.tea)}>
              <i {...stylex.props(styles.steam, styles.phase(index % 2 ? -5 : 0))} />
            </div>
            <p
              data-part="cup-label"
              {...stylex.props(styles.cupLabel, index % 2 === 0 && styles.cupLabelOther)}
            >
              <strong {...stylex.props(styles.cupName)}>
                <AgentIcon
                  cliType={companion.cliType as AgentConfigCliType}
                  agentType={companion.agentType}
                  className={stylex.props(styles.cupIcon).className}
                />
                {companion.label}
              </strong>
              {copy.companions[index]}
            </p>
          </div>
        ))}
      </div>
      <div data-part="lamp" aria-hidden="true" {...stylex.props(styles.lamp)} />
    </>
  );
});

const LetterLayer = memo(function LetterLayer({ copy }: { readonly copy: StoryCopy['letter'] }) {
  const words = copy.words.split('|').flatMap(splitWords);
  return (
    <div data-part="letter" aria-hidden="true" {...stylex.props(styles.letter)}>
      <div data-part="sheet" {...stylex.props(styles.sheet)}>
        <img src={letterArt} alt="" draggable={false} {...stylex.props(styles.sheetImage)} />
        <canvas
          data-part="letter-jellyfish"
          width={420}
          height={420}
          {...stylex.props(styles.sheetJellyfish)}
        />
        <div data-part="page" {...stylex.props(styles.page, styles.firstPage)}>
          <p {...stylex.props(styles.letterNote)}>{copy.lead}</p>
          <h2 {...stylex.props(styles.heading, styles.letterWords)}>
            {words.map((word, index) => (
              <span key={index} data-part="stroke" {...stylex.props(styles.stroke)}>
                {word}
              </span>
            ))}
          </h2>
          <p {...stylex.props(styles.letterNote)}>{copy.startedAt}</p>
        </div>
        <div data-part="page" {...stylex.props(styles.page, styles.secondPage)}>
          <p data-part="reply" {...stylex.props(styles.letterNote, styles.besideJellyfish)}>
            {copy.later}
          </p>
          <h3 data-part="reply" {...stylex.props(styles.heading, styles.letterReply)}>
            <Phrase text={copy.lastWords} />
          </h3>
          <p data-part="reply" {...stylex.props(styles.letterNote)}>
            {copy.endedAt}
          </p>
          <p data-part="reply" {...stylex.props(styles.letterNote)}>
            {copy.lines}
          </p>
        </div>
      </div>
      <div data-part="origami" {...stylex.props(styles.origami)}>
        <div {...stylex.props(styles.half, styles.backdrop(url(letterArt)))} />
        <div data-part="origami-flap" {...stylex.props(styles.flap)}>
          <b {...stylex.props(styles.flapFace, styles.backdrop(url(letterArt)))} />
          <b {...stylex.props(styles.flapFace, styles.flapBack)} />
        </div>
        <div data-part="hat" {...stylex.props(styles.hat)}>
          <b {...stylex.props(styles.hatPart, styles.hatBody)} />
          <b data-part="hat-left" {...stylex.props(styles.hatPart, styles.hatLeft)} />
          <b data-part="hat-right" {...stylex.props(styles.hatPart, styles.hatRight)} />
          <b data-part="hat-brim" {...stylex.props(styles.hatPart, styles.hatBrim)} />
        </div>
      </div>
      <img
        data-part="boat-dry"
        src={BOATS[0]}
        alt=""
        draggable={false}
        {...stylex.props(styles.heldBoat, styles.dryBoat, styles.bobbing)}
      />
      <img
        data-part="boat-afloat"
        src={BOATS[0]}
        alt=""
        draggable={false}
        {...stylex.props(styles.heldBoat, styles.bobbing)}
      />
    </div>
  );
});

const Words = memo(function Words({ copy }: { readonly copy: StoryCopy }) {
  return (
    <div aria-hidden="true">
      <div data-part="text-hero" {...stylex.props(styles.text, styles.hero)}>
        <p {...stylex.props(styles.heroNote)}>
          <WithLody text={copy.hero.lead} />
        </p>
        <h1 {...stylex.props(styles.heading, styles.heroWords)}>
          <Phrase text={copy.hero.words} />
        </h1>
        <p {...stylex.props(styles.heroNote)}>
          <WithWorkspace text={copy.hero.today} workspace={copy.workspace} />
        </p>
      </div>
      <div data-part="text-day" {...stylex.props(styles.text, styles.day, styles.overPicture)}>
        {copy.frames.map((frame, index) => (
          <div key={index} data-part="day-frame" {...stylex.props(styles.dayFrame)}>
            {frame.label ? (
              <>
                <div
                  {...stylex.props(
                    styles.dayClock,
                    widthOf(frame.label) > SHORT_CLOCK && styles.dayClockLong
                  )}
                >
                  {frame.label}
                </div>
                <h2 {...stylex.props(styles.heading, styles.dayTitle)}>
                  <Phrase text={frame.title} />
                </h2>
                <p {...stylex.props(styles.dayBody)}>{frame.body}</p>
              </>
            ) : (
              <>
                <h2 {...stylex.props(styles.heading, styles.dayClosing)}>
                  <Phrase text={frame.title} />
                </h2>
                <p {...stylex.props(styles.dayBody, styles.dayClosingBody)}>{frame.body}</p>
              </>
            )}
          </div>
        ))}
      </div>
      <div
        data-part="text-cups"
        {...stylex.props(styles.text, styles.across, styles.cupsText, styles.overPicture)}
      >
        <h2 {...stylex.props(styles.heading, styles.acrossTitle)}>
          <Phrase text={copy.cups.title} />
        </h2>
        <p {...stylex.props(styles.acrossBody)}>{copy.cups.body}</p>
      </div>
      <div data-part="text-boats" {...stylex.props(styles.text, styles.across, styles.boatsText)}>
        <h2
          data-part="text-boats-title"
          {...stylex.props(styles.heading, styles.acrossTitle, styles.boatsTitle)}
        >
          <Phrase text={copy.boats} />
        </h2>
      </div>
    </div>
  );
});
