/**
 * Stable codes for the messages Lody's own file providers attach to an
 * unavailable diff. Providers keep an English `message` for logs and retry
 * heuristics; viewers render the code through i18n with
 * {@link formatSessionFileMessage}. Machine- or server-provided messages carry
 * no code and are shown as they arrive.
 */
export type SessionFileMessageCode =
  | 'context-changed'
  | 'request-timed-out'
  | 'request-aborted'
  | 'diff-unavailable'
  | 'diff-too-large'
  | 'no-changed-content'
  | 'file-missing'
  | 'changed-across-pages'
  | 'invalid-diff-data';

export type SessionFileMessageSource = {
  readonly messageCode?: SessionFileMessageCode;
  readonly message?: string;
};

type Translation = (key: string, defaultValue: string) => string;

/** The localized text for a coded message, else the message as provided. */
export function formatSessionFileMessage(
  source: SessionFileMessageSource,
  t: Translation
): string | undefined {
  switch (source.messageCode) {
    case 'context-changed':
      return t(
        'sessions.fileDiff.error.contextChanged',
        'Diff context changed. Reload to continue.'
      );
    case 'request-timed-out':
      return t('sessions.fileDiff.error.requestTimedOut', 'The diff request timed out.');
    case 'request-aborted':
      return t('sessions.fileDiff.error.requestAborted', 'The diff request was cancelled.');
    case 'diff-unavailable':
      return t('sessions.fileDiff.error.diffUnavailable', 'Diff is unavailable.');
    case 'diff-too-large':
      return t('sessions.fileDiff.error.diffTooLarge', 'This diff is too large to load.');
    case 'no-changed-content':
      return t('sessions.fileDiff.error.noChangedContent', 'No changed content is available.');
    case 'file-missing':
      return t(
        'sessions.fileDiff.error.fileMissing',
        'The file was missing when its diff was read.'
      );
    case 'changed-across-pages':
      return t(
        'sessions.fileDiff.error.changedAcrossPages',
        'Diff changed across pages. Reload to view updated changes.'
      );
    case 'invalid-diff-data':
      return t(
        'sessions.fileDiff.error.invalidDiffData',
        'The diff data could not be read. Reload to try again.'
      );
    case undefined:
      return source.message;
  }
}
