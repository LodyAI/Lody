// @vitest-environment jsdom
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import {
  buildSinceYouCameStory,
  buildStoryTokens,
  readStoryQuotes,
  readYearNotes,
  toQuote,
  writeYearNote,
  type StoryProjects,
  type StorySessionInput,
} from '../src/lib/annual-review';
import {
  firstDayStory,
  fixtureCompanionName,
  FIXTURE_NOW,
  newcomerStory,
  session,
  tokensFor,
  yearStory,
} from '../src/stories/since-you-came-fixture';
import { thingsFor } from '../src/components/annual-review/ending/ending-art';
import { layoutEnding, TYPE } from '../src/components/annual-review/ending/ending-layout';
import { buildDayFrames, type DayFrameKind } from '../src/components/annual-review/film/day-frames';
import { Fleet } from '../src/components/annual-review/film/fleet';
import {
  createReel,
  FILM_END,
  WINDOW_LENGTH,
  WINDOW_START,
} from '../src/components/annual-review/film/timeline';
import { composePainting } from '../src/components/annual-review/paint/composition';
import i18n from 'i18next';
import { initI18n } from '../src/i18n';
import { buildStoryCopy } from '../src/components/annual-review/story-copy';
import { storyMarkdown } from '../src/components/annual-review/story-lines';

const MIDDLE_DOT = /[·•∙・]/;
const LOCALES = import.meta.glob<Record<string, string>>('../../../locales/*.json', {
  eager: true,
  import: 'default',
});

const at = (month: number, day: number, hour: number, minute = 0) =>
  new Date(2026, month - 1, day, hour, minute);

const build = (sessions: readonly StorySessionInput[], now: Date) =>
  buildSinceYouCameStory({
    sessions,
    now: now.getTime(),
    seedKey: 'someone',
    companionName: fixtureCompanionName,
  });

describe('since you came', () => {
  it('has no story before the first session, and ignores times that cannot be true', () => {
    expect(build([], at(3, 1, 12))).toBeNull();
    expect(build([session(Number.NaN), session(at(3, 2, 9)), session(0)], at(3, 1, 12))).toBeNull();
  });

  it('keeps the small hours with the evening they belong to', () => {
    const story = build(
      [
        session(at(3, 3, 22, 30), { lines: 10 }),
        session(at(3, 4, 1, 10), { lines: 90, lastMessageAt: at(3, 4, 3, 26).getTime() }),
        session(at(3, 5, 11, 40)),
      ],
      at(3, 6, 12)
    )!;
    expect(story.dayDates).toEqual(['2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06']);
    expect(story.days.map((day) => day?.sessions ?? 0)).toEqual([2, 0, 1, 0]);
    expect(story.peak).toMatchObject({
      date: '2026-03-03',
      sessions: 2,
      highlight: 1,
      stoppedAt: at(3, 4, 3, 26).getTime(),
      isToday: false,
    });
    expect(story.routine.afterMidnight).toEqual({ nights: 1, latestAt: at(3, 4, 1, 10).getTime() });
  });

  it('counts days by what the person opened, not by what agents and schedules opened', () => {
    const mine = session(at(3, 2, 10));
    const helpers = [1, 2, 3].map((n) =>
      session(at(3, 3, 15, n), { parentSessionId: mine.id, agentType: 'codex' })
    );
    const story = build(
      [mine, ...helpers, session(at(3, 4, 4), { scheduleId: 'nightly' })],
      at(3, 5, 12)
    )!;
    expect(story.activeDays).toBe(1);
    expect(story.sessions).toBe(5);
    expect(story.routine.helpers).toEqual({ most: 3 });
    expect(story.companions.map(({ label, sessions }) => [label, sessions])).toEqual([
      ['Codex', 3],
      ['Claude Code', 2],
    ]);
  });

  it('counts a pull request once however many sessions worked on it', () => {
    const url = 'https://example.com/pull/7';
    const story = build(
      [
        session(at(3, 2, 10), { mergedPrUrls: [url] }),
        session(at(3, 2, 11), { mergedPrUrls: [url, 'https://example.com/pull/8'] }),
      ],
      at(3, 2, 12)
    )!;
    expect(story.mergedPrs).toBe(2);
  });

  it('never gives an existing day another colour or place when a new day is added', () => {
    const before = [
      session(at(3, 2, 10), { project: 'a' }),
      session(at(3, 3, 10), { project: 'a' }),
      session(at(3, 4, 10), { project: 'b' }),
    ];
    const first = build(before, at(3, 4, 12))!;
    const busy = [1, 2, 3].map((n) => session(at(3, 5, 10, n), { project: 'b' }));
    const later = build([...before, ...busy], at(3, 5, 12))!;
    expect(later.days.slice(0, 3)).toEqual(first.days);
    expect(later.seed).toBe(first.seed);
  });

  it('finds the letter by time spent when nothing changed any lines', () => {
    const long = session(at(3, 2, 10), { lines: 0, lastMessageAt: at(3, 6, 9).getTime() });
    const story = build([session(at(3, 3, 9), { lines: 0 }), long], at(3, 7, 12))!;
    expect(story.deepest).toMatchObject({ sessionId: long.id, basis: 'span' });
  });

  it('tells a newcomer and a year-long regular apart', () => {
    const newcomer = newcomerStory();
    expect(newcomer.dayDates).toHaveLength(23);
    expect(newcomer.peak.date).toBe('2026-12-13');
    expect(newcomer.jellyfish).toBe('night-architect');
    expect(newcomer.routine.sitDown).toBeGreaterThanOrEqual(19 * 60);

    const year = yearStory();
    expect(year.peak.date).toBe('2026-10-14');
    expect(year.jellyfish).toBe('ribbon-weaver');
    expect(year.companions).toHaveLength(4);
    expect(year.pigments.names).toHaveLength(3);
    expect(year.pigments.hasOther).toBe(true);
  });
});

describe('the jellyfish', () => {
  const days = (count: number, make: (day: Date, n: number) => readonly StorySessionInput[]) =>
    Array.from({ length: count }, (_, n) => make(at(3, 2 + n, 0), n)).flat();
  const hour = (day: Date, hours: number, more: Partial<StorySessionInput> = {}) =>
    session(new Date(day.getFullYear(), day.getMonth(), day.getDate(), hours), more);
  const jellyfishOf = (sessions: readonly StorySessionInput[]) =>
    build(sessions, at(12, 24, 12))!.jellyfish;

  it('is the lighthouse keeper only when no habit stands out, however long someone stayed', () => {
    const pr = (n: number) => ({ mergedPrUrls: [`https://example.com/pull/${n}`] });
    expect(jellyfishOf(days(140, (day, n) => [hour(day, 14, pr(n))]))).toBe('lighthouse-keeper');
    expect(jellyfishOf(days(140, (day, n) => [hour(day, n % 3 ? 23 : 14, pr(n))]))).toBe(
      'night-architect'
    );
  });

  it('takes a habit from the days it came back, not from one full night', () => {
    const night = Array.from({ length: 30 }, () => hour(at(3, 1, 0), 23));
    expect(jellyfishOf([...night, ...days(6, (day) => [hour(day, 14)])])).toBe('lighthouse-keeper');
  });

  it('does not take the hours of agents and schedules for the hours of the person', () => {
    const story = days(20, (day) => {
      const mine = hour(day, 14);
      return [mine, hour(day, 23, { parentSessionId: mine.id }), hour(day, 14), hour(day, 15)];
    });
    expect(jellyfishOf(story)).toBe('lighthouse-keeper');
  });

  it('does not let one schedule that runs all day drown what the person does', () => {
    const runs = (day: Date) =>
      Array.from({ length: 12 }, (_, n) => hour(day, 9 + n, { scheduleId: 'hourly' }));
    expect(jellyfishOf(days(30, (day) => [hour(day, 14), ...runs(day)]))).toBe('fleet-pilot');
    expect(jellyfishOf(days(30, (day) => [hour(day, 7), ...runs(day)]))).toBe('dawn-walker');
  });

  it('asks a weaver to keep going back to several agents', () => {
    const tried = ['codex', 'kimi', 'opencode'].map((agentType, n) =>
      hour(at(3, 3 + n, 0), 15, { agentType })
    );
    expect(jellyfishOf([...days(30, (day) => [hour(day, 14)]), ...tried])).toBe(
      'lighthouse-keeper'
    );
    const agents = ['claude', 'codex', 'kimi'];
    expect(
      jellyfishOf(days(30, (day, n) => [hour(day, 14, { agentType: agents[n % agents.length]! })]))
    ).toBe('ribbon-weaver');
  });

  it('knows a conductor, a gardener and a craftsman by the days they did it', () => {
    const crew = (day: Date) => {
      const mine = hour(day, 14);
      return [mine, ...[1, 2, 3].map(() => hour(day, 15, { parentSessionId: mine.id }))];
    };
    const some = (make: (day: Date) => readonly StorySessionInput[]) =>
      jellyfishOf(days(30, (day, n) => (n % 2 ? make(day) : [hour(day, 14)])));
    expect(some(crew)).toBe('conductor');
    expect(some((day) => [hour(day, 14, { isWorktree: true })])).toBe('branch-gardener');
    expect(some((day) => [hour(day, 14, { lines: 1400 })])).toBe('deep-craftsman');
    /* One enormous day is not a habit. */
    const once = days(30, (day, n) => [hour(day, 14, { lines: n === 4 ? 90_000 : 40 })]);
    expect(jellyfishOf(once)).toBe('lighthouse-keeper');
  });
});

describe('the projects', () => {
  const visits = (project: string, days: readonly Date[]) =>
    days.map((day) => session(day, { project }));
  const march = (...days: number[]) => days.map((day) => at(3, day, 10));
  const april = (...days: number[]) => days.map((day) => at(4, day, 10));

  it('puts first the one opened on the most days, however many sessions a day took', () => {
    const story = build(
      [
        ...visits('steady', march(2, 3, 4, 5)),
        ...[1, 2, 3, 4, 5, 6].map((n) => session(at(3, 6, 10, n), { project: 'burst' })),
        session(at(3, 6, 12), {
          project: 'steady',
          scheduleId: 'nightly',
          mergedPrUrls: ['https://example.com/pull/1'],
        }),
      ],
      at(3, 7, 12)
    )!;
    expect(story.projects).toMatchObject({
      all: [
        { name: 'steady', days: 4 },
        { name: 'burst', days: 1 },
      ],
      main: { name: 'steady', days: 4, sessions: 4, mergedPrs: 1 },
      shift: null,
      pause: null,
      pair: null,
      partner: null,
      night: null,
    });
    expect(build([session(at(3, 2, 10))], at(3, 2, 12))!.projects).toBeNull();
  });

  it('sees another project take over, and does not call one busy month a change', () => {
    const before = visits('old', march(2, 3, 4, 5, 6));
    const after = visits('new', april(1, 2, 3, 4));
    expect(build([...before, ...after], at(4, 5, 12))!.projects!.shift).toEqual({
      from: 'old',
      to: 'new',
      month: '2026-04',
    });
    const back = visits(
      'old',
      [4, 5, 6, 7].map((day) => at(5, day, 10))
    );
    expect(build([...before, ...after, ...back], at(5, 8, 12))!.projects!.shift).toBeNull();
  });

  it('remembers a project put down for other work, not one left while away', () => {
    const early = visits('garden', march(2, 3, 4));
    const late = visits('garden', march(24, 25));
    const between = visits('house', march(8, 12, 16));
    expect(build([...early, ...between, ...late], at(3, 26, 12))!.projects!.pause).toEqual({
      project: 'garden',
      pausedAt: at(3, 4, 10).getTime(),
      resumedAt: at(3, 24, 10).getTime(),
      days: 20,
    });
    expect(build([...early, ...late], at(3, 26, 12))!.projects!.pause).toBeNull();
  });

  it('notices two projects that share their days', () => {
    const story = build(
      [...visits('left', march(2, 3, 4, 5)), ...visits('right', march(3, 4, 5))],
      at(3, 6, 12)
    )!;
    expect(story.projects!.pair).toEqual({
      projects: ['left', 'right'],
      days: 3,
    });
  });

  it('counts days in a row, and starts over after one is missed', () => {
    const story = build(visits('daily', march(2, 3, 5, 6, 7, 8, 9)), at(3, 10, 12))!;
    expect(story.projects!.streak).toEqual({
      project: 'daily',
      days: 5,
      firstAt: at(3, 5, 10).getTime(),
      lastAt: at(3, 9, 10).getTime(),
    });
    expect(build(visits('daily', march(2, 3, 4)), at(3, 5, 12))!.projects!.streak).toBeNull();
  });

  it('knows who is called for one project more than for the others', () => {
    const days = Array.from({ length: 8 }, (_, index) => index + 1);
    const work = (project: string, agentType: string) =>
      days.map((day) => session(at(3, day, 10), { project, agentType }));
    const mixed = build([...work('engine', 'codex'), ...work('site', 'claude')], at(3, 9, 12))!;
    expect(mixed.projects!.partner).toMatchObject({ sessions: 8, of: 8 });
    const same = build([...work('engine', 'codex'), ...work('site', 'codex')], at(3, 9, 12))!;
    expect(same.projects!.partner).toBeNull();
  });

  it('tells the evenings from the days only when they are for something else', () => {
    const late = (project: string) => [2, 3, 4].map((day) => session(at(3, day, 22), { project }));
    const days = visits('work', march(2, 3, 4));
    expect(build([...days, ...late('own')], at(3, 5, 12))!.projects!.night).toEqual({
      day: 'work',
      night: 'own',
    });
    expect(build([...days, ...late('work')], at(3, 5, 12))!.projects!.night).toBeNull();
  });
});

describe('the window', () => {
  it('goes from dawn to the small hours, and skips a light with nothing to say', () => {
    for (const story of [firstDayStory(), newcomerStory(), yearStory()]) {
      const frames = buildDayFrames(story);
      expect(frames.at(-1)!.kind).toBe('rhythm');
      const hours = frames.map(({ hour }) => hour);
      expect(hours).toEqual([...hours].sort((a, b) => a - b));
    }
    expect(buildDayFrames(firstDayStory())).toHaveLength(1);
    expect(buildDayFrames(yearStory()).map(({ kind }) => kind)).toEqual([
      'projects',
      'main',
      'shift',
      'streak',
      'partner',
      'night',
      'rhythm',
    ]);
  });

  it.each([1, 3, 7])('gives %i frames equal room and loses none of the film', (frames) => {
    const reel = createReel(frames);
    expect(reel.at(0)).toBe(0);
    expect(reel.at(reel.length)).toBe(FILM_END);
    const seen = new Array<number>(frames).fill(0);
    let last = 0;
    for (let scrolled = 0; scrolled <= reel.length; scrolled += 0.01) {
      const u = reel.at(scrolled);
      expect(u).toBeGreaterThanOrEqual(last);
      expect(u - last).toBeLessThan(0.05);
      last = u;
      const frame = Math.floor((u - WINDOW_START) / (WINDOW_LENGTH / frames));
      if (frame >= 0 && frame < frames) seen[frame]! += 1;
    }
    expect(Math.max(...seen) - Math.min(...seen)).toBeLessThanOrEqual(1);
  });
});

describe('quotes', () => {
  it('takes the first thing said, without code, links or a wall of text', () => {
    expect(toQuote('```ts\nconst a = 1;\n```\n帮我看看 [这个文件](lody://x)。谢谢')).toBe(
      '帮我看看 这个文件'
    );
    expect(toQuote('  \n---\n')).toBeNull();
    expect(toQuote('why does v1.2 fail? see below')).toBe('why does v1.2 fail?');
    const long = toQuote(
      'please rewrite the whole synchronisation engine from scratch while I sleep tonight'
    )!;
    expect(long).toBe('please rewrite the whole synchronisation engine from scratch…');
  });

  it('keeps the other quotes when one history cannot be read', async () => {
    const story = newcomerStory();
    const quotes = await readStoryQuotes(story, async (sessionId) => {
      if (sessionId === story.deepest.sessionId) throw new Error('not on this device');
      if (sessionId !== story.first.sessionId) return [];
      return [
        { id: 't1', role: 'user', items: [{ type: 'text', text: '帮我看懂这个仓库' }] },
      ] as never;
    });
    expect(quotes.firstWords).toBe('帮我看懂这个仓库');
    expect(quotes.deepestFirst).toBeUndefined();
    expect(quotes.peakStoppedAt).toBe(story.peak.stoppedAt);
  });
});

describe('a note to next year', () => {
  beforeEach(() => window.localStorage.clear());

  it('stays sealed until the next season, then arrives and is kept when a new one is written', () => {
    expect(writeYearNote('me', '  别太晚睡  ', FIXTURE_NOW)).toBe(true);
    expect(readYearNotes('me', FIXTURE_NOW).sealed?.text).toBe('别太晚睡');
    expect(readYearNotes('someone-else', FIXTURE_NOW).sealed).toBeNull();

    const nextYear = new Date(2027, 11, 25).getTime();
    writeYearNote('me', '今年也一样', nextYear);
    expect(readYearNotes('me', nextYear)).toMatchObject({
      arrived: { text: '别太晚睡' },
      sealed: { text: '今年也一样' },
    });
    writeYearNote('me', '', nextYear);
    expect(readYearNotes('me', nextYear)).toMatchObject({
      arrived: { text: '别太晚睡' },
      sealed: null,
    });
  });

  it.each([
    ['late December', new Date(2026, 11, 28)],
    ['the end of January', new Date(2027, 0, 31)],
  ])('written in %s, arrives as the next season opens and is not overwritten', (_, written) => {
    writeYearNote('me', '去年的话', written.getTime());
    expect(readYearNotes('me', new Date(2027, 0, 31, 23).getTime())).toMatchObject({
      sealed: { text: '去年的话' },
      arrived: null,
    });

    const opening = new Date(2027, 11, 1).getTime();
    expect(readYearNotes('me', opening)).toMatchObject({
      sealed: null,
      arrived: { text: '去年的话' },
    });
    writeYearNote('me', '今年的话', opening);
    expect(readYearNotes('me', opening)).toMatchObject({
      sealed: { text: '今年的话' },
      arrived: { text: '去年的话' },
    });
  });

  it('survives storage that holds something else', () => {
    window.localStorage.setItem('lody:since-you-came:notes:v1', '{"me":"oops"}');
    expect(readYearNotes('me', FIXTURE_NOW)).toEqual({ sealed: null, arrived: null });
  });
});

describe('the painting', () => {
  const day = (index: number) =>
    index % 5 === 3
      ? null
      : { sessions: 1 + ((index * 7) % 6), pigment: (index % 4) as 0 | 1 | 2 | 3 };
  const washesOn = (days: number, look = { portrait: false, dark: false }) =>
    composePainting(
      { seed: 4211, days: Array.from({ length: days }, (_, index) => day(index)), peakIndex: 9 },
      look
    );

  it.each([
    ['another day', 23, 24],
    ['the change from daily to weekly strokes', 60, 61],
    ['another week', 130, 137],
  ])('leaves finished strokes where they are through %s', (_name, before, after) => {
    const finished = washesOn(before).filter((wash) => wash.to < 60 || wash.to - wash.from === 6);
    const later = washesOn(after);
    for (const wash of finished) expect(later).toContainEqual(wash);
    expect(later.length).toBeGreaterThan(washesOn(before).length - 1);
  });

  it('lays one coral wash, last, and nothing for days of rest', () => {
    const washes = washesOn(40);
    expect(washes.filter((wash) => wash.peak)).toEqual([washes.at(-1)]);
    expect(washes.some((wash) => wash.from % 5 === 3)).toBe(false);
  });
});

describe('the words', () => {
  const t = ((_key: string, fallback: string, values: Record<string, unknown> = {}) =>
    fallback.replace(/{{(\w+)}}/g, (_match, name: string) => String(values[name]))) as never;
  const quotes = {
    first: 'open the harbour ledger',
    deepestFirst: 'rewrite the harbour ledger',
    deepestLast: 'the harbour ledger works',
  };
  const identity = {
    workspace: { name: 'Kelp Observatory', logo: null },
    person: 'Marisol',
  };
  const wordsOf = (story: ReturnType<typeof newcomerStory>, hidden: boolean) => {
    const frames = buildDayFrames(story);
    const copy = buildStoryCopy({ story, identity, frames, quotes, hidden, locale: 'en', t });
    const tips = story.dayDates.map((_date, index) => copy.describe(index, index));
    return JSON.stringify([copy, storyMarkdown('Since you came', copy), tips]);
  };

  it('sets things apart by room, never by a middle dot', () => {
    for (const story of [yearStory(), newcomerStory(), firstDayStory()])
      expect(wordsOf(story, false)).not.toMatch(MIDDLE_DOT);
    for (const [file, words] of Object.entries(LOCALES)) {
      const dotted = Object.entries(words).filter(
        ([key, text]) => key.startsWith('annualReview.') && MIDDLE_DOT.test(text)
      );
      expect([file, dotted]).toEqual([file, []]);
    }
  });

  it('names no project in any light when hidden', () => {
    const base = yearStory();
    const story = {
      ...base,
      projects: {
        all: ['a', 'b', 'c', 'd', 'e'].map((name) => ({ name: `secret-${name}`, days: 3 })),
        main: { ...base.projects!.main, name: 'secret-main' },
        shift: { from: 'secret-old', to: 'secret-new', month: '2026-04' },
        pause: { project: 'secret-pause', pausedAt: 1, resumedAt: 2, days: 20 },
        pair: { projects: ['secret-left', 'secret-right'], days: 9 },
        streak: { project: 'secret-streak', days: 5, firstAt: 1, lastAt: 2 },
        partner: { project: 'secret-partner', companion: 'Codex', sessions: 8, of: 9 },
        night: { day: 'secret-day', night: 'secret-night' },
      } satisfies StoryProjects,
    };
    const kinds: DayFrameKind[] = [
      'projects',
      'main',
      'shift',
      'pause',
      'pair',
      'streak',
      'partner',
      'night',
    ];
    const frames = kinds.map((kind) => ({ kind, hour: 12, spot: buildDayFrames(base)[0]!.spot }));
    const say = (hidden: boolean) =>
      buildStoryCopy({ story, identity, frames, quotes, hidden, locale: 'en', t }).frames.map(
        (frame) => JSON.stringify(frame)
      );
    for (const frame of say(false)) expect(frame).toContain('secret-');
    for (const frame of say(true)) expect(frame).not.toContain('secret-');
  });

  it.each([
    ['a newcomer', newcomerStory],
    ['a year-long regular', yearStory],
  ])('keeps every name, title, quote and line count of %s out when hidden', (_name, build) => {
    const story = build();
    const shown = wordsOf(story, false);
    const hidden = wordsOf(story, true);
    const secrets = [
      'harbour ledger',
      'MacBook Pro',
      identity.workspace.name,
      identity.person,
      ...story.pigments.names,
      ...story.peak.moments.flatMap((moment) => moment.title ?? []),
      `${new Intl.NumberFormat('en').format(story.deepest.lines)} lines`,
    ];
    expect(secrets.length).toBeGreaterThan(5);
    for (const secret of secrets) {
      expect(shown).toContain(secret);
      expect(hidden).not.toContain(secret);
    }
  });

  it('never tells a night owl of an afternoon, nor of a branch by the share of sessions', () => {
    const wordsFor = (sessions: readonly StorySessionInput[]) => {
      const story = build(sessions, at(3, 30, 12))!;
      const copy = buildStoryCopy({
        story,
        identity: null,
        frames: [],
        quotes: {},
        hidden: false,
        locale: 'en',
        t,
      });
      return { why: copy.postcard.why, facts: copy.keepsake.print.facts };
    };
    const twenty = Array.from({ length: 20 }, (_, n) => 2 + n);
    /* Two sessions every afternoon, and one late at night on half of the days. */
    const owl = wordsFor(
      twenty.flatMap((day) => [
        session(at(3, day, 15)),
        session(at(3, day, 15, 30)),
        ...(day % 2 ? [session(at(3, day, 23))] : []),
      ])
    );
    expect(owl.why).toContain('10 nights');
    expect(owl.why).not.toContain('PM');
    expect(owl.facts).toEqual(['50 sessions', '10 nights']);
    const gardener = wordsFor(
      twenty.flatMap((day) => [
        ...[1, 2, 3, 4, 5, 6].map((n) => session(at(3, day, 14, n))),
        ...(day % 2 ? [session(at(3, day, 16), { isWorktree: true })] : []),
      ])
    );
    expect(gardener.why).toContain('10 days');
  });

  it('says whose the card is and which year it is of', () => {
    const cardOf = (person: string | null, now: Date, firstDay = '2026-01-04', hidden = false) => {
      const base = yearStory();
      const dayDates = [firstDay, ...base.dayDates.slice(1)];
      const story = { ...base, now: now.getTime(), dayDates };
      return buildStoryCopy({
        story,
        identity: { ...identity, person },
        frames: [],
        quotes: {},
        hidden,
        locale: 'en',
        t,
      }).keepsake.print;
    };
    const december = new Date(2026, 11, 24);
    const january = new Date(2027, 0, 9);
    const card = cardOf('Marisol', december);
    expect(card.workspace).toEqual(identity.workspace);
    expect(card.today).toBe('Marisol, day 355');
    expect(card.year).toBe('2026');
    /* January still looks back, except for someone who only came then. */
    expect(cardOf('Marisol', january).year).toBe('2026');
    expect(cardOf('Marisol', january, '2027-01-03').year).toBe('2027');
    /* Without a name of their own, or when names are hidden, the day stands alone. */
    expect(cardOf(null, december).today).toBe('Today is day 355.');
    const nobody = cardOf('Marisol', december, '2026-01-04', true);
    expect(nobody.workspace).toBeNull();
    expect(nobody.today).toBe('Today is day 355.');
  });

  it('lays everything beside the card or under it, and nothing on top of anything else', () => {
    /* Letters of roughly these widths; what matters is that the layout trusts them. */
    const measure = (text: string, size: number) =>
      [...text].reduce((sum, char) => sum + (char > '\u2e80' ? 1 : 0.56), 0) * size;
    type Rect = { group: number; left: number; top: number; right: number; bottom: number };
    for (const build of [firstDayStory, newcomerStory, yearStory]) {
      for (const hidden of [false, true]) {
        for (const narrow of [false, true]) {
          const story = build();
          const { ending } = buildStoryCopy({
            story,
            identity,
            frames: [],
            quotes: {},
            tokens: tokensFor(story),
            hidden,
            locale: 'en',
            t,
          });
          const layout = layoutEnding(ending, thingsFor(story), narrow, measure);
          const { card } = layout;
          const words = layout.texts.map(({ x, y, lines, role, centred, group }): Rect => {
            const { size, leading } = TYPE[role];
            const width = Math.max(...lines.map((line) => measure(line, size)));
            const left = centred ? x - width / 2 : x;
            return { group, left, top: y, right: left + width, bottom: y + lines.length * leading };
          });
          const things = layout.sprites
            .filter(({ kind }) => kind !== 'dab')
            .map(({ x, y, width, height, group }): Rect => ({
              group,
              left: x,
              top: y,
              right: x + width,
              bottom: y + height,
            }));
          /* The card fills this much of the stage it leans on. */
          const body = { x: card.height * 0.282, y: card.height * 0.4 };
          const cardRect: Rect = {
            group: -1,
            left: card.x - body.x,
            top: card.y - body.y,
            right: card.x + body.x,
            bottom: card.y + body.y,
          };
          const apart = (a: Rect, b: Rect) =>
            a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
          for (const [i, text] of words.entries()) {
            expect(text.left).toBeGreaterThanOrEqual(0);
            expect(text.right).toBeLessThanOrEqual(layout.width);
            expect(text.top).toBeGreaterThanOrEqual(0);
            expect(text.bottom).toBeLessThanOrEqual(layout.height);
            for (const other of [cardRect, ...things, ...words.slice(i + 1)]) {
              expect(apart(text, other), JSON.stringify([text, other])).toBe(true);
            }
          }
          for (const thing of things) expect(apart(thing, cardRect)).toBe(true);
          if (narrow) continue;
          expect(words.some(({ right }) => right < cardRect.left)).toBe(true);
          expect(words.some(({ left }) => left > cardRect.right)).toBe(true);
        }
      }
    }
  });

  it('words a shortened line count for what is shown, not for the exact number', async () => {
    await initI18n('ru');
    onTestFinished(() => initI18n('en'));
    const base = yearStory();
    const linesOf = (lines: number) =>
      buildStoryCopy({
        story: { ...base, days: [{ ...base.days.find((day) => day)!, lines }] },
        identity,
        frames: [],
        quotes: {},
        hidden: false,
        locale: 'ru',
        t: i18n.t.bind(i18n),
      }).ending.lines!.figure.replace(/\s/gu, ' ');
    expect(linesOf(70_352)).toBe('70,4 тыс. строк');
    expect(linesOf(352)).toBe('352 строки');
  });

  it('names what they came for most in the colors of the painting', () => {
    const endingOf = (story: ReturnType<typeof newcomerStory>, hidden = false) =>
      buildStoryCopy({ story, identity, frames: [], quotes, hidden, locale: 'en', t }).ending;
    const story = yearStory();
    const { projects } = endingOf(story);
    expect(projects!.rows.map(({ name }) => name)).toEqual(
      story.projects!.all.slice(0, 4).map(({ name }) => name)
    );
    /* The dots are the colors of the painting, and what has none of its own is ochre. */
    for (const { name, pigment } of projects!.rows) {
      expect(story.pigments.names[pigment!] ?? name).toBe(name);
    }
    expect(endingOf(story, true).projects).toBeNull();
  });
});

describe('the tokens', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const use = (date: string, mine: number, others = 0) => ({
    bucketStartMs: Date.parse(`${date}T00:00:00Z`),
    byUser: [
      { userId: 'someone else', tokens: others, costUSD: others / 1000 },
      { userId: 'me', tokens: mine, costUSD: mine / 1000 },
    ],
  });
  const read = (buckets: ReturnType<typeof use>[], now: string, unpricedModels?: string[]) =>
    buildStoryTokens(
      { bucketSizeMs: DAY, totals: { unpricedModels }, buckets },
      'me',
      Date.parse(now)
    );

  it('counts only what the person used, out of a whole workspace', () => {
    const tokens = read(
      [use('2026-12-20', 1000, 900_000), use('2026-12-22', 3000), use('2026-12-23', 0, 5000)],
      '2026-12-24T15:00:00Z'
    )!;
    expect(tokens).toMatchObject({ tokens: 4000, costUSD: 4, activeDays: 2, costIsPartial: false });
    expect(tokens.busiest).toEqual({ date: '2026-12-22', tokens: 3000 });
    expect(read([use('2026-12-20', 0, 900_000)], '2026-12-24T15:00:00Z')).toBeNull();
  });

  it('puts every day under its weekday, from the first use to today', () => {
    /* 2026-12-15 is a Tuesday and 2026-12-24 a Thursday. */
    const { weeks } = read([use('2026-12-15', 10)], '2026-12-24T15:00:00Z')!;
    expect(weeks.map((week) => week.map((day) => day?.date.slice(-2) ?? null))).toEqual([
      [null, null, '15', '16', '17', '18', '19'],
      ['20', '21', '22', '23', '24', null, null],
    ]);
  });

  it('shows the last year of a longer stay, and still counts all of it', () => {
    const { weeks, tokens } = read(
      [use('2024-03-01', 500), use('2026-12-24', 10)],
      '2026-12-24T15:00:00Z'
    )!;
    expect(weeks).toHaveLength(53);
    expect(weeks.at(-1)!.map((day) => day?.date)).toContain('2026-12-24');
    expect(tokens).toBe(510);
  });

  it('keeps ordinary days visible beside one very heavy day', () => {
    const buckets = Array.from({ length: 20 }, (_, i) =>
      use(`2026-12-${String(i + 1).padStart(2, '0')}`, i === 7 ? 1_000_000 : 1000)
    );
    const days = read(buckets, '2026-12-20T15:00:00Z')!.weeks.flat();
    expect(days.find((day) => day?.date === '2026-12-03')!.heat).toBeGreaterThan(0.5);
  });

  it('keeps the amounts out of the page and the ending when hidden', () => {
    const t = ((_key: string, fallback: string, values: Record<string, unknown> = {}) =>
      fallback.replace(/{{(\w+)}}/g, (_match, name: string) => String(values[name]))) as never;
    const tokens = read([use('2026-12-22', 7_654_321)], '2026-12-24T15:00:00Z');
    const say = (hidden: boolean) =>
      buildStoryCopy({
        story: yearStory(),
        identity: null,
        frames: [],
        quotes: {},
        tokens,
        hidden,
        locale: 'en',
        t,
      });
    const shown = say(false);
    expect(shown.tokens!.facts.map(({ figure }) => figure)).toEqual([
      '7.7M tokens',
      '$7,654',
      'December 22',
    ]);
    /* The last picture is made to be sent on, so it never says what the days cost. */
    expect(shown.ending.tokens!.figure).toBe('7.7M tokens');
    expect(JSON.stringify(shown.ending)).not.toContain('$');
    const hidden = say(true);
    expect(hidden.tokens!.facts).toEqual([]);
    expect(hidden.tokens!.describe(tokens!.weeks.flat().find((day) => day?.tokens)!)).toBe(
      'December 22'
    );
    expect(hidden.ending.tokens).toBeNull();
  });
});

describe('the boats', () => {
  it('lets the painted boat take over exactly where the folded one came down', () => {
    const boat = document.createElement('div');
    const fleet = new Fleet(
      document.createElement('div'),
      [boat, document.createElement('div')],
      false
    );
    fleet.arrange({
      stageWidth: 1200,
      stageHeight: 700,
      paperWidth: 1100,
      paperHeight: 620,
      unit: 620,
      portrait: false,
      zoom: 2.3,
      centre: { x: -0.3, y: 0.1 },
    });
    /* The camera is held back by the paper's edge, and has crept closer while the boat fell. */
    const view = { x: 341, y: -88, zoom: 2.36 };
    fleet.sail(false, 0, '', view);
    expect(boat.style.visibility).toBe('hidden');
    fleet.sail(true, 0, '', view);
    const width = Number.parseFloat(boat.style.width);
    const [, left, top] = /translate\((.+?)px, ?(.+?)px\)/.exec(boat.style.transform)!;
    expect(width * view.zoom).toBeCloseTo(fleet.leadWidth);
    expect(view.x + (Number(left) + width / 2) * view.zoom).toBeCloseTo(0);
    expect(view.y + (Number(top) + width * 0.45) * view.zoom).toBeCloseTo(70);

    /* From there on it belongs to the paper, not to the camera. */
    const { transform } = boat.style;
    fleet.sail(true, 100, '', { x: 0, y: 0, zoom: 2.4 });
    expect(boat.style.transform).toBe(transform);
  });
});
