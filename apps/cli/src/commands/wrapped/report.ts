import type { Habit, Said } from './habits';
/** Everything the page knows. Counts only: no message text, no titles, no paths. */
export interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}
export interface DayTally {
  prompts: number;
  tools: number;
  tokens: number;
  cost: number;
}
/** What one model used and, in US dollars at list price, what that comes to; `uncached` is the same without any cache. */
export interface Spend {
  tokens: Tokens;
  cost: Tokens;
  uncached: number;
}
export interface Marathon {
  ms: number;
  date: string;
  agent: string;
  tools: number;
}

/** One stretch without a long pause, in minutes after local midnight. */
export interface Span {
  date: string;
  from: number;
  to: number;
}
/** What may be shown of a single session: who, when and how much. Never what. */
export interface SessionNote {
  agent: string;
  ms: number;
  prompts: number;
  tools: number;
  spans: Span[];
}

/** One harness's own account. Weeks count from January 1st and hold prompts. */
export interface HarnessTally {
  subagents: number;
  prompts: number;
  tools: number;
  activeMs: number;
  tokens: number;
  weeks: number[];
  models: Record<string, number>;
}

export interface Tally {
  harnesses: Record<string, HarnessTally>;
  sessions: Record<string, number>;
  subagents: number;
  prompts: number;
  typedChars: number;
  replyChars: number;
  toolCalls: number;
  activeMs: number;
  tokens: Tokens;
  days: Record<string, DayTally>;
  /** Prompts by local hour and by weekday (0 = Sunday). */
  hours: number[];
  weekdays: number[];
  tools: Record<string, number>;
  models: Record<string, number>;
  spend: Record<string, Spend>;
  languages: Record<string, number>;
  said: Said;
  projects: Record<string, number>;
  log: SessionNote[];
  marathon: Marathon | null;
  /** Latest prompt before 6am, as minutes after midnight. */
  latest: { minute: number; date: string } | null;
}

export interface Streak {
  days: number;
  from: string;
  to: string;
}
/** `value` is the one number in `reason`. */
export interface Persona {
  id: string;
  text: string;
  value: number;
  reason: string;
}
/** How the face is carved. In "white" cuts the characters are hollow and print blank; in "red" ones everything else is hollow. */
export interface Cut {
  id: 'han' | 'qin' | 'xi' | 'yuan' | 'mixed' | 'round';
  name: string;
  value: number;
  /** Chosen by hand, not by the year. */ asked: boolean;
  reason: string;
}
export interface SealGlyph {
  char: string;
  d: string;
  box: [number, number, number, number];
}
/** An inscription for the side of the stone, with its outlines. */
export interface Colophon {
  text: string;
  glyphs: SealGlyph[];
}

export interface Report {
  schema: 'suiyin/v3';
  year: number;
  generatedAt: string;
  demo: boolean;
  agents: {
    id: string;
    name: string;
    sessions: number;
    subagents: number;
    prompts: number;
    tools: number;
    activeHours: number;
    tokens: number;
    weeks: number[];
    model: string | null;
  }[];
  totals: {
    sessions: number;
    subagents: number;
    prompts: number;
    typedChars: number;
    replyChars: number;
    toolCalls: number;
    activeHours: number;
    tokens: Tokens & { total: number };
    activeDays: number;
    projects: number;
  };
  days: Record<string, DayTally>;
  hours: number[];
  weekdays: number[];
  peakHour: number;
  tools: { name: string; count: number }[];
  /** `cost` is null for a model without a listed price. */
  models: { name: string; count: number; tokens: number; cost: number | null }[];
  /** US dollars at the providers' list prices, as compared on `checked`. `tokens` are the ones that could be priced. */
  spend: {
    cost: number;
    uncached: number;
    tokens: number;
    kinds: Tokens;
    checked: string;
    top: { date: string; cost: number } | null;
  };
  languages: { name: string; count: number }[];
  /** Said over and over in short messages. `own` ones are in the user's words; the others are from a lexicon. */
  phrases: Habit[];
  busiest: { date: string; prompts: number; tools: number } | null;
  streak: Streak;
  marathon: Marathon | null;
  longest: { agent: string; date: string; ms: number; prompts: number; tools: number }[];
  bigDay: {
    date: string;
    sessions: number;
    lanes: { agent: string; spans: [number, number][] }[];
  } | null;
  latest: { minute: number; date: string } | null;
  persona: Persona;
  /** Outlines of the seal and the side inscription. Empty until whoever draws them has fetched them: they are not data. */
  seal: SealGlyph[];
  cut: Cut;
  colophon: Colophon;
  unreadable: number;
}
