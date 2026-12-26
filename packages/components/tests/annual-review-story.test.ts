// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildSinceYouCameStory,
  readStoryQuotes,
  readYearNotes,
  toQuote,
  writeYearNote,
  type StorySessionInput,
} from '../src/lib/annual-review';
import {
  fixtureCompanionName,
  FIXTURE_NOW,
  newcomerStory,
  session,
  yearStory,
} from '../src/stories/since-you-came-fixture';
import { buildDayFrames } from '../src/components/annual-review/film/day-frames';
import { composePainting } from '../src/components/annual-review/paint/composition';
import { buildStoryCopy } from '../src/components/annual-review/story-copy';
import { storyMarkdown } from '../src/components/annual-review/story-lines';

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
      nextDayStart: null,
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
    expect(story.routine.helpers).toEqual({ hour: 15, most: 3 });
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
    expect(year.jellyfish).toBe('conductor');
    expect(year.companions).toHaveLength(4);
    expect(year.pigments.names).toHaveLength(3);
    expect(year.pigments.hasOther).toBe(true);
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

  it('stays sealed for a year, then arrives and is kept when a new one is written', () => {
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
  const wordsOf = (story: ReturnType<typeof newcomerStory>, hidden: boolean) => {
    const frames = buildDayFrames(story);
    const copy = buildStoryCopy({ story, frames, quotes, hidden, locale: 'en', t });
    const tips = story.dayDates.map((_date, index) => copy.describe(index, index));
    return JSON.stringify([copy, storyMarkdown('Since you came', copy), tips]);
  };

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
});
