import { memo, useCallback, useState, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { parseDateKey, type StoryTokenDay, type StoryTokens } from '@/lib/annual-review';
import { after } from './after-film-styles';
import { paper } from './paper.stylex';
import { Phrase } from './phrase';
import { Reveal } from './reveal';
import type { StoryCopy } from './story-copy';
import type { StoryFormat } from './story-format';

const NARROW = '@container (max-width: 820px)';

/** One day in the drawing, and the room above it for the names of the months. */
const CELL = 20;
const HEAD = 24;
const DROP = 8.4;
/** A month name needs this many weeks to itself. */
const MONTH_WEEKS = 3;
/** Up to here the weeks lie under each other, like a page of a calendar. */
const FEW_WEEKS = 8;
/** A year is drawn in two halves, which a narrow sheet puts under each other. */
const HALF_YEAR = 27;
const SCALE = [0.14, 0.35, 0.6, 0.8, 1];

const styles = stylex.create({
  section: { paddingBottom: { default: '150px', [NARROW]: '110px' } },
  facts: {
    display: 'flex',
    flexWrap: 'wrap',
    columnGap: { default: '64px', [NARROW]: '32px' },
    rowGap: '18px',
    margin: 0,
  },
  factsBeside: { flexDirection: 'column', justifyContent: 'center' },
  /* Amounts can be hidden from further down; the page must not move under the reader. */
  factsRoom: { minHeight: '66px', marginTop: { default: '40px', [NARROW]: '26px' } },
  fact: { display: 'flex', flexDirection: 'column-reverse', justifyContent: 'flex-end' },
  figure: {
    margin: 0,
    fontSize: 'clamp(24px,2.3cqw,30px)',
    fontWeight: 600,
    lineHeight: 1.3,
    letterSpacing: '-.015em',
  },
  label: { color: paper.softInk, fontSize: '15px', lineHeight: 1.6 },
  year: {
    display: 'grid',
    marginTop: { default: '34px', [NARROW]: '26px' },
    rowGap: '14px',
    color: paper.indigo,
    touchAction: 'pan-y',
  },
  weeksAcross: (columns: string) => ({
    gridTemplateColumns: { default: columns, [NARROW]: '1fr' },
  }),
  most: (width: string) => ({ maxWidth: { default: width, [NARROW]: 'none' } }),
  few: { maxWidth: '336px', color: paper.indigo, touchAction: 'pan-y' },
  beside: { alignItems: 'center', marginTop: '34px' },
  drawing: { display: 'block', width: '100%', height: 'auto', overflow: 'visible' },
  month: { fill: paper.softInk, fontSize: { default: '13px', [NARROW]: '19px' } },
  noInk: { fill: paper.faintInk, opacity: 0.45 },
  foot: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: '24px',
    minHeight: '28px',
    marginTop: '14px',
    color: paper.softInk,
    fontSize: '15px',
  },
  scale: { display: 'flex', alignItems: 'center', gap: '6px', color: paper.softInk },
  scaleDrop: (opacity: number) => ({
    width: '12px',
    height: '12px',
    borderRadius: '50%',
    backgroundColor: paper.indigo,
    opacity,
  }),
});

type Weeks = StoryTokens['weeks'];

/** What it was spent on is told elsewhere; here is only how much, day by day. */
export function TokensSection({
  tokens,
  copy,
  format,
}: {
  readonly tokens: StoryTokens;
  readonly copy: NonNullable<StoryCopy['tokens']>;
  readonly format: StoryFormat;
}) {
  const { t } = useTranslation();
  const [day, setDay] = useState<StoryTokenDay | null>(null);
  const few = tokens.weeks.length <= FEW_WEEKS;
  const facts = (
    <dl {...stylex.props(styles.facts, few ? styles.factsBeside : styles.factsRoom)}>
      {copy.facts.map(({ figure, label }) => (
        <div key={label} {...stylex.props(styles.fact)}>
          <dt {...stylex.props(styles.label)}>{label}</dt>
          <dd {...stylex.props(styles.figure)}>{figure}</dd>
        </div>
      ))}
    </dl>
  );
  return (
    <section
      data-text-selectable
      data-part="tokens"
      {...stylex.props(after.section, styles.section)}
    >
      <div {...stylex.props(after.columns)}>
        <Reveal>
          <h2 {...stylex.props(after.title)}>
            <Phrase text={copy.title} />
          </h2>
        </Reveal>
        <Reveal delayed>
          <p {...stylex.props(after.body, after.soft)}>{copy.body}</p>
        </Reveal>
      </div>
      <Reveal>
        {few ? (
          <div {...stylex.props(after.columns, styles.beside)}>
            <FewWeeks weeks={tokens.weeks} label={copy.body} onPoint={setDay} />
            {facts}
          </div>
        ) : (
          <>
            {facts}
            <Year weeks={tokens.weeks} label={copy.body} format={format} onPoint={setDay} />
          </>
        )}
        <div {...stylex.props(styles.foot)}>
          <span aria-hidden="true">{day ? copy.describe(day) : null}</span>
          <span aria-hidden="true" {...stylex.props(styles.scale)}>
            {t('annualReview.tokens.less', 'Less')}
            {SCALE.map((heat) => (
              <i key={heat} {...stylex.props(styles.scaleDrop(heat))} />
            ))}
            {t('annualReview.tokens.more', 'More')}
          </span>
        </div>
      </Reveal>
    </section>
  );
}

function Drop({
  day,
  x,
  y,
}: {
  readonly day: StoryTokenDay;
  readonly x: number;
  readonly y: number;
}) {
  return day.heat > 0 ? (
    <circle cx={x} cy={y} r={DROP} fill="currentColor" opacity={day.heat} />
  ) : (
    <circle cx={x} cy={y} r={1.5} {...stylex.props(styles.noInk)} />
  );
}

type Pointing = (event: PointerEvent<SVGSVGElement>) => void;

/** Which column and row of a drawing the pointer is over. */
function cellAt(event: PointerEvent<SVGSVGElement>, columns: number, rows: number, head: number) {
  const box = event.currentTarget.getBoundingClientRect();
  const height = rows * CELL + head;
  return {
    column: Math.floor(((event.clientX - box.left) / box.width) * columns),
    row: Math.floor((((event.clientY - box.top) / box.height) * height - head) / CELL),
  };
}

const HalfYear = memo(function HalfYear({
  weeks,
  columns,
  months,
  onPoint,
}: {
  readonly weeks: Weeks;
  /** As wide as the other half, so their drops are the same size. */
  readonly columns: number;
  readonly months: ReadonlyArray<{ readonly week: number; readonly name: string }>;
  readonly onPoint: (day: StoryTokenDay | null) => void;
}) {
  const point: Pointing = (event) => {
    const { column, row } = cellAt(event, columns, 7, HEAD);
    onPoint(weeks[column]?.[row] ?? null);
  };
  return (
    <svg
      viewBox={`0 0 ${columns * CELL} ${7 * CELL + HEAD}`}
      aria-hidden="true"
      onPointerMove={point}
      onPointerDown={point}
      {...stylex.props(styles.drawing)}
    >
      {months.map(({ week, name }) => (
        <text key={week} x={week * CELL + CELL / 2 - DROP} y={14} {...stylex.props(styles.month)}>
          {name}
        </text>
      ))}
      {weeks.map((week, column) =>
        week.map((day, row) =>
          day ? (
            <Drop
              key={day.date}
              day={day}
              x={(column + 0.5) * CELL}
              y={HEAD + (row + 0.5) * CELL}
            />
          ) : null
        )
      )}
    </svg>
  );
});

const Year = memo(function Year({
  weeks,
  label,
  format,
  onPoint,
}: {
  readonly weeks: Weeks;
  readonly label: string;
  readonly format: StoryFormat;
  readonly onPoint: (day: StoryTokenDay | null) => void;
}) {
  const halves: Weeks[] =
    weeks.length > HALF_YEAR ? [weeks.slice(0, HALF_YEAR), weeks.slice(HALF_YEAR)] : [weeks];
  const leave = useCallback(() => onPoint(null), [onPoint]);
  return (
    <div
      role="img"
      aria-label={label}
      onPointerLeave={leave}
      {...stylex.props(
        styles.year,
        styles.weeksAcross(halves.map((half) => `${half.length}fr`).join(' ')),
        styles.most(`${weeks.length * 30}px`)
      )}
    >
      {halves.map((half, index) => (
        <HalfYear
          key={index}
          weeks={half}
          columns={half.length}
          months={monthsIn(half, format)}
          onPoint={onPoint}
        />
      ))}
    </div>
  );
});

/** Names a month over the first week that begins in it. */
function monthsIn(weeks: Weeks, format: StoryFormat) {
  const months: { week: number; name: string }[] = [];
  let before = '';
  weeks.forEach((days, week) => {
    const date = days.find((day) => day !== null)?.date;
    if (!date || date.slice(0, 7) === before) return;
    before = date.slice(0, 7);
    /* The scrap of a month the drawing begins with gives way to the next one. */
    if (months.length === 1 && week < MONTH_WEEKS) months.pop();
    if (week <= weeks.length - 2) months.push({ week, name: format.month(parseDateKey(date)) });
  });
  return months;
}

const FewWeeks = memo(function FewWeeks({
  weeks,
  label,
  onPoint,
}: {
  readonly weeks: Weeks;
  readonly label: string;
  readonly onPoint: (day: StoryTokenDay | null) => void;
}) {
  const point: Pointing = (event) => {
    const { column, row } = cellAt(event, 7, weeks.length, 0);
    onPoint(weeks[row]?.[column] ?? null);
  };
  return (
    <div role="img" aria-label={label} {...stylex.props(styles.few)}>
      <svg
        viewBox={`0 0 ${7 * CELL} ${weeks.length * CELL}`}
        aria-hidden="true"
        onPointerMove={point}
        onPointerDown={point}
        onPointerLeave={() => onPoint(null)}
        {...stylex.props(styles.drawing)}
      >
        {weeks.map((week, row) =>
          week.map((day, column) =>
            day ? (
              <Drop key={day.date} day={day} x={(column + 0.5) * CELL} y={(row + 0.5) * CELL} />
            ) : null
          )
        )}
      </svg>
    </div>
  );
});
