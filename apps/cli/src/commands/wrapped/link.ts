import { fromBase36, type Io, number, Reader, toBase36, Writer } from './coder';
import { inscription } from './colophon';
import {
  agentIds,
  agentNames,
  cutIds,
  intentIds,
  languageNames,
  legendTexts,
  modelNames,
  type Names,
  shownAs,
  toolNames,
  traits,
} from './names';
import { cutReasons, cuts, named, reasons, streakOf } from './persona';
import type { Cut, DayTally, Report } from './report';

/**
 * A whole year in a link. Everything the page shows is in there, and nothing else is: what follows from something
 * already said is worked out again instead of being sent, and the rest is coded against what one would have guessed.
 *
 * The part behind the hash is `1`, for this way of writing it, followed by lowercase base36 (read case-insensitively
 * so QR codes can carry uppercase alphanumeric). Browsers keep the hash to themselves, so no server is told; whoever
 * has the link, or a picture of its code, can read all of it.
 */
export const HOME = 'https://wrapped.lody.ai/2026/';
const VERSION = '1';

const DAY = 86_400_000;
const EPOCH = Date.UTC(2026, 0, 1);
const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);
const cents = (dollars: number) => Math.round(dollars * 100);
const empty = (prompts: number): DayTally => ({ prompts, tools: 0, tokens: 0, cost: 0 });

/** Anyone can make a link, so nothing in one may ask for more than a page can hold, or bring markup along. */
function atMost(limit: number, value: number): number {
  if (value > limit) throw new RangeError(`${value} is more than ${limit}`);
  return value;
}
const plain = (text: string) =>
  text
    .replace(/[^\p{L}\p{M}\p{N}'\- ._:/@+#()[\]]/gu, '')
    .slice(0, 80)
    .replace(/[\uD800-\uDBFF]$/, '');

/** A text of its own, letter by letter: small letters, Chinese characters, the rest of ASCII, anything else. */
const alphabets: [from: number, size: number][] = [
  [97, 26],
  [0x4e00, 0x5200],
  [32, 95],
  [0, 65536],
];
export function spelled(io: Io, about: string, value = ''): string {
  const own = plain(value);
  const long = atMost(80, number(io, `${about}#`, 8, own.length));
  let [text, before] = ['', 0];
  for (let index = 0; index < long; index++) {
    const code = io.reading ? 0 : own.charCodeAt(index);
    const kind = alphabets.findIndex(([from, size]) => code >= from && code < from + size);
    let which = 0;
    while (which < 3 && !io.ask(`${about}${which}${before}`, 0.6, kind === which)) which++;
    const [from, size] = alphabets[which]!;
    text += String.fromCharCode(from + io.pick(size, io.reading ? 0 : code - from));
    before = which;
  }
  if (text !== plain(text)) throw new Error('not a plain text');
  return text;
}
function listed(io: Io, about: string, { room, list }: Names, value?: string): string {
  const at = value === undefined ? 0 : list.indexOf(value);
  if (!io.ask(`${about}?`, 0.97, at >= 0)) return spelled(io, about, value);
  const name = list[io.pick(room, Math.max(0, at))];
  if (name === undefined) throw new RangeError(`${about}: a name from a later version`);
  return name;
}
/** Four figures and a power of ten, which is more than the page ever shows. */
function rough(io: Io, about: string, value = 0): number {
  if (io.ask(`${about}<`, 0.1, value < 10_000)) return number(io, `${about}s`, 500, value);
  let [figures, power] = [value, 0];
  for (; figures >= 9999.5; figures /= 10) power++;
  power = atMost(12, number(io, `${about}^`, 4, power));
  return (1000 + io.pick(9000, io.reading ? 0 : Math.round(figures) - 1000)) * 10 ** power;
}
/** Counts that only go down, each judged by the one before. */
function falling(
  io: Io,
  about: string,
  first: number,
  limit: number,
  values?: readonly number[]
): number[] {
  const many = atMost(limit, number(io, `${about}#`, 6, values?.length));
  const counts: number[] = [];
  for (let index = 0; index < many; index++)
    counts.push(
      number(
        io,
        `${about}${index ? 'next' : 'first'}`,
        index ? counts[index - 1]! * 0.5 : first,
        values?.[index]
      )
    );
  return counts;
}

/** The one description of a year, walked alike by whoever writes it and whoever reads it. Its order is the format. */
function walk(io: Io, known?: Report): Report {
  const own = <T>(value: (report: Report) => T) => known && value(known);

  const year =
    2020 +
    io.pick(
      128,
      own((it) => it.year - 2020)
    );
  const first = Date.UTC(year, 0, 1);
  const total = (Date.UTC(year + 1, 0, 1) - first) / DAY;
  const dateOf = (day: number) => new Date(first + day * DAY).toISOString().slice(0, 10);
  const dayOf = (date: string) =>
    Math.min(total - 1, Math.max(0, (Date.parse(date) - first) / DAY));
  const weekdayOf = (day: number) => new Date(first + day * DAY).getUTCDay();
  const demo = io.ask('demo', 0.02, known?.demo);
  const unreadable = number(io, 'unreadable', 0, known?.unreadable);
  const checked = new Date(
    EPOCH +
      atMost(
        9999,
        number(
          io,
          'checked',
          362,
          own((it) => (Date.parse(it.spend.checked) - EPOCH) / DAY)
        )
      ) *
        DAY
  )
    .toISOString()
    .slice(0, 10);

  // How much was said on each day. Half of everything there is to know is in here.
  const said = Array.from({ length: total }, () => 0);
  const talked = known && said.map((_, day) => known.days[dateOf(day)]?.prompts ?? 0);
  const any = io.ask(
    'any',
    0.99,
    talked?.some((value) => value > 0)
  );
  let from = 0;
  if (any) {
    from = io.pick(
      total,
      talked?.findIndex((value) => value > 0)
    );
    let last = -1;
    if (talked) {
      for (let i = talked.length - 1; i >= 0; i--) {
        if ((talked[i] ?? 0) > 0) {
          last = i;
          break;
        }
      }
    }
    const to = from + io.pick(total - from, talked && last - from);
    let pace = 20;
    for (let day = from; day <= to; day++) {
      const [yesterday, lastWeek] = [said[day - 1] ?? 0, said[day - 7] ?? 0];
      const lit =
        day === from ||
        day === to ||
        io.ask(
          `lit${yesterday > 0}${lastWeek > 0}`,
          yesterday > 0 ? 0.85 : 0.5,
          talked && talked[day]! > 0
        );
      if (!lit) continue;
      said[day] =
        1 +
        atMost(
          99_999,
          number(
            io,
            'said',
            pace * 0.6 + (lastWeek || pace) * 0.2 + (yesterday || pace) * 0.2 - 1,
            talked && talked[day]! - 1
          )
        );
      pace = pace * 0.75 + said[day]! * 0.25;
    }
  }
  const lamps = said.flatMap((value, day) => (value > 0 ? [day] : []));
  const prompts = sum(said);
  /** A date, usually one of a day that has something said on it. */
  const date = (value?: string): string => {
    const at = value === undefined ? 0 : lamps.indexOf(dayOf(value));
    return dateOf(
      lamps.length > 0 && io.ask('lamp', 0.97, at >= 0)
        ? lamps[io.pick(lamps.length, Math.max(0, at))]!
        : io.pick(total, value === undefined ? 0 : dayOf(value))
    );
  };
  const earlier = number(
    io,
    'earlier',
    0,
    own((it) => from - dayOf(Object.keys(it.days).sort()[0] ?? dateOf(from)))
  );

  const hours: number[] = [];
  let left = prompts;
  for (let hour = 0; hour < 23; hour++) {
    const near = left / (24 - hour);
    const value =
      left === 0
        ? 0
        : number(
            io,
            'hour',
            hour === 0 ? near : (hours[hour - 1]! * 2 + near) / 3,
            own((it) => Math.min(left, it.hours[hour]!))
          );
    hours.push(atMost(left, value));
    left -= value;
  }
  hours.push(left);
  const latest = io.ask(
    'latest',
    0.8,
    own((it) => it.latest !== null)
  )
    ? { minute: io.pick(1440, known?.latest?.minute), date: date(known?.latest?.date) }
    : null;

  const agents = falling(
    io,
    'sessions',
    prompts / 4,
    40,
    known?.agents.map((agent) => agent.sessions)
  ).map((sessions, index) => {
    const agent = known?.agents[index];
    const id = listed(io, 'agent', agentIds, agent?.id);
    return {
      id,
      name: agentNames[id] ?? id,
      sessions,
      subagents: 0,
      prompts: 0,
      model: null,
      weeks: Array.from({ length: 53 }, () => 0),
      tools: number(io, 'agent tools', sessions * 100, agent?.tools),
      activeHours: number(io, 'agent hours', sessions, agent?.activeHours),
      tokens: io.ask('silent', 0.15, agent && agent.tokens === 0) ? 0 : 1,
      talks: io.ask('talks', 0.95, agent && agent.prompts > 0),
    };
  });
  // Each week's words are known already; what is left is who heard them. The last one has whatever remains.
  const hearers = agents.flatMap((agent, index) =>
    agent.talks
      ? [{ agent, own: known?.agents[index]!.weeks, was: 'some' as 'all' | 'some' | 'none' }]
      : []
  );
  for (let week = 0; week < 53; week++) {
    let rest = sum(said.slice(week * 7, week === 52 ? total : week * 7 + 7));
    for (const [index, hearer] of hearers.entries()) {
      let heard = rest;
      if (index < hearers.length - 1 && rest > 0) {
        const value = hearer.own && Math.min(rest, hearer.own[week]!);
        const { was } = hearer;
        if (!io.ask(`all ${was}`, { none: 0.05, some: 0.3, all: 0.8 }[was], value === rest))
          heard = io.ask(`none ${was}`, was === 'none' ? 0.85 : 0.3, value === 0)
            ? 0
            : 1 + io.pick(rest - 1, value && value - 1);
        hearer.was = heard === rest ? 'all' : heard === 0 ? 'none' : 'some';
      }
      hearer.agent.weeks[week] = heard;
      hearer.agent.prompts += heard;
      rest -= heard;
    }
  }

  const toolCalls = sum(agents.map((agent) => agent.tools));
  const subagents = number(io, 'subagents', prompts / 5, known?.totals.subagents);
  const typedChars = number(io, 'typed', prompts * 100, known?.totals.typedChars);
  const replyChars = number(io, 'replied', typedChars * 20, known?.totals.replyChars);
  const projects = number(io, 'projects', 30, known?.totals.projects);
  // The parts are rounded one by one, so the whole may be a few off.
  const worked = Math.max(0, sum(agents.map((agent) => agent.activeHours)) - 10);
  const activeHours =
    worked +
    number(
      io,
      'hours',
      10,
      own((it) => it.totals.activeHours - worked)
    );
  const tokens = {
    total: number(io, 'tokens', 2 ** 32, known?.totals.tokens.total),
    cacheRead: 0,
    input: rough(io, 'token kind', known?.totals.tokens.input),
    output: rough(io, 'token kind', known?.totals.tokens.output),
    cacheWrite: rough(io, 'token kind', known?.totals.tokens.cacheWrite),
  };
  tokens.cacheRead = Math.max(0, tokens.total - tokens.input - tokens.output - tokens.cacheWrite);

  const ranked = (
    about: string,
    names: Names,
    start: number,
    items?: readonly { name: string; count: number }[]
  ) =>
    falling(
      io,
      about,
      start,
      40,
      items?.map((item) => item.count)
    ).map((count, index) => ({
      name: listed(io, `${about} name`, names, items?.[index]?.name),
      count,
    }));
  const tools = ranked('tool', toolNames, toolCalls * 0.6, known?.tools);
  const languages = ranked('language', languageNames, toolCalls / 50, known?.languages);
  const models = ranked('model', modelNames, toolCalls * 0.4, known?.models).map((model, index) => {
    const it = known?.models[index];
    const used = rough(io, 'model tokens', it?.tokens);
    // Asked for, not looked up: a price that is listed later must not change what an old link says.
    return {
      ...model,
      tokens: used,
      cost: io.ask('priced', 0.97, it && it.cost !== null)
        ? number(io, 'cost', used / 16_000, it && cents(it.cost ?? 0)) / 100
        : null,
    };
  });
  const added = Math.max(0, cents(sum(models.map((model) => model.cost ?? 0))) - 16);
  const cost =
    (added +
      number(
        io,
        'total cost',
        16,
        own((it) => cents(it.spend.cost) - added)
      )) /
    100;
  const uncached =
    number(
      io,
      'uncached',
      cost * 700,
      own((it) => cents(it.spend.uncached))
    ) / 100;
  const top = io.ask(
    'top',
    0.95,
    own((it) => it.spend.top !== null)
  )
    ? {
        date: date(known?.spend.top?.date),
        cost:
          number(
            io,
            'top cost',
            cost * 5,
            own((it) => cents(it.spend.top?.cost ?? 0))
          ) / 100,
      }
    : null;

  const phrases = falling(
    io,
    'phrase',
    prompts / 20,
    12,
    known?.phrases.map((phrase) => phrase.count)
  ).map((count, index) => {
    const phrase = known?.phrases[index];
    const id = listed(io, 'intent', intentIds, phrase?.id) as Report['phrases'][number]['id'];
    return { id, text: listed(io, `said ${id === 'own'}`, shownAs(id), phrase?.text), count };
  });

  const busiest = io.ask(
    'busiest',
    0.99,
    own((it) => it.busiest !== null)
  )
    ? {
        date: date(known?.busiest?.date),
        prompts: 0,
        tools: number(
          io,
          'busiest tools',
          (toolCalls / Math.max(1, lamps.length)) * 2,
          known?.busiest?.tools
        ),
      }
    : null;
  if (busiest) busiest.prompts = said[dayOf(busiest.date)]!;
  const bigDay = busiest && {
    date: busiest.date,
    sessions: number(io, 'big day', 10, known?.bigDay?.sessions),
    lanes: [],
  };
  // Only the three that are shown, and those only if one of them outlasted a day.
  const long = io.ask(
    'overnight',
    0.4,
    own((it) => (it.longest[0]?.ms ?? 0) > DAY)
  );
  const longest =
    !long || agents.length === 0
      ? []
      : Array.from(
          {
            length:
              1 +
              io.pick(
                3,
                own((it) => Math.min(3, it.longest.length) - 1)
              ),
          },
          (_, index) => {
            const session = known?.longest[index];
            return {
              ms: number(io, 'seconds', 90_000, session && session.ms / 1000) * 1000,
              agent:
                agents[
                  io.pick(
                    agents.length,
                    session &&
                      Math.max(
                        0,
                        agents.findIndex((agent) => agent.id === session.agent)
                      )
                  )
                ]!.id,
              date: date(session?.date),
              tools: number(io, 'session tools', 3000, session?.tools),
              prompts: 0,
            };
          }
        );

  const text = listed(io, 'legend', legendTexts, known?.persona.text);
  if (!/^\p{Script=Han}{1,4}$/u.test(text)) throw new Error('not a seal');
  const streak = streakOf(lamps.map(dateOf));
  const trait = listed(io, 'trait', traits, known?.persona.id) as keyof typeof reasons;
  const each = (value: number) => Math.round(value / Math.max(1, prompts));
  const expected: Partial<Record<string, number>> = {
    balanced: 0,
    streak: streak.days,
    loyal: sum(agents.map((agent) => agent.sessions)),
    again: phrases.find((phrase) => phrase.id === 'go')?.count,
    terse: each(typedChars),
    verbose: each(typedChars),
    delegate: subagents,
    hands: each(toolCalls),
  };
  const value = number(
    io,
    `because ${trait in expected}`,
    expected[trait] ?? 30,
    known?.persona.value
  );
  const word =
    trait === 'again'
      ? listed(
          io,
          'said false',
          shownAs('go'),
          known &&
            (known.phrases.find((phrase) => phrase.id === 'go')?.text ?? shownAs('go').list[0])
        )
      : '';
  const cutId = listed(io, 'cut', cutIds, known?.cut.id) as Cut['id'];
  if (!Object.hasOwn(reasons, trait) || !Object.hasOwn(cuts, cutId))
    throw new Error('neither a trait nor a cut');
  const asked = io.ask('asked', 0.1, known?.cut.asked);
  const cutValue = asked
    ? 0
    : { han: 0, mixed: 0, round: 0, qin: streak.days, xi: each(toolCalls), yuan: each(typedChars) }[
        cutId
      ];
  const cut: Cut = asked
    ? named(cuts[cutId])
    : { id: cutId, name: cuts[cutId], value: cutValue, asked, reason: cutReasons[cutId](cutValue) };

  const days = Object.fromEntries(lamps.map((day) => [dateOf(day), empty(said[day]!)]));
  if (earlier > 0)
    days[dateOf(atMost(from, earlier) === earlier ? from - earlier : from)] = empty(0);
  const weekdays = [0, 1, 2, 3, 4, 5, 6].map((weekday) =>
    sum(said.filter((_, day) => weekdayOf(day) === weekday))
  );
  return {
    schema: 'suiyin/v3',
    year,
    generatedAt: '',
    demo,
    unreadable,
    agents: agents.map(({ talks, ...agent }) => agent),
    totals: {
      sessions: sum(agents.map((agent) => agent.sessions)),
      subagents,
      prompts,
      typedChars,
      replyChars,
      toolCalls,
      activeHours,
      tokens,
      activeDays: lamps.length,
      projects,
    },
    days,
    hours,
    weekdays,
    peakHour: hours.indexOf(Math.max(...hours)),
    tools,
    models,
    languages,
    phrases,
    busiest,
    streak,
    marathon: null,
    longest,
    bigDay,
    latest,
    spend: {
      cost,
      uncached,
      tokens: 0,
      kinds: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      checked,
      top,
    },
    persona: { id: trait, text, value, reason: reasons[trait](value, word) },
    cut,
    seal: [],
    colophon: { text: inscription(year, prompts), glyphs: [] },
  };
}

/** CRC-16, outside of the coder, so that a damaged link is turned away before anything in it is believed. */
function crc(bytes: Uint8Array): number {
  let rest = 0xffff;
  for (const byte of bytes) {
    rest ^= byte << 8;
    for (let bit = 0; bit < 8; bit++)
      rest = (rest & 0x8000 ? (rest << 1) ^ 0x1021 : rest << 1) & 0xffff;
  }
  return rest;
}
export function pack(report: Report): Uint8Array {
  const io = new Writer();
  walk(io, report);
  const body = io.end();
  const sum = crc(body);
  return Uint8Array.from([...body, sum >> 8, sum & 255]);
}
/** Throws unless there is exactly a year in there. */
export function unpack(bytes: Uint8Array): Report {
  const body = bytes.subarray(0, -2);
  if (bytes.length < 3 || crc(body) !== bytes.at(-2)! * 256 + bytes.at(-1)!)
    throw new Error('damaged');
  return walk(new Reader(body));
}

/** What goes behind the hash. */
export const codeOf = (report: Report): string => VERSION + toBase36(pack(report));
export const linkOf = (report: Report, home = HOME): string => `${home}#${codeOf(report)}`;
/** The year in a link, or null when there is none. Where the link leads does not matter, only what it carries. */
export function readLink(link: string): Report | null {
  const code = /^https?:\/\/[^#]+#1([0-9a-zA-Z]{4,6000})$/.exec(link)?.[1];
  if (!code) return null;
  try {
    return unpack(fromBase36(code));
  } catch {
    return null;
  }
}
