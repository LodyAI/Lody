import { describe, expect, it } from 'vitest';
import { CODEX_SPARK_LIMIT_ID, getRateLimitEntryKey, type AgentConfigId } from '@lody/shared';

import {
  buildAgentQuotaDisplayWindows,
  canShowSubscriptionRateLimits,
  estimateDesktopStripWidthPx,
  formatRateLimitWindowShortLabel,
  formatUsageSummaryLine,
  getAgentRateLimitWindows,
  getContextWindowUsageData,
  getQuotaUsedTone,
  isQuotaWindowUrgent,
  resolveAgentQuotaSummary,
  resolveAgentRateLimitForModel,
  resolveDesktopStripUsagePlan,
  resolveSessionRateLimits,
  type DesktopComposerFooterBudget,
  type DesktopStripQuotaPill,
  type MachineRateLimits,
} from '../src/lib/session-usage';

const usage = (overrides: Partial<MachineRateLimits[string]> = {}): MachineRateLimits[string] => ({
  limitId: 'codex',
  scope: { providerId: 'codex' },
  planName: null,
  windows: [
    {
      usedPercent: 25,
      windowDurationSeconds: 5 * 60 * 60,
      resetsAtEpochSeconds: null,
    },
    {
      usedPercent: 40,
      windowDurationSeconds: 7 * 24 * 60 * 60,
      resetsAtEpochSeconds: null,
    },
  ],
  ...overrides,
});

describe('session usage', () => {
  it('derives remaining context tokens and clamps over-capacity usage', () => {
    expect(getContextWindowUsageData({ size: 128_000, used: 32_000 })).toMatchObject({
      remainingTokens: 96_000,
      usedPercentage: 25,
      remainingPercentage: 75,
    });
    expect(getContextWindowUsageData({ size: 100, used: 120 })).toMatchObject({
      remainingTokens: 0,
      usedPercentage: 100,
      remainingPercentage: 0,
    });
    expect(getContextWindowUsageData({ size: 0, used: 0 })).toBeNull();
  });

  it('uses provider-reported window durations instead of positional 5h/7d labels', () => {
    const windows = getAgentRateLimitWindows(
      usage({
        windows: [
          {
            usedPercent: 29,
            windowDurationSeconds: 7 * 24 * 60 * 60,
            resetsAtEpochSeconds: 1784505071,
          },
        ],
      })
    );

    expect(windows).toEqual([
      {
        usedPercent: 29,
        remainingPercent: 71,
        windowDurationSeconds: 604_800,
        resetsAtEpochSeconds: 1784505071,
      },
    ]);
    expect(formatRateLimitWindowShortLabel(windows[0]!.windowDurationSeconds)).toBe('7d');
  });

  it('preserves scoped windows even when their values match the shared quota', () => {
    const weekly = { usedPercent: 0, windowDurationSeconds: 604_800, resetsAtEpochSeconds: null };
    expect(
      getAgentRateLimitWindows(usage({ windows: [weekly, { ...weekly, label: ' Fable ' }] }))
    ).toEqual([
      { ...weekly, remainingPercent: 100 },
      { ...weekly, remainingPercent: 100, label: 'Fable' },
    ]);
  });

  it('keeps sub-one-percent Grok usage on the percentage scale', () => {
    expect(
      getAgentRateLimitWindows(
        usage({
          scope: { providerId: 'grok' },
          windows: [
            {
              usedPercent: 0.5,
              windowDurationSeconds: 604_800,
              resetsAtEpochSeconds: 1784505071,
            },
          ],
        })
      )
    ).toEqual([
      {
        usedPercent: 0.5,
        remainingPercent: 99.5,
        windowDurationSeconds: 604_800,
        resetsAtEpochSeconds: 1784505071,
      },
    ]);
  });

  it('selects the quota tier that matches the current Codex model', () => {
    const rateLimits: MachineRateLimits = {
      [getRateLimitEntryKey('codex', 'codex')]: usage({ limitId: 'codex' }),
      [getRateLimitEntryKey('codex', CODEX_SPARK_LIMIT_ID)]: usage({
        limitId: CODEX_SPARK_LIMIT_ID,
        limitName: 'GPT-5.3-Codex-Spark',
        sevenDay: 88,
      }),
    };

    expect(
      resolveAgentRateLimitForModel({
        rateLimits,
        agentType: 'codex',
        modelId: 'gpt-5.3-codex-spark',
      })?.limitId
    ).toBe(CODEX_SPARK_LIMIT_ID);
    expect(
      resolveAgentRateLimitForModel({
        rateLimits,
        agentType: 'codex',
        modelId: 'gpt-5.4',
      })?.limitId
    ).toBe('codex');
  });

  it('keeps quota snapshots isolated between Codex provider configs', () => {
    const workConfigId = 'codex-work' as AgentConfigId;
    const personalConfigId = 'codex-personal' as AgentConfigId;
    const rateLimits: MachineRateLimits = {
      [getRateLimitEntryKey('codex', 'codex')]: usage({
        windows: [{ usedPercent: 55, windowDurationSeconds: 604_800, resetsAtEpochSeconds: null }],
      }),
      [getRateLimitEntryKey('codex', 'codex', workConfigId)]: usage({
        windows: [{ usedPercent: 10, windowDurationSeconds: 604_800, resetsAtEpochSeconds: null }],
      }),
      [getRateLimitEntryKey('codex', 'codex', personalConfigId)]: usage({
        windows: [{ usedPercent: 80, windowDurationSeconds: 604_800, resetsAtEpochSeconds: null }],
      }),
    };

    expect(
      resolveAgentRateLimitForModel({
        rateLimits,
        agentType: 'codex',
        agentConfigId: workConfigId,
        modelId: null,
      })?.limits.windows[0]?.usedPercent
    ).toBe(10);
    expect(
      resolveAgentRateLimitForModel({
        rateLimits,
        agentType: 'codex',
        agentConfigId: personalConfigId,
        modelId: null,
      })?.limits.windows[0]?.usedPercent
    ).toBe(80);
    expect(
      resolveAgentRateLimitForModel({
        rateLimits,
        agentType: 'codex',
        modelId: null,
      })?.limits.windows[0]?.usedPercent
    ).toBe(55);
  });

  it('does not show a model-specific tier beside a different selected model', () => {
    const rateLimits: MachineRateLimits = {
      [getRateLimitEntryKey('codex', CODEX_SPARK_LIMIT_ID)]: usage({
        limitId: CODEX_SPARK_LIMIT_ID,
        limitName: 'GPT-5.3-Codex-Spark',
      }),
    };

    expect(
      resolveAgentRateLimitForModel({
        rateLimits,
        agentType: 'codex',
        modelId: 'gpt-5.4',
      })
    ).toBeNull();
  });

  it('matches provider-prefixed model selectors to the owning provider quota bucket without cross-provider leaks', () => {
    const sorbetConfigId = 'sorbet-main' as AgentConfigId;
    const rateLimits: MachineRateLimits = {
      [getRateLimitEntryKey('sorbet', 'openai-codex', sorbetConfigId)]: usage({
        limitId: 'openai-codex',
        scope: { providerId: 'openai-codex' },
        planName: 'plus',
        windows: [
          {
            label: 'codex-primary',
            usedPercent: 18,
            windowDurationSeconds: 5 * 60 * 60,
            resetsAtEpochSeconds: 1_900_000_000,
          },
          {
            label: 'codex-secondary',
            usedPercent: 44,
            windowDurationSeconds: 7 * 24 * 60 * 60,
            resetsAtEpochSeconds: 1_900_100_000,
          },
        ],
      }),
      [getRateLimitEntryKey('sorbet', 'anthropic', sorbetConfigId)]: usage({
        limitId: 'anthropic',
        scope: { providerId: 'anthropic' },
        windows: [
          {
            label: 'seven_day_opus',
            usedPercent: 81,
            windowDurationSeconds: 7 * 24 * 60 * 60,
            resetsAtEpochSeconds: null,
          },
          {
            label: 'seven_day',
            usedPercent: 32,
            windowDurationSeconds: 7 * 24 * 60 * 60,
            resetsAtEpochSeconds: null,
          },
          {
            label: 'five_hour',
            usedPercent: 14,
            windowDurationSeconds: 5 * 60 * 60,
            resetsAtEpochSeconds: null,
          },
        ],
      }),
    };

    const codexSummary = resolveAgentQuotaSummary({
      rateLimits,
      agentType: 'sorbet',
      agentConfigId: sorbetConfigId,
      modelId: 'openai-codex/gpt-5.4',
    });
    expect(codexSummary).toMatchObject({
      planName: 'plus',
      fiveHour: { label: 'codex-primary', usedPercent: 18, tone: 'normal' },
      weekly: { label: 'codex-secondary', usedPercent: 44, tone: 'normal' },
    });

    const anthropicSummary = resolveAgentQuotaSummary({
      rateLimits,
      agentType: 'sorbet',
      agentConfigId: sorbetConfigId,
      modelId: 'anthropic/claude-opus-4-6',
    });
    expect(anthropicSummary).toMatchObject({
      fiveHour: { label: 'five_hour', usedPercent: 14, tone: 'normal' },
      weekly: { label: 'seven_day', usedPercent: 32, tone: 'normal' },
    });

    // A model whose provider reported no bucket does not inherit another provider's quota.
    expect(
      resolveAgentQuotaSummary({
        rateLimits,
        agentType: 'sorbet',
        agentConfigId: sorbetConfigId,
        modelId: 'google/gemini-2.5-pro',
      })
    ).toBeNull();

    // Named model-specific tiers stay isolated even when a provider prefix matches scope.providerId.
    const sparkOnly: MachineRateLimits = {
      [getRateLimitEntryKey('codex', CODEX_SPARK_LIMIT_ID)]: usage({
        limitId: CODEX_SPARK_LIMIT_ID,
        limitName: 'GPT-5.3-Codex-Spark',
        scope: { providerId: 'codex' },
      }),
    };
    expect(
      resolveAgentRateLimitForModel({
        rateLimits: sparkOnly,
        agentType: 'codex',
        modelId: 'codex/gpt-5.4',
      })
    ).toBeNull();
  });

  it('gates session rate limits on provider capability, eligibility, and resolved config', () => {
    const sorbetConfigId = 'sorbet-bot' as AgentConfigId;
    const raceLimits: MachineRateLimits = {
      [getRateLimitEntryKey('sorbet', 'openai-codex', sorbetConfigId)]: usage({
        limitId: 'openai-codex',
        scope: { providerId: 'openai-codex' },
      }),
    };
    const machine = {
      acpCapabilities: {
        [sorbetConfigId]: {
          cliType: 'builtin' as const,
          agentType: 'sorbet',
          modes: [],
          models: [],
          rateLimits: { version: 1 as const, query: true as const },
        },
      },
      raceLimits,
    };

    expect(
      resolveSessionRateLimits({
        cliType: 'builtin',
        agentType: 'sorbet',
        agentConfigId: sorbetConfigId,
        agentConfig: {},
        machine,
      })
    ).toBe(raceLimits);

    expect(
      resolveSessionRateLimits({
        cliType: 'builtin',
        agentType: 'sorbet',
        agentConfigId: sorbetConfigId,
        agentConfig: undefined,
        machine,
      })
    ).toBeUndefined();

    expect(
      resolveSessionRateLimits({
        cliType: 'builtin',
        agentType: 'sorbet',
        agentConfigId: sorbetConfigId,
        agentConfig: { accountKind: 'gateway' },
        machine,
      })
    ).toBeUndefined();
  });

  it('gates quota on the declaration for builtin and third-party providers', () => {
    for (const target of [
      { cliType: 'builtin', agentType: 'codex' },
      { cliType: 'custom', agentType: 'example-agent' },
    ] as const) {
      expect(canShowSubscriptionRateLimits(target)).toBe(false);
      expect(canShowSubscriptionRateLimits({ ...target, capability: { version: 1 } })).toBe(true);
      expect(
        canShowSubscriptionRateLimits({ ...target, capability: { version: 1, query: true } })
      ).toBe(true);
    }
  });
  it('keeps builtin account overrides isolated while trusting custom capability declarations', () => {
    const capability = { version: 1, query: true } as const;
    const config = { env: { ANTHROPIC_API_KEY: 'synthetic' } };
    expect(
      canShowSubscriptionRateLimits({ cliType: 'builtin', agentType: 'claude', config, capability })
    ).toBe(false);
    expect(
      canShowSubscriptionRateLimits({
        cliType: 'custom',
        agentType: 'custom-agent',
        config,
        capability,
      })
    ).toBe(true);
  });

  it('resolves used 5h and weekly quota summaries whose tones escalate as usage grows, with Gemini preference', () => {
    expect(getQuotaUsedTone(22)).toBe('normal');
    expect(getQuotaUsedTone(75)).toBe('normal');
    expect(getQuotaUsedTone(75.1)).toBe('warning');
    expect(getQuotaUsedTone(86)).toBe('warning');
    expect(getQuotaUsedTone(90.1)).toBe('critical');
    expect(getQuotaUsedTone(100)).toBe('critical');

    const codexSummary = resolveAgentQuotaSummary({
      agentType: 'codex',
      rateLimits: {
        [getRateLimitEntryKey('codex', 'codex')]: usage({
          planName: 'ChatGPT Pro',
          windows: [
            {
              usedPercent: 72,
              windowDurationSeconds: 5 * 60 * 60,
              resetsAtEpochSeconds: 1_900_000_000,
            },
            {
              usedPercent: 86,
              windowDurationSeconds: 7 * 24 * 60 * 60,
              resetsAtEpochSeconds: 1_900_100_000,
            },
          ],
        }),
      },
    });
    expect(codexSummary).toMatchObject({
      planName: 'ChatGPT Pro',
      isGemini: false,
      fiveHour: { usedPercent: 72, tone: 'normal' },
      weekly: { usedPercent: 86, tone: 'warning' },
    });

    const geminiSummary = resolveAgentQuotaSummary({
      agentType: 'antigravity',
      modelId: 'gemini-3.1-pro',
      rateLimits: {
        [getRateLimitEntryKey('antigravity', 'antigravity')]: usage({
          scope: { providerId: 'antigravity' },
          windows: [
            {
              label: 'Claude and GPT models',
              usedPercent: 60,
              windowDurationSeconds: 5 * 60 * 60,
              resetsAtEpochSeconds: null,
            },
            {
              label: 'Gemini Models',
              usedPercent: 5,
              windowDurationSeconds: 5 * 60 * 60,
              resetsAtEpochSeconds: null,
            },
            {
              label: 'Claude and GPT models',
              usedPercent: 50,
              windowDurationSeconds: 7 * 24 * 60 * 60,
              resetsAtEpochSeconds: null,
            },
            {
              label: 'Gemini Models',
              usedPercent: 8,
              windowDurationSeconds: 7 * 24 * 60 * 60,
              resetsAtEpochSeconds: null,
            },
          ],
        }),
      },
    });
    expect(geminiSummary).toMatchObject({
      isGemini: true,
      fiveHour: { label: 'Gemini Models', usedPercent: 5, tone: 'normal' },
      weekly: { label: 'Gemini Models', usedPercent: 8, tone: 'normal' },
    });

    const weeklyOnlySummary = resolveAgentQuotaSummary({
      agentType: 'kimi',
      rateLimits: {
        [getRateLimitEntryKey('kimi', 'kimi')]: usage({
          scope: { providerId: 'kimi' },
          windows: [
            {
              usedPercent: 92,
              windowDurationSeconds: 7 * 24 * 60 * 60,
              resetsAtEpochSeconds: null,
            },
          ],
        }),
      },
    });
    expect(weeklyOnlySummary?.fiveHour).toBeNull();
    expect(weeklyOnlySummary?.weekly).toMatchObject({ usedPercent: 92, tone: 'critical' });

    const passthroughT = ((
      _key: string,
      defaultOrOpts?: string | Record<string, unknown>,
      maybeOpts?: Record<string, unknown>
    ) => {
      const template = typeof defaultOrOpts === 'string' ? defaultOrOpts : _key;
      const opts = typeof defaultOrOpts === 'object' ? defaultOrOpts : maybeOpts;
      return template.replace(/\{\{(\w+)\}\}/g, (_, k) => String(opts?.[k] ?? ''));
    }) as unknown as import('i18next').TFunction;

    expect(
      buildAgentQuotaDisplayWindows(weeklyOnlySummary!, passthroughT).map((w) => w.key)
    ).toEqual(['weekly']);
    expect(buildAgentQuotaDisplayWindows(geminiSummary!, passthroughT).map((w) => w.label)).toEqual(
      ['5-hour Gemini', 'Weekly Gemini']
    );
    expect(formatUsageSummaryLine(codexSummary, passthroughT)).toBe(
      '5-hour 72% used · Weekly 86% used'
    );
    expect(formatUsageSummaryLine(weeklyOnlySummary, passthroughT)).toBe('Weekly 92% used');
  });

  it('classifies urgent quota windows strictly below 15% remaining (>85% used)', () => {
    expect(isQuotaWindowUrgent(75)).toBe(false);
    expect(isQuotaWindowUrgent(85)).toBe(false);
    expect(isQuotaWindowUrgent(85.1)).toBe(true);
    expect(isQuotaWindowUrgent(90)).toBe(true);
    expect(isQuotaWindowUrgent(100)).toBe(true);
    expect(isQuotaWindowUrgent(Number.NaN)).toBe(false);
  });

  it('plans desktop usage strip visibility from footer space and quota urgency', () => {
    const makePills = (fiveHourUsed: number, weeklyUsed: number): DesktopStripQuotaPill[] => [
      {
        key: 'five-hour',
        kind: 'five-hour',
        label: '5h',
        usedPercent: fiveHourUsed,
        tone: getQuotaUsedTone(fiveHourUsed),
      },
      {
        key: 'weekly',
        kind: 'weekly',
        label: 'Weekly',
        usedPercent: weeklyUsed,
        tone: getQuotaUsedTone(weeklyUsed),
      },
    ];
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

    // Standalone rendering without a measuring host keeps full strip.
    expect(
      resolveDesktopStripUsagePlan({
        contextLabel: 'Ctx',
        contextPercent: 40,
        quotaPills: makePills(30, 40),
      })
    ).toEqual({
      mode: 'strip',
      showContext: true,
      pills: makePills(30, 40),
    });

    // Initial unmeasured frame (containerWidth === 0) stays conservative.
    expect(
      resolveDesktopStripUsagePlan({
        contextLabel: 'Ctx',
        contextPercent: 40,
        quotaPills: makePills(30, 89),
        budget: budget(0),
      })
    ).toEqual({
      mode: 'strip',
      showContext: true,
      pills: [makePills(30, 89)[1]!],
    });
    expect(
      resolveDesktopStripUsagePlan({
        contextLabel: 'Ctx',
        contextPercent: null,
        quotaPills: makePills(30, 40),
        budget: budget(0),
      })
    ).toEqual({ mode: 'hidden' });
    expect(
      resolveDesktopStripUsagePlan({
        contextLabel: 'Ctx',
        contextPercent: null,
        quotaPills: makePills(88, 40),
        budget: budget(0),
      })
    ).toEqual({
      mode: 'strip',
      showContext: false,
      pills: [makePills(88, 40)[0]!],
    });

    // Plentiful desktop width shows Ctx + 5h + Weekly.
    expect(
      resolveDesktopStripUsagePlan({
        contextLabel: 'Ctx',
        contextPercent: 40,
        quotaPills: makePills(30, 40),
        budget: budget(680),
      })
    ).toEqual({
      mode: 'strip',
      showContext: true,
      pills: makePills(30, 40),
    });

    // Non-urgent tight/medium widths collapse to Context only.
    for (const width of [420, 520]) {
      expect(
        resolveDesktopStripUsagePlan({
          contextLabel: 'Ctx',
          contextPercent: 40,
          quotaPills: makePills(52, 85),
          budget: budget(width),
        })
      ).toEqual({
        mode: 'strip',
        showContext: true,
        pills: [],
      });
    }

    // A wide row with a very long model name still collapses non-urgent quotas to Context only.
    expect(
      resolveDesktopStripUsagePlan({
        contextLabel: 'Ctx',
        contextPercent: 40,
        quotaPills: makePills(30, 40),
        budget: budget(680, 410, 140, true),
      })
    ).toEqual({
      mode: 'strip',
      showContext: true,
      pills: [],
    });

    // Tight space with one urgent window keeps Context + only the urgent pill.
    expect(
      resolveDesktopStripUsagePlan({
        contextLabel: 'Ctx',
        contextPercent: 68,
        quotaPills: makePills(52, 89),
        budget: budget(420),
      })
    ).toEqual({
      mode: 'strip',
      showContext: true,
      pills: [makePills(52, 89)[1]!],
    });

    // Dual urgent windows: keep both when room allows, else pick highest used (tie-breaking 5h).
    expect(
      resolveDesktopStripUsagePlan({
        contextLabel: 'Ctx',
        contextPercent: 68,
        quotaPills: makePills(88, 92),
        budget: budget(460),
      })
    ).toEqual({
      mode: 'strip',
      showContext: true,
      pills: makePills(88, 92),
    });
    expect(
      resolveDesktopStripUsagePlan({
        contextLabel: 'Ctx',
        contextPercent: 68,
        quotaPills: makePills(88, 88),
        budget: budget(360),
      })
    ).toEqual({
      mode: 'strip',
      showContext: true,
      pills: [makePills(88, 88)[0]!],
    });
    // When urgent pills would crush the run-config floor, fall back to Context only.
    expect(
      resolveDesktopStripUsagePlan({
        contextLabel: 'Ctx',
        contextPercent: 68,
        quotaPills: makePills(88, 92),
        budget: budget(310, 260, 160, true),
      })
    ).toEqual({
      mode: 'strip',
      showContext: true,
      pills: [],
    });

    // Compact face (<=280px): never shows non-urgent, fits urgent when room allows, falls back at 150px.
    expect(
      resolveDesktopStripUsagePlan({
        contextLabel: 'Ctx',
        contextPercent: 68,
        quotaPills: makePills(30, 40),
        budget: budget(280, 100, 60, false),
      })
    ).toEqual({
      mode: 'strip',
      showContext: true,
      pills: [],
    });
    expect(
      resolveDesktopStripUsagePlan({
        contextLabel: 'Ctx',
        contextPercent: 68,
        quotaPills: makePills(89, 40),
        budget: budget(270, 100, 60, false),
      })
    ).toEqual({
      mode: 'strip',
      showContext: true,
      pills: [makePills(89, 40)[0]!],
    });
    expect(
      resolveDesktopStripUsagePlan({
        contextLabel: 'Ctx',
        contextPercent: 68,
        quotaPills: makePills(89, 40),
        budget: budget(150, 120, 110, false),
      })
    ).toEqual({
      mode: 'compact-fallback',
      percent: 68,
      tone: 'normal',
    });

    // New chat (no context): plentiful shows all; tight non-urgent hides; tight urgent shows urgent or compact fallback.
    expect(
      resolveDesktopStripUsagePlan({
        contextLabel: 'Ctx',
        contextPercent: null,
        quotaPills: makePills(30, 40),
        budget: budget(680),
      })
    ).toEqual({
      mode: 'strip',
      showContext: false,
      pills: makePills(30, 40),
    });
    expect(
      resolveDesktopStripUsagePlan({
        contextLabel: 'Ctx',
        contextPercent: null,
        quotaPills: makePills(30, 40),
        budget: budget(420),
      })
    ).toEqual({ mode: 'hidden' });
    expect(
      resolveDesktopStripUsagePlan({
        contextLabel: 'Ctx',
        contextPercent: null,
        quotaPills: makePills(89, 40),
        budget: budget(420),
      })
    ).toEqual({
      mode: 'strip',
      showContext: false,
      pills: [makePills(89, 40)[0]!],
    });
    expect(
      resolveDesktopStripUsagePlan({
        contextLabel: 'Ctx',
        contextPercent: null,
        quotaPills: makePills(89, 40),
        budget: budget(230, 180, 150, true),
      })
    ).toEqual({
      mode: 'compact-fallback',
      percent: 89,
      tone: 'warning',
    });

    // Locale-aware width estimator accounts for longer French labels vs compact Chinese labels.
    const frenchWidth = estimateDesktopStripWidthPx({
      contextLabel: 'Ctx',
      contextPercent: 68,
      pills: [
        { key: 'weekly', kind: 'weekly', label: 'Hebdomadaire', usedPercent: 40, tone: 'normal' },
      ],
    });
    const chineseWidth = estimateDesktopStripWidthPx({
      contextLabel: '上下文',
      contextPercent: 68,
      pills: [{ key: 'weekly', kind: 'weekly', label: '本周', usedPercent: 40, tone: 'normal' }],
    });
    expect(frenchWidth).toBeGreaterThan(chineseWidth);
  });
});
