import type { SessionInputBlock } from '@lody/shared';
import { describe, expect, it } from 'vitest';

import { prepareFirstComposerInput } from '../src/plugins/composer-before-send';

const configPrompt = 'Use the workspace conventions.';
const rolePrompt = 'Review carefully.';

async function prepare(
  inputBlocks: SessionInputBlock[],
  prompts: {
    configPrompt?: string;
    rolePrompt?: string;
  } = { configPrompt, rolePrompt }
) {
  return await prepareFirstComposerInput({
    workspace: 'test-workspace',
    inputBlocks,
    ...prompts,
    signal: new AbortController().signal,
    isCurrent: () => true,
  });
}

function prefixed(authored: string) {
  return `${configPrompt}\n\n${rolePrompt}\n\n${authored}`;
}

describe('prepareFirstComposerInput', () => {
  it('prepends config and role instructions for ordinary first-turn prompts', async () => {
    const result = await prepare([{ type: 'text', text: 'Implement the fix' }]);
    expect(result?.prompt).toBe(prefixed('Implement the fix'));
  });

  it('keeps an authored slash command verbatim so agent command parsing still matches', async () => {
    const result = await prepare([{ type: 'text', text: '/plan' }]);
    expect(result?.prompt).toBe('/plan');
  });

  it('keeps slash command arguments verbatim too', async () => {
    const blocks = [{ type: 'text' as const, text: '/plan investigate the race' }];
    const result = await prepare(blocks, { rolePrompt });
    expect(result?.prompt).toBe('/plan investigate the race');
    expect(result?.inputBlocks).toBe(blocks);
  });

  it('still composes instructions when the prompt is not a slash command', async () => {
    const result = await prepare([{ type: 'text', text: 'run /plan later' }], { rolePrompt });
    expect(result?.prompt).toBe('Review carefully.\n\nrun /plan later');
  });

  it.each([
    '/tmp/handoff-example.md\nFollow up',
    '  /a/b',
    '/tmp/',
    '//server/share',
    'run /plan later',
    '~/file',
    'https://example.com/a/b',
  ])('prepends config then role before ordinary prompt %j', async (text) => {
    const blocks: SessionInputBlock[] = [{ type: 'text', text }];
    const result = await prepare(blocks);
    // Block text is trimmed before composition, so a leading-space path is authored as `/a/b`.
    expect(result?.prompt).toBe(prefixed(text.trim()));
    expect(result?.inputBlocks).toBe(blocks);
    expect(result?.prompt?.match(/Use the workspace conventions\./g)).toEqual([configPrompt]);
    expect(result?.prompt?.match(/Review carefully\./g)).toEqual([rolePrompt]);
  });

  it.each([
    '/plan',
    '/plan /tmp/a',
    '/plan\n/tmp/a',
    '/review\targ',
    '/ns:cmd arg',
    '/foo',
    '/foo.ts',
    '/',
    '/ plan',
  ])('leaves single-segment slash command %j unchanged', async (text) => {
    const blocks: SessionInputBlock[] = [{ type: 'text', text }];
    const result = await prepare(blocks);
    expect(result?.prompt).toBe(text);
    expect(result?.inputBlocks).toBe(blocks);
  });

  it('keeps the original visible blocks when a path prompt receives each prefix once', async () => {
    const blocks: SessionInputBlock[] = [
      { type: 'image', imageId: 'shot', mimeType: 'image/png', sizeBytes: 4 },
      { type: 'text', text: '/tmp/handoff-example.md\nFollow up' },
    ];
    const result = await prepare(blocks, {
      configPrompt: 'CONFIG_PREFIX',
      rolePrompt: 'ROLE_PREFIX',
    });

    expect(result?.inputBlocks).toBe(blocks);
    expect(result?.prompt).toBe(
      'CONFIG_PREFIX\n\nROLE_PREFIX\n\n/tmp/handoff-example.md\nFollow up'
    );
    expect(result?.prompt?.match(/CONFIG_PREFIX/g)).toEqual(['CONFIG_PREFIX']);
    expect(result?.prompt?.match(/ROLE_PREFIX/g)).toEqual(['ROLE_PREFIX']);
    expect(JSON.stringify(result?.inputBlocks)).not.toContain('CONFIG_PREFIX');
    expect(JSON.stringify(result?.inputBlocks)).not.toContain('ROLE_PREFIX');
  });
});
