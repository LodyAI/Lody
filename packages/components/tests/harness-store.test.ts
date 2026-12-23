// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  harness,
  getHarness,
  isDeviceSetupDone,
  deviceSetupStep,
} from '../src/components/harness/store';
import { applySorbetHostSettingsPatch } from '../src/queries/sorbet';

/**
 * The harness local preference store: active machine selection and per-device
 * setup progress persisted in localStorage, without persisting live machine
 * inventories or shared multi-device profile overrides.
 */
beforeEach(() => {
  window.localStorage.clear();
  harness.reset();
});

describe('harness store', () => {
  it('selects a machine and clears setup progress when a departed machine is forgotten', () => {
    harness.select('machine-a');
    expect(getHarness().activeDevice).toBe('machine-a');
    harness.step(2, 'machine-b');
    expect(deviceSetupStep(getHarness(), 'machine-b')).toBe(2);

    harness.forgetDevice('machine-b');

    expect(getHarness().activeDevice).toBe('machine-a');
    expect(getHarness().deviceSetup).not.toHaveProperty('machine-b');

    harness.forgetDevice('machine-a');
    expect(getHarness().activeDevice).toBeNull();
  });

  it('persists the selection so a reload keeps the harness', async () => {
    harness.select('machine-a');
    await Promise.resolve();

    const stored = JSON.parse(window.localStorage.getItem('lody-harness-v1') ?? '{}');
    expect(stored.activeDevice).toBe('machine-a');
    // Machine-owned lists are a live view, never persisted.
    expect(stored.devices).toBeUndefined();
  });
});

it('merges and clears Host settings patches identically to the daemon store', () => {
  const initial = {
    sandboxMode: 'workspace-write' as const,
    network: {
      mode: 'allowlist' as const,
      allowedDomains: ['api.example.com'],
      allowLocalBinding: true,
    },
    defaultModel: { providerId: 'anthropic', modelId: 'claude-sonnet' },
    approvalReviewer: { providerId: 'anthropic', modelId: 'claude-haiku' },
    defaultChildModel: { providerId: 'openai', modelId: 'gpt-5-mini' },
    harnessFeedback: { enabled: false },
    tools: { edit: { mode: 'exact' as const } },
  };
  const updated = applySorbetHostSettingsPatch(initial, {
    sandboxMode: 'workspace-read',
    defaultModel: null,
    approvalReviewer: null,
    defaultChildModel: null,
    harnessFeedback: { enabled: true },
    tools: { edit: { mode: 'anchored' } },
  });
  expect(updated.sandboxMode).toBe('workspace-read');
  expect(updated.defaultModel).toBeUndefined();
  expect(updated.approvalReviewer).toBeUndefined();
  expect(updated.defaultChildModel).toBeUndefined();
  expect(updated.harnessFeedback).toEqual({ enabled: true });
  expect(updated.tools).toEqual({ edit: { mode: 'anchored' } });
  expect(updated.network).toEqual(initial.network);
});

it('tracks setup wizard progress per device so adding a second machine still runs setup', () => {
  harness.select('machine-a');
  expect(isDeviceSetupDone(getHarness(), 'machine-a')).toBe(false);
  expect(deviceSetupStep(getHarness(), 'machine-a')).toBe(0);

  harness.step(2, 'machine-a');
  expect(deviceSetupStep(getHarness(), 'machine-a')).toBe(2);
  harness.finish('machine-a');
  expect(isDeviceSetupDone(getHarness(), 'machine-a')).toBe(true);

  harness.select('machine-b');
  expect(isDeviceSetupDone(getHarness(), 'machine-b')).toBe(false);
  expect(deviceSetupStep(getHarness(), 'machine-b')).toBe(0);

  harness.step(1, 'machine-b');
  expect(deviceSetupStep(getHarness(), 'machine-b')).toBe(1);
  expect(isDeviceSetupDone(getHarness(), 'machine-a')).toBe(true);
});
