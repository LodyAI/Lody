import { describe, expect, it } from 'vitest';

import { buildAgentPrompt } from '../src/lib/index';

const instruction = 'Always review carefully.';

describe('buildAgentPrompt', () => {
  it('prepends instructions for ordinary prompts', () => {
    expect(buildAgentPrompt('Implement the fix', instruction)).toBe(
      'Always review carefully.\n\nImplement the fix'
    );
  });

  it('returns the prompt unchanged when no instructions are configured', () => {
    expect(buildAgentPrompt('Implement the fix')).toBe('Implement the fix');
    expect(buildAgentPrompt('Implement the fix', '   ')).toBe('Implement the fix');
  });

  it('never precedes an authored slash command with instructions', () => {
    // Agent slash commands parse only a leading `/` — instructions would break
    // the command or pollute its arguments.
    expect(buildAgentPrompt('/plan', instruction)).toBe('/plan');
    expect(buildAgentPrompt('/plan investigate the race', instruction)).toBe(
      '/plan investigate the race'
    );
  });

  it.each([
    '/tmp/handoff-example.md\nFollow up',
    '  /a/b',
    '/tmp/',
    '//server/share',
    'run /plan later',
    '~/file',
    'https://example.com/a/b',
  ])('prepends instructions before ordinary prompt %j', (prompt) => {
    expect(buildAgentPrompt(prompt, instruction)).toBe(`${instruction}\n\n${prompt}`);
  });

  it.each([
    '/plan /tmp/a',
    '/plan\n/tmp/a',
    '/review\targ',
    '/ns:cmd arg',
    '/foo',
    '/foo.ts',
    '/',
    '/ plan',
  ])('leaves single-segment slash command %j unchanged', (prompt) => {
    expect(buildAgentPrompt(prompt, instruction)).toBe(prompt);
  });
});
