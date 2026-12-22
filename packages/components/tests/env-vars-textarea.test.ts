import i18next from 'i18next';
import { afterAll, describe, expect, it } from 'vitest';
import {
  formatEnvVarsParseError,
  parseEnvVarsText,
} from '../src/components/settings/env-vars-textarea';
import { initI18n } from '../src/i18n';

describe('environment variable text parsing', () => {
  afterAll(async () => {
    await initI18n('en');
  });

  it('accepts export, quotes and comments', () => {
    expect(parseEnvVarsText('# note\nexport A="one"\nB=two\n')).toEqual({
      success: true,
      env: { A: 'one', B: 'two' },
      errors: [],
    });
  });

  it('reports each invalid line as a code with its line number', () => {
    const result = parseEnvVarsText('NO_SEPARATOR\n=value\n1BAD=x\nOK=1');
    expect(result.success).toBe(false);
    expect(result.env).toEqual({ OK: '1' });
    expect(result.errors).toEqual([
      { line: 1, code: 'missing-separator' },
      { line: 2, code: 'empty-key' },
      { line: 3, code: 'invalid-key', key: '1BAD' },
    ]);
  });

  it('renders parse errors in the product language', async () => {
    const { errors } = parseEnvVarsText('NO_SEPARATOR\n1BAD=x');

    await initI18n('en');
    const t = i18next.t.bind(i18next);
    expect(errors.map((error) => formatEnvVarsParseError(error, t))).toEqual([
      'Line 1: Missing "=" separator',
      'Line 2: Invalid key "1BAD": must start with a letter or underscore and contain only letters, digits, and underscores',
    ]);

    await initI18n('zh_CN');
    expect(errors.map((error) => formatEnvVarsParseError(error, t))).toEqual([
      '第 1 行: 缺少“=”分隔符',
      '第 2 行: 无效的键“1BAD”：必须以字母或下划线开头，且只能包含字母、数字和下划线',
    ]);
  });
});
