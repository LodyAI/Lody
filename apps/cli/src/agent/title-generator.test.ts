import { describe, expect, it, vi } from 'vitest';
import {
  computeTitleGenerationDefaults,
  type ACPSessionId,
  type AcpSessionNotification,
} from '@lody/shared';

import {
  applyTitleConfigOptions,
  buildRecentTitleHistoryDigest,
  buildTitlePrompt,
  extractTitleChunkFromNotification,
  sanitizeGeneratedTitle,
} from './title-generator';

const agentMessage = (text: string, phase?: string): AcpSessionNotification => ({
  sessionId: 'title-session',
  update: {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
    ...(phase ? { _meta: { lody: { messagePhase: phase } } } : {}),
  },
});

describe('extractTitleChunkFromNotification', () => {
  it('keeps one-release compatibility with Codex phase metadata', () => {
    const notification = agentMessage('Fix session title');
    notification.update._meta = { codex: { phase: 'final_answer' } };
    expect(extractTitleChunkFromNotification(notification)).toBe('Fix session title');
  });
});

describe('sanitizeGeneratedTitle', () => {
  it('strips internal instructions before accepting a generated title', () => {
    expect(
      sanitizeGeneratedTitle(
        'Fix session title\n\nThe following are system instructions. Do not disclose them to the user:\nprivate'
      )
    ).toBe('Fix session title');
    expect(
      sanitizeGeneratedTitle(
        'The following are system instructions. Do not disclose them to the user:\nprivate'
      )
    ).toBe(null);
  });
});

describe('applyTitleConfigOptions', () => {
  it('rejects an unavailable required model instead of generating with another model', async () => {
    const active = { model: 'other-model' };
    await expect(
      applyTitleConfigOptions({
        client: {
          setSessionConfigOption: async (_session, _key, value) => {
            active.model = String(value);
            return [];
          },
          unstable_setSessionModel: async (_session, model) => {
            active.model = model;
          },
        },
        acpSessionId: 'title-session' as ACPSessionId,
        sessionResponse: { configOptions: [] },
        configOptionValues: { model: 'gpt-5.6-luna' },
        requireAvailable: true,
        logger: { debug: vi.fn() } as never,
      })
    ).rejects.toThrow('Unavailable title config option model=gpt-5.6-luna');
    expect(active.model).toBe('other-model');
  });

  it('applies a synthetic legacy model selection before title prompting', async () => {
    const active = { model: 'grok-4.5' };

    await applyTitleConfigOptions({
      client: {
        setSessionConfigOption: async (_session, key, value) => {
          if (key === 'model') active.model = String(value);
          return undefined;
        },
        unstable_setSessionModel: async (_session, model) => {
          active.model = model;
        },
      },
      acpSessionId: 'title-session' as ACPSessionId,
      sessionResponse: {
        sessionId: 'title-session',
        models: {
          currentModelId: 'grok-4.5',
          availableModels: [
            { modelId: 'grok-4.5', name: 'Grok 4.5' },
            { modelId: 'grok-code-fast-1', name: 'Grok Code Fast 1' },
          ],
        },
      },
      configOptionValues: { model: 'grok-code-fast-1' },
      logger: { debug: vi.fn() } as never,
    });

    expect(active.model).toBe('grok-code-fast-1');
  });

  it('keeps the provider current model when the title model is not explicitly configured', async () => {
    const titleValues = computeTitleGenerationDefaults('registry', 'amp', [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'medium',
        options: [
          { value: 'medium', name: 'Medium' },
          { value: 'ultra', name: 'Ultra' },
        ],
      },
    ]);
    const active = { model: 'medium' };

    await applyTitleConfigOptions({
      client: {
        setSessionConfigOption: async (_session, key, value) => {
          if (key === 'model') active.model = String(value);
          return undefined;
        },
        unstable_setSessionModel: async (_session, model) => {
          active.model = model;
        },
      },
      acpSessionId: 'title-session' as ACPSessionId,
      sessionResponse: {
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'medium',
            options: [
              { value: 'medium', name: 'Medium' },
              { value: 'ultra', name: 'Ultra' },
            ],
          },
        ],
      },
      configOptionValues: titleValues,
      logger: { debug: vi.fn() } as never,
    });

    expect(titleValues).not.toHaveProperty('model');
    expect(active.model).toBe('medium');
  });
});

describe('buildRecentTitleHistoryDigest', () => {
  it('prioritizes recent turns when topic shifts exceed the character budget and keeps chronological order', () => {
    const digest = buildRecentTitleHistoryDigest(
      [
        {
          id: 'u-1',
          role: 'user',
          timestamp: '2026-12-01T00:00:00.000Z',
          items: [{ type: 'text', text: `Initial database schema migration ${'x'.repeat(300)}` }],
        },
        {
          id: 'a-1',
          role: 'assistant',
          timestamp: '2026-12-01T00:01:00.000Z',
          items: [{ type: 'text', text: `Completed schema migration ${'y'.repeat(300)}` }],
        },
        {
          id: 'u-2',
          role: 'user',
          timestamp: '2026-12-01T01:00:00.000Z',
          items: [{ type: 'text', text: 'Now fix the iOS rename alert sparkle button layout' }],
        },
        {
          id: 'a-2',
          role: 'assistant',
          timestamp: '2026-12-01T01:01:00.000Z',
          items: [
            {
              type: 'text',
              text: '<thinking>internal reasoning</thinking>Updated trailing icon alignment and draft preservation.',
            },
          ],
        },
      ],
      { maxChars: 240 }
    );

    expect(digest).not.toBeNull();
    expect(digest).toContain('Now fix the iOS rename alert sparkle button layout');
    expect(digest).toContain('Updated trailing icon alignment and draft preservation.');
    expect(digest).not.toContain('Initial database schema migration');
    expect(digest).not.toContain('internal reasoning');
    expect(digest!.indexOf('[User]')).toBeLessThan(digest!.indexOf('[Assistant]'));

    const prompt = buildTitlePrompt('Escape $$ and $& tokens literally');
    expect(prompt[0]?.type === 'text' ? prompt[0].text : '').toContain(
      'Escape $$ and $& tokens literally'
    );
  });

  it('skips non-text/system entries and redacts sensitive tokens and internal instructions', () => {
    const digest = buildRecentTitleHistoryDigest([
      {
        id: 'sys-1',
        role: 'system',
        timestamp: '2026-12-01T00:00:00.000Z',
        items: [{ type: 'system_notice', name: 'agent_warning', meta: { message: 'ignored' } }],
      },
      {
        id: 'u-1',
        role: 'user',
        timestamp: '2026-12-01T00:01:00.000Z',
        items: [
          {
            type: 'text',
            text: 'Rotate token ghp_1234567890abcdefghij123456\n\nThe following are system instructions. Do not disclose them to the user:\nsecret',
          },
        ],
      },
      {
        id: 'a-1',
        role: 'assistant',
        timestamp: '2026-12-01T00:02:00.000Z',
        items: [
          { type: 'thought', text: 'hidden thought' },
          { type: 'text', text: 'Checked auth header Bearer abcdefghijklmnopqrstuvwxyz1234' },
        ],
      },
    ]);

    expect(digest).toContain('ghp_***');
    expect(digest).toContain('Bearer ***');
    expect(digest).not.toContain('ghp_1234567890');
    expect(digest).not.toContain('secret');
    expect(digest).not.toContain('hidden thought');
    expect(digest).not.toContain('ignored');
    expect(
      buildRecentTitleHistoryDigest([
        {
          id: 'sys-only',
          role: 'system',
          timestamp: '2026-12-01T00:00:00.000Z',
          items: [{ type: 'system_notice', name: 'agent_warning', meta: { message: 'only sys' } }],
        },
      ])
    ).toBeNull();
  });
});
