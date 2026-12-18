// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { getRateLimitEntryKey, type AgentConfigId } from '@lody/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SessionUsagePopover } from '../src/components/sessions/session-usage-popover';
import type { MachineRateLimits } from '../src/lib/session-usage';
import { createTestI18n, withTestI18n } from './test-i18n';

const testI18n = createTestI18n();

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const rateLimits: MachineRateLimits = {
  [getRateLimitEntryKey('codex', 'codex')]: {
    limitId: 'codex',
    scope: { providerId: 'codex' },
    planName: 'ChatGPT Plus',
    windows: [
      {
        usedPercent: 29,
        windowDurationSeconds: 7 * 24 * 60 * 60,
        resetsAtEpochSeconds: null,
      },
    ],
  },
};

describe('SessionUsagePopover', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const renderUsage = async (
    props: Partial<ComponentProps<typeof SessionUsagePopover>> = {}
  ): Promise<void> => {
    await act(async () => {
      root.render(
        withTestI18n(
          createElement(SessionUsagePopover, {
            agentType: 'codex',
            modelId: 'gpt-5.4',
            ...props,
          }),
          testI18n
        )
      );
    });
  };

  it('keeps rate-limit-only usage hidden unless explicitly enabled', async () => {
    await renderUsage({ rateLimits });

    expect(container.querySelector('button')).toBeNull();
  });

  it.each(['antigravity', 'antigravity-acp'])(
    'shows both model groups and both quota windows alongside context for %s',
    async (agentType) => {
      const agentConfigId = 'antigravity-provider' as AgentConfigId;
      const limits: MachineRateLimits = {
        [getRateLimitEntryKey(agentType, agentType, agentConfigId)]: {
          limitId: agentType,
          scope: { providerId: 'antigravity' },
          windows: [
            {
              label: 'Gemini Models',
              usedPercent: 25,
              windowDurationSeconds: 604_800,
              resetsAtEpochSeconds: null,
            },
            {
              label: 'Gemini Models',
              usedPercent: 10,
              windowDurationSeconds: 18_000,
              resetsAtEpochSeconds: null,
            },
            {
              label: 'Claude and GPT models',
              usedPercent: 0,
              windowDurationSeconds: 604_800,
              resetsAtEpochSeconds: null,
            },
            {
              label: 'Claude and GPT models',
              usedPercent: 0,
              windowDurationSeconds: 18_000,
              resetsAtEpochSeconds: null,
            },
          ],
        },
      };
      await renderUsage({
        agentType,
        agentConfigId,
        modelId: 'gemini-pro-orchestrator',
        contextWindowUsage: { used: 100, size: 1000 },
        rateLimits: limits,
      });
      await act(async () => {
        container
          .querySelector('button')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      const meters = document.body
        .querySelector('[aria-label="Usage"]')
        ?.querySelectorAll('[role="progressbar"]');
      expect(Array.from(meters ?? []).map((meter) => meter.getAttribute('aria-label'))).toEqual([
        'Context: 10% used',
        'Weekly · Gemini Models: 25% used',
        'Weekly · Claude and GPT models: 0% used',
        '5 hours · Gemini Models: 10% used',
        '5 hours · Claude and GPT models: 0% used',
      ]);
    }
  );

  it.each([
    { fiveHourFirst: false, usedPercent: 11 },
    { fiveHourFirst: true, usedPercent: 0 },
  ])(
    'prefers five-hour usage ($usedPercent%) with fiveHourFirst=$fiveHourFirst',
    async ({ fiveHourFirst, usedPercent }) => {
      const key = getRateLimitEntryKey('codex', 'codex');
      const weekly = rateLimits[key]!.windows[0]!;
      const fiveHour = {
        usedPercent,
        windowDurationSeconds: 5 * 60 * 60,
        resetsAtEpochSeconds: null,
      };
      const limits: MachineRateLimits = {
        [key]: {
          ...rateLimits[key]!,
          windows: fiveHourFirst ? [fiveHour, weekly] : [weekly, fiveHour],
        },
      };
      await renderUsage({ rateLimits: limits, showRateLimitWithoutContext: true });

      const trigger = container.querySelector('button');
      expect(trigger?.textContent).toBe(`${usedPercent}%`);
      expect(trigger?.getAttribute('aria-label')).toBe(`Open usage details, ${usedPercent}% used`);
      expect(trigger?.getAttribute('title')).toBe(`Open usage details, ${usedPercent}% used`);

      await act(async () => {
        trigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      const meters = document.body
        .querySelector('[aria-label="Usage"]')
        ?.querySelectorAll('[role="progressbar"]');
      expect(Array.from(meters ?? []).map((meter) => meter.getAttribute('aria-label'))).toEqual([
        'Weekly: 29% used',
        `5 hours: ${usedPercent}% used`,
      ]);

      await renderUsage({
        contextWindowUsage: { size: 128_000, used: 32_000 },
        rateLimits: limits,
        showRateLimitWithoutContext: true,
      });
      expect(container.querySelector('button')?.textContent).toBe('25%');
    }
  );

  it('shows Fable weekly as a distinct meter beside shared quotas', async () => {
    await renderUsage({
      agentType: 'claude',
      modelId: 'claude-fable-5',
      showRateLimitWithoutContext: true,
      rateLimits: {
        [getRateLimitEntryKey('claude', 'claude')]: {
          limitId: 'claude',
          scope: { providerId: 'claude' },
          windows: [
            { usedPercent: 12, windowDurationSeconds: 18_000, resetsAtEpochSeconds: null },
            { usedPercent: 30, windowDurationSeconds: 604_800, resetsAtEpochSeconds: null },
            {
              label: 'Fable',
              usedPercent: 67,
              windowDurationSeconds: 604_800,
              resetsAtEpochSeconds: null,
            },
          ],
        },
      },
    });
    await act(async () => {
      container.querySelector('button')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const popover = document.body.querySelector('[aria-label="Usage"]');
    expect(
      Array.from(popover?.querySelectorAll('[role="progressbar"]') ?? []).map((meter) =>
        meter.getAttribute('aria-label')
      )
    ).toEqual(['Weekly: 30% used', 'Weekly · Fable: 67% used', '5 hours: 12% used']);
  });

  it('shows a truthful unavailable state when the provider omits utilization', async () => {
    const unavailableLimits: MachineRateLimits = {
      [getRateLimitEntryKey('grok', 'grok')]: {
        limitId: 'grok',
        scope: { providerId: 'grok' },
        planName: 'X Premium+',
        limitName: 'Grok Build',
        windows: [],
      },
    };
    await renderUsage({
      agentType: 'grok',
      modelId: 'grok-4.5',
      rateLimits: unavailableLimits,
      contextWindowUsage: { size: 128_000, used: 32_000 },
    });

    const trigger = container.querySelector('button');
    expect(trigger?.textContent).toBe('25%');
    expect(trigger?.getAttribute('aria-label')).toBe('Open usage details, 25% used');

    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.body.querySelector('[aria-label="Usage"]')?.textContent).toContain(
      'The provider did not report usage for this plan'
    );
  });

  it('keeps the compacting state visible without context data', async () => {
    await renderUsage({ isContextCompacting: true, rateLimits });

    const trigger = container.querySelector('button');
    expect(trigger?.textContent).toBe('Compacting');
    expect(trigger?.getAttribute('aria-label')).toBe('Compacting context');
  });

  it('shows refreshing feedback on open without a refresh button or failure notice', async () => {
    let resolveFirst!: (value: boolean) => void;
    let rejectSecond!: (error: Error) => void;
    const onRefreshQuota = vi
      .fn<() => Promise<boolean>>()
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((_resolve, reject) => {
            rejectSecond = reject;
          })
      );

    await renderUsage({
      rateLimits,
      showRateLimitWithoutContext: true,
      onRefreshQuota,
    });

    const trigger = container.querySelector('button');
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onRefreshQuota).toHaveBeenCalledTimes(1);

    const popover = document.body.querySelector('[aria-label="Usage"]');
    expect(popover?.querySelector('[role="status"]')?.textContent).toContain('Refreshing usage…');
    expect(popover?.querySelectorAll('button').length).toBe(0);
    // Existing quota bars remain visible while refreshing.
    expect(popover?.querySelectorAll('[role="progressbar"]').length).toBe(1);

    await act(async () => {
      resolveFirst(false);
    });
    expect(popover?.querySelector('[role="status"]')).toBeNull();

    // Reopening starts a fresh refresh; rejections clear silently too.
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onRefreshQuota).toHaveBeenCalledTimes(2);
    const reopened = document.body.querySelector('[aria-label="Usage"]');
    expect(reopened?.querySelector('[role="status"]')?.textContent).toContain('Refreshing usage…');

    await act(async () => {
      rejectSecond(new Error('network error'));
    });
    expect(reopened?.querySelector('[role="status"]')).toBeNull();
  });

  it('clears stale refreshing feedback when the refresh target changes or becomes unavailable', async () => {
    let resolvePending!: (value: boolean) => void;
    const onRefreshQuota = vi.fn<() => Promise<boolean>>(
      () =>
        new Promise<boolean>((resolve) => {
          resolvePending = resolve;
        })
    );

    await renderUsage({
      agentType: 'antigravity',
      agentConfigId: 'antigravity-provider' as AgentConfigId,
      contextWindowUsage: { used: 100, size: 1000 },
      onRefreshQuota,
    });

    await act(async () => {
      container.querySelector('button')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const popover = document.body.querySelector('[aria-label="Usage"]');
    expect(popover?.querySelector('[role="status"]')?.textContent).toContain('Refreshing usage…');

    // Machine going offline / provider switching removes or replaces the refresh callback.
    await renderUsage({
      agentType: 'antigravity',
      agentConfigId: 'antigravity-provider' as AgentConfigId,
      contextWindowUsage: { used: 100, size: 1000 },
      onRefreshQuota: undefined,
    });
    expect(popover?.querySelector('[role="status"]')).toBeNull();

    await act(async () => {
      resolvePending(true);
    });
    expect(popover?.querySelector('[role="status"]')).toBeNull();
  });

  it('shows upstream Codex reset time without fetching or rendering reset forecasts', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const resetsAtEpochSeconds = Math.floor(Date.now() / 1_000) + 2 * 60 * 60;
    const codexLimits: MachineRateLimits = {
      [getRateLimitEntryKey('codex', 'codex')]: {
        limitId: 'codex',
        scope: { providerId: 'codex' },
        planName: 'ChatGPT Plus',
        windows: [
          {
            usedPercent: 42,
            windowDurationSeconds: 5 * 60 * 60,
            resetsAtEpochSeconds,
          },
        ],
      },
    };

    try {
      await renderUsage({
        agentType: 'codex',
        rateLimits: codexLimits,
        showRateLimitWithoutContext: true,
      });

      await act(async () => {
        container
          .querySelector('button')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });

      const popover = document.body.querySelector('[aria-label="Usage"]');
      expect(popover?.textContent).toContain('42% used');
      expect(popover?.textContent).toContain('Resets ');
      expect(popover?.textContent).not.toContain('Reset forecast');
      expect(popover?.textContent).not.toContain('codex-resets');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('renders dual 5h & Weekly used rings in desktop-strip mode, consistent with Ctx, for new chats and Ctx + 5h + Weekly in sessions', async () => {
    const dualLimits: MachineRateLimits = {
      [getRateLimitEntryKey('claude', 'claude')]: {
        limitId: 'claude',
        scope: { providerId: 'claude' },
        planName: 'Claude Max',
        windows: [
          { usedPercent: 36, windowDurationSeconds: 5 * 60 * 60, resetsAtEpochSeconds: null },
          { usedPercent: 22, windowDurationSeconds: 7 * 24 * 60 * 60, resetsAtEpochSeconds: null },
        ],
      },
    };

    // New chat (no context): explicit 5h + Weekly used rings.
    await renderUsage({
      agentType: 'claude',
      rateLimits: dualLimits,
      showRateLimitWithoutContext: true,
      displayMode: 'desktop-strip',
    });
    expect(container.querySelector('[data-usage-pill="context"]')).toBeNull();
    expect(container.querySelector('[data-usage-pill="five-hour"]')?.textContent).toBe('5h36%');
    expect(container.querySelector('[data-usage-pill="weekly"]')?.textContent).toBe('Weekly22%');

    // Existing session: Ctx + 5h + Weekly side by side.
    await renderUsage({
      agentType: 'claude',
      contextWindowUsage: { used: 34_000, size: 100_000 },
      rateLimits: dualLimits,
      showRateLimitWithoutContext: true,
      displayMode: 'desktop-strip',
    });
    expect(container.querySelector('[data-usage-pill="context"]')?.textContent).toBe('Ctx34%');
    expect(container.querySelector('[data-usage-pill="five-hour"]')?.textContent).toBe('5h36%');
    expect(container.querySelector('[data-usage-pill="weekly"]')?.textContent).toBe('Weekly22%');
  });

  it('labels Gemini 5-hour and Weekly windows cleanly and omits missing windows in desktop-strip mode', async () => {
    const geminiLimits: MachineRateLimits = {
      [getRateLimitEntryKey('gemini', 'gemini')]: {
        limitId: 'gemini',
        scope: { providerId: 'gemini' },
        windows: [
          { usedPercent: 5, windowDurationSeconds: 5 * 60 * 60, resetsAtEpochSeconds: null },
          { usedPercent: 8, windowDurationSeconds: 7 * 24 * 60 * 60, resetsAtEpochSeconds: null },
        ],
      },
    };

    await renderUsage({
      agentType: 'gemini',
      modelId: 'gemini-3.1-pro',
      rateLimits: geminiLimits,
      showRateLimitWithoutContext: true,
      displayMode: 'desktop-strip',
    });
    expect(container.querySelector('[data-usage-pill="five-hour"]')?.textContent).toBe('5h5%');
    expect(container.querySelector('[data-usage-pill="weekly"]')?.textContent).toBe('Weekly8%');

    await act(async () => {
      container.querySelector('button')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const meters = document.body
      .querySelector('[aria-label="Usage"]')
      ?.querySelectorAll('[role="progressbar"]');
    expect(Array.from(meters ?? []).map((m) => m.getAttribute('aria-label'))).toEqual([
      'Weekly Gemini: 8% used',
      '5-hour Gemini: 5% used',
    ]);

    // Single-window provider: only renders the window that actually exists (no fabricated 5h).
    const weeklyOnlyLimits: MachineRateLimits = {
      [getRateLimitEntryKey('kimi', 'kimi')]: {
        limitId: 'kimi',
        scope: { providerId: 'kimi' },
        windows: [{ usedPercent: 92, windowDurationSeconds: 7 * 24 * 60 * 60, resetsAtEpochSeconds: null }],
      },
    };
    await renderUsage({
      agentType: 'kimi',
      rateLimits: weeklyOnlyLimits,
      showRateLimitWithoutContext: true,
      displayMode: 'desktop-strip',
    });
    expect(container.querySelector('[data-usage-pill="five-hour"]')).toBeNull();
    expect(container.querySelector('[data-usage-pill="weekly"]')?.textContent).toBe('Weekly92%');
    expect(container.querySelector('[data-usage-pill="weekly"]')?.getAttribute('data-usage-tone')).toBe('critical');

    const criticalPopover = document.body.querySelector('[aria-label="Usage"]');
    expect(criticalPopover?.querySelector('[data-usage-tone="critical"]')).not.toBeNull();
    expect(criticalPopover?.querySelector('[role="progressbar"]')?.getAttribute('aria-label')).toBe(
      'Weekly: 92% used'
    );
  });
});
