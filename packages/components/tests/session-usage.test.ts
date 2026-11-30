import { describe, expect, it } from 'vitest';
import { CODEX_SPARK_LIMIT_ID, getRateLimitEntryKey, type AgentConfigId } from '@lody/shared';

import {
  canShowSubscriptionRateLimits,
  formatRateLimitWindowShortLabel,
  getAgentRateLimitWindows,
  getContextWindowUsageData,
  resolveAgentRateLimitForModel,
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

  it('hides Antigravity subscription quota even when stale cached capability and rate limits exist', () => {
    const capability = { version: 1, query: true } as const;
    for (const target of [
      { cliType: 'builtin' as const, agentType: 'antigravity' },
      { cliType: 'registry' as const, agentType: 'antigravity-acp' },
    ]) {
      expect(canShowSubscriptionRateLimits({ ...target, config: { env: {} }, capability })).toBe(
        false
      );
      const agentConfigId = 'antigravity-provider' as AgentConfigId;
      const staleLimits: MachineRateLimits = {
        [getRateLimitEntryKey(target.agentType, target.agentType, agentConfigId)]: usage({
          limitId: target.agentType,
          scope: { providerId: 'antigravity' },
        }),
      };
      expect(
        resolveAgentRateLimitForModel({
          rateLimits: staleLimits,
          agentType: target.agentType,
          agentConfigId,
          modelId: null,
        })
      ).toBeNull();
    }
  });
});
