import { lexicons, type Intent } from './lexicon/index';

/** What was heard, by habit: how often each way of saying it, and on which days. Own words go by themselves, under `own`. */
export type Said = Record<string, Record<string, { count: number; days: string[] }>>;
export interface Habit {
  id: Intent | 'own';
  text: string;
  count: number;
}

/** Room for about a dozen Chinese characters, or five English words: what is said out of habit is said briefly. */
const BRIEF = 26;
const wide = (text: string) =>
  [...text].reduce(
    (sum, char) =>
      sum +
      (/[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uff60]/.test(char) ? 2 : 1),
    0
  );
/** Lower case, one space, no punctuation but the apostrophes and hyphens inside words. */
const plain = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('’', "'")
    .replace(/[^\p{L}\p{M}\p{N}'\- ]+/gu, ' ')
    .replace(/(?<![\p{L}\p{M}])['-]+|['-]+(?![\p{L}\p{M}])/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Scripts written without spaces are searched anywhere; the others, and single Korean syllables, only as whole words. */
const joined = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
const finder = (way: string) => {
  const text = plain(way);
  const safe = text.replace(/[/\\^$*+?.()|[\]{}]/g, '\\$&');
  if (way.startsWith('=')) return new RegExp(`^${safe}$`, 'u');
  return new RegExp(
    joined.test(text) && !/^[\uac00-\ud7af]$/.test(text)
      ? safe
      : `(?<![\\p{L}\\p{M}\\p{N}])${safe}(?![\\p{L}\\p{M}\\p{N}])`,
    'u'
  );
};
interface Entry {
  intent: Intent;
  shown: string;
  ways: RegExp[];
}
const books = Object.values(lexicons).map(({ not, never = [], said }) => ({
  not: not.map(finder),
  never: never.map(plain),
  entries: Object.entries(said).flatMap(([intent, entries]) =>
    Object.entries(entries).map(([shown, others]): Entry => ({
      intent: intent as Intent,
      shown: shown.replace(/^=/, ''),
      ways: [shown, ...others].map(finder),
    }))
  ),
}));
/** These ask for something to be done, so "don't" in front makes them something else. */
const asks = new Set<Intent>(['go', 'merge', 'commit', 'fix', 'clean', 'again', 'look', 'stop']);

/** The habits in one message, each at most once. */
export function saidIn(message: string): { intent: Intent; shown: string }[] {
  const text = plain(message);
  if (!text || wide(text) > BRIEF) return [];
  const found = new Map<Intent, string>();
  for (const { not, never, entries } of books) {
    const cleared = never.reduce((rest, word) => rest.replaceAll(word, ' '), text);
    const turned = not.some((word) => word.test(text));
    for (const { intent, shown, ways } of entries) {
      if (
        !found.has(intent) &&
        !(turned && asks.has(intent)) &&
        ways.some((way) => way.test(cleared))
      )
        found.set(intent, shown);
    }
  }
  return [...found].map(([intent, shown]) => ({ intent, shown }));
}

/** Whether a message no lexicon knows could be shown: plain words only, nothing that looks like a name, a place or a number. */
function harmless(message: string): boolean {
  const raw = message.normalize('NFKC').trim();
  const text = plain(raw);
  if (
    wide(text) > 14 ||
    [...text].length < 2 ||
    /[\p{N}/\\@#_:`~$<>=+*|&%{}[\]]|\p{L}\.\p{L}/u.test(raw)
  )
    return false;
  // A Latin word in a Chinese, Japanese or Korean sentence is nearly always the name of something.
  if (joined.test(text) && /\p{Script=Latin}/u.test(text)) return false;
  return !/(?<=.)\p{Lu}/u.test(raw);
}

const note = (said: Said, id: string, text: string, date: string) => {
  const own = ((said[id] ??= {})[text] ??= { count: 0, days: [] });
  own.count++;
  if (!own.days.includes(date)) own.days.push(date);
};
export function listen(said: Said, message: string, date: string): void {
  const heard = saidIn(message);
  heard.forEach(({ intent, shown }) => note(said, intent, shown, date));
  if (heard.length === 0 && harmless(message)) note(said, 'own', plain(message), date);
}
export function join(into: Said, next: Said): void {
  for (const [id, ways] of Object.entries(next)) {
    for (const [text, { count, days }] of Object.entries(ways)) {
      const own = ((into[id] ??= {})[text] ??= { count: 0, days: [] });
      own.count += count;
      own.days = [...new Set([...own.days, ...days])];
    }
  }
}

const [OFTEN, SPREAD] = [4, 3];
export const times = (said: Said, id: Intent): number =>
  Object.values(said[id] ?? {}).reduce((sum, { count }) => sum + count, 0);
/** Everything said out of habit, most often first. `projects` are the folders worked in; their names are nobody's habit. */
export function habits(said: Said, projects: readonly string[]): Habit[] {
  const names = new Set(projects.map((path) => plain(path.split(/[/\\]/).pop() ?? '')));
  const known = Object.entries(said)
    .filter(([id]) => id !== 'own')
    .map(([id, ways]): Habit => {
      const [text] = Object.entries(ways).sort(
        (a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0])
      )[0]!;
      return { id: id as Intent, text, count: times(said, id as Intent) };
    });
  const own = Object.entries(said.own ?? {})
    .filter(
      ([text, { count, days }]) =>
        count >= OFTEN &&
        days.length >= SPREAD &&
        !names.has(text) &&
        !text.split(' ').some((word) => names.has(word))
    )
    .map(([text, { count }]): Habit => ({ id: 'own', text, count }));
  return [...known, ...own].sort((a, b) => b.count - a.count || a.text.localeCompare(b.text));
}
