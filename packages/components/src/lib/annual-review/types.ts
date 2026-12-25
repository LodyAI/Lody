export type AnnualReviewSource = 'workspace' | 'sample';

export type AnnualReviewChronotype = 'dawn' | 'daylight' | 'twilight' | 'nocturnal' | 'all-hours';

export type AnnualReviewArchetypeId =
  | 'parallel-conductor'
  | 'nocturnal-architect'
  | 'worktree-forger'
  | 'fleet-automator'
  | 'deep-craftsman'
  | 'steady-shipper'
  | 'dawn-trailblazer'
  | 'polyglot-weaver';

export type AnnualReviewEditionId = 'sketch' | 'study' | 'folio' | 'archive';

export type AnnualReviewEdition = {
  readonly level: 1 | 2 | 3 | 4;
  readonly id: AnnualReviewEditionId;
  readonly roman: 'I' | 'II' | 'III' | 'IV';
  readonly score: number;
};

export type AnnualReviewTraitTagId =
  | 'dawn-sprinter'
  | 'daylight-builder'
  | 'twilight-craftsman'
  | 'midnight-owl'
  | 'all-hours'
  | 'clean-main'
  | 'pr-closer'
  | 'cache-whisperer'
  | 'swarm-driver'
  | 'multi-machine'
  | 'unbroken-streak';

export type AnnualReviewTraitTag = {
  readonly id: AnnualReviewTraitTagId;
  readonly value?: number;
};

export type AnnualReviewDayCell = {
  readonly date: string;
  readonly month: number;
  readonly dayOfWeek: number;
  readonly weekIndex: number;
  readonly sessions: number;
  readonly lines: number;
  readonly linesAdded?: number;
  readonly linesRemoved?: number;
  readonly tokens: number;
  readonly intensity: 0 | 1 | 2 | 3 | 4;
  readonly topRepo?: string | null;
  readonly highlightTitle?: string | null;
};

export type AnnualReviewMonthSummary = {
  readonly month: number;
  readonly sessions: number;
  readonly lines: number;
  readonly linesAdded?: number;
  readonly linesRemoved?: number;
  readonly activeDays: number;
};

export type AnnualReviewAgentShare = {
  readonly cliType: string;
  readonly agentType: string;
  readonly label: string;
  readonly sessions: number;
  readonly share: number;
  readonly lines: number;
  readonly topModel: string | null;
};

export type AnnualReviewModelShare = {
  readonly modelId: string;
  readonly label: string;
  readonly count: number;
  readonly share: number;
};

export type AnnualReviewMachineShare = {
  readonly machineId: string;
  readonly name: string;
  readonly sessions: number;
  readonly share: number;
};

export type AnnualReviewRepoShare = {
  readonly name: string;
  readonly fullName: string;
  readonly sessions: number;
  readonly lines: number;
  readonly mergedPrs: number;
  readonly share: number;
};

export type AnnualReviewNamedCount = {
  readonly name: string;
  readonly count: number;
};

export type AnnualReviewTurnSample = {
  readonly sessionId: string;
  readonly turnTimestampsMs: readonly number[];
  readonly intervals: ReadonlyArray<{ readonly startMs: number; readonly endMs: number }>;
  readonly agentActiveMs: number;
  readonly turnCount: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly costUsd: number | null;
  readonly tools: Readonly<Record<string, number>>;
  readonly mcpServers: Readonly<Record<string, number>>;
  readonly skills: Readonly<Record<string, number>>;
  readonly shellCommands: number;
  readonly quotesUsed: number;
  readonly contextCompactions: number;
  readonly permissionApprovals: number;
  readonly subagentRuns: number;
};

export type AnnualReviewSummary = {
  readonly totalSessions: number;
  readonly rootSessions: number;
  readonly delegatedSessions: number;
  readonly scheduledSessions: number;
  readonly worktreeSessions: number;
  readonly archivedSessions: number;
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly linesChanged: number;
  readonly mergedPrs: number;
  readonly openPrs: number;
  readonly totalPrs: number;
  readonly totalTokens: number;
  readonly cacheReadTokens: number;
  readonly estimatedCostUsd: number | null;
  readonly agentActiveMs: number;
  readonly peakConcurrency: number;
  readonly turnCount: number;
  readonly sampledSessionCount: number;
};

export type AnnualReviewPeakDay = {
  readonly date: string;
  readonly sessions: number;
  readonly lines: number;
  readonly topRepo: string | null;
  readonly highlightTitle: string | null;
};

export type AnnualReviewArchetypeTrait = {
  readonly key:
    | 'peakConcurrency'
    | 'worktreeRate'
    | 'nightShare'
    | 'delegationRate'
    | 'longestStreak'
    | 'linesPerSession';
  readonly value: number;
};

export type AnnualReviewArchetype = {
  readonly id: AnnualReviewArchetypeId;
  readonly signatureSeed: number;
  readonly edition: AnnualReviewEdition;
  readonly tags: readonly AnnualReviewTraitTag[];
  readonly traits: readonly AnnualReviewArchetypeTrait[];
};

export type AnnualReviewModel = {
  readonly year: number;
  readonly availableYears: readonly number[];
  readonly source: AnnualReviewSource;
  readonly workspaceName: string;
  readonly dateSpan: {
    readonly firstDate: string | null;
    readonly lastDate: string | null;
  };
  readonly summary: AnnualReviewSummary;
  readonly calendar: {
    readonly days: readonly AnnualReviewDayCell[];
    readonly totalWeeks: number;
    readonly activeDays: number;
    readonly longestStreak: number;
    readonly currentStreak: number;
    readonly monthly: readonly AnnualReviewMonthSummary[];
    readonly peakDay: AnnualReviewPeakDay | null;
  };
  readonly fleet: {
    readonly agents: readonly AnnualReviewAgentShare[];
    readonly models: readonly AnnualReviewModelShare[];
    readonly machines: readonly AnnualReviewMachineShare[];
    readonly maxBranchFanout: number;
    readonly worktreeRate: number;
  };
  readonly rhythm: {
    readonly hourly: readonly number[];
    readonly weekday: readonly number[];
    readonly peakHour: number;
    readonly weekendShare: number;
    readonly chronotype: AnnualReviewChronotype;
  };
  readonly territories: {
    readonly topRepos: readonly AnnualReviewRepoShare[];
    readonly longestSessionTitle: string | null;
    readonly longestSessionLines: number;
    readonly topTools: readonly AnnualReviewNamedCount[];
    readonly topMcpServers: readonly AnnualReviewNamedCount[];
    readonly topSkills: readonly AnnualReviewNamedCount[];
    readonly shellCommands: number;
    readonly quotesUsed: number;
    readonly contextCompactions: number;
    readonly permissionApprovals: number;
    readonly subagentRuns: number;
  };
  readonly archetype: AnnualReviewArchetype;
};
