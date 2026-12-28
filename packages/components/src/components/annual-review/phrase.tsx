import { Fragment, type ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import lodyMark from '@/assets/annual-review/lody-mark.webp';
import { paper } from './paper.stylex';
import { LODY_MARK, WORKSPACE_MARK } from './story-copy';
import type { StoryWorkspace } from '@/lib/annual-review';
import { WorkspaceAvatar } from '../workspace-avatar';
import { avatar } from '@lody/ui/avatar/avatar.tokens.stylex';

const styles = stylex.create({
  together: { display: 'inline-block' },
  lody: { whiteSpace: 'nowrap' },
  mark: {
    display: 'inline-block',
    width: '1.15em',
    height: '1.15em',
    marginInlineEnd: '.28em',
    verticalAlign: '-.2em',
    filter: paper.brandLight,
  },
  tile: {
    marginInlineEnd: '.32em',
    verticalAlign: '-.22em',
    [avatar.sizeMedium]: '1.18em',
    [avatar.initialsMedium]: '.64em',
  },
});

const CJK = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uff60]/;

/** Chinese and Japanese run on without spaces; Korean, like Latin scripts, puts one between words. */
const phraseSpace = (text: string) => (CJK.test(text) && !/[\uac00-\ud7af]/.test(text) ? '' : ' ');

/** Words that must not be broken across lines. Scripts with spaces already keep theirs. */
export function splitWords(text: string): string[] {
  if (!CJK.test(text) || typeof Intl.Segmenter !== 'function') {
    return text.match(/(?:\S|\u00a0)*[^\S\u00a0]|(?:\S|\u00a0)+/g) ?? [''];
  }
  const words: string[] = [];
  for (const { segment, isWordLike } of new Intl.Segmenter(undefined, {
    granularity: 'word',
  }).segment(text)) {
    /* Punctuation stays with the word before it, and what is tied together stays so. */
    const tied = words.at(-1)?.endsWith('\u00a0');
    if ((isWordLike && !tied) || words.length === 0) words.push(segment);
    else words[words.length - 1] += segment;
  }
  return words;
}

/** Turns `|` into places where the line would rather break. */
export function Phrase({ text }: { readonly text: string }) {
  const parts = text.split('|');
  if (parts.length === 1) {
    if (!CJK.test(text)) return text;
    return splitWords(text).map((word, index) => (
      /* A box drops the space at its own end, so that space goes after it. */
      <Fragment key={index}>
        <span {...stylex.props(word.length < 9 && styles.together)}>{word.trimEnd()}</span>
        {word.slice(word.trimEnd().length)}
      </Fragment>
    ));
  }
  const space = phraseSpace(text);
  return parts.map((part, index) => (
    <Fragment key={index}>
      <span {...stylex.props(styles.together)}>{part.trim()}</span>
      {index < parts.length - 1 ? space : null}
    </Fragment>
  ));
}

export const plainPhrase = (text: string): string =>
  text
    .replaceAll('|', phraseSpace(text))
    .replace(/ {2,}/g, ' ')
    .replace(LODY_MARK, 'Lody')
    .replace(WORKSPACE_MARK, '');

export function LodyName() {
  return (
    <span {...stylex.props(styles.lody)}>
      <img src={lodyMark} alt="" draggable={false} {...stylex.props(styles.mark)} />
      Lody
    </span>
  );
}

/** A sentence with Lody's name set in it. */
export function WithLody({ text }: { readonly text: string }): ReactNode {
  const [before, after] = text.split(LODY_MARK);
  return after === undefined ? (
    text
  ) : (
    <>
      {before}
      <LodyName />
      {after}
    </>
  );
}

/** A sentence with the workspace's icon set before its name. */
export function WithWorkspace({
  text,
  workspace,
}: {
  readonly text: string;
  readonly workspace: StoryWorkspace | null;
}): ReactNode {
  const [before, after] = text.split(WORKSPACE_MARK);
  if (after === undefined || !workspace) return text;
  /* The icon stays on one line with the first word of the name. */
  const first = splitWords(after)[0] ?? '';
  return (
    <>
      {before}
      <span {...stylex.props(styles.lody)}>
        <WorkspaceAvatar workspace={workspace} className={stylex.props(styles.tile).className} />
        {first.trimEnd()}
      </span>
      {after.slice(first.trimEnd().length)}
    </>
  );
}
