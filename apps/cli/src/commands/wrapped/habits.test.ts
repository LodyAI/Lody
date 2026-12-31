import assert from 'node:assert/strict';
import { test } from 'vitest';
import { habits, listen, saidIn, type Said } from './habits';
import { lexicons } from './lexicon/index';

const ids = (text: string) => saidIn(text).map(({ intent }) => intent);
const hear = (lines: [string, string?][]) => {
  const said: Said = {};
  lines.forEach(([text, date = '2026-05-01']) => listen(said, text, date));
  return said;
};
const days = ['2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05'];

test('one thing said in several languages is one habit, shown the way it was said most', () => {
  const said = hear([
    ['继续'],
    ['继续吧'],
    ['继续推进'],
    ['continue'],
    ['Keep going!'],
    ['続けて'],
    ['계속'],
    ['sigue'],
    ['weiter'],
  ]);
  assert.deepEqual(habits(said, []), [{ id: 'go', text: '继续', count: 9 }]);
  assert.deepEqual(habits(hear([['continue'], ['go on'], ['Continue.'], ['继续']]), []), [
    { id: 'go', text: 'continue', count: 4 },
  ]);
});
test('every language finds each of its own entries', () => {
  for (const [name, { said }] of Object.entries(lexicons)) {
    for (const [intent, entries] of Object.entries(said)) {
      for (const [shown, others] of Object.entries(entries)) {
        for (const way of [shown, ...others])
          assert.ok(
            ids(way.replace(/^=/, '')).includes(intent as never),
            `${name} ${intent} ${way}`
          );
      }
    }
  }
});
test('words inside other words, and requests turned round, do not count', () => {
  assert.deepEqual(ids('这个请求'), []);
  assert.deepEqual(ids('最好的方式是啥'), []);
  assert.deepEqual(ids('对话都停了'), []);
  assert.deepEqual(ids('prefix it'), []);
  assert.deepEqual(ids('whyever'), []);
  assert.deepEqual(ids('先别合并'), []);
  assert.deepEqual(ids("don't merge"), []);
  assert.deepEqual(ids('okay but not like this'), []);
  assert.deepEqual(ids('para el botón'), []);
});
test('only short messages are habits', () => {
  assert.deepEqual(ids(`继续${'说明'.repeat(20)}`), []);
});
test('what no lexicon knows comes up by being repeated on several days, in any language', () => {
  assert.deepEqual(habits(hear(days.map((day) => ['说中文', day])), []), [
    { id: 'own', text: '说中文', count: 5 },
  ]);
  assert.deepEqual(habits(hear(days.map((day) => ['Speak like a pirate', day])), []), []);
  assert.deepEqual(habits(hear(days.map((day) => ['Говори проще', day])), []), [
    { id: 'own', text: 'говори проще', count: 5 },
  ]);
  // Five times in one afternoon is a task, not a habit.
  assert.deepEqual(habits(hear(days.map(() => ['说中文'])), []), []);
});
test('repeated words that could give something away stay out', () => {
  for (const text of [
    '部署到 neon',
    '看 #4849',
    'src/a.ts',
    '找 Astra',
    'me@x.io',
    'my_table',
    '1',
    'a',
    'call Neon',
  ])
    assert.deepEqual(
      habits(hear(days.map((day) => [text, day])), []).filter(({ id }) => id === 'own'),
      [],
      text
    );
  assert.deepEqual(
    habits(hear(days.map((day) => ['ship suiyin', day])), ['/w/suiyin']).filter(
      ({ id }) => id === 'own'
    ),
    []
  );
});
test('the shown words fit a key', () => {
  for (const { said } of Object.values(lexicons)) {
    for (const entries of Object.values(said))
      Object.keys(entries).forEach((shown) => assert.ok([...shown].length <= 17, shown));
  }
});
