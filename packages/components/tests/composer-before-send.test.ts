import { describe, expect, it } from 'vitest';

import { prepareFirstComposerInput } from '../src/plugins/composer-before-send';

async function prepare(inputBlocks: Array<{ type: 'text'; text: string }>, prompts: {
  configPrompt?: string;
  rolePrompt?: string;
}) {
  return await prepareFirstComposerInput({
    workspace: 'test-workspace',
    inputBlocks,
    ...prompts,
    signal: new AbortController().signal,
    isCurrent: () => true,
  });
}

describe('prepareFirstComposerInput', () => {
  it('prepends config and role instructions for ordinary first-turn prompts', async () => {
    const result = await prepare([{ type: 'text', text: 'Implement the fix' }], {
      configPrompt: 'Use the workspace conventions.',
      rolePrompt: 'Review carefully.',
    });
    expect(result?.prompt).toBe(
      'Use the workspace conventions.\n\nReview carefully.\n\nImplement the fix'
    );
  });

  it('keeps an authored slash command verbatim so agent command parsing still matches', async () => {
    const result = await prepare([{ type: 'text', text: '/plan' }], {
      configPrompt: 'Use the workspace conventions.',
      rolePrompt: 'Review carefully.',
    });
    expect(result?.prompt).toBe('/plan');
  });

  it('keeps slash command arguments verbatim too', async () => {
    const result = await prepare([{ type: 'text', text: '/plan investigate the race' }], {
      rolePrompt: 'Review carefully.',
    });
    expect(result?.prompt).toBe('/plan investigate the race');
  });

  it('still composes instructions when the prompt is not a slash command', async () => {
    const result = await prepare([{ type: 'text', text: 'run /plan later' }], {
      rolePrompt: 'Review carefully.',
    });
    expect(result?.prompt).toBe('Review carefully.\n\nrun /plan later');
  });
});