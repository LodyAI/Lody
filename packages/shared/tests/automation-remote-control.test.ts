import { describe, expect, it } from 'vitest';
import {
  matchCompactWhenIdleSettings,
  remoteAutomationIntentSchema,
  remoteAutomationProofSchema,
  remoteAutomationResultSchema,
} from '../src/automations';

const intent = {
  workspaceId: 'workspace',
  machineId: 'machine',
  sessionId: 'session',
  requesterUserId: 'user',
  runtimeNonce: '01366fe3-c42d-4a27-bd46-2dac49e43366',
  requestId: '61637f44-fac3-4822-8703-0ad804812234',
  responseKey: {
    type: 'rpc-secret-public-key-v2',
    algorithm: 'XWING-HPKE-CHACHA20POLY1305',
    keyId: 'key',
    publicKey: 'A'.repeat(1622),
  },
};

describe('remote Session automation intent', () => {
  it.each([
    { type: 'register', program: '() => ({ resumeText: "run" })' },
    { type: 'list', sessionId: 'another-session' },
    { type: 'cancel', id: 'wait', sessionId: 'another-session' },
    { type: 'configure', settings: { recoverCapacity: true }, extra: true },
  ])('rejects operations outside the scoped control surface', (operation) => {
    expect(remoteAutomationIntentSchema.safeParse({ ...intent, operation }).success).toBe(false);
  });

  describe('compact when idle detection defaults', () => {
    it('matches the threshold to the context window and the cache TTL to the report', () => {
      expect(
        matchCompactWhenIdleSettings({
          context: { used: 42_000, size: 200_000 },
          promptCache: {
            retention: 'short',
            ttlMs: 300_000,
            warm: true,
            compactedSince: false,
          },
        })
      ).toEqual({ contextTokens: 160_000, cacheTtlMs: 300_000, leadTimeMs: 60_000 });
    });

    it('keeps the 300k ceiling for large windows and falls back without facts', () => {
      expect(
        matchCompactWhenIdleSettings({
          context: { used: 0, size: 1_000_000 },
          promptCache: { retention: 'none', ttlMs: 300_000, warm: false, compactedSince: false },
        })
      ).toEqual({ contextTokens: 300_000, cacheTtlMs: 600_000, leadTimeMs: 60_000 });
      expect(matchCompactWhenIdleSettings(null)).toEqual({
        contextTokens: 300_000,
        cacheTtlMs: 600_000,
        leadTimeMs: 60_000,
      });
      expect(
        matchCompactWhenIdleSettings({
          promptCache: { ttlMs: 60_000, warm: true, compactedSince: false },
        })
      ).toEqual({ contextTokens: 300_000, cacheTtlMs: 60_000, leadTimeMs: 59_000 });
    });

    it('carries the detection snapshot only on settings reads', () => {
      expect(
        remoteAutomationResultSchema.parse({
          type: 'settings',
          settings: {
            compactWhenIdle: { contextTokens: 160_000, cacheTtlMs: 300_000, leadTimeMs: 60_000 },
            compactWhenIdleDetection: {
              context: { used: 42_000, size: 200_000 },
              nativeCompact: 'supported',
              promptCache: { warm: true, compactedSince: false, ttlMs: 300_000 },
            },
          },
        })
      ).toBeTruthy();
      expect(
        remoteAutomationIntentSchema.safeParse({
          ...intent,
          operation: {
            type: 'configure',
            settings: {
              compactWhenIdle: { cacheTtlMs: 300_000 },
              compactWhenIdleDetection: { nativeCompact: 'supported' },
            },
          },
        }).success
      ).toBe(false);
    });
  });

  it('requires a bounded token and a valid runtime and request identity', () => {
    expect(
      remoteAutomationProofSchema.safeParse({
        runtimeNonce: intent.runtimeNonce,
        requestId: intent.requestId,
        requestToken: 'signed-proof',
      }).success
    ).toBe(true);
    expect(
      remoteAutomationProofSchema.safeParse({
        runtimeNonce: intent.runtimeNonce,
        requestId: 'invalid',
        requestToken: 'signed-proof',
      }).success
    ).toBe(false);
    expect(
      remoteAutomationProofSchema.safeParse({
        runtimeNonce: intent.runtimeNonce,
        requestId: intent.requestId,
        requestToken: 'x'.repeat(8193),
      }).success
    ).toBe(false);
  });
});
