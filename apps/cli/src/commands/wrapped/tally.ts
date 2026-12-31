import type { SessionFrame, SessionRef } from 'huihua';
import { UsageLedger } from 'huihua';
import { millisOf } from 'huihua/observe';
import { costOf } from './prices';
import type { DayTally, HarnessTally, Span, Spend, Tally, Tokens } from './report';
import { join, listen } from './habits';
import { humanText, languagesIn, toolLabel } from './text';

/** A pause longer than this ends a stretch of work. */
const PAUSE = 5 * 60_000;
/** Beyond this a message is a paste, not typing. */
const TYPED_LIMIT = 2000;

const kinds = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
const none = (): Tokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const add = (into: Tokens, next: Tokens) => {
  for (const kind of kinds) into[kind] += next[kind];
};

function empty(): Tally {
  return {
    sessions: {},
    subagents: 0,
    prompts: 0,
    typedChars: 0,
    replyChars: 0,
    toolCalls: 0,
    activeMs: 0,
    tokens: none(),
    days: {},
    hours: Array<number>(24).fill(0),
    weekdays: Array<number>(7).fill(0),
    tools: {},
    models: {},
    spend: {},
    languages: {},
    said: {},
    projects: {},
    log: [],
    marathon: null,
    latest: null,
    harnesses: {},
  };
}
const bump = (target: Record<string, number>, key: string, by = 1) => {
  target[key] = (target[key] ?? 0) + by;
};
const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
const number = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
const string = (value: unknown) => (typeof value === 'string' && value !== '' ? value : undefined);

interface Local {
  date: string;
  hour: number;
  minute: number;
  weekday: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

export class TallyBuilder {
  readonly year: number;
  readonly timeZone: string;
  readonly tally = empty();
  /** Native ids already counted; resumed sessions copy their history into a new file. */
  readonly seen = new Set<string>();
  readonly responses = new Map<string, number>();
  readonly #format: Intl.DateTimeFormat;
  readonly #hours = new Map<number, Local>();

  constructor(year: number, timeZone: string) {
    this.year = year;
    this.timeZone = timeZone;
    this.#format = formatterFor(timeZone);
  }

  /** Local calendar position, or undefined outside the report's year. */
  local(at: number): Local | undefined {
    // Every real offset is a multiple of 15 minutes, so one lookup serves the whole quarter.
    const quarter = Math.floor(at / 900_000);
    let base = this.#hours.get(quarter);
    if (base === undefined) {
      const part = Object.fromEntries(
        this.#format.formatToParts(quarter * 900_000).map(({ type, value }) => [type, value])
      );
      const date = `${part.year}-${part.month}-${part.day}`;
      base = {
        date,
        hour: Number(part.hour),
        minute: Number(part.minute),
        weekday: new Date(`${date}T00:00:00Z`).getUTCDay(),
      };
      this.#hours.set(quarter, base);
    }
    return base.date.startsWith(`${this.year}-`)
      ? { ...base, minute: base.minute + Math.floor((at - quarter * 900_000) / 60_000) }
      : undefined;
  }

  day(date: string): DayTally {
    return (this.tally.days[date] ??= { prompts: 0, tools: 0, tokens: 0, cost: 0 });
  }

  spend(model: string): Spend {
    return (this.tally.spend[model] ??= { tokens: none(), cost: none(), uncached: 0 });
  }

  harness(id: string): HarnessTally {
    return (this.tally.harnesses[id] ??= {
      subagents: 0,
      prompts: 0,
      tools: 0,
      activeMs: 0,
      tokens: 0,
      weeks: Array<number>(53).fill(0),
      models: {},
    });
  }

  /** Keeps the latest night; of two equal ones, the more recent. */
  stayedUp(night: { minute: number; date: string }): void {
    const { latest } = this.tally;
    if (
      !latest ||
      night.minute > latest.minute ||
      (night.minute === latest.minute && night.date > latest.date)
    )
      this.tally.latest = night;
  }

  merge(next: Tally): void {
    const into = this.tally;
    for (const [id, account] of Object.entries(next.harnesses)) {
      const own = this.harness(id);
      for (const key of ['subagents', 'prompts', 'tools', 'activeMs', 'tokens'] as const)
        own[key] += account[key];
      account.weeks.forEach((count, index) => {
        own.weeks[index]! += count;
      });
      for (const [name, count] of Object.entries(account.models)) bump(own.models, name, count);
    }
    for (const key of [
      'subagents',
      'prompts',
      'typedChars',
      'replyChars',
      'toolCalls',
      'activeMs',
    ] as const)
      into[key] += next[key];
    add(into.tokens, next.tokens);
    for (const [model, spent] of Object.entries(next.spend)) {
      const own = this.spend(model);
      add(own.tokens, spent.tokens);
      add(own.cost, spent.cost);
      own.uncached += spent.uncached;
    }
    for (const key of ['sessions', 'tools', 'models', 'languages', 'projects'] as const) {
      for (const [name, count] of Object.entries(next[key])) bump(into[key], name, count);
    }
    join(into.said, next.said);
    next.hours.forEach((count, index) => {
      into.hours[index]! += count;
    });
    next.weekdays.forEach((count, index) => {
      into.weekdays[index]! += count;
    });
    for (const [date, value] of Object.entries(next.days)) {
      const day = this.day(date);
      day.prompts += value.prompts;
      day.tools += value.tools;
      day.tokens += value.tokens;
      day.cost += value.cost;
    }
    into.log.push(...next.log);
    if (next.marathon && next.marathon.ms > (into.marathon?.ms ?? 0)) into.marathon = next.marathon;
    if (next.latest) this.stayedUp(next.latest);
  }

  finish(): Tally {
    const days = Object.fromEntries(
      Object.entries(this.tally.days).sort(([a], [b]) => a.localeCompare(b))
    );
    return { ...this.tally, days };
  }
}

export interface SessionInfo {
  provider: string;
  subagent: boolean;
  project?: string;
  model?: string;
  ref?: SessionRef;
}

/** Providers whose native input counters already include cache tokens (cacheAdditional = false in UsageLedger). */
const SUBSET_CACHE_PROVIDERS = new Set([
  'qwen',
  'copilot',
  'deepseek',
  'cline',
  'grok',
  'fx',
  'acp',
]);

/** Feeds one session's frames into a tally. */
export class SessionReader {
  readonly #to: TallyBuilder;
  readonly #info: SessionInfo;
  readonly #ref: SessionRef;
  readonly #ledger: UsageLedger | undefined;
  #native: Record<string, unknown> = {};
  #copied = false;
  #model: string | undefined;
  #subagent: boolean;
  #used = false;
  #lastAt: number | undefined;
  #activeMs = 0;
  #tools = 0;
  #prompts = 0;
  readonly #spans: Span[] = [];
  #lastPrompt = { text: '', at: 0 };
  #cumulative: { input: number; cached: number; output: number } | undefined;

  constructor(to: TallyBuilder, info: SessionInfo) {
    this.#to = to;
    this.#info = info;
    this.#model = info.model;
    this.#subagent = info.subagent;
    this.#ref = info.ref ?? {
      id: 'session',
      provider: info.provider,
      source: { path: info.provider, format: 'jsonl' },
      metadata: {},
    };
    // Claude and Codex keep explicit billable-work heuristics (split-row folding and token_count deltas);
    // every other provider delegates token/model mapping directly to huihua's UsageLedger.
    this.#ledger =
      info.provider === 'claude' || info.provider === 'codex'
        ? undefined
        : new UsageLedger([this.#ref], {
            timeZone: to.timeZone,
            since: `${to.year}-01-01`,
            until: `${to.year}-12-31`,
          });
  }

  add(frame: SessionFrame): void {
    if (frame.type === 'record') {
      this.#native = record(frame.record.native);
      const id = string(this.#native.uuid);
      this.#copied = id !== undefined && this.#to.seen.has(id);
      if (id !== undefined) this.#to.seen.add(id);
      if (this.#ledger !== undefined && !this.#copied) this.#ledger.add(this.#ref, frame);
      return;
    }
    if (
      this.#ledger !== undefined &&
      !this.#copied &&
      (frame.type !== 'event' ||
        frame.event.type === 'usage' ||
        frame.event.type === 'assistant_message' ||
        frame.event.type === 'user_message')
    )
      this.#ledger.add(this.#ref, frame);
    if (frame.type !== 'event') return;
    const { event } = frame;
    const at = millisOf(event.timestamp);
    const local = at === undefined ? undefined : this.#to.local(at);
    // Counters must advance through other years too, or the first delta would swallow them.
    if (event.type === 'usage') {
      if (this.#ledger === undefined) this.#usage(event.data, event.providerMetadata, local?.date);
      return;
    }
    if (at === undefined || local === undefined || this.#copied) return;
    const { tally } = this.#to;
    if (event.type === 'user_message') {
      const raw = event.data.content
        .map((block) => (block.type === 'text' ? block.data : ''))
        .join('\n');
      if (
        this.#subagent ||
        this.#native.isSidechain === true ||
        this.#native.isMeta === true ||
        this.#native.isCompactSummary === true
      )
        return;
      const text = humanText(raw);
      if (
        text === '' ||
        (text === this.#lastPrompt.text && Math.abs(at - this.#lastPrompt.at) < 5000)
      )
        return;
      this.#lastPrompt = { text, at };
      tally.prompts++;
      this.#prompts++;
      if (text.length <= TYPED_LIMIT) tally.typedChars += text.length;
      listen(tally.said, text, local.date);
      this.#to.day(local.date).prompts++;
      const own = this.#to.harness(this.#info.provider);
      own.prompts++;
      own.weeks[
        Math.floor((Date.parse(local.date) - Date.UTC(this.#to.year, 0, 1)) / 604_800_000)
      ]!++;
      tally.hours[local.hour]!++;
      tally.weekdays[local.weekday]!++;
      const minute = local.hour * 60 + local.minute;
      if (local.hour < 6) this.#to.stayedUp({ minute, date: local.date });
    } else if (event.type === 'assistant_message') {
      for (const block of event.data.content) {
        if (block.type === 'text') tally.replyChars += block.data.length;
      }
    } else if (event.type === 'tool_call') {
      tally.toolCalls++;
      this.#tools++;
      this.#to.day(local.date).tools++;
      this.#to.harness(this.#info.provider).tools++;
      const label = toolLabel(event.data.toolName);
      bump(tally.tools, label);
      if (label === '改文件') {
        for (const language of languagesIn(event.data.arguments)) bump(tally.languages, language);
      }
    }
    this.#touch(at, local);
  }

  end(): void {
    if (this.#ledger !== undefined) {
      this.#ledger.end(this.#ref);
      for (const day of this.#ledger.finish().daily) {
        if (day.date === null) continue;
        for (const row of day.modelBreakdowns) {
          const rawInput = number(row.inputTokens);
          const output = number(row.outputTokens);
          const cacheRead = number(row.cacheReadTokens);
          const cacheWrite = number(row.cacheCreationTokens);
          const subset =
            SUBSET_CACHE_PROVIDERS.has(row.provider) ||
            (row.provider === 'kimi' &&
              rawInput + output + cacheRead + cacheWrite > (row.totalTokens ?? Infinity));
          const input = subset ? Math.max(0, rawInput - cacheRead - cacheWrite) : rawInput;
          if (input + output + cacheRead + cacheWrite === 0) continue;
          const count = Math.max(1, row.usageEventCount);
          this.#count(
            day.date,
            row.model ?? this.#model,
            { input, output, cacheRead, cacheWrite },
            { count, prompt: (input + cacheRead + cacheWrite) / count }
          );
        }
      }
    }
    if (!this.#used) return;
    const { tally } = this.#to;
    const own = this.#to.harness(this.#info.provider);
    tally.activeMs += this.#activeMs;
    own.activeMs += this.#activeMs;
    if (this.#subagent) {
      tally.subagents++;
      own.subagents++;
      return;
    }
    bump(tally.sessions, this.#info.provider);
    if (this.#info.project) bump(tally.projects, this.#info.project);
    tally.log.push({
      agent: this.#info.provider,
      ms: this.#activeMs,
      prompts: this.#prompts,
      tools: this.#tools,
      spans: this.#spans,
    });
    if (this.#activeMs > (tally.marathon?.ms ?? 0))
      tally.marathon = {
        ms: this.#activeMs,
        date: this.#spans[0]!.date,
        agent: this.#info.provider,
        tools: this.#tools,
      };
  }

  #touch(at: number, { date, hour, minute }: Local): void {
    this.#used = true;
    const gap = this.#lastAt === undefined ? Infinity : at - this.#lastAt;
    if (gap > 0 && gap <= PAUSE) this.#activeMs += gap;
    const now = hour * 60 + minute;
    const span = this.#spans.at(-1);
    if (span?.date === date && gap <= PAUSE) span.to = Math.max(span.to, now);
    else this.#spans.push({ date, from: now, to: now });
    this.#lastAt = Math.max(at, this.#lastAt ?? 0);
  }

  #usage(
    data: {
      usage: unknown;
      observation?: {
        tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
        countersAreCumulative?: boolean;
        cacheReadIsSubsetOfInput?: boolean;
      };
    },
    metadata: Readonly<Record<string, unknown>>,
    date: string | undefined
  ): void {
    const usage = record(data.usage);
    const context = record(metadata.native_usage_context);
    if (this.#info.provider === 'claude') {
      const message = record(this.#native.message);
      const id = string(message.id);
      const model = string(message.model);
      if (date === undefined || id === undefined || model === '<synthetic>') return;
      // One response is written as several rows, each repeating usage; the largest output is the final one.
      const output = number(usage.output_tokens);
      const before = this.#to.responses.get(id);
      this.#to.responses.set(id, Math.max(before ?? 0, output));
      const read = {
        input: number(usage.input_tokens),
        cacheRead: number(usage.cache_read_input_tokens),
        cacheWrite: number(usage.cache_creation_input_tokens),
      };
      const prompt = read.input + read.cacheRead + read.cacheWrite;
      if (before === undefined)
        this.#count(
          date,
          model,
          { ...read, output },
          {
            prompt,
            hour: Math.min(
              read.cacheWrite,
              number(record(usage.cache_creation).ephemeral_1h_input_tokens)
            ),
          }
        );
      else if (output > before)
        this.#count(date, model, { ...none(), output: output - before }, { prompt, again: true });
      return;
    }
    if (this.#info.provider === 'codex') {
      const info = record(usage.info);
      const total = record(info.total_token_usage);
      if (typeof total.input_tokens !== 'number') return;
      const now = {
        input: number(total.input_tokens),
        cached: number(total.cached_input_tokens),
        output: number(total.output_tokens),
      };
      const last = record(info.last_token_usage);
      // A forked session starts from its parent's counters, so the first row contributes only its own turn.
      const before = this.#cumulative ?? {
        input: now.input - number(last.input_tokens),
        cached: now.cached - number(last.cached_input_tokens),
        output: now.output - number(last.output_tokens),
      };
      this.#cumulative = now;
      const cacheRead = Math.max(0, now.cached - before.cached);
      const input = Math.max(0, now.input - before.input);
      const output = Math.max(0, now.output - before.output);
      this.#model = string(context.model) ?? string(usage.model) ?? this.#model;
      if (date !== undefined && input + output > 0)
        this.#count(
          date,
          this.#model,
          { input: Math.max(0, input - cacheRead), output, cacheRead, cacheWrite: 0 },
          { prompt: number(last.input_tokens) }
        );
      return;
    }
  }

  /** `prompt` is the length of the whole prompt, `hour` the part of the cache writes kept for an hour, `again` more of a response already counted, `count` how many usage events are folded here. */
  #count(
    date: string,
    model: string | undefined,
    tokens: Tokens,
    {
      prompt,
      hour = 0,
      again = false,
      count = 1,
    }: { prompt?: number; hour?: number; again?: boolean; count?: number } = {}
  ): void {
    const { tally } = this.#to;
    const own = this.#to.harness(this.#info.provider);
    const day = this.#to.day(date);
    const sum = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
    add(tally.tokens, tokens);
    day.tokens += sum;
    own.tokens += sum;
    if (model === undefined) return;
    if (!again) {
      bump(tally.models, model, count);
      bump(own.models, model, count);
    }
    const spend = this.#to.spend(model);
    add(spend.tokens, tokens);
    const priced = costOf(model, tokens, { hour, prompt: prompt ?? sum - tokens.output });
    if (!priced) return;
    add(spend.cost, priced.cost);
    spend.uncached += priced.uncached;
    day.cost +=
      priced.cost.input + priced.cost.output + priced.cost.cacheRead + priced.cost.cacheWrite;
  }
}
