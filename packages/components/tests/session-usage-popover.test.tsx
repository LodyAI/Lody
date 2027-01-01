// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { getRateLimitEntryKey, type AgentConfigId } from '@lody/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SessionUsagePopover } from '../src/components/sessions/session-usage-popover';
import { measureDesktopComposerFooterControls } from '../src/components/sessions/use-desktop-composer-footer-budget';
import type { DesktopComposerFooterBudget, MachineRateLimits } from '../src/lib/session-usage';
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

  it('shows both model groups and both quota windows alongside context for antigravity', async () => {
    const agentType = 'antigravity';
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
      container.querySelector('button')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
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
  });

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
    expect(popover?.querySelector('[role="status"]')?.textContent).toBe('');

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
    expect(reopened?.querySelector('[role="status"]')?.textContent).toBe('');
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

      const toggleToAbsolute = popover?.querySelector<HTMLButtonElement>(
        'button[aria-label="Show absolute time"]'
      );
      expect(toggleToAbsolute).not.toBeNull();
      const relativeText = popover?.textContent ?? '';
      await act(async () => {
        toggleToAbsolute!.click();
      });
      expect(
        popover?.querySelector<HTMLButtonElement>('button[aria-label="Show relative time"]')
      ).not.toBeNull();
      expect(popover?.textContent).not.toBe(relativeText);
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
        windows: [
          { usedPercent: 92, windowDurationSeconds: 7 * 24 * 60 * 60, resetsAtEpochSeconds: null },
        ],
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
    expect(
      container.querySelector('[data-usage-pill="weekly"]')?.getAttribute('data-usage-tone')
    ).toBe('critical');

    const criticalPopover = document.body.querySelector('[aria-label="Usage"]');
    expect(criticalPopover?.querySelector('[data-usage-tone="critical"]')).not.toBeNull();
    expect(criticalPopover?.querySelector('[role="progressbar"]')?.getAttribute('aria-label')).toBe(
      'Weekly: 92% used'
    );
  });

  it('adapts desktop-strip pills to footer budget and urgent quotas while keeping full popover details', async () => {
    const budget = (
      containerWidth: number,
      leftNaturalWidth = 220,
      leftUnshrinkableWidth = 140,
      hasTruncatingLeftLabel = true
    ): DesktopComposerFooterBudget => ({
      containerWidth,
      leftNaturalWidth,
      leftUnshrinkableWidth,
      hasTruncatingLeftLabel,
    });
    const healthyLimits: MachineRateLimits = {
      [getRateLimitEntryKey('claude', 'claude')]: {
        limitId: 'claude',
        scope: { providerId: 'claude' },
        windows: [
          { usedPercent: 52, windowDurationSeconds: 5 * 60 * 60, resetsAtEpochSeconds: null },
          { usedPercent: 40, windowDurationSeconds: 7 * 24 * 60 * 60, resetsAtEpochSeconds: null },
        ],
      },
    };
    const urgentWeeklyLimits: MachineRateLimits = {
      [getRateLimitEntryKey('claude', 'claude')]: {
        limitId: 'claude',
        scope: { providerId: 'claude' },
        windows: [
          { usedPercent: 52, windowDurationSeconds: 5 * 60 * 60, resetsAtEpochSeconds: null },
          { usedPercent: 89, windowDurationSeconds: 7 * 24 * 60 * 60, resetsAtEpochSeconds: null },
        ],
      },
    };

    // Tight non-urgent: only Context is shown, and clicking still opens all meters.
    await renderUsage({
      agentType: 'claude',
      contextWindowUsage: { used: 68_000, size: 100_000 },
      rateLimits: healthyLimits,
      showRateLimitWithoutContext: true,
      displayMode: 'desktop-strip',
      stripLayoutBudget: budget(420),
    });
    expect(container.querySelector('[data-usage-pill="context"]')?.textContent).toBe('Ctx68%');
    expect(container.querySelector('[data-usage-pill="five-hour"]')).toBeNull();
    expect(container.querySelector('[data-usage-pill="weekly"]')).toBeNull();
    expect(container.querySelector('button')?.getAttribute('data-usage-display')).toBe(
      'desktop-strip'
    );
    await act(async () => {
      container.querySelector('button')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const popoverMeters = document.body
      .querySelector('[aria-label="Usage"]')
      ?.querySelectorAll('[role="progressbar"]');
    expect(
      Array.from(popoverMeters ?? []).map((meter) => meter.getAttribute('aria-label'))
    ).toEqual(['Context: 68% used', 'Weekly: 40% used', '5 hours: 52% used']);

    // Tight with urgent weekly (>85% used / <15% remaining): shows Context + urgent Weekly only.
    await renderUsage({
      agentType: 'claude',
      contextWindowUsage: { used: 68_000, size: 100_000 },
      rateLimits: urgentWeeklyLimits,
      showRateLimitWithoutContext: true,
      displayMode: 'desktop-strip',
      stripLayoutBudget: budget(420),
    });
    expect(container.querySelector('[data-usage-pill="context"]')?.textContent).toBe('Ctx68%');
    expect(container.querySelector('[data-usage-pill="five-hour"]')).toBeNull();
    expect(container.querySelector('[data-usage-pill="weekly"]')?.textContent).toBe('Weekly89%');

    // Plentiful width: shows all 3 pills.
    await renderUsage({
      agentType: 'claude',
      contextWindowUsage: { used: 68_000, size: 100_000 },
      rateLimits: healthyLimits,
      showRateLimitWithoutContext: true,
      displayMode: 'desktop-strip',
      stripLayoutBudget: budget(680),
    });
    expect(container.querySelector('[data-usage-pill="context"]')?.textContent).toBe('Ctx68%');
    expect(container.querySelector('[data-usage-pill="five-hour"]')?.textContent).toBe('5h52%');
    expect(container.querySelector('[data-usage-pill="weekly"]')?.textContent).toBe('Weekly40%');

    // Tight new chat: non-urgent hides trigger; urgent shows urgent pill.
    await renderUsage({
      agentType: 'claude',
      rateLimits: healthyLimits,
      showRateLimitWithoutContext: true,
      displayMode: 'desktop-strip',
      stripLayoutBudget: budget(420),
    });
    expect(container.querySelector('button')).toBeNull();

    await renderUsage({
      agentType: 'claude',
      rateLimits: urgentWeeklyLimits,
      showRateLimitWithoutContext: true,
      displayMode: 'desktop-strip',
      stripLayoutBudget: budget(420),
    });
    expect(container.querySelector('[data-usage-pill="context"]')).toBeNull();
    expect(container.querySelector('[data-usage-pill="five-hour"]')).toBeNull();
    expect(container.querySelector('[data-usage-pill="weekly"]')?.textContent).toBe('Weekly89%');

    // Ultra-narrow row falls back to compact percentage button.
    await renderUsage({
      agentType: 'claude',
      contextWindowUsage: { used: 68_000, size: 100_000 },
      rateLimits: urgentWeeklyLimits,
      showRateLimitWithoutContext: true,
      displayMode: 'desktop-strip',
      stripLayoutBudget: budget(150, 120, 110, false),
    });
    expect(container.querySelector('button')?.getAttribute('data-usage-display')).toBe('compact');
    expect(container.querySelector('button')?.textContent).toBe('68%');

    // Compacting stays visible regardless of tight budget.
    await renderUsage({
      agentType: 'claude',
      contextWindowUsage: { used: 68_000, size: 100_000 },
      rateLimits: healthyLimits,
      isContextCompacting: true,
      showRateLimitWithoutContext: true,
      displayMode: 'desktop-strip',
      stripLayoutBudget: budget(100, 120, 110, false),
    });
    expect(container.querySelector('button')?.textContent).toBe('Compacting');

    // Lody Agent (sorbet) provider-prefixed model selectors render both context and quota pills.
    const sorbetConfigId = 'sorbet-bot' as AgentConfigId;
    const sorbetLimits: MachineRateLimits = {
      [getRateLimitEntryKey('sorbet', 'openai-codex', sorbetConfigId)]: {
        limitId: 'openai-codex',
        scope: { providerId: 'openai-codex' },
        planName: 'plus',
        windows: [
          {
            label: 'codex-primary',
            usedPercent: 18,
            windowDurationSeconds: 5 * 60 * 60,
            resetsAtEpochSeconds: null,
          },
          {
            label: 'codex-secondary',
            usedPercent: 44,
            windowDurationSeconds: 7 * 24 * 60 * 60,
            resetsAtEpochSeconds: null,
          },
        ],
      },
    };
    await renderUsage({
      agentType: 'sorbet',
      agentConfigId: sorbetConfigId,
      modelId: 'openai-codex/gpt-5.4',
      contextWindowUsage: { used: 25_000, size: 100_000 },
      rateLimits: sorbetLimits,
      showRateLimitWithoutContext: true,
      displayMode: 'desktop-strip',
      stripLayoutBudget: budget(680),
    });
    expect(container.querySelector('[data-usage-pill="context"]')?.textContent).toBe('Ctx25%');
    expect(container.querySelector('[data-usage-pill="five-hour"]')?.textContent).toBe('5h18%');
    expect(container.querySelector('[data-usage-pill="weekly"]')?.textContent).toBe('Weekly44%');
  });

  it('keeps measured footer control widths invariant across truncation, maxWidth caps, and trigger clipping', () => {
    const mockRect = (el: HTMLElement, width: number, height = 28) => {
      Object.defineProperty(el, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({
          width,
          height,
          top: 0,
          left: 0,
          right: width,
          bottom: height,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }),
      });
    };
    const mockBox = (el: HTMLElement, rendered: number, client: number, scroll: number) => {
      mockRect(el, rendered);
      Object.defineProperty(el, 'clientWidth', { configurable: true, value: client });
      Object.defineProperty(el, 'scrollWidth', { configurable: true, value: scroll });
    };

    const buildControls = ({
      triggerWidth,
      triggerScrollWidth,
      labelRendered,
      labelScroll,
      labelDisplay = 'block',
      labelMaxWidth = 'none',
    }: {
      triggerWidth: number;
      triggerScrollWidth: number;
      labelRendered: number;
      labelScroll: number;
      labelDisplay?: string;
      labelMaxWidth?: string;
    }) => {
      const controls = document.createElement('div');
      controls.style.columnGap = '6px';
      const trigger = document.createElement('button');
      mockBox(trigger, triggerWidth, triggerWidth, triggerScrollWidth);
      const label = document.createElement('span');
      label.setAttribute('data-run-config-truncate', '');
      label.style.display = labelDisplay;
      label.style.maxWidth = labelMaxWidth;
      mockBox(label, labelRendered, labelRendered, labelScroll);
      trigger.appendChild(label);
      const perm = document.createElement('button');
      mockBox(perm, 28, 28, 28);
      controls.append(trigger, perm);
      return controls;
    };

    const untruncated = measureDesktopComposerFooterControls(
      buildControls({
        triggerWidth: 280,
        triggerScrollWidth: 280,
        labelRendered: 160,
        labelScroll: 160,
      })
    );
    const partial = measureDesktopComposerFooterControls(
      buildControls({
        triggerWidth: 180,
        triggerScrollWidth: 180,
        labelRendered: 60,
        labelScroll: 160,
      })
    );
    const collapsed = measureDesktopComposerFooterControls(
      buildControls({
        triggerWidth: 120,
        triggerScrollWidth: 120,
        labelRendered: 0,
        labelScroll: 160,
      })
    );
    const clippedTrigger = measureDesktopComposerFooterControls(
      buildControls({
        triggerWidth: 80,
        triggerScrollWidth: 120,
        labelRendered: 0,
        labelScroll: 160,
      })
    );

    const expected = {
      leftNaturalWidth: 280 + 28 + 6,
      leftUnshrinkableWidth: 120 + 28 + 6,
      hasTruncatingLeftLabel: true,
    };
    expect(untruncated).toEqual(expected);
    expect(partial).toEqual(expected);
    expect(collapsed).toEqual(expected);
    expect(clippedTrigger).toEqual(expected);

    const maxWidthCapped = measureDesktopComposerFooterControls(
      buildControls({
        triggerWidth: 180,
        triggerScrollWidth: 180,
        labelRendered: 60,
        labelScroll: 300,
        labelMaxWidth: '144px',
      })
    );
    expect(maxWidthCapped).toEqual({
      leftNaturalWidth: 120 + 144 + 28 + 6,
      leftUnshrinkableWidth: 120 + 28 + 6,
      hasTruncatingLeftLabel: true,
    });

    const hiddenLabel = measureDesktopComposerFooterControls(
      buildControls({
        triggerWidth: 28,
        triggerScrollWidth: 28,
        labelRendered: 0,
        labelScroll: 160,
        labelDisplay: 'none',
      })
    );
    expect(hiddenLabel).toEqual({
      leftNaturalWidth: 28 + 28 + 6,
      leftUnshrinkableWidth: 28 + 28 + 6,
      hasTruncatingLeftLabel: false,
    });
  });
});
