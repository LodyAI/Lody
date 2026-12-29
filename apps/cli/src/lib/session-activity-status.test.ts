import { describe, expect, it } from 'vitest';
import { SessionStatusFactory } from '@lody/shared';

import {
  resolveImageGenerationPresencePhase,
  resolveStatusAfterPermission,
} from './session-activity-status';

describe('resolveImageGenerationPresencePhase', () => {
  it('does not retarget missing, initializing, or permission presence', () => {
    expect(
      resolveImageGenerationPresencePhase({
        hasActiveImageGeneration: true,
        current: null,
      })
    ).toBeNull();
    expect(
      resolveImageGenerationPresencePhase({
        hasActiveImageGeneration: true,
        current: SessionStatusFactory.initializing(),
      })
    ).toBeNull();
    expect(
      resolveImageGenerationPresencePhase({
        hasActiveImageGeneration: true,
        current: SessionStatusFactory.requestPermission(),
      })
    ).toBeNull();
  });

  it('does not retarget finalizing presence', () => {
    expect(
      resolveImageGenerationPresencePhase({
        hasActiveImageGeneration: true,
        current: { type: 'running', phase: 'finalizing' },
      })
    ).toBeNull();
    expect(
      resolveImageGenerationPresencePhase({
        hasActiveImageGeneration: false,
        current: { type: 'running', phase: 'finalizing' },
      })
    ).toBeNull();
  });

  it('restores thinking only from the image-generation activity', () => {
    expect(
      resolveImageGenerationPresencePhase({
        hasActiveImageGeneration: false,
        current: SessionStatusFactory.running('image_generation'),
      })
    ).toBe('thinking');
    expect(
      resolveImageGenerationPresencePhase({
        hasActiveImageGeneration: false,
        current: SessionStatusFactory.running(),
      })
    ).toBeNull();
    expect(
      resolveImageGenerationPresencePhase({
        hasActiveImageGeneration: false,
        current: SessionStatusFactory.idle(),
      })
    ).toBeNull();
  });
});

describe('resolveStatusAfterPermission', () => {
  it('clears durable requestPermission to idle without active presence and never writes running', () => {
    expect(
      resolveStatusAfterPermission({
        hasActivePresence: false,
        status: SessionStatusFactory.requestPermission(),
      })
    ).toBe('idle');
    expect(
      resolveStatusAfterPermission({
        hasActivePresence: false,
        status: SessionStatusFactory.running(),
      })
    ).toBeNull();
    expect(
      resolveStatusAfterPermission({
        hasActivePresence: false,
        status: 'unknown',
      })
    ).toBeNull();
  });

  it('restores running with active presence unless the session is already idle', () => {
    expect(
      resolveStatusAfterPermission({
        hasActivePresence: true,
        status: SessionStatusFactory.requestPermission(),
      })
    ).toBe('running');
    expect(
      resolveStatusAfterPermission({
        hasActivePresence: true,
        status: 'unknown',
      })
    ).toBe('running');
    expect(
      resolveStatusAfterPermission({
        hasActivePresence: true,
        status: SessionStatusFactory.idle(),
      })
    ).toBeNull();
    expect(
      resolveStatusAfterPermission({
        hasActivePresence: true,
        status: undefined,
      })
    ).toBeNull();
  });
});
