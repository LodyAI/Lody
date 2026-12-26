/** What the page needs from one session's metadata. */
export type StorySessionInput = {
  readonly id: string;
  readonly title?: string;
  readonly createdAt: string | number;
  readonly lastMessageAt?: number;
  readonly machineId?: string;
  readonly cliType: string;
  readonly agentType: string;
  readonly agentConfigId?: string;
  readonly modelId?: string;
  readonly parentSessionId?: string;
  readonly openedBySessionId?: string;
  readonly scheduleId?: string;
  readonly isWorktree?: boolean;
  /** Display name of the project the session worked in. */
  readonly project?: string;
  /** For a folder with no remote, whose name only its machine knows. */
  readonly localProjectId?: string;
  readonly lines: number;
  /** Links of its merged pull requests; one PR may belong to several sessions. */
  readonly mergedPrUrls: readonly string[];
};

/** Index into the four pigments; the last one is "everything else". */
export type PigmentIndex = 0 | 1 | 2 | 3;

export type StoryDay = {
  /** Local calendar date, `YYYY-MM-DD`. Hours before 5am belong to the evening before. */
  readonly date: string;
  readonly sessions: number;
  readonly lines: number;
  readonly pigment: PigmentIndex;
  readonly project: string | null;
  readonly title: string | null;
};

export type StoryPigments = {
  readonly basis: 'project' | 'agent';
  readonly names: readonly string[];
  readonly hasOther: boolean;
};

export type StoryCompanion = {
  readonly cliType: string;
  readonly agentType: string;
  readonly label: string;
  readonly sessions: number;
};

export type StoryMoment = {
  readonly sessionId: string;
  readonly at: number;
  readonly title: string | null;
  readonly companion: string;
  readonly lines: number;
};

export type StoryPeakDay = {
  readonly date: string;
  readonly sessions: number;
  readonly lines: number;
  readonly moments: readonly StoryMoment[];
  /** Index in `moments` of the one that changed the most. */
  readonly highlight: number;
  /** Last sign of work before the next morning. */
  readonly stoppedAt: number;
  /** First session of the following day, if there was one. */
  readonly nextDayStart: number | null;
  /** The peak is today, so there is no next day to speak of yet. */
  readonly isToday: boolean;
};

/** Minutes of day run from 300 (5:00) to 1739 (4:59 the next morning). */
export type StoryRoutine = {
  readonly sitDown: number;
  readonly leave: number;
  readonly usualFirst: { readonly project: string; readonly tenths: number } | null;
  readonly busiestHour: number;
  readonly busiestTitle: string | null;
  readonly quietHour: number | null;
  readonly helpers: { readonly hour: number; readonly most: number } | null;
  readonly afterMidnight: { readonly nights: number; readonly latestAt: number } | null;
};

export type StoryDeepest = {
  readonly sessionId: string;
  readonly title: string | null;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly lines: number;
  /** `lines`: it changed the most. `span`: nothing changed lines, so the one returned to longest. */
  readonly basis: 'lines' | 'span';
};

export type JellyfishId =
  | 'conductor'
  | 'night-architect'
  | 'dawn-walker'
  | 'branch-gardener'
  | 'fleet-pilot'
  | 'ribbon-weaver'
  | 'deep-craftsman'
  | 'lighthouse-keeper';

export type StoryJellyfishFacts = {
  readonly mostHelpers: number;
  readonly earlyMornings: number;
  readonly worktreeTenths: number;
  readonly scheduledSessions: number;
  readonly companions: number;
};

export type SinceYouCameStory = {
  /** Seeds the painting. Stable for one person in one workspace. */
  readonly seed: number;
  readonly firstAt: number;
  readonly now: number;
  /** One entry per day since the first, today included; `null` is a day off. */
  readonly days: ReadonlyArray<StoryDay | null>;
  readonly dayDates: readonly string[];
  readonly peakIndex: number;
  readonly activeDays: number;
  readonly longestStreak: number;
  readonly sessions: number;
  readonly mergedPrs: number;
  readonly pigments: StoryPigments;
  readonly companions: readonly StoryCompanion[];
  readonly machines: readonly string[];
  readonly first: { readonly sessionId: string; readonly title: string | null };
  readonly peak: StoryPeakDay;
  readonly routine: StoryRoutine;
  readonly deepest: StoryDeepest;
  readonly jellyfish: JellyfishId;
  readonly facts: StoryJellyfishFacts;
};

/** The person's own words, read from local history after the page is already up. */
export type StoryQuotes = {
  readonly firstWords?: string;
  readonly deepestFirst?: string;
  readonly deepestLast?: string;
  readonly deepestRounds?: number;
  readonly deepestEndedAt?: number;
  readonly peakStoppedAt?: number;
};
