import { costOf } from './prices';
import { TallyBuilder } from './tally';
import type { Tally } from './report';

/** A made-up year, the same on every run. The page labels it as sample data. */
export function demoTally(year: number): Tally {
  let state = 20260101;
  const random = () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
  const { tally } = new TallyBuilder(year, 'UTC');
  const start = Date.UTC(year, 0, 1);
  for (let index = 0; index < 365; index++) {
    const day = new Date(start + index * 86_400_000);
    const weekend = [0, 6].includes(day.getUTCDay());
    const season = 0.35 + 0.65 * (index / 365) + 0.35 * Math.sin(index / 23);
    const away = (index > 40 && index < 50) || (index > 272 && index < 279);
    const prompts =
      away || random() < (weekend ? 0.45 : 0.08)
        ? 0
        : Math.round((8 + random() * 46) * Math.max(0.15, season) * (weekend ? 0.6 : 1));
    if (prompts === 0) continue;
    tally.days[day.toISOString().slice(0, 10)] = {
      prompts,
      tools: prompts * (9 + Math.round(random() * 14)),
      tokens: prompts * 1_150_000,
      cost: 0,
    };
    tally.weekdays[day.getUTCDay()]! += prompts;
    tally.prompts += prompts;
  }
  const shape = [7, 5, 3, 1, 0, 0, 0, 1, 2, 4, 7, 8, 4, 4, 7, 8, 8, 6, 4, 5, 7, 9, 10, 9];
  const weight = shape.reduce((a, b) => a + b, 0);
  tally.hours = shape.map((value) => Math.round((tally.prompts * value) / weight));
  tally.hours[23]! += tally.prompts - tally.hours.reduce((a, b) => a + b, 0);
  tally.toolCalls = Object.values(tally.days).reduce((sum, day) => sum + day.tools, 0);
  tally.sessions = { claude: 812, codex: 436, cursor: 158, opencode: 64, kimi: 31 };
  tally.subagents = 1204;
  tally.typedChars = tally.prompts * 41;
  tally.replyChars = tally.prompts * 1630;
  tally.activeMs = 1126 * 3_600_000;
  tally.tokens = {
    input: 48_200_000,
    output: 91_400_000,
    cacheRead: 8_460_000_000,
    cacheWrite: 312_000_000,
  };
  tally.tools = {
    终端: 52_310,
    读文件: 24_106,
    改文件: 14_882,
    搜代码: 11_940,
    上网: 2_204,
    派分身: 1_204,
    列计划: 890,
    MCP: 2_631,
  };
  tally.models = {
    'claude-opus-5-5': 21_400,
    'gpt-5.5': 9_320,
    'claude-sonnet-5-5': 6_110,
    'claude-opus-4-6': 3_902,
  };
  const calls = Object.values(tally.models).reduce((sum, value) => sum + value, 0);
  for (const [name, value] of Object.entries(tally.models)) {
    const part = (tokens: number) => Math.round((tokens * value) / calls);
    const tokens = {
      input: part(tally.tokens.input),
      output: part(tally.tokens.output),
      cacheRead: part(tally.tokens.cacheRead),
      cacheWrite: part(tally.tokens.cacheWrite),
    };
    tally.spend[name] = { tokens, ...costOf(name, tokens, { hour: 0, prompt: 0 })! };
  }
  const worth = Object.values(tally.spend).reduce(
    (sum, { cost }) => sum + cost.input + cost.output + cost.cacheRead + cost.cacheWrite,
    0
  );
  for (const day of Object.values(tally.days)) day.cost = (worth * day.prompts) / tally.prompts;
  tally.languages = {
    TypeScript: 8_204,
    Rust: 2_310,
    CSS: 1_406,
    Markdown: 1_220,
    Swift: 870,
    Python: 402,
  };
  const often = (count: number) => ({ count, days: [] });
  tally.said = {
    go: { 继续: often(1_214) },
    wrong: { 不对: often(386) },
    please: { 请: often(341) },
    look: { 看一下: often(298) },
    thanks: { 谢谢: often(167) },
    ugly: { 太丑了: often(92) },
  };
  tally.projects = Object.fromEntries(Array.from({ length: 27 }, (_, index) => [`p${index}`, 1]));
  tally.marathon = { ms: 11.4 * 3_600_000, date: `${year}-11-07`, agent: 'claude', tools: 1_932 };
  const agents = [
    'claude',
    'claude',
    'codex',
    'claude',
    'cursor',
    'codex',
    'claude',
    'opencode',
    'claude',
    'kimi',
  ];
  const [bigDay] = Object.entries(tally.days).sort((a, b) => b[1].prompts - a[1].prompts)[0]!;
  tally.log = Array.from({ length: 26 }, (_, index) => {
    const date =
      index < 12
        ? bigDay
        : new Date(start + Math.floor(random() * 364) * 86_400_000).toISOString().slice(0, 10);
    const spans = [];
    for (let at = 540 + Math.round(random() * 500); at < 1400 && spans.length < 2 + (index % 5);) {
      const to = Math.min(1435, at + 10 + Math.round(random() * 90));
      spans.push({ date, from: at, to });
      at = to + 15 + Math.round(random() * 120);
    }
    return {
      agent: agents[index % agents.length]!,
      ms: (index === 12 ? 11.4 : 0.8 + random() * 6.5) * 3_600_000,
      prompts: 6 + Math.round(random() * 60),
      tools: 80 + Math.round(random() * 1400),
      spans,
    };
  });
  const starts: Record<string, number> = {
    claude: 0,
    codex: 14,
    cursor: 0,
    opencode: 30,
    kimi: 41,
  };
  const favourites: Record<string, string> = {
    claude: 'claude-opus-5-5',
    codex: 'gpt-5.5',
    cursor: 'claude-sonnet-5-5',
    opencode: 'claude-opus-4-6',
    kimi: 'kimi-k2',
  };
  const all = Object.values(tally.sessions).reduce((a, b) => a + b, 0);
  const said = Array.from({ length: 53 }, () => 0);
  for (const [date, day] of Object.entries(tally.days))
    said[Math.min(52, Math.floor((Date.parse(date) - start) / 604_800_000))]! += day.prompts;
  const left = [...said];
  for (const [id, sessions] of Object.entries(tally.sessions)) {
    const share = sessions / all;
    const weeks = Array.from({ length: 53 }, (_, week) => {
      if (id === 'claude' || week < starts[id]! || (id === 'cursor' && week > 26)) return 0;
      const part = Math.min(left[week]!, Math.round(said[week]! * share * (0.4 + random() * 1.6)));
      left[week]! -= part;
      return part;
    });
    // The first one has whatever the others left.
    tally.harnesses[id] = {
      subagents: id === 'claude' ? 1_204 : 0,
      prompts: weeks.reduce((a, b) => a + b, 0),
      tools: Math.round(tally.toolCalls * share),
      activeMs: tally.activeMs * share,
      tokens: 8_911_600_000 * share,
      weeks,
      models: { [favourites[id]!]: Math.round(40_000 * share) },
    };
  }
  Object.assign(tally.harnesses.claude!, { weeks: left, prompts: left.reduce((a, b) => a + b, 0) });
  tally.latest = { minute: 4 * 60 + 47, date: `${year}-06-19` };
  return tally;
}
