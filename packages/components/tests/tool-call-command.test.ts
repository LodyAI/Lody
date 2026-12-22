import i18next from 'i18next';
import { describe, expect, it } from 'vitest';
import { isToolCommandEcho } from '../src/components/ai-gui/tool-call-command';
import { isToolTitleVerb, toolVerbLabel } from '../src/components/ai-gui/tool-verb';
import { initI18n } from '../src/i18n';
import { detectToolCallJsonText } from '../src/lib/tool-call-json-text';

describe('tool-call-command', () => {
  describe('isToolCommandEcho', () => {
    it('matches a linked path echo without hiding a different command or result', () => {
      const command = 'grep READY /tmp/build-check.log | tail -5';
      const linked = 'grep READY [/tmp/build-check.log](file:///tmp/build-check.log) | tail -5';
      expect(isToolCommandEcho(linked, [command])).toBe(true);
      expect(isToolCommandEcho(`${linked}\nBuild failed`, [command])).toBe(false);
      expect(isToolCommandEcho(linked, ['grep FAILED /tmp/build-check.log | tail -5'])).toBe(false);
    });
  });
});

describe('tool-call-json-text', () => {
  describe('detectToolCallJsonText', () => {
    it('never re-serializes: integer lexemes beyond 2^53 keep their exact digits', () => {
      // JSON.parse rounds these to ...776000 / ...000120 (sic); re-stringifying
      // would display an identifier the upstream tool never received.
      const text = '{"id":9223372036854775807,"snowflake":1737000000000000123}';
      expect(detectToolCallJsonText(text)).toBe(text);
    });
  });
});

describe('tool-verb', () => {
  it('shows an English title verb in the step tense and the product language', async () => {
    await initI18n('en');
    expect(toolVerbLabel(i18next.t, 'Grep', 'running')).toBe('Searching');
    expect(toolVerbLabel(i18next.t, 'Write', 'done')).toBe('Wrote');
    expect(toolVerbLabel(i18next.t, 'Bash', 'done')).toBe('Ran');

    await initI18n('zh_CN');
    expect(toolVerbLabel(i18next.t, 'Read', 'running')).toBe('正在读取');
    expect(toolVerbLabel(i18next.t, 'Read', 'done')).toBe('已读取');
    await initI18n('en');
  });

  it('leaves a word that is not a title verb as written', () => {
    expect(isToolTitleVerb('Shell')).toBe(false);
    expect(isToolTitleVerb('constructor')).toBe(false);
    expect(toolVerbLabel(i18next.t, 'Shell', 'running')).toBe('Shell');
  });
});
