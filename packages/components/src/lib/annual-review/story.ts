import { chooseJellyfish, type Habit, type JellyfishTraits } from './jellyfish';
import { readProjects } from './projects';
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
const CREW = 3;
/** Lines one session has to change to count as going deep. */
const DEEP_LINES = 1000;
/** Fewer sessions than this say nothing about where someone likes to work. */
const FEW_SESSIONS = 5;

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
  return {
    date,
    sessions: opened.length,
    lines: bucket.lines,
    moments,
    highlight,
    stoppedAt,
    isToday: date === dayDates.at(-1),
  };
}

function buildRoutine(
  rows: readonly Row[],
  everyRow: readonly Row[],
  buckets: ReadonlyMap<string, DayBucket>
): StoryRoutine {
  const firsts: number[] = [];
  const lasts: number[] = [];
  for (const [date, { opened }] of buckets) {
    if (opened.length === 0) continue;
    firsts.push(storyMinute(opened[0]!.createdAt));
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

  const childrenOf = new Map<string, Row[]>();
  for (const row of everyRow) {
    const parent = row.session.parentSessionId ?? row.session.openedBySessionId;
    if (!parent) continue;
    const siblings = childrenOf.get(parent);
    if (siblings) siblings.push(row);
    else childrenOf.set(parent, [row]);
  }
  const busiestCrew = [...childrenOf.values()].sort((a, b) => b.length - a.length)[0];

  const late = rows.filter((row) => storyMinute(row.createdAt) >= 1440);
  const latest = late.reduce<Row | undefined>(
    (best, row) => (!best || storyMinute(row.createdAt) > storyMinute(best.createdAt) ? row : best),
    undefined
  );

  return {
    sitDown,
    leave,
    busiestHour: busiestHour % 24,
    helpers: busiestCrew && busiestCrew.length >= CREW ? { most: busiestCrew.length } : null,
    afterMidnight: latest
      ? { nights: new Set(late.map((row) => row.day)).size, latestAt: latest.createdAt }
      : null,
  };
}

const daysOf = (rows: readonly Row[]): number => new Set(rows.map((row) => row.day)).size;

/** `rows` are the person's own sessions, `everyRow` also what agents and schedules opened. */
function readTraits(rows: readonly Row[], everyRow: readonly Row[]): JellyfishTraits {
  const ofDays = (some: readonly Row[], all: readonly Row[] = rows): Habit => {
    const days = daysOf(some);
    return { days, share: days / Math.max(1, daysOf(all)) };
  };
  const hourOf = (row: Row) => new Date(row.createdAt).getHours();

  /* A crew is called in within one day. */
  const crews = new Map<string, Row[]>();
  for (const row of everyRow) {
    const parent = row.session.parentSessionId ?? row.session.openedBySessionId;
    if (!parent) continue;
    const key = `${row.day} ${parent}`;
    const crew = crews.get(key);
    if (crew) crew.push(row);
    else crews.set(key, [row]);
  }

  const agents = new Map<string, Row[]>();
  for (const row of everyRow) {
    /* Two setups of the same agent are one agent. */
    const agent = row.session.agentType || row.session.cliType;
    const known = agents.get(agent);
    if (known) known.push(row);
    else agents.set(agent, [row]);
  }
  const uses = [...agents.values()];
  const scheduled = everyRow.filter(({ session }) => session.scheduleId);

  return {
    nights: ofDays(rows.filter((row) => hourOf(row) >= 22 || hourOf(row) < 5)),
    dawns: ofDays(rows.filter((row) => hourOf(row) >= 5 && hourOf(row) < 9)),
    branches:
      rows.length >= FEW_SESSIONS
        ? ofDays(rows.filter(({ session }) => session.isWorktree))
        : { days: 0, share: 0 },
    crews: ofDays([...crews.values()].filter((crew) => crew.length >= CREW).flat()),
    depths: ofDays(rows.filter(({ session }) => session.lines >= DEEP_LINES)),
    schedules: { days: daysOf(scheduled), share: scheduled.length / everyRow.length },
    steadyAgents: uses.filter(
      (used) => used.length >= 3 && daysOf(used) >= 2 && used.length / everyRow.length >= 0.05
    ).length,
    steadyModels: countBy(everyRow, ({ session }) => session.modelId).filter(
      ([, count]) => count >= 2
    ).length,
    topAgentShare: Math.max(...uses.map((used) => used.length)) / everyRow.length,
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
  const mergedPrs = new Set(everyRow.flatMap(({ session }) => session.mergedPrUrls)).size;
  const traits = readTraits(rows, everyRow);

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
      input.companionName
    ),
    routine,
    projects: readProjects(
      rows.flatMap(({ session, day, createdAt }) =>
        session.project
          ? [
              {
                project: session.project,
                day,
                createdAt,
                minute: storyMinute(createdAt),
                companion: input.companionName(session),
              },
            ]
          : []
      ),
      (project) =>
        new Set(
          everyRow.flatMap(({ session }) =>
            session.project === project ? session.mergedPrUrls : []
          )
        ).size
    ),
    deepest: findDeepest(rows),
    jellyfish: chooseJellyfish(traits),
    facts: {
      mostHelpers: routine.helpers?.most ?? 0,
      lateNights: traits.nights.days,
      earlyMornings: traits.dawns.days,
      branchDays: traits.branches.days,
      scheduledSessions: everyRow.filter(({ session }) => session.scheduleId).length,
    },
  };
}
