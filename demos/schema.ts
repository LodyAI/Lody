export type DemoRepoCommit = {
  message: string;
  files: Record<string, string>;
};

export type DemoRepoSpec = {
  id: string;
  name: string;
  defaultBranch?: string;
  files: Record<string, string>;
  commits?: DemoRepoCommit[];
  uncommittedFiles?: Record<string, string>;
};

export type DemoAcpWriteFile = {
  path: string;
  content: string;
};

export type DemoAcpAction =
  | {
      type: 'reply';
      text: string;
      /** Milliseconds between streamed chunks in live demo mode (0 during seeding). */
      streamDelayMs?: number;
      chunkSize?: number;
    }
  | {
      type: 'write-diff';
      files: DemoAcpWriteFile[];
      reply: string;
      streamDelayMs?: number;
      chunkSize?: number;
    }
  | {
      type: 'permission';
      title: string;
      kind?: 'edit' | 'execute' | 'read';
      options?: Array<{ optionId: string; name: string; kind: string }>;
      onAllowReply: string;
      onRejectReply?: string;
      writeFilesOnAllow?: DemoAcpWriteFile[];
      streamDelayMs?: number;
      chunkSize?: number;
    };

export type DemoReplyRule = {
  /** Match 1-based user turn number within a session (excluding seeding turns). */
  turn?: number;
  /** Case-insensitive substring or regex pattern matched against the user prompt. */
  match?: string;
  /** Optional session title substring filter. */
  sessionTitleMatch?: string;
  action: DemoAcpAction;
};

export type DemoAgentSpec = {
  id: string;
  name: string;
  description: string;
  /** Deterministic scripted reply rules evaluated in order. */
  rules: DemoReplyRule[];
  /** Fallback reply when no rule matches. */
  fallback: DemoAcpAction;
  /** Title returned when Lody asks this agent to generate a session title. */
  defaultGeneratedTitle?: string;
};

export type DemoSessionTurn = {
  user: string;
  reply: string;
  writeFiles?: DemoAcpWriteFile[];
};

export type DemoSessionSpec = {
  /** Stable key referenced by `initialPath: 'session:<key>'`. */
  key: string;
  title: string;
  /** Must match a DemoAgentSpec.id. */
  agentId: string;
  /** Optional DemoRepoSpec.id. Omit for general chat sessions. */
  repoId?: string;
  turns: DemoSessionTurn[];
};

export type DemoTodayEntry = {
  /** 0 = today, -1 = yesterday, etc. Defaults to 0. */
  dateOffsetDays?: number;
  items: string[];
};

export type DemoScheduleSpec = {
  name: string;
  prompt: string;
  cron: string;
  agentId?: string;
  repoId?: string;
};

export type DemoScenario = {
  id: string;
  name: string;
  description: string;
  /**
   * Initial route on launch. Supports:
   * - `'session:<key>'` -> resolves to `/local/sessions/<seededSessionId>`
   * - Any path starting with `'/'` (e.g. `'/local/today'`, `'/local/schedules'`, `'/local/sessions'`)
   * Defaults to `'/'`.
   */
  initialPath?: string;
  /** Skip onboarding by default (true). */
  skipOnboarding?: boolean;
  /** Default streaming delay (ms per chunk) in live recording mode. */
  defaultStreamDelayMs?: number;
  repos: DemoRepoSpec[];
  agents: DemoAgentSpec[];
  sessions: DemoSessionSpec[];
  today?: DemoTodayEntry[];
  schedules?: DemoScheduleSpec[];
};
