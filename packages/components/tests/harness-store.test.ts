// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  harness,
  effectiveConfig,
  overriddenKeys,
  getHarness,
  isDeviceSetupDone,
  deviceSetupStep,
} from '../src/components/harness/store';
import { applySorbetHostSettingsPatch } from '../src/queries/sorbet';

/**
 * The harness config model: one shared profile, per-device overrides that fall
 * away when they match the profile, and model picks that stay valid after a
 * provider is disconnected. A device that keeps a stale override, or a model id
 * whose provider is gone, is what these cases exist to catch.
 */
beforeEach(() => {
  window.localStorage.clear();
  harness.reset();
});

describe('harness store', () => {
  it('selects a machine and remembers which profile values were set for all devices', () => {
    harness.select('machine-a');
    expect(getHarness().activeDevice).toBe('machine-a');
    expect(getHarness().profileKeys ?? []).toEqual([]);

    harness.setProfileDefault('autonomy', 'auto');
    harness.setProfileDefault('autonomy', 'ask');
    // Only keys set through the profile can mark a device as differing.
    expect(getHarness().profileKeys).toEqual(['autonomy']);
    expect(getHarness().profile.autonomy).toBe('ask');
  });

  it('keeps a device override only while it differs from the profile', () => {
    const id = 'machine-a';
    harness.select(id);
    harness.set({ device: id }, 'autonomy', 'auto');
    expect(overriddenKeys(getHarness(), id)).toEqual(['autonomy']);

    // Writing the profile's own value back is not an override.
    harness.set({ device: id }, 'autonomy', getHarness().profile.autonomy);
    expect(overriddenKeys(getHarness(), id)).toEqual([]);
    expect(effectiveConfig(getHarness(), id).autonomy).toBe(getHarness().profile.autonomy);
  });

  it('applies a profile edit to a device that overrides something else', () => {
    const id = 'machine-a';
    harness.select(id);
    harness.set({ device: id }, 'autonomy', 'auto');
    harness.set('profile', 'network', 'on');

    const config = effectiveConfig(getHarness(), id);
    expect(config.network).toBe('on');
    expect(config.autonomy).toBe('auto');

    harness.resetOverride(id, ['autonomy']);
    expect(effectiveConfig(getHarness(), id).autonomy).toBe(getHarness().profile.autonomy);
  });

  it('replaces an implicit profile model pick whose provider leaves the machine read', () => {
    harness.set('profile', 'mainModel', 'anthropic/runtime-model');
    harness.reconcileProfileModels(['anthropic/runtime-model']);
    expect(getHarness().profile.mainModel).toBe('anthropic/runtime-model');

    harness.reconcileProfileModels([]);

    // The machine no longer reports the model, so the implicit pick clears
    // instead of pointing at a model the agent cannot serve.
    expect(getHarness().profile.mainModel).toBe('');
  });

  it('clears an explicit profile model pick when its Provider is deleted', () => {
    harness.setProfileDefault('mainModel', 'gateway/meridian');
    harness.setProfileDefault('subModel', 'gateway/meridian');
    harness.setProfileDefault('effort', 'high');

    harness.forgetProviderModels('gateway');

    expect(getHarness().profile.mainModel).toBe('');
    expect(getHarness().profile.subModel).toBe('');
    expect(getHarness().profile.effort).toBe('high');
    expect(getHarness().profileKeys).toEqual(['effort']);
  });

  it('keeps a profile model pick whose Provider only shares the deleted id prefix', () => {
    harness.setProfileDefault('mainModel', 'gateway-two/meridian');

    harness.forgetProviderModels('gateway');

    expect(getHarness().profile.mainModel).toBe('gateway-two/meridian');
    expect(getHarness().profileKeys).toEqual(['mainModel']);
  });

  it('drops the overrides of a departed machine and selects another', () => {
    harness.select('machine-a');
    harness.set({ device: 'machine-b' }, 'autonomy', 'auto');

    harness.forgetDevice('machine-b');

    expect(getHarness().activeDevice).toBe('machine-a');
    expect(getHarness().overrides).not.toHaveProperty('machine-b');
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

it('retains explicit profile picks across empty model inventories', () => {
  harness.setProfileDefault('mainModel', 'chosen-model');
  harness.reconcileProfileModels([]);
  expect(getHarness().profile.mainModel).toBe('chosen-model');
});

it('merges and clears Host settings patches identically to the daemon store', () => {
  const initial = {
    sandboxMode: 'workspace-write' as const,
    network: {
      mode: 'allowlist' as const,
      allowedDomains: ['api.example.com'],
      allowLocalBinding: true,
    },
    approvalReviewer: { providerId: 'anthropic', modelId: 'claude-haiku' },
    defaultChildModel: { providerId: 'openai', modelId: 'gpt-5-mini' },
    harnessFeedback: { enabled: false },
  };
  const updated = applySorbetHostSettingsPatch(initial, {
    sandboxMode: 'workspace-read',
    approvalReviewer: null,
    defaultChildModel: null,
    harnessFeedback: { enabled: true },
  });
  expect(updated.sandboxMode).toBe('workspace-read');
  expect(updated.approvalReviewer).toBeUndefined();
  expect(updated.defaultChildModel).toBeUndefined();
  expect(updated.harnessFeedback).toEqual({ enabled: true });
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
