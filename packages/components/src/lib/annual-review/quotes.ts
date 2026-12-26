import type { SessionTurn } from '@lody/shared/session-data';
import { storyDateKey } from './story-day';
import type { SinceYouCameStory, StoryQuotes } from './types';

/** Reads up to `limit` turns from the start or the end of one session, oldest first. */
export type ReadStoryTurns = (
  sessionId: string,
  from: 'start' | 'end',
  limit: number
) => Promise<readonly SessionTurn[]>;

const EDGE_TURNS = 24;
const ROUND_TURNS = 600;
const PEAK_TURNS = 60;

/** Wide characters count double, so a line of Chinese and a line of English end up as long. */
const QUOTE_WIDTH = 64;

/** The first thing someone actually said in a message, short enough to be a headline. */
export function toQuote(text: string): string | null {
  const plain = text
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]*>/g, ' ');
  const line = plain
    .split('\n')
    .map((part) =>
      part
        .replace(/^[\s#>*-]+/, '')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .find((part) => /[\p{L}\p{N}]/u.test(part));
  if (!line) return null;
  const sentence = /^.*?[。！？!?](?=\s|$|[^\s.。！？!?])/u.exec(line)?.[0] ?? line;
  let width = 0;
  let out = '';
  for (const char of sentence) {
    width += /[\u1100-\u11ff\u2e80-\ua4cf\uac00-\ud7af\uf900-\ufaff\uff00-\uff60]/.test(char)
      ? 2
      : 1;
    if (width > QUOTE_WIDTH) {
      const cut = /[\u2e80-\ua4cf]/.test(out) ? out : out.replace(/\s+\S*$/, '');
      return `${cut.trimEnd()}…`;
    }
    out += char;
  }
  return out.replace(/[。.]$/u, '');
}

function wordsOf(turn: SessionTurn): string | null {
  if (turn.role !== 'user') return null;
  for (const item of turn.items ?? []) {
    const { type, text } = item as { type?: string; text?: unknown };
    if (type !== 'text' || typeof text !== 'string') continue;
    const quote = toQuote(text);
    if (quote) return quote;
  }
  return null;
}

function turnTimes(turn: SessionTurn): number[] {
  const stamp =
    typeof turn.timestamp === 'number' ? turn.timestamp : Date.parse(String(turn.timestamp ?? ''));
  return [stamp, turn.startedAt, turn.endedAt].filter(
    (at): at is number => typeof at === 'number' && Number.isFinite(at)
  );
}

/**
 * Reads the few sentences the page quotes. Each part stands alone: a session
 * whose history is not on this device leaves the page with its title instead.
 */
export async function readStoryQuotes(
  story: Pick<SinceYouCameStory, 'first' | 'deepest' | 'peak' | 'now'>,
  read: ReadStoryTurns
): Promise<StoryQuotes> {
  const attempt = async (part: () => Promise<StoryQuotes>): Promise<StoryQuotes> => {
    try {
      return await part();
    } catch {
      return {};
    }
  };

  const parts = [
    attempt(async () => {
      const turns = await read(story.first.sessionId, 'start', EDGE_TURNS);
      const firstWords = turns.map(wordsOf).find((words) => words !== null);
      return firstWords ? { firstWords } : {};
    }),
    attempt(async () => {
      const turns = await read(story.deepest.sessionId, 'start', ROUND_TURNS);
      const complete = turns.length < ROUND_TURNS;
      const tail = complete ? turns : await read(story.deepest.sessionId, 'end', EDGE_TURNS);
      const said = turns.map(wordsOf).filter((words) => words !== null);
      const last = tail.map(wordsOf).findLast((words) => words !== null);
      const endedAt = Math.max(0, ...tail.flatMap(turnTimes).filter((at) => at <= story.now));
      return {
        ...(said[0] ? { deepestFirst: said[0] } : {}),
        ...(last && last !== said[0] ? { deepestLast: last } : {}),
        ...(complete && said.length > 0
          ? { deepestRounds: turns.filter((turn) => turn.role === 'user').length }
          : {}),
        ...(endedAt > 0 ? { deepestEndedAt: endedAt } : {}),
      };
    }),
    attempt(async () => {
      const lists = await Promise.all(
        story.peak.moments.map((moment) =>
          read(moment.sessionId, 'start', PEAK_TURNS).catch(() => [])
        )
      );
      const times = lists
        .flat()
        .flatMap(turnTimes)
        .filter((at) => at <= story.now && storyDateKey(at) === story.peak.date);
      const peakStoppedAt = Math.max(story.peak.stoppedAt, ...times);
      return { peakStoppedAt };
    }),
  ];
  return Object.assign({}, ...(await Promise.all(parts))) as StoryQuotes;
}
