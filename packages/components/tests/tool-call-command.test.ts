import i18next from 'i18next';
import { describe, expect, it } from 'vitest';
import {
  formatToolCommand,
  isToolCommandEcho,
  stripCommandBackticks,
} from '../src/components/ai-gui/tool-call-command';
import { isToolTitleVerb, toolVerbLabel } from '../src/components/ai-gui/tool-verb';
import { initI18n } from '../src/i18n';
import { detectToolCallJsonText } from '../src/lib/tool-call-json-text';

describe('tool-call-command', () => {
  describe('stripCommandBackticks and formatToolCommand', () => {
    it('strips outer, fenced, and prefix+backtick wrappers while preserving POSIX shell command substitution', () => {
      expect(stripCommandBackticks('`pnpm test`')).toBe('pnpm test');
      expect(stripCommandBackticks('``pnpm --filter @relay/web test``')).toBe(
        'pnpm --filter @relay/web test'
      );
      expect(stripCommandBackticks('```bash\ngit status -sb\n```')).toBe('git status -sb');
      expect(stripCommandBackticks('Run `pnpm --filter @relay/web test -- --watch=false`')).toBe(
        'pnpm --filter @relay/web test -- --watch=false'
      );
      expect(stripCommandBackticks('Run: `git push origin main`')).toBe('git push origin main');
      expect(stripCommandBackticks('Execute `npm run build`')).toBe('npm run build');
      expect(
        stripCommandBackticks('Run `pnpm --filter @relay/web test -- --reporter=verbose…')
      ).toBe('pnpm --filter @relay/web test -- --reporter=verbose…');
      expect(stripCommandBackticks('Run `pnpm test` in `packages/web`')).toBe(
        'Run pnpm test in packages/web'
      );
      expect(stripCommandBackticks('`pnpm build` && `pnpm test`')).toBe('pnpm build && pnpm test');
      expect(stripCommandBackticks('运行 `pnpm --filter @relay/web test`')).toBe(
        '运行 pnpm --filter @relay/web test'
      );
      expect(stripCommandBackticks('Run command')).toBe('Run command');
      expect(stripCommandBackticks('echo `date`')).toBe('echo `date`');
      expect(stripCommandBackticks("bash -c 'echo `id`'")).toBe("bash -c 'echo `id`'");
      expect(stripCommandBackticks('command -v `basename $SHELL`')).toBe(
        'command -v `basename $SHELL`'
      );
      expect(stripCommandBackticks("rg '```' README.md")).toBe("rg '```' README.md");
      expect(stripCommandBackticks("echo '```bash'")).toBe("echo '```bash'");

      expect(
        formatToolCommand({
          command: '/bin/bash',
          args: ['-lc', '`pnpm --filter @lody/components typecheck`'],
        })
      ).toBe('pnpm --filter @lody/components typecheck');
      expect(
        formatToolCommand({
          command: '/bin/zsh',
          args: ['-lc', 'Run `pnpm --filter @relay/web test -- --watch=false`'],
        })
      ).toBe('pnpm --filter @relay/web test -- --watch=false');
      expect(
        formatToolCommand({
          command: '/bin/bash',
          args: ['-lc', "bash -c 'echo `id`'"],
        })
      ).toBe("bash -c 'echo `id`'");
      expect(formatToolCommand({ command: '`git diff`' })).toBe('git diff');
    });
  });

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
    expect(toolVerbLabel(i18next.t, 'Run', 'pending_approval')).toBe('Wants to run');

    await initI18n('zh_CN');
    expect(toolVerbLabel(i18next.t, 'Read', 'running')).toBe('正在读取');
    expect(toolVerbLabel(i18next.t, 'Read', 'done')).toBe('已读取');
    expect(toolVerbLabel(i18next.t, 'Run', 'pending_approval')).toBe('请求运行');
    await initI18n('en');
  });

  it('leaves a word that is not a title verb as written', () => {
    expect(isToolTitleVerb('Shell')).toBe(false);
    expect(isToolTitleVerb('constructor')).toBe(false);
    expect(toolVerbLabel(i18next.t, 'Shell', 'running')).toBe('Shell');
  });
});
