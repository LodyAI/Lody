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
  /** The peak is today, so there is no next day to speak of yet. */
  readonly isToday: boolean;
};

/** Minutes of day run from 300 (5:00) to 1739 (4:59 the next morning). */
export type StoryRoutine = {
  readonly sitDown: number;
  readonly leave: number;
  readonly busiestHour: number;
  /** The most sessions one session ever opened; `null` below three. */
  readonly helpers: { readonly most: number } | null;
  readonly afterMidnight: { readonly nights: number; readonly latestAt: number } | null;
};

/** Another project took over. `month` is `YYYY-MM`: from then on it was opened on more days. */
export type ProjectShift = { readonly from: string; readonly to: string; readonly month: string };
/** Put down while other work went on, and picked up again. */
export type ProjectReturn = {
  readonly project: string;
  readonly pausedAt: number;
  readonly resumedAt: number;
  readonly days: number;
};
/** Two projects that keep turning up on the same day. */
export type ProjectPair = { readonly projects: readonly [string, string]; readonly days: number };
/** The longest run of days in a row on one project. */
export type ProjectStreak = {
  readonly project: string;
  readonly days: number;
  readonly firstAt: number;
  readonly lastAt: number;
};
/** The companion someone turns to for one project more than for the rest. */
export type ProjectPartner = {
  readonly project: string;
  readonly companion: string;
  readonly sessions: number;
  readonly of: number;
};
/** What the evenings are for, when it is not what the days are for. */
export type ProjectNight = { readonly day: string; readonly night: string };

/** Counted from the sessions the person opened in a known project. `null`: nothing to say. */
export type StoryProjects = {
  /** Most days first. Never empty. */
  readonly all: ReadonlyArray<{ readonly name: string; readonly days: number }>;
  readonly main: {
    readonly name: string;
    readonly days: number;
    readonly sessions: number;
    readonly mergedPrs: number;
    readonly firstAt: number;
    readonly lastAt: number;
  };
  readonly shift: ProjectShift | null;
  readonly pause: ProjectReturn | null;
  readonly pair: ProjectPair | null;
  readonly streak: ProjectStreak | null;
  readonly partner: ProjectPartner | null;
  readonly night: ProjectNight | null;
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
  readonly lateNights: number;
  readonly earlyMornings: number;
  readonly branchDays: number;
  readonly scheduledSessions: number;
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
  /** `null` when no session belongs to a project. */
  readonly projects: StoryProjects | null;
  readonly deepest: StoryDeepest;
  readonly jellyfish: JellyfishId;
  readonly facts: StoryJellyfishFacts;
};

export type StoryTokenDay = {
  /** UTC date, `YYYY-MM-DD`. */
  readonly date: string;
  readonly tokens: number;
  readonly costUSD: number;
  /** How deep its color is, 0 to 1. */
  readonly heat: number;
};

/** The person's own tokens, from the workspace's usage. It is not part of the local story. */
export type StoryTokens = {
  /** Sunday first. `null` is a day before the first use or after today. */
  readonly weeks: ReadonlyArray<ReadonlyArray<StoryTokenDay | null>>;
  readonly tokens: number;
  readonly costUSD: number;
  /** Some models in the workspace have no price, so the cost may leave something out. */
  readonly costIsPartial: boolean;
  readonly activeDays: number;
  readonly busiest: { readonly date: string; readonly tokens: number };
};

/** Whose days these are, as the sidebar shows them. */
export type StoryWorkspace = { readonly name: string; readonly logo: string | null };
export type StoryIdentity = {
  readonly workspace: StoryWorkspace;
  /** `null` when nobody has given a name of their own, as on a local desktop. */
  readonly person: string | null;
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
