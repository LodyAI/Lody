import { describe, expect, it } from 'vitest';
import { resolveNativeSteerSupport } from '../src/components/sessions/message-queue/queued-message-steer';
import { resolveSessionMessageSubmitRoute } from '../src/components/sessions/session-message-submit-route';

const resolve = (overrides: Partial<Parameters<typeof resolveSessionMessageSubmitRoute>[0]> = {}) =>
  resolveSessionMessageSubmitRoute({
    forceDirect: false,
    forceQueue: false,
    behaviorOverride: null,
    nativeSteerSupport: 'supported',
    isPromptBusy: false,
    hasUnfinishedAssistantTurn: false,
    queuedMessageBehavior: 'queue',
    ...overrides,
  });

describe('resolveSessionMessageSubmitRoute', () => {
  it('queues across the history-before-presence ordering window', () => {
    expect(resolve({ hasUnfinishedAssistantTurn: true })).toEqual({
      type: 'queue',
      reason: 'unfinished_assistant_turn',
    });
  });

  it('does not steer without positive live prompt activity', () => {
    expect(
      resolve({
        hasUnfinishedAssistantTurn: true,
        queuedMessageBehavior: 'guide',
      })
    ).toEqual({ type: 'queue', reason: 'unfinished_assistant_turn' });
  });

  it('honors explicit route overrides with forceDirect taking precedence', () => {
    expect(resolve({ forceQueue: true })).toEqual({ type: 'queue', reason: 'forced' });
    expect(
      resolve({
        forceDirect: true,
        forceQueue: true,
        isPromptBusy: true,
        hasUnfinishedAssistantTurn: true,
      })
    ).toEqual({ type: 'direct_dispatch' });
  });

  it('steers a guide override whatever the configured behavior', () => {
    for (const queuedMessageBehavior of ['queue', 'guide'] as const) {
      expect(
        resolve({
          behaviorOverride: 'guide',
          isPromptBusy: true,
          hasUnfinishedAssistantTurn: true,
          queuedMessageBehavior,
        })
      ).toEqual({ type: 'guide' });
    }
  });

  it('queues a queue override over a guide default', () => {
    expect(
      resolve({
        behaviorOverride: 'queue',
        isPromptBusy: true,
        hasUnfinishedAssistantTurn: true,
        queuedMessageBehavior: 'guide',
      })
    ).toEqual({ type: 'queue', reason: 'prompt_busy' });
  });

  it('keeps every steering guard for a guide override', () => {
    expect(resolve({ behaviorOverride: 'guide' })).toEqual({ type: 'direct_dispatch' });
    expect(resolve({ behaviorOverride: 'guide', hasUnfinishedAssistantTurn: true })).toEqual({
      type: 'queue',
      reason: 'unfinished_assistant_turn',
    });
    expect(resolve({ behaviorOverride: 'guide', isPromptBusy: true })).toEqual({
      type: 'queue',
      reason: 'prompt_busy',
    });
    expect(
      resolve({
        behaviorOverride: 'guide',
        nativeSteerSupport: 'unsupported',
        isPromptBusy: true,
        hasUnfinishedAssistantTurn: true,
      })
    ).toEqual({ type: 'queue', reason: 'prompt_busy' });
  });

  it('keeps forceQueue ahead of a guide override', () => {
    expect(
      resolve({
        behaviorOverride: 'guide',
        forceQueue: true,
        isPromptBusy: true,
        hasUnfinishedAssistantTurn: true,
      })
    ).toEqual({ type: 'queue', reason: 'forced' });
  });

  describe.each([
    ['configured guide', 'guide', null],
    ['guide override', 'queue', 'guide'],
  ] as const)('%s', (_label, queuedMessageBehavior, behaviorOverride) => {
    it.each([
      ['authoritative', { acknowledgedSteer: true }, 'guide'],
      ['authoritative', { acknowledgedSteer: false }, 'queue'],
      ['authoritative', undefined, 'queue'],
      ['provisional', { acknowledgedSteer: true }, 'queue'],
      ['unavailable', { acknowledgedSteer: true }, 'queue'],
    ] as const)('routes %s capability %o to %s', (authority, capability, type) => {
      expect(
        resolve({
          isPromptBusy: true,
          hasUnfinishedAssistantTurn: true,
          queuedMessageBehavior,
          behaviorOverride,
          nativeSteerSupport: resolveNativeSteerSupport(authority, capability),
        })
      ).toEqual(type === 'guide' ? { type } : { type, reason: 'prompt_busy' });
    });
  });

  it('keeps idle dispatch and explicit overrides available without native steering', () => {
    expect(resolve({ nativeSteerSupport: 'unsupported', queuedMessageBehavior: 'guide' })).toEqual({
      type: 'direct_dispatch',
    });
    expect(resolve({ nativeSteerSupport: 'unsupported', forceQueue: true })).toEqual({
      type: 'queue',
      reason: 'forced',
    });
    expect(
      resolve({
        nativeSteerSupport: 'unsupported',
        forceDirect: true,
        isPromptBusy: true,
        hasUnfinishedAssistantTurn: true,
        queuedMessageBehavior: 'guide',
      })
    ).toEqual({ type: 'direct_dispatch' });
  });

  it('routes default guide to interrupt_and_queue when force interrupt is enabled and steer is known unsupported', () => {
    expect(
      resolve({
        isPromptBusy: true,
        hasUnfinishedAssistantTurn: true,
        queuedMessageBehavior: 'guide',
        steerForceInterrupt: true,
        nativeSteerSupport: resolveNativeSteerSupport('authoritative', {
          acknowledgedSteer: false,
        }),
      })
    ).toEqual({ type: 'interrupt_and_queue' });
  });

  it.each([
    ['authoritative', undefined],
    ['authoritative', {}],
    ['provisional', { acknowledgedSteer: false }],
    ['unavailable', { acknowledgedSteer: false }],
  ] as const)(
    'does not force interrupt when steer capability is not authoritatively unsupported (%s %o)',
    (authority, capability) => {
      const support = resolveNativeSteerSupport(authority, capability);
      expect(support).toBe('unknown');
      expect(
        resolve({
          isPromptBusy: true,
          hasUnfinishedAssistantTurn: true,
          queuedMessageBehavior: 'guide',
          steerForceInterrupt: true,
          nativeSteerSupport: support,
        })
      ).toEqual({ type: 'queue', reason: 'prompt_busy' });
    }
  );

  it('ignores steerForceInterrupt in queue mode, behavior overrides, and explicit forceQueue', () => {
    expect(
      resolve({
        isPromptBusy: true,
        hasUnfinishedAssistantTurn: true,
        queuedMessageBehavior: 'queue',
        nativeSteerSupport: 'unsupported',
        steerForceInterrupt: true,
      })
    ).toEqual({ type: 'queue', reason: 'prompt_busy' });

    expect(
      resolve({
        isPromptBusy: true,
        hasUnfinishedAssistantTurn: true,
        queuedMessageBehavior: 'queue',
        behaviorOverride: 'guide',
        nativeSteerSupport: 'unsupported',
        steerForceInterrupt: true,
      })
    ).toEqual({ type: 'queue', reason: 'prompt_busy' });

    expect(
      resolve({
        isPromptBusy: true,
        hasUnfinishedAssistantTurn: true,
        queuedMessageBehavior: 'guide',
        behaviorOverride: 'queue',
        nativeSteerSupport: 'unsupported',
        steerForceInterrupt: true,
      })
    ).toEqual({ type: 'queue', reason: 'prompt_busy' });

    expect(
      resolve({
        isPromptBusy: true,
        hasUnfinishedAssistantTurn: true,
        queuedMessageBehavior: 'guide',
        behaviorOverride: 'guide',
        nativeSteerSupport: 'unsupported',
        steerForceInterrupt: true,
      })
    ).toEqual({ type: 'queue', reason: 'prompt_busy' });

    expect(
      resolve({
        forceQueue: true,
        isPromptBusy: true,
        hasUnfinishedAssistantTurn: true,
        queuedMessageBehavior: 'guide',
        nativeSteerSupport: 'unsupported',
        steerForceInterrupt: true,
      })
    ).toEqual({ type: 'queue', reason: 'forced' });
  });
});
