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

export type DemoMachineSpec = {
  id: string;
  name: string;
  os: 'darwin' | 'linux' | 'win32';
  cliVersion?: string;
  hostType?: 'user' | 'cloud';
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

export type DemoTeamMember = {
  id: string;
  name: string;
  role: string;
};

export type DemoSessionTurn = {
  user: string;
  reply: string;
  /** Optional display name of the team member who sent this user turn. */
  authorName?: string;
  /** Optional synthetic user ID of the team member who sent this user turn. */
  authorId?: string;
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
  /**
   * - `'live'`: runs through the real ACP agent & git worktree during seeding (produces real Code Collab diffs).
   * - `'fast'`: writes Meta Flock + Roost history directly (seeds 100+ sessions in ~1-2s).
   * Defaults to `'fast'`.
   */
  mode?: 'live' | 'fast';
  /** Pin this session to the top of the sidebar. */
  isPinned?: boolean;
  /** Mark this session as archived. */
  isArchived?: boolean;
  /** Hours before now for realistic timeline ordering. */
  createdAtOffsetHours?: number;
  turns: DemoSessionTurn[];
};

export type DemoTodayEntry = {
  /** 0 = today, -1 = yesterday, ..., -6 = 6 days ago. Defaults to 0. */
  dateOffsetDays?: number;
  /** Rich Markdown outline content (headings, nested bullets, todos, code blocks). */
  markdown?: string;
  /** Simple todo items (appended if provided). */
  items?: string[];
};

export type DemoScheduleSpec = {
  name: string;
  prompt: string;
  cron: string;
  agentId?: string;
  repoId?: string;
};

export type DemoBotWorkItemSpec = {
  id: string;
  title: string;
  stage: 'proposed' | 'working' | 'blocked' | 'review' | 'done';
  summary?: string;
  progressNote?: string;
  pendingAction?: string;
  updatedMinutesAgo?: number;
  /** Child sessions opened by this Bot that belong to this work item. */
  childSessions?: Array<{
    key: string;
    title: string;
    repoId?: string;
    agentId?: string;
    createdAtOffsetHours?: number;
    turns: DemoSessionTurn[];
  }>;
};

export type DemoBotSpec = {
  /** Stable key referenced by `initialPath: 'bot:<key>'`. */
  key: string;
  kind: 'primary' | 'specialist';
  visibility?: 'private' | 'workspace';
  name: string;
  description?: string;
  agentId: string;
  /** Omit to own by the local demo user. */
  ownerUserId?: string;
  turns?: DemoSessionTurn[];
  workItems?: DemoBotWorkItemSpec[];
};

export type DemoScenario = {
  id: string;
  name: string;
  description: string;
  /** Pre-enable Developer mode + Bot mode beta in the demo window. */
  enableBotMode?: boolean;
  /** Team members who collaborate and author turns across workspace sessions. */
  teamMembers?: DemoTeamMember[];
  /** Display name for the primary local connected machine. */
  primaryMachineName?: string;
  /** Additional built-in machines seeded into workspace metadata. */
  extraMachines?: DemoMachineSpec[];
  /**
   * Initial route on launch. Supports:
   * - `'session:<key>'` -> resolves to `/local/sessions/<seededSessionId>`
   * - `'bot:<key>'` -> resolves to `/local/bots/<seededBotId>`
   * - Any path starting with `'/'` (e.g. `'/local/today'`, `'/local/schedules'`, `'/local/sessions'`)
   * Defaults to `'/'`.
   */
  initialPath?: string;
  /** Skip onboarding by default (true). */
  skipOnboarding?: boolean;
  /** Default streaming delay (ms per chunk) in live recording mode. */
  defaultStreamDelayMs?: number;
  /** Seed a primary Bot, unread channel session, replaced bubble, inline question, and Bot Inbox cards. */
  seedBotInbox?: boolean;
  repos: DemoRepoSpec[];
  agents: DemoAgentSpec[];
  sessions: DemoSessionSpec[];
  bots?: DemoBotSpec[];
  today?: DemoTodayEntry[];
  schedules?: DemoScheduleSpec[];
};
