import type {
  ProjectNight,
  ProjectPair,
  ProjectPartner,
  ProjectReturn,
  ProjectShift,
  ProjectStreak,
  StoryProjects,
} from './types';

export type ProjectVisit = {
  readonly project: string;
  /** Story date the session was opened on. */
  readonly day: string;
  readonly createdAt: number;
  /** Minute of the story day it was opened at. */
  readonly minute: number;
  readonly companion: string;
};

/** A pause shorter than this is an ordinary one. */
const LONG_PAUSE_DAYS = 14;
/** Days needed on each side before a pause or a change of heart means anything. */
const ENOUGH_DAYS = 3;
/** Fewer sessions than this say nothing about who someone turns to. */
const ENOUGH_SESSIONS = 8;
/** Shorter runs happen to everyone. */
const LONG_RUN_DAYS = 4;
const EVENING = 19 * 60;
const DAY_MS = 86_400_000;

const byDay = (visits: readonly ProjectVisit[]): Map<string, Map<string, number>> => {
  const projects = new Map<string, Map<string, number>>();
  for (const { project, day, createdAt } of visits) {
    let days = projects.get(project);
    if (!days) projects.set(project, (days = new Map()));
    if (!days.has(day)) days.set(day, createdAt);
  }
  return projects;
};

/** The project with the most days, if none matches it. */
const favourite = (visits: readonly ProjectVisit[]): string | null => {
  const [first, second] = [...byDay(visits)].sort((a, b) => b[1].size - a[1].size);
  if (!first || first[1].size < ENOUGH_DAYS) return null;
  return second && second[1].size === first[1].size ? null : first[0];
};

const monthOf = (day: string): string => day.slice(0, 7);

/** Another project took over, and in every month since then it has stayed ahead. */
function findShift(visits: readonly ProjectVisit[]): ProjectShift | null {
  const months = [...new Set(visits.map(({ day }) => monthOf(day)))].sort();
  if (months.length < 2) return null;
  const favourites = months.map((month) =>
    favourite(visits.filter(({ day }) => monthOf(day) === month))
  );
  const to = favourites.findLast((name) => name !== null);
  if (!to) return null;
  /* A month too quiet to have a favourite neither starts a change nor undoes one. */
  const lastOther = favourites.findLastIndex((name) => name !== null && name !== to);
  if (lastOther < 0) return null;
  const since = favourites.indexOf(to, lastOther + 1);
  const before = visits.filter(({ day }) => day < months[since]!);
  const from = favourite(before);
  if (from === null || from === to) return null;
  return { from, to, month: months[since]! };
}

/** Put down while other work went on, and picked up again. */
function findReturn(visits: readonly ProjectVisit[]): ProjectReturn | null {
  const everyDay = [...new Set(visits.map(({ day }) => day))];
  let best: ProjectReturn | null = null;
  for (const [project, dates] of byDay(visits)) {
    const days = [...dates];
    for (let i = ENOUGH_DAYS; i < days.length; i += 1) {
      const [pausedOn, pausedAt] = days[i - 1]!;
      const [resumedOn, resumedAt] = days[i]!;
      const length = Math.round((Date.parse(resumedOn) - Date.parse(pausedOn)) / DAY_MS);
      if (length < Math.max(LONG_PAUSE_DAYS, best?.days ?? 0)) continue;
      const elsewhere = everyDay.filter((day) => day > pausedOn && day < resumedOn).length;
      if (elsewhere < ENOUGH_DAYS) continue;
      best = { project, pausedAt, resumedAt, days: length };
    }
  }
  return best;
}

/** Two projects that keep turning up on the same day. */
function findPair(visits: readonly ProjectVisit[]): ProjectPair | null {
  const projects = [...byDay(visits)].sort((a, b) => b[1].size - a[1].size).slice(0, 6);
  let best: ProjectPair | null = null;
  projects.forEach(([first, days], index) => {
    for (const [second, others] of projects.slice(index + 1)) {
      const shared = [...others.keys()].filter((day) => days.has(day)).length;
      if (shared < ENOUGH_DAYS || shared * 3 < others.size) continue;
      if (!best || shared > best.days) best = { projects: [first, second], days: shared };
    }
  });
  return best;
}

function findStreak(visits: readonly ProjectVisit[]): ProjectStreak | null {
  let best: ProjectStreak | null = null;
  for (const [project, dates] of byDay(visits)) {
    let run: [string, number][] = [];
    for (const date of dates) {
      const before = run.at(-1);
      const follows =
        before && Math.round((Date.parse(date[0]) - Date.parse(before[0])) / DAY_MS) === 1;
      run = follows ? [...run, date] : [date];
      if (run.length < LONG_RUN_DAYS || run.length <= (best?.days ?? 0)) continue;
      best = { project, days: run.length, firstAt: run[0]![1], lastAt: date[1] };
    }
  }
  return best;
}

function findPartner(visits: readonly ProjectVisit[]): ProjectPartner | null {
  const share = (rows: readonly ProjectVisit[], companion: string) =>
    rows.filter((row) => row.companion === companion).length / rows.length;
  let best: ProjectPartner | null = null;
  let most = 0.12;
  for (const project of byDay(visits).keys()) {
    const own = visits.filter((visit) => visit.project === project);
    if (own.length < ENOUGH_SESSIONS || own.length === visits.length) continue;
    for (const companion of new Set(own.map((visit) => visit.companion))) {
      const here = share(own, companion);
      const more = here - share(visits, companion);
      if (here < 0.5 || more <= most) continue;
      most = more;
      best = { project, companion, sessions: Math.round(here * own.length), of: own.length };
    }
  }
  return best;
}

function findNight(visits: readonly ProjectVisit[]): ProjectNight | null {
  const day = favourite(visits.filter(({ minute }) => minute < EVENING));
  const night = favourite(visits.filter(({ minute }) => minute >= EVENING));
  return day && night && day !== night ? { day, night } : null;
}

/** What all the days together say about the projects. `visits` are in order of time. */
export function readProjects(
  visits: readonly ProjectVisit[],
  mergedIn: (project: string) => number
): StoryProjects | null {
  const projects = [...byDay(visits)].sort(
    (a, b) => b[1].size - a[1].size || (a[0] < b[0] ? -1 : 1)
  );
  const [main] = projects;
  if (!main) return null;
  const [name, days] = main;
  const own = visits.filter(({ project }) => project === name);
  return {
    all: projects.map(([project, { size }]) => ({ name: project, days: size })),
    main: {
      name,
      days: days.size,
      sessions: own.length,
      mergedPrs: mergedIn(name),
      firstAt: own[0]!.createdAt,
      lastAt: own.at(-1)!.createdAt,
    },
    shift: findShift(visits),
    pause: findReturn(visits),
    pair: findPair(visits),
    streak: findStreak(visits),
    partner: findPartner(visits),
    night: findNight(visits),
  };
}
