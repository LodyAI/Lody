import assert from 'node:assert/strict';
import { test } from 'vitest';
import { buildReport } from './build';
import { fromBase36, number, Reader, toBase36, Writer } from './coder';
import { demoTally } from './demo';
import { lexicons } from './lexicon/index';
import { codeOf, HOME, linkOf, pack, readLink, spelled, unpack } from './link';
import {
  agentIds,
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
import { cuts, legends, named, reasons } from './persona';
import type { Report, Tally } from './report';
import { TallyBuilder } from './tally';
const sample =
  '#1521xpl8poadzjfztkb235h4zqtbpymo1g9nipezud638xv69uoxjy344ngj643h2vuc6a70m9it52ucxhvw3b9bego3yedjqyf31mno90uy5r0jwuy3zahhbnmgwexmy9u2asefuccare1sfslldjmyxdczwmk595n614aozftikb1xcinuiemb5a0w7zvt1jnq6g2hwsd5z6bgs4rwetnfbpsvuu7d9mgbps5t05dpcsc0itwo1c7lm3mm3j6cj6ytlxnvq4ac5vl7sur45gxgoth80jqfbcm4asw63d5ek4c6loyxnan051lp2tef020tmzuvocxxc0xh6pkp2jypt8hgvcnd4be86qqb6k9mn42wio4enagtlqhgc2wf42lkshenzupld3rxqewn9qbzkxzz0cibm9cr6owz50lpyu516v826pe107fvzckr15q2i5ijjvi9w3qymf2brvqzgxupqgzkeumsyyn5mp5nw889za0jirfcr8bbnkrhpjzdnmlls0qrjrqujxa89qomg983zimgdjyj01bm56yic4kia5la9pshx151sfza2syo5wgmxjyo18auqfa60gf932r4yia8uly78vxbp6e3ro7rq9up6ezhcjum3nf7sbkg4hggzdns52yqeqzc6mmdqihzzdjd2eo82l9kke3pqw69dihc7p0m0u3vw3nuxtx3c75j0wtls42p5rdx6xdy';

const yearOf = (change: (tally: Tally) => void = () => {}, seal?: string): Report => {
  const tally = demoTally(2026);
  change(tally);
  return buildReport(tally, { year: 2026, demo: true, ...(seal ? { seal } : {}) }).report;
};
const report = yearOf();
const there = (it: Report) => readLink(linkOf(it))!;
const date = (day: number) => new Date(Date.UTC(2026, 0, 1 + day)).toISOString().slice(0, 10);

test('what the page shows is the same after a trip through a link', () => {
  const back = there(report);
  for (const part of [
    'year',
    'demo',
    'unreadable',
    'hours',
    'weekdays',
    'peakHour',
    'tools',
    'languages',
    'phrases',
    'busiest',
    'streak',
    'latest',
    'persona',
    'cut',
    'colophon',
  ] as const)
    assert.deepEqual(back[part], report[part], part);
  const { tokens: sent, ...totals } = report.totals;
  const { tokens: got, ...others } = back.totals;
  assert.deepEqual(others, totals);
  assert.equal(got.total, sent.total);
  for (const kind of ['input', 'output', 'cacheRead', 'cacheWrite'] as const)
    assert.ok(Math.abs(got[kind] / sent[kind] - 1) < 0.0005, kind);
  assert.deepEqual(
    back.agents.map(({ id, name, sessions, prompts, tools, activeHours, weeks }) => ({
      id,
      name,
      sessions,
      prompts,
      tools,
      activeHours,
      weeks,
    })),
    report.agents.map(({ id, name, sessions, prompts, tools, activeHours, weeks }) => ({
      id,
      name,
      sessions,
      prompts,
      tools,
      activeHours,
      weeks,
    }))
  );
  assert.deepEqual(
    Object.entries(back.days).map(([day, { prompts }]) => [day, prompts]),
    Object.entries(report.days)
      .sort()
      .map(([day, { prompts }]) => [day, prompts])
  );
  report.models.forEach((model, index) => {
    assert.equal(back.models[index]!.name, model.name);
    assert.equal(back.models[index]!.count, model.count);
    assert.ok(Math.abs(back.models[index]!.cost! - model.cost!) <= 0.005);
  });
  assert.ok(Math.abs(back.spend.cost - report.spend.cost) <= 0.005);
  assert.ok(Math.abs(back.spend.uncached - report.spend.uncached) <= 0.005);
  assert.equal(back.bigDay!.sessions, report.bigDay!.sessions);
});

test('reading a year and writing it again gives the same link', () => {
  assert.equal(linkOf(there(report)), linkOf(report));
});

test('links that are already out there can still be read', () => {
  const old = readLink(`${HOME}${sample}`)!;
  assert.equal(old.totals.prompts, 5662);
  assert.equal(old.persona.reason, '说了 1,214 次「继续」');
  assert.deepEqual(
    old.models.map((model) => model.name),
    ['claude-opus-5-5', 'gpt-5.5', 'claude-sonnet-5-5', 'claude-opus-4-6']
  );
  assert.equal(`#${codeOf(old)}`, sample);
  assert.deepEqual(readLink(`${HOME}#${codeOf(old).toUpperCase()}`), old);
});

test('everything the CLI can say has its place in the lists, and there is room for more', () => {
  const holds = ({ room, list }: Names, names: readonly string[]) => {
    assert.deepEqual(
      names.filter((name) => !list.includes(name)),
      []
    );
    assert.ok(list.length <= room);
    assert.equal(new Set(list).size, list.length);
  };
  holds(legendTexts, legends);
  holds(traits, Object.keys(reasons));
  holds(cutIds, Object.keys(cuts));
  for (const lexicon of Object.values(lexicons)) {
    holds(intentIds, Object.keys(lexicon.said));
    for (const [intent, ways] of Object.entries(lexicon.said))
      holds(
        shownAs(intent),
        Object.keys(ways).map((way) => way.replace(/^=/, ''))
      );
  }
  for (const names of [agentIds, toolNames, languageNames, modelNames]) holds(names, []);
});

test("names nobody listed, words of one's own and a text of one's own travel too", () => {
  const own = yearOf((tally) => {
    tally.models['house/model-7b'] = 12;
    tally.sessions.homemade = 3;
    tally.said.own = { 说中文: { count: 900, days: [] }, 'ship it': { count: 800, days: [] } };
  }, '岁岁平安');
  const back = there(own);
  assert.deepEqual(
    back.models.map((model) => [model.name, model.cost === null]),
    own.models.map((model) => [model.name, model.cost === null])
  );
  assert.deepEqual(
    back.agents.map((agent) => agent.id),
    own.agents.map((agent) => agent.id)
  );
  assert.deepEqual(back.phrases, own.phrases);
  assert.equal(back.persona.text, '岁岁平安');
  assert.deepEqual(there({ ...report, cut: named('元朱文') }).cut, named('元朱文'));
});

test('sessions longer than a day come along, shorter ones are not shown and stay home', () => {
  assert.deepEqual(there(report).longest, []);
  const long = yearOf((tally) => {
    tally.log[0]!.ms = 97_200_000;
  });
  assert.deepEqual(
    there(long).longest.map(({ agent, date, tools, ms }) => [agent, date, tools, ms]),
    long.longest
      .slice(0, 3)
      .map(({ agent, date, tools, ms }) => [agent, date, tools, Math.round(ms / 1000) * 1000])
  );
});

test('a year with next to nothing in it is still a year', () => {
  const { tally } = new TallyBuilder(2026, 'UTC');
  tally.sessions = { claude: 1 };
  const none = buildReport(tally, { year: 2026 }).report;
  assert.deepEqual(there(none).totals, none.totals);
  tally.days = {
    '2026-12-31': { prompts: 1, tools: 0, tokens: 0, cost: 0 },
    '2026-02-01': { prompts: 0, tools: 3, tokens: 0, cost: 0 },
  };
  tally.prompts = tally.hours[23] = 1;
  const one = buildReport(tally, { year: 2026 }).report;
  assert.deepEqual(Object.keys(there(one).days).sort(), ['2026-02-01', '2026-12-31']);
  assert.equal(there(one).peakHour, 23);
});

test('the busiest year still fits a code a camera can read', () => {
  let state = 7;
  const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
  const busy = yearOf((tally) => {
    const weeks = Array.from({ length: 53 }, () => 0);
    tally.prompts = 0;
    for (let day = 0; day < 365; day++) {
      const prompts = Math.round(40 + random() * 260);
      tally.days[date(day)] = { prompts, tools: prompts * 40, tokens: 0, cost: 0 };
      tally.prompts += prompts;
      weeks[Math.min(52, Math.floor(day / 7))]! += prompts;
    }
    tally.hours = Array.from(
      { length: 24 },
      (_, hour) => Math.floor(tally.prompts / 24) + (hour === 0 ? tally.prompts % 24 : 0)
    );
    const agents = Object.values(tally.harnesses);
    agents.forEach((agent) => {
      agent.weeks = weeks.map(() => 0);
    });
    weeks.forEach((all, week) => {
      let rest = all;
      agents.forEach((agent, index) => {
        const part = index === agents.length - 1 ? rest : Math.floor(rest * random());
        agent.weeks[week] = part;
        rest -= part;
      });
    });
    agents.forEach((agent) => {
      agent.prompts = agent.weeks.reduce((a, b) => a + b, 0);
    });
  });
  assert.deepEqual(
    there(busy).agents.map((agent) => agent.weeks),
    busy.agents.map((agent) => agent.weeks)
  );
  // 101 cells a side at three pixels each is what the card has room for: 2,400 digits.
  assert.ok(codeOf(busy).length < 2400, String(codeOf(busy).length));
});

test('anything damaged, cut short or foreign is turned away', () => {
  const link = linkOf(report);
  for (const other of [
    'https://example.com/',
    HOME,
    `${HOME}#1`,
    `${HOME}#invite`,
    `${HOME}#1%3Cb%3E`,
    link.slice(0, -1),
    link.slice(0, -40),
    `${link}7`,
    link.replace('#1', '#2'),
  ])
    assert.equal(readLink(other), null, other.slice(0, 60));
  const bytes = pack(report);
  for (let at = 0; at < bytes.length; at++) {
    const bad = Uint8Array.from(bytes);
    bad[at]! ^= 0x15;
    assert.throws(() => unpack(bad), `byte ${at}`);
  }
});

test('a link made up with a good checksum can neither hang the page nor bring markup into it', () => {
  // The same sum as in link.ts, so that these get past the door.
  const signed = (body: number[]) => {
    let rest = 0xffff;
    for (const byte of body) {
      rest ^= byte << 8;
      for (let bit = 0; bit < 8; bit++)
        rest = (rest & 0x8000 ? (rest << 1) ^ 0x1021 : rest << 1) & 0xffff;
    }
    return Uint8Array.from([...body, rest >> 8, rest & 255]);
  };
  assert.deepEqual(signed([...pack(report).subarray(0, -2)]), pack(report));
  let state = 42;
  const random = () => (state = (state * 48271) % 2147483647);
  let read = 0;
  for (let round = 0; round < 1500; round++) {
    const body =
      round % 2
        ? Array.from({ length: random() % 700 }, () => random() % 256)
        : [...pack(report).subarray(0, -2)];
    if (round % 2 === 0)
      body[body.length - 1 - (random() % (round % 4 ? body.length : 40))] = random() % 256;
    try {
      const made = unpack(signed(body));
      read++;
      assert.ok(
        !/[<>"&`]/.test(
          JSON.stringify([
            made.phrases.map((it) => it.text),
            made.models.map((it) => it.name),
            made.agents.map((it) => [it.id, it.name]),
            made.tools.map((it) => it.name),
            made.languages.map((it) => it.name),
            made.persona,
          ]).replaceAll('"', '')
        )
      );
    } catch (error) {
      assert.ok(!(error instanceof assert.AssertionError), String(error));
    }
  }
  assert.ok(read > 5, String(read));
  // Somebody else's writer need not be as careful as ours, so the reader looks for itself.
  const writer = new Writer();
  number(writer, 'x#', 8, 1);
  writer.ask('x00', 0.6, false);
  writer.ask('x10', 0.6, false);
  writer.ask('x20', 0.6, true);
  writer.pick(95, '<'.charCodeAt(0) - 32);
  assert.throws(() => spelled(new Reader(writer.end()), 'x'), /plain/);
  const evil = structuredClone(report);
  evil.phrases[0] = { id: 'own', text: '"><img src=x onerror=alert(1)>', count: 9999 };
  evil.models[0]!.name = '<script>';
  assert.equal(there(evil).phrases[0]!.text, 'img srcx onerroralert(1)');
  assert.equal(there(evil).models[0]!.name, 'script');
});

test('numbers of any size survive, and base36 keeps every byte', () => {
  const values = [
    0,
    1,
    2,
    3,
    4,
    5,
    7,
    8,
    255,
    256,
    65_535,
    65_536,
    99_999_999,
    12_345_678_901,
    2 ** 45 + 1,
  ];
  const writer = new Writer();
  for (const value of values) number(writer, 'n', 50, value);
  const reader = new Reader(writer.end());
  assert.deepEqual(
    values.map(() => number(reader, 'n', 50)),
    values
  );
  for (const bytes of [[], [0], [0, 0, 0], [255], [255, 255], [1, 0, 0], [0, 0, 1]]) {
    const encoded = toBase36(Uint8Array.from(bytes));
    assert.match(encoded, /^[0-9a-z]+$/);
    assert.deepEqual([...fromBase36(encoded)], bytes);
    assert.deepEqual([...fromBase36(encoded.toUpperCase())], bytes);
  }
  assert.throws(() => fromBase36('abc-def'), /base36/);
});
