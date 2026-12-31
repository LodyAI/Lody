import { plainPhrase } from './phrase';
import type { StoryCopy } from './story-copy';

const plain = (scenes: readonly (readonly string[])[]): string[][] =>
  scenes.map((lines) => lines.map((line) => plainPhrase(line).trim()).filter(Boolean));

/** The film as plain sentences, one group per scene, for whoever cannot see it. */
export function filmLines(copy: StoryCopy): string[][] {
  const { hero, calendar, peak, frames, cups, letter } = copy;
  return plain([
    [hero.lead, hero.words, hero.today],
    [calendar.title, calendar.body, ...calendar.legend],
    [
      peak.date,
      peak.body,
      ...peak.moments.map((moment) => `${moment.time} ${moment.words}`),
      `${peak.stoppedAt} ${peak.stopped}`,
    ],
    ...frames.map((frame) => [`${frame.label} ${frame.title}`, frame.body]),
    [cups.title, cups.body],
    [
      letter.lead,
      letter.words,
      letter.startedAt,
      letter.later,
      letter.lastWords,
      letter.endedAt,
      letter.lines ?? '',
    ],
    [copy.boats],
  ]);
}

/** The whole page as plain sentences, for copying. */
export function storyLines(copy: StoryCopy): string[][] {
  const { painting, tokens, postcard } = copy;
  return [
    ...filmLines(copy),
    ...plain([
      [painting.title, painting.body],
      ...(tokens && tokens.facts.length > 0
        ? [[tokens.title, ...tokens.facts.map(({ figure, label }) => `${figure}, ${label}`)]]
        : []),
      [postcard.title, postcard.line, postcard.why, postcard.summary],
    ]),
  ];
}

/** Typed words can hold characters that Markdown would read as formatting. */
const escapeMarkdown = (text: string): string => text.replace(/([\\`*_[\]<>#|])/g, '\\$1');

export function storyMarkdown(title: string, copy: StoryCopy): string {
  const scenes = storyLines(copy).map(([first, ...rest]) =>
    [`## ${escapeMarkdown(first!)}`, ...rest.map(escapeMarkdown)].join('\n\n')
  );
  return [`# ${escapeMarkdown(title)}`, ...scenes].join('\n\n') + '\n';
}
