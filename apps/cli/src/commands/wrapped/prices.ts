import type { Tokens } from './report';
import { type ListedTuple, syncedPrices } from './prices-data';

/** When the list below was last compared with the providers' own pages. */
export const checked = '2026-12-29';

/** US dollars for a million tokens: input, output, cache read, cache write for five minutes and for an hour. */
interface Price {
  input: number;
  output: number;
  read: number;
  write: number;
  hour: number;
}
interface Listed extends Price {
  long?: Price & { over: number };
}

const claude = (input: number, output: number, read = input / 10): Price => ({
  input,
  output,
  read,
  write: input * 1.25,
  hour: input * 2,
});
/** Prompts beyond `over` tokens pay the second set of prices for everything. */
const openai = (
  input: number,
  read: number,
  output: number,
  long?: [number, number, number]
): Listed => {
  // Writing to the cache costs nothing extra before GPT-5.6; where it does, transcripts do not record it.
  const plain = { input, output, read, write: input, hour: input };
  return long
    ? {
        ...plain,
        long: {
          over: 272_000,
          input: long[0],
          read: long[1],
          output: long[2],
          write: long[0],
          hour: long[0],
        },
      }
    : plain;
};
const xai = (input: number, read: number, output: number): Listed => ({
  ...openai(input, read, output),
  long: { ...openai(input * 2, read * 2, output * 2), over: 199_999 },
});

/** platform.claude.com/docs/en/about-claude/pricing, developers.openai.com/api/docs/pricing, docs.grok.com/docs/models */
const list: Record<string, Listed> = {
  'claude-fable-5-2': claude(8, 40, 0.2),
  'claude-mythos-5-2': claude(8, 40, 0.2),
  'claude-fable-5-1': claude(10, 50, 0.25),
  'claude-mythos-5-1': claude(10, 50, 0.25),
  'claude-fable-5': claude(10, 50),
  'claude-mythos-5': claude(10, 50),
  'claude-opus-5-6': claude(4, 20, 0.2),
  'claude-opus-5-5': claude(4, 20, 0.2),
  'claude-opus-5': claude(5, 25),
  'claude-opus-4-8': claude(5, 25),
  'claude-opus-4-7': claude(5, 25),
  'claude-opus-4-6': claude(5, 25),
  'claude-opus-4-5': claude(5, 25),
  'claude-opus-4-1': claude(15, 75),
  'claude-opus-4': claude(15, 75),
  'claude-sonnet-5-6': claude(2, 10, 0.1),
  'claude-sonnet-5-5': claude(2, 10, 0.1),
  'claude-sonnet-5': claude(2, 10),
  'claude-sonnet-4-6': claude(3, 15),
  'claude-sonnet-4-5': claude(3, 15),
  'claude-sonnet-4': claude(3, 15),
  'claude-haiku-5-5': { ...claude(0.1, 0.5), long: { ...claude(0.5, 2.5), over: 100_000 } },
  'claude-haiku-4-5': claude(1, 5),
  'gpt-6.3-astra': openai(8, 0.4, 40, [16, 0.8, 60]),
  'gpt-6.2-astra': openai(8, 0.4, 40, [16, 0.8, 60]),
  'gpt-6-astra': openai(10, 1, 50, [20, 2, 75]),
  'gpt-6.2-sol': openai(2, 0.1, 10, [4, 0.2, 15]),
  'gpt-6.1-sol': openai(2, 0.1, 10, [4, 0.2, 15]),
  'gpt-6-sol': openai(2, 0.2, 10, [4, 0.4, 15]),
  'gpt-6.1-terra': openai(1, 0.05, 5, [2, 0.1, 7.5]),
  'gpt-6-luna': openai(0.1, 0.01, 0.5, [0.2, 0.02, 0.75]),
  'gpt-5.6-sol': openai(5, 0.5, 30, [10, 1, 45]),
  'gpt-5.6-terra': openai(2, 0.2, 12, [4, 0.4, 18]),
  'gpt-5.6-luna': openai(0.2, 0.02, 1.2, [0.4, 0.04, 1.8]),
  'gpt-5.5': openai(5, 0.5, 30, [10, 1, 45]),
  'gpt-5.4': openai(2.5, 0.25, 15, [5, 0.5, 22.5]),
  'gpt-5.4-mini': openai(0.75, 0.075, 4.5),
  'gpt-5.4-nano': openai(0.2, 0.02, 1.25),
  'gpt-5.3-codex': openai(1.75, 0.175, 14),
  'gpt-5.2': openai(1.75, 0.175, 14),
  'gpt-5.1': openai(1.25, 0.125, 10),
  'grok-4.7': xai(2, 0.5, 6),
  'grok-4.6': xai(2, 0.5, 6),
  'grok-4.5': xai(2, 0.3, 6),
  'grok-4.3': xai(1.25, 0.2, 2.5),
};

function unpack(tuple: ListedTuple): Listed {
  const plain: Price = {
    input: tuple[0],
    output: tuple[1],
    read: tuple[2],
    write: tuple[3],
    hour: tuple[4],
  };
  return tuple.length === 11
    ? {
        ...plain,
        long: {
          over: tuple[5],
          input: tuple[6],
          output: tuple[7],
          read: tuple[8],
          write: tuple[9],
          hour: tuple[10],
        },
      }
    : plain;
}

function lookup(key: string): Listed | undefined {
  const exact = list[key];
  if (exact) return exact;
  const synced = syncedPrices[key];
  return synced ? unpack(synced) : undefined;
}

/** The listed price of a model, or undefined: an unknown model is left out of the sum, never guessed at. */
export function priceOf(id: string): Listed | undefined {
  const base = id
    .toLowerCase()
    .replace(/^.*\//, '')
    .replace(/\[.*\]$/, '')
    .replace(/[-@]\d{8}$/, '');
  return lookup(base) ?? lookup(base.replace(/-(low|medium|high|xhigh|minimal)$/, ''));
}

/** What one response would have cost at list price, by kind, and what it would have cost with no cache at all. */
export function costOf(
  id: string,
  tokens: Tokens,
  { hour, prompt }: { hour: number; prompt: number }
): { cost: Tokens; uncached: number } | undefined {
  const listed = priceOf(id);
  if (!listed) return undefined;
  const price = listed.long && prompt > listed.long.over ? listed.long : listed;
  const output = (tokens.output * price.output) / 1e6;
  return {
    cost: {
      input: (tokens.input * price.input) / 1e6,
      output,
      cacheRead: (tokens.cacheRead * price.read) / 1e6,
      cacheWrite: ((tokens.cacheWrite - hour) * price.write + hour * price.hour) / 1e6,
    },
    uncached: ((tokens.input + tokens.cacheRead + tokens.cacheWrite) * price.input) / 1e6 + output,
  };
}
