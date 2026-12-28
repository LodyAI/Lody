import type { TFunction } from 'i18next';
import {
  parseDateKey,
  resolveFeaturedReviewYear,
  toQuote,
  type JellyfishId,
  type PigmentIndex,
  type SinceYouCameStory,
  type StoryIdentity,
  type StoryProjects,
  type StoryQuotes,
  type StoryTokenDay,
  type StoryTokens,
  type StoryWorkspace,
} from '@/lib/annual-review';
import type { DayFrame } from './film/day-frames';
import type { KeepsakeText } from './keepsake/keepsake-layers';
import { createStoryFormat, type StoryFormat } from './story-format';
import { DAILY_STROKES } from './paint/composition';

/** Stands where the logo and name go, so each language can place them in its own sentence. */
export const LODY_MARK = '\uE000';

/** Stands before the workspace's name in a sentence, where its icon goes. */
export const WORKSPACE_MARK = '\uE001';

/** Until someone has come a few times there is no "usually" to speak of. */
const SETTLED_DAYS = 3;
const MOST_NAMES = 4;
const ENDING_PROJECTS = 4;
const ENDING_COMPANIONS = 3;
/** A longer name would make the line under the workspace small on the card. */
const CARD_NAME_LENGTH = 18;

export type FrameCopy = { readonly label: string; readonly title: string; readonly body: string };

/**
 * Every sentence on the page. `|` marks where a line may break. With `hidden`
 * on, nothing here names a workspace, a person, a project, a machine or anything that was typed,
 * and nothing says how many lines or tokens there were or what they cost.
 */
export type StoryCopy = {
  /** `null` when it may not be named. */
  readonly workspace: StoryWorkspace | null;
  readonly hero: { readonly lead: string; readonly words: string; readonly today: string };
  readonly calendar: {
    readonly title: string;
    readonly body: string;
    readonly hint: string;
    readonly legend: readonly string[];
  };
  readonly peak: {
    readonly date: string;
    readonly body: string;
    readonly moments: ReadonlyArray<{ readonly time: string; readonly words: string }>;
    readonly stoppedAt: string;
    readonly stopped: string;
  };
  readonly frames: readonly FrameCopy[];
  readonly cups: {
    readonly title: string;
    readonly body: string;
    readonly you: string;
    readonly owner: string;
    readonly companions: readonly string[];
  };
  readonly letter: {
    readonly lead: string;
    readonly words: string;
    readonly startedAt: string;
    readonly later: string;
    readonly lastWords: string;
    readonly endedAt: string;
    readonly lines: string | null;
  };
  readonly boats: string;
  readonly painting: { readonly title: string; readonly body: string };
  /** `null` when this workspace has no usage to read, or the person has used none. */
  readonly tokens: {
    readonly title: string;
    readonly body: string;
    /** Empty when amounts may not be shown. */
    readonly facts: readonly EndingFact[];
    readonly describe: (day: StoryTokenDay) => string;
  } | null;
  readonly postcard: {
    readonly name: string;
    readonly line: string;
    readonly title: string;
    readonly why: string;
    readonly summary: string;
    /** Which workspace it was sent from. */
    readonly from: string | null;
  };
  readonly keepsake: {
    /** What the card says, for someone who cannot see it. */
    readonly label: string;
    readonly print: KeepsakeText;
  };
  readonly ending: EndingCopy;
  readonly describe: (
    from: number,
    to: number
  ) => { readonly title: string; readonly lines: readonly string[] };
};

export type EndingFact = { readonly figure: string; readonly label: string };
/** Everything together, lying around the card. What there is nothing to say about is `null`. */
export type EndingCopy = {
  readonly workspace: string | null;
  readonly title: string;
  readonly came: EndingFact;
  readonly lines: EndingFact | null;
  readonly tokens: EndingFact | null;
  readonly merged: EndingFact | null;
  readonly beside: EndingFact;
  readonly peak: EndingFact | null;
  readonly hour: EndingFact | null;
  /** How many projects, when they may not be named. */
  readonly opened: EndingFact | null;
  /** `null` when there are none, or when they may not be named. */
  readonly projects: {
    readonly title: string;
    readonly rows: ReadonlyArray<{
      readonly name: string;
      readonly days: string;
      readonly pigment: PigmentIndex | null;
    }>;
  } | null;
};

export type StoryCopyInput = {
  readonly story: SinceYouCameStory;
  readonly identity: StoryIdentity | null;
  readonly frames: readonly DayFrame[];
  readonly quotes: StoryQuotes;
  readonly tokens?: StoryTokens | null;
  readonly hidden: boolean;
  readonly locale: string;
  readonly t: TFunction;
};

export function createUnits(t: TFunction, format: StoryFormat) {
  return {
    days: (count: number) =>
      t('annualReview.unit.days', '{{n}} days', { count, n: format.number(count) }),
    nights: (count: number) =>
      t('annualReview.unit.nights', '{{n}} nights', { count, n: format.number(count) }),
    mornings: (count: number) =>
      t('annualReview.unit.mornings', '{{n}} mornings', { count, n: format.number(count) }),
    sessions: (count: number) =>
      t('annualReview.unit.sessions', '{{n}} sessions', { count, n: format.number(count) }),
    messages: (count: number) =>
      t('annualReview.unit.messages', '{{n}} messages', { count, n: format.number(count) }),
    projects: (count: number) =>
      t('annualReview.unit.projects', '{{n}} projects', { count, n: format.number(count) }),
    helpers: (count: number) =>
      t('annualReview.unit.helpers', '{{n}} helpers', { count, n: format.number(count) }),
    boats: (count: number) =>
      t('annualReview.unit.boats', '{{n}} paper boats', { count, n: format.number(count) }),
    lines: (count: number) =>
      t('annualReview.unit.lines', '{{n}} lines', { count, n: format.number(count) }),
    tokens: (count: number) =>
      t('annualReview.unit.tokens', '{{n}} tokens', { n: format.amount(count) }),
  };
}

export function buildStoryCopy(input: StoryCopyInput): StoryCopy {
  const { story, quotes, hidden, t } = input;
  const { peak, routine, deepest } = story;
  const format = createStoryFormat(input.locale);
  const units = createUnits(t, format);
  const settled = story.activeDays >= SETTLED_DAYS;
  /** A title is shown like a quote, and only when names are not hidden. */
  const say = (text: string | null | undefined) => (hidden || !text ? null : toQuote(text));
  const lodyMark = { lody: LODY_MARK };
  const identity = hidden ? null : input.identity;
  const workspace = identity?.workspace ?? null;
  const day = format.number(story.dayDates.length);

  const firstDay = story.dayDates.length === 1;
  const today = firstDay
    ? t('annualReview.hero.firstDay', 'Today is the first day.')
    : t('annualReview.hero.today', 'Today is day {{day}}.', { day });
  const todayIn = (name: string) => {
    const place = { workspace: WORKSPACE_MARK + format.beside(name) };
    return firstDay
      ? t('annualReview.hero.firstDayIn', 'Today is the first day in {{workspace}}.', place)
      : t('annualReview.hero.todayIn', 'Today is day {{day}} in {{workspace}}.', {
          day,
          ...place,
        });
  };

  const firstDate = format.day(story.firstAt);
  const hero: StoryCopy['hero'] = {
    lead: quotes.firstWords
      ? t('annualReview.hero.lead', 'The first thing you said to {{lody}}, {{date}}', {
          date: firstDate,
          ...lodyMark,
        })
      : t('annualReview.hero.leadTitle', 'Your first session with {{lody}}, {{date}}', {
          date: firstDate,
          ...lodyMark,
        }),
    words:
      say(quotes.firstWords) ??
      say(story.first.title) ??
      t('annualReview.hero.hidden', 'A sentence only you remember'),
    today: workspace ? todayIn(workspace.name) : today,
  };

  const secretProjects = [
    t('annualReview.calendar.hidden.first', 'The project at hand'),
    t('annualReview.calendar.hidden.second', 'Another project'),
    t('annualReview.calendar.hidden.third', 'And one more'),
  ];
  const calendar: StoryCopy['calendar'] = {
    title:
      story.activeDays === 1
        ? t('annualReview.calendar.titleFirst', 'The first day|is on the paper')
        : t('annualReview.calendar.title', 'Since then,|{{days}} have|taken on color', {
            days: units.days(story.activeDays),
          }),
    body:
      story.dayDates.length === 1
        ? t('annualReview.calendar.bodyFirst', 'Come tomorrow, and another will bloom beside it.')
        : story.longestStreak >= SETTLED_DAYS
          ? t(
              'annualReview.calendar.bodyStreak',
              'On busy days there is more water in the brush. Your longest run was {{days}}. The empty places are you, resting.',
              { days: units.days(story.longestStreak) }
            )
          : t(
              'annualReview.calendar.body',
              'On busy days there is more water in the brush. The empty places are you, resting.'
            ),
    hint: t('annualReview.calendar.hint', 'Point at a day to remember it'),
    legend: [
      ...story.pigments.names.map((name, index) =>
        hidden && story.pigments.basis === 'project' ? secretProjects[index]! : name
      ),
      ...(story.pigments.hasOther && story.pigments.names.length > 0
        ? [t('annualReview.calendar.other', 'Everything else')]
        : []),
    ],
  };

  const weekend = [0, 6].includes(parseDateKey(peak.date).getDay());
  const peakSessions = units.sessions(peak.sessions);
  const showLines = !hidden && peak.lines > 0;
  const peakCopy: StoryCopy['peak'] = {
    date: format.dayWithWeekday(peak.date),
    body: !settled
      ? t('annualReview.peak.early', 'So far,|this is as deep as you have gone.')
      : weekend
        ? t('annualReview.peak.weekend', 'It was meant to be a day off.|You never went deeper.')
        : t(
            'annualReview.peak.weekday',
            'It began as an ordinary {{weekday}}.|You never went deeper.',
            { weekday: format.weekday(peak.date) }
          ),
    moments: peak.moments.map((moment) => ({
      time: format.clock(moment.at),
      words:
        say(moment.title) ??
        t('annualReview.peak.with', 'With {{agent}}', { agent: moment.companion }),
    })),
    stoppedAt: format.spokenClock(quotes.peakStoppedAt ?? peak.stoppedAt),
    stopped: peak.isToday
      ? t('annualReview.peak.today', 'That is today so far. {{sessions}}.', {
          sessions: peakSessions,
        })
      : showLines
        ? t('annualReview.peak.stoppedLines', 'You stopped here. {{sessions}}, {{lines}}.', {
            sessions: peakSessions,
            lines: units.lines(peak.lines),
          })
        : t('annualReview.peak.stopped', 'You stopped here. {{sessions}}.', {
            sessions: peakSessions,
          }),
  };

  const { projects } = story;
  const mainProjectCopy = ({ all, main }: StoryProjects): FrameCopy => {
    const name = { project: main.name };
    const from = format.dayOfStay(main.firstAt, story.now);
    const to = format.dayOfStay(main.lastAt, story.now);
    const sessions = units.sessions(main.sessions);
    const body =
      from === to
        ? t('annualReview.window.project.oneDay', 'On {{from}}, {{sessions}}.', { from, sessions })
        : t('annualReview.window.project.body', 'From {{from}} to {{to}}, {{sessions}}.', {
            from,
            to,
            sessions,
          });
    const merged =
      main.mergedPrs > 0
        ? t('annualReview.window.project.merged', '{{n}} pull requests were merged.', {
            count: main.mergedPrs,
            n: format.number(main.mergedPrs),
          })
        : '';
    return {
      label: units.days(main.days),
      title:
        all.length === 1
          ? hidden
            ? t('annualReview.window.project.onlyHidden', 'All for|one project')
            : t('annualReview.window.project.only', 'All for|{{project}}', name)
          : hidden
            ? t('annualReview.window.project.hidden', 'You came most|for one project')
            : t('annualReview.window.project.title', 'You came most|for {{project}}', name),
      body: format.sentences([body, merged]),
    };
  };
  const rhythmCopy = (): FrameCopy => {
    const times = {
      from: format.clockOfMinute(routine.sitDown),
      to: format.clockOfMinute(routine.leave),
    };
    const late = routine.afterMidnight;
    return {
      label: '',
      title: settled
        ? t(
            'annualReview.window.rhythm.title',
            'All these days, you mostly|sat down at {{from}}|and left at {{to}}.',
            times
          )
        : t(
            'annualReview.window.rhythm.early',
            'You sat down at {{from}}.|The last word came at {{to}}.',
            times
          ),
      body: late
        ? t(
            'annualReview.window.rhythm.late',
            'On {{nights}} you were still here past midnight. The latest you began something new was {{time}}.',
            { nights: units.nights(late.nights), time: format.spokenClock(late.latestAt) }
          )
        : settled
          ? t('annualReview.window.rhythm.asleep', 'You never began anything after midnight. Good.')
          : '',
    };
  };
  const frameCopy = ({ kind }: DayFrame): FrameCopy => {
    switch (kind) {
      case 'projects': {
        const names = projects!.all.map(({ name }) => name);
        return {
          label: units.projects(names.length),
          title: t('annualReview.window.projects.title', 'So many things|you have opened here'),
          body: hidden
            ? t(
                'annualReview.window.projects.hidden',
                'Each of them has its own color on the paper.'
              )
            : names.length > MOST_NAMES
              ? t('annualReview.window.projects.more', '{{projects}}, and others.', {
                  projects: names.slice(0, MOST_NAMES).join(t('annualReview.window.comma', ', ')),
                })
              : t('annualReview.window.projects.body', '{{projects}}.', {
                  projects: format.list(names),
                }),
        };
      }
      case 'main':
        return mainProjectCopy(projects!);
      case 'shift': {
        const { from, to, month } = projects!.shift!;
        return {
          label: format.monthOfStay(month, story.now),
          title: hidden
            ? t('annualReview.window.shift.hidden', 'Another project|took over')
            : t('annualReview.window.shift.title', '{{project}}|took over', { project: to }),
          body: hidden
            ? t('annualReview.window.shift.hiddenBody', 'Until then you mostly came for another.')
            : t('annualReview.window.shift.body', 'Until then you mostly came for {{project}}.', {
                project: from,
              }),
        };
      }
      case 'pause': {
        const { project, days, pausedAt, resumedAt } = projects!.pause!;
        return {
          label: units.days(days),
          title: hidden
            ? t('annualReview.window.return.hidden', 'You put a project down,|and came back to it')
            : t('annualReview.window.return.title', 'You put {{project}} down,|and came back', {
                project,
              }),
          body: t('annualReview.window.return.body', 'Left on {{from}}, picked up on {{to}}.', {
            from: format.dayOfStay(pausedAt, story.now),
            to: format.dayOfStay(resumedAt, story.now),
          }),
        };
      }
      case 'streak': {
        const { project, days, firstAt, lastAt } = projects!.streak!;
        return {
          label: units.days(days),
          title: hidden
            ? t('annualReview.window.streak.hidden', 'In a row,|on one project')
            : t('annualReview.window.streak.title', 'In a row,|on {{project}}', { project }),
          body: t(
            'annualReview.window.streak.body',
            'From {{from}} to {{to}} you did not miss a day.',
            {
              from: format.dayOfStay(firstAt, story.now),
              to: format.dayOfStay(lastAt, story.now),
            }
          ),
        };
      }
      case 'pair': {
        const { projects: pair, days } = projects!.pair!;
        return {
          label: units.days(days),
          title: hidden
            ? t('annualReview.window.together.hidden', 'Two projects,|on the same day')
            : t('annualReview.window.together.title', '{{projects}},|on the same day', {
                projects: format.list(pair),
              }),
          body: t('annualReview.window.together.body', 'Neither had to wait for the other.'),
        };
      }
      case 'partner': {
        const { project, companion, sessions, of } = projects!.partner!;
        return {
          label: companion,
          title: hidden
            ? t('annualReview.window.partner.hidden', 'The one you call|for one of the projects')
            : t('annualReview.window.partner.title', 'The one you call|for {{project}}', {
                project,
              }),
          body: t(
            'annualReview.window.partner.body',
            '{{n}} of the {{total}} sessions there were with it.',
            { n: format.number(sessions), total: format.number(of) }
          ),
        };
      }
      case 'night': {
        const { day, night } = projects!.night!;
        return {
          label: t('annualReview.window.night.label', 'After dark'),
          title: hidden
            ? t('annualReview.window.night.hidden', 'You come for|another project')
            : t('annualReview.window.night.title', 'You come|for {{project}}', { project: night }),
          body: hidden
            ? t('annualReview.window.night.hiddenBody', 'The daytime belongs to something else.')
            : t('annualReview.window.night.body', 'The daytime belongs to {{project}}.', {
                project: day,
              }),
        };
      }
      case 'helpers':
        return {
          label: units.helpers(routine.helpers!.most),
          title: t('annualReview.window.helpers.title', 'You shared out|some of the work'),
          body: t(
            'annualReview.window.helpers.body',
            'That is the most one session ever called in.'
          ),
        };
      case 'rhythm':
        return rhythmCopy();
    }
  };

  const cups: StoryCopy['cups'] = {
    title: t('annualReview.cups.title', '{{n}} cups on the desk,|one of them yours', {
      n: format.number(story.companions.length + 1),
    }),
    body:
      hidden || story.machines.length === 0
        ? t('annualReview.cups.near', 'They were never out of reach.')
        : story.machines.length === 1
          ? t('annualReview.cups.oneMachine', 'They sat with you at {{machine}}.', {
              machine: story.machines[0],
            })
          : t('annualReview.cups.machines', 'You moved between {{machines}}.', {
              machines: format.list(story.machines),
            }),
    you: t('annualReview.cups.you', 'You'),
    owner: t('annualReview.cups.owner', 'Whose desk this is'),
    companions: story.companions.map(({ sessions }) =>
      t('annualReview.cups.sessions', '{{sessions}} with you', {
        sessions: units.sessions(sessions),
      })
    ),
  };

  const endedAt = quotes.deepestEndedAt ?? deepest.endedAt;
  const daysLater = Math.floor((endedAt - deepest.startedAt) / 86_400_000);
  const rounds = quotes.deepestRounds ?? 0;
  const passed =
    daysLater >= 1 && rounds > 1
      ? t('annualReview.letter.daysAndMessages', '{{days}} and {{messages}} later', {
          days: units.days(daysLater),
          messages: units.messages(rounds),
        })
      : daysLater >= 1 || rounds > 1
        ? t('annualReview.letter.later', '{{span}} later', {
            span: daysLater >= 1 ? units.days(daysLater) : units.messages(rounds),
          })
        : t('annualReview.letter.afterwards', 'And afterwards');
  const letter: StoryCopy['letter'] = {
    lead:
      deepest.basis === 'lines'
        ? t('annualReview.letter.leadLines', 'Your biggest change began like this')
        : t('annualReview.letter.leadSpan', 'The one you stayed with longest began like this'),
    words:
      say(quotes.deepestFirst) ??
      say(deepest.title) ??
      t('annualReview.letter.hidden', 'Something|you cared about'),
    startedAt: format.dayAndClock(deepest.startedAt),
    later: passed,
    lastWords:
      say(quotes.deepestLast) ?? t('annualReview.letter.leftHere', 'This is where|you left it.'),
    endedAt: format.dayAndClock(endedAt),
    lines:
      hidden || deepest.lines === 0
        ? null
        : t('annualReview.letter.lines', '{{lines}} changed in all.', {
            lines: units.lines(deepest.lines),
          }),
  };

  const reddest = format.dayKey(peak.date);
  const painting: StoryCopy['painting'] = {
    title:
      story.activeDays === 1
        ? t('annualReview.painting.titleFirst', 'Your painting|starts here')
        : t('annualReview.painting.title', 'Put together,|the days are this painting'),
    body:
      story.dayDates.length <= DAILY_STROKES
        ? t(
            'annualReview.painting.daily',
            'Each day you come adds a stroke. When you rest, the paper stays bare. The reddest place is {{date}}.',
            { date: reddest }
          )
        : t(
            'annualReview.painting.weekly',
            'A stroke a day for the first two months, a stroke a week after that. When you rest, the paper stays bare. The reddest place is the week of {{date}}.',
            { date: reddest }
          ),
  };

  const jellyfish = jellyfishCopy(story, t, format, units);
  const usualHour = t('annualReview.ending.hourFigure', '{{hour}}', {
    hour: format.spokenHour(routine.busiestHour),
  });
  /* The usual hour may well be an afternoon, which a night or a dawn on the card would deny. */
  const hours =
    story.jellyfish === 'night-architect'
      ? units.nights(story.facts.lateNights)
      : story.jellyfish === 'dawn-walker'
        ? units.mornings(story.facts.earlyMornings)
        : usualHour;
  const print: KeepsakeText = {
    workspace,
    days: day,
    /* In January the days are still last year's, unless they only began then. */
    year: String(
      Math.max(
        resolveFeaturedReviewYear(new Date(story.now)),
        parseDateKey(story.dayDates[0]!).getFullYear()
      )
    ),
    today: identity?.person
      ? t('annualReview.keepsake.owner', '{{name}}, day {{day}}', {
          name: format.beside(clip(identity.person, CARD_NAME_LENGTH)),
          day,
        })
      : today,
    name: jellyfish.name,
    line: jellyfish.line,
    facts: [
      units.sessions(story.sessions),
      ...(story.mergedPrs > 0 ? [units.boats(story.mergedPrs)] : []),
      hours,
    ],
  };
  return {
    workspace,
    hero,
    calendar,
    peak: peakCopy,
    frames: input.frames.map(frameCopy),
    cups,
    letter,
    boats:
      story.mergedPrs > 0
        ? t('annualReview.boats.merged', '{{n}} pull requests merged,|each folded into a boat', {
            count: story.mergedPrs,
            n: format.number(story.mergedPrs),
          })
        : t('annualReview.boats.none', 'Folded into a paper boat|and set on the water'),
    painting,
    tokens: tokensCopy(input, format, units),
    postcard: {
      ...jellyfish,
      title: t('annualReview.postcard.title', 'Beside you all along:|{{name}}', {
        name: jellyfish.name,
      }),
      summary: t(
        'annualReview.postcard.summary',
        'From {{date}} to today: {{days}}, {{sessions}}. The hour you came most often: {{hour}}.',
        {
          date: format.day(story.firstAt),
          days: units.days(story.dayDates.length),
          sessions: units.sessions(story.sessions),
          hour: format.spokenHour(routine.busiestHour),
        }
      ),
      from: workspace
        ? t('annualReview.postcard.from', 'From {{workspace}}', { workspace: workspace.name })
        : null,
    },
    keepsake: {
      label: [
        ...(workspace ? [`${workspace.name}.`] : []),
        print.today,
        print.name,
        print.line,
        print.facts.join(t('annualReview.window.comma', ', ')),
      ].join(' '),
      print,
    },
    ending: endingCopy(input, format, units, usualHour),
    describe: (from, to) => {
      const days = story.days.slice(from, to + 1).filter((day) => day !== null);
      const sessions = days.reduce((sum, day) => sum + day.sessions, 0);
      const fullest = days.reduce<(typeof days)[number] | undefined>(
        (best, day) => (!best || day.sessions > best.sessions ? day : best),
        undefined
      );
      return {
        title: format.range(story.dayDates[from]!, story.dayDates[to]!),
        lines: [
          from === to
            ? units.sessions(sessions)
            : t('annualReview.tip.stretch', '{{days}} here, {{sessions}}', {
                days: units.days(days.length),
                sessions: units.sessions(sessions),
              }),
          say(fullest?.project),
          say(fullest?.title),
        ].filter((line) => line !== null),
      };
    },
  };
}

function tokensCopy(
  { story, tokens, hidden, t }: StoryCopyInput,
  format: StoryFormat,
  units: ReturnType<typeof createUnits>
): StoryCopy['tokens'] {
  if (!tokens) return null;
  const dayOf = (date: string) => format.dayOfStay(parseDateKey(date).getTime(), story.now);
  const { busiest } = tokens;
  return {
    title: t('annualReview.tokens.title', 'And this is the ink|it took'),
    body: t(
      'annualReview.tokens.body',
      'A drop for every day. The darker it is, the more tokens went into that day.'
    ),
    facts: hidden
      ? []
      : [
          {
            figure: units.tokens(tokens.tokens),
            label: t('annualReview.tokens.total', 'used by you and your agents'),
          },
          ...(tokens.costUSD > 0
            ? [
                {
                  figure: format.dollars(tokens.costUSD),
                  label: tokens.costIsPartial
                    ? t(
                        'annualReview.tokens.partialCost',
                        'estimated cost, for the models that have a price'
                      )
                    : t('annualReview.tokens.cost', 'estimated cost'),
                },
              ]
            : []),
          {
            figure: dayOf(busiest.date),
            label: t('annualReview.tokens.busiest', 'the inkiest day, {{tokens}}', {
              tokens: units.tokens(busiest.tokens),
            }),
          },
        ],
    describe: ({ date, tokens: used, costUSD }) => {
      if (hidden) return dayOf(date);
      if (used === 0) {
        return t('annualReview.tokens.rest', '{{date}}, no ink at all', { date: dayOf(date) });
      }
      const words = { date: dayOf(date), tokens: units.tokens(used) };
      return costUSD > 0
        ? t('annualReview.tokens.dayWithCost', '{{date}}, {{tokens}}, about {{cost}}', {
            ...words,
            cost: format.dollars(costUSD),
          })
        : t('annualReview.tokens.day', '{{date}}, {{tokens}}', words);
    },
  };
}

function endingCopy(
  { story, identity, tokens, hidden, t }: StoryCopyInput,
  format: StoryFormat,
  units: ReturnType<typeof createUnits>,
  usualHour: string
): EndingCopy {
  const { projects, pigments, peak, companions } = story;
  const settled = story.activeDays >= SETTLED_DAYS;
  const lines = story.days.reduce((sum, day) => sum + (day?.lines ?? 0), 0);
  const shortLines = format.compact(lines);
  const nearest = companions.slice(0, ENDING_COMPANIONS);
  return {
    workspace: hidden ? null : (identity?.workspace.name ?? null),
    title:
      story.activeDays === 1
        ? t('annualReview.ending.titleFirst', 'The first day,|on its own page')
        : t('annualReview.ending.title', 'These days,|all on one page'),
    came: {
      figure: units.days(story.activeDays),
      label:
        story.longestStreak >= SETTLED_DAYS
          ? t('annualReview.ending.cameStreak', 'you were here, {{days}} in a row at the longest', {
              days: units.days(story.longestStreak),
            })
          : t('annualReview.ending.came', 'you were here'),
    },
    lines:
      hidden || lines === 0
        ? null
        : {
            figure: format.tidy(
              t('annualReview.unit.lines', '{{n}} lines', {
                /* A shortened figure takes the word of the round number it stands for. */
                count: shortLines === format.number(lines) ? lines : Math.round(lines / 100) * 100,
                n: shortLines,
              })
            ),
            label: t('annualReview.ending.lines', 'changed along the way'),
          },
    /* Never the cost: this picture is made to be sent on. */
    tokens:
      hidden || !tokens
        ? null
        : {
            figure: units.tokens(tokens.tokens),
            label: t('annualReview.ending.tokens', 'the ink of these days'),
          },
    merged:
      story.mergedPrs === 0
        ? null
        : {
            figure: t('annualReview.ending.merged', '{{n}} PRs', {
              count: story.mergedPrs,
              n: format.number(story.mergedPrs),
            }),
            label: t('annualReview.ending.mergedLabel', 'merged, each one a paper boat'),
          },
    beside: {
      /* A name stays in one piece. */
      figure: format.list(nearest.map(({ label }) => label.replaceAll(' ', '\u00a0'))),
      label: t('annualReview.ending.companions', 'beside you for {{sessions}}', {
        sessions: units.sessions(nearest.reduce((sum, { sessions }) => sum + sessions, 0)),
      }),
    },
    peak: settled
      ? {
          figure: format.dayOfStay(parseDateKey(peak.date).getTime(), story.now),
          label: t('annualReview.ending.peak', 'the deepest day, {{sessions}}', {
            sessions: units.sessions(peak.sessions),
          }),
        }
      : null,
    hour: settled
      ? { figure: usualHour, label: t('annualReview.ending.hour', 'when you came most often') }
      : null,
    opened:
      hidden && projects
        ? {
            figure: units.projects(projects.all.length),
            label: t('annualReview.ending.projectsHidden', 'opened here'),
          }
        : null,
    projects:
      hidden || !projects
        ? null
        : {
            title: t('annualReview.ending.projects', 'What you came for most'),
            rows: projects.all.slice(0, ENDING_PROJECTS).map(({ name, days }) => {
              const pigment = pigments.basis === 'project' ? pigments.names.indexOf(name) : -1;
              return {
                name,
                days: units.days(days),
                pigment:
                  pigments.basis === 'agent' ? null : ((pigment < 0 ? 3 : pigment) as PigmentIndex),
              };
            }),
          },
  };
}

const clip = (name: string, length: number): string => {
  const chars = [...name];
  return chars.length <= length
    ? name
    : `${chars
        .slice(0, length - 1)
        .join('')
        .trimEnd()}…`;
};

type JellyfishCopy = { readonly name: string; readonly line: string; readonly why: string };

function jellyfishCopy(
  story: SinceYouCameStory,
  t: TFunction,
  format: StoryFormat,
  units: ReturnType<typeof createUnits>
): JellyfishCopy {
  const { facts, deepest } = story;
  const kinds: Record<JellyfishId, () => JellyfishCopy> = {
    'night-architect': () => ({
      name: t('annualReview.jellyfish.nightArchitect.name', 'The Night Architect'),
      line: t(
        'annualReview.jellyfish.nightArchitect.line',
        'When the city turns its lights off, yours comes on.'
      ),
      why: t(
        'annualReview.jellyfish.nightArchitect.why',
        'It remembers {{nights}} when the windows around you had gone dark and you were still here. So it always carries a lantern.',
        { nights: units.nights(facts.lateNights) }
      ),
    }),
    conductor: () => ({
      name: t('annualReview.jellyfish.conductor.name', 'The Conductor'),
      line: t(
        'annualReview.jellyfish.conductor.line',
        'Others wait for one answer. You wait for a whole flock.'
      ),
      why: t(
        'annualReview.jellyfish.conductor.why',
        'It remembers the time a single session called in {{n}} helpers. So paper birds always fly beside it.',
        { n: format.number(facts.mostHelpers) }
      ),
    }),
    'dawn-walker': () => ({
      name: t('annualReview.jellyfish.dawnWalker.name', 'The Dawn Walker'),
      line: t(
        'annualReview.jellyfish.dawnWalker.line',
        'Before it is quite light, you are already some way along.'
      ),
      why: t(
        'annualReview.jellyfish.dawnWalker.why',
        'It remembers {{mornings}} when you sat down before nine. So a few early birds always follow it.',
        { mornings: units.mornings(facts.earlyMornings) }
      ),
    }),
    'ribbon-weaver': () => ({
      name: t('annualReview.jellyfish.ribbonWeaver.name', 'The Ribbon Weaver'),
      line: t(
        'annualReview.jellyfish.ribbonWeaver.line',
        'You listen to whoever is right, and weave it into something of your own.'
      ),
      why: t(
        'annualReview.jellyfish.ribbonWeaver.why',
        'It remembers all the different cups on your desk, and that you never listened to only one. So it is always weaving ribbons of different colors.'
      ),
    }),
    'branch-gardener': () => ({
      name: t('annualReview.jellyfish.branchGardener.name', 'The Branch Gardener'),
      line: t(
        'annualReview.jellyfish.branchGardener.line',
        'A branch for everything, so nothing crowds anything else.'
      ),
      why: t(
        'annualReview.jellyfish.branchGardener.why',
        'It remembers {{days}} when you gave the work a branch of its own. So it lives in a tree.',
        { days: units.days(facts.branchDays) }
      ),
    }),
    'fleet-pilot': () => ({
      name: t('annualReview.jellyfish.fleetPilot.name', 'The Fleet Pilot'),
      line: t('annualReview.jellyfish.fleetPilot.line', 'While you sleep, the boats sail on.'),
      why: t(
        'annualReview.jellyfish.fleetPilot.why',
        'It remembers work that began on its own, before you had sat down: {{sessions}}. So the boats around it sail through the night.',
        { sessions: units.sessions(facts.scheduledSessions) }
      ),
    }),
    'deep-craftsman': () => ({
      name: t('annualReview.jellyfish.deepCraftsman.name', 'The Deep Craftsman'),
      line: t(
        'annualReview.jellyfish.deepCraftsman.line',
        'No hurry to surface. First, understand this one place.'
      ),
      why: t(
        'annualReview.jellyfish.deepCraftsman.why',
        'It remembers the time you changed {{lines}} before you looked up. So it keeps watch over an open book.',
        { lines: units.lines(deepest.lines) }
      ),
    }),
    'lighthouse-keeper': () => ({
      name: t('annualReview.jellyfish.lighthouseKeeper.name', 'The Lighthouse Keeper'),
      line: t(
        'annualReview.jellyfish.lighthouseKeeper.line',
        'Never the first to shine, but lit every night.'
      ),
      why:
        story.longestStreak >= SETTLED_DAYS
          ? t(
              'annualReview.jellyfish.lighthouseKeeper.why',
              'It remembers your longest run, {{days}} without a break. So it goes nowhere, and keeps this lighthouse.',
              { days: units.days(story.longestStreak) }
            )
          : t(
              'annualReview.jellyfish.lighthouseKeeper.whyEarly',
              'It remembers every day you came. So it goes nowhere, and keeps this lighthouse.'
            ),
    }),
  };
  return kinds[story.jellyfish]();
}
