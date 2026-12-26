import { chooseJellyfish } from './jellyfish';
import { dateKeysBetween, storyDateKey, storyDayStart, storyMinute } from './story-day';
import type {
  PigmentIndex,
  SinceYouCameStory,
  StoryCompanion,
  StoryDay,
  StoryDeepest,
  StoryMoment,
  StoryPeakDay,
  StoryPigments,
  StoryRoutine,
  StorySessionInput,
} from './types';

export type BuildStoryInput = {
  readonly sessions: readonly StorySessionInput[];
  readonly now: number;
  readonly seedKey: string;
  readonly machineNames?: ReadonlyMap<string, string>;
  readonly companionName: (session: StorySessionInput) => string;
};

const NAMED_PIGMENTS = 3;
const OTHER_PIGMENT: PigmentIndex = 3;
const MOST_CUPS = 4;
const MOST_MOMENTS = 9;

type Row = {
  readonly session: StorySessionInput;
  readonly createdAt: number;
  /** Last message, when it is known and plausible; otherwise when it was opened. */
  readonly lastAt: number;
  readonly day: string;
};

type DayBucket = { opened: Row[]; touched: Set<string>; lines: number };

function hashSeed(key: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i += 1) {
    hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193);
  }
  return (hash >>> 0) % 100_000;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)]!;
}

function countBy<T>(items: Iterable<T>, key: (item: T) => string | undefined): [string, number][] {
  const counts = new Map<string, number>();
  for (const item of items) {
    const name = key(item);
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
}

const titleOf = (row: Row | undefined): string | null => row?.session.title?.trim() || null;

function largest(rows: readonly Row[]): Row | undefined {
  let best: Row | undefined;
  for (const row of rows) {
    if (!titleOf(row)) continue;
    if (!best || row.session.lines > best.session.lines) best = row;
  }
  return best;
}

function toRows(sessions: readonly StorySessionInput[], now: number): Row[] {
  const rows: Row[] = [];
  for (const session of sessions) {
    const createdAt =
      typeof session.createdAt === 'number' ? session.createdAt : Date.parse(session.createdAt);
    if (!Number.isFinite(createdAt) || createdAt <= 0 || createdAt > now) continue;
    const last = session.lastMessageAt ?? createdAt;
    const lastAt = Number.isFinite(last) && last >= createdAt && last <= now ? last : createdAt;
    rows.push({ session, createdAt, lastAt, day: storyDateKey(createdAt) });
  }
  return rows.sort((a, b) => a.createdAt - b.createdAt);
}

function buildPeak(
  date: string,
  bucket: DayBucket,
  dayDates: readonly string[],
  buckets: ReadonlyMap<string, DayBucket>,
  companionName: BuildStoryInput['companionName']
): StoryPeakDay {
  const { opened } = bucket;
  let shown = opened;
  if (opened.length > MOST_MOMENTS) {
    /* Keep how the day began and ended, and what changed the most in between. */
    const middle = opened
      .slice(1, -1)
      .sort((a, b) => b.session.lines - a.session.lines)
      .slice(0, MOST_MOMENTS - 2);
    shown = [opened[0]!, ...middle, opened.at(-1)!].sort((a, b) => a.createdAt - b.createdAt);
  }
  const moments: StoryMoment[] = shown.map((row) => ({
    sessionId: row.session.id,
    at: row.createdAt,
    title: titleOf(row),
    companion: companionName(row.session),
    lines: row.session.lines,
  }));
  let highlight = 0;
  moments.forEach((moment, index) => {
    if (moment.lines > moments[highlight]!.lines) highlight = index;
  });
  let stoppedAt = 0;
  for (const row of opened) {
    stoppedAt = Math.max(stoppedAt, row.createdAt);
    if (storyDateKey(row.lastAt) === date) stoppedAt = Math.max(stoppedAt, row.lastAt);
  }
  const next = dayDates[dayDates.indexOf(date) + 1];
  return {
    date,
    sessions: opened.length,
    lines: bucket.lines,
    moments,
    highlight,
    stoppedAt,
    nextDayStart: (next && buckets.get(next)?.opened[0]?.createdAt) || null,
    isToday: next === undefined,
  };
}

function buildRoutine(
  rows: readonly Row[],
  everyRow: readonly Row[],
  buckets: ReadonlyMap<string, DayBucket>
): StoryRoutine {
  const firsts: number[] = [];
  const lasts: number[] = [];
  const firstRows: Row[] = [];
  for (const [date, { opened }] of buckets) {
    if (opened.length === 0) continue;
    firsts.push(storyMinute(opened[0]!.createdAt));
    firstRows.push(opened[0]!);
    let last = 0;
    for (const row of opened) {
      last = Math.max(last, storyMinute(row.createdAt));
      if (storyDateKey(row.lastAt) === date) last = Math.max(last, storyMinute(row.lastAt));
    }
    lasts.push(last);
  }
  const sitDown = median(firsts);
  const leave = Math.max(sitDown, median(lasts));

  /* Hours count from 5 to 28 so that the small hours follow the evening. */
  const hourly = new Array<number>(29).fill(0);
  for (const row of rows) hourly[Math.floor(storyMinute(row.createdAt) / 60)]! += 1;
  let busiestHour = 5;
  for (let hour = 5; hour < 29; hour += 1)
    if (hourly[hour]! > hourly[busiestHour]!) busiestHour = hour;

  /* A gap only means something between hours that are themselves lived in. */
  let quietHour: number | null = null;
  const from = Math.floor(sitDown / 60) + 2;
  const to = Math.min(23, Math.floor(leave / 60) - 2);
  const usual = rows.length / Math.max(1, to - from + 5);
  for (let hour = from; hour <= to; hour += 1) {
    const isDip = hourly[hour - 1]! > hourly[hour]! && hourly[hour + 1]! > hourly[hour]!;
    if (!isDip || hourly[hour]! > usual * 0.5) continue;
    if (quietHour === null || hourly[hour]! < hourly[quietHour]!) quietHour = hour;
  }

  const [favourite] = countBy(firstRows, (row) => row.session.project);
  const tenths = favourite ? Math.round((favourite[1] / firstRows.length) * 10) : 0;

  const childrenOf = new Map<string, Row[]>();
  for (const row of everyRow) {
    const parent = row.session.parentSessionId ?? row.session.openedBySessionId;
    if (!parent) continue;
    const siblings = childrenOf.get(parent);
    if (siblings) siblings.push(row);
    else childrenOf.set(parent, [row]);
  }
  const busiestCrew = [...childrenOf.values()].sort((a, b) => b.length - a.length)[0];
  const helperHours = countBy([...childrenOf.values()].flat(), (row) =>
    String(new Date(row.createdAt).getHours())
  );

  const late = rows.filter((row) => storyMinute(row.createdAt) >= 1440);
  const latest = late.reduce<Row | undefined>(
    (best, row) => (!best || storyMinute(row.createdAt) > storyMinute(best.createdAt) ? row : best),
    undefined
  );

  return {
    sitDown,
    leave,
    usualFirst: favourite && tenths >= 4 ? { project: favourite[0], tenths } : null,
    busiestHour: busiestHour % 24,
    busiestTitle: titleOf(
      largest(rows.filter((row) => Math.floor(storyMinute(row.createdAt) / 60) === busiestHour))
    ),
    quietHour,
    helpers:
      busiestCrew && busiestCrew.length >= 3
        ? { hour: Number(helperHours[0]![0]), most: busiestCrew.length }
        : null,
    afterMidnight: latest
      ? { nights: new Set(late.map((row) => row.day)).size, latestAt: latest.createdAt }
      : null,
  };
}

function findDeepest(rows: readonly Row[]): StoryDeepest {
  const size = (row: Row) => row.session.lines;
  const span = (row: Row) => row.lastAt - row.createdAt;
  const basis = rows.some((row) => size(row) > 0) ? 'lines' : 'span';
  const measure = basis === 'lines' ? size : span;
  const row = rows.reduce((best, next) => (measure(next) > measure(best) ? next : best));
  return {
    sessionId: row.session.id,
    title: titleOf(row),
    startedAt: row.createdAt,
    endedAt: row.lastAt,
    lines: row.session.lines,
    basis,
  };
}

/**
 * Turns local session metadata into the page's story. Returns `null` until
 * there is a first session. Nothing here leaves the device, and every sentence
 * on the page has to be answerable from this object.
 */
export function buildSinceYouCameStory(input: BuildStoryInput): SinceYouCameStory | null {
  const everyRow = toRows(input.sessions, input.now);
  /* Days are about the person: what an agent or a schedule opened does not count as showing up. */
  const own = everyRow.filter(
    ({ session }) => !session.parentSessionId && !session.openedBySessionId && !session.scheduleId
  );
  const rows = own.length > 0 ? own : everyRow;
  if (rows.length === 0) return null;

  const firstRow = rows[0]!;
  const dayDates = dateKeysBetween(storyDayStart(firstRow.createdAt), storyDayStart(input.now));

  const buckets = new Map<string, DayBucket>();
  const bucketFor = (date: string): DayBucket => {
    let bucket = buckets.get(date);
    if (!bucket) buckets.set(date, (bucket = { opened: [], touched: new Set(), lines: 0 }));
    return bucket;
  };
  for (const row of rows) {
    const bucket = bucketFor(row.day);
    bucket.opened.push(row);
    bucket.touched.add(row.session.id);
    bucket.lines += row.session.lines;
    bucketFor(storyDateKey(row.lastAt)).touched.add(row.session.id);
  }

  const byProject = countBy(rows, (row) => row.session.project);
  const basis: StoryPigments['basis'] = byProject.length > 0 ? 'project' : 'agent';
  const groupOf = (row: Row): string | undefined =>
    basis === 'project' ? row.session.project : input.companionName(row.session);
  /* The three most used, in order of arrival: one overtaking another must not repaint the past. */
  const mostUsed = new Set(
    countBy(rows, groupOf)
      .slice(0, NAMED_PIGMENTS)
      .map(([name]) => name)
  );
  const names = [...new Set(rows.map(groupOf))].filter(
    (name): name is string => name !== undefined && mostUsed.has(name)
  );
  const pigmentOf = (name: string | undefined): PigmentIndex => {
    const index = name === undefined ? -1 : names.indexOf(name);
    return index < 0 ? OTHER_PIGMENT : (index as PigmentIndex);
  };

  const rowById = new Map(rows.map((row) => [row.session.id, row]));
  const days = dayDates.map((date): StoryDay | null => {
    const bucket = buckets.get(date);
    if (!bucket) return null;
    const touched = [...bucket.touched].map((id) => rowById.get(id)!);
    return {
      date,
      sessions: touched.length,
      lines: bucket.lines,
      pigment: pigmentOf(countBy(touched, groupOf)[0]?.[0]),
      project: countBy(touched, (row) => row.session.project)[0]?.[0] ?? null,
      title: titleOf(largest(bucket.opened) ?? largest(touched)),
    };
  });

  let peakIndex = 0;
  let peakScore = -1;
  dayDates.forEach((date, index) => {
    const bucket = buckets.get(date);
    if (!bucket || bucket.opened.length === 0) return;
    const score = bucket.opened.length * 100 + Math.sqrt(bucket.lines) * 12;
    if (score > peakScore) {
      peakScore = score;
      peakIndex = index;
    }
  });

  let longestStreak = 0;
  let streak = 0;
  for (const day of days) {
    streak = day ? streak + 1 : 0;
    longestStreak = Math.max(longestStreak, streak);
  }
  const activeDays = days.filter((day) => day !== null).length;

  const crew = new Map<string, StoryCompanion>();
  for (const { session } of everyRow) {
    const label = input.companionName(session);
    const known = crew.get(label);
    crew.set(label, {
      cliType: known?.cliType ?? session.cliType,
      agentType: known?.agentType ?? session.agentType,
      label,
      sessions: (known?.sessions ?? 0) + 1,
    });
  }
  const companions = [...crew.values()].sort(
    (a, b) => b.sessions - a.sessions || (a.label < b.label ? -1 : 1)
  );

  const routine = buildRoutine(rows, everyRow, buckets);
  const total = everyRow.length;
  const hours = rows.map((row) => new Date(row.createdAt).getHours());
  const early = rows.filter((_, index) => hours[index]! >= 5 && hours[index]! < 9);
  const scheduledSessions = everyRow.filter(({ session }) => session.scheduleId).length;
  const worktreeRate = everyRow.filter(({ session }) => session.isWorktree).length / total;
  const mergedPrs = new Set(everyRow.flatMap(({ session }) => session.mergedPrUrls)).size;
  const lines = everyRow.reduce((sum, { session }) => sum + session.lines, 0);
  const mostHelpers = routine.helpers?.most ?? 0;

  return {
    seed: hashSeed(input.seedKey),
    firstAt: firstRow.createdAt,
    now: input.now,
    days,
    dayDates,
    peakIndex,
    activeDays,
    longestStreak,
    sessions: total,
    mergedPrs,
    pigments: {
      basis,
      names,
      hasOther: days.some((day) => day?.pigment === OTHER_PIGMENT),
    },
    companions: companions.slice(0, MOST_CUPS),
    machines: countBy(everyRow, ({ session }) =>
      session.machineId ? input.machineNames?.get(session.machineId)?.trim() : undefined
    )
      .slice(0, 3)
      .map(([name]) => name),
    first: { sessionId: firstRow.session.id, title: titleOf(firstRow) },
    peak: buildPeak(
      dayDates[peakIndex]!,
      buckets.get(dayDates[peakIndex]!)!,
      dayDates,
      buckets,
      input.companionName
    ),
    routine,
    deepest: findDeepest(rows),
    jellyfish: chooseJellyfish({
      sessions: total,
      delegatedSessions: everyRow.filter(
        ({ session }) => session.parentSessionId ?? session.openedBySessionId
      ).length,
      scheduledSessions,
      mostHelpers,
      nightShare: hours.filter((hour) => hour >= 22 || hour < 5).length / rows.length,
      dawnShare: early.length / rows.length,
      worktreeRate,
      companions: companions.length,
      models: countBy(everyRow, ({ session }) => session.modelId).length,
      topCompanionShare: companions[0]!.sessions / total,
      linesPerSession: lines / total,
      activeDays,
      longestStreak,
      mergedPrs,
    }),
    facts: {
      mostHelpers,
      earlyMornings: new Set(early.map((row) => row.day)).size,
      worktreeTenths: Math.round(worktreeRate * 10),
      scheduledSessions,
      companions: companions.length,
    },
  };
}
