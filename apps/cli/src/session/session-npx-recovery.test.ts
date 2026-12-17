import { describe, expect, it } from 'vitest';
import { runNpxStartupWithRecovery } from '@/agent/acp-npx-startup-policy';

describe('ACP npx startup recovery args forwarding', () => {
  it('rewrites --prefer-offline to --prefer-online on ETARGET and forwards rewritten args to attempt', async () => {
    const seenArgs: Array<readonly string[]> = [];
    let stderrTail = '';

    const result = await runNpxStartupWithRecovery({
      command: 'npx',
      args: ['--prefer-offline', '-y', '@deepseek-ai/dsh-cli@1.2.3'],
      env: {},
      logger: { debug: () => {}, warn: () => {} },
      logPrefix: '[test]',
      getStderrTail: () => stderrTail,
      npxCacheIo: {
        existsSync: () => false,
        readFileSync: () => '',
        readdirSync: () => [],
        rmSync: () => {},
      },
      attempt: async ({ args }) => {
        seenArgs.push([...args]);
        if (seenArgs.length === 1) {
          stderrTail = 'npm error code ETARGET\nnpm error notarget No matching version found for @deepseek-ai/dsh-cli@1.2.3';
          throw new Error('npx exited with code 1');
        }
        return 'ok';
      },
    });

    expect(result).toBe('ok');
    expect(seenArgs).toEqual([
      ['--prefer-offline', '-y', '@deepseek-ai/dsh-cli@1.2.3'],
      ['--prefer-online', '-y', '@deepseek-ai/dsh-cli@1.2.3'],
    ]);
  });
});
