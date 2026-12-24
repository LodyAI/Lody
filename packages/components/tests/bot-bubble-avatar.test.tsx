/** @vitest-environment jsdom */
import type { AgentConfigMeta, MachineId, MachineMeta, SessionHistoryParsed } from '@lody/shared';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import angryJson from '../src/assets/bot-avatar/angry.json';
import confusedJson from '../src/assets/bot-avatar/confused.json';
import happyJson from '../src/assets/bot-avatar/happy.json';
import sadJson from '../src/assets/bot-avatar/sad.json';
import thinkingJson from '../src/assets/bot-avatar/thinking.json';
import {
  claimBotBubbleAvatarPlayback,
  resetBotAvatarPlaybackForTest,
  seedBotAvatarStreamSnapshot,
} from '../src/components/bot/bot-avatar-mood';
import { BotBubbleAvatar, loadBotAvatarMoodData } from '../src/components/bot/bot-bubble-avatar';
import { buildBotMachineOptions } from '../src/components/bot/bot-form-primitives';
import { mountBotLottieOnce, type BotLottieData } from '../src/components/bot/bot-lottie-player';
import {
  buildBotRunConfigPreferences,
  filterBotConfigOptionSelectors,
  formatBotRunConfigSummary,
  pickBotConfigOptionValues,
} from '../src/components/bot/bot-run-config';
import type { AcpConfigOptionSelector } from '../src/components/shared/acp-selector-options';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const FIXED_TIMESTAMP_MS = 1_700_000_000_000;

describe('BotBubbleAvatar and vector Lottie player', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    resetBotAvatarPlaybackForTest();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    const activeRoot = root;
    root = null;
    try {
      if (activeRoot) {
        await act(async () => {
          activeRoot.unmount();
        });
      }
    } finally {
      container?.remove();
      container = null;
      resetBotAvatarPlaybackForTest();
      vi.restoreAllMocks();
    }
  });

  it.each([
    ['thinking', thinkingJson],
    ['happy', happyJson],
    ['confused', confusedJson],
    ['sad', sadJson],
    ['angry', angryJson],
  ] as const)(
    'renders %s vector Lottie frames at 32x32 and fires onComplete once',
    (_mood, raw) => {
      const host = document.createElement('div');
      let currentMs = 1000;
      let pendingFrame: ((ts: number) => void) | null = null;
      let completed = 0;

      const dispose = mountBotLottieOnce({
        container: host,
        data: raw as unknown as BotLottieData,
        size: 32,
        now: () => currentMs,
        requestFrame: (cb) => {
          pendingFrame = cb;
          return 1;
        },
        cancelFrame: () => {
          pendingFrame = null;
        },
        onComplete: () => {
          completed += 1;
        },
      });

      const svg = host.querySelector('svg');
      expect(svg).not.toBeNull();
      expect(svg?.getAttribute('width')).toBe('32');
      expect(svg?.getAttribute('height')).toBe('32');
      expect(svg?.getAttribute('viewBox')).toBe('0 0 160 160');
      expect(svg?.querySelectorAll('path').length).toBeGreaterThan(0);
      expect(svg?.querySelectorAll('linearGradient').length).toBeGreaterThan(0);

      currentMs = 1400;
      pendingFrame?.(currentMs);
      expect(completed).toBe(0);

      currentMs = 4000;
      pendingFrame?.(currentMs);
      expect(completed).toBe(1);

      dispose();
      expect(host.querySelector('svg')).toBeNull();
    }
  );

  it('plays once on a fresh message event, returns to idle on completion, and stays idle on remount', async () => {
    const rafQueue: Array<(ts: number) => void> = [];
    let clockMs = 10_000;
    vi.spyOn(performance, 'now').mockImplementation(() => clockMs);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    await loadBotAvatarMoodData('happy');
    const scopeKey = 'coord-dom-test:main';
    const createdAt = FIXED_TIMESTAMP_MS;
    seedBotAvatarStreamSnapshot(scopeKey, [], true, createdAt - 100);

    const avatarProps = {
      scopeKey,
      bubbleKey: 'assistant:turn-1:b-happy',
      entry: { body: 'All tests pass and the PR is merged successfully.' },
      createdAt,
    };

    await act(async () => {
      root!.render(React.createElement(BotBubbleAvatar, avatarProps));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const avatarEl = container!.querySelector('[data-bot-bubble-avatar]');
    expect(avatarEl?.getAttribute('data-avatar-mood')).toBe('happy');
    expect(avatarEl?.getAttribute('data-avatar-state')).toBe('playing');
    expect(avatarEl?.querySelector('svg')).not.toBeNull();

    await act(async () => {
      clockMs += 2000;
      rafQueue.pop()?.(clockMs);
    });

    expect(avatarEl?.getAttribute('data-avatar-state')).toBe('idle');
    expect(avatarEl?.querySelector('svg')).toBeNull();
    const idleImg = avatarEl?.querySelector('img');
    expect(idleImg).not.toBeNull();
    expect(idleImg?.getAttribute('width')).toBe('32');
    expect(idleImg?.getAttribute('height')).toBe('32');

    const previousRoot = root!;
    root = null;
    await act(async () => {
      previousRoot.unmount();
    });
    root = createRoot(container!);
    await act(async () => {
      root!.render(React.createElement(BotBubbleAvatar, avatarProps));
    });

    const remounted = container!.querySelector('[data-bot-bubble-avatar]');
    expect(remounted?.getAttribute('data-avatar-state')).toBe('idle');
    expect(remounted?.querySelector('svg')).toBeNull();
  });

  it('claims playback at most once for fresh live arrivals and skips historical or older-page bubbles', () => {
    const scopeKey = 'coord-session-1:main';
    const historicalTurn = {
      id: 'assistant:hist-1',
      role: 'assistant',
      timestamp: '2026-11-12T00:00:00.000Z',
      finished: true,
      items: [
        {
          type: 'bot_message',
          id: 'hist-bubble',
          body: 'Earlier completed message',
          createdAt: FIXED_TIMESTAMP_MS - 60_000,
        },
      ],
    } as unknown as SessionHistoryParsed;

    seedBotAvatarStreamSnapshot(scopeKey, [historicalTurn], true, FIXED_TIMESTAMP_MS);
    expect(
      claimBotBubbleAvatarPlayback(
        scopeKey,
        'assistant:hist-1:hist-bubble',
        FIXED_TIMESTAMP_MS - 60_000,
        FIXED_TIMESTAMP_MS
      )
    ).toBe(false);
    expect(
      claimBotBubbleAvatarPlayback(
        scopeKey,
        'assistant:older-page:old-bubble',
        FIXED_TIMESTAMP_MS - 30_000,
        FIXED_TIMESTAMP_MS + 5_000
      )
    ).toBe(false);
    expect(
      claimBotBubbleAvatarPlayback(
        scopeKey,
        'assistant:live-1:new-bubble',
        FIXED_TIMESTAMP_MS + 3_000,
        FIXED_TIMESTAMP_MS + 3_050
      )
    ).toBe(true);
    expect(
      claimBotBubbleAvatarPlayback(
        scopeKey,
        'assistant:live-1:new-bubble',
        FIXED_TIMESTAMP_MS + 3_000,
        FIXED_TIMESTAMP_MS + 4_000
      )
    ).toBe(false);
  });
});

describe('buildBotMachineOptions', () => {
  it('adds extra machines only for builtin:sorbet Bot agent configs without duplicates', () => {
    const machineKnown = 'machine-known' as MachineId;
    const machinePiOnly = 'machine-pi' as MachineId;
    const machineSorbetOnline = 'machine-sorbet-online' as MachineId;
    const machineSorbetOffline = 'machine-sorbet-offline' as MachineId;
    const machineUnsupported = 'machine-claude' as MachineId;
    const machineNonBuiltin = 'machine-acp' as MachineId;

    const machines = new Map<MachineId, Pick<MachineMeta, 'name' | 'protocolCapabilities'>>([
      [machineKnown, { name: 'Studio' }],
    ]);
    const extraConfigs: AgentConfigMeta[] = [
      { id: 'c1', machineId: machineKnown, cliType: 'builtin', agentType: 'sorbet' },
      { id: 'c2', machineId: machinePiOnly, cliType: 'builtin', agentType: 'pi' },
      { id: 'c3', machineId: machineSorbetOnline, cliType: 'builtin', agentType: 'sorbet' },
      { id: 'c4', machineId: machineSorbetOffline, cliType: 'builtin', agentType: 'sorbet' },
      { id: 'c5', machineId: machineUnsupported, cliType: 'builtin', agentType: 'claude' },
      { id: 'c6', machineId: machineNonBuiltin, cliType: 'acp', agentType: 'sorbet' },
    ] as AgentConfigMeta[];

    expect(
      buildBotMachineOptions(
        machines,
        [{ id: machineKnown }, { id: machineSorbetOnline }, { id: machinePiOnly }],
        extraConfigs
      )
    ).toEqual([
      { id: machineKnown, name: 'Studio', isOnline: true, protocolCapabilities: undefined },
      { id: machineSorbetOnline, name: machineSorbetOnline, isOnline: true },
      { id: machineSorbetOffline, name: machineSorbetOffline, isOnline: false },
    ]);
  });
});

describe('Bot runConfig selector and preference helpers', () => {
  it('keeps only model, thinking, and speed selectors/values and overlays Bot runConfig over synced provider defaults', () => {
    const selectors: AcpConfigOptionSelector[] = [
      {
        type: 'select',
        configId: 'model',
        name: 'Model',
        category: 'model',
        options: [{ value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' }],
      },
      {
        type: 'select',
        configId: 'thought_level',
        name: 'Thinking',
        category: 'thought_level',
        options: [
          { value: 'low', label: 'Low' },
          { value: 'high', label: 'High' },
        ],
      },
      {
        type: 'select',
        configId: 'mode',
        name: 'Permission Mode',
        category: 'mode',
        options: [{ value: 'ask', label: 'Ask' }],
      },
      {
        type: 'boolean',
        configId: 'fast-mode',
        name: 'Fast Mode',
      },
      {
        type: 'boolean',
        configId: 'plan_mode',
        name: 'Plan Mode',
      },
    ];

    expect(filterBotConfigOptionSelectors(selectors).map((s) => s.configId)).toEqual([
      'model',
      'thought_level',
      'fast-mode',
    ]);
    expect(
      pickBotConfigOptionValues(
        {
          model: 'claude-sonnet-4-6',
          thought_level: 'high',
          'fast-mode': true,
          mode: 'ask',
          plan_mode: true,
        },
        'model'
      )
    ).toEqual({
      model: 'claude-sonnet-4-6',
      thought_level: 'high',
      'fast-mode': true,
    });

    const providerDefaults = {
      modelId: 'claude-sonnet-4-6',
      modeId: 'bypassPermissions',
      configOptionValues: {
        thought_level: 'medium',
        permission_mode: 'bypassPermissions',
      },
      modelConfigOptionValues: {
        'claude-sonnet-4-6': { thought_level: 'medium' },
        'gpt-5.4': { reasoning_effort: 'high' },
      },
    };

    expect(buildBotRunConfigPreferences(providerDefaults, undefined)).toEqual({
      modelId: 'claude-sonnet-4-6',
      configOptionValues: {
        model: 'claude-sonnet-4-6',
        thought_level: 'medium',
      },
      modelConfigOptionValues: {
        'claude-sonnet-4-6': { thought_level: 'medium' },
        'gpt-5.4': { reasoning_effort: 'high' },
      },
    });

    // Switching Bot model resets the outgoing model's thinking option and mirrors modelId into configOptionValues.model.
    const switched = buildBotRunConfigPreferences(providerDefaults, {
      modelId: 'gpt-5.4',
      configOptionValues: { reasoning_effort: 'low' },
    });
    expect(switched.modelId).toBe('gpt-5.4');
    expect(switched.configOptionValues).toEqual({
      model: 'gpt-5.4',
      reasoning_effort: 'low',
    });

    expect(
      formatBotRunConfigSummary({
        modelLabel: 'Claude Sonnet 4.6',
        thinkingLabel: 'High',
        speedLabel: 'Fast',
      })
    ).toBe('Claude Sonnet 4.6 · High · Fast');
    expect(formatBotRunConfigSummary({ modelLabel: null, thinkingLabel: null })).toBeNull();
  });
});
