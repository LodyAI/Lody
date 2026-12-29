import i18next from 'i18next';
import { afterAll, describe, expect, it } from 'vitest';
import { formatSessionFileMessage } from '../src/lib/session-file-messages';
import { sessionFileProviderDiffResultToFileDiffData } from '../src/lib/session-file-provider-diff';
import { initI18n } from '../src/i18n';

describe('session file provider messages', () => {
  afterAll(async () => {
    await initI18n('en');
  });

  it('renders coded provider messages in the product language', async () => {
    const unavailable = sessionFileProviderDiffResultToFileDiffData({
      status: 'unavailable',
      path: 'src/a.ts',
      reason: 'transient-io',
      messageCode: 'changed-across-pages',
      message: 'Diff changed across pages. Reload to view updated changes.',
    });
    expect(unavailable).toEqual({
      status: 'error',
      messageCode: 'changed-across-pages',
      message: 'Diff changed across pages. Reload to view updated changes.',
    });
    if (unavailable.status !== 'error') throw new Error('expected an error diff');

    await initI18n('en');
    const t = i18next.t.bind(i18next);
    expect(formatSessionFileMessage(unavailable, t)).toBe(
      'Diff changed across pages. Reload to view updated changes.'
    );

    await initI18n('zh_CN');
    expect(formatSessionFileMessage(unavailable, t)).toBe(
      '差异在分页加载期间发生了变化。重新加载以查看最新更改。'
    );
    expect(
      formatSessionFileMessage({ messageCode: 'request-timed-out', message: 'Diff read timed out.' }, t)
    ).toBe('差异请求超时。');
  });

  it('keeps uncoded machine text and codes a missing message', async () => {
    await initI18n('zh_CN');
    const t = i18next.t.bind(i18next);
    expect(formatSessionFileMessage({ message: 'EACCES: permission denied' }, t)).toBe(
      'EACCES: permission denied'
    );

    const uncoded = sessionFileProviderDiffResultToFileDiffData({
      status: 'unavailable',
      path: 'src/a.ts',
      reason: 'metadata-only',
    });
    expect(uncoded).toEqual({
      status: 'error',
      messageCode: 'diff-unavailable',
      message: 'Diff is unavailable: metadata-only',
    });
    if (uncoded.status !== 'error') throw new Error('expected an error diff');
    expect(formatSessionFileMessage(uncoded, t)).toBe('差异不可用。');
  });
});
