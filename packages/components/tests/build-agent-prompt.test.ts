import { describe, expect, it } from 'vitest';

import { buildAgentPrompt } from '../src/lib/index';

describe('buildAgentPrompt', () => {
  it('prepends instructions for ordinary prompts', () => {
    expect(buildAgentPrompt('Implement the fix', 'Always review carefully.')).toBe(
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
    expect(buildAgentPrompt('/plan', 'Always review carefully.')).toBe('/plan');
    expect(buildAgentPrompt('/plan investigate the race', 'Always review carefully.')).toBe(
      '/plan investigate the race'
    );
  });
});