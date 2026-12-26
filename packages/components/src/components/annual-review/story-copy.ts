import type { TFunction } from 'i18next';
import {
  parseDateKey,
  toQuote,
  type JellyfishId,
  type SinceYouCameStory,
  type StoryQuotes,
} from '@/lib/annual-review';
import type { DayFrame } from './film/day-frames';
import { createStoryFormat, type StoryFormat } from './story-format';
import { DAILY_STROKES } from './paint/composition';

/** Stands where the logo and name go, so each language can place them in its own sentence. */
export const LODY_MARK = '\uE000';

/** Until someone has come a few times there is no "usually" to speak of. */
const SETTLED_DAYS = 3;
/** Later than usual by this much is worth mentioning. */
const LATE_MINUTES = 60;

export type FrameCopy = { readonly label: string; readonly title: string; readonly body: string };

/**
 * Every sentence on the page. `|` marks where a line may break. With `hidden`
 * on, nothing here names a project, a machine or anything that was typed.
 */
export type StoryCopy = {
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
  readonly postcard: {
    readonly name: string;
    readonly line: string;
    readonly title: string;
    readonly why: string;
    readonly summary: string;
  };
  readonly describe: (
    from: number,
    to: number
  ) => { readonly title: string; readonly lines: readonly string[] };
};

export type StoryCopyInput = {
  readonly story: SinceYouCameStory;
  readonly frames: readonly DayFrame[];
  readonly quotes: StoryQuotes;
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
    lines: (count: number) =>
      t('annualReview.unit.lines', '{{n}} lines', { count, n: format.number(count) }),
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
    today:
      story.dayDates.length === 1
        ? t('annualReview.hero.firstDay', 'Today is the first day.')
        : t('annualReview.hero.today', 'Today is day {{day}}.', {
            day: format.number(story.dayDates.length),
          }),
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

  const frameCopy = (frame: DayFrame): FrameCopy => {
    switch (frame.kind) {
      case 'nextDay': {
        const label = t('annualReview.window.nextDay.label', 'The next day');
        const next = peak.nextDayStart;
        if (next === null) {
          return {
            label,
            title: t('annualReview.window.nextDay.away', 'You stayed away.'),
            body: t(
              'annualReview.window.nextDay.awayBody',
              'The window stood open. The tea went cold.'
            ),
          };
        }
        const at = new Date(next);
        const late = at.getHours() * 60 + at.getMinutes() - routine.sitDown > LATE_MINUTES;
        return late && settled
          ? {
              label,
              title: t('annualReview.window.nextDay.late', 'You did not come until {{time}}.', {
                time: format.clock(next),
              }),
              body: t(
                'annualReview.window.nextDay.lateBody',
                'On most days you would have been here a good while already.'
              ),
            }
          : {
              label,
              title: t('annualReview.window.nextDay.back', 'You were back.'),
              body: t(
                'annualReview.window.nextDay.backBody',
                'As if it had been a day like any other.'
              ),
            };
      }
      case 'sitDown': {
        const { usualFirst } = routine;
        const always = usualFirst !== null && usualFirst.tenths >= 10;
        const title = settled
          ? t('annualReview.window.sitDown.title', 'This is when you usually sit down')
          : t('annualReview.window.sitDown.early', 'This is when you sat down');
        const body =
          !settled || !usualFirst
            ? t('annualReview.window.sitDown.plain', 'Everything else in the day comes after this.')
            : hidden
              ? t(
                  'annualReview.window.sitDown.hidden',
                  'More often than not, you open the same project first.'
                )
              : always
                ? t(
                    'annualReview.window.sitDown.always',
                    '{{project}} is always what you open first.',
                    {
                      project: usualFirst.project,
                    }
                  )
                : t(
                    'annualReview.window.sitDown.project',
                    '{{tenths}} times out of ten, you open {{project}} first.',
                    { tenths: usualFirst.tenths, project: usualFirst.project }
                  );
        return { label: format.clockOfMinute(routine.sitDown), title, body };
      }
      case 'helpers':
        return {
          label: format.clockOfMinute(routine.helpers!.hour * 60),
          title: t('annualReview.window.helpers.title', 'This is when you share out the work'),
          body: t(
            'annualReview.window.helpers.body',
            'The most one session ever called in: {{n}} helpers.',
            { n: format.number(routine.helpers!.most) }
          ),
        };
      case 'quiet':
        return {
          label: format.clockOfMinute(routine.quietHour! * 60),
          title: t('annualReview.window.quiet.title', 'Around now you are often away'),
          body: t(
            'annualReview.window.quiet.body',
            'This hour tends to stay empty. Perhaps you are out finding something to eat.'
          ),
        };
      case 'busiest': {
        const title = say(routine.busiestTitle);
        return {
          label: format.clockOfMinute(routine.busiestHour * 60),
          title: settled
            ? t('annualReview.window.busiest.title', 'This is when you have the most to say')
            : t('annualReview.window.busiest.early', 'This is when you said the most'),
          body: title
            ? t('annualReview.window.busiest.quote', '“{{title}}” began around this time.', {
                title,
              })
            : t(
                'annualReview.window.busiest.plain',
                'More conversations begin in this hour than in any other.'
              ),
        };
      }
      case 'afterMidnight': {
        const { nights, latestAt } = routine.afterMidnight!;
        return {
          label: format.clock(latestAt),
          title: t(
            'annualReview.window.afterMidnight.title',
            '{{nights}} past midnight, still here',
            {
              nights: units.nights(nights),
            }
          ),
          body: t(
            'annualReview.window.afterMidnight.body',
            'The latest you ever started something new: {{date}}, {{time}}.',
            { date: format.day(latestAt), time: format.spokenClock(latestAt) }
          ),
        };
      }
      case 'asleep':
        return {
          label: format.clockOfMinute(Math.round((frame.hour % 24) * 60)),
          title: t('annualReview.window.asleep.title', 'You have never come at this hour'),
          body: t('annualReview.window.asleep.body', 'Asleep. Good.'),
        };
      case 'closing': {
        const times = {
          from: format.clockOfMinute(routine.sitDown),
          to: format.clockOfMinute(routine.leave),
        };
        return {
          label: '',
          title: settled
            ? t(
                'annualReview.window.closing',
                'An ordinary day:|you sit down at {{from}}|and leave at {{to}}.',
                times
              )
            : t(
                'annualReview.window.closingEarly',
                'You sat down at {{from}}.|The last word came at {{to}}.',
                times
              ),
          body: '',
        };
      }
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
  return {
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
    },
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

type JellyfishCopy = { readonly name: string; readonly line: string; readonly why: string };

function jellyfishCopy(
  story: SinceYouCameStory,
  t: TFunction,
  format: StoryFormat,
  units: ReturnType<typeof createUnits>
): JellyfishCopy {
  const { facts, routine, deepest } = story;
  const kinds: Record<JellyfishId, () => JellyfishCopy> = {
    'night-architect': () => ({
      name: t('annualReview.jellyfish.nightArchitect.name', 'The Night Architect'),
      line: t(
        'annualReview.jellyfish.nightArchitect.line',
        'When the city turns its lights off, yours comes on.'
      ),
      why: routine.afterMidnight
        ? t(
            'annualReview.jellyfish.nightArchitect.why',
            'It remembers what you said at {{hour}}, and {{nights}} when midnight passed and you were still here. So it always carries a lantern.',
            {
              hour: format.spokenHour(routine.busiestHour),
              nights: units.nights(routine.afterMidnight.nights),
            }
          )
        : t(
            'annualReview.jellyfish.nightArchitect.whyEvening',
            'It remembers what you said at {{hour}}, when the windows around you were going dark. So it always carries a lantern.',
            { hour: format.spokenHour(routine.busiestHour) }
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
        'It remembers that {{tenths}} times out of ten you gave the work a branch of its own. So it lives in a tree.',
        { tenths: facts.worktreeTenths }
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
