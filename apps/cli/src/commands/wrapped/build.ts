import { inscription } from './colophon';
import { habits } from './habits';
import { agentNames } from './names';
import { cutOf, named, personaOf, streakOf } from './persona';
import type { Report, Tally, Tokens } from './report';
import { checked, priceOf } from './prices';

const ranked = (counts: Record<string, number>, limit: number) =>
  Object.entries(counts)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([name, count]) => ({ name, count }));

const sum = (tokens: Tokens) => tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;

export function buildReport(
  tally: Tally,
  options: {
    year: number;
    owner?: string;
    seal?: string;
    cut?: string;
    demo?: boolean;
    unreadable?: number;
  }
): { report: Report } {
  const active = Object.entries(tally.days).filter(([, day]) => day.prompts > 0);
  const streak = streakOf(active.map(([date]) => date));
  const persona = personaOf(tally, streak, options.owner);
  if (options.seal) persona.text = options.seal;
  const cut = options.cut ? named(options.cut) : cutOf(tally, streak);
  const { tokens } = tally;
  const priced = Object.entries(tally.spend)
    .filter(([name]) => priceOf(name))
    .map(([, spent]) => spent);
  const kinds = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const { cost } of priced) {
    for (const kind of ['input', 'output', 'cacheRead', 'cacheWrite'] as const)
      kinds[kind] += cost[kind];
  }
  const [dearest] = Object.entries(tally.days)
    .filter(([, day]) => day.cost > 0)
    .sort((a, b) => b[1].cost - a[1].cost);
  const phrases = habits(tally.said, Object.keys(tally.projects)).slice(0, 6);
  const [busiest] = active.sort((a, b) => b[1].prompts - a[1].prompts);
  const agents = ranked(tally.sessions, 20);
  const longest = [...tally.log]
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 16)
    .map(({ spans, ...session }) => ({ ...session, date: spans[0]!.date }));
  const lanes = busiest
    ? tally.log.flatMap(({ agent, spans }) => {
        const today = spans
          .filter((span) => span.date === busiest[0])
          .map((span): [number, number] => [span.from, span.to]);
        return today.length > 0 ? [{ agent, spans: today }] : [];
      })
    : [];
  const length = (spans: [number, number][]) =>
    spans.reduce((total, [from, to]) => total + to - from, 0);
  return {
    report: {
      schema: 'suiyin/v3',
      year: options.year,
      generatedAt: new Date().toISOString(),
      demo: options.demo ?? false,
      agents: agents.map(({ name, count }) => {
        const { activeMs, models, ...own } = tally.harnesses[name] ?? {
          subagents: 0,
          prompts: 0,
          tools: 0,
          activeMs: 0,
          tokens: 0,
          weeks: Array<number>(53).fill(0),
          models: {},
        };
        return {
          id: name,
          name: agentNames[name] ?? name,
          sessions: count,
          ...own,
          activeHours: Math.round(activeMs / 3_600_000),
          model: ranked(models, 1)[0]?.name ?? null,
        };
      }),
      totals: {
        sessions: agents.reduce((total, agent) => total + agent.count, 0),
        subagents: tally.subagents,
        prompts: tally.prompts,
        typedChars: tally.typedChars,
        replyChars: tally.replyChars,
        toolCalls: tally.toolCalls,
        activeHours: Math.round(tally.activeMs / 3_600_000),
        tokens: { ...tokens, total: sum(tokens) },
        activeDays: active.length,
        projects: Object.keys(tally.projects).length,
      },
      days: tally.days,
      hours: tally.hours,
      weekdays: tally.weekdays,
      peakHour: tally.hours.indexOf(Math.max(...tally.hours)),
      tools: ranked(tally.tools, 8),
      models: ranked(tally.models, 12).map(({ name, count }) => {
        const spent = tally.spend[name];
        return {
          name,
          count,
          tokens: spent ? sum(spent.tokens) : 0,
          cost: spent && priceOf(name) ? sum(spent.cost) : null,
        };
      }),
      spend: {
        cost: sum(kinds),
        uncached: priced.reduce((total, spent) => total + spent.uncached, 0),
        tokens: priced.reduce((total, spent) => total + sum(spent.tokens), 0),
        kinds,
        checked,
        top: dearest ? { date: dearest[0], cost: dearest[1].cost } : null,
      },
      languages: ranked(tally.languages, 6),
      phrases,
      busiest: busiest
        ? { date: busiest[0], prompts: busiest[1].prompts, tools: busiest[1].tools }
        : null,
      streak,
      marathon: tally.marathon,
      longest,
      bigDay: busiest
        ? {
            date: busiest[0],
            sessions: lanes.length,
            lanes: lanes.sort((a, b) => length(b.spans) - length(a.spans)).slice(0, 14),
          }
        : null,
      latest: tally.latest,
      persona,
      seal: [],
      cut,
      colophon: { text: inscription(options.year, tally.prompts), glyphs: [] },
      unreadable: options.unreadable ?? 0,
    },
  };
}
